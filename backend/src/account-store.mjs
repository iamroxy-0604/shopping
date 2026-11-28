import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultAccountsDb = fileURLToPath(new URL('../data/accounts.sqlite3', import.meta.url));

const now = () => new Date().toISOString();
const clean = (value, max = 200) => String(value ?? '').trim().slice(0, max);
const json = (value, fallback = {}) => { try { return JSON.parse(value); } catch { return fallback; } };

function passwordHash(password, salt = randomBytes(16)) {
  const digest = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${salt.toString('base64url')}$${digest.toString('base64url')}`;
}

function passwordMatches(password, encoded) {
  try {
    const [kind, n, salt, digest] = String(encoded).split('$');
    if (kind !== 'scrypt' || n !== '16384') return false;
    const expected = Buffer.from(digest, 'base64url');
    const actual = scryptSync(password, Buffer.from(salt, 'base64url'), expected.length, { N: 16384, r: 8, p: 1 });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch { return false; }
}

const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

export class AccountStore {
  constructor(file = process.env.ACCOUNTS_DB || defaultAccountsDb) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS accounts(
        id TEXT PRIMARY KEY, login_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL, nickname TEXT NOT NULL, avatar_data TEXT NOT NULL DEFAULT '',
        portrait TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_sessions(
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE, device_label TEXT NOT NULL,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS account_controls(
        user_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        operator INTEGER NOT NULL DEFAULT 0,
        disabled_at TEXT
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_token ON auth_sessions(token_hash);
      CREATE TABLE IF NOT EXISTS user_preferences(
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        category TEXT NOT NULL, preference_key TEXT NOT NULL, value_json TEXT NOT NULL,
        scope_json TEXT NOT NULL DEFAULT '{}', origin TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS user_preferences_owner ON user_preferences(user_id,status,updated_at);
      CREATE TABLE IF NOT EXISTS user_memory_settings(
        user_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        memory_enabled INTEGER NOT NULL DEFAULT 1, auto_learn_enabled INTEGER NOT NULL DEFAULT 1,
        persona_enabled INTEGER NOT NULL DEFAULT 1, memory_epoch INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
    `);
    // The first MVP shipped auto-learning as an opt-in default, which left the
    // memory screen empty even though session memory was working. Enable it for
    // untouched accounts only; a user who changed the toggle has a different
    // settings timestamp and is never overridden here.
    this.db.exec(`
      UPDATE user_memory_settings
      SET auto_learn_enabled=1
      WHERE auto_learn_enabled=0
        AND updated_at=(SELECT created_at FROM accounts WHERE accounts.id=user_memory_settings.user_id)
        AND NOT EXISTS (
          SELECT 1 FROM user_preferences
          WHERE user_preferences.user_id=user_memory_settings.user_id
        );
    `);
  }

  register({ loginName, password, nickname, deviceLabel = '当前浏览器' }) {
    loginName = clean(loginName, 32);
    nickname = clean(nickname || loginName, 32);
    if (!/^[a-zA-Z0-9_]{3,32}$/.test(loginName)) throw Object.assign(new Error('用户名需为 3–32 位字母、数字或下划线'), { code: 'INVALID_LOGIN' });
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw Object.assign(new Error('密码需为 8–128 个字符'), { code: 'INVALID_PASSWORD' });
    if (!nickname) throw Object.assign(new Error('请输入昵称'), { code: 'INVALID_NICKNAME' });
    const id = randomUUID(), stamp = now();
    try {
      this.db.prepare('INSERT INTO accounts(id,login_name,password_hash,nickname,created_at,updated_at) VALUES(?,?,?,?,?,?)')
        .run(id, loginName, passwordHash(password), nickname, stamp, stamp);
      this.db.prepare('INSERT INTO user_memory_settings(user_id,updated_at) VALUES(?,?)').run(id, stamp);
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw Object.assign(new Error('这个用户名已经被使用'), { code: 'LOGIN_EXISTS' });
      throw error;
    }
    return this.createSession(id, deviceLabel);
  }

  login({ loginName, password, deviceLabel = '当前浏览器' }) {
    const row = this.db.prepare('SELECT id,password_hash FROM accounts WHERE login_name=?').get(clean(loginName, 32));
    if (!row || typeof password !== 'string' || !passwordMatches(password, row.password_hash))
      throw Object.assign(new Error('用户名或密码不正确'), { code: 'INVALID_CREDENTIALS' });
    return this.createSession(row.id, deviceLabel);
  }

  createSession(userId, deviceLabel) {
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + 30 * 86400_000).toISOString();
    const result = this.db.prepare(
      'INSERT INTO auth_sessions(id,user_id,token_hash,device_label,created_at,expires_at) ' +
      'SELECT ?,id,?,?,?,? FROM accounts WHERE id=? AND NOT EXISTS ' +
      '(SELECT 1 FROM account_controls WHERE user_id=accounts.id AND disabled_at IS NOT NULL)'
    ).run(randomUUID(), tokenHash(token), clean(deviceLabel, 80) || '当前浏览器', now(), expires, userId);
    if (!result.changes) throw Object.assign(new Error('此账号已停用'), { code: 'ACCOUNT_DISABLED' });
    return { token, user: this.getUser(userId) };
  }

  sessionUserId(token) {
    if (!token) return null;
    const row = this.db.prepare(`SELECT s.user_id FROM auth_sessions s LEFT JOIN account_controls c ON s.user_id=c.user_id
      WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND c.disabled_at IS NULL`).get(tokenHash(token), now());
    return row?.user_id ?? null;
  }

  authenticate(token) {
    const userId = this.sessionUserId(token);
    return userId ? this.getUser(userId) : null;
  }

  revoke(token) { if (token) this.db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE token_hash=?').run(now(), tokenHash(token)); }

  getUser(id) {
    const row = this.db.prepare('SELECT id,login_name,nickname,avatar_data,portrait,created_at FROM accounts WHERE id=?').get(id);
    if (!row) return null;
    const preferences = this.listPreferences(id);
    return { id: row.id, loginName: row.login_name, nickname: row.nickname, avatarData: row.avatar_data,
      portrait: row.portrait || this.buildPortrait(preferences), createdAt: row.created_at, preferenceSummary: this.preferenceSummary(preferences) };
  }

  updateUser(id, patch) {
    const current = this.getUser(id); if (!current) return null;
    const nickname = patch.nickname === undefined ? current.nickname : clean(patch.nickname, 32);
    const portrait = patch.portrait === undefined ? current.portrait : clean(patch.portrait, 180);
    let avatarData = patch.avatarData === undefined ? current.avatarData : String(patch.avatarData || '');
    if (!nickname) throw Object.assign(new Error('昵称不能为空'), { code: 'INVALID_NICKNAME' });
    if (avatarData && (!/^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/=]+$/.test(avatarData) || avatarData.length > 450_000))
      throw Object.assign(new Error('头像需为不超过 300KB 的 PNG、JPG 或 WebP 图片'), { code: 'INVALID_AVATAR' });
    this.db.prepare('UPDATE accounts SET nickname=?,avatar_data=?,portrait=?,updated_at=? WHERE id=?').run(nickname, avatarData, portrait, now(), id);
    return this.getUser(id);
  }

  updatePassword(userId, { currentPassword, newPassword }, currentToken) {
    const row = this.db.prepare('SELECT password_hash FROM accounts WHERE id=?').get(userId);
    if (!row || typeof currentPassword !== 'string' || !passwordMatches(currentPassword, row.password_hash))
      throw Object.assign(new Error('当前密码不正确'), { code: 'INVALID_CREDENTIALS' });
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128)
      throw Object.assign(new Error('新密码需为 8–128 个字符'), { code: 'INVALID_PASSWORD' });
    const stamp = now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE accounts SET password_hash=?,updated_at=? WHERE id=?').run(passwordHash(newPassword), stamp, userId);
      this.db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND token_hash<>? AND revoked_at IS NULL').run(stamp, userId, tokenHash(currentToken));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  listPreferences(userId) {
    return this.db.prepare(`SELECT id,category,preference_key,value_json,scope_json,origin,pinned,status,version,created_at,updated_at FROM user_preferences WHERE user_id=? AND status='active' ORDER BY updated_at DESC`).all(userId)
      .map(row => ({ id: row.id, category: row.category, key: row.preference_key, value: json(row.value_json, ''), scope: json(row.scope_json), origin: row.origin, pinned: !!row.pinned, status: row.status, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at }));
  }

  savePreference(userId, input, id = randomUUID()) {
    const category = clean(input.category || '通用', 40), key = clean(input.key, 60);
    if (!key || !['string','number','object'].includes(typeof input.value)) throw Object.assign(new Error('偏好内容不完整'), { code: 'INVALID_PREFERENCE' });
    const stamp = now(), value = JSON.stringify(input.value), scope = JSON.stringify(input.scope && typeof input.scope === 'object' ? input.scope : {});
    const current = this.db.prepare('SELECT version FROM user_preferences WHERE id=? AND user_id=?').get(id, userId);
    if (current) {
      if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== current.version) throw Object.assign(new Error('这条偏好刚刚被更新，请刷新后重试'), { code: 'VERSION_CONFLICT' });
      this.db.prepare(`UPDATE user_preferences SET category=?,preference_key=?,value_json=?,scope_json=?,pinned=?,version=version+1,updated_at=? WHERE id=? AND user_id=?`)
        .run(category, key, value, scope, input.pinned ? 1 : 0, stamp, id, userId);
    } else {
      this.db.prepare(`INSERT INTO user_preferences(id,user_id,category,preference_key,value_json,scope_json,origin,pinned,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(id, userId, category, key, value, scope, input.origin === 'agent' ? 'agent' : 'user', input.pinned ? 1 : 0, stamp, stamp);
    }
    return this.listPreferences(userId).find(row => row.id === id);
  }

  deletePreference(userId, id) { return this.db.prepare(`UPDATE user_preferences SET status='deleted',version=version+1,updated_at=? WHERE id=? AND user_id=?`).run(now(), id, userId).changes > 0; }
  clearMemories(userId) {
    const stamp = now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`UPDATE user_preferences SET status='deleted',version=version+1,updated_at=? WHERE user_id=? AND status='active'`).run(stamp, userId);
      this.db.prepare(`UPDATE user_memory_settings SET memory_epoch=memory_epoch+1,updated_at=? WHERE user_id=?`).run(stamp, userId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  preferenceMap(userId) {
    const settings = this.getSettings(userId); if (!settings.memoryEnabled) return {};
    const map = {};
    for (const item of this.listPreferences(userId)) {
      if (Object.hasOwn(map, item.key)) continue;
      map[item.key] = Array.isArray(item.value) && item.key !== 'dislikes' ? item.value[0] : item.value;
    }
    return map;
  }

  getSettings(userId) {
    const row = this.db.prepare('SELECT * FROM user_memory_settings WHERE user_id=?').get(userId);
    return { memoryEnabled: row ? !!row.memory_enabled : true, autoLearnEnabled: row ? !!row.auto_learn_enabled : true, personaEnabled: row ? !!row.persona_enabled : true, memoryEpoch: row?.memory_epoch || 1 };
  }

  updateSettings(userId, patch) {
    const current = this.getSettings(userId);
    const values = ['memoryEnabled','autoLearnEnabled','personaEnabled'].map(key => patch[key] === undefined ? current[key] : !!patch[key]);
    this.db.prepare(`INSERT INTO user_memory_settings(user_id,memory_enabled,auto_learn_enabled,persona_enabled,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET memory_enabled=excluded.memory_enabled,auto_learn_enabled=excluded.auto_learn_enabled,persona_enabled=excluded.persona_enabled,updated_at=excluded.updated_at`)
      .run(userId, values[0] ? 1 : 0, values[1] ? 1 : 0, values[2] ? 1 : 0, now());
    return this.getSettings(userId);
  }

  learnFromAgent(userId, prefs) {
    const settings = this.getSettings(userId);
    if (!settings.memoryEnabled || !settings.autoLearnEnabled || !prefs || typeof prefs !== 'object') return [];
    const categories = { style: '设计', material: '材质', color: '颜色', scene: '使用场景', dislikes: '不喜欢' };
    const learned = [];
    for (const [key, category] of Object.entries(categories)) {
      const value = prefs[key]; if (value == null || value === '' || (Array.isArray(value) && !value.length)) continue;
      const existing = this.listPreferences(userId).find(row => row.key === key && row.origin === 'agent' && !row.pinned);
      const incoming = (Array.isArray(value) ? value : [value]).filter(item => ['string','number'].includes(typeof item));
      const previous = Array.isArray(existing?.value) ? existing.value : existing?.value == null ? [] : [existing.value];
      const merged = [...new Set([...incoming, ...previous].map(item => typeof item === 'string' ? clean(item, 100) : item).filter(item => item !== ''))].slice(0, 8);
      if (!merged.length) continue;
      learned.push(this.savePreference(userId, { category, key, value: merged, origin: 'agent' }, existing?.id));
    }
    return learned;
  }

  listDevices(userId, currentToken) {
    const currentHash = currentToken ? tokenHash(currentToken) : '';
    return this.db.prepare(`SELECT id,token_hash,device_label,created_at,expires_at FROM auth_sessions WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC`).all(userId, now())
      .map(row => ({ id: row.id, label: row.device_label, createdAt: row.created_at, expiresAt: row.expires_at, current: row.token_hash === currentHash }));
  }
  revokeDevice(userId, sessionId) { return this.db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE id=? AND user_id=?').run(now(), sessionId, userId).changes > 0; }

  isOperator(userId) {
    return !!this.db.prepare('SELECT operator FROM account_controls WHERE user_id=? AND disabled_at IS NULL').get(userId)?.operator;
  }

  preferenceSummary(items) {
    return items.slice(0, 4).map(row => Array.isArray(row.value) ? row.value.join('、') : String(row.value)).filter(Boolean);
  }
  buildPortrait() { return '喜欢简单，也讲究一点。'; }
  close() { this.db.close(); }
}

export const __test = { passwordHash, passwordMatches };
