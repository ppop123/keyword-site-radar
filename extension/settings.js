(() => {
  const settings = document.querySelector('#settings');
  const entry = document.querySelector('#open-settings');
  const stateCopy = {
    ready: '已启用',
    disabled: '已停用（不会使用原有密钥）',
    missing: '未配置',
    key_renewal: '需重新填写密钥（接口地址已更改）',
    model_error: '模型设置无效，请重新填写',
    config_error: '设置文件无法读取，可选接口已停用',
  };
  const errorCopy = {
    key_required: '接口地址已更改，请重新填写 API 密钥',
    stale: '设置已在另一侧栏更改',
    dr_busy: 'DR4 查询进行中，请稍后再保存',
    file_invalid: stateCopy.config_error,
    save_failed: '保存失败，修改未保存',
    invalid: '请检查设置字段',
  };
  const checkCopy = {
    ok: '连接正常',
    auth_failed: '密钥被拒绝',
    unreachable: '无法连接',
    timeout: '连接超时',
    invalid_reply: '返回内容无效',
    redirect_refused: '已拒绝重定向',
    http_error: '接口返回错误',
    unsupported: '此接口不支持模型列表测试',
    disabled: stateCopy.disabled,
    missing: stateCopy.missing,
    key_renewal: stateCopy.key_renewal,
  };
  let revision, pendingSave, typeSafeStamp;
  const firstUseKey = 'setup-dismissed-v1';
  const sources = [
    ['new.web.cafe', '找词', '/keywords', '可离线看预置词库。登录并确认能查看中文词库后，回到「找词」点「增量更新」。'],
    ['sim.3ue.co', '热词、Stripe 站和托管站', '/', '预置站点可离线浏览。采集时请登录，确认能查看中文关键词、引荐网站或自然着陆页报表。'],
    ['sem.3ue.co', '域名外链', '/', '打开 Semrush 外链报表，查询方式选域名。'],
    ['app.ahrefs.com', 'Ahrefs', '/', '用英文版打开 Referring domains 或 Organic keywords。'],
    ['trends.google.com', 'Google Trends', '/trends/explore', '打开「探索」并搜索一个词，支持中英文相关查询。'],
  ];

  function setupMarkup() {
    return `<section class="readiness" data-readiness aria-labelledby="setup-title">
      <div class="setup-row"><h2 id="setup-title">使用前检查</h2>
        <button type="button" class="btn" data-refresh>重新检查</button></div>
      <p data-service role="status">正在连接本机服务…</p>
      <p>Chrome 访问本机服务 · <span data-access data-local-access>检查中</span></p>
      <p data-command hidden>在项目文件夹里打开终端，运行 <code></code> 后点「重新检查」。</p>
      <div data-pair hidden>
        <p>在源码目录的终端运行以下命令，复制插件配对码。请勿分享。<code>python3 manage.py pair</code></p>
        <div class="setup-row"><input class="search" data-pair-code type="password" autocomplete="off"
          aria-label="插件配对码" placeholder="粘贴插件配对码" maxlength="64">
          <button type="button" class="btn primary" data-connect>配对</button></div>
        <p role="status" data-pair-error></p>
      </div>
      <p data-permission-help hidden>在扩展程序的「详情 → 网站访问权限」允许访问 127.0.0.1，再重新检查。</p>
      <h3>选择要用的网站</h3>
      <p data-current>正在检查当前页…</p>
      <p>一个网站用不了，其他网站可以照常用。这里只查 Chrome 权限，不打开网站或验证账号。</p>
      <ul>${sources.map(([host, name, path, help]) => `<li data-site="${host}">
        <div class="setup-row"><strong>${name}</strong><span data-access>检查中</span></div>
        <a href="https://${host}${path}" target="_blank" rel="noopener noreferrer">${host}</a> · ${help}
      </li>`).join('')}</ul>
      <p data-site-help hidden>缺少权限时，在扩展程序的「详情 → 网站访问权限」允许要用的网站，再刷新报表。</p>
      <p>若网站显示登录页面，请先登录。若提示升级会员或无权查看，请核对账号权限。仅凭空表无法判断原因。</p>
      <h3>可选接口</h3>
      <p data-providers>正在读取本机配置…</p>
      <p>无需配置接口也能采集和导出。启用后会把相关内容发给服务商，可能产生费用。这里不测试连接。</p>
    </section>`;
  }

  async function checkSources(root) {
    const current = root.querySelector('[data-current]');
    const tab = async () => {
      let source;
      try {
        const [active] = await chrome.tabs.query({active: true, currentWindow: true});
        if (active?.url) {
          const url = new URL(active.url);
          source = sources.find(([host]) => url.origin === 'https://' + host);
          current.textContent = source ? '当前页为 ' + source[0] + ' · ' + source[1] : '当前页不在下列网站中';
          return;
        }
      } catch { /* 无法读取活动页时，不猜测网址或账号状态。 */ }
      current.textContent = '当前页未知，请切到报表后重新检查。';
    };
    const check = async (origin, access) => {
      let allowed;
      try {
        allowed = await chrome.permissions.contains({origins: [origin + '/*']});
      } catch { /* 访问权限无法查询时仍展示使用说明。 */ }
      access.textContent = allowed === true ? '已允许' : allowed === false ? '未允许' : '权限未知';
      access.dataset.access = allowed === true ? 'allowed' : allowed === false ? 'denied' : 'unknown';
    };
    await Promise.all([tab(), check(API, root.querySelector('[data-local-access]')),
      ...sources.map(([host]) => check('https://' + host, root.querySelector(`[data-site="${host}"] [data-access]`)))]);
    root.querySelector('[data-permission-help]').hidden = !root.querySelector('[data-local-access][data-access="denied"]');
    root.querySelector('[data-site-help]').hidden = !root.querySelector('[data-site] [data-access="denied"]');
  }

  async function checkService() {
    let response;
    try {
      response = await fetch(API + '/health', {
        method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3500),
      });
    } catch {
      return {message: '本机服务未连接', action: 'start'};
    }
    const data = response.ok && await response.json().catch(() => null);
    if (data?.ok !== true || data.app !== 'keyword-site-radar' || typeof data.version !== 'string' || !data.version)
      return {message: '无法确认本机服务，请检查是否启动了本项目。', action: 'restart'};
    const expected = window.chrome?.runtime?.getManifest?.()?.version;
    if (expected && data.version !== expected)
      return {message: `本机服务 ${data.version} 与插件 ${expected} 版本不一致，请重新加载同一份插件并重启服务。`, action: 'restart'};
    try {
      if (!await RadarLocal.paired(data)) return {message: '本机服务尚未配对', action: 'pair'};
    } catch {
      return {message: '无法读取插件配对记录，请重新检查。', action: 'pair'};
    }
    return {message: '本机服务已连接 · ' + data.version + (expected ? '' : '（插件版本未知）')};
  }

  function showService(root, service) {
    const text = root.querySelector('[data-service]');
    text.textContent = service.message;
    text.toggleAttribute('data-error', !!service.action);
    const command = root.querySelector('[data-command]');
    command.hidden = !service.action || service.action === 'pair';
    root.querySelector('[data-pair]').hidden = service.action !== 'pair';
    command.querySelector('code').textContent = service.action ? 'python3 manage.py ' + service.action : '';
  }

  function validState(state) {
    return state?.v === 1 && Number.isInteger(state.rev) &&
      ['gateway', 'dataforseo', 'typesafe'].every(provider => Object.hasOwn(stateCopy, state[provider]?.state));
  }

  function showProviders(root, state) {
    const describe = (item, model) => item.state === 'ready'
      ? (model && !item[model] ? '未配置' : '已配置')
      : item.state === 'disabled' ? '已停用' : stateCopy[item.state];
    root.querySelector('[data-providers]').textContent = [
      '需求说明 ' + describe(state.gateway, 'needsModel'), '域名建议 ' + describe(state.gateway, 'suggestModel'),
      'DataForSEO · Trends KD ' + describe(state.dataforseo), '竞对在线发现 ' + describe({state:state.dataforseo.competitorState || 'disabled'}),
      '找词自动补月量 ' + describe({state:state.dataforseo.volumeState || 'disabled'}),
      'TypeSafe ' + describe(state.typesafe),
      'Ahrefs DR4 ' + (state.ahrefs ? describe(state.ahrefs) : '请重启新版服务'),
    ].join(' · ');
  }

  function reconcileTypeSafe(value, saved = false) {
    const stamp = JSON.stringify([value.enabled, value.state, value.savedAt, value.keySet, value.keyFrom]);
    const changed = saved || (typeSafeStamp !== undefined && typeSafeStamp !== stamp);
    typeSafeStamp = stamp;
    const off = { ready: '', disabled: 'TypeSafe 已在设置中停用', missing: '未配置 TypeSafe 密钥' };
    window.PanelHold.reconcileJudgeOff(off[value.state] ?? stateCopy[value.state], changed);
  }

  // 只传变更通知，其他侧栏重新读取服务端公开配置。
  const typeSafeChannel = new BroadcastChannel('page-helper-typesafe');
  let changeSeq = 0;
  typeSafeChannel.onmessage = async () => {
    const seq = ++changeSeq;
    const {status, body} = await post('state', {});
    if (seq === changeSeq && status === 200 && body?.typesafe) reconcileTypeSafe(body.typesafe, true);
  };

  async function post(action, draft) {
    try {
      const response = await RadarLocal.request(API + '/settings/api/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Page-Helper': '1' },
        body: JSON.stringify(draft),
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    } catch {
      return { status: 0 };
    }
  }

  function responseError({ status, body }, fallback) {
    if (status === 404) return '本机服务需要更新并重启';
    if (status === 0) return '无法连接本机服务';
    return Object.hasOwn(errorCopy, body?.error) ? errorCopy[body.error] : fallback;
  }

  function origin(value) {
    try {
      const u = new URL(value);
      if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !/[?#]/.test(value)) return u.origin;
    } catch { /* 无法解析的地址由服务校验。 */ }
    return null;
  }

  function updateSaveButtons() {
    for (const button of settings.querySelectorAll('button[type=submit]')) button.disabled = !!pendingSave;
  }

  function clearSecrets() {
    for (const input of settings.querySelectorAll('input[type=password]')) input.value = '';
  }

  function bindForm(form, initial) {
    const provider = form.dataset.provider;
    const enabled = form.elements.enabled;
    const options = [form.elements.competitorEnabled, form.elements.volumeEnabled].filter(Boolean);
    const inputs = [...form.querySelectorAll('.search')];
    const secret = form.querySelector('input[type=password]');
    const fieldset = form.querySelector('fieldset');
    const status = form.querySelector('[data-state]');
    const dirty = form.querySelector('[data-dirty]');
    const result = form.querySelector('[data-result]');
    const models = form.querySelector('datalist');
    const check = form.querySelector('[data-check]');
    const reload = form.querySelector('[data-reload]');
    let baseline, draftGeneration = 0;

    function showResult(message, error = false, canReload = false) {
      result.textContent = message;
      result.toggleAttribute('data-error', error);
      reload.hidden = !canReload;
    }

    function applyBaseline(value) {
      baseline = value;
      enabled.checked = enabled.defaultChecked = value.enabled;
      for (const option of options) option.checked = option.defaultChecked = value[option.name] === true;
      for (const input of inputs) {
        input.value = input.defaultValue = input === secret ? '' : value[input.name] || '';
      }
      secret.placeholder = value[secret.name + 'Set'] ? '已设置，留空不改' : '未设置';
      status.textContent = stateCopy[value.state];
      if (provider === 'dataforseo') {
        const describe = state => state === 'disabled' ? '已停用' : stateCopy[state];
        status.textContent = 'Trends KD ' + describe(value.state) + ' · 竞对 ' + describe(value.competitorState || 'disabled')
          + ' · 找词月量 ' + describe(value.volumeState || 'disabled');
      }
      if (value.baseRedacted) status.textContent += ' · 原接口地址已隐藏，请填写新地址';
      dirty.hidden = true;
      fieldset.disabled = value.state === 'config_error';
    }

    function changes() {
      const patch = {};
      for (const option of options) {
        if (option.checked !== option.defaultChecked) patch[option.name] = option.checked;
      }
      for (const input of inputs) {
        if (input.value !== input.defaultValue) patch[input.name] = input.value;
      }
      return patch;
    }

    function invalidateCheck() {
      ++draftGeneration;
      models?.replaceChildren();
      check.disabled = false;
    }

    async function submit(action) {
      const fields = changes();
      if (provider === 'gateway' && fields.base && !fields.key) {
        const next = origin(fields.base), previous = origin(baseline.base);
        if (next && next !== previous && (previous || (baseline.enabled && !baseline.baseRedacted))) {
          showResult(errorCopy.key_required, true);
          return;
        }
      }
      const isSave = action === 'save';
      invalidateCheck();
      const generation = draftGeneration;
      if (isSave) {
        fieldset.disabled = true;
      } else {
        check.disabled = true;
      }
      showResult(isSave ? '正在保存…' : '正在测试…');
      const service = await checkService();
      if (!form.isConnected || generation !== draftGeneration) return;
      showService(settings, service);
      if (service.action) {
        fieldset.disabled = false;
        check.disabled = false;
        showResult('请先恢复本机服务，然后重试。', true);
        return;
      }
      const reply = await post(action, { provider, rev: revision, enabled: enabled.checked, ...fields });
      const { body, status: httpStatus } = reply;
      if (isSave) {
        fieldset.disabled = false;
        if (httpStatus === 200 && body?.ok === true && validState(body.state)) {
          const committed = body.state[provider];
          if (provider === 'typesafe') {
            ++changeSeq;
            reconcileTypeSafe(committed, true);
            typeSafeChannel.postMessage('saved');
          }
          if (provider === 'gateway' || provider === 'dataforseo') void window.TrendsPanel.invalidateConfig();
          if (!form.isConnected) return;
          revision = body.state.rev;
          applyBaseline(committed);
          showProviders(settings, body.state);
          showResult('已保存，下次请求生效');
          return;
        }
        if (!form.isConnected) return;
        const unknown = httpStatus === 0 || (httpStatus >= 200 && httpStatus < 300);
        const uncertain = '未能确认保存结果，请重新载入后检查';
        const message = httpStatus === 0 ? '无法连接本机服务，' + uncertain :
          unknown ? uncertain : responseError(reply, '保存失败');
        showResult(message, true, unknown || body?.error === 'stale');
        return;
      }
      if (!form.isConnected || generation !== draftGeneration) return;
      check.disabled = false;
      if (httpStatus !== 200 || !body) {
        showResult(responseError(reply, '测试失败'), true, body?.error === 'stale');
      } else if (body.result === 'local_only') {
        const detail = body.localCheck === 'missing' ? ' · 未设置密钥' : body.localCheck === 'invalid' ? ' · 密钥格式无效' : '';
        showResult('仅检查本机配置，未连接 ' + (provider === 'ahrefs' ? 'Ahrefs' : 'TypeSafe') + detail, !!detail);
      } else if (body.result === 'ok' && models && Array.isArray(body.models)) {
        models.replaceChildren(...body.models.map(model => new Option(model, model)));
        showResult(`连接正常 · 可用模型 ${body.models.length} 个`);
      } else {
        const message = Object.hasOwn(checkCopy, body.result) ? checkCopy[body.result] : '测试失败';
        showResult(message, body.result !== 'ok');
      }
    }

    applyBaseline(initial);
    form.addEventListener('input', () => {
      dirty.hidden = enabled.checked === enabled.defaultChecked && !Object.keys(changes()).length;
      invalidateCheck();
      showResult('');
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (pendingSave) return;
      pendingSave = submit('save').finally(() => {
        pendingSave = undefined;
        updateSaveButtons();
      });
      updateSaveButtons();
    });
    check.addEventListener('click', () => submit('check'));
    reload.addEventListener('click', () => load());
  }

  function formMarkup(provider, title, purpose, fields, check = '测试连接') {
    return `<form data-provider="${provider}" autocomplete="off">
      <h2>${title}</h2>
      <p class="settings-purpose">${purpose}</p>
      <p data-state role="status"></p>
      <p data-dirty hidden>有未保存的修改</p>
      <fieldset>
        <label class="settings-enable"><input name="enabled" type="checkbox">${provider==='dataforseo'?'Trends 自动查询 KD':'启用'}</label>
        ${fields}
        <div class="acts">
          <button type="submit" class="btn primary">保存</button>
          <button type="button" class="btn" data-check>${check}</button>
        </div>
      </fieldset>
      <p data-result role="status"></p>
      <button type="button" class="btn" data-reload hidden>重新载入</button>
    </form>`;
  }

  const secretField = (name, label) => `<label>${label}
    <input class="search" type="password" name="${name}" autocomplete="new-password" spellcheck="false"></label>`;

  async function load(preserveDrafts = false, retrySync = true) {
    const root = settings.querySelector('[data-readiness]');
    const refresh = root.querySelector('[data-refresh]');
    const providers = root.querySelector('[data-providers]');
    const content = settings.querySelector('.settings-content');
    if (refresh.disabled) return;
    refresh.disabled = true;
    const sites = checkSources(root);
    const keep = preserveDrafts && content.querySelector('form');
    if (!keep) {
      clearSecrets();
      content.innerHTML = '<p role="status">正在读取…</p>';
      settings.querySelector('[data-return]').focus();
    }
    providers.textContent = '正在读取本机配置…';
    if (pendingSave) await pendingSave;
    const service = await checkService();
    if (root.isConnected) showService(root, service);
    const { status, body: state } = service.action ? {status: 0} : await post('state', {});
    const ready = status === 200 && validState(state);
    // 用户可能在检查完成前就点了「开始使用」，已恢复的同步不依赖设置页是否仍然打开。
    if (ready && retrySync) window.PanelHold.serviceReady();
    await sites;
    if (!root.isConnected) return;
    refresh.disabled = false;
    if (!ready) {
      providers.textContent = service.action ? '恢复本机服务后可查看接口设置。' :
        responseError({ status, body: state }, '无法读取接口设置，请重新检查。');
      if (!keep) content.replaceChildren();
      return;
    }
    showProviders(root, state);
    if (keep) {
      if (state.rev !== revision) providers.textContent += ' · 设置已更新，返回再打开即可载入。';
      return;
    }
    revision = state.rev;
    reconcileTypeSafe(state.typesafe);
    content.innerHTML = `<p>密钥保存在本机，留空保留已保存的密钥。保存时不会连接第三方。点「测试连接」会把凭据发给对应服务。</p>
      ${formMarkup('gateway', 'AI 需求说明与域名建议（可选）', '按需填写一个或两个模型名，也可先测试连接获取列表。启用后将关键词发给模型服务，用于生成 Trends 需求说明或推荐域名。需求说明选用 GPT 或 Grok 时，「找词」还会自动发送有歧义的 AI 词和描述，复核分类。可能产生费用。', `
        <label>接口地址<input class="search" name="base" maxlength="300" spellcheck="false"></label>
        ${secretField('key', 'API 密钥')}
        <label>需求说明模型<input class="search" name="needsModel" placeholder="留空不生成新说明" maxlength="100" list="settings-models" spellcheck="false"></label>
        <label>域名建议模型<input class="search" name="suggestModel" placeholder="留空不生成新建议" maxlength="100" list="settings-models" spellcheck="false"></label>
        <datalist id="settings-models"></datalist>`)}
      ${formMarkup('dataforseo', 'DataForSEO · KD、竞对与月量（可选）', '三项分别开启。Trends 在采集或补全时自动付费查词。竞对需要逐次确认，才会提交当前域名、相关词及候选站域名，付费查询排名和流量。停用后仍可查看已保存的结果。', `
        <label class="settings-enable"><input name="competitorEnabled" type="checkbox">竞对在线发现</label>
        <label class="settings-enable"><input name="volumeEnabled" type="checkbox" aria-describedby="volume-purpose">找词自动补月量</label>
        <p class="settings-purpose" id="volume-purpose">只在成功更新 Web.Cafe 词库后，向 DataForSEO 提交新收录的原词，按批付费查询美国英语月均搜索量。</p>
        <label>账号<input class="search" name="login" maxlength="200" spellcheck="false"></label>
        ${secretField('password', '密码')}`)}
      ${state.ahrefs ? formMarkup('ahrefs', '外链来源评分 · Ahrefs DR4（可选）', '使用自己的 Ahrefs API 密钥。保存后，在「外链」点「补齐 DR4」，仅把当前结果里缺分或超过 7 天的来源域名发给 Ahrefs。每次最多 1000 个，不发送页面路径。', secretField('key', 'API 密钥'), '检查本机配置') : ''}
      ${formMarkup('typesafe', '关键词品牌识别（可选）', '启用后，打开已联网更新的词库（包括首次拉取、增量更新和全库核对），即使这次不点更新，也可能自动把「长期大词」和「二次爆火」中尚未识别的词发给 TypeSafe，产生费用。其他品牌识别还可能发送相关站名。下方检查仅核对本机配置。', secretField('key', 'API 密钥'), '检查本机配置')}`;
    for (const form of content.querySelectorAll('form')) bindForm(form, state[form.dataset.provider]);
    updateSaveButtons();
  }

  function close() {
    clearSecrets();
    settings.replaceChildren();
    settings.hidden = true;
    if (firstUse) {
      firstUse = false;
      chrome.storage.local.set({[firstUseKey]: true}).catch(() => console.warn('未保存首次使用状态'));
    }
    window.PanelHold.release();
  }

  entry.addEventListener('click', () => {
    if (!settings.hidden) return;
    window.PanelHold.hold();
    settings.innerHTML = `<header class="settings-head">
      <button type="button" class="btn" data-return>${firstUse ? '开始使用' : '← 返回'}</button>
      <h1 id="settings-title">${firstUse ? '新词新站点点通' : '接口设置'}</h1></header>${setupMarkup()}<div class="settings-content"></div>`;
    settings.hidden = false;
    settings.scrollTop = 0;
    settings.querySelector('[data-return]').addEventListener('click', close);
    const connect = settings.querySelector('[data-connect]');
    connect.addEventListener('click', async () => {
      const field = settings.querySelector('[data-pair-code]');
      const error = settings.querySelector('[data-pair-error]');
      connect.disabled = true;
      try {
        await RadarLocal.pair(API, field.value.trim());
        field.value = '';
        error.textContent = '';
        // 配对码已验证并保存。即使用户已返回词库，仍要重试同步。
        window.PanelHold.serviceReady();
        if (connect.isConnected) await load(false, false);
      } catch (e) {
        error.textContent = e.pairing ? '插件配对码不匹配，请检查系统账号和配对码。' : '配对未完成，请检查服务和插件权限。';
      } finally {
        connect.disabled = false;
      }
    });
    settings.querySelector('[data-refresh]').addEventListener('click', () => load(true));
    load();
  });
  document.addEventListener('keydown', event => {
    if (settings.hidden || event.key !== 'Escape') return;
    event.preventDefault();
    close();
  });
  let firstUse = false;
  window.SettingsReady = (async () => {
    if (!window.chrome?.runtime?.id || !chrome.storage?.local?.get || !chrome.storage.local.set) return false;
    try {
      const saved = await chrome.storage.local.get(firstUseKey);
      if (saved[firstUseKey] || !settings.hidden) return false;
    } catch {
      console.warn('无法读取首次使用状态，仍可手动打开设置');
      return false;
    }
    firstUse = true;
    entry.click();
    return true;
  })();
})();
