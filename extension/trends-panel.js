// Trends：当前页采集、固定词表与一句需求说明；逐页保存原始记录。
window.TrendsPanel = (() => {
  const INDEX = 'pk-trends-index-v1', PREFIX = 'pk-trends-job-v1-', FIXED = 'pk-trends-fixed-v1';
  const NAV = 'pk-trends-nav-v1', NAV_LIMIT = 40;
  const names = { top: '热门查询', rising: '热度上升' };
  const trendLinkTitle = 'Google Trends 近1个月，和gpts对比';
  let job = null, source = null, nonTrendsTab = false, history = [], indexRead = 0, busy = '', stopped = false, error = '', sourceError = '';
  let group = 'all', query = '', page = 0, kdOrder = 0, changeOrder = 0, probeSeq = 0, selectionRead = 0, sourcePending = false, batchAt = 0;
  let config = null, configError = '', configSeq = 0, configPending = false;
  let fixed = [], fixedBusy = false, fixedError = '', fixedNote = '', fixedOpen = false, fixedDraft = '', fixedPage = 0, newOnly = false, fixedRevision = 0, libraryRead = 0;
  let items = new Map(), navLoad, cur = '', navSeq = 0, navError = '', announced = '';
  const pendingNav = new Map();
  let selected = null, selectedExact = false, miss = null, peek = null, initialized = false, runner = null, exploreTab = null;
  let pendingRestore = null, restoreFrame = false, pendingView = null, viewTimer;
  const wordKey = kw => kw.trim().replace(/\s+/g, ' ').toLowerCase();
  const isPage = url => { try { const u = new URL(url); return u.origin === 'https://trends.google.com' && ['/explore', '/trends/explore'].includes(u.pathname); } catch { return false; } };
  const redraw = () => { if (S.view === 'trends') render(); };
  const displayed = () => peek ? peek.job : job;
  const contextShown = () => displayed()?.context || (miss !== null ? selected : source?.context);
  function relatedKey(context) {
    if (!isPage(context?.url) || typeof context.seed !== 'string' || !context.seed.trim()) return '';
    const u = new URL(context.url);
    for (const key of ['q','hl','geo','date','gprop']) u.searchParams.delete(key);
    u.searchParams.sort();
    return JSON.stringify(['rk1', wordKey(context.seed), context.geo, context.date, context.searchType || 'web', u.search]);
  }
  const dateLabel = date => ({ 'today 1-m':'近1个月', 'now 7-d':'近7天' })[date] || date;
  function navContext(url, seed) {
    const p = new URL(url).searchParams;
    return { url, seed, geo:p.get('geo') || 'Worldwide', date:p.get('date') || 'today 12-m', searchType:p.get('gprop') || 'web' };
  }
  function childUrl(url, word) {
    const u = new URL(url);
    u.searchParams.set('q', encodeURIComponent(word));
    u.searchParams.sort(); u.hash = '';
    return u.href.replace(/\+/g, '%20');
  }
  const offset = value => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  function cleanView(v) {
    const sort = ['kd', 'change'].includes(v?.sort) && [1,-1].includes(v.dir) ? v.sort : '';
    return { group: ['top','rising'].includes(v?.group) ? v.group : 'all',
      query: typeof v?.query === 'string' ? v.query.slice(0,200) : '', newOnly:v?.newOnly === true,
      sort, dir:sort ? v.dir : 0, page:offset(v?.page), top:offset(v?.top), left:offset(v?.left) };
  }
  const validNavKey = key => typeof key === 'string' && key.length > 0 && key.length <= 2400;
  function navItem(key, data) {
    if (!validNavKey(key) || typeof data.seed !== 'string' || !data.seed.trim() || data.seed.length > 200 ||
        !isPage(data.url) || data.url.length > 2000) return null;
    return { key, seed:data.seed, url:data.url, parent:validNavKey(data.parent) ? data.parent : null,
      at:typeof data.at === 'string' && Number.isFinite(Date.parse(data.at)) ? data.at : '',
      view:cleanView(data.view) };
  }
  function pathOf(key, map = items) {
    const seen = new Set(), path = [];
    while (map.has(key) && !seen.has(key)) {
      const item = map.get(key);
      seen.add(key); path.push(item); key = item.parent;
    }
    return path.reverse();
  }
  function putItem(map, key, patch, fallback = {}) {
    const old = map.get(key) || fallback;
    const item = navItem(key, { ...old, ...patch, view:{ ...old.view, ...patch.view } });
    if (!item) return;
    if (old.at && (!item.at || Date.parse(old.at) > Date.parse(item.at))) item.at = old.at;
    if (item.parent === key || pathOf(item.parent, map).some(ancestor => ancestor.key === key)) {
      item.parent = map.has(key) ? old.parent : null;
    }
    map.set(key, item);
    return item;
  }
  const visitTime = at => at ? Date.parse(at) : -Infinity;
  const recentFirst = (a,b) => visitTime(b.at) - visitTime(a.at);
  function newestItems(map, viewed) {
    return [...map.values()].sort((a,b) => recentFirst(a,b) ||
      Number(b.key === viewed) - Number(a.key === viewed)).slice(0,NAV_LIMIT);
  }
  function readItems(stored) {
    const map = new Map();
    if (stored?.v === 1 && Array.isArray(stored.items)) {
      for (const item of stored.items.slice(0,NAV_LIMIT)) {
        if (item && !map.has(item.key)) putItem(map, item.key, item);
      }
    }
    return map;
  }
  function loadNav() {
    return navLoad ??= chrome.storage.local.get(NAV)
      .then(stored => { items = readItems(stored[NAV]); })
      .catch(e => console.warn('Trends navigation:', e.message));
  }
  function patchNav(key, patch) {
    const item = putItem(items, key, patch);
    if (!item) return;
    const viewed = patch.at ? key : undefined;
    if (viewed || items.size > NAV_LIMIT) {
      items = new Map(newestItems(items, viewed).map(it => [it.key,it]));
    }
    return navigator.locks.request(NAV, async () => {
      // 失败后保留已触及的字段，下次加锁时和最新记录一起合并。
      const previous = pendingNav.get(key)?.patch;
      pendingNav.delete(key);
      pendingNav.set(key, { item, patch:{ ...previous, ...patch, view:{ ...previous?.view, ...patch.view } } });
      if (pendingNav.size > NAV_LIMIT) pendingNav.delete(pendingNav.keys().next().value);
      const map = readItems((await chrome.storage.local.get(NAV))[NAV]);
      for (const [changed, entry] of pendingNav) putItem(map, changed, entry.patch, entry.item);
      const sorted = newestItems(map, viewed);
      await chrome.storage.local.set({ [NAV]:{ v:1, items:sorted } });
      pendingNav.clear();
    }).catch(e => console.warn('Trends navigation:', e.message));
  }
  function flushView() {
    clearTimeout(viewTimer);
    const change = pendingView;
    pendingView = null;
    if (change) return patchNav(change.key, { view:change.values });
  }
  function changeView(values) {
    if (items.has(cur)) {
      if (pendingView && pendingView.key !== cur) void flushView();
      pendingView = { key:cur, values:{ ...pendingView?.values, ...values } };
      clearTimeout(viewTimer);
      viewTimer = setTimeout(flushView, 1000);
    }
    redraw();
  }
  const visible = () => S.view === 'trends' && !view.hidden;
  const hold = () => typeof heldView === 'undefined' ? null : heldView;
  function stash() {
    void flushView();
    if (!items.has(cur)) return;
    const scroll = pendingRestore?.key === cur ? pendingRestore
      : hold()?.shown === 'trends' ? hold()
      : visible() && S.shown === 'trends' ? {
        top:view.querySelector('.trends-list')?.scrollTop,
        left:view.querySelector('.tr-table-wrap')?.scrollLeft,
      } : { top:S.scroll?.trends, left:S.tableScroll?.trends };
    const top = offset(scroll.top), left = offset(scroll.left), previous = items.get(cur).view;
    const patch = { ...(top !== previous.top && { top }), ...(left !== previous.left && { left }) };
    if (Object.keys(patch).length) void patchNav(cur, { view:patch });
  }
  function restoreScroll() {
    const next = pendingRestore;
    if (!next || restoreFrame || !visible()) return;
    restoreFrame = true;
    requestAnimationFrame(() => {
      restoreFrame = false;
      if (!visible()) return;
      if (hold()) { restoreScroll(); return; }
      if (next !== pendingRestore || next.key !== cur) { restoreScroll(); return; }
      const list = view.querySelector('.trends-list'), table = view.querySelector('.tr-table-wrap');
      if (list) list.scrollTop = next.top;
      if (table) table.scrollLeft = next.left;
      S.scroll.trends = list?.scrollTop || 0;
      S.tableScroll.trends = table?.scrollLeft || 0;
      pendingRestore = null;
    });
  }
  function show(focus) {
    const v = items.get(cur)?.view || cleanView();
    ({ group, query, page, newOnly } = v);
    kdOrder = v.sort === 'kd' ? v.dir : 0;
    changeOrder = v.sort === 'change' ? v.dir : 0;
    pendingRestore = { key:cur, top:v.top, left:v.left };
    redraw();
    // 切表时立即聚焦标题，下一帧只恢复滚动，避免抢走用户新取得的焦点。
    const active = document.activeElement;
    if (focus && visible() && !hold() && (!active || active === document.body || view.contains(active))) {
      view.querySelector('.tr-heading h2')?.focus({ preventScroll:true });
    }
    restoreScroll();
  }
  function selectTable(loaded, context, { missing = null, parent, focus = false, live = false, exact = false, keepAlert = false } = {}) {
    stash();
    cur = relatedKey(context); selected = context; selectedExact = exact; miss = missing; initialized = true;
    if (runner) peek = live ? null : { job:loaded };
    else job = loaded;
    if (!keepAlert) navError = '';
    if (!runner) error = '';
    announced = focus && context ? `已切换到「${context.seed}」` : '';
    if (cur) void patchNav(cur, { seed:context.seed, url:context.url, at:new Date().toISOString(),
      ...(parent !== undefined && { parent }) });
    show(focus);
  }
  async function go({ context, parent, jobId }) {
    const seq = ++navSeq, token = { jobId };
    ++probeSeq; selectionRead = token; redraw();
    const fail = message => { if (seq === navSeq) navError = message; };
    try {
      await loadNav();
      const key = relatedKey(context);
      const live = () => runner?.id && (jobId ? job.id === jobId : relatedKey(job.context) === key);
      let loaded = null, missing = '';
      const needsIndex = !jobId && !live();
      const atLookup = history, indexSeq = needsIndex ? ++indexRead : null;
      const saved = needsIndex ? (await chrome.storage.local.get(INDEX))[INDEX] || [] : null;
      if (seq !== navSeq) return;
      const canUseSavedIndex = () => indexSeq === indexRead && history === atLookup;
      const matching = () => (canUseSavedIndex() ? saved : history)
        .filter(h => relatedKey(h.context) === key).map(h => h.id);
      while (!live()) {
        const ids = jobId ? [jobId] : matching();
        loaded = null; missing = '';
        for (const id of ids) {
          try { loaded = await loadJob(id); }
          catch (e) {
            if (seq !== navSeq) return;
            if (!live() && (jobId || ids[0] === matching()[0])) throw e;
            break;
          }
          if (seq !== navSeq) return;
          if (live()) break;
          if (loaded) {
            if (!jobId && relatedKey(loaded.context) !== key) throw new Error('invalid record context');
            break;
          }
          missing = '原保存记录已缺失';
        }
        // 读取期间新任务可能已经完成，并成为同条件的最新记录。
        if (jobId || live() || ids[0] === matching()[0]) break;
      }
      if (seq !== navSeq) return;
      if (saved && canUseSavedIndex()) history = saved;
      const exact = !!jobId;
      if (live()) {
        selectTable(job, job.context, { parent, focus:true, live:true, exact });
      } else if (jobId && !loaded) {
        fail('这条历史词表已缺失');
      } else {
        selectTable(loaded, loaded?.context || context, { missing:loaded ? null : missing, parent, focus:true, exact });
      }
    } catch { fail('词表读取失败，已保留当前表'); }
    finally {
      if (selectionRead === token) {
        selectionRead = 0; redraw();
        await reconcileSource();
      }
    }
  }
  function drillContext(word, context, fixedWord) {
    const base = context ? context.url : fixedWord ? TrendsReport.trendUrl(word) : '';
    return isPage(base) && word ? navContext(childUrl(base, word), word) : null;
  }
  function drill(word, fixedWord) {
    const child = drillContext(word, displayed()?.context, fixedWord);
    if (!child) return;
    const key = relatedKey(child);
    if (key === relatedKey(contextShown())) return;
    const parent = fixedWord ? null : cur;
    return go({ context:child, parent:pathOf(cur).some(it => it.key === key) ? undefined : parent });
  }
  const pageMismatch = '页面条件与目标不一致，已停止（未采集）';
  const readinessTimeout = '页面未加载完成，请在该标签页确认后再点「打开并采集」';
  const committed = tab => !tab.pendingUrl && tab.status !== 'loading';
  const rowsReady = scan => Object.keys(names).every(key => {
    const group = scan.groups[key];
    return group.total === 0 || group.rows.length > 0;
  });
  function normalizedUrl(url) {
    // 与读取器使用同样的 URL 规范，保留全部查询条件。
    const u = new URL(url);
    u.hash = ''; u.searchParams.sort();
    return u.href;
  }
  const scanMatchesTab = (scan, tab) => isPage(scan?.context?.url) &&
    normalizedUrl(scan.context.url) === normalizedUrl(tab.url);
  function ownsTab(tab, owned) {
    if (!tab || tab.id !== owned.id) return false;
    if (tab.pendingUrl) {
      return tab.pendingUrl === owned.url && (!tab.url || tab.url === owned.url || tab.url === owned.from);
    }
    return tab.url === owned.url;
  }
  async function pickTab(parent) {
    const owned = exploreTab;
    if (owned) {
      const tab = await chrome.tabs.get(owned.id).catch(() => null);
      if (stopped) return null;
      if (ownsTab(tab, owned)) return tab;
    }
    if (!parent) return null;
    const tab = await activeTab();
    if (stopped || tab?.id === owned?.id || !isPage(tab?.url) || !committed(tab)) return null;
    try {
      const scan = await read(tab.id);
      if (!stopped && scanMatchesTab(scan, tab) && relatedKey(scan.context) === parent) return tab;
    } catch {
      // 无法确认父查询的标签页不能重用。
    }
    return null;
  }
  async function waitReady({ id, url, from }, key, deadline, collectRows) {
    const targetUrl = normalizedUrl(url), fromUrl = isPage(from) ? normalizedUrl(from) : '';
    const prior = fromUrl === targetUrl ? '' : fromUrl;
    let revealed = false;
    while (!stopped && Date.now() < deadline) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (stopped) return null;
      if (Date.now() >= deadline) break;
      if (!tab) throw new Error('源标签页已关闭，已保存的进度保留');
      if (committed(tab)) {
        if (!isPage(tab.url)) {
          throw new Error('Google 需要验证或页面未加载完成，请在该标签页处理后再点「打开并采集」');
        }
        const pageUrl = normalizedUrl(tab.url);
        let scan;
        try { if (pageUrl !== prior) scan = await read(id); }
        catch { /* 页面正在加载，继续等待读取。 */ }
        if (stopped) return null;
        if (Date.now() >= deadline) break;
        if (scan?.ctx) {
          const after = await chrome.tabs.get(id).catch(() => null);
          if (stopped) return null;
          if (Date.now() >= deadline) break;
          if (!after) throw new Error('源标签页已关闭，已保存的进度保留');
          if (committed(after) && after.url === tab.url) {
            if (!scanMatchesTab(scan, after) || relatedKey(scan.context) !== key) throw new Error(pageMismatch);
            if (!collectRows || rowsReady(scan)) return { tab:after, scan, key, deadline };
          }
        }
        // 表格可能在视口外尚未渲染；只有明确采集时才定位到目标页的相关搜索。
        if (collectRows && !revealed && pageUrl === targetUrl) {
          try { revealed = await read(id, 'revealRelated', tab.url, deadline); }
          catch { /* 注入期间页面可能刷新，继续等待。 */ }
        }
      }
      if (stopped) return null;
      await sleep(500);
    }
    if (stopped) return null;
    throw new Error(readinessTimeout);
  }
  function openSelected(context, collectRows) {
    if (!isPage(context?.url)) return;
    const key = relatedKey(context), parent = items.get(key)?.parent;
    return run(() => exclusive('open', async () => {
      const candidate = await pickTab(parent);
      if (stopped) return;
      const approved = candidate && await chrome.tabs.get(candidate.id).catch(() => null);
      if (stopped) return;
      const url = context.url.replace(/\+/g, '%20');
      const reusable = approved && (exploreTab?.id === approved.id
        ? ownsTab(approved, exploreTab)
        : committed(approved) && approved.url === candidate.url);
      const tab = reusable
        ? await chrome.tabs.update(candidate.id, { url, active:true })
        : await chrome.tabs.create({ url, active:true });
      exploreTab = { id:tab.id, url, from:reusable ? approved.url : tab.url || 'about:blank' };
      sourcePending = true;
      if (stopped) return;
      const ready = await waitReady(exploreTab, key, Date.now() + 20000, collectRows);
      if (!ready || stopped) return;
      exploreTab = { id:ready.tab.id, url:ready.tab.url };
      if (!collectRows) return;
      busy = 'collect'; redraw();
      if (stopped) return;
      return collectIn(ready.tab, false, ready);
    }), null, context);
  }
  async function request(path, body, kdChanges) {
    const seq = configSeq;
    try {
      const r = await api('/trends/' + path, body);
      if (kdChanges) Object.assign(kdChanges, kdReceiptChanges(r));
      if (r.error) {
        const { stop, kind, receipts, sharedReceipts, costState, cost } = r;
        throw Object.assign(new Error(r.error), { stop, kind, receipts, sharedReceipts, costState, cost });
      }
      return r;
    } catch (e) {
      if (e.down && seq === configSeq) { config = null; configError = '本机服务未连接'; }
      if (path === 'needs' && !e.stop && !e.kind && /HTTP\s*\d+/.test(e.message)) {
        throw new Error('模型服务暂未返回需求说明，已完成的词保留，可稍后继续');
      }
      throw e;
    }
  }
  async function readConfig() {
    const seq = ++configSeq;
    try {
      const value = await api('/trends/config', {});
      if (value?.error) throw new Error(value.error);
      if (value?.basis !== 'keyword_need') throw new Error('本机服务需要更新');
      if (seq === configSeq) { config = value; configError = ''; }
      return value;
    } catch (e) {
      if (seq === configSeq) { config = null; configError = e.down ? '本机服务未连接' : e.message; }
      throw e;
    } finally {
      if (seq === configSeq) configPending = false;
    }
  }
  async function checkConfig() {
    try { await readConfig(); }
    catch { /* readConfig 已记录服务状态。 */ }
    redraw();
  }
  async function getTab(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('源标签页已关闭，已保存的进度保留');
    return tab;
  }
  async function read(tabId, action = 'scan', ...args) {
    const tab = await getTab(tabId);
    if (!isPage(tab.url)) throw new Error('源标签页已离开 Google Trends，切回原页面后继续');
    await chrome.scripting.executeScript({ target: { tabId }, files: ['trends.js'] });
    if (action === 'move' && stopped) throw new Error('已停止，点击继续采集可恢复');
    if (action === 'revealRelated') {
      const [url, deadline, stillCurrent] = args;
      if (stopped || Date.now() >= deadline) return false;
      const current = await getTab(tabId);
      if (stopped || Date.now() >= deadline || !committed(current) || current.url !== url ||
          (stillCurrent && (!stillCurrent() || current.active === false))) return false;
      args = [url, deadline];
    }
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: (action, ...args) => {
      try { return { value: window.__pkTrends[action](...args) }; } catch (e) { return { error: e.message }; }
    }, args: [action, ...args] });
    if (r?.result?.error) throw new Error(r.result.error);
    if (!r?.result || !Object.hasOwn(r.result, 'value')) throw new Error('页面刷新中，请重新读取；已保存的数据仍在');
    return r.result.value;
  }
  async function loadJob(id) {
    const key = PREFIX + id;
    const saved = (await chrome.storage.local.get(key))[key];
    if (saved === undefined) return null;
    const text = value => value == null || typeof value === 'string';
    const metric = value => text(value) || typeof value === 'number';
    const validKD = kd => kd == null || ((kd.value === null || Number.isFinite(kd.value)) && metric(kd.checkedAt));
    const word = value => typeof value === 'string' && value.isWellFormed();
    const context = saved?.context;
    if (saved?.id !== id || !word(context?.seed) || ![context.url, context.geo, context.date, context.searchType].every(text) ||
        ![context.capturedAt, saved.at, saved.baseline?.at].every(metric) || ![saved.needError, saved.kdError].every(text) ||
        (saved.groups != null && (!Array.isArray(saved.groups.top) || !Array.isArray(saved.groups.rising))) ||
        !Array.isArray(saved.rows) || saved.rows.some(row => !word(row?.kw) || !text(row.need) ||
          !validKD(row.kd) || !Array.isArray(row.sources) ||
          row.sources.some(src => !src || typeof src !== 'object' || !text(src.group) ||
            !metric(src.interest) || !metric(src.change)))) {
      throw new Error('保存的词表缺失或无法读取，请刷新后重试');
    }
    return saved;
  }
  async function readSavedJob(id) {
    const saved = await loadJob(id);
    if (!saved) throw new Error('保存的词表缺失或无法读取，请刷新后重试');
    return saved;
  }
  async function hydrateLibrary() {
    const historyBefore = history, indexSeq = ++indexRead, fixedSeq = fixedRevision, readSeq = ++libraryRead;
    const stored = await chrome.storage.local.get([INDEX, FIXED]);
    if (indexSeq === indexRead && history === historyBefore) history = stored[INDEX] || [];
    if (readSeq === libraryRead && fixedSeq === fixedRevision) fixed = stored[FIXED] || [];
  }
  const refreshTimeout = '关联搜索尚未加载完成，请检查页面后再点「刷新」';
  let timedOutTab = null;
  // 仅点击「刷新」时定位懒加载的关联搜索。被动切换标签页不滚动、不换表。
  async function refreshScan(tab, fresh) {
    const deadline = Date.now() + 8000;
    let revealed = false;
    const checkTab = async () => {
      const active = await activeTab();
      if (!fresh() || active?.id !== tab.id || active.url !== tab.url || active.pendingUrl) {
        throw new Error('当前标签页已变化，请重新刷新');
      }
      return committed(active);
    };
    while (Date.now() < deadline) {
      if (await checkTab()) {
        const scan = await read(tab.id, 'scan', true);
        if (scan && rowsReady(scan)) {
          const ready = await checkTab();
          if (Date.now() >= deadline) break;
          if (ready && scanMatchesTab(scan, tab)) return scan;
          throw new Error('当前页面已变化，请重新刷新');
        }
        if (!revealed && await checkTab()) {
          revealed = await read(tab.id, 'revealRelated', tab.url, deadline, fresh);
        }
      }
      await sleep(300);
    }
    throw new Error(refreshTimeout);
  }
  async function probe(keepResults = false, manual = false) {
    // 保留待同步标记，直到一次当前的被动读取提交来源。
    if (keepResults) {
      sourcePending = true;
      if (selectionRead.manual) selectionRead.changed = true;
    }
    if (runner || busy || selectionRead) return;
    const seq = ++probeSeq, fixedSeq = fixedRevision;
    const hydrate = keepResults || !initialized;
    const fresh = () => seq === probeSeq && !runner && !busy;
    const token = { manual };
    if (manual) { stopped = false; sourceError = ''; }
    if (!keepResults) { selectionRead = token; redraw(); }
    try {
      await loadNav();
      // 初次载入和被动刷新索引与固定词表，不受来源或词表选择的读取序号影响。
      let libraryError;
      if (hydrate) {
        try { await hydrateLibrary(); }
        catch (e) { libraryError = e; }
        redraw();
      }
      if (!fresh()) return;
      let current = null, warning = '', isTrendsTab = false, tab;
      try {
        tab = await activeTab();
        if (!fresh()) return;
        isTrendsTab = isPage(tab?.url);
        if (isTrendsTab) {
          const scan = manual ? await refreshScan(tab, fresh) : await read(tab.id);
          if (!scan?.ctx || !scan.context) throw new Error('当前页面没有可读取的趋势词表');
          if (rowsReady(scan)) current = { tabId: tab.id, ...scan };
          else if (!keepResults) warning = refreshTimeout;
        } else if (!keepResults) warning = '当前标签页不是 Google Trends 查询页，请切到要读取的页面后重试';
      } catch (e) { warning = e.message; }
      if (!fresh()) return;
      if (keepResults && !current && timedOutTab && tab?.id === timedOutTab.id && tab.url === timedOutTab.url) {
        warning = refreshTimeout;
      }
      timedOutTab = warning === refreshTimeout ? tab : null;
      source = current; nonTrendsTab = !isTrendsTab; sourceError = warning;
      if (libraryError) throw libraryError;
      if (keepResults && initialized) { sourcePending = false; return; }
      const readSeq = hydrate ? null : ++libraryRead, indexSeq = hydrate ? null : ++indexRead;
      const stored = hydrate ? null : await chrome.storage.local.get([INDEX, FIXED]);
      if (!fresh()) return;
      const saved = stored ? stored[INDEX] || [] : history;
      const retain = initialized && !current;
      const entry = current ? saved.find(x => x.ctx === current.ctx) : saved[0];
      const loaded = retain ? job : entry ? await readSavedJob(entry.id) : null;
      if (!fresh()) return;
      await checkConfig();
      if (!fresh()) return;
      if (manual && current) {
        // 比较页切换主词时 URL 不变，读完本地历史后再核对一次。
        source = null;
        token.changed = false;
        const active = await activeTab();
        if (!fresh()) return;
        const sameTab = active?.id === tab.id && active.url === tab.url && committed(active);
        const latest = sameTab && await read(tab.id, 'scan', true);
        if (!fresh()) return;
        if (token.changed || latest?.ctx !== current.ctx || !rowsReady(latest)) {
          throw new Error('当前标签页或主词已变化，请重新刷新');
        }
        source = { tabId:tab.id, ...latest };
      }
      if (stored && indexSeq === indexRead) history = saved;
      if (!retain) {
        const context = loaded?.context || current?.context || null;
        if (!initialized || job?.id !== loaded?.id || relatedKey(context) !== cur || miss !== null) {
          ++navSeq;
          selectTable(loaded, context, { keepAlert:keepResults });
        } else { job = loaded; error = ''; navError = ''; }
      }
      if (keepResults) sourcePending = false;
      if (stored && readSeq === libraryRead && fixedSeq === fixedRevision) fixed = stored[FIXED] || [];
    } catch (e) {
      if (fresh()) {
        error = e.message;
        if (keepResults) sourcePending = false;
      }
    } finally {
      if (selectionRead === token) selectionRead = 0;
      if (fresh()) {
        redraw();
        if (!keepResults) await reconcileSource();
      }
    }
  }
  function reconcileSource() {
    if (sourcePending) return probe(true);
  }
  async function editFixed(words = [], removeKey = '') {
    if (fixedBusy) return;
    fixedBusy = true; fixedError = ''; fixedNote = ''; ++fixedRevision; redraw();
    try {
      const clean = words.map(kw => kw.trim().replace(/\s+/g, ' ')).filter(Boolean);
      if (clean.some(kw => kw.length > 200)) throw new Error('关键词最长 200 个字符，请缩短后再添加');
      await navigator.locks.request('pk-trends-fixed-v1', async () => {
        const saved = (await chrome.storage.local.get(FIXED))[FIXED] || [];
        const next = saved.filter(x => wordKey(x.kw) !== removeKey);
        const known = new Set(next.map(x => wordKey(x.kw)));
        let added = 0;
        for (const kw of clean) if (!known.has(wordKey(kw))) {
          next.push({ kw, addedAt: new Date().toISOString() }); known.add(wordKey(kw)); added++;
        }
        await chrome.storage.local.set({ [FIXED]: next });
        fixed = next; fixedDraft = ''; fixedNote = removeKey ? '已移出固定词表' : added ? `已加入 ${added} 个词` : '这些词已在固定词表中';
      });
    } catch (e) { fixedError = '固定词表未保存：' + humanError(e); }
    finally { fixedBusy = false; ++fixedRevision; redraw(); }
  }
  function comparisonKey(context) {
    // 比较主词及筛选条件，其他对比词和界面语言不影响基准。
    const u = new URL(context.url);
    for (const key of ['q', 'hl', 'geo', 'date', 'gprop']) u.searchParams.delete(key);
    u.searchParams.sort();
    return JSON.stringify([wordKey(context.seed), context.geo, context.date, context.searchType || 'web', u.search]);
  }
  async function previousComplete(context) {
    const saved = (await chrome.storage.local.get(INDEX))[INDEX] || [];
    const candidates = saved.filter(h => comparisonKey(h.context) === comparisonKey(context))
      .sort((a, b) => Date.parse(b.context.capturedAt || b.at) - Date.parse(a.context.capturedAt || a.at));
    for (const h of candidates) {
      const old = (await chrome.storage.local.get(PREFIX + h.id))[PREFIX + h.id];
      if (old?.status === 'done') return { id: old.id, at: old.context.capturedAt || old.at, keywords: old.rows.map(x => wordKey(x.kw)) };
    }
    return null;
  }
  async function save(changes = {}) {
    const current = job, key = PREFIX + current.id;
    const old = (await chrome.storage.local.get(key))[key];
    if (old && old.rev !== current.rev) throw new Error('另一个侧栏已更新此任务，请重新读取后继续');
    const next = { ...current, ...changes, rev: current.rev + 1, at: new Date().toISOString() };
    const saved = (await chrome.storage.local.get(INDEX))[INDEX] || [];
    const nextHistory = [{ id: next.id, ctx: next.ctx, context: next.context, at: next.at }, ...saved.filter(x => x.id !== next.id)];
    // 数据和索引同一调用写入；成功前不修改界面中的已完成记录。
    if (job !== current) throw new Error('当前任务已切换，未写入过期进度');
    await chrome.storage.local.set({ [key]: next, [INDEX]: nextHistory });
    if (job !== current) throw new Error('当前任务已切换，原任务进度已保存');
    job = next; history = nextHistory;
    redraw();
  }
  async function exclusive(phase, fn) {
    if (busy) return;
    busy = phase; if (phase === 'analyze' || phase === 'open') batchAt = Date.now(); error = ''; ++probeSeq; redraw();
    try {
      const result = await navigator.locks.request('pk-trends-tasks-v1', { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('另一个侧栏正在采集或分析 Trends，请等它停止后重试');
        if (!stopped) return fn();
      });
      if (result?.error) {
        error = result.storageError ? `${humanError(result.error)}；本地保存失败：${humanError(result.storageError)}` : result.error;
      }
      return result;
    } catch (e) { error = e.message; return { error, stop: e.stop }; }
    finally { busy = ''; redraw(); }
  }
  async function run(fn, admitted = null, context = admitted?.context || source?.context || contextShown()) {
    if (runner || busy || selectionRead) return;
    stopped = false; error = '';
    runner = { seq:navSeq, id:admitted?.id, context };
    try { return await fn(); }
    finally {
      if (peek) { job = peek.job; peek = null; }
      runner = null; redraw();
      await reconcileSource();
    }
  }
  function claimRunner(next, fresh) {
    const key = relatedKey(next.context);
    // 未切走或已返回同一查询时，接续首次保存；精确历史选择保留原快照。
    const claim = runner.seq === navSeq || (fresh && key && key === cur && !selectedExact);
    if (claim && fresh) stash();
    else if (!claim && fresh && !peek) peek = { job };
    job = next;
    runner.id = job.id; runner.context = job.context;
    if (fresh && key) void patchNav(key, { seed:job.context.seed, url:job.context.url,
      view:{ page:0, newOnly:false }, ...(claim && { at:new Date().toISOString() }) });
    if (claim && fresh) {
      peek = null;
      cur = key; selected = job.context; selectedExact = false; miss = null; navError = ''; announced = ''; initialized = true;
      show(false);
    }
  }
  function guard(s) {
    if (s.ctx !== job.ctx) throw new Error('主词、地区或时间范围已变化，已暂停；切回原条件继续');
    for (const key of ['top', 'rising']) {
      if (s.groups[key].total !== job.totals[key]) throw new Error('源表数量已变化，请重新采集，旧任务仍保留');
      for (const r of s.groups[key].rows) {
        const saved = job.groups[key][r.rank - 1];
        if (saved && JSON.stringify(saved) !== JSON.stringify(r)) throw new Error('已保存页内容发生变化，请重新采集；旧任务仍保留');
      }
    }
    return s;
  }
  async function move(tabId, key, direction) {
    if (stopped) throw new Error('已停止，点击继续采集可恢复');
    const before = guard(await read(tabId)).groups[key];
    if (stopped) throw new Error('已停止，点击继续采集可恢复');
    if (!await read(tabId, 'move', key, direction)) throw new Error('翻页控件不可用，已保存进度');
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (stopped) throw new Error('已停止，点击继续采集可恢复');
      const s = guard(await read(tabId)), g = s.groups[key];
      if (g.rows.length && (direction === 'prev' ? g.start < before.start : g.start > before.start)) return s;
      await sleep(200);
    }
    throw new Error('翻页后数据没有更新，请重新读取后继续');
  }
  function mergeRows(groups) {
    const old = new Map((job.rows || []).map(x => [x.kw, x])), rows = new Map();
    for (const key of ['top', 'rising']) for (const r of groups[key]) {
      if (!rows.has(r.kw)) rows.set(r.kw, { ...old.get(r.kw), kw: r.kw, sources: [], reports: old.get(r.kw)?.reports || {} });
      rows.get(r.kw).sources.push({ group: key, rank: r.rank, interest: r.interest, change: r.change });
    }
    return [...rows.values()];
  }
  async function verifyAll(tabId) {
    // 另一组采集期间离开视野的页也可能更新，完成前再逐页对照原值。
    for (const key of ['top', 'rising']) {
      let s = guard(await read(tabId));
      while (s.groups[key].hasPrev) s = await move(tabId, key, 'prev');
      for (;;) {
        if (stopped) throw new Error('已停止，点击继续采集可恢复');
        const g = s.groups[key];
        if (g.rows.length === 0 && g.total !== 0) throw new Error('查询表仍在加载，已保留进度');
        if (!g.hasNext) break;
        s = await move(tabId, key, 'next');
      }
    }
  }
  function collect(resume) {
    const expectedCtx = !displayed() && miss === null ? source?.ctx : undefined;
    return run(() => collectAndComplete(resume, expectedCtx), resume ? job : null);
  }
  async function collectAndComplete(resume, expectedCtx) {
    const mine = await exclusive('collect', async () => {
      const active = await activeTab();
      if (stopped) return;
      const tab = isPage(active?.url) ? await getTab(active.id) : active;
      if (stopped) return;
      return collectIn(tab, resume, null, expectedCtx);
    });
    if (!error && !stopped && job?.status === 'done' && mine === job) return completeData();
  }
  async function collectIn(tab, resume, ready = null, expectedCtx = ready?.scan.ctx) {
    source = null; sourceError = ''; nonTrendsTab = !isPage(tab?.url);
    if (!isPage(tab?.url)) throw new Error('请先切回要采集的 Google Trends 页面');
    let s = ready?.scan ?? await read(tab.id);
    if (stopped) return;
    source = { tabId: tab.id, ...s };
    if (expectedCtx && s.ctx !== expectedCtx) throw new Error(pageMismatch);
    resume ??= job?.status === 'paused' && s.ctx === job.ctx;
    if (resume) {
      if (!job) throw new Error('没有可恢复的任务');
      guard(s);
      claimRunner(job, false);
    } else {
      if (!rowsReady(s)) throw new Error('查询表仍在加载，已保留进度');
      const baseline = await previousComplete(s.context);
      if (stopped) return;
      if (ready && Date.now() >= ready.deadline) throw new Error(readinessTimeout);
      // 基准读取期间标签页或表格可能已变化；首次写入前重新确认来源。
      const first = await read(tab.id);
      if (stopped) return;
      const current = await getTab(tab.id);
      if (stopped) return;
      if (ready && Date.now() >= ready.deadline) throw new Error(readinessTimeout);
      if (!committed(current) || current.url !== tab.url || !scanMatchesTab(first, current) || first.ctx !== s.ctx ||
          (ready && relatedKey(first.context) !== ready.key)) throw new Error(pageMismatch);
      if (!rowsReady(first)) throw new Error('查询表仍在加载，已保留进度');
      s = first;
      source = { tabId: tab.id, ...s };
      claimRunner({ id: crypto.randomUUID(), rev: 0, ctx: s.ctx, context: { ...s.context, capturedAt: new Date().toISOString() }, status: 'paused',
        totals: { top: s.groups.top.total, rising: s.groups.rising.total }, groups: { top: [], rising: [] }, rows: [], baseline }, true);
      await save();
    }
    exploreTab = { id:tab.id, url:tab.url };
    for (const key of ['top', 'rising']) {
      if (!resume || key !== 'top') s = guard(await read(tab.id));
      while (s.groups[key].hasPrev) s = await move(tab.id, key, 'prev');
      for (;;) {
        if (stopped) throw new Error('已停止，点击继续采集可恢复');
        const g = s.groups[key], saved = [...job.groups[key]];
        if (g.rows.length === 0 && g.total !== 0) throw new Error('查询表仍在加载，已保留进度');
        for (let i = 0; i < g.rows.length; i++) {
          const r = g.rows[i], index = r.rank - 1;
          if (i && r.rank !== g.rows[i - 1].rank + 1) throw new Error('源页排名不连续，已暂停');
          if (index < saved.length) {
            if (JSON.stringify(saved[index]) !== JSON.stringify(r)) throw new Error('已保存页内容发生变化，请重新采集；旧任务仍保留');
          } else {
            if (index !== saved.length || saved.some(x => x.kw === r.kw)) throw new Error('源页出现缺行或重复关键词，已暂停');
            saved.push(r);
          }
        }
        const groups = { ...job.groups, [key]: saved };
        await save({ groups, rows: mergeRows(groups) });
        if (!g.hasNext) {
          if (saved.length !== g.total) throw new Error('尚未收齐全部记录，请继续采集');
          break;
        }
        s = await move(tab.id, key, 'next');
      }
    }
    await verifyAll(tab.id);
    const previous = new Set(job.baseline?.keywords || []);
    await save({ status: 'done', completedAt: new Date().toISOString(), rows: job.rows.map(x => ({ ...x, isNew: !!job.baseline && !previous.has(wordKey(x.kw)) })) });
    return job;
  }
  const kdEnabled = () => !!config && (!Object.hasOwn(config, 'kdConfigured') || config.kdConfigured === true);
  const needsEnabled = () => config?.configured === true;
  const needsExplanation = j => needsEnabled() && (j.needError || j.rows.some(x => !x.need));
  const needsCompletion = j => needsExplanation(j) || (kdEnabled() && (j.kdError || j.rows.some(x => !x.kd)));
  const missingKD = () => job.rows.filter(x => !x.kd).map(x => x.kw);
  async function completeData() {
    const settings = await readConfig().catch(() => null); // 服务状态由 readConfig 记录，采集结果已保存。
    if (!settings || settings !== config || stopped) return;
    const missing = missingKD(), cachedOnly = settings.kdConfigured === false;
    if ((cachedOnly && missing.length) || (kdEnabled() && (missing.length || job.kdError))) {
      const result = await lookupKD(missing.length ? missing : undefined, cachedOnly);
      if (result?.stop) return result;
      if (!stopped && result?.down && !config) await checkConfig();
    }
    if (!stopped && needsExplanation(job)) await analyze(config);
  }
  function update(resume) {
    if (miss !== null) return;
    if (job?.status === 'done') {
      if (configPending) return;
      if (needsCompletion(job)) return run(completeData, job);
    }
    return collect(resume);
  }
  function kdReceiptChanges({ receipts, sharedReceipts, costState, cost }) {
    const seen = new Set(job.kdReceipts || []);
    const owned = new Set(Array.isArray(receipts) ? receipts.filter(id => typeof id === 'string' && id) : []);
    const fresh = [...owned].filter(id => !seen.has(id));
    const changes = {};
    if (fresh.length) changes.kdReceipts = [...seen, ...fresh];
    // 费用是响应的合计，只有部分回执是新的时无法分摊。
    const partial = fresh.length > 0 && fresh.length < owned.size;
    if (costState === 'unknown' || partial) changes.kdCostUnknown = true;
    if (!Number.isFinite(cost) || cost < 0 || (cost === 0 && costState === 'unknown')) return changes;
    const legacy = receipts === undefined && sharedReceipts === undefined && costState === undefined;
    if (legacy || (fresh.length && !partial) || (cost === 0 && costState === 'none')) {
      changes.kdCost = Number(((job.kdCost || 0) + cost).toFixed(6));
    }
    return changes;
  }
  async function lookupKD(words, cachedOnly = false) {
    return exclusive('kd', async () => {
      if (!job?.rows.length) throw new Error('请先采集关键词');
      if (!words && job.status !== 'done') throw new Error('采集完成后才能批量查询 KD；单词可逐个查询');
      let changes = {};
      try {
        if (!cachedOnly) await save({ kdError: '' });
        const todo = words || job.rows.map(x => x.kw);
        for (let start = 0; start < todo.length; start += 100) {
          if (stopped) return;
          const batch = todo.slice(start, start + 100);
          const body = { items: batch.map(kw => ({ kw })) };
          if (cachedOnly) body.cachedOnly = true;
          const r = await request('kd', body, cachedOnly ? undefined : changes);
          if (!Array.isArray(r.results) || (!cachedOnly && r.results.length !== batch.length) ||
              new Set(r.results.map(x => x?.kw)).size !== r.results.length ||
              !Number.isFinite(r.cost) || r.cost < 0 || (cachedOnly && r.cost !== 0) ||
              r.results.some(x => !batch.includes(x?.kw) || x.source !== 'DataForSEO' ||
                x.locationCode !== 2840 || x.languageCode !== 'en' || !Number.isFinite(Date.parse(x.checkedAt)) ||
                (x.value !== null && (!Number.isInteger(x.value) || x.value < 0 || x.value > 100)))) {
            throw new Error('KD 返回内容与关键词或地区不符，未保存为成功结果');
          }
          if (cachedOnly && !r.results.length) continue;
          const values = new Map(r.results.map(({ kw, ...value }) => [kw, value]));
          await save({ ...changes, rows: job.rows.map(x => values.has(x.kw) ? { ...x, kd: values.get(x.kw) } : x) });
          changes = {};
        }
      } catch (e) {
        const result = { error: e.message, stop: e.stop, ...(e.down && { down: true }) };
        try { await save({ ...changes, kdError: result.error }); }
        catch (storage) { result.storageError = storage.message; }
        return result;
      }
    });
  }
  async function analyze(checkedSettings) {
    return exclusive('analyze', async () => {
      if (job?.status !== 'done') throw new Error('请先收齐两组关键词');
      try {
        const settings = checkedSettings ?? await readConfig();
        if (!settings.configured) throw new Error(settings.disabled || '本机模型尚未配置，关键词已保存');
        await save({ needStatus: 'running', needError: '' });
        const todo = job.rows.filter(x => !x.need);
        for (let start = 0; start < todo.length; start += 10) {
          if (stopped) { await save({ needStatus: 'paused' }); return; }
          const batch = todo.slice(start, start + 10); batchAt = Date.now(); redraw();
          const r = await request('needs', { context: job.context, items: batch.map(({ kw }) => ({ kw })) });
          if (r.basis !== 'keyword_need' || !Array.isArray(r.results) || r.results.length !== batch.length ||
              new Set(r.results.map(x => x.kw)).size !== batch.length || batch.some(x => !r.results.some(y => y.kw === x.kw && typeof y.need === 'string' && y.need.trim() && y.need.length <= 180))) throw new Error('需求说明与关键词未对应，已完成部分保留');
          const needs = new Map(r.results.map(x => [x.kw, x.need]));
          await save({ rows: job.rows.map(x => needs.has(x.kw) ? { ...x, need: needs.get(x.kw), needAt: new Date().toISOString() } : x) });
        }
        await save({ needStatus: 'done' });
      } catch (e) {
        await save({ needStatus: 'error', needError: e.message });
        throw e;
      }
    });
  }
  function exportCSV() {
    if (!job || runner || busy || selectionRead) return;
    const lines = [['主词','地区','时间范围','组别','排名','关键词','相对热度','变化','用户需求','KD','KD来源','KD地区','KD查询时间','本次新增','对比基准时间','源页面','采集时间'].map(x => csvCell(x)).join(',')];
    for (const row of job.rows) for (const src of row.sources) {
      const c = job.context;
      lines.push([c.seed,c.geo,c.date,names[src.group],src.rank,row.kw,src.interest,src.change,row.need || '',row.kd ? (row.kd.value ?? '暂无数据') : '未查询',row.kd?.source || '',row.kd?'美国/英语':'',row.kd?.checkedAt || '',job.baseline ? (job.status==='done'?(row.isNew?'是':'否'):'待采完对比') : '未建立基准',job.baseline?.at || '',c.url,c.capturedAt].map(v => csvCell(v,true)).join(','));
    }
    download(`GoogleTrends_需求说明_${today()}.csv`,lines);
  }
  function exportHTML() {
    if (!job || runner || busy || selectionRead) return;
    downloadBlob(`GoogleTrends_需求说明_${today()}.html`,new Blob([TrendsReport.build(job,'needs')],{type:'text/html;charset=utf-8'}));
  }
  function statusMarkup(shown) {
    const j = runner ? (runner.id ? job : null) : shown;
    const needs = needsEnabled(), kd = kdEnabled();
    const rows = j?.rows || [], total = rows.length, ready = rows.filter(x=>(!needs||x.need)&&(!kd||x.kd)).length;
    // 停用接口后保留历史错误，仍显示本次显式请求的错误。
    const showNeedError = !config || needs || error === j?.needError;
    const showKDError = !config || kd || error === j?.kdError;
    const elapsed = Math.max(0, Math.floor((Date.now()-batchAt)/1000));
    let title=total?`${total} 个词${ready===total?'已就绪':` · 待补全 ${total-ready} 个`}`:'等待采集',note='',kind=ready===total&&total?'done':'idle';
    if (runner) {
      kind='working';
      const seed = runner.context?.seed;
      if (busy === 'open') { title='正在打开'; note=`已等待 ${elapsed} 秒`; }
      else if (busy === 'collect') {
        title='正在采集';
        note=`热门 ${j?.groups?.top.length || 0}/${j?.totals?.top || 0} · 上升 ${j?.groups?.rising.length || 0}/${j?.totals?.rising || 0}`;
      }
      else if (busy === 'kd') { title='正在补充 KD'; note=`${rows.filter(x=>x.kd).length}/${total}`; }
      else if (busy === 'analyze') { title='正在解释关键词'; note=`${rows.filter(x=>x.need).length}/${total} · 当前批次 ${elapsed} 秒`; }
      else title='正在处理';
      if (stopped) title=busy==='collect'||busy==='open'?'正在暂停':'保存后暂停';
      if (seed) title+=`「${seed}」`;
      const savedAt=Date.parse(j?.at);
      if (Number.isFinite(savedAt)) note+=` · 最近保存 ${new Date(savedAt).toLocaleTimeString('zh-CN',{hour12:false})}`;
    } else if ((showNeedError && j?.needStatus === 'error') || (showKDError && j?.kdError)) { title='补全未完成，已保存的词保留';kind='error'; }
    else if (j?.status === 'paused') { title='已暂停，可继续采集'; }
    const runnerKey = relatedKey(runner?.context);
    const back = runnerKey && (runnerKey !== cur || (runner.id && peek))
      ? navButton({ key:runnerKey, seed:runner.context.seed }, `回到「${runner.context.seed}」`, true) : '';
    const link=configError || (config && !configPending ? '本机服务已连接' : '正在检查服务');
    return `<section class="tr-run ${kind}" aria-live="polite"><div><strong>${esc(title)}</strong><span>${esc(link)}</span></div>${note?`<p>${esc(note)}</p>`:''}${back}${showNeedError&&j?.needError?`<p class="tr-error">${esc(humanError(j.needError))}</p>`:''}${showKDError&&j?.kdError?`<p class="tr-error">KD：${esc(humanError(j.kdError))}</p>`:''}</section>`;
  }
  function navButton(item, label = item.seed, runnerReturn = false) {
    return `<button type="button" data-tr="nav" data-key="${esc(item.key)}"${runnerReturn?' data-runner-return="true"':''} title="${esc(label)}">${esc(label)}</button>`;
  }
  function navigationMarkup(context) {
    const key = relatedKey(context);
    const path = pathOf(key), pathKeys = new Set(path.map(it => it.key));
    const recent = [...items.values()].filter(it => it.at && it.key !== key && !pathKeys.has(it.key)).sort(recentFirst).slice(0,6);
    const older = path.slice(0,-5);
    const more = older.length ? `<details class="tr-path-more"><summary aria-label="更早的来路（${older.length} 个）" data-tr="path-menu">… ${older.length} ▾</summary><div class="tr-export-body">${older.map(it=>navButton(it)).join('')}</div></details>` : '';
    const ancestors = path.slice(-5,-1).map(it=>navButton(it));
    const pathLine = ancestors.length ? `<nav class="tr-path" aria-label="来路">${[more,...ancestors,`<strong aria-current="page">${esc(context.seed)}</strong>`].filter(Boolean).join('<span aria-hidden="true">›</span>')}</nav>` : '';
    const recentLine = recent.length ? `<nav class="tr-recent" aria-label="最近"><span>最近</span><div>${recent.map(it=>{
      const same = recent.some(other=>other.key!==it.key && wordKey(other.seed)===wordKey(it.seed));
      return navButton(it, same ? `${it.seed} · ${dateLabel(navContext(it.url,it.seed).date)}` : it.seed);
    }).join('')}</div></nav>` : '';
    return { pathLine, recentLine };
  }
  function drillButton(word, context, fixedWord = false) {
    const child = drillContext(word, context, fixedWord);
    const disabledTitle = !child ? '这张词表缺少来源网址，无法沿用筛选条件' : relatedKey(child) === relatedKey(contextShown()) ? '当前词表' : '';
    return `<button type="button" class="btn tr-drill" data-tr="drill" data-word="${esc(word)}"${fixedWord?' data-fixed="true"':''} aria-label="${esc('相关词：'+word)}" ${disabledTitle?`title="${disabledTitle}" disabled`:''}>相关词</button>`;
  }
  function fixedMarkup(context) {
    const pages = Math.max(1, Math.ceil(fixed.length / 20)); fixedPage = Math.min(fixedPage, pages - 1);
    const hasSeed = context && fixed.some(x => wordKey(x.kw) === wordKey(context.seed));
    return `<section class="tr-fixed"><button class="tr-fixed-toggle" data-tr="fixed-toggle" aria-expanded="${fixedOpen}">固定词表 <span>${fixed.length} 词 · ${fixedOpen?'收起':'展开'}</span></button>
      ${fixedOpen ? `<p>点击词名，查看它与 gpts 的 Trends 对比。</p><form class="tr-fixed-add" data-tr="fixed-form"><input class="search" data-tr="fixed-input" aria-label="添加固定词" placeholder="输入固定词" maxlength="200" value="${esc(fixedDraft)}"><button class="btn" ${fixedBusy?'disabled':''}>加入</button></form>
      ${context ? `<button class="btn" data-tr="fixed-seed" ${fixedBusy||hasSeed?'disabled':''}>${hasSeed?'当前主词已固定':'固定当前主词：'+esc(context.seed)}</button>` : ''}
      <ul>${fixed.slice(fixedPage*20,(fixedPage+1)*20).map(x=>`<li><a class="ext" href="${esc(TrendsReport.trendUrl(x.kw))}" title="${trendLinkTitle}">${esc(x.kw)}</a>${drillButton(x.kw, displayed()?.context, true)}<button class="btn" data-tr="fixed-remove" data-word="${esc(x.kw)}" aria-label="${esc('移除 '+x.kw)}" ${fixedBusy?'disabled':''}>移除</button></li>`).join('')}</ul>
      ${!fixed.length?'<p>还没有固定词，可从下方词表直接加入。</p>':''}${pages>1?`<div class="tr-pagination"><button class="btn" data-tr="fixed-prev" ${fixedPage?'':'disabled'}>上一页</button><span>${fixedPage+1}/${pages}</span><button class="btn" data-tr="fixed-next" ${fixedPage+1<pages?'':'disabled'}>下一页</button></div>`:''}` : ''}
      ${fixedError?`<p class="tr-error" role="alert">${esc(fixedError)}</p>`:''}${fixedNote?`<p role="status">${esc(fixedNote)}</p>`:''}</section>`;
  }
  const canFilterNew = j => j?.status === 'done' && !!(j.baseline || j.rows.some(x=>x.isNew));
  function visibleRows(j) {
    const onlyNew = newOnly && canFilterNew(j);
    const rows = (j?.rows || []).filter(x => (group === 'all' || x.sources.some(s => s.group === group)) &&
      x.kw.toLowerCase().includes(query.toLowerCase()) && (!onlyNew || x.isNew));
    if (changeOrder) return rows.sort((a,b) => TrendsReport.compareChange(a,b,changeOrder,group));
    return kdOrder ? rows.sort((a,b) => TrendsReport.compareKD(a,b,kdOrder)) : rows;
  }
  function markup() {
    const j=displayed(),rows=j?.rows || [],context=contextShown();
    const { pathLine, recentLine } = navigationMarkup(context);
    const filtered=visibleRows(j),fixedKeys=new Set(fixed.map(x=>wordKey(x.kw)));
    const pages=Math.max(1,Math.ceil(filtered.length/20));page=Math.min(page,pages-1);
    const canCompare=canFilterNew(j);
    const historyId = selectionRead ? selectionRead.jobId : j?.id;
    const indexed = history.some(h => h.id === historyId);
    const fill=j?.status==='done'&&needsCompletion(j);
    const checking=j?.status==='done'&&configPending;
    const needPlaceholder=config&&!needsEnabled()?'未启用需求说明':'待补全需求说明';
    const kdDisabled=config&&!kdEnabled(), kdPlaceholder=kdDisabled?'未启用':'未查';
    const kdTitle=kdDisabled?'未启用 KD 查询':config?'采集后自动查询':'未查';
    const resume=j?.status==='paused'&&source?.ctx===j.ctx;
    const blocked=runner||busy||selectionRead;
    const capturedAt=Date.parse(j?.context?.capturedAt);
    const captureNote=Number.isFinite(capturedAt)?` · 采集于 ${esc(new Date(capturedAt).toLocaleTimeString('zh-CN',{hour12:false}))}`:'';
    let sourceNote='';
    if (j && source && source.ctx !== j.ctx) {
      sourceNote=`已保存的词表；当前标签页是「${esc(source.context.seed)}」${isPage(context?.url)?` <button class="btn" data-tr="open-page" ${blocked?'disabled':''}>在 Trends 打开</button>`:''}`;
    } else if (j && !source && nonTrendsTab) sourceNote='当前标签页不是 Google Trends 查询页';
    const primary = runner ? '<button class="btn primary" data-tr="stop">暂停</button>'
      : miss !== null ? `<button class="btn primary" data-tr="open-collect" ${blocked?'disabled':''}>打开并采集</button>`
      : `<button class="btn primary" data-tr="update" value="${resume?'resume':''}" ${!blocked&&!checking&&(source||fill)?'':'disabled'}>${fill?'补全当前词表':checking?'正在检查服务':resume?'继续采集':j&&source&&source.ctx!==j.ctx?'采集当前页':'采集／更新'}</button>`;
    return `<div class="list trends-list"><header class="tr-heading"><h2 tabindex="-1" aria-describedby="tr-selection-status">关键词需求</h2><span id="tr-selection-status" class="tr-announcement" role="status">${esc(announced)}</span>
      ${pathLine}<p>${context?`${pathLine?'':`<strong>${esc(context.seed)}</strong> · `}${esc(context.geo==='Worldwide'?'全球':context.geo)} · ${esc(dateLabel(context.date))}${miss!==null?' · 未采集':captureNote}`:'Google Trends'}</p>${recentLine}
      ${sourceNote?`<p class="tr-source-note" data-ctx-line>${sourceNote}</p>`:''}${navError?`<p class="tr-error" role="alert">${esc(navError)}</p>`:''}</header>
      ${fixedMarkup(context)}
      <div class="tr-controls">${primary}
        <button class="btn" data-tr="probe" title="重新识别当前标签页并读取对应词表" ${blocked?'disabled':''}>${selectionRead.manual?'刷新中…':'刷新'}</button>
        ${rows.length?`<details name="tr-actions" class="tr-export-menu"><summary data-tr="export-menu">导出</summary><div class="tr-export-body"><button class="btn" data-tr="export-html" ${blocked?'disabled':''}>HTML</button><button class="btn" data-tr="export" ${blocked?'disabled':''}>CSV</button></div></details>`:''}
        <details name="tr-actions" class="tr-options"><summary data-tr="options-menu">更多</summary><div class="tr-options-body">
          ${history.length?`<label class="tr-history">历史词表<select class="sel" data-tr="history" aria-label="历史任务">${!indexed?'<option value="" selected disabled>选择词表</option>':''}${history.map(h=>{
            const at=Date.parse(h.at);
            return `<option value="${esc(h.id)}" ${h.id===historyId?'selected':''}>${esc(h.context.seed)}${Number.isFinite(at)?` · ${esc(new Date(at).toLocaleString('zh-CN',{hour12:false}))}`:''}</option>`;
          }).join('')}</select></label>`:''}
          ${rows.length&&j.status==='done'?`<button type="button" class="btn" data-tr="kd-all" ${blocked?'disabled':''}>查询 KD</button>`:''}
          <button class="btn" data-tr="collect" ${blocked||!source||miss!==null?'disabled':''}>从头采集</button>
          ${j?.baseline?`<p>与 ${esc(new Date(j.baseline.at).toLocaleString('zh-CN',{hour12:false}))} 的完整词表比较。</p>`:'<p>首次采集建立基准，再次采集会标出新增词。</p>'}
        </div></details>
      </div>
      ${(runner || miss===null) ? statusMarkup(j) : ''}
      ${miss!==null?`<section class="tr-run tr-miss"><strong>还没有「${esc(context.seed)}」的相关词</strong>
        ${miss?`<p>${esc(miss)}</p>`:''}
        ${runner?`<p>正在处理「${esc(runner.context?.seed || '')}」，完成或暂停后可采集「${esc(context.seed)}」</p><button class="btn" data-tr="open-collect" disabled>打开并采集</button>`:
          '<p>点「打开并采集」会在 Trends 标签页打开这个词并采集两组相关词；不查 KD、不生成需求说明。</p>'}</section>`:''}
      ${error&&error!==j?.needError&&error!==j?.kdError?`<p class="tr-error" role="alert">${esc(humanError(error))}</p>`:''}
      ${sourceError&&sourceError!==error?`<p class="tr-error" role="alert">${esc(sourceError)}</p>`:''}
      ${rows.length?`<div class="tr-filters"><input class="search" data-tr="search" data-act="tr-search" aria-label="搜索趋势词" maxlength="200" placeholder="搜索关键词" value="${esc(query)}"><select data-tr="group" aria-label="相关词组"><option value="all">两组全部</option>${Object.entries(names).map(([v,n])=>`<option value="${v}" ${v===group?'selected':''}>${n}</option>`).join('')}</select></div>
      <div class="tr-result-tools"><span>KD：DataForSEO · 美国/英语</span><button class="btn" data-tr="fixed-all" ${fixedBusy||!filtered.length?'disabled':''}>${query||group!=='all'||newOnly?'固定筛选结果':'全部加入固定词表'}（${filtered.length}）</button></div>`:''}
      ${rows.length?`<label class="tr-new-filter" title="${canCompare?'与上次完整词表比较':'没有完整对比基准时不判断新增'}"><input type="checkbox" data-tr="new-only" ${canCompare?'':'disabled'} ${newOnly&&canCompare?'checked':''}>只看新增（${canCompare?rows.filter(x=>x.isNew).length:'未比较'}）</label>`:''}
      ${rows.length?`<p class="tr-scroll-hint">左右滑动查看完整表格</p><div class="tr-table-wrap" tabindex="0" aria-label="关键词表，可左右滚动"><table class="tr-table" aria-label="关键词需求词表"><colgroup><col><col><col><col><col></colgroup><thead><tr><th scope="col">关键词</th><th scope="col">用户需求</th><th scope="col" title="Trends页面原值">搜索热度</th><th scope="col" title="Trends页面原值" aria-sort="${changeOrder===1?'ascending':changeOrder===-1?'descending':'none'}"><button class="tr-sort" data-tr="sort-change" title="按变化排序；两组取较大值，暴增最高，无数据置后">变化 ${TrendsReport.sortIcon}</button></th><th scope="col" aria-sort="${kdOrder===1?'ascending':kdOrder===-1?'descending':'none'}"><button class="tr-sort" data-tr="sort-kd" title="按 KD 排序，点击切换升降序">KD ${TrendsReport.sortIcon}</button></th></tr></thead><tbody>
      ${filtered.slice(page*20,(page+1)*20).map(x=>`<tr class="tr-row"><td><div class="tr-word"><a class="ext tr-term" href="${esc(TrendsReport.trendUrl(x.kw))}" title="${trendLinkTitle}">${esc(x.kw)}</a><a class="ext tr-gefei" href="${esc(TrendsReport.mineUrl(x.kw))}" title="${esc('哥飞需求挖掘：'+x.kw)}" aria-label="${esc('哥飞需求挖掘：'+x.kw)}"><img src="${TrendsReport.gefeiIcon}" width="20" height="20" alt=""></a>${semrushLink(x.kw)}${x.isNew?'<span class="tr-new">新增</span>':''}</div>${drillButton(x.kw,context)} <button class="btn tr-pin" data-tr="fixed-word" data-word="${esc(x.kw)}" aria-label="${esc((fixedKeys.has(wordKey(x.kw))?'已固定 ':'加入固定词表 ')+x.kw)}" ${fixedBusy||fixedKeys.has(wordKey(x.kw))?'disabled':''}>${fixedKeys.has(wordKey(x.kw))?'已固定':'+ 固定'}</button></td>
      <td class="tr-need ${x.need?'':'pending'}">${esc(x.need||needPlaceholder)}</td><td class="tr-interest">${esc(TrendsReport.metricText(x,'interest',group))}</td><td class="tr-change">${esc(TrendsReport.metricText(x,'change',group))}</td><td class="tr-kd" title="${esc(x.kd?'DataForSEO · 美国/英语 · '+new Date(x.kd.checkedAt).toLocaleString('zh-CN',{hour12:false}):kdTitle)}">${esc(x.kd?(x.kd.value??'暂无数据'):kdPlaceholder)}</td></tr>`).join('')}
      ${!filtered.length?'<tr><td colspan="5">没有匹配的关键词。</td></tr>':''}</tbody></table></div>`:''}
      ${filtered.length?`<div class="tr-pagination"><button class="btn" data-tr="prev" ${page?'':'disabled'}>上一页</button><span>${page+1}/${pages} · ${filtered.length} 词</span><button class="btn" data-tr="next" ${page+1<pages?'':'disabled'}>下一页</button></div>`:''}</div>`;
  }
  $('#tab-trends').onclick = () => setView('trends');
  view.addEventListener('click', ev => {
    const button = ev.target.closest('[data-tr]'), action = button?.dataset.tr;
    if (button?.disabled) return;
    if (action === 'update') return update(button.value === 'resume' ? true : undefined);
    else if (action === 'kd-all' && displayed()?.status === 'done' && displayed().rows.length) {
      return run(() => {
        const missing = missingKD();
        return lookupKD(missing.length ? missing : undefined);
      }, job);
    }
    else if (action === 'collect' && miss === null) return collect(false);
    else if (action === 'export') exportCSV();
    else if (action === 'export-html') exportHTML();
    else if (action === 'probe') return probe(false, true);
    else if (action === 'drill') return drill(button.dataset.word, button.dataset.fixed);
    else if (action === 'nav') {
      const item = items.get(button.dataset.key);
      const context = runner && relatedKey(runner.context) === button.dataset.key ? runner.context
        : item && navContext(item.url, item.seed);
      if (context) return go({ context });
    }
    else if (action === 'open-collect' && miss !== null) return openSelected(selected, true);
    else if (action === 'open-page' && displayed()) return openSelected(displayed().context, false);
    else if (action === 'stop') { stopped = true; }
    else if (action === 'sort-kd') { kdOrder = kdOrder === 1 ? -1 : 1; changeOrder = 0; page = 0; changeView({ sort:'kd', dir:kdOrder, page }); }
    else if (action === 'sort-change') { changeOrder = changeOrder === -1 ? 1 : -1; kdOrder = 0; page = 0; changeView({ sort:'change', dir:changeOrder, page }); }
    else if (action === 'fixed-word') editFixed([button.dataset.word]);
    else if (action === 'fixed-all') editFixed(visibleRows(displayed()).map(x => x.kw));
    else if (action === 'fixed-seed') editFixed([contextShown().seed]);
    else if (action === 'fixed-remove') editFixed([], wordKey(button.dataset.word));
    else if (action === 'fixed-toggle') { fixedOpen = !fixedOpen; redraw(); }
    else if (action === 'fixed-prev' || action === 'fixed-next') { fixedPage += action === 'fixed-next' ? 1 : -1; redraw(); }
    else if (action === 'prev' || action === 'next') { page = Math.max(0, page + (action === 'next' ? 1 : -1)); changeView({ page }); }
  });
  view.addEventListener('submit', ev => {
    if (ev.target.dataset.tr !== 'fixed-form') return;
    ev.preventDefault(); editFixed([fixedDraft]);
  });
  view.addEventListener('input', ev => {
    if (ev.target.dataset.tr === 'search') { query = ev.target.value.slice(0,200); page = 0; changeView({ query, page }); }
    else if (ev.target.dataset.tr === 'fixed-input') fixedDraft = ev.target.value;
  });
  view.addEventListener('change', async ev => {
    const action = ev.target.dataset.tr;
    if (action === 'group') { group = ev.target.value; page = 0; changeView({ group, page }); }
    else if (action === 'new-only') { newOnly = ev.target.checked; page = 0; changeView({ newOnly, page }); }
    else if (action === 'history' && ev.target.value) {
      const jobId = ev.target.value;
      return go({ jobId, context:history.find(h=>h.id===jobId)?.context });
    }
  });
  new MutationObserver(restoreScroll).observe(view, { attributes:true, attributeFilter:['hidden'] });
  if (S.view === 'trends') probe();
  setInterval(() => { if (visible() && busy) redraw(); }, 1000);
  setInterval(() => { if (S.view === 'trends' && !view.hidden) return checkConfig(); }, 10000);
  return { render: () => {
    const active = document.activeElement;
    const canFocus = visible() && !hold() && view.contains(active);
    const heading = canFocus && active.matches('.tr-heading h2');
    const focus = canFocus && active.matches('[data-tr=search], [data-tr=fixed-input], [data-tr=sort-kd], [data-tr=sort-change], [data-tr=new-only], summary[data-tr]') ? active.dataset.tr : null;
    const opened = [...view.querySelectorAll('details[open]')]
      .filter(details => !pendingRestore || !details.classList.contains('tr-path-more')).map(details => details.className);
    view.innerHTML = markup();
    for (const name of opened) {
      const details = view.querySelector('details.' + name);
      if (details) details.open = true;
    }
    if (focus) {
      const next = view.querySelector(`[data-tr="${focus}"]:not(:disabled)`);
      next?.focus({ preventScroll: true });
      if (active.selectionStart != null) next?.setSelectionRange(active.selectionStart, active.selectionEnd, active.selectionDirection);
    }
    if (heading) view.querySelector('.tr-heading h2')?.focus({ preventScroll:true });
    restoreScroll();
  }, onContext: () => probe(true), isPage, state: () => ({ job:displayed(), busy, error:navError || error || sourceError, fixed, fixedError, cur, peek:!!peek }),
  invalidateConfig() {
    configPending = true; configError = ''; redraw();
    return checkConfig();
  },
  };
})();
