import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseShoppingQuery } from './query.mjs';
import { searchProductSource } from './product-source.mjs';
import { chat, chatStructured } from './agent.mjs';
import { logEvent } from './logger.mjs';
import { chatViaWit, isWitEnabled } from './wit-bridge.mjs';
import { isStructuredChatRequest } from './chat-routing.mjs';
import { discoverRelatedContent, mediaRoot } from './content/index.mjs';
import { desktopChat, scopedId } from './desktop-shopping.mjs';
import { DingdangSessions } from './dingdang-session.mjs';
import { timingSafeEqual } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { AccountStore } from './account-store.mjs';
import { authContext, handleAccountRequest } from './account-routes.mjs';
import { Operations } from './operations.mjs';
import { handleOperations } from './operations-routes.mjs';

loadDotEnv();
const port = Number(process.env.PORT || 3000);
const dingdangSessions = new DingdangSessions();
const accountStore = new AccountStore();
const operations = new Operations(accountStore.db);

function loadDotEnv() {
  const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-headers': 'content-type', ...headers });
  res.end(JSON.stringify(data));
}

function sendSseHeaders(res, headers = {}) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'access-control-allow-headers': 'content-type',
    ...headers
  });
}

function writeSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function emitWitProgress(res, resultPromise) {
  writeSse(res, 'phase', { id: 'understand', label: '需求分析', status: 'running' });
  const started = Date.now();
  const result = await resultPromise;
  await wait(Math.max(0, 700 - (Date.now() - started)));
  writeSse(res, 'phase', { id: 'understand', label: '需求分析', status: 'completed' });
  if (result.type === 'question' && result.question) {
    writeSse(res, 'phase', { id: 'clarify', label: '补充问卷', status: 'running' });
  } else if (result.type === 'results') {
    for (const [id, label] of [['clarify', '补充问卷'], ['search', '搜索商品'], ['rank', '筛选整理']]) {
      writeSse(res, 'phase', { id, label, status: 'completed' });
    }
  }
  return result;
}

function serveStatic(res, url) {
  const pathname = new URL(url, 'http://localhost').pathname;
  const relative = pathname === '/' ? 'desktop/index.html' : pathname === '/mobile/' ? 'index.html' : pathname === '/desktop/' ? 'desktop/index.html' : pathname === '/ops/' || pathname === '/ops' ? 'ops/index.html' : pathname.slice(1);
  if (!/^[a-zA-Z0-9._/-]+$/.test(relative) || relative.includes('..')) return false;
  const filePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public', relative);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml' };
  res.writeHead(200, { 'content-type': types[path.extname(filePath)] || 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(fs.readFileSync(filePath));
  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 100_000) reject(new Error('body too large')); });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function requestIdentity(req) {
  const auth = authContext(req, accountStore);
  if (auth.user) return { owner: `account-${auth.user.id}`, user: auth.user, preferences: accountStore.preferenceMap(auth.user.id), token: auth.token, headers: {} };
  const raw = String(req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('shiguang_guest='))?.slice(16) || '';
  const guest = /^[a-f0-9-]{36}$/i.test(raw) ? raw : randomUUID();
  return { owner: `guest-${guest}`, user: null, preferences: {}, token: auth.token, headers: raw ? {} : { 'set-cookie': `shiguang_guest=${guest}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` } };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  if (req.method === 'GET' && req.url === '/health') return sendJson(res, 200, { ok: true, service: 'taobao-search', agentRuntime: isWitEnabled() ? 'wit3' : 'legacy' });
  if (await handleAccountRequest(req, res, { store: accountStore, readBody, sendJson })) return;
  if (await handleOperations(req, res, { store: accountStore, operations, readBody, sendJson })) return;
  if (req.method === 'GET' && req.url?.startsWith('/api/content/media/')) {
    const match = req.url.match(/^\/api\/content\/media\/([a-zA-Z0-9]+)\/([a-zA-Z0-9]+_[1-9][0-9]*\.(?:jpg|png|webp|mp4))$/);
    if (!match || !match[2].startsWith(`${match[1]}_`)) return sendJson(res, 404, { ok: false });
    const file = path.join(mediaRoot, match[1], match[2]);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return sendJson(res, 404, { ok: false });
    const mediaType = match[2].endsWith('.mp4') ? 'video/mp4' : match[2].endsWith('.webp') ? 'image/webp' : match[2].endsWith('.png') ? 'image/png' : 'image/jpeg';
    res.writeHead(200, { 'content-type': mediaType, 'cache-control': 'private, max-age=3600' });
    fs.createReadStream(file).pipe(res);
    return;
  }
  if (req.method === 'GET' && serveStatic(res, req.url)) return;
  if (req.method === 'POST' && req.url === '/api/desktop/chat') {
    const started = Date.now();
    const identity = requestIdentity(req);
    const { token } = identity;
    const expectedAccount = req.headers['x-shopping-account'];
    const identityChanged = () => sendJson(res, 401, { ok: false, error: {
      code: 'ACCOUNT_CHANGED', message: '登录状态已变化，请核对当前账号后重试。'
    } });
    if ((token && !identity.user && expectedAccount !== 'guest') || (expectedAccount && expectedAccount !== (identity.user?.id || 'guest')))
      return identityChanged();
    let body;
    try { body = JSON.parse(await readBody(req)); }
    catch { return sendJson(res, 400, { ok: false, error: { code: 'INVALID_REQUEST', message: '请求格式不正确' } }); }
    if (identity.user && !accountStore.sessionUserId(token)) return identityChanged();
    let result;
    try {
      result = await desktopChat(body, { owner: identity.owner, profilePreferences: identity.preferences });
      if (identity.user && !accountStore.sessionUserId(token)) return identityChanged();
      if (identity.user && result.preferences) accountStore.learnFromAgent(identity.user.id, result.preferences);
    } catch (error) {
      if (error.code === 'INVALID_REQUEST')
        return sendJson(res, 400, { ok: false, error: { code: error.code, message: error.message } });
      result = { ok: false, type: 'error', items: [], error: { code: 'INTERNAL_ERROR', message: '导购服务暂时不可用' } };
      logEvent('desktop_chat_failed', { errorType: error.name });
    }
    let runId;
    try { runId = operations.recordRecommendation(identity.user?.id, result, started); }
    catch (error) { logEvent('recommendation_issue_write_failed', { errorType: error.name }); }
    return sendJson(res, result.ok ? 200 : 502, { ...result, ...(runId ? { runId } : {}) }, identity.headers);
  }
  if (req.method === 'POST' && req.url === '/internal/dingdang/session') {
    const expected = Buffer.from(`Bearer ${process.env.DINGDANG_ADAPTER_TOKEN || ''}`);
    const received = Buffer.from(req.headers.authorization || '');
    if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || req.headers.origin || !process.env.DINGDANG_ADAPTER_TOKEN || expected.length !== received.length || !timingSafeEqual(expected,received))
      return sendJson(res, 403, {ok:false,error:{code:'FORBIDDEN'}});
    try {
      const {envelope,owner} = JSON.parse(await readBody(req));
      return sendJson(res,200,await dingdangSessions.handle(envelope,owner));
    } catch { return sendJson(res,400,{ok:false,error:{code:'INVALID_ENVELOPE'}}); }
  }
  if (req.method === 'POST' && req.url === '/internal/content/discover') {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress))
      return sendJson(res, 403, { ok: false, error: { code: 'LOCAL_ONLY' } });
    if (req.headers.origin && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(req.headers.origin))
      return sendJson(res, 403, { ok: false, error: { code: 'LOCAL_ONLY' } });
    try {
      const task = JSON.parse(await readBody(req) || '{}');
      if (!task || typeof task !== 'object' || Array.isArray(task) || typeof task.category !== 'string' || task.category.length > 80)
        return sendJson(res, 400, { ok: false, error: { code: 'INVALID_TASK' } });
      return sendJson(res, 200, { ok: true, ...(await discoverRelatedContent(task)) });
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'INVALID_TASK' } });
    }
  }
  if (req.method === 'POST' && req.url === '/api/chat') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const identity = requestIdentity(req);
      const userId = identity.owner;
      const sessionId = scopedId(identity.owner, body.sessionId || 'mobile');
      const structured = !isWitEnabled() && isStructuredChatRequest(body);
      const result = structured
        ? await chatStructured({ sessionId, userId, message: body.message, answer: body.answer })
        : isWitEnabled()
        ? await chatViaWit({ sessionId, userId, message: body.message, answer: body.answer, profilePreferences: identity.preferences, recordId: body.recordId })
        : await chat({ sessionId, message: body.message });
      if (identity.user && result.preferences) accountStore.learnFromAgent(identity.user.id, result.preferences);
      return sendJson(res, result.ok ? 200 : 502, result, identity.headers);
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: '请求体需要是合法 JSON' } });
    }
  }
  if (req.method === 'POST' && req.url === '/api/chat/stream') {
    let body;
    try {
      body = JSON.parse(await readBody(req) || '{}');
    } catch {
      return sendJson(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: '请求体需要是合法 JSON' } });
    }
    const identity = requestIdentity(req);
    sendSseHeaders(res, identity.headers);
    try {
      const structured = !isWitEnabled() && isStructuredChatRequest(body);
      const sessionId = scopedId(identity.owner, body.sessionId || 'mobile');
      const result = structured
        ? await chatStructured({
          sessionId,
          userId: identity.owner,
          message: body.message,
          answer: body.answer,
          onPhase: async (phase) => writeSse(res, 'phase', phase)
        })
        : isWitEnabled()
          ? await emitWitProgress(res, chatViaWit({ sessionId, userId: identity.owner, message: body.message, answer: body.answer, profilePreferences: identity.preferences, recordId: body.recordId }))
          : await chat({ sessionId, message: body.message });
      writeSse(res, result.ok ? 'result' : 'error', result);
      writeSse(res, 'done', { ok: result.ok });
    } catch (error) {
      writeSse(res, 'error', { ok: false, error: { code: 'CHAT_FAILED', message: '导购服务暂时不可用，请稍后再试' } });
      writeSse(res, 'done', { ok: false });
    }
    return res.end();
  }
  if (req.method !== 'POST' || req.url !== '/api/products/search') return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '接口不存在' } });
  try {
    const body = JSON.parse(await readBody(req) || '{}');
    const parsed = parseShoppingQuery(body.query);
    const result = await searchProductSource({ query: parsed.query, filters: { ...parsed.filters, ...(body.filters || {}) }, source: body.source });
    if (!result.ok) return sendJson(res, result.error.code === 'INVALID_QUERY' ? 400 : 502, result);
    return sendJson(res, 200, {
      ok: true,
      query: parsed,
      items: result.items,
      source: result.source,
      sources: result.sources,
      ...(result.warnings?.length ? { warnings: result.warnings } : {})
    });
  } catch (error) {
    return sendJson(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: '请求体需要是合法 JSON' } });
  }
});

server.listen(port, process.env.SHOPPING_BIND_HOST || undefined, () => {
  logEvent('server_started', { port });
  console.log('Shopping backend listening on http://localhost:' + server.address().port);
});
