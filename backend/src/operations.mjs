import { randomUUID } from 'node:crypto';
import { normalizeSourceFailures } from './product-source.mjs';

const userFields = `a.id, a.login_name AS loginName, a.nickname, a.created_at AS createdAt,
  c.disabled_at AS disabledAt, COALESCE(c.operator,0) AS operator,
  (SELECT count(*) FROM auth_sessions s WHERE s.user_id=a.id AND s.revoked_at IS NULL AND s.expires_at>?) AS activeSessions`;

const stages = new Map([
  ['QUESTIONNAIRE_FALLBACK', 'questionnaire'],
  ['QUESTIONNAIRE_MODEL_UNAVAILABLE', 'questionnaire'],
  ['QUESTIONNAIRE_TIMEOUT', 'questionnaire'],
  ['QUESTIONNAIRE_INVALID_OUTPUT', 'questionnaire'],
  ['QUESTIONNAIRE_REQUEST_FAILED', 'questionnaire'],
  ['QUESTIONNAIRE_DNS_ERROR', 'questionnaire'],
  ['QUESTIONNAIRE_TLS_ERROR', 'questionnaire'],
  ['QUESTIONNAIRE_NETWORK_ERROR', 'questionnaire'],
  ['QUESTIONNAIRE_AUTH_ERROR', 'questionnaire'],
  ['QUESTIONNAIRE_RATE_LIMITED', 'questionnaire'],
  ['NO_MATCHES', 'retrieval'],
  ['SEARCH_ERROR', 'retrieval'],
  ['ALL_SOURCES_FAILED', 'retrieval'],
  ['CONFIG_ERROR', 'retrieval'],
  ['RATE_LIMITED', 'retrieval'],
  ['TIMEOUT', 'retrieval'],
  ['NETWORK_ERROR', 'retrieval'],
  ['UPSTREAM_HTTP_ERROR', 'retrieval'],
  ['PRODUCT_SOURCE_EXCEPTION', 'retrieval'],
  ['PRODUCT_SOURCE_TIMEOUT', 'retrieval'],
  ['PRODUCT_SOURCE_RATE_LIMITED', 'retrieval'],
  ['PRODUCT_SOURCE_CONFIG_ERROR', 'retrieval'],
  ['PRODUCT_SOURCE_SIGNATURE_ERROR', 'retrieval'],
  ['PRODUCT_SOURCE_PERMISSION_ERROR', 'retrieval'],
  ['PRODUCT_SOURCE_DEGRADED', 'retrieval'],
  ['NARRATIVE_UNAVAILABLE', 'reply'],
  ['NARRATIVE_MODEL_UNAVAILABLE', 'reply'],
  ['NARRATIVE_TIMEOUT', 'reply'],
  ['NARRATIVE_INVALID_OUTPUT', 'reply'],
  ['NARRATIVE_REQUEST_FAILED', 'reply'],
  ['NARRATIVE_DNS_ERROR', 'reply'],
  ['NARRATIVE_TLS_ERROR', 'reply'],
  ['NARRATIVE_NETWORK_ERROR', 'reply'],
  ['NARRATIVE_AUTH_ERROR', 'reply'],
  ['NARRATIVE_RATE_LIMITED', 'reply'],
  ['WIT_TIMEOUT', 'bridge'],
  ['WIT_BAD_RESPONSE', 'bridge'],
  ['WIT_UNAVAILABLE', 'bridge'],
  ['WIT_CONFIG_ERROR', 'bridge'],
  ['INTERNAL_ERROR', 'server'],
]);

export class Operations {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS recommendation_issues(
        id TEXT PRIMARY KEY, user_id TEXT, stage TEXT NOT NULL, reason TEXT NOT NULL,
        outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recommendation_issues_recent ON recommendation_issues(created_at DESC);
      CREATE TABLE IF NOT EXISTS operations_audit(
        id INTEGER PRIMARY KEY, actor_id TEXT NOT NULL, action TEXT NOT NULL,
        target_id TEXT NOT NULL, reason TEXT NOT NULL, affected_sessions INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare('PRAGMA table_info(recommendation_issues)').all().some(column => column.name === 'source_failures_json'))
        db.exec("ALTER TABLE recommendation_issues ADD COLUMN source_failures_json TEXT NOT NULL DEFAULT '[]'");
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  users(query) {
    if (!query) return this.db.prepare(`SELECT ${userFields} FROM accounts a
      LEFT JOIN account_controls c ON a.id=c.user_id ORDER BY a.created_at DESC LIMIT 50`).all(new Date().toISOString());
    return this.db.prepare(`SELECT ${userFields} FROM accounts a LEFT JOIN account_controls c ON a.id=c.user_id
      WHERE a.id=? OR instr(lower(a.login_name), lower(?))>0 OR instr(a.nickname, ?)>0
      ORDER BY a.created_at DESC LIMIT 50`).all(new Date().toISOString(), query, query, query);
  }

  audit(actorId, action, targetId, reason, revoked, stamp) {
    this.db.prepare(`INSERT INTO operations_audit(actor_id,action,target_id,reason,affected_sessions,created_at)
      VALUES(?,?,?,?,?,?)`).run(actorId, action, targetId, reason, revoked, stamp);
  }

  changeUser(actorId, targetId, action, reason) {
    const stamp = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const actor = this.db.prepare('SELECT operator FROM account_controls WHERE user_id=? AND disabled_at IS NULL').get(actorId);
      if (!actor?.operator) throw Object.assign(new Error('此账号没有运营权限'), { status: 403 });
      const target = this.db.prepare(`SELECT a.id,c.operator FROM accounts a
        LEFT JOIN account_controls c ON a.id=c.user_id WHERE a.id=?`).get(targetId);
      if (!target) throw Object.assign(new Error('账号不存在'), { status: 404 });
      if (target.operator) throw Object.assign(new Error('运营账号须由部署人员管理'), { status: 403 });
      if (action !== 'revoke_sessions') this.db.prepare(`INSERT INTO account_controls(user_id,disabled_at) VALUES(?,?)
        ON CONFLICT(user_id) DO UPDATE SET disabled_at=excluded.disabled_at`).run(targetId, action === 'disable' ? stamp : null);
      const revoked = action === 'enable' ? 0 : this.db.prepare(`UPDATE auth_sessions SET revoked_at=?
        WHERE user_id=? AND revoked_at IS NULL AND expires_at>?`).run(stamp, targetId, stamp).changes;
      this.audit(actorId, action, targetId, reason, revoked, stamp);
      this.db.exec('COMMIT');
      return { revoked };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  setOperator(loginName, enabled) {
    const stamp = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const user = this.db.prepare(
        'SELECT a.id,c.disabled_at FROM accounts a LEFT JOIN account_controls c ON a.id=c.user_id WHERE a.login_name=?'
      ).get(loginName);
      if (!user) throw new Error('账号不存在');
      if (enabled && user.disabled_at) throw new Error('请先恢复该账号，再授予运营权限');
      this.db.prepare(`INSERT INTO account_controls(user_id,operator) VALUES(?,?)
        ON CONFLICT(user_id) DO UPDATE SET operator=excluded.operator`).run(user.id, Number(enabled));
      const revoked = this.db.prepare('UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL')
        .run(stamp, user.id).changes;
      this.audit('local-cli', enabled ? 'grant_operator' : 'revoke_operator', user.id, '本地部署命令', revoked, stamp);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordRecommendation(userId, result, started) {
    let reason = stages.has(result.diagnosticCode) ? result.diagnosticCode : result.error?.code;
    let outcome = 'failed';
    if (result.ok) {
      reason = result.diagnosticCode ||
        (result.type === 'results' && result.items?.length === 0 ? 'NO_MATCHES' : null);
      outcome = reason === 'NO_MATCHES' ? 'no_match' : 'degraded';
      if (!stages.has(reason)) return null;
    }
    if (!stages.has(reason)) {
      if (['QUESTION_MISMATCH', 'INVALID_REQUEST', 'INVALID_JSON'].includes(reason)) return null;
      reason = 'INTERNAL_ERROR';
    }
    if (!reason) return null;
    const id = randomUUID();
    this.db.prepare(`INSERT INTO recommendation_issues(id,user_id,stage,reason,outcome,duration_ms,created_at,source_failures_json)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, userId ?? null, stages.get(reason), reason, outcome,
      Math.max(0, Date.now() - started), new Date().toISOString(),
      JSON.stringify(normalizeSourceFailures(result.sourceFailures)));
    return id;
  }

  issues(runId) {
    const fields = 'id, user_id AS userId, stage, reason, outcome, duration_ms AS durationMs, created_at AS createdAt, source_failures_json AS sourceFailures';
    const rows = runId
      ? this.db.prepare(`SELECT ${fields} FROM recommendation_issues WHERE id=?`).all(runId)
      : this.db.prepare(`SELECT ${fields} FROM recommendation_issues ORDER BY created_at DESC LIMIT 50`).all();
    return rows.map(row => ({ ...row, sourceFailures: JSON.parse(row.sourceFailures) }));
  }

  auditTrail() {
    return this.db.prepare(`SELECT id,actor_id AS actorId,action,target_id AS targetId,reason,
      affected_sessions AS affectedSessions,created_at AS createdAt FROM operations_audit ORDER BY id DESC LIMIT 50`).all();
  }
}
