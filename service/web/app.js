(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const PAGE_SIZE = 100;
  let data = null, route, undo = null, loading = false, readVersion = 0, writing = null, exporting = null;
  let knownReusableRevision, activeRouteHash;
  const views = new Map();
  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  };
  function button(text, action, className) {
    const node = el('button', text, className);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }
  const stamp = value => new Date(value).toISOString().slice(0, 16).replace('T', ' ');
  function parseRoute() {
    const [path, query = ''] = location.hash.slice(1).split('?');
    const params = new URLSearchParams(query);
    const sitePrefix = '/backlinks/common/site/';
    let site = '';
    if (path.startsWith(sitePrefix)) {
      try { site = decodeURIComponent(path.slice(sitePrefix.length)); } catch { site = ''; }
    }
    const screen = site ? 'drill' : path === '/backlinks/common' ? 'common' : path === '/backlinks/reusable' ? 'reusable' : path === '/status' ? 'status' : 'targets';
    const rawPage = params.get('p');
    const page = rawPage && /^\d+$/.test(rawPage) && Number.isSafeInteger(Number(rawPage)) ? Math.min(1000001, Math.max(1, Number(rawPage))) : 1;
    const from = params.get('from') || '/backlinks/common';
    const dr = params.get('dr');
    return {screen, site, d: params.get('d') || '', k: ['sourceUrl','sourceSite'].includes(params.get('k')) ? params.get('k') : 'domain', q: params.get('q') || '', r: params.get('r') === '1', o: params.get('o') === 'asc' ? 'asc' : 'desc', dr: ['asc', 'desc'].includes(dr) ? dr : '', c: params.get('c') !== '0', p: page, from: /^\/backlinks\/(targets|common)(\?|$)/.test(from) ? from : '/backlinks/common'};
  }
  function hashFor(state) {
    const params = new URLSearchParams();
    let path = `/backlinks/${state.screen}`;
    if (state.screen === 'targets') {
      if (state.d) params.set('d', state.d);
      params.set('k', state.k);
      if (state.q) params.set('q', state.q);
      if (state.r) params.set('r', '1');
      params.set('o', state.o);
    } else if (state.screen === 'common') params.set('c', state.c ? '1' : '0');
    else if (state.screen === 'drill') {
      path = `/backlinks/common/site/${encodeURIComponent(state.site)}`;
      params.set('from', state.from);
      if (state.r) params.set('r', '1');
      params.set('o', state.o);
    } else if (state.screen === 'status') return '#/status';
    if ((state.screen === 'targets' || state.screen === 'drill') && state.dr) params.set('dr', state.dr);
    params.set('p', state.p);
    return `#${path}?${params}`;
  }
  function remember(focusKey) {
    const wrap = $('table-wrap');
    const draft = route.screen === 'targets' ? {scope: $('scope').value, query: $('search').value} : undefined;
    views.set(location.hash, {top: wrap.scrollTop, left: wrap.scrollLeft, inventoryLeft: $('target-list').scrollLeft, focusKey: focusKey || document.activeElement?.dataset.focus, draft});
  }
  function focusFirstTarget() {
    if (document.activeElement === document.body || $('toolbar').contains(document.activeElement)) {
      ($('target-list').querySelector('[role="option"]') || $('search'))?.focus();
    }
  }
  function go(hash, savedView, pin) {
    undo = null;
    if (hash === location.hash) {
      if (savedView?.focusKey === 'first-target') focusFirstTarget();
      return;
    }
    if (savedView) views.set(hash, savedView);
    else views.delete(hash);
    history.pushState({pin}, '', hash);
    return render(pin);
  }
  function change(values, pin, preferredFocus, draft) {
    const next = {...route, ...values};
    const hash = hashFor(next);
    const focusKey = preferredFocus || document.activeElement?.dataset.focus;
    const sameTargetList = next.d === route.d && targetTerm(next) === targetTerm(route);
    const inventoryLeft = sameTargetList ? $('target-list').scrollLeft : undefined;
    const view = {top: 0, left: 0, inventoryLeft, focusKey, draft};
    if (route.screen !== 'drill') {
      return go(hash, view, pin);
    }
    if (hash === location.hash) return;
    views.delete(location.hash);
    views.set(hash, view);
    history.replaceState({...history.state, pin}, '', hash);
    return render(pin);
  }
  function selectTarget(domain) {
    const draft = {scope: $('scope').value, query: $('search').value};
    return change({d: domain, p: 1}, undefined, undefined, draft);
  }
  function openSite(site, focusKey) {
    remember(focusKey);
    const from = location.hash.slice(1);
    const hash = hashFor({screen: 'drill', site, from, r: false, o: route.o, p: 1});
    undo = null;
    history.pushState({drillFrom: from}, '', hash);
    render().then(renderedHash => {
      if (renderedHash === hash && location.hash === hash) $('back-to-list')?.focus();
    });
  }
  function backToList() {
    undo = null;
    if (history.state?.drillFrom === route.from) history.back();
    else {
      history.replaceState(null, '', `#${route.from}`);
      render();
    }
  }
  const targetTerm = state => state.screen === 'targets' && state.k === 'domain' ? state.q.trim().toLowerCase() : '';
  const pickingTarget = state => Boolean(targetTerm(state) && !state.d);
  function libraryCounts() {
    const query = targetTerm(route);
    return data.inventory.filter(row => !query || row.targetDomain.toLowerCase().includes(query))
      .map(row => [row.targetDomain, row.linkCount]);
  }
  function globalCount() {
    return `全库 ${data.counts.targetSites} 个目标网站 · ${data.counts.links} 条外链 · ${data.counts.sourceSites} 个来源网站`;
  }
  function currentRows() { return data.items; }
  function snapshotPin() {
    const {through, reusableRevision, drRevision} = data;
    return drRevision === undefined ? {through, reusableRevision} : {through, reusableRevision, drRevision};
  }
  function endpoint(state) {
    return state.screen === 'common' ? 'sites' : state.screen === 'reusable' ? 'reusable-pages' : 'rows';
  }
  function requestFor(state, offset = (state.p - 1) * PAGE_SIZE, limit = PAGE_SIZE) {
    const req = {offset, limit};
    if (state.screen === 'common') req.minDomains = state.c ? 2 : 1;
    else if (state.screen !== 'reusable') {
      if (state.dr) req.drOrder = state.dr;
      else req.firstSeenOrder = state.o;
      req.onlyReusable = state.r;
      if (state.screen === 'drill') req.sourceSite = state.site;
      else {
        if (state.d) req.domain = state.d;
        if (state.k !== 'domain' && state.q.trim()) req[state.k] = state.q.trim();
      }
    }
    return req;
  }
  function normalizeRows(state, rows) {
    if (state.screen === 'common') return rows.map(row => ({site: row.sourceSite, targets: row.targetDomains,
      links: row.linkCount, pages: row.sourcePageCount, reusable: row.reusablePageCount}));
    if (state.screen === 'reusable') return rows.map(row => ({url: row.sourceUrl, site: row.sourceSite,
      targets: row.targetDomains, links: row.linkCount, markedAt: row.markedAt}));
    return rows.map(row => ({...row, firstSeenDate: row.firstSeenDate || null}));
  }
  async function api(action, req) {
    const response = await window.radarPost(`/app/api/backlinks/${action}`, req);
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error || '无法读取本机外链库，请重试。'), {status: response.status});
    return body;
  }
  function showError(message) {
    $('error-text').textContent = message;
    $('unavailable').hidden = false;
  }
  function busy() {
    const blocked = Boolean(loading || (writing && sameRead(writing.version, writing.hash)) ||
      (exporting && sameRead(exporting.version, exporting.hash)));
    $('product').inert = blocked || !data || $('product').dataset.renderedHash !== location.hash;
    $('refresh').disabled = blocked;
    $('retry').disabled = blocked;
    $('table-wrap').setAttribute('aria-busy', String(blocked));
  }
  function sameRead(version, hash) {
    return version === readVersion && hash === location.hash;
  }
  function urlNode(url) {
    const node = clamped(/^https?:\/\//i.test(url) ? 'a' : 'span', url, 'clamp2');
    node.classList.add('source-url');
    if (node.tagName === 'A') {
      node.setAttribute('href', url); node.target = '_blank'; node.rel = 'noopener noreferrer';
    }
    return node;
  }
  function clamped(tag, value, className) {
    const node = el(tag, value, className);
    node.title = value;
    // 空值仍保留原文；破折号仅是可见占位。
    if (!value) node.classList.add('empty-value');
    return node;
  }
  function siteButton(site, suffix = '', key = `site:${site}`) {
    const node = button(`${site}${suffix}`, () => openSite(site, key), 'site-button');
    node.dataset.focus = key;
    node.dataset.site = site;
    return node;
  }
  async function updateMark(url, reusable, undoing = false) {
    if ($('product').inert) return;
    const version = readVersion, hash = location.hash, previous = undoing ? undo : null;
    const token = {version, hash};
    if (undoing && !previous) return;
    const req = {sourceUrl: url, reusable, reusableRevision: previous?.reusableRevision || data.reusableRevision};
    if (previous && reusable && previous.restoreCreatedAt !== null) req.restoreCreatedAt = previous.restoreCreatedAt;
    remember(); writing = token; busy();
    $('unavailable').hidden = true;
    try {
      const result = await api('mark', req);
      if (!sameRead(version, hash)) return;
      knownReusableRevision = result.reusableRevision;
      undo = !undoing && result.changed ? {url, reusable: !reusable,
        reusableRevision: result.reusableRevision, restoreCreatedAt: result.oldCreatedAt} : null;
      const renderedHash = await render({...snapshotPin(), reusableRevision: result.reusableRevision}, {recoverDr: true});
      if (!renderedHash || renderedHash !== location.hash) return;
      if (undo) $('undo-mark')?.focus({preventScroll: true});
      else {
        const row = [...$('table-wrap').querySelectorAll('[data-unmark]')].find(node => node.dataset.unmark === url);
        (row || $('table-wrap')).focus({preventScroll: true});
      }
    } catch (error) { if (sameRead(version, hash)) showError(error.message); }
    finally { if (writing === token) writing = null; busy(); }
  }
  function mark(url) {
    const marked = data.items.find(row => row.sourceUrl === url).reusable;
    return updateMark(url, !marked);
  }
  function unmark(page) { return updateMark(page.url, false); }
  function showNotice() {
    const notice = $('mark-notice');
    notice.replaceChildren(); notice.hidden = !undo;
    if (!undo) return;
    notice.append(el('span', `${undo.reusable ? '已取消标记' : '已标为可复用'}：${undo.url}`));
    const restore = button('撤销', () => updateMark(undo.url, undo.reusable, true));
    restore.id = 'undo-mark'; notice.append(restore);
  }
  function check(text, checked, name, action) {
    const label = el('label', undefined, 'check-label');
    const input = el('input'); input.type = 'checkbox'; input.checked = checked; input.id = name; input.dataset.focus = name;
    input.addEventListener('change', () => { undo = null; action(input.checked); });
    label.append(input, el('span', text));
    return label;
  }
  function toolbar() {
    const bar = $('toolbar'); bar.replaceChildren();
    if (route.screen === 'targets') {
      const scope = el('select'); scope.id = 'scope'; scope.setAttribute('aria-label', '查找范围');
      for (const [value, text] of [['domain', '目标域名'], ['sourceSite', '来源网站'], ['sourceUrl', '来源页面']]) {
        const option = el('option', text); option.value = value; scope.append(option);
      }
      scope.value = route.k;
      const label = el('label', undefined, 'search-field');
      const input = el('input'); input.type = 'search'; input.id = 'search'; input.value = route.q; input.dataset.focus = 'search';
      function updateHint() {
        input.placeholder = {domain:'输入已采集的域名片段', sourceSite:'输入来源网站', sourceUrl:'输入来源页面网址'}[scope.value];
        input.setAttribute('aria-label', input.placeholder);
      }
      updateHint(); scope.addEventListener('change', updateHint);
      label.append(input);
      const submit = el('button', '查找'); submit.type = 'submit'; submit.dataset.focus = 'find';
      bar.append(scope, label, submit);
      if (!pickingTarget(route)) bar.append(check('只看可复用', route.r, 'only-reusable', value => change({r: value, p: 1})));
    } else if (route.screen === 'common') bar.append(check('只看共同来源（链向 2 个及以上目标网站）', route.c, 'only-common', value => change({c: value, p: 1})));
    else if (route.screen === 'drill') bar.append(check('只看可复用', route.r, 'only-reusable', value => change({r: value, p: 1})));
    if (route.screen === 'reusable') bar.append(el('p', '「可复用」标在具体的来源页面上，不是整个来源网站。', 'explainer'));
    bar.append(el('span', undefined, 'spacer'));
    const exportButton = button(route.screen === 'reusable' ? '导出可复用页面' : '导出当前结果', exportCurrent);
    exportButton.id = 'export'; exportButton.disabled = !data || !data.total;
    if (!pickingTarget(route)) bar.append(exportButton);
  }
  function inventory() {
    $('inventory').hidden = route.screen !== 'targets';
    if (route.screen !== 'targets') return;
    const list = $('target-list'); list.replaceChildren();
    const targets = libraryCounts();
    const rows = targetTerm(route) ? targets : [['', data.counts.links], ...targets];
    const focusDomain = rows.some(([domain]) => domain === route.d) ? route.d : rows[0]?.[0];
    for (const [domain, count] of rows) {
      const item = button('', () => selectTarget(domain));
      item.setAttribute('role', 'option'); item.setAttribute('aria-selected', String(route.d === domain));
      item.tabIndex = focusDomain === domain ? 0 : -1; item.dataset.domain = domain;
      item.dataset.focus = `target:${domain}`;
      item.append(el('span', domain || '全部', 'inventory-domain'), el('span', count, 'inventory-count'));
      item.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const options = [...list.children];
        const index = options.indexOf(item);
        const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
        const next = (index + (forward ? 1 : -1) + options.length) % options.length;
        for (const option of options) option.tabIndex = -1;
        options[next].tabIndex = 0; options[next].focus();
      });
      list.append(item);
    }
  }
  function makeTable(headers, widths, className) {
    const table = el('table', undefined, className);
    const caption = el('caption', route.screen === 'common' ? '来源网站汇总' : route.screen === 'reusable' ? '已标记的来源页面' : '来源页面外链明细', 'sr-only');
    const group = el('colgroup');
    widths.forEach(width => { const col = el('col'); if (typeof width === 'string' && width.startsWith('col-')) col.className = width; else col.style.width = width; group.append(col); });
    const head = el('thead'), tr = el('tr');
    headers.forEach((text, index) => {
      const th = el('th'); th.scope = 'col';
      if (['#', '页面 AS', '来源 DR4', '目标网站数', '外链数', '来源页面数', '已标可复用页面'].includes(text)) th.className = 'num';
      if (text === '首次发现（UTC）' || text === '来源 DR4') {
        const isDr = text === '来源 DR4';
        const order = isDr ? route.dr : route.dr ? '' : route.o;
        const next = order === 'desc' ? 'asc' : 'desc';
        th.setAttribute('aria-sort', order ? (order === 'asc' ? 'ascending' : 'descending') : 'none');
        const label = order ? `${text} ${order === 'asc' ? '▲' : '▼'}` : text;
        const sort = button(label, () => change(isDr ? {dr: next, p: 1} : {dr: '', o: next, p: 1}, snapshotPin()), 'sort-button');
        sort.disabled = isDr && data.drRevision === undefined;
        sort.dataset.focus = isDr ? 'sort-dr' : 'sort'; th.append(sort);
      } else th.textContent = text;
      th.dataset.column = String(index); tr.append(th);
    });
    head.append(tr); const body = el('tbody'); table.append(caption, group, head, body);
    return {table, body};
  }
  function cell(row, value, className) {
    const td = el('td', undefined, className);
    td.append(value instanceof Node ? value : document.createTextNode(String(value)));
    row.append(td); return td;
  }
  function detailTable(rows, offset) {
    const {table, body} = makeTable(
      ['#', '来源页面 URL', '页面 AS', '来源 DR4', '来源页面标题', '锚文本', '首次发现（UTC）', '目标页面 URL', '目标网站'],
      ['col-position', 'col-source', 'col-as', 'col-dr', 'col-title', 'col-anchor', 'col-date', 'col-target-url', 'col-target-domain'], 'detail-table');
    rows.forEach((row, index) => {
      const tr = el('tr'); tr.dataset.sourceUrl = row.sourceUrl; tr.dataset.sourceSite = row.sourceSite;
      cell(tr, offset + index + 1, 'num');
      const source = el('div', undefined, 'source-row');
      source.append(urlNode(row.sourceUrl)); cell(tr, source);
      const marked = row.reusable;
      const toggle = button(marked ? '可复用 ✓' : '可复用', () => mark(row.sourceUrl), 'mark-button');
      toggle.setAttribute('aria-pressed', String(marked)); toggle.setAttribute('aria-label', `${marked ? '取消可复用标记' : '标为可复用'}：${row.sourceUrl}`);
      toggle.dataset.focus = `mark:${row.sourceUrl}:${row.targetUrl}`; source.append(toggle);
      cell(tr, row.pageAs === null ? '—' : row.pageAs, 'num');
      cell(tr, row.sourceDr ?? '—', 'num');
      const title = cell(tr, clamped('span', row.sourceTitle, 'clamp1'));
      const site = route.screen === 'drill' ? el('span', row.sourceSite) :
        siteButton(row.sourceSite, ' ›', `site:${row.sourceSite}:${row.sourceUrl}:${row.targetUrl}`);
      site.classList.add('source-site'); title.append(site);
      cell(tr, clamped('span', row.anchorText, 'clamp2'));
      const date = cell(tr, row.firstSeenDate || '—', 'date');
      if (row.firstSeenDate === null) date.title = 'Semrush 没有提供首次发现日期';
      date.dataset.date = row.firstSeenDate || '';
      cell(tr, urlNode(row.targetUrl)); cell(tr, clamped('span', row.targetDomain, 'clamp1'));
      body.append(tr);
    });
    return table;
  }
  function commonTable(rows, offset) {
    const {table, body} = makeTable(['#', '来源网站', '目标网站数', '链向的目标网站', '外链数', '来源页面数', '已标可复用页面'], ['56px', '24%', '96px', 'auto', '88px', '96px', '112px']);
    rows.forEach((site, index) => {
      const tr = el('tr'); tr.dataset.sourceSite = site.site;
      cell(tr, offset + index + 1, 'num'); cell(tr, siteButton(site.site)); cell(tr, site.targets.length, 'num');
      cell(tr, site.targets.join('、')); cell(tr, site.links, 'num'); cell(tr, site.pages, 'num'); cell(tr, site.reusable, 'num'); body.append(tr);
    });
    return table;
  }
  function reusableTable(rows, offset) {
    const {table, body} = makeTable(['#', '来源页面 URL', '来源网站', '链向的目标网站', '外链数', '标记时间', '操作'], ['56px', '34%', '16%', 'auto', '80px', '140px', '96px']);
    rows.forEach((page, index) => {
      const tr = el('tr'); tr.dataset.sourceUrl = page.url;
      cell(tr, offset + index + 1, 'num'); cell(tr, urlNode(page.url)); cell(tr, page.site);
      cell(tr, page.targets.join('、')); cell(tr, page.links, 'num'); cell(tr, stamp(page.markedAt), 'date');
      const remove = button('取消标记', () => unmark(page)); remove.dataset.unmark = page.url; remove.dataset.focus = `unmark:${page.url}`;
      cell(tr, remove); body.append(tr);
    });
    return table;
  }
  function renderEmpty() {
    const box = el('div', undefined, 'empty-state');
    if (!data.counts.links) box.append(el('p', '本机还没有保存外链。在插件侧栏「外链」中采集 Semrush 报表后，这里会出现数据。'));
    else if (route.screen === 'reusable') box.append(el('p', '还没有标为可复用的来源页面。在外链列表中点击「可复用」，即可在这里集中查看。'));
    else {
      box.append(el('p', '没有符合条件的外链。'));
      box.append(button('清除筛选', () => route.screen === 'targets' ? change({d: '', k: 'sourceSite', q: '', r: false, p: 1}) : change({r: false, c: false, p: 1})));
    }
    return box;
  }
  function renderProduct() {
    const rows = currentRows(), total = data.total;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    inventory(); toolbar(); showNotice();
    const isDrill = route.screen === 'drill';
    $('breadcrumb').hidden = !isDrill;
    if (isDrill) {
      const back = button(route.from.startsWith('/backlinks/targets') ? '← 返回目标网站' : '← 返回共同来源', backToList);
      back.id = 'back-to-list';
      $('breadcrumb').replaceChildren(back, el('span', `共同来源 › ${route.site}`));
    }
    $('global-count').textContent = globalCount();
    const picking = pickingTarget(route);
    $('dr-credit').hidden = !data.drRevision || data.drRevision === '0' || !total;
    $('pager').hidden = picking;
    if (picking) {
      const matches = libraryCounts().length;
      $('result-count').textContent = `${matches} 个已采集域名`;
      $('table-wrap').replaceChildren(el('div', matches ? '点选目标域名查看该站的外链。' : '没有匹配的已采集域名。', 'empty-state'));
      return;
    }
    $('result-count').textContent = route.screen === 'common' ? `当前结果 ${total} 个来源网站` :
      route.screen === 'reusable' ? `已标记 ${total} 个来源页面` :
      `${isDrill ? `来源网站 ${route.site}` : route.d ? `目标网站 ${route.d}` : '全部目标网站'} · 当前结果 ${total} 条外链`;
    const offset = (route.p - 1) * PAGE_SIZE;
    $('table-wrap').replaceChildren(total ? route.screen === 'common' ? commonTable(rows, offset) :
      route.screen === 'reusable' ? reusableTable(rows, offset) : detailTable(rows, offset) : renderEmpty());
    const unit = route.screen === 'common' ? '个来源网站' : route.screen === 'reusable' ? '个来源页面' : '条';
    $('page-range').textContent = `第 ${total ? offset + 1 : 0}–${Math.min(offset + PAGE_SIZE, total)} ${unit} / 共 ${total} ${unit}`;
    $('page-number').textContent = `${route.p} / ${pageCount} 页`;
    $('previous').disabled = route.p <= 1; $('next').disabled = route.p >= pageCount;
  }
  function diagnostics() {
    const area = $('simple-view'); area.replaceChildren();
    const note = el('p', '外链直接读取本机外链库。新采集保存后，点击「刷新」查看；可复用标记与插件共享。', 'diagnostics-note');
    if (!data) { area.append(note); return; }
    const table = el('table', undefined, 'diagnostics-table');
    const head = el('thead'), tr = el('tr');
    ['数据', '保存位置', '当前显示', '最近更新（UTC）', '说明'].forEach(text => { const th = el('th', text); th.scope = 'col'; tr.append(th); }); head.append(tr);
    const body = el('tbody'), meta = data.diagnostics;
    const row = el('tr');
    const values = ['外链', '本机服务', '本机外链库', meta.latestUpdatedAt ? stamp(meta.latestUpdatedAt) : '—', `${meta.captureCount} 次采集 · 全库 ${data.counts.targetSites} 个目标网站`];
    values.forEach(value => cell(row, value));
    body.append(row);
    table.append(head, body); area.append(table, note, el('h2', `采集记录（最近 ${meta.captures.length} / ${meta.captureCount} 次）`, 'capture-heading'));
    const list = el('ul', undefined, 'capture-list');
    for (const capture of meta.captures) {
      const li = el('li');
      li.append(el('span', `${stamp(capture.createdAt)} UTC`), el('span', capture.targetDomain), el('span', `已存 ${capture.savedPages} / ${capture.totalPages} 页`), el('span', capture.state === 'complete' ? '已采完' : '已暂停'));
      list.append(li);
    }
    if (!meta.captures.length) list.append(el('li', '本机还没有采集记录。'));
    area.append(list);
  }
  function restoreView() {
    const saved = views.get(location.hash);
    if (route.screen === 'targets' && saved?.draft) {
      $('scope').value = saved.draft.scope;
      $('scope').dispatchEvent(new Event('change'));
      $('search').value = saved.draft.query;
    }
    // 渲染后立即恢复，避免排队的焦点任务抢走用户刚用 / 选中的搜索框。
    const targetList = $('target-list');
    targetList.scrollLeft = saved?.inventoryLeft || 0;
    if (saved?.inventoryLeft === undefined && route.screen === 'targets') {
      targetList.querySelector('[aria-selected="true"]')?.scrollIntoView({block: 'nearest', inline: 'nearest'});
    }
    $('table-wrap').scrollTop = saved?.top || 0; $('table-wrap').scrollLeft = saved?.left || 0;
    if (saved?.focusKey === 'first-target') focusFirstTarget();
    else if (saved?.focusKey) {
      const node = [...document.querySelectorAll('[data-focus]')].find(item => item.dataset.focus === saved.focusKey);
      node?.focus({preventScroll: !targetList.contains(node)});
    }
  }
  function paint() {
    route = parseRoute();
    const product = route.screen !== 'status';
    const title = product ? '外链' : '数据来源与状态';
    document.title = `${title} · 数据管理`;
    $('page-title').textContent = title;
    $('tabs').hidden = !product; $('product').hidden = !product || !data; $('simple-view').hidden = product;
    document.querySelectorAll('[data-tab]').forEach(node => node.setAttribute('aria-pressed', String(node.dataset.tab === (route.screen === 'drill' ? 'common' : route.screen))));
    if (!product) diagnostics();
    else if (data) renderProduct();
    $('product').dataset.renderedHash = location.hash;
    busy();
    if (product && data) restoreView();
  }
  // 所有单元格均做公式注入防护，再按 CSV 规则引用；导出整个筛选结果。
  function csvCell(value) {
    let text = value === null || value === undefined ? '' : String(value);
    if (/^[\s\uFEFF]*[=+\-@]/u.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }
  async function exportCurrent() {
    if ($('product').inert || pickingTarget(route)) return;
    const version = readVersion, hash = location.hash;
    const token = {version, hash};
    const state = {...route}, pin = snapshotPin();
    const rows = []; exporting = token; busy();
    $('unavailable').hidden = true;
    try {
      let offset = 0, total;
      do {
        const batch = await api(endpoint(state), {...requestFor(state, offset, 1000), ...pin});
        if (!sameRead(version, hash)) return;
        total = batch.total;
        if (offset < total && !batch.items.length) throw new Error('导出数据不完整，请刷新后重试。');
        rows.push(...normalizeRows(state, batch.items)); offset += batch.items.length;
      } while (offset < total);
      downloadCsv(state, rows);
    } catch (error) { if (sameRead(version, hash)) showError(error.message); }
    finally { if (exporting === token) exporting = null; busy(); }
  }
  function downloadCsv(state, rows) {
    let header, values;
    if (state.screen === 'reusable') {
      header = ['来源页面 URL', '来源网站', '链向的目标网站', '外链数', '标记时间'];
      values = rows.map(page => [page.url, page.site, page.targets.join('、'), page.links, stamp(page.markedAt)]);
    } else if (state.screen === 'common') {
      header = ['来源网站', '目标网站数', '链向的目标网站', '外链数', '来源页面数', '已标可复用页面'];
      values = rows.map(site => [site.site, site.targets.length, site.targets.join('、'), site.links, site.pages, site.reusable]);
    } else {
      header = ['来源页面 URL', '页面 AS', '来源页面标题', '锚文本', '首次发现（UTC）', '目标页面 URL', '目标网站', '来源 DR4'];
      values = rows.map(row => [row.sourceUrl, row.pageAs, row.sourceTitle, row.anchorText, row.firstSeenDate, row.targetUrl, row.targetDomain, row.sourceDr]);
    }
    const csv = '\uFEFF' + [header, ...values].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const objectUrl = URL.createObjectURL(new Blob([csv], {type: 'text/csv;charset=utf-8'}));
    const anchor = el('a'); anchor.href = objectUrl;
    anchor.download = `${state.screen}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(anchor); anchor.click(); anchor.remove();
    // 让下载先消费 Blob；不依赖外部资源或持久存储。
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
  async function render(requestedPin, {recoverDr = false} = {}) {
    const version = ++readVersion, state = parseRoute();
    const {drRevision, ...libraryPin} = requestedPin || {};
    let hash = location.hash;
    if (endpoint(state) === 'rows' && state.dr && state.p > 1 && drRevision === undefined) {
      state.p = 1;
      hash = hashFor(state);
    }
    activeRouteHash = hash;
    route = state;
    const activeModule = state.screen === 'status' ? 'status' : 'backlinks';
    document.querySelectorAll('[data-nav]').forEach(node => {
      if (node.dataset.nav === activeModule) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    });
    history.replaceState({...history.state, pin: requestedPin}, '', hash);
    loading = true;
    $('unavailable').hidden = true;
    $('result-count').textContent = '正在读取…';
    if ($('product').dataset.renderedHash !== location.hash) $('table-wrap').replaceChildren();
    delete $('product').dataset.renderedHash;
    $('product').hidden = state.screen === 'status';
    $('simple-view').hidden = state.screen !== 'status';
    $('tabs').hidden = state.screen === 'status';
    busy();
    try {
      const first = await api('targets', {offset: 0, limit: 1000, ...libraryPin});
      if (!sameRead(version, hash)) return;
      knownReusableRevision = first.reusableRevision;
      const pin = {through: first.through, reusableRevision: first.reusableRevision};
      const inventory = [...first.items];
      while (inventory.length < first.total) {
        const batch = await api('targets', {offset: inventory.length, limit: 1000, ...pin});
        if (!sameRead(version, hash)) return;
        if (!batch.items.length) throw new Error('目标网站库存不完整，请重试。');
        inventory.push(...batch.items);
      }
      const showingRows = state.screen !== 'status' && !pickingTarget(state);
      const action = endpoint(state);
      const rowPin = action === 'rows' && drRevision !== undefined ? {...pin, drRevision} : pin;
      let result = showingRows ? await api(action, {...requestFor(state), ...rowPin}) : {items: [], total: 0};
      if (!sameRead(version, hash)) return;
      const lastPage = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
      if (showingRows && state.p > lastPage) {
        state.p = lastPage; hash = hashFor(state);
        activeRouteHash = hash;
        history.replaceState(history.state, '', hash);
        const pagePin = result.drRevision === undefined ? rowPin : {...rowPin, drRevision: result.drRevision};
        result = await api(action, {...requestFor(state), ...pagePin});
      }
      if (!sameRead(version, hash)) return;
      data = {...first, ...result, inventory, diagnostics: first.diagnostics, items: normalizeRows(state, result.items)};
      history.replaceState({...history.state, pin: snapshotPin()}, '', hash);
      loading = false; paint();
      return hash;
    } catch (error) {
      if (!sameRead(version, hash)) return;
      // 标记已经保存。缓存版本变化时重新绑定分数，并保留本次的撤销操作。
      if (recoverDr && error.status === 409 && drRevision !== undefined) return render(libraryPin);
      if (error.status === 409) history.replaceState({...history.state, pin: undefined}, '', hash);
      loading = false; busy();
      $('result-count').textContent = '读取失败，请重试';
      showError(`读不到最新外链数据：${error.message}`);
    }
  }
  function readData(pin) {
    if (data && $('product').dataset.renderedHash === location.hash) remember();
    return render(pin);
  }
  function restoreHistory() {
    undo = null;
    const pin = history.state?.pin;
    return render(pin ? {...pin, reusableRevision: knownReusableRevision ?? pin.reusableRevision} : pin);
  }
  $('toolbar').addEventListener('submit', event => {
    event.preventDefault();
    if (route.screen !== 'targets') return;
    const k = $('scope').value, q = $('search').value.trim();
    if (k === 'domain') change({k,q,d:'',p:1}, undefined, q ? 'first-target' : undefined);
    else change({k,q,p:1});
  });
  $('previous').dataset.focus = 'previous'; $('next').dataset.focus = 'next';
  function turnPage(page) {
    if ($('product').inert) return;
    return change({p: page}, snapshotPin());
  }
  $('previous').addEventListener('click', () => turnPage(route.p - 1));
  $('next').addEventListener('click', () => turnPage(route.p + 1));
  $('retry').addEventListener('click', () => readData(history.state?.pin));
  $('refresh').addEventListener('click', () => readData());
  document.querySelectorAll('[data-tab]').forEach(node => node.addEventListener('click', () => {
    const defaults = {screen: node.dataset.tab, d: '', k: 'domain', q: '', r: false, o: 'desc', c: true, p: 1};
    go(hashFor(defaults));
  }));
  document.querySelectorAll('[data-nav]').forEach(node => node.addEventListener('click', () => go(node.dataset.nav === 'backlinks' ? '#/backlinks/targets' : `#/${node.dataset.nav}`)));
  document.addEventListener('click', event => {
    if (undo && !event.target.closest('#undo-mark, [data-unmark]')) { undo = null; showNotice(); }
  }, true);
  document.addEventListener('keydown', event => {
    const editing = /^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName) || event.target.isContentEditable;
    if (event.key === '/' && !editing && $('search') && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); $('search').focus(); }
    if (event.key === 'Escape') {
      if (event.target.id === 'search') {
        event.preventDefault(); event.target.value = ''; event.target.blur();
        if (route.q) change({q: '', p: 1});
      } else if (!editing && route.screen === 'drill') { event.preventDefault(); backToList(); }
    }
  });
  window.addEventListener('popstate', restoreHistory);
  window.addEventListener('hashchange', () => { if (location.hash !== activeRouteHash) restoreHistory(); });
  if (!/^#\/(backlinks\/(targets|common|reusable)([/?]|$)|status(?:\?|$))/.test(location.hash)) history.replaceState(null, '', '#/backlinks/targets');
  readData(history.state?.pin);
})();
