// 两个本机页面共用网页配对码。每次发送业务数据前先确认当前服务仍匹配。
(() => {
  'use strict';
  const storageKey = 'radar-web-code-v1';
  const localOnly = {cache: 'no-store', mode: 'same-origin', credentials: 'omit', redirect: 'error'};
  let memoryCode, pending;

  function savedCode() {
    if (memoryCode !== undefined) return memoryCode;
    try { return localStorage.getItem(storageKey) || ''; }
    catch { return ''; }
  }

  function remember(code) {
    try {
      if (code) localStorage.setItem(storageKey, code);
      else localStorage.removeItem(storageKey);
      memoryCode = undefined;
    } catch { memoryCode = code; } // 浏览器禁止存储或配额已满时，只在当前页面记住。
  }

  async function verified(code) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
    const digest = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
    let health;
    try {
      const response = await fetch('/health', {...localOnly, signal: AbortSignal.timeout(5000)});
      if (response.ok) health = await response.json();
    } catch { /* 下方统一显示恢复方法。 */ }
    if (health?.ok !== true || health.app !== 'keyword-site-radar' ||
        typeof health.version !== 'string' || !health.version ||
        typeof health.webId !== 'string' || !/^[a-f0-9]{64}$/.test(health.webId)) {
      throw Error('无法确认本机服务，请在源码目录运行 python3 manage.py restart，再刷新网页。');
    }
    return Boolean(code) && digest === health.webId;
  }

  function askForCode() {
    const dialog = document.createElement('dialog');
    dialog.id = 'web-pairing';
    dialog.setAttribute('aria-labelledby', 'web-pair-title');
    dialog.setAttribute('aria-describedby', 'web-pair-help');
    dialog.innerHTML = `
      <form autocomplete="off">
        <h2 id="web-pair-title">连接本机词库和外链库</h2>
        <p id="web-pair-help">在源码目录打开终端，运行下面的命令，复制其中的「网页配对码」。</p>
        <code>python3 manage.py pair</code>
        <label for="web-pair-code">网页配对码</label>
        <input id="web-pair-code" type="password" autocomplete="off" required autofocus aria-describedby="web-pair-error">
        <p>配对后，此浏览器会记住配对码。请勿在共用浏览器中保存。</p>
        <p id="web-pair-error" role="alert"></p>
        <div><button id="web-pair-cancel" type="button">取消</button>
          <button id="web-pair-submit" type="submit">配对</button></div>
      </form>`;
    document.body.append(dialog);
    const field = dialog.querySelector('input');
    const submit = dialog.querySelector('#web-pair-submit');
    const error = dialog.querySelector('#web-pair-error');
    return new Promise((resolve, reject) => {
      dialog.onkeydown = event => event.stopPropagation();
      dialog.querySelector('#web-pair-cancel').onclick = () => dialog.close();
      let accepted;
      dialog.onclose = () => {
        field.value = '';
        dialog.remove();
        if (accepted) resolve(accepted);
        else reject(Error('未完成网页配对，点「刷新」可重新输入配对码。'));
      };
      dialog.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled) return;
        const code = field.value.trim();
        field.readOnly = submit.disabled = true;
        error.textContent = '';
        try {
          const valid = await verified(code);
          if (!dialog.open) return;
          if (valid) {
            remember(code);
            accepted = code;
            dialog.close();
            return;
          }
          error.textContent = '配对码不匹配，请重新复制网页配对码，勿使用插件配对码。';
        } catch (e) { error.textContent = e.message; }
        field.readOnly = submit.disabled = false;
        field.focus();
        field.select();
      };
      dialog.showModal();
    });
  }

  async function pairedCode() {
    const code = savedCode();
    if (await verified(code)) return code;
    pending ??= askForCode().finally(() => { pending = null; });
    return pending;
  }

  window.radarPost = async (path, data) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const code = await pairedCode();
      const response = await fetch(path, {...localOnly, method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-Page-Helper-Web': '1', 'X-Radar-Key': code},
        body: JSON.stringify(data)});
      if (response.status !== 401) return response;
      if (savedCode() === code) remember('');
    }
    throw Error('本机服务未接受网页配对码，请重新运行 python3 manage.py pair，再刷新网页。');
  };
})();
