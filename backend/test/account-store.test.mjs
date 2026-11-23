import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountStore, __test } from '../src/account-store.mjs';

test('passwords are salted, verified and never stored in clear text', () => {
  const first = __test.passwordHash('correct horse');
  const second = __test.passwordHash('correct horse');
  assert.notEqual(first, second);
  assert.equal(first.includes('correct horse'), false);
  assert.equal(__test.passwordMatches('correct horse', first), true);
  assert.equal(__test.passwordMatches('wrong password', first), false);
});

test('accounts, sessions and preferences stay isolated by authenticated user', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiguang-account-'));
  const store = new AccountStore(path.join(root, 'accounts.sqlite3'));
  try {
    const a = store.register({ loginName:'alice_01', password:'password-a', nickname:'Alice' });
    const b = store.register({ loginName:'bob_001', password:'password-b', nickname:'Bob' });
    assert.equal(store.authenticate(a.token).nickname, 'Alice');
    assert.equal(store.authenticate(b.token).nickname, 'Bob');
    const memory = store.savePreference(a.user.id, { category:'穿着', key:'material', value:['棉质','宽松'], pinned:true });
    assert.deepEqual(store.preferenceMap(a.user.id), { material:'棉质' });
    assert.deepEqual(store.preferenceMap(b.user.id), {});
    assert.equal(store.deletePreference(b.user.id, memory.id), false);
    assert.equal(store.listPreferences(a.user.id).length, 1);
    store.clearMemories(a.user.id);
    assert.equal(store.listPreferences(a.user.id).length, 0);
    assert.equal(store.getSettings(a.user.id).memoryEpoch, 2);
  } finally { store.close(); fs.rmSync(root, { recursive:true, force:true }); }
});

test('changing password revokes other devices but keeps the current session', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiguang-password-'));
  const store = new AccountStore(path.join(root, 'accounts.sqlite3'));
  try {
    const first = store.register({ loginName:'kelly_01', password:'old-password', nickname:'Kelly' });
    const second = store.login({ loginName:'kelly_01', password:'old-password', deviceLabel:'手机' });
    store.updatePassword(first.user.id, { currentPassword:'old-password', newPassword:'new-password' }, first.token);
    assert.ok(store.authenticate(first.token));
    assert.equal(store.authenticate(second.token), null);
    assert.throws(() => store.login({ loginName:'kelly_01', password:'old-password' }), /不正确/);
    assert.ok(store.login({ loginName:'kelly_01', password:'new-password' }).user);
  } finally { store.close(); fs.rmSync(root, { recursive:true, force:true }); }
});

test('new accounts learn reusable preferences and carry them into the profile map', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiguang-memory-loop-'));
  const store = new AccountStore(path.join(root, 'accounts.sqlite3'));
  try {
    const account = store.register({ loginName:'memory_01', password:'password-a', nickname:'Memory' });
    assert.equal(store.getSettings(account.user.id).autoLearnEnabled, true);
    store.learnFromAgent(account.user.id, { category:'牛奶', brand:'伊利', scene:'家里', style:'简约' });
    assert.deepEqual(store.preferenceMap(account.user.id), { scene:'家里', style:'简约' });
    assert.equal(store.listPreferences(account.user.id).some(item => item.key === 'brand'), false);

    store.learnFromAgent(account.user.id, { scene:'办公室', style:'简约' });
    assert.deepEqual(store.listPreferences(account.user.id).find(item => item.key === 'scene').value, ['办公室', '家里']);
    assert.equal(store.preferenceMap(account.user.id).scene, '办公室');

    store.updateSettings(account.user.id, { autoLearnEnabled:false });
    store.learnFromAgent(account.user.id, { color:'黑色' });
    assert.equal(store.listPreferences(account.user.id).some(item => item.key === 'color'), false);
  } finally { store.close(); fs.rmSync(root, { recursive:true, force:true }); }
});

test('untouched legacy accounts get the MVP auto-learning default without overriding a user choice', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiguang-memory-migration-'));
  const file = path.join(root, 'accounts.sqlite3');
  let store = new AccountStore(file);
  try {
    const untouched = store.register({ loginName:'legacy_01', password:'password-a', nickname:'Legacy' });
    const optedOut = store.register({ loginName:'private_01', password:'password-b', nickname:'Private' });
    store.updateSettings(optedOut.user.id, { autoLearnEnabled:false });
    store.db.prepare('UPDATE user_memory_settings SET auto_learn_enabled=0 WHERE user_id=?').run(untouched.user.id);
    store.close();
    store = new AccountStore(file);
    assert.equal(store.getSettings(untouched.user.id).autoLearnEnabled, true);
    assert.equal(store.getSettings(optedOut.user.id).autoLearnEnabled, false);
  } finally { store.close(); fs.rmSync(root, { recursive:true, force:true }); }
});
