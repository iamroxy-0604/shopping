(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const notice = byId('notice');
  const workspace = byId('workspace');
  const dialog = byId('confirm-action');
  const actionForm = byId('action-form');
  const submitAction = byId('submit-action');
  const actionNames = {
    disable: '停用账号', enable: '恢复账号', revoke_sessions: '撤销会话',
    grant_operator: '授予运营权限', revoke_operator: '撤销运营权限'
  };
  const stages = { questionnaire:'问卷', retrieval:'检索', reply:'推荐生成', bridge:'导购服务连接', server:'服务端' };
  const outcomes = { failed:'失败', degraded:'降级', no_match:'无候选' };
  const reasonNames = {
    QUESTIONNAIRE_MODEL_UNAVAILABLE:'问卷模型未配置',
    QUESTIONNAIRE_FALLBACK:'有效问题不足，采用兜底问卷',
    QUESTIONNAIRE_TIMEOUT:'问卷生成超时',
    QUESTIONNAIRE_INVALID_OUTPUT:'问卷模型返回无法解析',
    QUESTIONNAIRE_REQUEST_FAILED:'问卷模型请求失败',
    QUESTIONNAIRE_DNS_ERROR:'问卷模型网关域名解析失败',
    QUESTIONNAIRE_TLS_ERROR:'问卷模型网关 TLS 连接异常',
    QUESTIONNAIRE_NETWORK_ERROR:'无法连接问卷模型网关',
    QUESTIONNAIRE_AUTH_ERROR:'问卷模型网关拒绝授权',
    QUESTIONNAIRE_RATE_LIMITED:'问卷模型网关限流',
    NO_MATCHES:'条件筛选后未找到候选',
    SEARCH_ERROR:'商品检索失败',
    ALL_SOURCES_FAILED:'所有商品来源不可用',
    CONFIG_ERROR:'商品来源配置异常',
    RATE_LIMITED:'商品来源限流',
    TIMEOUT:'商品来源响应超时',
    NETWORK_ERROR:'商品来源网络错误',
    UPSTREAM_HTTP_ERROR:'商品来源返回 HTTP 错误',
    PRODUCT_SOURCE_EXCEPTION:'商品来源请求失败',
    PRODUCT_SOURCE_TIMEOUT:'商品来源响应超时',
    PRODUCT_SOURCE_RATE_LIMITED:'商品来源限流',
    PRODUCT_SOURCE_CONFIG_ERROR:'商品来源配置异常',
    PRODUCT_SOURCE_SIGNATURE_ERROR:'商品平台拒绝请求签名',
    PRODUCT_SOURCE_PERMISSION_ERROR:'商品平台拒绝接口权限',
    PRODUCT_SOURCE_DEGRADED:'部分商品来源异常',
    NARRATIVE_UNAVAILABLE:'未生成完整导购分析',
    NARRATIVE_MODEL_UNAVAILABLE:'推荐模型未配置',
    NARRATIVE_TIMEOUT:'推荐生成超时',
    NARRATIVE_INVALID_OUTPUT:'推荐输出未通过校验',
    NARRATIVE_REQUEST_FAILED:'推荐模型请求失败',
    NARRATIVE_DNS_ERROR:'推荐模型网关域名解析失败',
    NARRATIVE_TLS_ERROR:'推荐模型网关 TLS 连接异常',
    NARRATIVE_NETWORK_ERROR:'无法连接推荐模型网关',
    NARRATIVE_AUTH_ERROR:'推荐模型网关拒绝授权',
    NARRATIVE_RATE_LIMITED:'推荐模型网关限流',
    WIT_TIMEOUT:'Wit 响应超时',
    WIT_UNAVAILABLE:'无法连接 Wit',
    WIT_BAD_RESPONSE:'Wit 返回异常',
    WIT_CONFIG_ERROR:'Wit 地址配置异常',
    INTERNAL_ERROR:'服务端处理异常'
  };
  const sourceNames = { taobao:'淘宝', yuemai:'悦买' };
  const sourceReasons = {
    SIGNATURE_ERROR:'签名校验失败', PERMISSION_ERROR:'接口权限不足',
    UPSTREAM_ERROR:'平台业务错误', SOURCE_UNAVAILABLE:'商品来源不可用'
  };
  const time = value => new Date(value).toLocaleString('zh-CN');
  let selectedAction;
  let loadingUsers = 0;
  let loadingIssues = 0;
  let loadingAudit = 0;

  async function api(path, body) {
    const response = await fetch('/api/ops/' + path, body ? {
      method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body)
    } : {});
    const payload = await response.json();
    if (!response.ok) {
      if (response.status === 401 || (response.status === 403 && !body)) {
        workspace.hidden = true;
        if (dialog.open) dialog.close();
      }
      throw new Error(payload.error?.message || '请求未完成');
    }
    return payload.items ?? payload;
  }
  function element(name, value) {
    const node = document.createElement(name);
    if (value != null) node.textContent = value;
    return node;
  }
  function table(id, headers, rows) {
    const container = byId(id);
    if (!rows.length) { container.replaceChildren(element('p', '没有匹配的记录')); return; }
    const grid = element('table');
    const head = grid.createTHead().insertRow();
    for (const title of headers) {
      const cell = element('th', title);
      cell.scope = 'col';
      head.append(cell);
    }
    const body = grid.createTBody();
    for (const values of rows) {
      const row = body.insertRow();
      for (const value of values) {
        const cell = row.insertCell();
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value;
      }
    }
    container.replaceChildren(grid);
  }
  function userActions(user) {
    if (user.operator) return '由部署人员管理';
    const group = element('div');
    group.className = 'actions';
    const allowed = user.disabledAt ? ['enable'] : ['revoke_sessions', 'disable'];
    for (const action of allowed) {
      const button = element('button', actionNames[action]);
      button.type = 'button';
      button.className = action === 'disable' ? 'secondary danger' : 'secondary';
      button.onclick = () => {
        selectedAction = { user, action };
        actionForm.reset();
        byId('action-error').textContent = '';
        byId('action-title').textContent = actionNames[action];
        byId('action-description').textContent = user.loginName + ' · ' +
          (action === 'enable' ? '恢复后可重新登录。' : '现有登录会话将立即失效。');
        dialog.showModal();
      };
      group.append(button);
    }
    return group;
  }
  async function users() {
    const request = ++loadingUsers;
    const query = byId('q').value.trim();
    const items = await api(query ? 'users?q=' + encodeURIComponent(query) : 'users');
    if (request !== loadingUsers) return;
    table('users', ['账号', '状态', '活跃会话', '操作'], items.map(user => {
      const identity = element('div');
      identity.append(element('strong', user.loginName + ' · ' + user.nickname), element('br'), element('small', user.id));
      return [identity, user.disabledAt ? '已停用' : user.operator ? '运营' : '正常', user.activeSessions, userActions(user)];
    }));
    workspace.hidden = false;
  }
  async function issues() {
    const request = ++loadingIssues;
    const id = byId('run-id').value.trim();
    const items = await api(id ? 'issues?id=' + encodeURIComponent(id) : 'issues');
    if (request !== loadingIssues) return;
    table('issues', ['运行编号 / 时间', '结果', '阶段', '原因', '耗时'], items.map(item => {
      const ref = element('div');
      ref.append(element('strong', item.id), element('br'), element('small', time(item.createdAt)));
      const reason = element('div');
      reason.append(element('span', reasonNames[item.reason] || item.reason), element('br'), element('small', item.reason));
      for (const failure of item.sourceFailures || []) {
        const detail = sourceNames[failure.source] + ' · ' +
          (sourceReasons[failure.code] || reasonNames[failure.code] || failure.code) +
          (failure.upstreamCode ? '（上游 ' + failure.upstreamCode + '）' : '');
        reason.append(element('br'), element('small', detail));
      }
      return [ref, outcomes[item.outcome], stages[item.stage], reason, item.durationMs + ' ms'];
    }));
  }
  async function audit() {
    const request = ++loadingAudit;
    const items = await api('audit');
    if (request !== loadingAudit) return;
    table('audit', ['时间', '操作人', '操作', '目标用户', '原因', '撤销会话'], items.map(item =>
      [time(item.createdAt), item.actorId, actionNames[item.action], item.targetId, item.reason, item.affectedSessions]));
  }
  const showError = error => { notice.textContent = error.message; };
  const run = task => { notice.textContent = ''; task().catch(showError); };

  byId('user-search').onsubmit = event => { event.preventDefault(); run(users); };
  byId('issue-search').onsubmit = event => { event.preventDefault(); run(issues); };
  byId('refresh-audit').onclick = () => run(audit);
  byId('cancel-action').onclick = () => { if (!submitAction.disabled) dialog.close(); };
  dialog.addEventListener('cancel', event => { if (submitAction.disabled) event.preventDefault(); });
  actionForm.onsubmit = async event => {
    event.preventDefault();
    if (submitAction.disabled) return;
    const { user, action } = selectedAction;
    submitAction.disabled = true;
    byId('action-error').textContent = '';
    try {
      const result = await api('users/' + user.id + '/actions', { action, reason:byId('reason').value.trim() });
      dialog.close();
      notice.textContent = actionNames[action] + '已完成，撤销 ' + result.revoked + ' 个会话。';
      await Promise.all([users(), audit()]).catch(showError);
    } catch (error) {
      if (dialog.open) byId('action-error').textContent = error.message;
      else showError(error);
    } finally { submitAction.disabled = false; }
  };
  window.addEventListener('focus', () => run(users));
  window.addEventListener('storage', event => {
    if (event.key !== 'shiguang.auth.changed') return;
    workspace.hidden = true;
    loadingUsers++; loadingIssues++; loadingAudit++;
    if (dialog.open) dialog.close();
    for (const id of ['users', 'issues', 'audit']) byId(id).replaceChildren();
    run(async () => { await users(); await Promise.all([issues(), audit()]); });
  });
  users().then(() => { notice.textContent = ''; return Promise.all([issues(), audit()]); }).catch(showError);
})();
