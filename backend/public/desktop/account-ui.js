(() => {
  'use strict';
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const api = async (url, options = {}) => {
    const response = await fetch(url, { credentials: 'same-origin', ...options,
      headers: options.body ? { 'content-type': 'application/json', ...(options.headers || {}) } : options.headers });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error?.message || '请求没有完成');
    return payload;
  };
  const icon = (name) => `<img src="/desktop/assets/${name}.svg" alt="">`;
  const valueText = (item) => Array.isArray(item.value) ? item.value.join('、') : String(item.value ?? '');
  const keyLabel = (key) => ({ style:'设计', material:'穿着', color:'颜色', scene:'场景', dislikes:'不喜欢', maxPrice:'常用预算' })[key] || key;

  class AccountUI {
    constructor() {
      this.user = null; this.preferences = []; this.settings = {}; this.mode = 'login';
      this.identityVersion = 0;
      window.addEventListener('storage', event => {
        if (event.key !== 'shiguang.auth.changed') return;
        this.close();
        this.onIdentity?.(null);
        this.init();
      });
      window.addEventListener('focus', () => this.init());
      window.addEventListener('pageshow', event => {
        if (!event.persisted) return;
        this.onIdentity?.(null);
        this.init();
      });
    }
    setIdentity(user, notify = false) {
      const changed = this.user?.id !== user?.id;
      this.identityVersion++;
      this.user = user;
      if (changed) { this.preferences = []; this.settings = {}; this.close(); }
      this.onIdentity?.(user?.id || 'guest');
      this.updateAccountButton();
      if (notify) try { localStorage.setItem('shiguang.auth.changed', crypto.randomUUID()); } catch {}
    }
    async init() {
      const version = ++this.identityVersion;
      try {
        const payload = await api('/api/auth/session');
        if (this.identityVersion === version) this.setIdentity(payload.user || null);
      } catch {
        if (this.identityVersion === version) this.onIdentity?.(null);
      }
    }
    updateAccountButton() {
      const button = document.querySelector('.rail-account');
      if (!button) return;
      button.classList.toggle('is-signed-in', !!this.user);
      button.setAttribute('aria-label', this.user ? `${this.user.nickname} 的个人空间` : '登录或注册');
    }
    async refresh() {
      if (!this.user) return;
      const userId = this.user.id;
      const [me, prefs] = await Promise.all([api('/api/me'), api('/api/me/preferences')]);
      if (this.user?.id !== userId || me.user.id !== userId) return;
      this.user = me.user; this.settings = me.settings; this.preferences = prefs.items || [];
      this.updateAccountButton();
    }
    async open() {
      if (this.user) await this.init();
      if (!this.user) { this.renderLoginDrawer(); return; }
      const userId = this.user.id;
      await this.refresh().catch(() => this.init());
      if (this.user?.id === userId) this.renderProfileDrawer();
      else if (!this.user) this.renderLoginDrawer();
    }
    close() {
      document.querySelector('.account-overlay')?.remove();
      document.querySelector('.profile-app')?.remove();
      if (this.escapeHandler) document.removeEventListener('keydown', this.escapeHandler);
      this.escapeHandler = null;
      document.body.classList.remove('account-active');
      document.querySelector('.rail-account')?.focus();
    }
    shell(content, label = '个人空间') {
      this.close();
      const overlay = document.createElement('div'); overlay.className = 'account-overlay';
      overlay.innerHTML = `<button class="account-scrim" aria-label="关闭${esc(label)}"></button><aside class="account-drawer" aria-label="${esc(label)}">${content}</aside>`;
      document.body.append(overlay);
      document.body.classList.add('account-active');
      overlay.querySelector('.account-scrim').onclick = () => this.close();
      overlay.querySelector('[data-account-close]')?.addEventListener('click', () => this.close());
      this.escapeHandler = (event) => { if (event.key === 'Escape') this.close(); };
      document.addEventListener('keydown', this.escapeHandler);
      return overlay;
    }
    renderLoginDrawer(register = false) {
      this.mode = register ? 'register' : 'login';
      const overlay = this.shell(`<header class="drawer-head"><h2>${register?'创建账号':'登录拾光'}</h2><button data-account-close aria-label="关闭">${icon('x')}</button></header>
        <div class="auth-panel"><span class="auth-brand-ring" aria-hidden="true"></span><h3>${register?'从这里开始':'欢迎回来'}</h3><p>${register?'保存你的偏好，让每次挑选都更省心。':'登录后，偏好与记忆会一直陪着你。'}</p>
        <form class="auth-form">${register?'<label>昵称<input name="nickname" autocomplete="nickname" maxlength="32" placeholder="希望拾光怎么称呼你"></label>':''}
          <label>用户名<input name="loginName" autocomplete="username" required minlength="3" maxlength="32" placeholder="输入用户名"></label>
          <label>密码<span class="password-wrap"><input name="password" type="password" autocomplete="${register?'new-password':'current-password'}" required minlength="8" maxlength="128" placeholder="输入密码"><button type="button" class="password-eye" aria-label="显示密码">显示</button></span></label>
          ${register?'':'<button type="button" class="auth-forgot">忘记密码？</button>'}<p class="auth-error" role="alert"></p>
          <button class="auth-submit">${register?'注册并登录':'登录'}</button>
        </form>
        <p class="auth-switch">${register?'已有账号？':'还没有账号？'} <button data-switch-auth>${register?'登录':'注册'}</button></p>
        <button class="auth-skip" data-account-close>先逛逛，暂不登录</button></div>`, register ? '注册' : '登录');
      const form = overlay.querySelector('form');
      overlay.querySelector('[data-switch-auth]').onclick = () => this.renderLoginDrawer(!register);
      overlay.querySelector('.password-eye').onclick = (event) => { const input = form.elements.password; input.type = input.type === 'password' ? 'text' : 'password'; event.currentTarget.textContent = input.type === 'password' ? '显示' : '隐藏'; };
      overlay.querySelector('.auth-forgot')?.addEventListener('click', () => { overlay.querySelector('.auth-error').textContent = '本地版本请重新注册测试账号；正式部署可接入邮箱找回。'; });
      form.onsubmit = async (event) => {
        event.preventDefault(); const data = Object.fromEntries(new FormData(form)); const button = form.querySelector('.auth-submit');
        button.disabled = true; overlay.querySelector('.auth-error').textContent = '';
        try {
          const payload = await api(register ? '/api/auth/register' : '/api/auth/login', { method:'POST', body:JSON.stringify({ ...data, deviceLabel:navigator.platform || '当前浏览器' }) });
          this.setIdentity(payload.user, true);
          await this.refresh().catch(() => this.init());
          if (this.user?.id === payload.user.id) this.renderProfileDrawer();
        } catch (error) { overlay.querySelector('.auth-error').textContent = error.message; button.disabled = false; }
      };
      requestAnimationFrame(() => form.elements[register ? 'nickname' : 'loginName']?.focus());
    }
    avatar() { return this.user?.avatarData ? `<img src="${esc(this.user.avatarData)}" alt="${esc(this.user.nickname)} 的头像">` : `<span>${esc((this.user?.nickname || 'K').slice(0, 1).toUpperCase())}</span>`; }
    portraitHtml() {
      const value = this.user?.portrait || '喜欢简单，也讲究一点。';
      return value === '喜欢简单，也讲究一点。' ? '喜欢简单，<br>也讲究一点。' : esc(value);
    }
    renderProfileDrawer() {
      const tags = (this.user.preferenceSummary || []).slice(0, 3).join(' · ') || '还没有设置偏好';
      const overlay = this.shell(`<header class="drawer-head"><h2>我的空间</h2><button data-account-close aria-label="关闭">${icon('x')}</button></header>
        <section class="profile-drawer-body"><div class="profile-identity"><div class="profile-avatar">${this.avatar()}</div><div><h3>${esc(this.user.nickname)}</h3><button data-profile-edit>编辑资料</button></div></div>
        <div class="profile-portrait"><h4>${esc(this.user.portrait || '拾光正在慢慢了解你的购物风格')}</h4><p>拾光对你的了解，可以随时修改。</p><button data-portrait-edit>修改画像 ↗</button></div>
        <nav class="profile-links"><button data-profile-page="preferences"><span><b>我的偏好</b><small>${esc(tags)}</small></span><i>›</i></button>
          <button data-profile-page="memories"><span><b>记忆</b><small>查看拾光记住的事</small></span><i>›</i></button>
          <button data-profile-page="security"><span><b>账号与安全</b><small>头像、密码与登录设备</small></span><i>›</i></button></nav>
        <button class="profile-logout">退出登录</button></section>`, '我的空间');
      overlay.querySelector('[data-profile-page="preferences"]').onclick = () => this.showPreferences();
      overlay.querySelector('[data-profile-page="memories"]').onclick = () => this.renderMemoryDrawer();
      overlay.querySelectorAll('[data-profile-page="security"], [data-profile-edit]').forEach(button => button.onclick = () => this.renderSecurityDrawer());
      overlay.querySelector('[data-portrait-edit]').onclick = () => this.editPortrait();
      overlay.querySelector('.profile-logout').onclick = async () => { await api('/api/auth/logout', { method:'POST', body:'{}' }); this.setIdentity(null, true); this.renderLoginDrawer(); };
    }
    async editPortrait() {
      const value = window.prompt('用一句积极的话描述你的购物风格', this.user.portrait || '');
      if (value === null) return;
      const payload = await api('/api/me', { method:'PATCH', body:JSON.stringify({ portrait:value }) }); this.user = payload.user; this.renderProfileDrawer();
    }
    async showPreferences() {
      await this.refresh(); this.close();
      const page = document.createElement('div'); page.className = 'profile-app';
      page.innerHTML = `<aside class="preference-sidebar"><div class="preference-brand"><span class="preference-brand-ring"></span><strong>拾光</strong></div>
        <nav><button data-go-shop>去购物</button><button class="active">我的偏好</button><button data-go-memory>记忆</button></nav>
        <button class="preference-settings" data-go-security>账号设置</button><button class="preference-user"><span class="mini-avatar">${this.avatar()}</span>${esc(this.user.nickname)}</button></aside>
        <main class="preferences-main"><header><h1>我的偏好</h1><span>你的购物档案</span></header>
        <section class="preference-hero"><div><p>${esc(this.user.nickname)} 的购物风格</p><h2>${this.portraitHtml()}</h2><p class="hero-copy">实用是底色，质感是加分项。<br>这是拾光慢慢认识的你。</p><button data-edit-portrait>调整我的画像 ↗</button></div><img src="/desktop/assets/preference-still-life.png" alt="暖色织物与陶瓷花瓶"></section>
        <section class="preference-list"><header><h2>常用偏好</h2><button data-add-preference>⊕&nbsp; 添加</button></header><div class="preference-rows">${this.preferenceRows()}</div></section>
        <footer><span>每次购物，你都可以有新的想法。</span><button class="save-preferences">偏好已保存</button></footer></main>`;
      document.body.append(page);
      document.body.classList.add('account-active');
      page.querySelector('[data-go-shop]').onclick = () => this.close();
      page.querySelector('[data-go-memory]').onclick = () => this.renderMemoryDrawer();
      page.querySelector('[data-go-security]').onclick = () => this.renderSecurityDrawer();
      page.querySelector('[data-edit-portrait]').onclick = () => this.editPortrait().then(() => this.showPreferences());
      page.querySelector('[data-add-preference]').onclick = () => this.preferenceEditor();
      page.querySelectorAll('[data-preference-id]').forEach(button => button.onclick = () => this.preferenceEditor(this.preferences.find(item => item.id === button.dataset.preferenceId)));
    }
    preferenceRows() {
      if (!this.preferences.length) return `<div class="preferences-empty"><b>还没有常用偏好</b><span>添加材质、风格或使用习惯，新对话就能直接参考。</span></div>`;
      return this.preferences.slice(0, 8).map(item => `<button data-preference-id="${esc(item.id)}"><b>${esc(item.category || keyLabel(item.key))}</b><span>${esc(valueText(item))}</span><i>›</i></button>`).join('');
    }
    preferenceEditor(item = null) {
      const dialog = document.createElement('dialog'); dialog.className = 'preference-dialog';
      dialog.innerHTML = `<form method="dialog"><header><h2>${item?'编辑偏好':'添加偏好'}</h2><button value="cancel" aria-label="关闭">${icon('x')}</button></header>
        <label>偏好分类<input name="category" maxlength="40" value="${esc(item?.category || '')}" placeholder="例如：穿着、设计、数码"></label>
        <label>偏好类型<select name="key"><option value="style">风格</option><option value="material">材质</option><option value="color">颜色</option><option value="scene">场景</option><option value="dislikes">不喜欢</option><option value="maxPrice">常用预算</option></select></label>
        <label>偏好内容<input name="value" maxlength="100" value="${esc(valueText(item || {}))}" placeholder="例如：棉质、宽松"></label>
        <label class="pin-row"><input type="checkbox" name="pinned" ${item?.pinned?'checked':''}> 固定这条偏好，不随自动学习修改</label><p class="dialog-error"></p>
        <footer>${item?'<button type="button" class="delete-preference">删除</button>':'<span></span>'}<div><button value="cancel">取消</button><button type="button" class="primary-save">保存</button></div></footer></form>`;
      document.body.append(dialog); dialog.showModal(); dialog.querySelector('select').value = item?.key || 'style';
      dialog.onclose = () => dialog.remove();
      dialog.querySelector('.primary-save').onclick = async () => {
        const form = dialog.querySelector('form'), data = Object.fromEntries(new FormData(form));
        const payload = { category:data.category, key:data.key, value:data.key==='maxPrice'?Number(data.value):data.value.split(/[、,，]/).map(v=>v.trim()).filter(Boolean), pinned:form.elements.pinned.checked, expectedVersion:item?.version };
        try { await api(item?`/api/me/preferences/${item.id}`:'/api/me/preferences', { method:item?'PATCH':'POST', body:JSON.stringify(payload) }); dialog.close(); await this.showPreferences(); }
        catch (error) { dialog.querySelector('.dialog-error').textContent = error.message; }
      };
      dialog.querySelector('.delete-preference')?.addEventListener('click', async () => { await api(`/api/me/preferences/${item.id}`, { method:'DELETE' }); dialog.close(); await this.showPreferences(); });
    }
    renderMemoryDrawer() {
      this.close(); const items = this.preferences || [];
      const overlay = this.shell(`<header class="drawer-head"><button class="drawer-back" aria-label="返回">‹</button><h2>记忆</h2><button data-account-close aria-label="关闭">${icon('x')}</button></header>
        <section class="memory-drawer"><h3>记住的，都由你决定</h3><p>确认过的偏好会在新的购物对话中继续使用。</p>
        <label class="memory-toggle"><span><b>跨会话记忆</b><small>新对话沿用已确认偏好</small></span><input type="checkbox" data-setting="memoryEnabled" ${this.settings.memoryEnabled?'checked':''}></label>
        <label class="memory-toggle"><span><b>自动学习偏好</b><small>从明确表达中逐步完善偏好</small></span><input type="checkbox" data-setting="autoLearnEnabled" ${this.settings.autoLearnEnabled?'checked':''}></label>
        <div class="memory-items">${items.length?items.map(item=>`<div><span><b>${esc(item.category)}</b><small>${esc(valueText(item))}</small></span><button data-memory-delete="${esc(item.id)}">删除</button></div>`).join(''):'<p class="memory-empty">还没有长期记忆。</p>'}</div>
        <button class="clear-memories">清空长期记忆</button></section>`, '记忆管理');
      overlay.querySelector('.drawer-back').onclick = () => this.renderProfileDrawer();
      overlay.querySelectorAll('[data-setting]').forEach(input => input.onchange = async () => { this.settings = (await api('/api/me/memory-settings', { method:'PATCH', body:JSON.stringify({ [input.dataset.setting]:input.checked }) })).settings; });
      overlay.querySelectorAll('[data-memory-delete]').forEach(button => button.onclick = async () => { await api(`/api/me/memories/${button.dataset.memoryDelete}`, { method:'DELETE' }); await this.refresh(); this.renderMemoryDrawer(); });
      overlay.querySelector('.clear-memories').onclick = async () => { if (!confirm('清空后，现有长期偏好将不再用于推荐。聊天记录会保留。')) return; await api('/api/me/memories', { method:'DELETE' }); await this.refresh(); this.renderMemoryDrawer(); };
    }
    async renderSecurityDrawer() {
      await this.refresh(); const devices = await api('/api/me/devices');
      const overlay = this.shell(`<header class="drawer-head"><button class="drawer-back" aria-label="返回">‹</button><h2>账号与安全</h2><button data-account-close aria-label="关闭">${icon('x')}</button></header>
        <section class="security-drawer"><div class="security-avatar"><div class="profile-avatar">${this.avatar()}</div><label>更换头像<input type="file" accept="image/png,image/jpeg,image/webp" hidden></label></div>
        <form class="profile-form"><label>昵称<input name="nickname" value="${esc(this.user.nickname)}" maxlength="32"></label><label>登录用户名<input value="${esc(this.user.loginName)}" disabled></label><button>保存资料</button><p role="alert"></p></form>
        <details class="password-change"><summary>修改密码</summary><form><label>当前密码<input name="currentPassword" type="password" autocomplete="current-password"></label><label>新密码<input name="newPassword" type="password" minlength="8" autocomplete="new-password"></label><button>更新密码</button><p role="alert"></p></form></details>
        <h3>已登录设备</h3><div class="device-list">${devices.items.map(device=>`<div><span><b>${esc(device.label)}</b><small>${device.current?'当前设备':'已登录'}</small></span>${device.current?'':`<button data-device="${esc(device.id)}">退出此设备</button>`}</div>`).join('')}</div></section>`, '账号与安全');
      overlay.querySelector('.drawer-back').onclick = () => this.renderProfileDrawer();
      const form = overlay.querySelector('form'); form.onsubmit = async event => { event.preventDefault(); try { this.user = (await api('/api/me', {method:'PATCH',body:JSON.stringify({nickname:form.elements.nickname.value})})).user; form.querySelector('p').textContent='已保存'; } catch(error){form.querySelector('p').textContent=error.message;} };
      const passwordForm = overlay.querySelector('.password-change form'); passwordForm.onsubmit = async event => { event.preventDefault(); try { await api('/api/me/password',{method:'PUT',body:JSON.stringify(Object.fromEntries(new FormData(passwordForm)))}); passwordForm.reset(); passwordForm.querySelector('p').textContent='密码已更新，其他设备已退出'; } catch(error){passwordForm.querySelector('p').textContent=error.message;} };
      overlay.querySelector('input[type=file]').onchange = event => { const file=event.target.files[0]; if(!file)return; const reader=new FileReader(); reader.onload=async()=>{try{this.user=(await api('/api/me',{method:'PATCH',body:JSON.stringify({avatarData:reader.result})})).user;this.renderSecurityDrawer();}catch(error){alert(error.message);}}; reader.readAsDataURL(file); };
      overlay.querySelectorAll('[data-device]').forEach(button=>button.onclick=async()=>{await api(`/api/me/devices/${button.dataset.device}`,{method:'DELETE'});this.renderSecurityDrawer();});
    }
  }
  window.ShiguangAccountUI = new AccountUI();
})();
