const cookie = (req, name) => String(req.headers.cookie || '').split(';').map(part => part.trim().split('=')).find(([key]) => key === name)?.[1] || '';
const sessionCookie = (token, { clear = false } = {}) => `shiguang_session=${clear ? '' : token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${clear ? 0 : 2592000}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

function errorStatus(error) {
  if (error.code === 'ACCOUNT_DISABLED') return 403;
  if (error.code === 'VERSION_CONFLICT') return 409;
  if (error.code === 'INVALID_CREDENTIALS') return 401;
  if (error.code === 'LOGIN_EXISTS') return 409;
  return 422;
}

export function authContext(req, store) {
  const token = cookie(req, 'shiguang_session');
  return { token, user: store.authenticate(token) };
}

export async function handleAccountRequest(req, res, { store, readBody, sendJson }) {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (!path.startsWith('/api/auth/') && !path.startsWith('/api/me')) return false;
  if (!['GET','HEAD'].includes(req.method) && !sameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: { code: 'ORIGIN_MISMATCH', message: '请求来源不匹配' } }); return true;
  }
  res.setHeader('cache-control', 'no-store');
  const { token, user } = authContext(req, store);
  const body = async () => JSON.parse(await readBody(req) || '{}');
  const requireUser = () => { if (!user) { sendJson(res, 401, { ok: false, error: { code: 'AUTH_REQUIRED', message: '请先登录' } }); return false; } return true; };
  try {
    if (req.method === 'GET' && path === '/api/auth/session') { sendJson(res, 200, { ok: true, user }); return true; }
    if (req.method === 'POST' && path === '/api/auth/register') {
      const result = store.register(await body());
      sendJson(res, 201, { ok: true, user: result.user }, { 'set-cookie': sessionCookie(result.token) }); return true;
    }
    if (req.method === 'POST' && path === '/api/auth/login') {
      const result = store.login(await body());
      sendJson(res, 200, { ok: true, user: result.user }, { 'set-cookie': sessionCookie(result.token) }); return true;
    }
    if (req.method === 'POST' && path === '/api/auth/logout') {
      store.revoke(token); sendJson(res, 200, { ok: true }, { 'set-cookie': sessionCookie('', { clear: true }) }); return true;
    }
    if (!requireUser()) return true;
    if (req.method === 'GET' && path === '/api/me') { sendJson(res, 200, { ok: true, user, settings: store.getSettings(user.id) }); return true; }
    if (req.method === 'PATCH' && path === '/api/me') { sendJson(res, 200, { ok: true, user: store.updateUser(user.id, await body()) }); return true; }
    if (req.method === 'PUT' && path === '/api/me/password') { store.updatePassword(user.id, await body(), token); sendJson(res, 200, { ok: true }); return true; }
    if (req.method === 'GET' && path === '/api/me/preferences') { sendJson(res, 200, { ok: true, items: store.listPreferences(user.id) }); return true; }
    if (req.method === 'POST' && path === '/api/me/preferences') { sendJson(res, 201, { ok: true, item: store.savePreference(user.id, await body()) }); return true; }
    const preference = path.match(/^\/api\/me\/(?:preferences|memories)\/([a-f0-9-]+)$/i);
    if (preference && req.method === 'PATCH') { sendJson(res, 200, { ok: true, item: store.savePreference(user.id, await body(), preference[1]) }); return true; }
    if (preference && req.method === 'DELETE') { sendJson(res, store.deletePreference(user.id, preference[1]) ? 200 : 404, { ok: true }); return true; }
    if (req.method === 'GET' && path === '/api/me/memories') { sendJson(res, 200, { ok: true, items: store.listPreferences(user.id), settings: store.getSettings(user.id) }); return true; }
    if (req.method === 'DELETE' && path === '/api/me/memories') { store.clearMemories(user.id); sendJson(res, 200, { ok: true }); return true; }
    if (path === '/api/me/memory-settings' && req.method === 'GET') { sendJson(res, 200, { ok: true, settings: store.getSettings(user.id) }); return true; }
    if (path === '/api/me/memory-settings' && req.method === 'PATCH') { sendJson(res, 200, { ok: true, settings: store.updateSettings(user.id, await body()) }); return true; }
    if (path === '/api/me/devices' && req.method === 'GET') { sendJson(res, 200, { ok: true, items: store.listDevices(user.id, token) }); return true; }
    const device = path.match(/^\/api\/me\/devices\/([a-f0-9-]+)$/i);
    if (device && req.method === 'DELETE') { sendJson(res, store.revokeDevice(user.id, device[1]) ? 200 : 404, { ok: true }); return true; }
    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '接口不存在' } }); return true;
  } catch (error) {
    sendJson(res, errorStatus(error), { ok: false, error: { code: error.code || 'INVALID_REQUEST', message: error.message || '请求未完成' } }); return true;
  }
}
