import { authContext } from './account-routes.mjs';

const actions = new Set(['disable', 'enable', 'revoke_sessions']);

export async function handleOperations(req, res, { store, operations, readBody, sendJson }) {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/ops/')) return false;
  res.setHeader('cache-control', 'no-store');
  const fail = (status, message) => sendJson(res, status, { ok: false, error: { message } });
  const { token, user } = authContext(req, store);
  if (!user) { fail(401, '请先登录'); return true; }
  if (!store.isOperator(user.id)) { fail(403, '此账号没有运营权限'); return true; }
  try {
    if (req.method === 'GET' && url.pathname === '/api/ops/users')
      sendJson(res, 200, { ok: true, items: operations.users((url.searchParams.get('q') || '').trim().slice(0, 80)) });
    else if (req.method === 'GET' && url.pathname === '/api/ops/issues')
      sendJson(res, 200, { ok: true, items: operations.issues((url.searchParams.get('id') || '').trim().slice(0, 80)) });
    else if (req.method === 'GET' && url.pathname === '/api/ops/audit')
      sendJson(res, 200, { ok: true, items: operations.auditTrail() });
    else if (req.method === 'POST' && /^\/api\/ops\/users\/[a-f0-9-]{36}\/actions$/.test(url.pathname)) {
      const origin = req.headers.origin;
      const scheme = process.env.NODE_ENV === 'production' || req.socket.encrypted ? 'https' : 'http';
      if (origin !== `${scheme}://${req.headers.host}`) { fail(403, '请求来源不匹配'); return true; }
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { fail(400, '请求格式不正确'); return true; }
      const { action, reason } = body || {};
      if (!actions.has(action) || typeof reason !== 'string' || !reason.trim() || reason.length > 200) {
        fail(422, '请选择有效操作并填写 1–200 字的原因'); return true;
      }
      if (!store.sessionUserId(token)) { fail(401, '请先登录'); return true; }
      const result = operations.changeUser(user.id, url.pathname.split('/')[4], action, reason.trim());
      sendJson(res, 200, { ok: true, ...result });
    } else fail(404, '接口不存在');
  } catch (error) {
    if (!error.status) console.error('Operations request failed', error.code || error.name);
    fail(error.status || 500, error.status ? error.message : '运营操作未完成');
  }
  return true;
}
