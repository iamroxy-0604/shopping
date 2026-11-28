import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const backend = fileURLToPath(new URL('../', import.meta.url));
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shopping-ops-e2e-'));
const password = 'fixture-password-123';
let releaseDelayed;
let seeDelayed;
const delayedStarted = new Promise(resolve => { seeDelayed = resolve; });
const delayedResponse = new Promise(resolve => { releaseDelayed = resolve; });
const fixture = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { message } = JSON.parse(body);
  if (message === '等待切换的请求') { seeDelayed(); await delayedResponse; }
  const result = message === '模拟推荐生成失败'
    ? {
      ok:false, type:'error', error:{code:'NARRATIVE_UNAVAILABLE',message:'稍后重试'},
      diagnosticCode:'NARRATIVE_TLS_ERROR', items:[],
      candidateItems:[{id:'p1',title:'可核对的淘宝候选',price:89,source:'taobao'}],
      sourceFailures:[{source:'yuemai',code:'SIGNATURE_ERROR',upstreamCode:'401',message:'不应公开的上游原文'}]
    }
    : { ok:true, type:'results', message:'找到候选', items:[{id:message,title:message + ' 商品',price:89}] };
  res.writeHead(200, { 'content-type':'application/json' });
  res.end(JSON.stringify(result));
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const env = {
  ...process.env, NODE_ENV:'development', PORT:'0', SHOPPING_BIND_HOST:'127.0.0.1',
  ACCOUNTS_DB:path.join(dir, 'accounts.sqlite3'), WIT_AGENT_URL:'http://127.0.0.1:' + fixture.address().port
};

let child, browser, base;
async function start() {
  child = spawn(process.execPath, ['src/server.mjs'], { cwd:backend, env, stdio:['ignore','pipe','inherit'] });
  const lines = readline.createInterface({ input:child.stdout });
  try {
    for await (const line of lines) {
      const port = line.match(/Shopping backend listening on http:\/\/localhost:(\d+)/)?.[1];
      if (port) { base = 'http://127.0.0.1:' + port; return; }
    }
    throw new Error('Backend exited before listening');
  } finally { lines.close(); }
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}
async function request(route, { cookie, body, origin, method } = {}) {
  return fetch(base + route, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}),
      ...(body ? { 'content-type':'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
}
async function session(loginName, register = false) {
  const response = await request('/api/auth/' + (register ? 'register' : 'login'), { body:{loginName,password} });
  assert.equal(response.status, register ? 201 : 200);
  return { cookie:response.headers.get('set-cookie').split(';')[0], user:(await response.json()).user };
}
async function login(page, loginName) {
  await page.locator('.rail-account').click();
  await page.locator('[name=loginName]').fill(loginName);
  await page.locator('[name=password]').fill(password);
  await page.getByRole('button', {name:'登录',exact:true}).click();
  await page.getByRole('heading', {name:'我的空间'}).waitFor();
  await page.locator('[data-account-close]').first().click();
}
async function logout(page) {
  await page.locator('.rail-account').click();
  await page.getByRole('button', {name:'退出登录'}).click();
  await page.getByRole('heading', {name:'登录拾光'}).waitFor();
  await page.locator('[data-account-close]').first().click();
}
async function send(page, message) {
  await page.locator('#message').fill(message);
  await page.locator('#message').press('Enter');
}
async function act(page, name, reason) {
  await page.getByRole('button', {name,exact:true}).click();
  await page.getByLabel('操作原因').fill(reason);
  await page.getByRole('button', {name:'确认操作'}).click();
  await page.locator('#audit').getByText(reason, {exact:true}).waitFor();
}

try {
  await start();
  const alice = await session('alice_fixture', true);
  const bob = await session('bob_fixture', true);
  await session('ops_fixture', true);
  const setOperator = action => execFileSync(process.execPath, ['src/operator-cli.mjs',action,'ops_fixture'],
    {cwd:backend,env,stdio:'pipe'});
  setOperator('grant');
  const operator = await session('ops_fixture');
  assert.equal((await request('/api/ops/users')).status, 401);
  assert.equal((await request('/api/ops/issues', {cookie:bob.cookie})).status, 403);
  assert.equal((await request('/api/ops/users/' + alice.user.id + '/actions', {
    cookie:bob.cookie, origin:base, body:{action:'disable',reason:'无权限的测试请求'}
  })).status, 403);
  assert.equal((await request('/api/ops/users/' + alice.user.id + '/actions', {
    cookie:operator.cookie, origin:'https://example.invalid', body:{action:'disable',reason:'不同来源测试'}
  })).status, 403);

  console.log('PASS: operator authorization and mutation origin');
  browser = await chromium.launch({ executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  const customer = await browser.newContext();
  customer.setDefaultTimeout(10000);
  const page = await customer.newPage();
  await page.goto(base + '/desktop/');
  await page.evaluate(() => localStorage.setItem('shiguang.desktop.sessions', JSON.stringify([
    {id:'legacy',title:'无法确认归属的旧对话',messages:[{role:'user',text:'无法确认归属的旧对话'}]}
  ])));
  await page.reload();
  await login(page, 'alice_fixture');
  await send(page, 'A 专属台灯');
  await page.getByRole('heading', {name:'A 专属台灯 商品'}).waitFor();
  await page.getByRole('button', {name:'收藏 A 专属台灯 商品',exact:true}).click();
  await page.reload();
  await page.getByRole('heading', {name:'A 专属台灯 商品'}).waitFor();
  const otherTab = await customer.newPage();
  await otherTab.goto(base + '/desktop/');
  await otherTab.getByRole('heading', {name:'A 专属台灯 商品'}).waitFor();
  await send(page, '等待切换的请求');
  await Promise.race([delayedStarted, delay(10000, null, { ref:false }).then(() => {
    throw Error('Delayed test request did not reach the Wit fixture');
  })]);
  await logout(page);
  await login(page, 'bob_fixture');
  releaseDelayed();
  await otherTab.getByRole('button', {name:'bob_fixture 的个人空间'}).waitFor();
  assert.equal(await otherTab.getByText('A 专属台灯 商品', {exact:true}).count(), 0);
  await page.reload();
  await page.getByRole('button', {name:'bob_fixture 的个人空间'}).waitFor();
  await page.locator('.rail-button[data-command=favorites]').click();
  await page.getByText('点击商品右上角的爱心', {exact:false}).waitFor();
  await page.getByRole('button', {name:'关闭',exact:true}).click();
  await page.locator('.rail-button[data-command=history]').click();
  const history = page.getByRole('dialog').filter({hasText:'最近的购物会话'});
  await history.waitFor();
  assert.match(await history.innerText(), /完成第一轮对话后/);
  await page.getByRole('button', {name:'关闭',exact:true}).click();
  assert.equal(await page.getByText('等待切换的请求', {exact:true}).count(), 0);
  assert.equal(await page.getByText('无法确认归属的旧对话', {exact:true}).count(), 0);
  await send(page, 'B 专属耳机');
  await page.getByRole('heading', {name:'B 专属耳机 商品'}).waitFor();
  await logout(page);
  await login(page, 'alice_fixture');
  await page.getByRole('button', {name:'取消收藏 A 专属台灯 商品'}).waitFor();
  assert.equal(await page.getByText('B 专属耳机 商品', {exact:true}).count(), 0);
  await send(page, '模拟推荐生成失败');
  await page.getByRole('heading', {name:'可核对的淘宝候选'}).waitFor();
  await page.getByRole('button', {name:'重试生成推荐'}).waitFor();
  const ref = page.getByText(/^运行编号 /);
  await ref.waitFor();
  const runId = (await ref.textContent()).trim().split(' ').at(-1);
  assert.match(runId, /^[a-f0-9-]{36}$/);

  console.log('PASS: account isolation and user-visible failure reference');
  const opsContext = await browser.newContext();
  opsContext.setDefaultTimeout(10000);
  const admin = await opsContext.newPage();
  await admin.goto(base + '/desktop/');
  await login(admin, 'ops_fixture');
  await admin.goto(base + '/ops/');
  await admin.getByLabel('运行编号').fill(runId);
  await admin.getByRole('button', {name:'查运行'}).click();
  await admin.locator('#issues').getByText('NARRATIVE_TLS_ERROR').waitFor();
  const issue = await (await request('/api/ops/issues?id=' + runId, {cookie:operator.cookie})).json();
  assert.equal(issue.items[0].userId, alice.user.id);
  assert.equal(issue.items[0].stage, 'reply');
  assert.equal(issue.items[0].reason, 'NARRATIVE_TLS_ERROR');
  assert.deepEqual(issue.items[0].sourceFailures, [{source:'yuemai',code:'SIGNATURE_ERROR',upstreamCode:'401'}]);
  await admin.locator('#issues').getByText('悦买 · 签名校验失败（上游 401）').waitFor();
  assert.ok(!JSON.stringify(issue).includes('模拟推荐生成失败'));

  await admin.getByLabel('用户名、昵称或用户 ID').fill('alice_fixture');
  await admin.getByRole('button', {name:'查用户'}).click();
  await admin.locator('#users').getByText(alice.user.id, {exact:true}).waitFor();
  await admin.locator('#users').getByText(bob.user.id, {exact:true}).waitFor({state:'detached'});
  await act(admin,'撤销会话','端到端验收：撤销旧会话');
  assert.equal((await request('/api/me', {cookie:alice.cookie})).status, 401);
  assert.equal((await request('/api/desktop/chat', {
    cookie:alice.cookie, body:{sessionId:'fixture',message:'已撤销账号'}
  })).status, 401);
  const freshAlice = await session('alice_fixture');
  await act(admin,'停用账号','端到端验收：停用账号');
  assert.equal((await request('/api/me', {cookie:freshAlice.cookie})).status, 401);
  assert.equal((await request('/api/auth/login', {body:{loginName:'alice_fixture',password}})).status, 403);
  assert.equal((await request('/api/me', {cookie:bob.cookie})).status, 200);
  await act(admin,'恢复账号','端到端验收：恢复账号');
  await session('alice_fixture');
  await stop();
  await start();
  const audit = await (await request('/api/ops/audit', {cookie:operator.cookie})).json();
  assert.deepEqual(audit.items.slice(0,3).map(row => row.action), ['enable','disable','revoke_sessions']);
  assert.ok(audit.items.slice(0,3).every(row => row.actorId === operator.user.id && row.targetId === alice.user.id));
  assert.ok(audit.items[2].affectedSessions >= 2);
  const persistedIssue = await (await request('/api/ops/issues?id=' + runId, {cookie:operator.cookie})).json();
  assert.equal(persistedIssue.items[0].reason, 'NARRATIVE_TLS_ERROR');
  assert.deepEqual(persistedIssue.items[0].sourceFailures, issue.items[0].sourceFailures);
  setOperator('revoke');
  assert.equal((await request('/api/ops/audit', {cookie:operator.cookie})).status, 401);
  assert.equal((await request('/api/ops/audit', {cookie:(await session('ops_fixture')).cookie})).status, 403);
  console.log('PASS: browser identity isolation, stale response, ops permissions, run lookup, session revocation, account disable/restore and durable audit');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  releaseDelayed();
  await browser?.close();
  await stop();
  await new Promise(resolve => {
    fixture.close(resolve);
    fixture.closeAllConnections();
  });
  await fs.rm(dir, {recursive:true,force:true});
}
