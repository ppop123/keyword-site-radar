// 源码版仅访问本机独立服务。
const API = 'http://127.0.0.1:18793';
const SERVICE_CMD = 'python3 manage.py start';
const HOT_TARGETS = [100, 200, 300, 400, 500];
const PAGE_CAP = 50;    // 一轮最多翻多少页，不够再点「再翻 50 页」
const PAGE_GAP = 600;   // 翻页间隔（毫秒），别连续猛翻
const PAGE_TIMEOUT = 40000;

const $ = (s) => document.querySelector(s);
const view = $('#view');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => false)]);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- 链接 ----------

// 关键词分析页（SERP 市场参与者），999 = 全球
const kwUrl = (kw, trafficType) => `${SIM}/digitalsuite/acquisition/keyword/organic/search/999/28d/keywordAnalysis_2` +
  `?keyword=${encodeURIComponent(kw)}&mtd=false&webSource=Total&selectedPageTab=${trafficType === 'paid' ? 'Paid' : 'Organic'}`;
// Google Trends 近 1 个月全球，和基准词 gpts 对比（基准不能动）。
// 格式照 Trends 自己的地址：词先编码一次，整个 q 再编码一次（空格 → %2520）
const TRENDS_BASE = 'gpts';
// 含品牌的词同时比去掉品牌后的写法（「ilovepdf merge pdf」「merge pdf」gpts），看热度是品牌带的还是需求本身在涨（用户 10-13 要的）
const trendsUrl = (kw) => {
  const terms = [kw, judgeOf(kw)?.stripped].filter(Boolean).map(encodeURIComponent);
  return 'https://trends.google.com/explore?geo=Worldwide' + `&q=${encodeURIComponent([...terms, TRENDS_BASE].join(','))}&date=today%201-m`;
};
const trendsTitle = (kw) => { const st = judgeOf(kw)?.stripped; return st ? `Google Trends 近 1 个月：这个词、去掉品牌后的「${st}」、${TRENDS_BASE}` : `Google Trends 近 1 个月，和 ${TRENDS_BASE} 对比`; };
const semrushUrl = (kw) => `https://sem.3ue.co/analytics/keyword-explorer/research/?q=${encodeURIComponent(kw)}`;
const semrushBacklinksUrl = (domain) => 'https://sem.3ue.co/analytics/backlinks/backlinks/?' + new URLSearchParams({
  q: domain, searchType: 'domain', ba_mt: 'active', ba_rel: 'follow',
  ba_lp: 'content', perdomain: '1', ba_adv: '[["+","type","","text"]]', ba_mf: '1',
});
const semrushLink = (kw) => {
  const label = esc('Semrush 关键词研究：' + kw);
  return `<a class="ext semrush" href="${esc(semrushUrl(kw))}" title="${label}" aria-label="${label}">Semrush</a>`;
};

// ---------- 通用 ----------

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}
// sim 各视图的采集边界；官方 Ahrefs 使用独立入口和 reader。
const isSim = (t) => !!t && /^https:\/\/sim\.3ue\.co\//.test(t.url || '');
const isKeywordPage = (url) => /sim\.3ue\.co\/#\/organicsearch\/pageAnalysis\/website-keyword/.test(url || '');
// 只替换路径中的周期，保留重复参数、空值和网址筛选的原始编码。
function hotReport28(url) {
  const route = /^(https:\/\/sim\.3ue\.co\/#\/organicsearch\/pageAnalysis\/website-keyword(?:-v2)?\/[^/?#]+\/[^/?#]+\/)(\d+[dwm])(?=\?)/;
  const match = route.exec(url || '');
  if (!match || match[2] === '28d' || !simKey(url)) return '';
  return url.replace(route, (_, prefix) => prefix + '28d');
}
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
// sim 关键词页上显示的是在看哪个域名
function simKey(url) {
  try {
    const h = new URL(url).hash;
    return new URLSearchParams(h.slice(h.indexOf('?') + 1)).get('key') || '';
  } catch { return ''; }
}

async function api(path, body) {
  let r;
  try {
    r = await RadarLocal.request(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Page-Helper': '1' },
      body: body instanceof Blob ? body : JSON.stringify(body),
    });
  } catch (e) {
    if (e.pairing) throw e;
    throw Object.assign(new Error('本机服务没有响应'), { down: true });
  }
  if (!r.ok) throw new Error(`本机服务出错：${path} HTTP ${r.status}`);
  return r.json();
}

const today = () => new Date().toLocaleDateString('sv');  // YYYY-MM-DD，本地时区
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() / 1000; };
function dayLabel(snap) {
  const days = Math.round((new Date(today()) - new Date(snap.day)) / 86400000);
  return `${snap.day.slice(5)} · ${days === 1 ? '昨天' : `${days} 天前`}`;
}

// 页面网址归一：去掉 utm 之类跟踪参数；# 只在像路由（#/、#!/）时保留——sim 的页面就在 # 后面
function pageKey(url) {
  try {
    const u = new URL(url);
    const tracking = (k) => /^(utm_|gclid$|fbclid$|msclkid$)/i.test(k);
    for (const k of [...u.searchParams.keys()]) if (tracking(k)) u.searchParams.delete(k);
    if (!/^#!?\//.test(u.hash)) u.hash = '';
    else if (u.hash.includes('?')) {  // 路由式 # 里的查询参数也去掉跟踪参数
      const i = u.hash.indexOf('?');
      const q = new URLSearchParams(u.hash.slice(i + 1));
      for (const k of [...q.keys()]) if (tracking(k)) q.delete(k);
      u.hash = u.hash.slice(0, i) + (q.toString() ? '?' + q : '');
    }
    return u.toString();
  } catch { return url; }
}

// 某张表的快照：基线候选（今天以前的，新→旧；同一天反复查不挤掉上周的）+ 同一网址下别的排序
async function loadSnapshots(kind, key, family) {
  const r = await api('/snapshot/list', { kind, key, family });
  const t = today();
  return { bases: r.snapshots.filter((s) => s.day !== t), others: r.others };
}

const csvCell = (v, guard = false) => {
  let s = String(v ?? '');
  if (guard && /^(?:[\t\r\n]|\s*[=+\-@])/.test(s)) s = "'" + s;  // 别让表格软件当公式
  return '"' + s.replace(/"/g, '""') + '"';
};

function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function download(name, lines) {
  // 带 BOM：Excel 直接双击打开中文不乱码
  const blob = new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  downloadBlob(name, blob);
}

const IGNORE_DOMAINS = new Set(['3ue.co', 'similarweb.com']);
const ICON_OPEN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"></path><path d="M10 14 20 4"></path><path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"></path></svg>';
const ICON_CHEVRON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"></path></svg>';
const ICON_ALERT = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v6"></path><path d="M12 16.5v.5"></path></svg>';
const ICON_TABLE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M3 9h18"></path><path d="M9 9v11"></path></svg>';

const NOT_SIM_CARD = `<div class="list"><section class="card"><h2>只在 sim.3ue.co 上用</h2>
  <p>这个视图读的是当前标签页里 sim.3ue.co 的页面，当前标签页不是 sim。</p>
  <a class="btn primary big ext" href="https://sim.3ue.co/">打开 sim.3ue.co</a>
</section></div>`;

function serviceDownCard(what) {
  return `<section class="card err"><h2>${ICON_ALERT}本机查询服务没有响应</h2>
    <p>${esc(what)}需要本机服务。请在源码目录打开终端，运行下面的命令，再点「重新读取」。</p>
    <div class="cmd"><code>${esc(SERVICE_CMD)}</code><button class="btn" type="button" data-act="copy-cmd">复制</button></div>
    <button class="btn primary self-start" type="button" data-act="retry">重新读取</button></section>`;
}

const foldRow = (act, open, text, disabled = '') =>
  `<button class="fold" type="button" data-act="${act}" aria-expanded="${!!open}"${disabled}>${ICON_CHEVRON}${esc(text)}</button>`;

// ---------- 页面状态 ----------

const S = { view: null, tab: null, shown: null, scroll: { domains: 0, hot: 0, words: 0, refs: 0, hosted: 0, names: 0, watch: 0, backlinks: 0 }, tableScroll: {} };
const TABLE_SCROLL = '.ah-table-wrap, .tr-table-wrap';
let heldView = null;
let tabRead = 0;

window.PanelHold = {
  hold() {
    const shown = S.shown;
    heldView = heldView?.shown === shown ? { ...heldView } : {
      shown, top: view.querySelector('.list')?.scrollTop ?? 0,
      left: view.querySelector(TABLE_SCROLL)?.scrollLeft ?? 0,
    };
    if (shown) {
      S.scroll[shown] = heldView.top;
      S.tableScroll[shown] = heldView.left;
    }
    window.SemBacklinksPanel?.cancelHandoff();
    view.hidden = $('.top').hidden = true;
  },
  release() {
    const saved = heldView;
    view.hidden = $('.top').hidden = false;
    $('#open-settings').focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (saved !== heldView) return;
      heldView = null;
      if (saved.shown !== S.shown) return;
      const list = view.querySelector('.list'), table = view.querySelector(TABLE_SCROLL);
      if (list) list.scrollTop = saved.top;
      if (table) table.scrollLeft = saved.left;
    });
  },
  serviceReady() {
    // 词库尚未准备好时由 prepareLibrary 首次同步。已发出的离线请求由 WC_MARKS 锁排在本次重试之前。
    if (W.at && W.dirs && !W.seed) syncWordMarks();
  },
  reconcileJudgeOff(off, changed) {
    if (off === '') ++J.readyEpoch;
    J.off = off;
    if (!changed) return;
    ++J.generation;
    J.err = '';
    if (off) return;
    const asked = HOT.job.judgeAsked;
    for (const kw of asked || []) if (!judgeOf(kw)) asked.delete(kw);
    if (W.items.some(({ kw }) => !judgeOf(kw))) W.judgeFor = undefined;
  },
};

// 顶上不再单独一行写插件名和当前页（10-16 用户：和 Chrome 侧边栏自带的标题重复，「多了一行」）
async function refreshContext() {
  const read = ++tabRead;
  const tab = await activeTab();
  if (read === tabRead) S.tab = tab;
  return tab;
}

// 收起只改变布局，保留输入、滚动位置和正在采集的任务。
const navToggle = $('#nav-toggle');
function updateNavigation() {
  if (!navToggle) return;
  const top = navToggle.closest('.top');
  const compact = top.classList.contains('compact');
  const current = $('#nav-current');
  const collapsible = ['words', 'refs', 'hosted', 'hot'].includes(S.view);
  const quick = $('#quick-query');
  quick.hidden = !collapsible;
  top.classList.toggle('query-closed', collapsible && quick.getAttribute('aria-expanded') !== 'true');
  current.hidden = !compact;
  navToggle.setAttribute('aria-expanded', String(!compact));
  navToggle.firstElementChild.textContent = compact ? '展开' : '收起';
  if (!compact) return;
  const name = $('#tab-' + S.view)?.textContent || 'Sem';
  current.textContent = ['ahrefs','trends'].includes(S.view) ? name : 'Sem  ›  ' + name;
  const details = S.view === 'refs'
    ? [R.q, R.ind !== 'all' && R.ind, R.young && '1 年内', R.filter === 'new' && '首次出现'].filter(Boolean).join(' · ')
    : S.view === 'hosted' ? [T.platform, T.q, T.filter === 'new' && '首次出现'].filter(Boolean).join(' · ')
    : '';
  if (details) {
    const hint = document.createElement('small');
    hint.textContent = details;
    current.append(hint);
  }
  current.title = current.textContent + ' · 展开导航';
}
if (navToggle) {
  const top = navToggle.closest('.top');
  try { top.classList.toggle('compact', localStorage.getItem('panel-compact') === '1'); }
  catch (e) { console.warn('无法读取导航偏好', e.message); }
  navToggle.onclick = () => {
    const list = view.querySelector('.list');
    const scroll = list?.scrollTop;
    const atBottom = list && (scroll > 0 || list.hasAttribute('data-at-bottom'))
      && list.scrollHeight - list.clientHeight - scroll <= 1;
    const compact = top.classList.toggle('compact');
    list?.toggleAttribute('data-at-bottom', compact && atBottom);
    updateNavigation();
    if (list) list.scrollTop = atBottom ? list.scrollHeight : scroll;
    try { localStorage.setItem('panel-compact', compact ? '1' : '0'); }
    catch (e) { console.warn('无法保存导航偏好', e.message); }
  };
  $('#nav-current').onclick = () => { navToggle.click(); $('#tab-' + S.view)?.focus(); };
  $('#quick-query').onclick = ev => {
    const button = ev.currentTarget;
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    updateNavigation();
    if (open) $('#query-input').focus();
  };
}
function setView(v) {
  if (S.view === 'words') W.more = view.querySelector('#wfilters details')?.open ?? W.more;
  if (S.view === 'hot') {
    clearHotIntent(HOT);
    // 离开时取消尚未标注的探测，已开始的采集继续运行。
    if (v !== S.view && !HOT.pending && !selectedHotJob(HOT.job)) ++HOT.seq;
  }
  if (S.view === 'backlinks' && v !== S.view) window.SemBacklinksPanel?.cancelHandoff();
  if (v !== S.view) $('#quick-query').setAttribute('aria-expanded', 'false');
  S.view = v;
  const sem = !['ahrefs', 'trends'].includes(v);
  if (sem) S.semView = v;
  for (const name of ['sem', 'ahrefs', 'trends']) {
    const t = $(`#tab-${name}`), selected = name === 'sem' ? sem : v === name;
    t?.setAttribute('aria-selected', String(selected));
    if (t) t.tabIndex = selected ? 0 : -1;
  }
  const semTabs = $('#sem-tabs');
  if (semTabs) semTabs.hidden = !sem;
  for (const tab of semTabs.querySelectorAll('[role=tab]')) {
    tab.setAttribute('aria-selected', String(tab.id === 'tab-' + v));
  }
  render();
  if (v === 'words' && W.status === 'done') syncWordMarks();
  if (v === 'backlinks') window.SemBacklinksPanel?.onContext();
  if (v === 'ahrefs') window.AhrefsPanel?.onContext();
  if (v === 'trends') window.TrendsPanel?.onContext();
}

// 重画会换掉整个列表：先记住各视图滚到哪，画完滚回去（点 Trends 开新标签页、切回来都会重画）
function render({ scheduleJudge = true } = {}) {
  const list = !heldView && view.querySelector('.list');
  if (list && S.shown) S.scroll[S.shown] = list.scrollTop;
  const table = !heldView && view.querySelector(TABLE_SCROLL);
  if (table && S.shown) S.tableScroll[S.shown] = table.scrollLeft;
  // 后台任务重画时，按同一视图内的操作和行标识恢复焦点。
  const fa = document.activeElement;
  const sameView = !heldView && S.shown === S.view;
  const tableFocused = sameView && table && fa === table;
  const actions = 'button:is([data-act],[data-ah],[data-tr],[data-bl]), select:is([data-act],[data-ah],[data-tr],[data-bl]), input:is([data-act],[data-ah],[data-tr],[data-bl]), summary[data-tr]';
  const focusData = sameView && view.contains(fa) && fa.matches(actions) ? Object.entries(fa.dataset) : null;
  if (S.view === 'domains') renderDomains();
  else if (S.view === 'hot') renderHot(HOT, scheduleJudge);
  else if (S.view === 'words') renderWords(scheduleJudge);
  else if (S.view === 'refs') renderRefs();
  else if (S.view === 'hosted') renderHosted();
  else if (S.view === 'names') renderNames();
  else if (S.view === 'watch') window.CompetitorPanel.render();
  else if (S.view === 'backlinks') window.SemBacklinksPanel?.render();
  else if (S.view === 'ahrefs') window.AhrefsPanel?.render();
  else if (S.view === 'trends') window.TrendsPanel?.render();
  const hideQuery = ['ahrefs', 'trends', 'names', 'backlinks','watch'].includes(S.view);
  for (const id of ['#query-form', '#query-message']) {
    const element = $(id);
    if (element) element.hidden = hideQuery;
  }
  updateNavigation();
  S.shown = S.view;
  if (heldView) return;
  const now = view.querySelector('.list');
  if (now && S.view) now.scrollTop = S.scroll[S.view] || 0;
  const nextTable = view.querySelector(TABLE_SCROLL);
  if (nextTable) nextTable.scrollLeft = S.tableScroll[S.view] || 0;
  if (tableFocused) nextTable?.focus({ preventScroll: true });
  else if (focusData && !view.contains(document.activeElement)) {
    const matches = [...view.querySelectorAll(actions)].filter(el => !el.disabled && el.tagName === fa.tagName &&
      Object.keys(el.dataset).length === focusData.length && focusData.every(([key, value]) => el.dataset[key] === value));
    const el = matches.length === 1 ? matches[0] : view.querySelector('.acts .btn.primary:not(:disabled)');
    el?.focus({ preventScroll: true });
    if (el?.tagName === 'INPUT' && fa.selectionStart != null) {
      el.setSelectionRange(fa.selectionStart, fa.selectionEnd, fa.selectionDirection);
    }
  }
}
// 新的一轮 / 换了筛选：从顶上看起
const scrollTop = (v) => { S.scroll[v] = 0; const l = view.querySelector('.list'); if (l && S.shown === v) l.scrollTop = 0; };

// ---------- Jev 判定（本机服务 /judge）：品牌词。没配 key 就什么都不加 ----------
const J = { map: new Map(), off: '', err: '', busy: 0, generation: 0, readyEpoch: 0 };
const normKw = (kw) => String(kw).split(/\s+/).filter(Boolean).join(' ');  // 只合并空格，大小写不动（原词原样）
const judgeOf = (kw) => J.map.get(normKw(kw));

// list：[{kw, host}]；只判品牌。已经判过的不再问
async function judgeKeywords(list, releaseUnjudged) {
  const seen = new Set();
  const want = list.filter((x) => {
    const k = normKw(x.kw);
    if (seen.has(k) || J.map.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (!want.length) return;
  if (J.off) {
    releaseUnjudged?.(want);
    return;
  }
  const generation = J.generation;
  let staleDisabled = false;
  J.busy++;
  J.err = '';
  // 判定回包只更新画面，释放的未判词留给下一次列表操作。
  render({ scheduleJudge: false });
  try {
    for (let i = 0; i < want.length; i += 50) {
      const readyEpoch = J.readyEpoch;
      const r = await api('/judge', { items: want.slice(i, i + 50).map((x) => ({ kw: x.kw, host: x.host || '' })) });
      if (generation !== J.generation) return;
      if (r.disabled) {
        staleDisabled = readyEpoch !== J.readyEpoch;
        if (!staleDisabled) J.off = r.disabled;
        releaseUnjudged?.(want.slice(i).filter(({ kw }) => !judgeOf(kw)));
        break;
      }
      for (const [k, v] of Object.entries(r.results || {})) {
        J.map.set(normKw(k), v);
      }
      render({ scheduleJudge: false });
    }
  } catch (e) {
    if (generation === J.generation) J.err = e.down ? '本机查询服务没有响应' : e.message;
  } finally {
    J.busy--;
    if (generation === J.generation && !staleDisabled) render({ scheduleJudge: false });
  }
}

// 关键词后面的「品牌」标记
function judgeTags(kw) {
  const j = judgeOf(kw);
  if (!j) return '';
  return j.brand ? `<span class="tag" title="品牌词「${esc(j.brand)}」${j.stripped ? `；Trends 同时比「${esc(j.stripped)}」` : ''}">品牌</span>` : '';
}
const namesBtn = (kw, rank) => `<button class="row-action" type="button" data-act="n-go" data-kw="${esc(kw)}"${rank == null ? '' : ` data-rank="${esc(rank)}"`} title="用「${esc(kw)}」查域名">查域名</button>`;
const backlinksBtn = d => `<button class="row-action" type="button" data-act="bl-go" data-domain="${esc(d)}" title="查看 ${esc(d)} 的外链">外链</button>`;
const competitorBtn = (field, value) => `<button class="row-action" type="button" data-act="watch-go" data-${field}="${esc(value)}" title="用「${esc(value)}」查看竞对">竞对</button>`;

// ================= 域名注册时间 =================

const D = { run: 0, status: 'idle' };

// 在网页里执行：收集链接里的主机名 + 正文里像域名的文字
function collectHosts() {
  const seen = new Map();
  const add = (h, via) => {
    const k = h.toLowerCase().replace(/\.$/, '') + '|' + via;
    seen.set(k, (seen.get(k) || 0) + 1);
  };
  for (const a of document.querySelectorAll('a[href]')) {
    try {
      const u = new URL(a.href, location.href);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) add(u.hostname, 'link');
    } catch { /* 坏链接跳过 */ }
  }
  const text = (document.body ? document.body.innerText : '').slice(0, 2000000);
  const re = /(?<![\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})(?![\w-])/gi;
  for (const m of text.matchAll(re)) add(m[0], 'text');
  const hosts = [...seen].map(([k, n]) => {
    const i = k.lastIndexOf('|');
    return { h: k.slice(0, i), via: k.slice(i + 1), n };
  });

  // 在当前页表格里的名次（用户 10-16 要的）：域名在表格哪一行，就取那一行的名次；出现在好几行取最靠前的
  const ranks = {};
  const setRank = (h, r) => {
    h = h.toLowerCase().replace(/\.$/, '');
    if (r > 0 && !(ranks[h] <= r)) ranks[h] = r;
  };
  const hostsIn = (el) => {
    const out = new Set();
    for (const a of el.querySelectorAll('a[href]')) {
      try {
        const u = new URL(a.href, location.href);
        if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) out.add(u.hostname);
      } catch { /* 坏链接跳过 */ }
    }
    for (const m of (el.innerText || '').matchAll(re)) out.add(m[0]);
    return out;
  };
  // Similarweb 自己的表格（SERP 市场参与者等）：单元格带 data-table-row（从 0 数）；名次是同一行里
  // 没有列名（data-automation-column-key）、内容是整数的那一格，显示多少就是多少；没有这一格就按行号
  for (const w of document.querySelectorAll('.swReactTable-wrapper')) {
    const rows = new Map();
    for (const c of w.querySelectorAll('[data-table-row]')) {
      const r = c.getAttribute('data-table-row');
      if (!rows.has(r)) rows.set(r, []);
      rows.get(r).push(c);
    }
    for (const [r, cells] of rows) {
      const num = cells.find((c) => !c.getAttribute('data-automation-column-key') && /^\d+$/.test((c.innerText || '').trim()));
      const rank = num ? +num.innerText.trim() : +r + 1;
      for (const c of cells) for (const h of hostsIn(c)) setRank(h, rank);
    }
  }
  // Ant Design 表格（关键词表等）：第几行，翻过页的加上前面几页（每页条数按这一页的行数；最后一页算不准就不给）
  for (const box of document.querySelectorAll('.ant-table-wrapper')) {
    const rows = [...box.querySelectorAll('tbody tr.ant-table-row')];
    const m = box.querySelector('.ant-pagination li[title*="/"]')?.title.match(/^(\d+)\s*\/\s*(\d+)$/);
    const cur = m ? +m[1] : 1, total = m ? +m[2] : 1;
    if (cur > 1 && cur === total) continue;
    rows.forEach((tr, i) => { for (const h of hostsIn(tr)) setRank(h, (cur - 1) * rows.length + i + 1); });
  }
  return { pageHost: location.hostname, hosts: hosts.slice(0, 3000), ranks };
}

function ageMonths(reg) {
  const d = new Date(reg + 'T00:00:00Z');
  const now = new Date();
  let m = (now.getUTCFullYear() - d.getUTCFullYear()) * 12 + now.getUTCMonth() - d.getUTCMonth();
  if (now.getUTCDate() < d.getUTCDate()) m--;
  return m;
}
function ageText(reg) {
  const days = Math.floor((Date.now() - new Date(reg + 'T00:00:00Z')) / 86400000);
  if (days < 60) return `${Math.max(0, days)} 天`;
  const m = ageMonths(reg);
  if (m < 24) return `${m} 个月`;
  return `${(m / 12).toFixed(1)} 年`;
}

async function runDomains() {
  const my = ++D.run;
  const alive = () => my === D.run;
  const tab = await refreshContext();
  if (!isSim(tab)) { Object.assign(D, { status: 'notsim' }); return render(); }
  // 这一轮自己的 key / host：后面每个 await 回来都先看还是不是这一轮，存快照只用这里的值
  const key = pageKey(tab.url);
  const host = hostOf(tab.url);
  Object.assign(D, {
    status: 'scanning', tabId: tab.id, url: tab.url, key, host,
    items: [], results: {}, done: 0, err: null, bases: [], baseId: null, baseSet: null, seen: {}, seenSince: 0, filter: 'all', goneOpen: false,
    sort: 'age', sortDesc: false,
  });
  scrollTop('domains');
  render();
  try {
    const [{ result: page }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collectHosts });
    if (!alive()) return;
    const all = (await api('/normalize', { hosts: page.hosts, pageHost: page.pageHost })).items;
    if (!alive()) return;
    // 忽略本站：sim.3ue.co 自己的 3ue.co，以及它镜像的 similarweb.com（用户 10-12 定）
    const items = all.filter((x) => !x.self && !IGNORE_DOMAINS.has(x.domain));
    // 在当前页表格里的名次：页面上每个主机名的名次归到它的可注册域名（app.foo.com → foo.com），取最靠前的
    const ranks = new Map();
    for (const [host, rank] of Object.entries(page.ranks || {})) {
      const key = ReportHost.siteKey(normHost(host));
      if (key) ranks.set(key, Math.min(ranks.get(key) ?? Infinity, rank));
    }
    for (const x of items) {
      x.pos = ranks.get(x.domain) ?? null;
    }
    D.items = items;
    const [snaps, seen] = await Promise.all([
      loadSnapshots('domains', key, null),
      api('/snapshot/seen', { domains: items.map((x) => x.domain) }),
    ]);
    if (!alive()) return;
    D.bases = snaps.bases;
    D.seen = seen.seen || {};
    D.seenSince = seen.since || 0;  // 记录从哪天开始的；今天才开始记 = 头一回用，「从没见过」没有意义
    if (D.bases.length) await pickDomainBase(D.bases[0].id, my);
    if (!alive()) return;
    await api('/snapshot/save', { kind: 'domains', key, label: host, items: items.map((x) => ({ d: x.domain, hosted: x.hosted || null })) });
    if (!alive()) return;
    render();
    // 逐个域名查、6 路并发：个别 whois 慢不拖住别的；单个出错只记在那一行
    const look = items.filter((x) => !x.hosted).map((x) => x.domain);
    let next = 0;
    let down = null;
    const worker = async () => {
      while (next < look.length && alive() && !down) {
        const d = look[next++];
        try {
          const { results } = await api('/lookup', { domains: [d] });
          if (!alive()) return;
          Object.assign(D.results, results);
          if (results[d]?.transient) D.results[d] = { ...results[d], error: true };
        } catch (e) {
          if (!alive()) return;
          if (e.down) down = e;
          D.results[d] = { reg: null, source: e.message, error: true };
        }
        D.done++;
        render();
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (!alive()) return;
    if (down) throw down;
    D.status = 'done';
    render();
  } catch (e) {
    if (!alive()) return;
    D.status = 'error';
    D.err = e;
    render();
  }
}

async function pickDomainBase(id, my = D.run) {
  const { items } = await api('/snapshot/get', { id });
  if (my !== D.run) return;
  D.baseId = id;
  D.baseSet = new Set((items || []).map((x) => x.d));
}

// 上次扫这一页时没有的 = 首次出现；从没见过 = 在任何页面上都是今天第一次见到
function domainDiff() {
  const cur = new Set((D.items || []).map((x) => x.domain));
  const isNew = (d) => !!D.baseSet && !D.baseSet.has(d);
  const neverSeen = (d) => D.seenSince < startOfToday() && (D.seen[d] || 0) >= startOfToday();
  const gone = D.baseSet ? [...D.baseSet].filter((d) => !cur.has(d)) : [];
  const newCount = D.baseSet ? (D.items || []).filter((x) => isNew(x.domain)).length : 0;
  return { isNew, neverSeen, gone, newCount };
}

function sortedDomains() {
  const { results, sort, sortDesc } = D;
  const direction = sortDesc ? -1 : 1;
  const look = D.items.filter((x) => !x.hosted);
  const found = look.filter((x) => results[x.domain]?.reg);
  const pending = look.filter((x) => !(x.domain in results));
  const miss = look.filter((x) => x.domain in results && !results[x.domain].reg);
  const hosted = D.items.filter((x) => x.hosted);
  if (sort === 'rank') {
    // 未知名次在两个方向都放最后；同名次保留扫描顺序。
    const rankKey = ({ pos }) => Number.isFinite(pos) && pos > 0 ? direction * pos : Infinity;
    const byRank = (a, b) => {
      const first = rankKey(a), second = rankKey(b);
      return first === second ? 0 : first - second;
    };
    return { rows: look.sort(byRank), found, pending, miss, hosted: hosted.sort(byRank) };
  }
  // 注册日为 YYYY-MM-DD，新注册的域名默认在前。
  found.sort((a, b) => direction * results[b.domain].reg.localeCompare(results[a.domain].reg));
  hosted.sort((a, b) => a.domain.localeCompare(b.domain));
  return { rows: [...found, ...pending, ...miss], found, pending, miss, hosted };
}

function renderDomains() {
  if (D.status === 'notsim' || (D.status === 'idle' && !isSim(S.tab))) { view.innerHTML = NOT_SIM_CARD; return; }
  if (D.status === 'idle') {
    view.innerHTML = `<div class="list"><section class="card"><h2>本页的域名，新注册的在前</h2>
      <button class="btn primary big" type="button" data-act="scan">扫描本页域名</button></section></div>`;
    return;
  }
  if (D.status === 'error' && D.err?.down) { view.innerHTML = `<div class="list">${serviceDownCard('查注册日')}</div>`; return; }
  if (D.status === 'error' && !D.items?.length) {
    view.innerHTML = `<div class="list"><section class="card err"><h2>${ICON_ALERT}没扫成</h2><p>${esc(D.err?.message)}</p>
      <button class="btn primary self-start" type="button" data-act="scan">重新扫描</button></section></div>`;
    return;
  }
  const { rows, found, pending, miss, hosted } = sortedDomains();
  const dd = domainDiff();
  const look = found.length + pending.length + miss.length;
  const fresh = found.filter((x) => ageMonths(D.results[x.domain].reg) < 12).length;
  const errors = miss.filter((x) => D.results[x.domain].error).length;
  const free = miss.filter((x) => D.results[x.domain].free).length;
  const otherTab = S.tab && D.tabId !== S.tab.id;

  let html = '<div class="list">';
  if (otherTab) html += `<div class="ctxnote">下面是 ${esc(D.host)} 的结果${D.tabGone ? '（那个标签页已经关了）' : ''}。</div>`;
  html += `<section class="status"><div class="stat-row"><div class="stat"><span class="big">${D.items.length}</span><span class="unit">个域名</span></div>
    <span class="btns"><button class="btn" type="button" data-act="dom-copy">复制域名表</button><button class="btn" type="button" data-act="scan">${otherTab ? '扫描当前页' : '重新扫描'}</button></span></div>`;
  html += D.status === 'scanning'
    ? `<div class="meta">查询中 ${D.done} / ${look}…</div>`
    : `<div class="meta">查到 ${found.length} · 查不到 ${miss.length - errors - free}${free ? ` · 未注册 ${free}` : ''}${errors ? ` · 出错 ${errors}（再扫一次重查）` : ''} · 1 年内注册 ${fresh} 个</div>`;
  if (D.bases.length) {
    html += `<div class="diff"><span>对比</span><select aria-label="对比的那次扫描" data-act="dom-base">${D.bases.map((b) =>
      `<option value="${esc(b.id)}"${b.id === D.baseId ? ' selected' : ''}>${esc(dayLabel(b))}</option>`).join('')}</select>
      <span class="segctl" role="group" aria-label="筛选"><button class="fbtn" type="button" data-act="dom-filter" data-f="all" aria-pressed="${D.filter !== 'new'}">全部 ${D.items.length}</button><button class="fbtn" type="button" data-act="dom-filter" data-f="new" aria-pressed="${D.filter === 'new'}"${dd.newCount ? '' : ' disabled'}>首次出现 ${dd.newCount}</button></span></div>`;
  } else if (D.items.length) {

  }
  html += '</section>';

  // 名次 = 在当前页表格里排第几（用户 10-16 要的）；这一页没有表格、一个名次都没读到就不放这一列
  const hasPos = D.items.some((x) => x.pos);
  const pos = (x) => (hasPos ? `<span class="c-pos"${x.pos ? ` title="在当前页的表格里排第 ${x.pos}"` : ''}>${x.pos ?? ''}</span>` : '');
  const sortHeader = (field, cls, label) => {
    const active = D.sort === field;
    const icon = active ? `<svg${D.sortDesc ? ' class="down"' : ''} width="8" height="8" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2 8 4-4 4 4"></path></svg>` : '';
    return `<button class="${cls} dom-sort" type="button" data-act="dom-sort" data-f="${field}" aria-pressed="${active}"${active ? ' aria-describedby="dom-sort-direction"' : ''}>${icon}${label}</button>`;
  };
  const [asc, desc] = D.sort === 'rank' ? ['从小到大', '从大到小'] : ['从新到旧', '从旧到新'];
  html += `<div class="sticky"><div class="colhead"><span class="c-kw">域名</span>${hasPos ? sortHeader('rank', 'c-pos', '名次') : ''}<span class="c-reg">注册日</span>${sortHeader('age', 'c-age', '域龄')}</div>
    <span id="dom-sort-direction" hidden>${D.sortDesc ? desc : asc}</span></div>`;
  const onlyNew = D.filter === 'new';  // 「只看首次出现」
  const show = (x) => !onlyNew || dd.isNew(x.domain);
  // 一行一个标记，字和筛选按钮对得上：从没见过的一定也是这页首次出现，写成「首次出现 · 从没见过」
  const badges = (x) => (dd.isNew(x.domain) && dd.neverSeen(x.domain) ? '<span class="badge new" title="上次扫这一页时没有，而且以前在任何页面上都没见过（今天第一次见）">首次出现 · 从没见过</span>'
    : dd.neverSeen(x.domain) ? '<span class="badge seen" title="以前在任何页面上都没见过这个域名（今天第一次见）">从没见过</span>'
      : dd.isNew(x.domain) && !onlyNew ? '<span class="badge new" title="上次扫这一页时没有">首次出现</span>' : '');
  const tags = (x) => (x.via.length === 1 && x.via[0] === 'text' ? '<span class="tag" title="只在正文文字里出现，没有链接">文字</span>' : '');
  // 名字 → 打开网站 → 外链 → 竞对 → 标记；放不下就折到下一行，不挤名字
  const name = (x) => `<div class="dname"><a class="ext" href="${esc(domainUrl(x.domain))}" title="${esc(x.hosts.join('\n'))}">${esc(x.domain)}</a>` +
    `<a class="ext site" href="https://${esc(x.domain)}/" title="打开 ${esc(x.domain)}" aria-label="打开 ${esc(x.domain)}">${ICON_OPEN}</a>` +
    `${backlinksBtn(x.domain)}${competitorBtn('domain', x.domain)}${tags(x)}${badges(x)}</div>`;
  const shown = rows.filter(show);
  for (const x of shown) {
    const r = D.results[x.domain];
    if (!r) html += `<div class="drow">${name(x)}${pos(x)}<span class="c-miss">查询中…</span></div>`;
    else if (!r.reg) html += `<div class="drow">${name(x)}${pos(x)}<span class="c-miss" title="${esc(r.source)}">${r.free ? '未注册' : r.error ? '出错' : '查不到 · 注册局不公开'}</span></div>`;
    else html += `<div class="drow">${name(x)}${pos(x)}<span class="c-reg" title="来源：${esc(r.source)}">${esc(r.reg)}</span><span class="c-age">${ageText(r.reg)}</span></div>`;
  }
  const hostedShown = hosted.filter(show);
  if (!shown.length && !hostedShown.length) html += '<div class="empty">没有符合筛选的域名。</div>';
  if (hostedShown.length) {
    html += `<div class="group">托管子域 ${hostedShown.length} 个（不查注册日）</div>`;
    for (const x of hostedShown) html += `<div class="drow">${name(x)}${pos(x)}<span class="c-miss">${esc(x.hosted)}</span></div>`;
  }
  if (dd.gone.length) {
    html += foldRow('dom-gone', D.goneOpen, `消失 ${dd.gone.length} 个：上次在这页，这次没有`);
    if (D.goneOpen) for (const d of dd.gone) html += `<div class="gone"><span>${esc(d)}</span></div>`;
  }
  html += '</div>';
  view.innerHTML = html;
  CompetitorPanel.bindBatch(view.querySelector('.colhead .c-kw'), '本页域名', [...shown, ...hostedShown].map(x => x.domain));
}

async function copyDomains(btn) {
  const { rows, hosted } = sortedDomains();
  const dd = domainDiff();
  const change = (x) => [dd.isNew(x.domain) ? '首次出现' : '', dd.neverSeen(x.domain) ? '从没见过' : ''].filter(Boolean).join('、');
  const lines = ['域名\t名次\t变化\t注册日\t域龄\t来源'];
  for (const x of rows) {
    const r = D.results[x.domain];
    lines.push([x.domain, x.pos ?? '', change(x), r?.reg || '', r?.reg ? ageText(r.reg) : '', r ? r.source : '查询中'].join('\t'));
  }
  for (const x of hosted) lines.push([x.domain, x.pos ?? '', change(x), '', '', `托管于 ${x.hosted}`].join('\t'));
  for (const d of dd.gone) lines.push([d, '', '消失', '', '', ''].join('\t'));
  await navigator.clipboard.writeText(lines.join('\n'));
  btn.textContent = '已复制';
}

// ================= 新进热词 =================
// 每轮替换 job，旧任务用对象身份和序号判断自己是否已过期。
const HOT = {
  view: 'hot', rule: 'zero', kind: 'hot', name: '新进热词', unit: '条热词', kdText: 'KD 为 0 或空',
  seq: 0, target: 100, job: { status: 'probing', loop: 0 },
};
const scanRule = (M, job) => job.scope === 'all' ? 'all' : job.trafficType === 'paid' ? 'paid' : M.rule;
const snapshotKey = (job) => job.ctx + (job.scope === 'all' ? '|all-keywords' : '');
const collectionLabel = (job) => (job.sort || '默认排序') + (job.scope === 'all' ? ' · 全部关键词' : '');
const collectionOthers = (job, snaps) => (snaps.others || []).filter((x) => x.label.endsWith(' · 全部关键词') === (job.scope === 'all'));

function newCollection(scope = 'hot', target = 100) {
  return { status: 'running', scope, target, runId: crypto.randomUUID(), loop: 0, items: [], kws: new Set(), passAll: new Map(), allRanks: new Map(),
    pageSize: 0, pagesDone: 0, lastPage: 0, bases: [], others: [], baseId: null, base: null,
    filter: 'all', scopeFilter: 'all', shownLimit: 200, offset: 0, goneOffset: 0, goneOpen: false };
}

function addCollectionPage(job, s, saved) {
  if (job.scope === 'all') {
    Object.assign(job, { summary: saved.summary, pageSize: saved.pageSize, pagesDone: s.cur, lastPage: s.cur, total: s.total, hasNext: s.hasNext, coverage: (s.cur - 1) * saved.pageSize + s.all.length });
    return;
  }
  if (!job.pageSize) job.pageSize = s.pageSize;
  const rankOf = (i) => (s.cur - 1) * job.pageSize + i + 1;
  s.all.forEach((kw, i) => { if (!job.allRanks.has(kw)) job.allRanks.set(kw, rankOf(i)); });
  for (const x of s.items) {
    if (!job.passAll.has(x.kw)) job.passAll.set(x.kw, x);
    if (job.items.length >= job.target || job.kws.has(x.kw)) continue;
    job.kws.add(x.kw);
    job.items.push({ ...x, page: s.cur, rank: rankOf(x.i) });
  }
  Object.assign(job, { pagesDone: job.pagesDone + 1, lastPage: s.cur, total: s.total,
    hasNext: s.hasNext, coverage: rankOf(s.all.length - 1) });
}

function collectionMeta(M, job, s = null) {
  return { key: `${M.kind}|${job.scope}|${job.ctx}`, kind: M.kind, scope: job.scope, runId: job.runId, ctx: job.ctx, url: job.url,
    sort: job.sort, host: job.host, target: job.target, trafficType: job.trafficType, pageSize: job.pageSize || s?.pageSize || 0,
    lastPage: s?.cur ?? job.lastPage, total: s?.total ?? job.total, hasNext: s?.hasNext ?? job.hasNext,
    reason: job.reason, status: job.status, recovery: !!job.recovery };
}

function restoreCollection(saved, tabId) {
  const job = Object.assign(newCollection(saved.meta.scope), saved.meta, { tabId,
    target: HOT_TARGETS.includes(saved.meta.target) ? saved.meta.target : 100 });
  if (job.scope === 'all') {
    Object.assign(job, { pagesDone: job.lastPage, coverage: job.summary?.count || 0 });
    if (job.diff?.baseId != null) Object.assign(job, { base: true, baseId: job.diff.baseId });
  } else job.lastPage = 0;
  for (const page of saved.pages) {
    if (page.cur !== job.lastPage + 1) throw new Error('采集断点不连续，请重新收集');
    addCollectionPage(job, page);
  }
  // 浏览器退出时来不及写结束状态也没关系：只恢复已提交的完整页。
  Object.assign(job, { status: 'done', reason: saved.meta.status === 'done' ? saved.meta.reason : 'stopped',
    restored: true, tabGone: false, readOnly: true });
  return job;
}
const sameHotTab = (a, b) => a?.id === b?.id && a?.url === b?.url;
const activeHotSource = (tab, active) => sameHotTab(tab, active) && (!active.pendingUrl || active.pendingUrl === tab.url);
const selectedHotJob = (job) => ['running', 'done'].includes(job.status) || (job.status === 'idle' && job.readOnly);
function clearHotIntent(M) {
  const armed = !!M.job.armed;
  M.job.armed = null;
  const pending = M.pending;
  if (pending?.type === 'collect' && !pending.committing) {
    ++M.seq;
    M.pending = null;
    return true;
  }
  return armed;
}

async function pageCall(tabId, name, ...args) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (n, a) => (window.__pkHot ? window.__pkHot[n](...a) : { error: 'NOHOT' }),
    args: [name, args],
  });
  if (result && result.error === 'NOHOT') throw new Error('页面刷新或跳走了，已停止');
  return result;
}

// 注入页面脚本并标出自然热词（刷新过、清除过标注都要重新来）
async function ensurePage(tabId, rule, ready = () => true) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['hot.js'] });
  return ready() ? pageCall(tabId, 'start', rule) : null;
}

// 读本页；表格还在加载就等一会儿再读
async function scanReady(tabId, rule, { waitForTable = false, stop = () => false } = {}) {
  const until = Date.now() + PAGE_TIMEOUT;
  for (;;) {
    if (stop()) throw Object.assign(new Error('已停止'), { stopped: true });
    const s = await pageCall(tabId, 'scan', rule);
    if (!s.loading && (!waitForTable || !s.error)) return s;
    if (Date.now() > until) throw new Error('表格 40 秒还没加载完');
    await sleep(400);
  }
}

// 切回采集页时，恢复热词标注。
async function remarkPage(M) {
  const job = M.job;
  if (M.pending || !job.tabId || job.tabGone || !sameHotTab(S.tab, { id: job.tabId, url: job.url })) return;
  try { await pageCall(job.tabId, 'remark'); } catch { /* 标签页关了、刷新过或跳走了：不标就是了 */ }
}

async function readHotSource(M, tab, fresh) {
  const scan = await ensurePage(tab.id, M.rule, fresh);
  if (scan?.loading && fresh()) return scanReady(tab.id, M.rule, { stop: () => !fresh() });
  return scan;
}
const recognizedHotSource = (scan, tab) => scan?.ctx && scan.url === tab.url && !scan.error;

async function readHotSnapshots(M, job, previous) {
  const sameRun = job.runId && job.runId === previous.runId && job.ctx === previous.ctx && job.scope === previous.scope;
  try {
    const snaps = await loadSnapshots(M.kind, snapshotKey(job), job.url);
    job.prevInfo = snaps.bases[0] || null;
    job.bases = snaps.bases;
    job.others = collectionOthers(job, snaps);
  } catch (e) {
    job.compareErr = e;
    if (sameRun) Object.assign(job, { bases: previous.bases, others: previous.others });
  }
  if (sameRun) {
    for (const key of ['filter', 'scopeFilter', 'shownLimit', 'offset', 'goneOffset', 'goneOpen']) job[key] = previous[key];
    if (job.scope !== 'all' && compared(previous)) {
      Object.assign(job, { base: previous.base, baseId: previous.baseId, baseOrder: previous.baseOrder });
    }
  }
}

// 显式读取先在局部准备数据，期间的标签页切换只更新当前来源。
async function probeHot(M = HOT, { explicit = false } = {}) {
  const previous = M.job;
  if (previous.status === 'running' || previous.baseLoading || M.pending?.committing) return;
  if (!explicit && (M.pending || selectedHotJob(previous))) return;
  if (explicit) clearHotIntent(M);
  const my = ++M.seq;
  if (explicit) {
    M.pending = { type: 'refresh' };
    render();
  }
  const fresh = () => my === M.seq && M.job === previous;
  let tab;
  const unavailable = (status, message, err) => {
    if (selectedHotJob(previous) || (explicit && previous.ctx)) previous.sourceErr = message;
    else M.job = { status, loop: 0, tabId: tab?.id, err };
  };
  try {
    tab = await refreshContext();
    if (!fresh()) return;
    if (!isSim(tab)) return unavailable('notsim', '当前标签页不是 sim 关键词表。');
    const scan = await readHotSource(M, tab, fresh);
    if (!fresh()) return;
    if (!recognizedHotSource(scan, tab)) return unavailable('notable', hotReport28(tab.url)
      ? '当前周期没有可用的 28 天流量列。' : '当前页面没有可读取的关键词表。');
    const saved = await CollectionStore.latest(M.kind, scan.ctx, null, scan.url);
    if (!fresh()) return;
    const job = saved ? restoreCollection(saved, tab.id) : { status: 'idle', loop: 0, tabId: tab.id, ctx: scan.ctx,
      url: scan.url, sort: scan.sort, trafficType: scan.trafficType, host: simKey(scan.url) || hostOf(scan.url), readOnly: explicit };
    await readHotSnapshots(M, job, previous);
    if (!fresh()) return;
    if (job.scope === 'all') {
      await loadCollectionWindow(M, job, fresh);
      if (!fresh()) return;
    }
    if (saved) M.target = job.target;
    if (job.ctx !== previous.ctx || job.runId !== previous.runId) scrollTop(M.view);
    M.job = job;
  } catch (e) {
    if (fresh()) unavailable(e.down ? 'error' : 'notable', `读取当前表失败：${humanError(e)}`, e);
  } finally {
    if (my === M.seq) {
      if (explicit) M.pending = null;
      if (S.view === M.view) render();
    }
  }
}

// 只缓存屏幕上的 200 行；异步旧读取不能覆盖新筛选或新的采集轮次。
async function loadCollectionWindow(M, job, stagedFresh) {
  if (!job.ctx || !job.lastPage) return;
  const first = compared(job) && job.filter === 'first';
  const config = [job.runId, job.status, job.baseId, job.scopeFilter, first, job.offset, job.goneOpen, job.goneOffset].join('|');
  if (job.windowConfig !== config) { job.windowConfig = config; job.windowFrozen = null; }
  // 未满一批时继续随新页补齐；满 200 行后该窗口不再随采集反复读盘。
  const pageVersion = job.status === 'running' && job.windowFrozen != null ? job.windowFrozen : job.lastPage;
  const key = `${config}|${pageVersion}`;
  if (job.windowKey === key) return;
  job.windowKey = key; job.windowLoading = true; job.items = []; job.goneItems = [];
  const revision = { runId: job.runId, ...(stagedFresh ? { lastPage: pageVersion } : {}), ...(compared(job) ? { baseId: job.baseId } : {}) };
  const opts = { ...revision, offset: job.offset || 0, limit: 200, hot: job.scopeFilter === 'hot', first };
  const dbKey = collectionMeta(M, job).key;
  const fresh = () => job.windowKey === key && (stagedFresh ? stagedFresh() : M.job === job);
  try {
    const [rows, gone] = await Promise.all([
      CollectionStore.window(dbKey, opts),
      job.goneOpen && CollectionStore.window(dbKey, { ...revision, offset: job.goneOffset || 0, limit: 200, gone: true, baseId: job.baseId }),
    ]);
    if (!fresh()) return;
    if (rows.items.length === 200) job.windowFrozen = pageVersion;
    job.items = rows.items; job.goneItems = gone?.items || []; job.windowLoading = false;
  } catch (e) {
    if (!fresh()) return;
    if (stagedFresh) throw e;
    job.windowLoading = false; job.err = e;
  }
  if (!stagedFresh) render();
}

async function verifyCollectionBoundary(M, job, guard) {
  const ok = await withTimeout(pageCall(job.tabId, 'goto', job.lastPage), PAGE_TIMEOUT);
  guard();
  if (!ok) throw new Error('无法回到已存断点页，已保留数据');
  const scan = await scanReady(job.tabId, 'all', { stop: () => job.stopReq });
  guard();
  const saved = await CollectionStore.readPage(collectionMeta(M, job).key, job.lastPage, job.runId);
  guard();
  // 旧断点只跳过每行尚未采集的点击量或变动字段；其余字段继续严格核对。
  const signature = (s) => JSON.stringify([s.ctx, s.url, s.sort, s.trafficType, s.cur, s.total, s.pageSize, s.hasNext, s.all, s.items.map((x, i) => {
    const old = saved?.items[i];
    if (!old) return x;
    const fields = { ...x };
    if (!Object.hasOwn(old, 'clicks')) delete fields.clicks;
    if (!Object.hasOwn(old, 'clickChange')) delete fields.clickChange;
    return fields;
  })]);
  if (!saved || signature(scan) !== signature(saved)) throw new Error('断点页内容变化，已暂停以避免错页或漏词；请重新收集');
  return scan;
}

// 新标签页接管后才关闭旧页，保留位置与前后台状态；断点已经持久化。
async function recycleCollectionPage(M, job, alive) {
  const guard = () => { if (!alive() || job.stopReq) throw Object.assign(new Error('已停止'), { stopped: true }); };
  guard(); job.recycling = true; render();
  try {
    const old = await chrome.tabs.get(job.tabId);
    guard();
    if (old.url !== job.url) throw new Error('采集页已跳走，保留断点并停止');
    const current = await scanReady(job.tabId, 'all');
    guard();
    if (current.ctx !== job.ctx || current.cur !== job.lastPage) throw new Error('采集页排序或页码已变化，已保留断点');
    job.updatedAt = (await CollectionStore.save({ ...collectionMeta(M, job), recovery: true })).updatedAt;
    job.recovery = true; guard();
    const next = await chrome.tabs.create({ url: job.url, windowId: old.windowId, index: old.index + 1, active: old.active, pinned: !!old.pinned });
    // 创建期间按下停止也要先接管，避免留下无人管理的标签页。
    job.tabId = next.id; job.tabGone = false;
    await chrome.tabs.remove(old.id);
    if (S.tab?.id === old.id) S.tab = next;
    guard();
    const until = Date.now() + PAGE_TIMEOUT;
    for (;;) {
      guard();
      const tab = await chrome.tabs.get(job.tabId);
      if (tab.status === 'complete') break;
      if (Date.now() >= until) throw new Error('采集页重载超时，已保存断点，可继续收集');
      await sleep(250);
    }
    await ensurePage(job.tabId, M.rule); guard();
    await scanReady(job.tabId, 'all', { waitForTable: true, stop: () => !alive() || job.stopReq });
    const action = async (name, ...args) => { const ok = await withTimeout(pageCall(job.tabId, name, ...args), PAGE_TIMEOUT); guard(); if (!ok) { await pageCall(job.tabId, 'cancel').catch(() => {}); throw new Error('重载后无法恢复排序或页码，已保留断点'); } };
    await action('restoreSort', job.sort);
    let scan = await scanReady(job.tabId, 'all');
    if (scan.ctx !== job.ctx || scan.total !== job.total) throw new Error('重载后表格、排序或总页数变化，已保留断点');
    await verifyCollectionBoundary(M, job, guard);
    guard();
    await action('goto', job.lastPage + 1);
    job.updatedAt = (await CollectionStore.save({ ...collectionMeta(M, job), recovery: false })).updatedAt;
    job.recovery = false; guard(); job.recycles = (job.recycles || 0) + 1;
  } finally { job.recycling = false; }
}

const resumeReasons = ['stopped', 'error', 'cap'];
const resetChanged = '断点已更新，请刷新后重试';
const collectAct = (scope) => scope === 'all' ? 'collect-all' : 'collect';

// 先校验来源和目标断点。只有成功写入新任务或接管断点后，才进入采集和收尾流程。
async function runCollect(M, { resume = false, scope = 'hot' } = {}) {
  const previous = M.job;
  if (M.pending || previous.status === 'running' || previous.baseLoading) return;
  if (resume && (previous.status !== 'done' || !resumeReasons.includes(previous.reason))) return;
  const action = resume ? 'resume' : collectAct(scope);
  const armed = previous.armed?.action === action ? previous.armed : null;
  previous.armed = null;
  previous.sourceErr = null;
  const target = M.target;
  const my = ++M.seq;
  const pending = M.pending = { type: 'collect', action };
  const fresh = () => my === M.seq && M.job === previous && S.view === M.view && M.target === target;
  const resumeHint = '请先切回原来的 sim 关键词表，再点「继续收集」。';
  const mismatch = `当前表格的网址、排序或筛选与断点不同。${resumeHint}`;
  const changedSource = '当前采集来源已变化，请重新选择后再试。';
  let job, s, started = false;
  render();
  try {
    const tab = pending.tab = await refreshContext();
    if (!fresh()) return;
    if (!isSim(tab)) throw new Error(resume ? resumeHint : '当前标签页不是 sim 关键词表。');
    s = await readHotSource(M, tab, fresh);
    if (!fresh()) return;
    if (!recognizedHotSource(s, tab)) throw new Error(resume ? resumeHint : '当前页面没有可读取的关键词表。');

    if (resume) {
      if (previous.recovery && s.url === previous.url && s.sort !== previous.sort) {
        const ok = await withTimeout(pageCall(tab.id, 'restoreSort', previous.sort), PAGE_TIMEOUT);
        if (!fresh()) return;
        if (!ok) throw new Error('无法恢复中断前的排序，断点已保留');
        s = await scanReady(tab.id, scanRule(M, previous), { stop: () => !fresh() });
      }
      if (!fresh()) return;
      if (!recognizedHotSource(s, tab) || s.ctx !== previous.ctx) throw new Error(mismatch);
      s = await scanReady(tab.id, scanRule(M, previous), { stop: () => !fresh() });
      if (!fresh()) return;
      if (!recognizedHotSource(s, tab) || s.ctx !== previous.ctx) throw new Error(mismatch);
      const active = await refreshContext();
      if (!fresh()) return;
      if (!activeHotSource(tab, active)) throw new Error(resumeHint);
      const nextRunId = crypto.randomUUID();
      pending.committing = true;
      const claimed = await CollectionStore.save({ ...collectionMeta(M, previous), runId: nextRunId, status: 'running', reason: null },
        null, false, previous.runId);
      job = previous;
      Object.assign(job, { runId: nextRunId, updatedAt: claimed.updatedAt });
    } else {
      job = Object.assign(newCollection(scope, target), { kind: M.kind, ctx: s.ctx, url: s.url, sort: s.sort,
        trafficType: s.trafficType, host: simKey(s.url) || hostOf(s.url) });
      const key = collectionMeta(M, job).key;
      const saved = await CollectionStore.latest(M.kind, s.ctx, scope);
      if (!fresh()) return;
      const meta = saved?.meta;
      const expected = meta ? { runId: meta.runId, lastPage: meta.lastPage, updatedAt: meta.updatedAt } : null;
      const destination = { action, displayed: previous, tab, key, ctx: s.ctx, scope, target, expected };
      if (armed && (armed.displayed !== previous || !sameHotTab(armed.tab, tab) || armed.key !== key ||
        armed.ctx !== s.ctx || armed.scope !== scope || armed.target !== target || !expected ||
        armed.expected.runId !== expected.runId || armed.expected.lastPage !== expected.lastPage ||
        armed.expected.updatedAt !== expected.updatedAt)) throw new Error(resetChanged);
      const compatible = meta && previous.scope && previous.scope !== scope &&
        (scope === 'all' || (HOT_TARGETS.includes(meta.target) ? meta.target : 100) === target);
      let restored = compatible ? restoreCollection(saved, tab.id) : null;
      if (!saved && scope === 'all' && previous.scope === 'hot') {
        const recovery = await CollectionStore.latest(M.kind, s.ctx, scope, s.url);
        if (!fresh()) return;
        const checkpoint = recovery?.meta;
        // 按网址找到的重建断点只用于显示。重置仍由精确查询的版本约束。
        if (checkpoint?.recovery && checkpoint.url === s.url && checkpoint.lastPage > 0 &&
          (checkpoint.status !== 'done' || resumeReasons.includes(checkpoint.reason))) {
          restored = restoreCollection(recovery, tab.id);
        }
      }
      if (restored) await readHotSnapshots(M, restored, previous);
      if (!fresh()) return;
      if (restored?.scope === 'all') await loadCollectionWindow(M, restored, fresh);
      if (!fresh()) return;
      s = await scanReady(tab.id, M.rule, { stop: () => !fresh() });
      if (!fresh()) return;
      if (!recognizedHotSource(s, tab) || s.ctx !== job.ctx) throw new Error(changedSource);
      const active = await refreshContext();
      if (!fresh()) return;
      if (!activeHotSource(tab, active)) throw new Error(changedSource);
      if (restored) {
        scrollTop(M.view);
        M.job = restored;
        return;
      }
      if (!armed && meta?.lastPage > 0 && (meta.status !== 'done' || resumeReasons.includes(meta.reason))) {
        previous.armed = destination;
        return;
      }
      pending.committing = true;
      const savedReset = await CollectionStore.save(collectionMeta(M, job), null, true, job.runId, expected);
      Object.assign(job, { updatedAt: savedReset.updatedAt, summary: savedReset.summary });
      M.job = job;
      scrollTop(M.view);
    }
    Object.assign(job, { tabId: tab.id, tabGone: false, status: 'running', stopReq: false, err: null, reason: null,
      returnFailed: false, resumed: resume, readOnly: false });
    started = true;
  } catch (e) {
    if (fresh() || pending.committing) {
      const message = humanError(e);
      previous.sourceErr = resume && !pending.committing && !message.includes(resumeHint) ? `${message}。${resumeHint}` : message;
    }
    return;
  } finally {
    if (M.pending === pending) M.pending = null;
    if (S.view === M.view && (started || M.seq === my)) render();
  }

  const loop = ++job.loop;  // 这一轮的令牌：清除标注、再开一轮、再点继续都会让它作废
  const alive = () => M.job === job && job.loop === loop;
  const call = (name, ...args) => pageCall(job.tabId, name, ...args);
  try {
    job.startPage = s.cur;
    job.runPages = 0;
    if (resume && job.scope === 'all' && job.lastPage) {
      const guard = () => { if (!alive() || job.stopReq) throw Object.assign(new Error('已停止'), { stopped: true }); };
      s = await verifyCollectionBoundary(M, job, guard);
      if (job.recovery) {
        // 继续时必须补完释放失败的重建，不能跳过它追加更多页面。
        await recycleCollectionPage(M, job, alive);
        guard(); s = await scanReady(job.tabId, scanRule(M, job)); guard();
      }
    }
    job.total = s.total;
    const first = resume ? job.lastPage + 1 : 1;
    if (resume && job.lastPage && !job.hasNext && job.lastPage === s.total) { job.reason = 'end'; }
    else {
      if (s.cur !== first) {
        const ok = await withTimeout(call('goto', first), PAGE_TIMEOUT);
        if (!alive()) return;
        if (job.stopReq) throw Object.assign(new Error('已停止'), { stopped: true });
        if (!ok) throw new Error(`翻不到第 ${first} 页`);
      }
      let expected = first;
      for (;;) {
        if (job.stopReq) { job.reason = 'stopped'; break; }
        s = await scanReady(job.tabId, scanRule(M, job));
        if (!alive()) return;
        if (s.error) throw new Error(s.error);
        if (s.ctx !== job.ctx) throw new Error('表格换了排序或筛选，已停止');
        if (s.cur !== expected) throw new Error(`页码不连续：应为第 ${expected} 页，当前第 ${s.cur} 页，已停止`);
        if (!s.hasNext && s.cur < s.total) throw new Error(`第 ${s.cur}/${s.total} 页的下一页不可用，请等报表加载后继续`);
        if (job.pageSize && s.pageSize !== job.pageSize && s.hasNext) throw new Error('每页条数变了，名次会对不上，请点「重新收集」');
        // 事务提交成功后才推进内存游标；磁盘写失败时仍从上一完整页继续。
        const saved = await CollectionStore.save(collectionMeta(M, job, s), s);
        if (!alive()) return;
        addCollectionPage(job, s, saved);
        job.updatedAt = saved.updatedAt;
        job.runPages++;
        render();
        if (job.scope !== 'all' && job.items.length >= job.target) { job.reason = 'full'; break; }
        if (!s.hasNext) { job.reason = 'end'; break; }
        if (job.stopReq) { job.reason = 'stopped'; break; }
        if (job.scope !== 'all' && job.runPages >= PAGE_CAP) { job.reason = 'cap'; break; }
        if (job.scope === 'all' && s.cur % 50 === 0) {
          await recycleCollectionPage(M, job, alive);
          if (!alive()) return;
          if (job.stopReq) { job.reason = 'stopped'; break; }
          expected++; continue;
        }
        await sleep(PAGE_GAP);
        if (!alive()) return;
        if (job.stopReq) { job.reason = 'stopped'; break; }
        const current = await scanReady(job.tabId, scanRule(M, job));
        if (!alive()) return;
        if (current.ctx !== job.ctx || current.cur !== s.cur) throw new Error('页面或页码已被更改，已停止');
        const ok = await withTimeout(call('next'), PAGE_TIMEOUT);
        if (!alive()) return;
        if (job.stopReq) { job.reason = 'stopped'; break; }
        if (!ok) throw new Error(`第 ${s.cur + 1} 页 40 秒没加载出来`);
        expected++;
      }
    }
  } catch (e) {
    if (!alive()) return;
    job.reason = e.stopped ? 'stopped' : 'error';
    job.err = e.stopped ? null : /No tab with id/i.test(e.message) ? new Error('收集用的标签页被关了') : e;
  }
  if (job.stopReq && job.reason !== 'error') job.reason = 'stopped';
  if (job.startPage) {  // 回到用户原来那一页
    await call('cancel').catch(() => {});
    const current = await call('scan', scanRule(M, job)).catch(() => null);
    const back = current?.ctx === job.ctx && await withTimeout(call('goto', job.startPage).catch(() => false), PAGE_TIMEOUT);
    if (!alive()) return;
    job.returnFailed = !back;
  }
  if (['full', 'end', 'cap'].includes(job.reason)) {
    try { await saveAndCompare(M, job, alive); } catch (e) { if (alive()) job.compareErr = e; }
    if (!alive()) return;
  }
  if (job.ctx) {
    try { job.updatedAt = (await CollectionStore.save({ ...collectionMeta(M, job), status: 'done' })).updatedAt; }
    catch (e) { job.err = new Error(`采集进度保存失败：${e.message}`); }
  }
  if (!alive()) return;
  job.status = 'done';
  render();
}

// 存快照（这张表今天的那份会被替换）并和上次比
async function saveAndCompare(M, job, alive) {
  const snaps = await loadSnapshots(M.kind, snapshotKey(job), job.url);
  if (!alive()) return;
  job.bases = snaps.bases;
  job.others = collectionOthers(job, snaps);
  job.compareErr = null;
  const keep = job.bases.find((b) => b.id === job.baseId);
  if (job.bases.length) await tryHotBase(job, keep ? keep.id : job.bases[0].id);
  else { job.base = null; job.baseId = null; }
  if (!alive()) return;
  if (job.scope === 'all') {
    const parts = [JSON.stringify({ kind: M.kind, key: snapshotKey(job), family: job.url, label: collectionLabel(job), coverage: job.coverage }).slice(0, -1) + ',"items":['];
    let first = true;
    for (let offset = 0; offset < job.summary.count; offset += 500) {
      const batch = await CollectionStore.window(collectionMeta(M, job).key, { offset, limit: 500, runId: job.runId, lastPage: job.lastPage });
      if (!alive()) return;
      if (!batch.items.length) throw new Error('本地数据不完整，未覆盖已有快照');
      parts.push((first ? '' : ',') + batch.items.map(({ id, key, first, baseOrder, ...x }) => JSON.stringify({ ...x, pass: 1 })).join(',')); first = false;
    }
    parts.push(']}');
    await CollectionStore.window(collectionMeta(M, job).key, { limit: 0, runId: job.runId, lastPage: job.lastPage });
    if (!alive()) return;
    await api('/snapshot/save', new Blob(parts, { type: 'application/json' }));
  } else {
    const items = [...job.allRanks].map(([kw, rank]) => {
      const h = job.passAll.get(kw);
      return h ? { kw, rank, pass: 1, collected: job.kws.has(kw) ? 1 : 0, red: h.red ? 1 : 0, t: h.t, v: h.v, clicks: h.clicks, clickChange: h.clickChange,
        ...(job.trafficType === 'paid' ? { trafficType: 'paid', competition: h.competition, paidClicks: h.paidClicks, paidShare: h.paidShare, cpc: h.cpc } : {}) } : { kw, rank };
    });
    await api('/snapshot/save', { kind: M.kind, key: snapshotKey(job), family: job.url, label: collectionLabel(job), coverage: job.coverage, items });
  }
  job.filter = 'all';
}

async function tryHotBase(job, id) {
  try { await pickHotBase(job, id); }
  catch (e) { Object.assign(job, { base: null, baseId: null, compareErr: e }); }
}

async function pickHotBase(job, id) {
  if (job.scope === 'all') {
    const runId = job.runId;
    const sequence = job.baseSeq = (job.baseSeq || 0) + 1;
    job.baseLoading = true; job.base = null;
    const work = (job.baseQueue || Promise.resolve()).catch(() => {}).then(() =>
      CollectionStore.compare(`${job.kind || 'hot'}|all|${job.ctx}`, runId, id, (offset, limit) => api('/snapshot/get', { id, offset, limit })));
    job.baseQueue = work;
    try {
      const diff = await work;
      if (sequence === job.baseSeq) Object.assign(job, { baseId: id, base: true, diff, offset: 0, goneOffset: 0, windowKey: null });
    } finally { if (sequence === job.baseSeq) job.baseLoading = false; }
    return;
  }
  const { items } = await api('/snapshot/get', { id });
  job.baseId = id;
  job.base = new Map((items || []).map((x) => [x.kw, x]));
  // 快照含完整末页，用入选标记还原上次名单；旧快照固定收100条。
  const passing = (items || []).filter((x) => x.pass).sort((a, b) => a.rank - b.rank);
  const listed = passing.some(x => Object.hasOwn(x, 'collected')) ? passing.filter(x => x.collected === 1) : passing.slice(0, 100);
  job.baseOrder = new Map(listed.map((x, i) => [x.kw, i + 1]));
}

// 这一轮收完整了（取满 / 翻完 / 到上限）才和上次比；停止、出错的不比
const compared = (job) => job.status === 'done' && ['full', 'end', 'cap'].includes(job.reason) && !!job.base;

// 和上次比（用户 10-12 定）：每次查询独立，只要符合规则就是热词；
// 上次查询的热词名单里没有的，标「首次出现」。消失 = 上次名单里有、这次扫过的范围里没达标或不在表里
function hotDiff(job) {
  if (job.scope === 'all') return { counts: { first: compared(job) ? job.diff?.first || 0 : 0 }, chg: new Map((job.items || []).filter(x => compared(job) && x.first).map(x => [x.kw, 'first'])), gone: compared(job) ? job.goneItems || [] : [], goneCount: compared(job) ? job.diff?.gone || 0 : 0 };
  const counts = { first: 0 };
  const chg = new Map();
  if (!compared(job)) return { counts, chg, gone: [] };
  for (const x of job.items) {
    if (!job.baseOrder.has(x.kw)) { chg.set(x.kw, 'first'); counts.first++; }
  }
  const gone = [...job.baseOrder].map(([kw, order]) => ({ kw, order, rank: job.base.get(kw).rank }))
    .filter((g) => g.rank <= job.coverage && !job.passAll.has(g.kw));
  return { counts, chg, gone };
}

const fmtRatio = (x) => x.ratio == null ? '-' : `${x.ge ? '≥' : ''}${x.ratio >= 100 ? Math.round(x.ratio) : x.ratio.toFixed(1)}×`;  // ≥100 显示整数，倍数列才放得下
const fmtKeywordClicks = (value) => /^\s*<\s*50\s*$/.test(value) ? '50' : value;

// 热门网址省略普通 www 别名，独立租户仍保留完整站名。
function topHost(url) {
  return ReportHost.withoutWww(hostOf(url));
}
// 太长就省中间、留后缀：「my-very-long….vercel.app」——靠 .vercel.app 这种后缀一眼认出托管小站（资深用户 10-12）
// 18 个字：第二行跟着 Trends 和图标，再挂一个「首次出现」也放得下（B 稿，10-16）
function shortHost(host) {
  if (host.length <= 18) return host;
  const parts = host.split('.');
  const tail = '.' + parts.slice(-2).join('.');
  return parts.length > 2 ? host.slice(0, Math.max(4, 17 - tail.length)) + '…' + tail : host;
}

// 两行信息条（B 稿，用户 10-16 选）：第一行 名次 | 关键词 | (KD) | 28 天 | 平均 | 倍数；
// 第二行从关键词那列开始：Trends、打开热门网址、查域名、竞对、热门网址的站、点击量与变动、首次出现 / 品牌
function hotRow(x, order, chg, filter, M) {
  const badge = chg.get(x.kw) && filter !== 'first' ? '<span class="badge new" title="上次查询的名单里没有">首次出现</span>' : '';
  const fullHost = hostOf(x.url).replace(/\.$/, '');
  const host = ReportHost.withoutWww(fullHost);
  const paid = M.job.trafficType === 'paid';
  const full = !paid && M.job.scope === 'all';
  const clicks = !paid && x.clicks != null && x.clicks !== '' ? `<span class="click-change" title="源表的点击量">点击量 ${esc(fmtKeywordClicks(x.clicks))}</span>` : '';
  // Trends 后面：直接打开这个词的热门网址，看那一页具体是什么内容（用户 10-12 要的）
  const page = /^https?:\/\//i.test(x.url || '') ? `<a class="ext site" href="${esc(x.url)}" title="打开热门网址：${esc(x.url)}" aria-label="打开热门网址">${ICON_OPEN}</a>` : '';
  const top = host ? `<a class="ext topurl" href="${esc(domainUrl(host))}" title="热门网址：${esc(x.url)}\n点开看 ${esc(host)} 的新进关键词">${esc(shortHost(host))}</a>${backlinksBtn(fullHost)}` : '';
  return `<div class="hrow${full ? ' all' : ''}"><span class="c-rank">${order}</span>
    <a class="ext kw" href="${esc(kwUrl(x.kw, M.job.trafficType))}" title="${esc(x.kw)}（表里第 ${x.rank} 名，${paid ? '竞争度' : 'KD'} ${esc((paid ? x.competition : x.kd) || '-')}）">${esc(x.kw)}</a>${full ? `<span class="c-num dim">${esc(x.kd)}</span>` : ''}
    <span class="c-num">${esc(paid ? fmtKeywordClicks(x.paidClicks) : x.t)}</span><span class="c-num dim">${esc(paid ? x.paidShare : x.v)}</span>
    <span class="c-ratio"><span class="ratio ${paid || !CollectionStore.isHot(x) ? 'plain' : x.red ? 'red' : 'orange'}">${paid ? esc(x.cpc) : fmtRatio(x)}</span></span>
    <div class="tools wrap"><a class="ext trends" href="${esc(trendsUrl(x.kw))}" title="${esc(trendsTitle(x.kw))}">Trends</a>${semrushLink(x.kw)}${page}${namesBtn(x.kw, x.rank)}${competitorBtn('kw', x.kw)}${top}${paid ? `<span class="click-change" title="源表的比较/competition列">竞争度 ${esc(x.competition || '-')}</span>` : ''}${clicks}${x.clickChange ? `<span class="click-change" title="源表的点击量变动">变动 ${esc(x.clickChange)}</span>` : ''}${badge}${judgeTags(x.kw)}</div></div>`;
}

// 规则 + 红橙各几条，收集前后都是这一行
const ruleText = (M) => `${M.kdText} · 倍数 = 28 天流量 ÷ 平均体量`;
const COLHEAD = (label, M) => M.job.trafficType === 'paid'
  ? `<div class="sticky"><div class="colhead hot"><span class="c-rank">#</span><span class="c-kw">${label}</span><span class="c-num">付费点击</span><span class="c-num">份额</span><span class="c-num">CPC</span></div></div>`
  : `<div class="sticky"><div class="colhead hot${M.job.scope === 'all' ? ' all' : ''}"><span class="c-rank">#</span><span class="c-kw">${label}</span>${
  M.job.scope === 'all' ? '<span class="c-num">KD</span>' : ''}<span class="c-num">28 天</span><span class="c-num">平均</span><span class="c-ratio" title="${ruleText(M)}">倍数</span></div></div>`;
const tierText = (reds, oranges) => `<span class="red">红 ${reds}</span> · <span class="orange">橙 ${oranges}</span>`;
const pagesText = (done, total) => (total && total <= PAGE_CAP ? `第 ${done} / ${total} 页` : `第 ${done} / ${PAGE_CAP} 页（共 ${total ?? '…'}）`);

function humanError(e) {
  const message = e.message || String(e);
  if (e.down) return '本机服务未连接';
  if (/Failed to fetch|NetworkError/i.test(message)) return '网络请求失败';
  if (/No tab with id|tab was closed/i.test(message)) return '采集用的标签页已关闭';
  if (/Cannot access contents|Frame with ID|Receiving end does not exist/i.test(message)) return '页面刷新或跳走了，已保存的数据仍在';
  if (/QUOTA_?BYTES|QuotaExceededError/i.test(message)) return '浏览器本地存储空间不足';
  return message;
}

function hotSavedTime(job) {
  if (!Number.isFinite(job.updatedAt)) return '保存时间未知';
  const at = new Date(job.updatedAt);
  const running = job.status === 'running';
  const time = at.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', ...(running ? { second: '2-digit' } : {}) });
  const day = at.toLocaleDateString('sv').slice(5);
  return running ? `最近保存 ${time}` : `保存于 ${day} ${time}`;
}

function hotContextNote(job) {
  if (job.tabGone) return '原来的标签页已关。打开同一张关键词表后，点「继续收集」可接着上次进度。';
  if (sameHotTab(S.tab, { id: job.tabId, url: job.url })) return '';
  const current = !isSim(S.tab) ? ' · 当前标签页不是 sim' : isKeywordPage(S.tab.url) ? ' · 当前标签页是另一张表，点「刷新」切换' : '';
  return `结果来自 ${job.host || simKey(job.url) || hostOf(job.url)} 关键词表${job.status === 'running' ? '（还在收集）' : ''}${current}`;
}

function renderHot(M, scheduleJudge) {
  const job = M.job;
  const report28 = hotReport28(S.tab?.url);
  const switchPeriod = report28 && job.status !== 'running'
    ? '<a class="btn primary ext" data-hot-period="28d" href="' + esc(report28) + '">打开同条件的 28 天报表</a>' : '';
  const paid = job.trafficType === 'paid', modeUnit = paid ? '条付费关键词' : M.unit;
  const target = job.target ?? 100;
  const selectedTarget = job.status === 'running' ? target : M.target;
  const sourceDisabled = (action) => job.baseLoading || (M.pending && (M.pending.committing || M.pending.action !== action)) ? ' disabled' : '';
  const refresh = `<button class="btn" type="button" data-act="hot-refresh"${job.status === 'running' || job.baseLoading || M.pending?.committing ? ' disabled' : ''}>刷新</button>`;
  const targetDisabled = job.status === 'running' || M.pending?.committing || M.pending?.type === 'refresh';
  const targetControl = `<label class="hot-target">采集数量<select class="sel" data-act="hot-target" aria-label="热词采集数量"${targetDisabled ? ' disabled' : ''}>${HOT_TARGETS.map(n =>
    `<option value="${n}"${n === selectedTarget ? ' selected' : ''}>${n} 条</option>`).join('')}</select></label>`;
  const collectButton = (scope, label, primary = '') => {
    const action = collectAct(scope), armed = job.armed?.action === action;
    return `<button class="btn${primary}${armed ? ' armed' : ''}" type="button" data-act="${action}"${sourceDisabled(action)}>${armed ? '再点一次：替换本表断点' : label}</button>`;
  };
  const reading = M.pending ? `<div class="meta" role="status">${M.pending.type === 'refresh' ? '正在读取当前表…' : '正在核对采集来源与断点…'}</div>` : '';
  const sourceErr = (job.sourceErr ? `<div class="meta hot-error" role="status">${esc(job.sourceErr)}</div>` : '') +
    (switchPeriod && selectedHotJob(job) ? '<div class="acts">' + switchPeriod + '</div>' : '');
  const compareErr = job.compareErr ? `<div class="meta hot-error">历史对比暂不可用：${esc(humanError(job.compareErr))}${job.compareErr.down
    ? '，已采数据保存在本地。请在源码目录运行启动命令。 <button class="btn" type="button" data-act="copy-cmd">复制启动命令</button>' : ''}</div>` : '';
  if (job.status === 'probing') { view.innerHTML = '<div class="list"><div class="empty">正在看这个页面…</div></div>'; return; }
  if (job.status === 'notsim') { view.innerHTML = NOT_SIM_CARD; return; }
  if (job.status === 'error' && job.err?.down) { view.innerHTML = `<div class="list">${serviceDownCard('和上次比')}</div>`; return; }
  if (job.status === 'notable' || job.status === 'error') {
    if (switchPeriod) {
      view.innerHTML = '<div class="list"><section class="card"><h2>' + ICON_TABLE + '新进热词需要 28 天报表</h2>' +
        '<p>当前报表的「规模」不能代替「28 天流量」计算热词倍数。</p>' +
        '<p>新标签页保留 ' + esc(simKey(S.tab.url)) + ' 和当前筛选。原报表保持打开。</p>' +
        '<div class="acts">' + switchPeriod + refresh + '</div>' + reading +
        (job.err ? '<div class="meta hot-error">' + esc(humanError(job.err)) + '</div>' : '') + '</section></div>';
      return;
    }
    view.innerHTML = `<div class="list"><section class="card"><h2>${ICON_TABLE}这个页面没有关键词表</h2>
      <p>支持 sim 的自然、付费关键词表。自然热词需要关键词、KD、28 天流量、平均体量；付费表按当前排序采集。</p>
      <p>在「本页域名」里点一个域名，就能打开它的新进关键词表。</p>
      <div class="acts"><button class="btn" type="button" data-act="go-domains">去「本页域名」</button>${refresh}</div>
      ${reading}${job.err ? `<div class="meta hot-error">${esc(humanError(job.err))}</div>` : ''}</section></div>`;
    return;
  }
  if (job.status === 'idle') {
    const p = job.prevInfo;
    const prev = p ? `${esc(p.day.slice(5))}（${esc(dayLabel(p).split(' · ')[1])}），收完自动对比` : '没有，这次收完存下来，下次就能比';
    const context = job.readOnly && hotContextNote(job);
    view.innerHTML = `<div class="list">${context ? `<div class="ctxnote">${esc(context)}</div>` : ''}<section class="card" data-run-state="idle"><h2>按当前排序取前 ${M.target} ${modeUnit}</h2>
      <dl><dt>规则</dt><dd>${paid ? '付费关键词，按表内顺序' : `${M.kdText}，倍数 &gt; 5`}</dd><dt>当前排序</dt><dd>${esc(job.sort || '页面默认')}</dd>${job.compareErr ? '' : `<dt>上次查</dt><dd>${prev}</dd>`}</dl>
      <div class="acts">${collectButton('hot', `收集前 ${M.target} ${modeUnit}`, ' primary big')}${refresh}</div>
      <div class="acts minor">${targetControl}${collectButton('all', '采集全部关键词')}</div>
      ${reading}${sourceErr}${compareErr}
      <div class="meta">${paid ? '保存付费点击量、点击份额、变动、竞争度、CPC和热门网址。' : '全部模式保留每一行，采完可筛选热词。'}</div></section></div>`;
    return;
  }

  const items = job.items || [];
  const full = job.scope === 'all';
  const windowDisabled = M.pending ? ' disabled' : '';
  if (full) loadCollectionWindow(M, job);
  const count = full ? job.summary?.count || 0 : items.length;
  const unit = full ? paid ? '个付费关键词' : '个关键词' : modeUnit;
  const d = hotDiff(job);
  const context = hotContextNote(job);
  const matched = full ? items.filter(CollectionStore.isHot) : items;
  const matchedCount = full ? job.summary?.zero || 0 : matched.length;
  const reds = full ? job.summary?.zeroRed || 0 : matched.filter((x) => x.red).length;
  const tiers = paid ? '' : ` · ${tierText(reds, matchedCount - reds)}`;
  let html = '<div class="list">';
  if (context) html += `<div class="ctxnote">${esc(context)}</div>`;
  const scopeText = paid ? '付费关键词' : full ? '全部关键词' : M.kdText;
  const saved = `已保存 ${job.lastPage || 0} / ${job.total || '…'} 页`;
  const sort = `按「${esc(job.sort || '页面默认排序')}」`;
  if (job.status === 'running') {
    const pageText = full ? saved : job.resumed ? `第 ${job.lastPage || '…'} 页 · 本轮 ${job.runPages || 0} / ${PAGE_CAP}` : pagesText(job.runPages || 0, job.total);
    const progress = full ? (job.lastPage || 0) / (job.total || 1) : items.length / target;
    html += `<section class="status" data-run-state="running"><div class="stat-row"><div class="stat"><span class="big">${count}</span><span class="unit">${full ? '' : `/ ${target} `}${unit} · <b class="run-title">正在采集</b></span></div></div>
      <div class="bar"><i style="width:${Math.min(100, progress * 100).toFixed(1)}%"></i></div>
      <div class="meta">${scopeText} · ${sort} · ${pageText}${job.recycling ? ' · 正在重建采集页' : ''}${tiers} · ${hotSavedTime(job)}</div>
      <div class="acts"><button class="btn primary" type="button" data-act="stop"${job.stopReq ? ' disabled' : ''}>${job.stopReq ? '正在暂停' : '暂停'}</button>${refresh}</div>
      ${full ? '' : `<div class="acts minor">${targetControl}</div>`}</section>`;
  } else {
    const state = { cap: 'partial', stopped: 'paused', error: 'error' }[job.reason] || 'done';
    const canResume = state !== 'done';
    const title = { paused: '已暂停，可继续', error: '出错暂停，可继续', partial: `不足 ${target}`, done: '已完成' }[state];
    const restart = collectButton(job.scope, context ? '收集当前表' : '重新收集');
    const switchScope = full ? collectButton('hot', `前 ${M.target} ${modeUnit}`) : collectButton('all', '采集全部关键词');
    const more = canResume ? `<button class="btn primary" type="button" data-act="resume"${sourceDisabled('resume')}>${state === 'partial' ? `再翻 ${PAGE_CAP} 页` : '继续收集'}</button>` : '';
    const exp = (count || !canResume) && !job.baseLoading ? `<button class="btn${canResume ? '' : ' primary'}" type="button" data-act="export" title="按收集顺序，含热门网址；有对比时带变化列">导出 CSV</button>` : '';
    html += `<section class="status" data-run-state="${state}"><div class="stat-row"><div class="stat"><span class="big">${count}</span><span class="unit">${unit} · <b class="run-title">${title}</b></span></div></div>
      <div class="meta">${scopeText} · ${sort} · ${saved}${tiers} · ${hotSavedTime(job)}</div>
      <div class="acts">${more}${exp}${refresh}</div>
      <div class="acts minor">${targetControl}${restart}${switchScope}</div>
      ${reading}${sourceErr}${compareErr}
      ${!job.tabGone && job.returnFailed ? `<div class="meta"><b>没能自动回到第 ${job.startPage} 页</b></div>` : ''}`;
    if (job.reason === 'cap' && job.runPages) html += `<div class="meta">已翻 ${job.runPages} 页仍不足 ${target} 条，先停在这里。</div>`;
    if (job.err) html += `<div class="meta hot-error">${esc(humanError(job.err))}</div>`;
    if (compared(job) || (job.bases?.length && ['full', 'end', 'cap'].includes(job.reason))) {
      const f = (k, label, n) => `<button class="fbtn" type="button" data-act="hot-filter" data-f="${k}" aria-pressed="${job.filter === k}"${n || k === 'all' ? windowDisabled : ' disabled'}>${label} ${n}</button>`;
      const listed = job.bases.some(b => b.id === job.baseId);
      const selected = listed ? '' : `<option value="${esc(job.baseId ?? '')}" selected disabled>${job.baseId == null ? '选择历史查询' : '已保存的历史查询'}</option>`;
      html += `<div class="diff"><span>对比</span><select aria-label="对比的那次查询" data-act="hot-base"${sourceDisabled('hot-base')}>${selected}${job.bases.map((b) =>
        `<option value="${esc(b.id)}"${b.id === job.baseId ? ' selected' : ''}>${esc(dayLabel(b))}</option>`).join('')}</select>
        <span class="segctl" role="group" aria-label="筛选">${f('all', '全部', count)}${f('first', '首次出现', d.counts.first)}</span></div>`;
    }
    // 还没问过的词都去判（「继续收集」「再翻 50 页」收来的新词也一样）
    job.judgeAsked ||= new Set();
    const ask = !scheduleJudge || heldView || J.off || job.readOnly || M.pending || full || paid ? [] :
      items.filter((x) => !job.judgeAsked.has(x.kw) && !judgeOf(x.kw));
    if (ask.length) {
      const generation = J.generation;
      ask.forEach((x) => job.judgeAsked.add(x.kw));
      setTimeout(() => {
        if (generation !== J.generation) return;
        if (heldView) ask.forEach((x) => job.judgeAsked.delete(x.kw));
        else if (M.job === job && !job.readOnly) {
          judgeKeywords(ask.map((x) => ({ kw: x.kw, host: topHost(x.url) })), unjudged => {
            for (const { kw } of unjudged) job.judgeAsked.delete(kw);
          });
        }
      }, 0);
    }
    if (!compared(job) && ['full', 'end', 'cap'].includes(job.reason)) {
      const other = job.others?.[0];
      if (other) html += `<div class="meta">${other
        ? `另有 ${esc(dayLabel(other))} 的快照，但那次按「${esc(other.label)}」排序，不能比。` : ''}</div>`;
    }
    html += '</section>';
  }

  if (full && !paid) html += `<div class="toolbar chips" role="group" aria-label="关键词范围">${[['all', '全部词', count], ['hot', '只看热词', matchedCount]].map(([f, label, n]) =>
    `<button class="fbtn" type="button" data-act="hot-scope" data-f="${f}" aria-pressed="${job.scopeFilter === f}"${windowDisabled}>${label} ${n}</button>`).join('')}</div>`;

  const filter = compared(job) ? job.filter : 'all';
  const orderOf = new Map(items.map((x, i) => [x.kw, i + 1]));  // 名次 = 收集后的顺序
  const scoped = full && job.scopeFilter === 'hot' ? matched : items;
  const shown = filter === 'first' ? scoped.filter((x) => d.chg.has(x.kw)) : scoped;
  html += COLHEAD(['关键词', filter === 'first' ? '只看首次出现' : ''].filter(Boolean).join(' · '), M);
  html += shown.slice(0, job.shownLimit || 200).map((x) => hotRow(x, full ? x.rank : orderOf.get(x.kw), d.chg, filter, M)).join('') || `<div class="empty">${job.status === 'running' ? '还没收到符合规则的词…' : '没有符合筛选的词。'}</div>`;
  const totalShown = full ? filter === 'first' ? job.scopeFilter === 'hot' ? job.diff?.zero || 0 : d.counts.first : job.scopeFilter === 'hot' ? matchedCount : count : shown.length;
  if (full && totalShown) html += `<div class="toolbar"><button class="btn" data-act="hot-window" data-step="-1"${!job.offset ? ' disabled' : windowDisabled}>上一批</button><span class="meta">${(job.offset || 0) + 1}–${Math.min(totalShown, (job.offset || 0) + 200)} / ${totalShown}</span><button class="btn" data-act="hot-window" data-step="1"${(job.offset || 0) + 200 >= totalShown ? ' disabled' : windowDisabled}>下一批</button></div>`;
  if (!full && shown.length > (job.shownLimit || 200)) html += `<div class="toolbar"><button class="btn" type="button" data-act="hot-more"${windowDisabled}>显示更多（已显示 ${job.shownLimit || 200} / ${shown.length}）</button><p class="meta">CSV 导出包含全部已采关键词。</p></div>`;
  if (d.goneCount || d.gone.length) {
    html += foldRow('hot-gone', job.goneOpen, `消失 ${d.goneCount || d.gone.length} 个：上次在名单里，这次不在或没过线`, windowDisabled);
    if (job.goneOpen) for (const g of d.gone) html += `<div class="gone"><span>${esc(g.kw)}</span><span class="num">上次第 ${g.order} 名</span></div>`;
  }
  if (full && job.goneOpen && d.goneCount) html += `<div class="toolbar"><button class="btn" data-act="hot-gone-window" data-step="-1"${!job.goneOffset ? ' disabled' : windowDisabled}>上一批消失词</button><button class="btn" data-act="hot-gone-window" data-step="1"${(job.goneOffset || 0) + 200 >= d.goneCount ? ' disabled' : windowDisabled}>下一批消失词</button></div>`;
  html += '</div>';
  view.innerHTML = html;
}

const CSV_MISSING_METRIC = /^[-–—−]?$/;
const CSV_DECIMAL = '[+−-]?(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d*)?|\\.\\d+)';
const CSV_COMPARISON = '<=|>=|[<>≤≥]';
const CSV_AMOUNT = new RegExp('^(?:' + CSV_COMPARISON + ')?\\s*(' + CSV_DECIMAL + ')\\s*([KMB]?)$', 'i');
const CSV_CHANGE = new RegExp('^([↑↓]?)\\s*(' + CSV_COMPARISON + ')?\\s*(' + CSV_DECIMAL + ')\\s*%$');
const CSV_SHARE = new RegExp('^(?:' + CSV_COMPARISON + ')?\\s*(' + CSV_DECIMAL + ')\\s*%?$');
const CSV_EXPONENT = { K: 3, M: 6, B: 9 };
const CSV_BOUND_DESCRIPTION = { '<': '小于', '>': '大于', '<=': '小于或等于', '≤': '小于或等于', '>=': '大于或等于', '≥': '大于或等于' };
const CSV_PLAIN_NUMBER = new Intl.NumberFormat('en-US', { useGrouping: false, maximumSignificantDigits: 21 });

function parseCsvDecimal(text, exponent = 0) {
  // 一次解析尾数和单位，避免乘法产生 1000.9999999999999。
  const value = Number(text.replaceAll(',', '').replace('−', '-') + 'e' + exponent);
  return Number.isFinite(value) ? value : null;
}

function csvNumberCell(value, oneDecimal = false) {
  if (oneDecimal && Math.abs(value) < 1e21) return csvCell(value.toFixed(1));
  const plain = CSV_PLAIN_NUMBER.format(value || 0);
  return csvCell(oneDecimal ? plain + '.0' : plain);
}

function csvAmountCell(value, oneDecimal = false) {
  const text = String(value ?? '').trim();
  if (CSV_MISSING_METRIC.test(text)) return csvCell('');
  if (typeof value === 'number' && Number.isFinite(value)) return csvNumberCell(value, oneDecimal);
  const match = text.match(CSV_AMOUNT);
  const number = match ? parseCsvDecimal(match[1], CSV_EXPONENT[match[2].toUpperCase()]) : null;
  return number == null ? csvCell(value, true) : csvNumberCell(number, oneDecimal);
}

function csvClickChangeCells(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return [csvNumberCell(value), csvCell('')];
  const text = String(value ?? '').trim();
  if (CSV_MISSING_METRIC.test(text)) return [csvCell(''), csvCell('')];
  if (/^(?:NEW|新|新增)$/i.test(text)) return [csvCell(''), csvCell('新增')];
  if (/^(?:LOST|流失)$/i.test(text)) return [csvCell(''), csvCell('流失')];
  const match = text.match(CSV_CHANGE);
  const number = match ? parseCsvDecimal(match[3]) : null;
  if (number == null) return [csvCell(''), csvCell(value, true)];
  const [, arrow, bound] = match;
  const points = arrow ? (arrow === '↓' ? -1 : 1) * Math.abs(number) : number;
  const metric = { '↑': '涨幅', '↓': '跌幅' }[arrow] ?? '变动';
  const note = bound ? `${metric}${CSV_BOUND_DESCRIPTION[bound]} ${CSV_PLAIN_NUMBER.format(arrow ? Math.abs(number) : number)}%` : '';
  return [csvNumberCell(points), csvCell(note)];
}

function csvPaidShareCell(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return csvNumberCell(value);
  const text = String(value ?? '').trim();
  if (CSV_MISSING_METRIC.test(text)) return csvCell('');
  const match = text.match(CSV_SHARE);
  const points = match ? parseCsvDecimal(match[1]) : null;
  return points == null ? csvCell(value, true) : csvNumberCell(points);
}

function keywordCsvHeader(job, cmp) {
  const paid = job.trafficType === 'paid';
  return ['框色', ...(cmp ? ['变化'] : []), '名次', ...(cmp ? ['上次名次'] : []), '表内名次', '关键词', paid ? '竞争度' : 'KD',
    '28 天流量', ...(paid ? [] : ['点击量']), '点击量变动（%）', '变动说明', '平均体量', '倍数', '倍数是下限', '热门网址', '品牌词',
    ...(paid ? ['付费点击量', '付费点击份额（%）', 'CPC', '流量类型'] : [])];
}

function keywordCsvCells(job, x) {
  const paid = job.trafficType === 'paid';
  return [
    csvCell(x.kw, true), csvAmountCell(paid ? x.competition : x.kd), csvAmountCell(x.t), ...(paid ? [] : [csvAmountCell(x.clicks)]),
    ...csvClickChangeCells(x.clickChange), csvAmountCell(x.v), csvAmountCell(x.ratio, true), csvCell(x.ge ? 1 : 0),
    csvCell(x.url, true), csvCell(judgeOf(x.kw)?.brand || '', true),
    ...(paid ? [csvAmountCell(x.paidClicks), csvPaidShareCell(x.paidShare), csvCell(x.cpc, true), csvCell('付费')] : []),
  ];
}

async function exportHot(M) {
  const job = M.job;
  if (job.exporting || job.baseLoading) return;
  if (job.scope === 'all') {
    job.exporting = true;
    try { await exportFull(M, job); }
    catch (e) { job.err = e; render(); }
    finally { job.exporting = false; }
    return;
  }
  const d = hotDiff(job);
  const cmp = compared(job);
  const head = keywordCsvHeader(job, cmp);
  const lines = [head.map((h) => csvCell(h)).join(',')];
  job.items.forEach((x, i) => {  // 按收集顺序（= 当前排序下的先后）
    lines.push([
      csvCell(CollectionStore.isHot(x) ? x.red ? '红' : '橙' : ''), ...(cmp ? [csvCell(d.chg.has(x.kw) ? '首次出现' : '')] : []), csvCell(i + 1),
      ...(cmp ? [csvCell(job.baseOrder.get(x.kw) ?? '')] : []), csvCell(x.rank),
      ...keywordCsvCells(job, x),
    ].join(','));
  });
  download(`${job.trafficType === 'paid' ? '付费关键词' : M.name.replace(/\s+/g, '')}_${(job.host || 'sim').replace(/[^\w.-]/g, '_')}_${today()}.csv`, lines);
}

async function exportFull(M, job) {
  const cmp = compared(job), runId = job.runId, lastPage = job.lastPage, baseId = job.baseId;
  const opts = { runId, lastPage, ...(cmp ? { baseId } : {}), limit: 500 };
  const head = keywordCsvHeader(job, cmp);
  const parts = ['﻿' + head.map(h => csvCell(h)).join(',') + '\r\n'];
  const key = collectionMeta(M, job).key;
  for (let offset = 0; offset < job.summary.count; offset += 500) {
    const { items } = await CollectionStore.window(key, { ...opts, offset });
    if (M.job !== job || runId !== job.runId) throw new Error('采集结果已变化，未生成不完整导出');
    if (!items.length) throw new Error('本地数据不完整，导出已停止');
    parts.push(items.map(x => [
      csvCell(CollectionStore.isHot(x) ? x.red ? '红' : '橙' : ''), ...(cmp ? [csvCell(x.first ? '首次出现' : '')] : []), csvCell(x.rank),
      ...(cmp ? [csvCell(x.baseOrder ?? '')] : []), csvCell(x.rank), ...keywordCsvCells(job, x),
    ].join(',')).join('\r\n') + '\r\n');
  }
  await CollectionStore.window(key, { ...opts, limit: 0 });
  if (M.job !== job || runId !== job.runId) throw new Error('采集结果已变化，请重新导出');
  downloadBlob(`${job.trafficType === 'paid' ? '付费关键词' : '全部关键词'}_${(job.host || 'sim').replace(/[^\w.-]/g, '_')}_${today()}.csv`, new Blob(parts, { type: 'text/csv;charset=utf-8' }));
}

// ================= 找词：web.cafe 新词发现服务的基础词 =================
const WEBCAFE = 'https://new.web.cafe';
const WC_TABS = { evergreen: '长期大词', resurgence: '二次爆火', new: '新词', game: '游戏' };
const WC_LABELS = { ...WC_TABS, all: '全部可选', skip: '不值得做' };
const WC_CACHE = 'webcafe-v2';
const WC_DIRS = ['AI', '工具', '游戏', '其它'];

// 标签描述词条，group 只记录来自哪个榜单，同一词可以上两榜。
const WC_FILTERS = {
  dir: ['方向', WC_DIRS],
  type: ['类型', ['新词', '二次爆火', '老词', '未标注']],
  trend: ['原站走势', ['上升中', '高位', '回落中', '已明显回落', '未标注']],
  verdict: ['判断', ['值得做', '可以试试', '未判断', '不值得做']],
  group: ['来源榜单', Object.values(WC_LABELS)],
};
const WC_PAGE_SIZE = 100;
const wordDefaults = { q: '', dir: 'all', type: 'all', trend: 'all', verdict: 'all', group: 'all',
  quick: 'all', sort: 'heat', recommended: false, added: false, ascending: false, page: 1,
  ...WordSignals.defaults, ...WordFocus.defaults };
const wordFocus = WordFocusUI();
const W = { status: 'idle', items: [], previous: null, ...wordDefaults };

// 仅解析同一份榜单 HTML 中已有的 JSON 数据。按原词与路径配对，不执行页面脚本。
const cardDateCache = new WeakMap();
function pageDates(doc) {
  if (cardDateCache.has(doc)) return cardDateCache.get(doc);
  const dates = new Map(), chunks = [];
  cardDateCache.set(doc,dates);
  for (const script of doc.querySelectorAll('script:not([src])')) {
    const match = script.textContent.trim().match(/^self\.__next_f\.push\((\[1,[\s\S]+\])\);?$/);
    if (!match) continue;
    try {
      const chunk = JSON.parse(match[1])[1];
      if (typeof chunk==='string') chunks.push(chunk);
    } catch { continue; } // 格式不符时仍可读取可见词卡
  }
  for (const line of chunks.join('').split('\n')) {
    if (!/"(?:appear|burst)_date"/.test(line) || !/^[\da-f]+:[\[{]/i.test(line)) continue;
    let root;
    try { root=JSON.parse(line.slice(line.indexOf(':')+1)); } catch { continue; }
    const stack=[root];
    while (stack.length) {
      const r=stack.pop();
      if (!r || typeof r!=='object') continue;
      if (typeof r.keyword==='string' && typeof r.slug==='string') {
        const key=JSON.stringify([r.keyword,'/keywords/'+r.slug]);
        const values=dates.get(key) || {};
        for (const [name,raw] of [['appearDate',r.appear_date],['burstDate',r.burst_date]]) {
          if (!WordSignals.validDate(raw)) continue;
          values[name] = name in values && values[name]!==raw ? null : raw;
        }
        dates.set(key,values);
      }
      for (const value of Object.values(r)) if (value && typeof value==='object') stack.push(value);
    }
  }
  return dates;
}

function cardSignal(card, observedAt, at, row) {
  const text = [...card.querySelectorAll('p.text-meta')].map(p=>p.textContent).join(' ');
  const signal = {at};
  const today = WordSignals.day(observedAt);
  const dates=pageDates(card.ownerDocument).get(JSON.stringify([row.kw,row.slug]));
  const stamp = (year,month,day) => [year,month.padStart(2,'0'),day.padStart(2,'0')].join('-');
  const appear = text.match(/(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})\s*出现(?:\s*[（(](\d+)\s*天[）)])?/);
  if (dates?.appearDate && dates.appearDate<=today) signal.appearDate=dates.appearDate;
  else if (appear) {
    // 月日没有年份时，只用卡片上的年龄交叉核对，避免跨年误配。
    const anchor = appear[4] ? WordSignals.day(observedAt-Number(appear[4])*86400000) : '';
    const d = stamp(appear[1] || anchor.slice(0,4),appear[2],appear[3]);
    if (WordSignals.validDate(d) && d<=today && (appear[1] || d===anchor)) signal.appearDate=d;
  }
  // 老词复热时爆发日可能早于本次出现日。单独的月/日不能据此推年份。
  const burst = text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s*爆发/);
  if (dates?.burstDate && dates.burstDate<=today) signal.burstDate=dates.burstDate;
  else if (burst) {
    const d=stamp(burst[1],burst[2],burst[3]);
    if (WordSignals.validDate(d) && d<=today) signal.burstDate=d;
  }
  const change = text.match(/自身近\s*7\s*天\s*(从\s*0\s*起量|[+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%)/);
  if (change) {
    const v = Number(change[1].replace(/[,%]/g,'').replace('−','-'));
    if (change[1].startsWith('从')) signal.week='zero';
    else if (v>=-100 && v<1e20) signal.week=v;
  }
  // 榜单迷你图绘图区 y=2..22。只按图内相对高度识别走势，不还原搜索量。
  const line = card.querySelector('svg[viewBox="0 0 96 24"] polyline[points]');
  if (line) {
    const xy = line.getAttribute('points').trim().split(/\s+/).map(p=>p.split(',').map(Number));
    if (xy.length>=9 && xy.length<=30 && xy.every(([x,y],i)=>
      Math.abs(x-96*i/(xy.length-1))<=0.06 && y>=2 && y<=22))
      signal.spark=xy.map(([,y])=>Math.round((22-y)*50)/10);
  }
  if (Object.keys(signal).length>1) return signal;
}

function parseWebcafeCards(links, tab, observedAt = Date.now(), at = observedAt) {
  const DIRS = WC_DIRS;
  const TAGS = ['老词', '二次爆火', '新词', '推荐过', '上升中', '回落中', '高位', '小游戏', '已明显回落'];
  const VERD = ['值得做', '可以试试', '还没判断', '不值得做'];
  const rows = [];
  for (const a of links) {
    // 新版链接是空的覆盖层，文字在同一 li 里；旧版文字仍在链接内。
    const card = a.closest('[data-ignore-row]') || a.closest('li') || a;
    const leaves = [...card.querySelectorAll('*')].filter(e =>
      !e.children.length && !e.closest('p.line-clamp-1, p.text-meta, p span + span')).map((e) => e.textContent.trim()).filter(Boolean);
    const missingLink = a.matches('button[aria-label$="，详情同步中"]');
    const pending = missingLink || /需求介绍和.*还在分析/.test(card.textContent);
    const direction = DIRS.find(d => leaves.slice(1).includes(d));
    const kw = card.getAttribute('data-ignore-row') || a.getAttribute('aria-label')?.match(/^查看关键词\s+(.+)$/)?.[1] ||
      (missingLink && a.getAttribute('aria-label').slice(0,-6)) || leaves[0];
    if (!kw || !leaves.length) throw new Error('web.cafe 关键词卡片结构已变化，本次未更新，原词表保留');
    // 时间、词义、判断理由是不同段落。旧版只有一个无样式说明段落。
    const summary = card.querySelector('p.line-clamp-1, dl dd') ||
      [...card.querySelectorAll('p:not([class])')].find(p => !p.children.length &&
        !/^\d{1,2}\/\d{1,2}\s*(出现|爆发)|^需求介绍和.*还在分析|^详情同步中$/.test(p.textContent.trim()));
    const metric = card.querySelector('[title*="GPTs"]')?.textContent.trim();
    const gi = leaves.indexOf('GPTs');
    const g = metric?.match(/^GPTs\s*×\s*([\d,.]+)$/) || (gi >= 0 && (leaves[gi + 1] || '').match(/^×\s*([\d,.]+)$/)) || leaves.map((l) => l.match(/^GPTs\s*×\s*([\d,.]+)$/)).find(Boolean);
    if (g && (!/^(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?$/.test(g[1]) || !Number.isFinite(Number(g[1].replace(/,/g,'')))))
      throw new Error('web.cafe 热度数值无法核实，原词表保留');
    const row = { kw, tab, dir: direction || '其它',
      tags: TAGS.filter((t) => leaves.includes(t)), verdict: VERD.find((v) => leaves.includes(v)) || '',
      gpts: g ? Number(g[1].replace(/,/g, '')) : null, desc: summary?.textContent.trim() || '',
      slug: a.getAttribute('href')?.split('?')[0] || '/keywords' };
    if (pending) Object.assign(row, {pending:true, ...(missingLink ? {linkPending:true} : {}), missing:[...(a.getAttribute('href') ? [] : ['slug']), ...(!direction ? ['dir'] : []),
      ...(!g ? ['gpts'] : []), ...(!row.tags.length ? ['tags'] : []),
      ...(!row.desc ? ['desc'] : []), ...(!row.verdict ? ['verdict'] : [])]});
    const signal = cardSignal(card,observedAt,at,row);
    if (signal) row.signal=signal;
    rows.push(row);
  }
  return rows;
}

// 列表解析始终留在侧栏，登录态需要时只在网站标签页读取 HTML。
async function webcafeFetchAll(tabs, maxPages = 500, progress, category = '', verdict = '', audit = null) {
  const items = [], meta = {};
  const label = { new:'新词', resurgence:'二次爆火', evergreen:'长期大词', game:'游戏', all:'全部', skip:'不值得做' };
  let total;
  const verifyTotal = n => {
    if (!Number.isSafeInteger(n)) return;
    if (total != null && total !== n) throw new Error('哥飞词库数量已变化，请稍后再试');
    total = n;
  };
  for (const tab of tabs) {
    const collected = new Map();
    let partitioned = false, recent = false;
    const partName = [label[tab], {ai:'AI',tool:'工具',game:'游戏',other:'其它'}[category],
      {worth:'值得做',maybe:'可以试试',pending:'还没判断'}[verdict]].filter(Boolean).join(' / ');
    let page = 1, pages = 1;
    do {
      const url = `https://new.web.cafe/keywords?tab=${tab}&page=${page}${category ? '&cat=' + category : ''}${verdict ? '&v=' + verdict : ''}${recent ? '&sort=recent' : ''}`;
      const observedAt = Date.now();
      const r = audit ? await audit.read(url) : await fetch(url, { credentials: 'include', cache: 'no-store' });
      if (!r.ok) throw new Error(`web.cafe HTTP ${r.status}`);
      const actual = r.url && new URL(r.url);
      if (actual && (/login|sign-?in|auth/i.test(actual.pathname) || actual.hostname !== 'new.web.cafe'))
        throw new Error('web.cafe 跳转到登录页，请确认已登录');
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      const main = doc.querySelector('main');
      if (!main) throw new Error('web.cafe 页面结构已变化，未找到关键词列表');
      const pm = main.textContent.match(/第\s*(\d+)\s*\/\s*(\d+)\s*页/);
      const nav = main.querySelector('[aria-label="翻页"]');
      const linkedPages = [...(nav?.querySelectorAll('a[href]') || [])].map(a => Number(new URL(a.getAttribute('href'), 'https://new.web.cafe').searchParams.get('page'))).filter(n => Number.isInteger(n) && n > 0);
      pages = pm ? +pm[2] : Number(nav?.querySelector('input[max]')?.max) || Math.max(1, ...linkedPages);
      const count = re => Number(main.textContent.match(re)?.[1].replace(/,/g, ''));
      const found = count(/找到\s*([\d,]+)\s*个/);
      if (!Number.isSafeInteger(found)) throw new Error('web.cafe 页面未显示关键词数量，请确认已登录');
      const library = Number(doc.body.textContent.match(/库里共\s*([\d,]+)\s*个词/)?.[1].replace(/,/g, ''));
      verifyTotal(library);
      const links = [...main.querySelectorAll('a[href^="/keywords/"]')];
      if (!links.length && found !== 0) throw new Error('web.cafe 当前页面未显示可读取的关键词，请确认已登录');
      const params = actual?.searchParams;
      const selected = main.querySelector('nav[aria-label="页签"] button:is([aria-pressed="true"],[aria-selected="true"],[aria-current="page"])');
      const current = pm?.[1] || nav?.querySelector('[aria-current="page"]')?.textContent || nav?.querySelector('input[max]')?.value;
      const title = selected?.textContent.trim().replace(/[\s,]/g, '');
      const choice = name => main.querySelector(`summary[aria-label="${name}"]`)?.textContent.replace(/[▾\s]/g, '');
      const direction = choice('方向'), decision = choice('值不值得做');
      if (title !== label[tab] + found ||
          (category && direction !== {ai:'AI',tool:'工具',game:'游戏',other:'其它'}[category]) ||
          (verdict && decision !== {worth:'值得做',maybe:'可以试试',pending:'还没判断'}[verdict]))
        throw new Error(`${partName} 页面榜单或筛选数量无法核实，原词表保留`);
      if ((actual && (actual.origin !== 'https://new.web.cafe' || !/^\/keywords\/?$/.test(actual.pathname) ||
          params.get('tab') !== tab || (params.get('cat') || '') !== category || (params.get('v') || '') !== verdict ||
          Number(params.get('page') || 1) !== page)) || (current && +current !== page))
        throw new Error(`${label[tab]} 返回其他榜单或页码，未更新`);
      if (!pm && !nav) pages = Math.max(1, Math.ceil(found / 30));
      if (page === 1 && !recent) {
        meta[tab] = { found, pages };
        // 大榜只开放前 500 页。按方向分批，再从未筛选结果补没有方向的词。
        if (found > maxPages * 30) {
          partitioned = true;
          const split = !category ? ['ai', 'tool', 'game', 'other']
            : tab === 'all' && !verdict ? ['worth', 'maybe', 'pending'] : [];
          for (const key of split) {
            const part = await webcafeFetchAll([tab], maxPages, progress, category || key, category ? key : '', audit);
            verifyTotal(part.total);
            for (const w of part.items) collected.set(w.kw,mergeWordFields(collected.get(w.kw),w));
          }
          meta[tab].partitioned = true;
        }
      } else if (meta[tab].found !== found || (!recent && meta[tab].pages !== pages)) {
        throw new Error('web.cafe 分页数量已变化，原词表保留');
      }
      if (!partitioned && pages > maxPages) throw new Error(`web.cafe 词表有 ${pages} 页，超出 ${maxPages} 页上限`);
      progress?.(partName, page, Math.min(pages, maxPages));

      const rows = parseWebcafeCards(links, tab, r.observedAt ?? observedAt).map(w=>({...w,observedAt:r.observedAt ?? observedAt}));
      for (const row of rows) {
        if (collected.has(row.kw)) {
          if (partitioned) {collected.set(row.kw,mergeWordFields(collected.get(row.kw),row));continue;}
          throw new Error('web.cafe 关键词重复，分页不完整');
        }
        collected.set(row.kw, row);
      }
      if (partitioned && collected.size >= found) break;
      if (partitioned && !recent && page >= Math.min(maxPages, pages)) {
        recent = true;
        page = 1;
      } else page++;
      if (page <= pages) await new Promise((res) => setTimeout(res, 250));
    } while (page <= pages && page <= maxPages);
    // 超限子分区可能仍有缺口，交由父榜的未筛选页补齐，最外层必须核平。
    if (collected.size !== meta[tab].found && !(category && partitioned && collected.size < meta[tab].found))
      throw new Error(`${partName} 数量不完整 ${collected.size}/${meta[tab].found}${partitioned ? '，方向分区和可访问页仍有缺口' : ''}，原词表保留`);
    items.push(...collected.values());
  }
  if (meta.all && meta.skip) {
    const unique = new Set(items.filter(x => x.tab === 'all' || x.tab === 'skip').map(x => x.kw));
    if (unique.size !== total || unique.size !== meta.all.found + meta.skip.found || items.some(x => !unique.has(x.kw)))
      throw new Error(`全库数量不符，核到 ${unique.size} / ${total ?? '未知'}，原词表保留`);
  }
  return { items, meta, total };
}

// 批次是补词来源，不是全库变更日志。复查一天内的批次，接住延后补齐的分析。
async function webcafeFetchChanges(base, reader, progress) {
  const since = base.batch?.at || base.fullAt || base.at;
  if (!Number.isFinite(since)) throw new Error('旧词表缺少检查时间，请先全库核对');
  const cutoff = since - 86400000;
  const batches = new Map();
  let boundary = false, latest = {at:since,id:base.batch?.id || ''}, lastTime = Infinity;
  const read = async path => {
    const url = WEBCAFE + path, r = await reader.read(url);
    if (!r.ok) throw new Error(`web.cafe HTTP ${r.status}`);
    if (r.url) {
      const actual = new URL(r.url), requested = new URL(url);
      if (actual.origin !== requested.origin || actual.pathname.replace(/\/$/,'') !== requested.pathname.replace(/\/$/,'') ||
          Number(actual.searchParams.get('page') || 1) !== Number(requested.searchParams.get('page') || 1))
        throw new Error('web.cafe 返回其他页面，请确认已登录');
    }
    const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
    const main = doc.querySelector('main');
    if (!main || !main.querySelector('h1')) throw new Error('web.cafe 更新页面结构无法核实，请确认已登录');
    return main;
  };
  const indexes = [], seen = new Set();
  let total;
  const index = async page => {
    const main = await read(`/data/updates?page=${page}`);
    if (!/更新记录/.test(main.querySelector('h1').textContent)) throw new Error('web.cafe 未返回更新记录，请确认已登录');
    const pm = main.querySelector('[aria-label="翻页"]')?.textContent.match(/第\s*(\d+)\s*\/\s*(\d+)\s*页\s*·\s*共\s*([\d,]+)\s*批/);
    const count = Number(pm?.[3].replace(/,/g,''));
    if (!pm || !Number.isSafeInteger(count) || count<=0 || +pm[1] !== page || +pm[2] !== Math.ceil(count/30) || (total != null && count !== total))
      throw new Error('web.cafe 更新记录分页或总数已变化，检查点保留');
    total = count;
    const links=[...main.querySelectorAll('a[href^="/data/updates/"]')];
    const rows=[...new Set(links.map(a=>a.closest('li')))];
    const paths=rows.map(row=>row?.querySelector('a[href^="/data/updates/"]')?.getAttribute('href'));
    if (rows.some((row,i)=>row && [...row.querySelectorAll('a[href^="/data/updates/"]')].some(a=>a.getAttribute('href')!==paths[i])))
      throw new Error('web.cafe 同一批次行链接不一致，检查点保留');
    if (new Set(paths).size!==paths.length) throw new Error('web.cafe 同页批次重复，检查点保留');
    if (!rows.length || rows.includes(null) || rows.length !== Math.min(30,count-(page-1)*30))
      throw new Error('web.cafe 更新记录批次不完整，检查点保留');
    const entries = [];
    for (let i=0; i<rows.length; i++) {
      const row=rows[i], path=paths[i];
      if (!/^\/data\/updates\/\d{4}-\d{2}-\d{2}T\d{4}$/.test(path)) throw new Error('web.cafe 批次地址无法核实');
      const at = Date.parse(row?.querySelector('time[datetime]')?.dateTime);
      const expected = row?.textContent.match(/看这一批\s*([\d,]+)\s*个词/);
      if (!Number.isFinite(at) || !expected) throw new Error('web.cafe 批次时间或词数无法核实');
      entries.push({path,at,expected:Number(expected[1].replace(/,/g,''))});
    }
    if (entries.some((b,i)=>i && b.at>entries[i-1].at)) throw new Error('web.cafe 批次顺序已变化，检查点保留');
    return {entries,pages:+pm[2],signature:JSON.stringify([count,entries])};
  };
  for (let page = 1; page <= 500; page++) {
    const result = await index(page);
    indexes.push(result);
    for (const batch of result.entries) {
      if (seen.has(batch.path) || batch.at > lastTime) throw new Error('web.cafe 批次跨页重叠或顺序已变化，检查点保留');
      seen.add(batch.path);
      lastTime = batch.at;
      if (batch.at < cutoff) { boundary = true; continue; }
      if (batch.at > latest.at) latest = {at:batch.at,id:batch.path.split('/').at(-1)};
      batches.set(batch.path,batch);
    }
    progress?.('增量记录',page,result.pages);
    if (boundary) break;
    if (page === result.pages) {
      if (lastTime > since) throw new Error('更新记录未覆盖旧词表时间，请先全库核对');
      boundary = true;
      break;
    }
  }
  if (!boundary) throw new Error('增量批次超过分页上限，请先全库核对');
  const words = new Map(), heat = new Map();
  let done = 0;
  for (const batch of [...batches.values()].sort((a,b)=>a.at-b.at)) {
    const main = await read(batch.path);
    if (!/这一批/.test(main.querySelector('h1').textContent) ||
        Date.parse(main.querySelector('time[datetime]')?.dateTime) !== batch.at)
      throw new Error('web.cafe 批次时间不符，检查点保留');
    const raw = [];
    for (const section of main.querySelectorAll('section')) {
      const heading = section.querySelector('h2');
      if (!heading) continue;
      const tab = Object.keys(WC_TABS).find(k => WC_TABS[k] === heading.textContent.trim());
      if (!tab) throw new Error('web.cafe 批次分组无法核实');
      const rows = parseWebcafeCards([...section.querySelectorAll('a[href^="/keywords/"], button[aria-label$="，详情同步中"]')], tab, Date.now(), batch.at);
      const count = heading.parentElement.textContent.match(/([\d,]+)\s*个/);
      if (!count || rows.length !== Number(count[1].replace(/,/g,'')) || new Set(rows.map(w=>w.kw)).size !== rows.length)
        throw new Error('web.cafe 批次词条不完整，检查点保留');
      raw.push(...rows);
    }
    if (raw.length!==batch.expected) throw new Error('web.cafe 批次词数无法与索引核平，请重试，检查点保留');
    for (const w of mergeWords(raw.map(row=>({...row,sourceAt:batch.at})))) {
      if (w.gpts!=null && w.fieldAt.gpts===batch.at) {
        if (!heat.has(w.kw)) heat.set(w.kw,new Map());
        heat.get(w.kw).set(batch.at,w.gpts);
      }
      words.set(w.kw,mergeWordFields(words.get(w.kw),w));
    }
    progress?.('增量批次', ++done, batches.size);
  }
  // 只复读扫描过的批次索引，确认偏移分页期间没有增删或移动。
  for (let i=0; i<indexes.length; i++) {
    if ((await index(i+1)).signature !== indexes[i].signature) throw new Error('web.cafe 更新记录已变化，请重试，检查点保留');
  }
  return {delta:true, items:[...words.values()], batch:latest, heat:[...heat].map(([kw,points])=>[kw,[...points]])};
}

// 侧边栏直接请求（带你在 Chrome 里的 web.cafe 登录）；拿不到就借一个 web.cafe 标签页在页面里请求
async function fetchWebcafe(full, base = null) {
  // 每页都向来源核实。收到响应头后读正文也可能断流，和请求一起重试。
  const requestWebcafePage = async path => {
    const observedAt = Date.now();
    try {
      const r = await fetch(path,{credentials:'include',cache:'no-cache',signal:AbortSignal.timeout(30000)});
      return {url:r.url,ok:r.ok,status:r.status,html:await r.text(),observedAt};
    } catch (e) {
      return {error:e.message, retry:e instanceof TypeError || e.name === 'TimeoutError'};
    }
  };
  const audit = {
    tabId: null,
    async read(url) {
      for (let attempt = 0; ; attempt++) {
        const result = this.tabId == null ? await requestWebcafePage(url) :
          (await chrome.scripting.executeScript({target:{tabId:this.tabId},args:[url],func:requestWebcafePage}))[0]?.result;
        if (!result) throw new Error('未能读取 web.cafe 标签页，请重新核对');
        if (attempt < 2 && (result.retry || [502,503,504].includes(result.status))) {
          await new Promise(resolve=>setTimeout(resolve,1000 * (attempt+1)));
          continue;
        }
        if (result.error != null) throw new TypeError(result.error);
        return {...result, text:async()=>result.html};
      }
    }
  };
  const tabs = Object.keys(full ? WC_LABELS : WC_TABS);
  let started = false;
  const progress = (name, page, pages) => {
    started = true;
    W.progress = `${name} ${page}/${pages} 页`;
    const el = view.querySelector('#wprogress');
    if (el) el.textContent = W.progress;
  };
  const collect = () => !full && base?.items?.length && !isWordSample(base)
    ? webcafeFetchChanges(base, audit, progress)
    : webcafeFetchAll(tabs, 500, progress, '', '', audit);
  try {
    const r = await collect();
    if (r.delta || r.items.length) return r;
  } catch (e) {
    if (!/HTTP (401|403)|确认已登录|未找到关键词列表/.test(e.message) && (started || !(e instanceof TypeError))) throw e;
    console.warn('web.cafe 直接请求失败', e);
  }
  let [tab] = await chrome.tabs.query({ url: `${WEBCAFE}/*` });
  let made = null;
  if (!tab) {
    made = await chrome.tabs.create({ url: `${WEBCAFE}/keywords?tab=evergreen`, active: false });
    await new Promise((res) => {
      const done = (id, info) => { if (id === made.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); res(); } };
      chrome.tabs.onUpdated.addListener(done);
      setTimeout(res, 20000);
    });
    tab = made;
  }
  try {
    audit.tabId = tab.id;
    return await collect();
  } finally {
    if (made) chrome.tabs.remove(made.id).catch(() => {});
  }
}

const WORD_FIELDS = ['dir','tags','verdict','gpts','desc','slug'];
const SIGNAL_FIELDS = ['appearDate','burstDate','week','spark'];
// Chrome 存储会重排对象键。按值与观测时间比较，重放同批次不记作更新。
function sameSignal(a,b) {
  return a===b || (a?.at===b?.at && SIGNAL_FIELDS.every(k=>
    a?.fieldAt?.[k]===b?.fieldAt?.[k] && JSON.stringify(a?.[k])===JSON.stringify(b?.[k])));
}
function mergeSignal(old, next) {
  if (!old || !next) return next || old;
  const result={at:Math.max(old.at,next.at)}, fieldAt={};
  for (const key of SIGNAL_FIELDS) {
    const time = s => s[key]==null ? 0 : s.fieldAt?.[key] ?? s.at;
    const source = time(next)>=time(old) ? next : old;
    if (!time(source)) continue;
    result[key]=source[key];
    if (time(source)<result.at) fieldAt[key]=time(source);
  }
  if (Object.keys(fieldAt).length) result.fieldAt=fieldAt;
  return result;
}
// 同词跨榜、跨批次、写入缓存都用同一规则。空缺不冒充新观测，字段保留各自来源时间。
function mergeWordFields(old, row, fallback = 0) {
  const valid = (w,key) => w && (key==='gpts' ? typeof w[key]==='number' : key==='tags' ? Array.isArray(w[key]) :
    typeof w[key]==='string' && w[key]!=='' && (key!=='slug' || w[key]!=='/keywords'));
  const w = {...row,groups:[...new Set([...(old?.groups || []),...(row.groups || [])])],fieldAt:{}};
  if (old?.signal) w.signal=mergeSignal(old.signal,row.signal);
  if (old?.sourceAt!=null || row.sourceAt!=null) w.sourceAt=Math.max(old?.sourceAt || 0,row.sourceAt || 0);
  for (const key of WORD_FIELDS) {
    const incoming = valid(row,key) && (row.fieldAt ? row.fieldAt[key]!=null : !row.missing?.includes(key));
    const known = valid(old,key) && (!old.fieldAt || old.fieldAt[key]!=null);
    const time = row.fieldAt?.[key] ?? row.observedAt ?? row.sourceAt ?? 0;
    const prior = old?.fieldAt?.[key] ?? old?.observedAt ?? old?.sourceAt ?? fallback;
    if (incoming && (!known || time>=prior)) {w[key]=row[key];w.fieldAt[key]=time;}
    else if (known) {w[key]=old[key];w.fieldAt[key]=prior;}
  }
  for (const key of ['pending','linkPending','missing','statusAt','readyFrom']) delete w[key];
  return w;
}

// 来源时间是观测版本；重放不加点，同版本更正替换原点。
function recordWordHeat(history, word, fallback) {
  if (word.gpts==null) return history;
  const time=word.fieldAt?.gpts || word.observedAt || word.sourceAt || fallback;
  const points=new Map(history.points);
  points.set(time,word.gpts);
  return {...history,points:[...points].sort((a,b)=>a[0]-b[0]).slice(-30)};
}

function cachedWordHeat(word, history) {
  const point=history?.points.at(-1);
  if (word && word.fieldAt?.gpts==null && word.observedAt==null && word.sourceAt==null && point && point[1]===word.gpts)
    return {...word,observedAt:point[0]};
  return word;
}

// 全量以实际读取时间选最新字段；批次以来源时间合并，来源榜单单独取并集。
function mergeWords(raw) {
  const by = new Map();
  for (const x of raw) {
    const {tab,...row}=x;
    row.groups=[WC_LABELS[tab]];
    by.set(x.kw,mergeWordFields(by.get(x.kw),row));
  }
  return [...by.values()].sort((a,b)=>(b.gpts??-1)-(a.gpts??-1));
}

// 只在还没有本地数据时读取随附快照。保留来源批次，历史与标记从本机开始。
async function seedData(name) {
  try { return await (await fetch(chrome.runtime.getURL(`seed/${name}`))).json(); } catch { return null; }
}

const isWordSample = c => !!c?.seed && !c?.batch;
const SIGNAL_REV = '2026-12-27.1';
// 多个侧栏共用一个缓存。只串行化读写，网页拉取不占锁。
async function readWords() {
  return navigator.locks.request(WC_CACHE, async () => {
    const cached = (await chrome.storage.local.get(WC_CACHE))[WC_CACHE];
    let data = cached;
    if (!data?.items?.length) {
      data = await seedData('webcafe.json');
      if (!data?.items?.length) return null;
      const history = data.items.map(w => [w.kw, recordWordHeat({day:'',points:[]},w,data.fullAt)]);
      data = { ...data, bundled: true, previous: null, history };
    } else if (data.signalRev===SIGNAL_REV) return data;
    // 旧安装也可直接看曲线。不推进增量游标、不制造本机热度点。
    const signals = await seedData('word-signals.json');
    if (signals?.length) {
      const byName = new Map(signals.map(r=>[r[0],r]));
      for (const w of [...data.items,...(data.archive || [])]) {
        const r = byName.get(w.kw);
        if (r && r[1]===w.slug) w.signal=mergeSignal(r[2],w.signal);
      }
      data.signalRev=SIGNAL_REV;
    } else wordNotice('预置趋势未加载，请检查插件文件。');
    await chrome.storage.local.set({ [WC_CACHE]: data });
    return data;
  });
}

async function saveWords(items, meta, startedAt) {
  return navigator.locks.request(WC_CACHE, async () => {
    const base = (await chrome.storage.local.get(WC_CACHE))[WC_CACHE];
    // 其他窗口后发的请求已成功时，迟到的结果只读取最新缓存。
    if (base?.startedAt > startedAt) {
      if (meta.skip && !base.meta?.skip) throw new Error('另一窗口已更新四榜，本次全库核对未保存，请重新核对');
      return base;
    }
    // 缺少批次的旧样本不参与首次对比。
    const sample = isWordSample(base);
    const previous = base?.items?.length && !sample ? { at: base.at, keys: base.items.map(w => w.kw) } : null;
    const at = Math.max(Date.now(), (previous?.at || 0) + 1);
    const history = new Map(previous ? base.history : []);
    const archive = new Map();
    const day = today();
    if (previous) {
      for (const row of [...(base.archive || []), ...base.items]) {
        archive.set(row.kw, row);
        if (!history.has(row.kw)) history.set(row.kw,recordWordHeat({day:'',points:[]},row,base.fullAt || base.at));
      }
      for (const kw of base.previous?.keys || []) {
        if (!history.has(kw)) history.set(kw, { day: '', points: [] });
      }
    }
    // 首拉、第一次扩榜都只建基线。只比较两次都采过的榜单。
    const comparable = previous && Object.keys(base.meta || {}).length
      ? Object.keys(base.meta).filter(k => meta[k]).map(k => WC_LABELS[k]) : null;
    const prior = new Set(previous ? base.covered || Object.keys(base.meta || {}).map(k => WC_LABELS[k]) : []);
    const addedKeys = [];
    const knownWords=new Map([...(base?.archive || []),...(base?.items || [])].map(w=>[w.kw,cachedWordHeat(w,history.get(w.kw))]));
    items=items.map(row=>{
      const fresh=row.observedAt!=null || row.sourceAt!=null || row.fieldAt ? row : {...row,observedAt:at};
      const known=knownWords.get(row.kw);
      const merged=mergeWordFields(sample ? null : known,fresh,base?.fullAt || base?.at || 0);
      if (sample && known?.signal && known.slug===row.slug)
        merged.signal=mergeSignal(known.signal,fresh.signal);
      return {...merged,groups:row.groups};
    });
    for (const w of items) {
      archive.delete(w.kw);
      const fresh = previous && (!prior.size || w.groups.some(g => prior.has(g)));
      if (fresh && !history.has(w.kw)) addedKeys.push(w.kw);
      const h = history.get(w.kw) || { day: fresh ? day : '', points: [] };
      history.set(w.kw,recordWordHeat(h,w,at));
    }
    for (const k of Object.keys(meta)) prior.add(WC_LABELS[k]);
    const next = { items, meta, at, signalRev:base?.signalRev, checkedAt: at, fullAt: at, fullStartedAt:startedAt, startedAt, previous, seed: false, comparable, addedKeys, covered: [...prior],
      history: [...history], archive: [...archive.values()].map(w=>({...w,archivedAt:startedAt})) };
    await chrome.storage.local.set({ [WC_CACHE]: next });
    return next;
  });
}

async function saveWordChanges(result, expected, startedAt) {
  return navigator.locks.request(WC_CACHE, async () => {
    const base = (await chrome.storage.local.get(WC_CACHE))[WC_CACHE];
    if (!base || base.at !== expected.at || base.checkedAt !== expected.checkedAt || base.startedAt > startedAt)
      throw new Error('另一窗口已更新词表，本次增量未保存，请重试');
    const items = new Map(base.items.map(w => [w.kw, w]));
    const archive = new Map((base.archive || []).map(w => [w.kw,w]));
    const history = new Map(base.history);
    const priorHistory = new Map(history);
    const priorHeat = new Map([...archive.values(),...items.values()].map(row=>{
      const w=cachedWordHeat(row,history.get(row.kw));
      return [w.kw,w.fieldAt?.gpts || w.observedAt || w.sourceAt || base.fullAt || base.at];
    }));
    const knownKeys = [...new Set([...items.keys(),...archive.keys(),...history.keys()])];
    const at = Math.max(Date.now(), base.at + 1);
    let added = 0, updated = 0;
    const addedKeys = [], changedWords = new Set();
    for (const row of result.items) {
      const old = items.get(row.kw), known = cachedWordHeat(old || archive.get(row.kw),history.get(row.kw));
      const seen = !!known || history.has(row.kw);
      const archivedAt=known?.archivedAt ?? base.fullStartedAt ?? base.fullAt ?? base.at;
      const staysArchived=!old && row.sourceAt<=archivedAt && (known || (base.meta?.all && base.meta?.skip));
      const w=mergeWordFields(known,row,base.fullStartedAt || base.fullAt || base.at);
      const heatTime=w.fieldAt?.gpts || w.observedAt || w.sourceAt || base.at;
      const heatChanged=w.gpts!=null && !(history.get(w.kw)?.points || []).some(([time,value])=>time===heatTime && value===w.gpts);
      if (known && (old || staysArchived) && !heatChanged && sameSignal(known.signal,w.signal) &&
          [...WORD_FIELDS,'groups'].every(k => JSON.stringify(known[k]) === JSON.stringify(w[k]))) {
        if (staysArchived) archive.set(w.kw,{...w,archivedAt}); else items.set(w.kw,w);
        continue;
      }
      const h = history.get(w.kw) || (known ? recordWordHeat({day:'',points:[]},known,base.fullAt || base.at) : {day:staysArchived?'':today(),points:[]});
      history.set(w.kw,recordWordHeat(h,w,base.at));
      if (staysArchived) archive.set(w.kw,{...w,archivedAt});
      else {items.set(w.kw,w);archive.delete(w.kw);}
      changedWords.add(w.kw);
      if (seen || staysArchived) updated++; else { added++; addedKeys.push(w.kw); }
    }
    // 当前字段取最新版本，已观测的较早来源更正也要进入曲线。
    for (const [kw,points] of result.heat || []) {
      const known=items.get(kw) || archive.get(kw);
      if (!known) continue;
      const before=history.get(kw) || {day:'',points:[]};
      let after=before;
      for (const [time,value] of points) {
        const recorded=priorHistory.get(kw)?.points.some(p=>p[0]===time);
        if (!recorded && time<(priorHeat.get(kw) || 0)) continue;
        after=recordWordHeat(after,{gpts:value,fieldAt:{gpts:time}},base.at);
      }
      if (JSON.stringify(before.points)===JSON.stringify(after.points)) continue;
      history.set(kw,after);
      const archived=archive.get(kw), latest=after.points.at(-1);
      if (archived?.gpts!=null && latest && latest[0]>=(priorHeat.get(kw) || 0))
        archive.set(kw,{...archived,gpts:latest[1],fieldAt:{...archived.fieldAt,gpts:latest[0]}});
      if (!changedWords.has(kw)) {updated++;changedWords.add(kw);}
    }
    const changed = added + updated > 0;
    const next = {...base, bundled:false, checkedAt:Date.now(), fullAt:base.fullAt || base.at, startedAt,
      batch:result.batch, items:[...items.values()], archive:[...archive.values()], lastDelta:{added,updated}};
    if (changed) Object.assign(next, {at, items:[...items.values()].sort((a,b)=>(b.gpts??-1)-(a.gpts??-1)),
      archive:[...archive.values()], history:[...history], comparable:null, addedKeys, previous:{at:base.at,keys:knownKeys}});
    delete next.pendingBatches;
    await chrome.storage.local.set({[WC_CACHE]:next});
    return next;
  });
}

// 原始方向留在 webcafe-v2。只复核 AI 分类，明确的用途本机判断，空串表示需模型消歧。
const WC_DIRECTIONS = 'webcafe-directions-v1';
const WC_DIR_REV = 'webcafe-direction-revision';
let directionMemory = new Map();
const wordDirKey = w => JSON.stringify([w.kw, w.desc || '']);
function wordDirectionRule({kw, desc = '', dir}) {
  if (dir !== 'AI') return dir;
  const text = kw + ' ' + desc;
  if (/可能指|也可能是|也指|多种含义|含义不明|需求混杂|混杂两种/.test(desc)) return '';
  const game = /\b(?:gta\s*(?:\d+|vi)?|roblox|minecraft|rpg)\b|游戏|玩家|兑换码|角色强度/i.test(text);
  const show = /\b(?:anime|episode)\b|动画(?:剧集|系列|改编)|电视剧|漫画|首播|番剧/i.test(text);
  if (game && /(?:无需|不用|不使用|不含)\s*(?:AI\b|人工智能)/i.test(desc)) return '游戏';
  const ai = /\b(?:ai|openai|chatgpt|gpt|qwen\d*|claude|gemini|deepseek|llm|dlss)\b|人工智能|大模型|多模态|机器学习|神经渲染/i.test(text);
  // 游戏名本身也可能含 AI。兑换奖励与生成游戏代码是两种需求。
  if (/兑换码/.test(desc) && /玩家|游戏《|可兑换|领取奖励/.test(desc) && !/生成兑换码/.test(desc)) return '游戏';
  if (ai && (game || show)) {
    if (/生成器|生成模型|神经渲染|编程助手|提示词|\b(?:generator|prompt)\b|(?:AI|人工智能).{0,8}(?:生成|创作|工具|编写|滤镜)/i.test(text)) return 'AI';
    if (game && /角色强度|游戏攻略|通关攻略|强度排行|\btier list\b/i.test(text)) return '游戏';
    if (show && /首播|剧集|动画系列|剧透|剧情简介/.test(desc)) return '其它';
    return '';
  }
  if (game) return '游戏';
  if (show) return '其它';
  if (ai) return 'AI';
  if (/\b(?:downloader|converter|calculator)\b|下载器|格式转换|计算器/i.test(text)) return '工具';
  return '';
}

async function readWordDirections() {
  const saved = (await chrome.storage.local.get(WC_DIRECTIONS))[WC_DIRECTIONS];
  directionMemory = new Map([...directionMemory, ...(saved || [])]);
  return directionMemory;
}

async function prepareWordDirections(items, useModel, archive = []) {
  const dirs = new Map();
  W.checkingDirs = null;
  const valid = v => v === '保留' || WC_DIRS.includes(v);
  const missing = (words, cache) => words.filter(w => {
    const value = cache.get(wordDirKey(w));
    if (!valid(value)) return true;
    dirs.set(wordDirKey(w), value === '保留' ? w.dir : value);
    return false;
  });
  const pending = [];
  for (const w of items.concat(archive)) {
    if (w.dir !== 'AI') continue;
    const dir = wordDirectionRule(w);
    if (dir) dirs.set(wordDirKey(w), dir);
    else if (w.kw.length <= 120 && (w.desc || '').length <= 600) pending.push(w);
  }
  // 首屏只等本地缓存，读取期间继续展示上次的结果。
  let todo = [];
  if (pending.length) {
    try {
      todo = missing(pending, await readWordDirections());
    } catch (e) {
      missing(pending, directionMemory);
      console.warn('找词方向缓存读取失败，本次沿用内存中的判断', e.message);
    }
  }
  if (archive.length) {
    const active = new Set(items);
    todo = todo.filter(w => active.has(w));
  }
  W.dirs = dirs;
  todo = todo.filter(w => !w.groups?.length || w.groups.some(g => ['长期大词', '二次爆火'].includes(g)));
  if (!useModel || !todo.length) return;
  W.checkingDirs = navigator.locks.request(WC_DIRECTIONS, async () => {
    if (W.dirs !== dirs) return;
    // 拿到锁时其他窗口可能刚写入新结果，重新去重后再请求。
    const cache = await readWordDirections();
    const queue = missing(todo, cache);
    const refresh = () => {
      if (W.dirs === dirs && S.view === 'words' && view.querySelector('#wlist')) renderWordList();
    };
    if (queue.length < todo.length) refresh();
    while (W.dirs === dirs && queue.length) {
      const batch = queue.splice(0, 20);
      const r = await api('/webcafe/directions', {items: batch.map(w => ({kw: w.kw, desc: w.desc || ''}))});
      if (r.disabled) return;
      if (!Array.isArray(r.results) || r.results.length !== batch.length || !r.results.every(valid))
        throw new Error(r.error || '方向返回格式错误');
      batch.forEach((w,i) => {
        const key = wordDirKey(w);
        cache.set(key, r.results[i]);
        directionMemory.set(key, r.results[i]);
        dirs.set(key, r.results[i] === '保留' ? w.dir : r.results[i]);
      });
      refresh();
      // 缓存超限时，优先淘汰不在本次词表中的旧记录。
      const maxBytes = 4 * 1024 * 1024;
      const entries = [...cache];
      let bytes = new Blob([JSON.stringify(entries)]).size;
      let skip = 0;
      if (entries.length > 10000 || bytes > maxBytes) {
        const active = new Set(pending.map(wordDirKey));
        entries.sort(([a], [b]) => Number(active.has(a)) - Number(active.has(b)));
        while (entries.length - skip > 10000 || bytes > maxBytes) {
          const entry = entries[skip++];
          if (!active.has(entry[0])) cache.delete(entry[0]);
          bytes -= new Blob([JSON.stringify(entry)]).size + 1;
        }
      }
      try {
        // 与纠正结果一起写版本。侧栏在整批完成前关闭，下次仍能补传。
        const changed = batch.some((w,i) => r.results[i] !== '保留' && r.results[i] !== w.dir);
        const revision = changed ? crypto.randomUUID() : null;
        await chrome.storage.local.set({[WC_DIRECTIONS]: entries.slice(skip), ...(changed ? {[WC_DIR_REV]: revision} : {})});
        if (changed && W.dirs === dirs) W.directionRevision = revision;
      } catch (e) {
        console.warn('方向未能持久保存，本次侧栏仍可复用', e.message);
      }
    }
  }).catch(e => console.warn('找词方向未全部复核，未判定词沿用原方向', e.message))
    .then(() => todo.some(w => (dirs.get(wordDirKey(w)) || w.dir) !== w.dir))
    .finally(() => { if (W.dirs === dirs) W.checkingDirs = null; });
}

const WC_MARKS = 'webcafe-marks-v1';
let wordHistory = new Map(), wordMarks = new Map(), wordArchive = [];
function useWordCache(c) {
  wordHistory = new Map(c.history);
  wordArchive = c.archive || [];
  // 原站方向、收藏和界面筛选均不限制新词初筛。无变化时保留旧的「上次变动」筛选。
  W.screened = wordFocus.screen(c.items.concat(wordArchive), c.addedKeys);
  W.signalRev=c.signalRev;
  W.signalCounts = {appearDate:0,burstDate:0,curve:0};
  for (const w of c.items) {
    for (const key of ['appearDate','burstDate']) if (w.signal?.[key]) W.signalCounts[key]++;
    if (w.signal?.spark?.length>=9) W.signalCounts.curve++;
  }
  Object.assign(W, { status: 'done', items: c.items, meta: c.meta, at: c.at, seed: isWordSample(c), bundled: !!c.bundled,
    previous: c.previous || null, comparable: c.comparable, checkedAt: c.checkedAt || c.at,
    fullAt: c.fullAt || c.at, batch: c.batch, lastDelta: c.lastDelta, addedKeys:c.addedKeys });
}
function wordCoverage() {
  const labels = Object.entries(W.meta || {}).filter(([key]) => WC_LABELS[key]);
  return (W.bundled ? '预置词库 · ' : '') + labels.map(([key,v]) => WC_LABELS[key] + ' ' + v.found).join(' · ') || '旧缓存';
}
function wordGrowth(w) {
  if (w.gpts==null) return null;
  const points=wordHistory.get(w.kw)?.points || [];
  const time=w.fieldAt?.gpts ?? w.observedAt ?? w.sourceAt ?? points.findLast(p=>p[1]===w.gpts)?.[0];
  const prev=points.findLast(p=>p[0]<time)?.[1];
  return prev>0 ? (w.gpts/prev-1)*100 : null;
}

function wordDirection(w) {
  return w.dir === 'AI' ? W.dirs?.get(wordDirKey(w)) || w.dir : w.dir;
}
function wordSnapshot() {
  const row = (w, archived) => ({ ...w, archived, rawDir: w.dir, dir: wordDirection(w),
    day: '', points: w.gpts==null ? [] : [[W.fullAt || W.at,w.gpts]], ...wordHistory.get(w.kw) });
  return { at: W.at, coverage: wordCoverage(),
    items: W.items.map(w => row(w, false)).concat(wordArchive.map(w => row(w, true))) };
}
function wordNotice(text) {
  W.notice = text;
  const el = view.querySelector('#wnotice');
  if (el) el.textContent = text;
}
function volumeNotice(text) {
  W.volumeNotice = text;
  const el = view.querySelector('#wvolume');
  if (el) el.textContent = text;
}
function applyWordVolumes(data) {
  if (data.volumeError) volumeNotice(data.volumeError);
  if (wordFocus.supplement(data) && view.querySelector('#wlist')) renderWordList();
}
// 只由成功的拉取触发，等本机镜像同步完成再提交。付费请求不占用收藏锁。
async function fillNewVolumes(at, keys) {
  volumeNotice('正在查询新词月量…');
  try {
    const data = await api('/webcafe/new-volumes',{at,keys,volumeRevision:wordFocus.volumeRevision});
    if (at!==W.at) return;
    applyWordVolumes(data);
    volumeNotice(data.error || (data.queried ?
      `月量补查 ${data.queried} 个，查到 ${data.known} 个 · $${data.cost}` : ''));
  } catch {
    if (at===W.at) volumeNotice('月量回执未收到，请核对账单。');
  }
}
// 收藏与忽略单独落盘。断开本机服务时只排队改动过的词，不用整份旧标记覆盖网页操作。
function syncWordMarks(change, updateDirections = false) {
  return navigator.locks.request(WC_MARKS, async () => {
    const saved = (await chrome.storage.local.get(WC_MARKS))[WC_MARKS] || {};
    const pending = new Map(saved.pending);
    let marks = new Map(saved.marks), versions = new Map(saved.versions);
    let syncedRevision = saved.syncedRevision;
    let directionAt = Math.max(saved.directionAt || 0, updateDirections ? W.at : 0);
    const save = () => chrome.storage.local.set({ [WC_MARKS]: { marks: [...marks], pending: [...pending], versions: [...versions], directionAt, syncedRevision } });
    const apply = () => {
      const changed = wordMarks.size !== marks.size || [...marks].some(([k,v]) => wordMarks.get(k) !== v);
      wordMarks = marks;
      if (changed && view.querySelector('#wlist')) renderWordList();
    };
    if (change) {
      const [kw, next] = change;
      if (next) marks.set(kw, next);
      else marks.delete(kw);
      const prior = pending.get(kw);
      const after = prior ? [...(prior.after || []), prior.id] : [];
      pending.set(kw, {mark: next, id: crypto.randomUUID(), version: versions.get(kw) ?? 0, after});
    }
    if (change || updateDirections) await save();
    apply();
    if (!W.at || W.seed) return;
    let state, volumeState;
    try {
      state = await api('/webcafe/state', {volumeRevision:wordFocus.volumeRevision});
      if (!Number.isFinite(state?.at)) throw new Error('服务版本过旧');
      volumeState = state.volumeState;
      applyWordVolumes(state);
      const revision = W.signalRev ? W.signalRev+'|'+(W.directionRevision || '') : W.directionRevision;
      const corrected = revision && revision !== syncedRevision;
      if (state.at < W.at || ((corrected || directionAt === W.at) && state.at === W.at && W.dirs)) {
        const snapshot = wordSnapshot();
        state = await api('/webcafe/sync', snapshot);
        if (state.at === snapshot.at) syncedRevision = revision;
        if (state.at >= directionAt) directionAt = 0;
      } else if (state.at > directionAt) directionAt = 0;
      if (pending.size) {
        // 同一批原子保存。响应丢失后用原操作编号重试，避免覆盖网页后续操作。
        state = await api('/webcafe/mark', {changes: [...pending].map(([kw, op]) => ({kw, ...op}))});
        for (const kw of state.accepted) pending.delete(kw);
      }
    } catch (e) {
      wordNotice('仅本机插件保存，网页待同步 · ' + e.message);
      return;
    }
    marks = new Map(Object.entries(state.marks));
    for (const [kw, op] of pending) {
      if (op.mark) marks.set(kw, op.mark);
      else marks.delete(kw);
    }
    versions = new Map(Object.entries(state.versions || {}));
    if (syncedRevision !== saved.syncedRevision || saved.directionAt || updateDirections || saved.pending?.length || change || JSON.stringify(saved.marks || []) !== JSON.stringify([...marks]) ||
        JSON.stringify(saved.versions || []) !== JSON.stringify([...versions])) await save();
    apply();
    const notices = [];
    if (state.conflicts?.length) notices.push('其他窗口已更新，保留最新标记，请核对 ' + state.conflicts.slice(0,3).join('、'));
    if (pending.size) notices.push(`有 ${pending.size} 个词尚未入库，标记已保存在插件`);
    wordNotice(notices.join(' · '));
    return {at:state.at,volumeState};
  }).catch(e => wordNotice('标记读写失败 · ' + e.message));
}
async function prepareLibrary(useModel = true, newKeys = []) {
  W.directionRevision = (await chrome.storage.local.get(WC_DIR_REV).catch(e => {
    console.warn('读取方向版本失败', e.message);
    return {};
  }))[WC_DIR_REV];
  await prepareWordDirections(W.items, useModel, wordArchive);
  const at = W.at;
  const checking = W.checkingDirs;
  if (checking) checking.then(changed => { if (changed && W.at === at) syncWordMarks(null, true); });
  const local = (await chrome.storage.local.get(WC_MARKS).catch(e => {
    wordNotice('读取标记失败 · ' + e.message);
    return {};
  }))[WC_MARKS];
  wordMarks = new Map(local?.marks);
  syncWordMarks().then(result=>{
    if (!newKeys.length || W.at!==at || !result || result.at!==at) return;
    if (result.volumeState==='ready') void fillNewVolumes(at,newKeys);
    else if (result.volumeState==='missing') volumeNotice('请在设置中补全 DataForSEO 账号。');
  });
}

async function loadWords({ force = false, full = false } = {}) {
  if (W.status === 'loading' || W.refreshing) return;
  if (!W.items.length) {
    W.status = 'loading';
    try {
      const c = await readWords();
      if (c) useWordCache(c);
    } catch (e) {
      Object.assign(W, { status: 'error', err: new Error('无法读取本机词表：' + e.message) });
      return render();
    }
  }
  if (!force) {
    if (!W.items.length || W.seed) W.status = 'empty';
    else await prepareLibrary(false);
    return render();
  }
  if (W.items.length && !W.dirs) await prepareWordDirections(W.items, false, wordArchive);
  // 手上有词就边看边在后台更新，更新失败也照样用这份；一个词都没有才显示「正在拉取」
  if (W.items.length) Object.assign(W, { refreshing: true, err: null });
  else Object.assign(W, { status: 'loading', err: null });
  render();
  let newKeys = [];
  try {
    const collect = async () => {
      const startedAt = performance.timeOrigin + performance.now();
      const base = await readWords();
      const r = await fetchWebcafe(full, base);
      if (!r?.delta && !r?.items?.length) throw new Error('web.cafe 没有返回关键词，请打开关键词页确认数据可见后重试');
      const next = r.delta ? await saveWordChanges(r,base,startedAt) :
        await saveWords(mergeWords(r.items), r.meta, startedAt);
      // 与本次实际读取的基线比较。另一个侧栏可能已经入库，不能按当前画面判断。
      if (next.startedAt===startedAt) {
        const norm = key=>key.trim().toLowerCase();
        const known = new Set([...(base?.items||[]),...(base?.archive||[])].map(w=>norm(w.kw)));
        for (const [key] of base?.history||[]) known.add(norm(key));
        newKeys = next.items.filter(w=>!known.has(norm(w.kw))).map(w=>w.kw);
      }
      return next;
    };
    const next = await navigator.locks.request('wc-audit-v1', {ifAvailable:true}, async lock => {
      if (!lock) throw new Error('另一窗口正在更新词表');
      return collect();
    });
    W.volumeNotice = '';
    useWordCache(next);
    W.page = 1;
    scrollTop('words');
  } catch (e) {
    if (W.items.length) W.err = e;
    else Object.assign(W, { status: 'error', err: e });
  }
  if (W.items.length) await prepareLibrary(true,newKeys);
  W.progress = '';
  W.refreshing = false;
  render();
}

const fmtTime = (ms) => { const d = new Date(ms); return `${d.toLocaleDateString('sv').slice(5)} ${d.toTimeString().slice(0, 5)}`; };
const fmtGpts = (v) => (v == null ? '' : v >= 100 ? `${Math.round(v)}×` : `${v >= 1 ? v.toFixed(1) : v.toFixed(3)}×`);

// 每行的数字只受其他条件影响，切换同一行时可预览命中数量。
function wordResults() {
  const q = W.q.trim().toLowerCase();
  const filter = WordSignals.compile(W);
  const needPoints = W.shape!=='all' || (W.metric==='growth' && W.fresh);
  const previous = W.previous && new Set(W.previous.keys);
  const day = today();
  const addedKeys = W.addedKeys && new Set(W.addedKeys);
  const isAdded = w => addedKeys ? addedKeys.has(w.kw) : !!previous && !previous.has(w.kw) && (!wordHistory.size || wordHistory.get(w.kw)?.points.at(-1)?.[0] === W.at) &&
    (!W.comparable || w.groups.some(g => W.comparable.includes(g)));
  const counts = Object.fromEntries(Object.keys(WC_FILTERS).map(k => [k, { all: 0 }]));
  let recommended = 0, added = 0;
  const quick = { all: 0, today: 0, favorite: 0, ignored: 0, archive: 0 };
  const focus = wordFocus.index.compile(W);
  const countOnce = (w,scope) => W.medium!=='either' || focus.first(w,scope);
  const shown = [...W.items, ...wordArchive].filter((w, i) => {
    const archived = i >= W.items.length;
    const mark = wordMarks.get(w.kw);
    const active = !archived && mark !== 'ignored';
    const recent = active && wordHistory.get(w.kw)?.day === day;
    if (q && ![w.kw, w.desc, w.verdict, ...w.tags].some(s => s?.toLowerCase().includes(q))) return false;
    if (!filter.matches(needPoints ? {signal:w.signal,gpts:w.gpts,points:wordHistory.get(w.kw)?.points} : w,
        W.metric==='growth' ? wordGrowth(w) : null)) return false;
    const values = { dir: [wordDirection(w)], group: w.groups,
      verdict: [!w.verdict || w.verdict === '还没判断' ? '未判断' : w.verdict] };
    for (const key of ['type', 'trend']) {
      const tags = WC_FILTERS[key][1].filter(t => w.tags.includes(t));
      values[key] = tags.length ? tags : ['未标注'];
    }
    const rec = w.tags.includes('推荐过'), fresh = isAdded(w);
    const misses = Object.keys(counts).filter(k => W[k] !== 'all' && !values[k].includes(W[k]));
    const inQuick = W.quick === 'today' ? recent : W.quick === 'all' ? active :
      W.quick === 'archive' ? archived && mark !== 'ignored' : mark === W.quick;
    const inFilters = !misses.length && (!W.added || fresh) && (!W.recommended || rec);
    if (!focus.matches(w,inQuick && inFilters)) return false;
    if (inFilters) {
      if (active && countOnce(w,'all')) quick.all++;
      if (recent && countOnce(w,'today')) quick.today++;
      if (mark && countOnce(w,mark)) quick[mark]++;
      if (archived && mark !== 'ignored' && countOnce(w,'archive')) quick.archive++;
    }
    if (!inQuick) return false;
    if (!misses.length) {
      if (rec && (!W.added || fresh) && countOnce(w,'recommended')) recommended++;
      if (fresh && (!W.recommended || rec) && countOnce(w,'added')) added++;
    }
    if ((W.added && !fresh) || (W.recommended && !rec) || misses.length > 1) return false;
    for (const k of misses.length ? misses : Object.keys(counts)) {
      if (countOnce(w,k)) counts[k].all++;
      for (const v of values[k]) {
        if (countOnce(w,k+'-'+v)) counts[k][v] = (counts[k][v] || 0) + 1;
      }
    }
    return !misses.length && countOnce(w,'shown');
  });
  const value = W.sort === 'growth' ? wordGrowth : W.sort==='heat' ? w => w.gpts : w => WordSignals.number(w,W.sort);
  if (W.sort==='relevance' || W.sort==='volume') shown.sort(wordFocus.index.compare(W.sort,W.ascending));
  else shown.sort((a,b) => {
    const x = value(a), y = value(b);
    return x == null || y == null ? Number(x == null) - Number(y == null) : W.ascending ? x - y : y - x;
  });
  return { shown, counts, recommended, added, isAdded, quick, focus, error:filter.error || focus.error };
}

function wordFilters({ counts, recommended, added, quick }) {
  const row = key => {
    const [name, options] = WC_FILTERS[key];
    const buttons = ['all', ...options].map(v => {
      const n = counts[key][v] || 0;
      if (v === '不值得做' && !n && W[key] !== v) return '';
      return `<button type="button" class="fbtn" data-act="w-${key}" data-f="${v}" aria-pressed="${W[key] === v}">${v === 'all' ? '全部' : v} <span>${n}</span></button>`;
    });
    return `<div class="frow"><span class="lbl">${name}</span><div class="chips" role="group" aria-label="${name}">${buttons.join('')}</div></div>`;
  };
  const check = (key, text, disabled = false) => `<label><input type="checkbox" data-act="w-${key}"${W[key] ? ' checked' : ''}${disabled ? ' disabled' : ''}>${text}</label>`;
  const shortcut = (k,label) => `<button type="button" class="fbtn" data-act="w-quick" data-f="${k}" aria-pressed="${W.quick === k}">${label} <span>${quick[k]}</span></button>`;
  const filters = [W.type,W.trend,W.verdict,W.group,W.recommended && '推荐过',W.added && '上次变动新增',W.quick === 'archive' && '历史'].filter(v => v && v !== 'all');
  return `<div class="chips" aria-label="快捷筛选">${shortcut('all','全部')}${shortcut('today','本机今日新增')}${shortcut('favorite','收藏')}${shortcut('ignored','已忽略')}</div>
    ${row('dir')}
    <details${(view.querySelector('#wfilters details')?.open ?? W.more) ? ' open' : ''}>
      <summary>更多筛选${filters.length ? ' · ' + filters.join(' · ') : ''}</summary>
      ${['type', 'trend', 'verdict', 'group'].map(row).join('')}
    <div class="word-checks">${check('recommended', '只看推荐过 ' + recommended)}
      ${check('added', W.previous ? '上次变动新增 ' + added : '新增（未比较）', !W.previous)}
      <button type="button" class="linkbtn" data-act="w-reset">重置</button>
    </div>
    <div class="word-checks">${shortcut('archive','历史')}<span>${esc(wordCoverage())}</span>
      <button type="button" data-act="w-audit"${W.refreshing ? ' disabled' : ''} title="另核对全部可选和不值得做，耗时较长，请保持侧栏打开">全库核对</button>
    </div>
    </details>`;
}

// 灰字只放标签和判断（方向、分组上面有筛选）；每段不在中间断行
const metaLine = (parts) => parts.filter(Boolean).map((p) => `<span>${p}</span>`).join('');

function wordSignalsPanel() {
  const select = (field,label,options) => `<select aria-label="${label}" data-signal="${field}">${Object.entries(options)
    .map(([v,text])=>`<option value="${v}"${W[field]===v?' selected':''}>${text}</option>`).join('')}</select>`;
  const input = (field,label,type='number') => `<input type="${type}" data-signal="${field}" value="${esc(W[field])}" aria-label="${label}" placeholder="${label}"${type==='number'?' step="any"':''}>`;
  const dates = {appearDate:'首次出现',burstDate:'爆发日'};
  const ranges = {all:'全部日期',today:'今天',7:'近 7 天',30:'近 30 天',90:'近 90 天',custom:'自定义',unknown:'日期未知'};
  const movement = {all:'全部变化',rise:'上涨',fall:'下降',flat:'持平',...(W.metric==='week'?{zero:'从 0 起量'}:{}),unknown:'变化未知'};
  const extra = W.minHeat || W.minChange || W.maxChange;
  const sort = (key,text) => `<button type="button" class="linkbtn" data-act="w-order" data-order="${key}">${text} ${W.sort!==key?'↕':W.ascending?'↑':'↓'}</button>`;
  const counts = W.signalCounts;
  return `<section class="word-signals" aria-label="日期和趋势">
    <div class="ws-presets">${Object.entries(WordSignals.presetNames).map(([k,t]) =>
      `<button type="button" class="linkbtn" data-act="w-preset" data-preset="${k}" title="使用近 7 天采样，替换当前日期和趋势条件。再点一次取消">${t}</button>`).join('')}</div>
    <div class="ws-fields"><span title="Web.Cafe 标注，按北京时间筛选">Trends</span>
      ${select('dateField','Google Trends 日期类型',dates)}${select('range','日期范围（北京时间）',ranges)}
      ${sort(W.dateField,'日期')}</div>
    ${W.range==='custom' ? `<div class="ws-fields">${input('from','开始日期','date')}至${input('to','结束日期','date')}</div>`:''}
    <div class="ws-fields">${select('shape','多点走势',WordSignals.shapes)}
      ${select('metric','变化指标',{week:'自身近 7 天',growth:'本机较上次'})}${select('change','变化方向',movement)}</div>
    <div class="ws-fields ws-more">
      <button class="linkbtn" type="button" data-act="w-advanced" aria-expanded="${!!W.advanced}">${W.advanced?'收起数值':'数值筛选'}${extra?' · 已用':''}</button>
      <label><input type="checkbox" data-signal="fresh"${W.fresh?' checked':''}>近 7 天采样</label>
      ${sort(W.metric,W.metric==='week'?'周涨跌':'本机涨跌')}
      <button type="button" class="linkbtn" data-act="w-clear-signals" title="清除日期和趋势条件">清除趋势</button>
    </div>
    ${W.advanced ? `<div class="ws-fields">${['unknown','zero'].includes(W.change)?'':input('minChange','最低涨跌')+'% 至'+input('maxChange','最高涨跌')+'%'}
      热度 ≥ ${input('minHeat','最低倍数')}×</div>
      <div>跌幅填负数。全表有首次出现日 ${counts.appearDate} 个，爆发日 ${counts.burstDate} 个，词内曲线 ${counts.curve} 个。日期按北京时间筛选，缺失值不算 0。</div>`:''}
    <div role="alert" id="ws-error"></div></section>`;
}

function wordSignalLine(w,points) {
  const p=WordSignals.pattern({signal:w.signal,points});
  const first=WordSignals.date(w,'appearDate'), burst=WordSignals.date(w,'burstDate');
  const week=WordSignals.weekText(w), sampled=WordSignals.asOf(w);
  const parts = [first && '出现 '+first,burst && '爆发 '+burst,week!=='—' && '自身近 7 天 '+week];
  if (first && burst && burst<first) parts.push('<strong>来源日期顺序异常</strong>');
  if (p.key==='unknown' && !parts.some(Boolean))
    return '<div class="ws-summary">日期未知 · 走势样本不足</div>';
  const peak=Math.max(...p.values);
  const chart=p.key==='unknown'?'':`<svg viewBox="0 0 72 20" width="72" height="20" aria-hidden="true"><polyline fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" points="${p.values.map((x,i)=>(1+i*70/(p.values.length-1)).toFixed(1)+','+(18-16*x/peak).toFixed(1)).join(' ')}"/></svg>`;
  const at = p.asOf || sampled;
  const differentWeek = week!=='—' && at!==sampled;
  return `<details class="ws-summary" data-shape="${p.key}">
    <summary title="${esc(p.reason)}"><b>${p.label}</b> ${chart} ${parts.filter(Boolean).map(t=>'<span>'+t+'</span>').join(' ')}
      ${at ? '<span>'+(differentWeek?'曲线 ':'采样 ')+at+'</span>' : ''}
      ${differentWeek ? '<span>周涨跌 '+sampled+'</span>' : ''}</summary>
    <div>${esc(p.reason)}${p.key==='unknown'?'':'<br>'+p.values.map(x=>Number(x.toPrecision(4))).join(' → ')}
    </div>
  </details>`;
}

function wordRow(w, i, added) {
  const mark = wordMarks.get(w.kw), growth = wordGrowth(w);
  const focus = wordFocus.index.label(w);
  const points = wordHistory.get(w.kw)?.points || [];
  const heat = points.map(([t,v]) => fmtTime(t) + ' ' + (fmtGpts(v) || '—')).join('\n');
  return `<div class="hrow word"><span class="c-rank">${i + 1}</span>
    <div>${added ? '<span class="word-new">新增</span>' : ''}<a class="ext kw" href="${esc(kwUrl(w.kw))}" title="${esc(w.desc)}">${esc(w.kw)}</a></div>
    <span class="c-gpts" title="${esc(heat || '近 7 天热度相对 GPTs 倍数')}">${fmtGpts(w.gpts) || '—'}<small>${growth == null ? '—' : (growth > 0 ? '+' : '') + growth.toFixed(1) + '%'}</small></span>
    <div class="wf-row"><b title="${esc(focus.source)}">月搜 ${focus.amount}</b>${focus.period ? '<span>截至 '+esc(focus.period.slice(-7))+'</span>' : ''}${focus.tags ? `<span title="${esc(focus.reason)}">${esc(focus.tags)}</span>` : ''}</div>
    ${wordSignalLine(w,points)}
    ${w.desc ? `<div class="word-desc">${esc(w.desc)}</div>` : ''}
    <div class="tools wrap"><a class="ext trends" href="${esc(trendsUrl(w.kw))}" title="${esc(trendsTitle(w.kw))}">Trends</a>${semrushLink(w.kw)}${namesBtn(w.kw)}${competitorBtn('kw', w.kw)}${judgeTags(w.kw)}
      <button type="button" class="linkbtn" data-act="w-fav" data-kw="${esc(w.kw)}" aria-pressed="${mark === 'favorite'}">${mark === 'favorite' ? '已收藏' : '收藏'}</button>
      <button type="button" class="linkbtn" data-act="w-ignore" data-kw="${esc(w.kw)}" aria-pressed="${mark === 'ignored'}">${mark === 'ignored' ? '恢复' : '忽略'}</button>
      <span class="kwmeta">${metaLine([...w.tags.map(esc), esc(w.verdict),
      `<a class="ext" href="${esc(WEBCAFE + w.slug)}" title="在 web.cafe 看这个词的判断和 SERP">web.cafe ›</a>`])}</span></div></div>`;
}

// 保留搜索框本身，输入中文时不打断组合输入。
let wordPageResults;
function renderWordList(paging = false) {
  const beijingDay=WordSignals.day(Date.now());
  const results = paging && wordPageResults?.date===beijingDay && wordPageResults?.localDay===today() ?
    wordPageResults : (wordPageResults = {...wordResults(),date:beijingDay,localDay:today()});
  const { shown, isAdded } = results;
  const pages = Math.max(1, Math.ceil(shown.length / WC_PAGE_SIZE));
  W.page = Math.max(1, Math.min(W.page, pages));
  const start = (W.page - 1) * WC_PAGE_SIZE;
  view.querySelector('#wfilters').innerHTML = wordFilters(results);
  wordFocus.paint(results.focus);
  const preset = WordSignals.activePreset(W);
  for (const button of view.querySelectorAll('[data-act=w-preset]'))
    button.setAttribute('aria-pressed',button.dataset.preset===preset);
  view.querySelector('#ws-error').textContent = results.error;
  for (const el of view.querySelectorAll('[data-act=w-order],[data-act=w-sort],[data-act=w-growth]')) {
    const key = el.dataset.order || (el.dataset.act==='w-growth' ? 'growth' : 'heat');
    const arrow = W.sort!==key ? '↕' : W.ascending ? '↑' : '↓';
    el.textContent = el.textContent.replace(/[↕↑↓]$/,arrow);
  }
  view.querySelector('#wcount').textContent = `${shown.length} 个`;
  view.querySelector('#wpager').innerHTML = pages === 1 ? '' :
    `<button type="button" data-act="w-prev" aria-label="上一页"${W.page === 1 ? ' disabled' : ''}>‹</button>
      <select data-act="w-page" aria-label="页码">${Array.from({ length: pages }, (_, i) =>
        `<option value="${i + 1}"${W.page === i + 1 ? ' selected' : ''}>${i + 1}/${pages}</option>`).join('')}</select>
      <button type="button" data-act="w-next" aria-label="下一页"${W.page === pages ? ' disabled' : ''}>›</button>`;
  view.querySelector('#wlist').innerHTML = shown.slice(start, start + WC_PAGE_SIZE)
    .map((w, i) => wordRow(w, start + i, isAdded(w))).join('') || '<div class="empty">没有符合条件的词。</div>';
}

function changeWords(patch) {
  Object.assign(W, { page: 1 }, patch);
  scrollTop('words');
  if (Object.keys(patch).length === 1 && 'page' in patch) renderWordList(true);
  else render();
}

function renderWords(scheduleJudge) {
  W.more = view.querySelector('#wfilters details')?.open ?? W.more;
  if (W.status === 'idle') { view.innerHTML = ''; loadWords(); return; }
  if (W.status === 'empty') {
    view.innerHTML = `<div class="list"><section class="card">
      <h2>建立你的词库</h2>
      <p>先在当前 Chrome 里登录 Web.Cafe，确认可以查看新词发现服务。首次读取四个榜单，之后点「增量更新」只检查近期批次。</p>
      <div class="btns start"><a class="btn ext" href="${WEBCAFE}/keywords?tab=evergreen">打开 Web.Cafe</a>
      <button class="btn primary" type="button" data-act="w-refresh">首次拉取</button></div>
      <p>没有这个账号也能使用其他工具。<button class="linkbtn" type="button" data-act="check-setup">查看使用条件</button></p>
    </section></div>`;
    return;
  }
  if (W.status === 'loading') {
    view.innerHTML = `<div class="list"><section class="status"><div class="stat-row"><div class="stat"><span class="unit">正在拉取 <span id="wprogress">${esc(W.progress || '哥飞四榜…')}</span></span></div></div>
</section></div>`;
    return;
  }
  if (W.status === 'login' || (W.status === 'error' && !W.items.length)) {
    view.innerHTML = `<div class="list"><section class="card err"><h2>${ICON_ALERT}没从 web.cafe 拿到数据</h2>
      <p>${W.status === 'login' ? '多半是没登录，或账号没有「数据服务」权限。' : esc(W.err?.message)}请确认已登录并能看到词表，再点「重新读取」。</p>
      <div class="btns start"><a class="btn primary ext" href="${WEBCAFE}/keywords?tab=evergreen">打开 web.cafe 登录</a>
      <button class="btn" type="button" data-act="w-refresh">重新读取</button></div></section></div>`;
    return;
  }
  if (scheduleJudge && !W.bundled && !heldView && !J.off && W.items.length && W.judgeFor !== W.at) {
    const generation = J.generation, at = W.judgeFor = W.at;
    setTimeout(() => {
      if (generation !== J.generation || at !== W.judgeFor) return;
      if (heldView) W.judgeFor = undefined;
      else judgeKeywords(W.items.filter(w => w.groups.some(g => ['长期大词', '二次爆火'].includes(g))).map(({ kw }) => ({ kw })), unjudged => {
        if (unjudged.length && W.judgeFor === at) W.judgeFor = undefined;
      });
    }, 0);
  }
  view.innerHTML = `<div class="list"><section class="status"><div class="stat-row"><div class="stat"><span class="big">${W.items.length}</span><span class="unit">个基础词</span>
</div>
      <a class="ext linkbtn" href="${API}/app/words">网页版 ↗</a>
      <button class="btn" type="button" data-act="w-refresh"${W.refreshing ? ' disabled' : ''}>${W.refreshing ? '正在更新' : '增量更新'}</button></div>
    <div class="meta">Web.Cafe · ${W.bundled ? '预置词库 · ' + new Date(W.at).toLocaleDateString('sv') : fmtTime(W.checkedAt || W.at)} ${W.bundled ? '' : W.batch ? '增量检查' : '拉取'} · ${W.bundled ? '登录后可更新' : W.batch ? `本次检查新增 ${W.lastDelta?.added || 0}，更新 ${W.lastDelta?.updated || 0} · ${fmtTime(W.fullAt)} 全量基线` : W.meta?.skip ? '全库已核对' : W.meta?.game ? '四榜已核对' : '旧词表'} <span id="wprogress">${esc(W.progress || '')}</span><span id="wnotice">${esc(W.notice || '')}</span>${W.err ? ` · 更新失败：${esc(W.err.message)}` : ''}</div>
    ${W.screened?.total ? `<div class="meta" id="w-screened">${W.lastDelta?.added===0 ? '上次新增' : '已筛'} ${W.screened.total} 个${W.lastDelta?.added===0 ? '词' : '新增词'} · 生图 ${W.screened.image} · 生视频 ${W.screened.video}
      ${W.screened.either ? '<button type="button" class="linkbtn" data-act="w-creative-added">看新增创作词</button>' : ''}</div>` : ''}
    <div class="meta" id="wvolume" role="status">${esc(W.volumeNotice || '')}</div>
    <section id="word-focus" aria-label="创作方向与月搜索量"></section>
    ${wordSignalsPanel()}
    <div id="wfilters"></div>
    </section>
    <div class="sticky"><div class="toolbar"><input class="search" type="search" placeholder="搜索关键词、标签或需求说明" value="${esc(W.q)}" aria-label="搜索关键词、标签或需求说明" data-act="w-search"></div>
    <div class="colhead word-head"><span>关键词 · <span id="wcount" role="status"></span></span><span id="wpager"></span>
      <button type="button" data-act="w-sort" title="按近 7 天相对 GPTs 热度排序">热度÷GPTs ${W.sort !== 'heat' ? '↕' : W.ascending ? '↑' : '↓'}</button>
      <button type="button" data-act="w-growth" title="相对上次采到该词时的热度变化">较上次 ${W.sort !== 'growth' ? '↕' : W.ascending ? '↑' : '↓'}</button></div></div>
    <div id="wlist"></div></div>`;
  wordFocus.mount(view.querySelector('#word-focus'),W,patch=>{
    Object.assign(W,{page:1},patch);
    if (S.view==='words' && view.querySelector('#wlist')) renderWordList();
  },()=>[...W.items,...wordArchive]);
  renderWordList();
}

// ================= 找站：Stripe 结账页的引荐网站 =================
// 仅在用户选择拉取时访问引荐表，保留 30 天对比基线。
const REF_URL = `${SIM}/digitalsuite/websiteanalysis/referrals/*/999/28d?webSource=Total&selectedTab=incomingTraffic&key=checkout.stripe.com`;
const REF_CACHE = 'stripe-ref-v1';
const REF_WAIT = 60000;   // 新开的 sim 页面要等登录态和数据，表格出来可能要十几秒
const REF_PAGE_CAP = 30;  // 正常 10 页；防页数读错一直翻
const REF_TTL = 30 * 86400000;  // 满 30 天后重新拉取时使用上一份作为对比基线
const refDue = (at) => Date.now() - at >= REF_TTL;
function siteBaseline(cache) {
  if (!cache?.items?.length) return null;
  return refDue(cache.at) ? { at: cache.at, domains: cache.items.map(x => x.d) } : cache.prev || null;
}
const ignoredDomain = (d) => [...IGNORE_DOMAINS].some((x) => d === x || d.endsWith('.' + x));
const R = { status: 'idle', items: [], q: '', ind: 'all', filter: 'all', young: false, run: 0, dom: {}, reg: {} };

// 是不是就是我们要的那张表（全球、28 天、全部流量、引荐网站页签、checkout.stripe.com）
function isRefPage(url) {
  try {
    const h = new URL(url).hash;
    const q = new URLSearchParams(h.slice(h.indexOf('?') + 1));
    return isSim({ url }) && h.startsWith('#/digitalsuite/websiteanalysis/referrals/*/999/28d?') &&
      q.get('key') === 'checkout.stripe.com' && q.get('webSource') === 'Total' && q.get('selectedTab') === 'incomingTraffic';
  } catch { return false; }
}

async function refCall(tabId, name, ...args) {
  // injectImmediately：页面还在加载也马上进去（默认要等 document_idle，停止打断不了，Codex 10-12 第三轮 #3）
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId }, injectImmediately: true,
    func: (n, a) => (window.__pkRef ? window.__pkRef[n](...a) : { error: 'NOREF' }),
    args: [name, args],
  });
  if (result && result.error === 'NOREF') throw new Error('引荐页刷新或跳走了，已停止');
  return result;
}

// 翻页 / 回第 1 页：页面脚本点之前先核对地址还是这张表（用户可能刚跳走）；超时就让页面断开还在等的观察器
async function refStep(tabId, name, href) {
  const ok = await withTimeout(refCall(tabId, name, href), PAGE_TIMEOUT);
  if (ok === 'moved') throw new Error('引荐页跳到别的页面了，已停止');
  if (!ok) await refCall(tabId, 'cancel').catch(() => {});
  return ok === true;
}

// 等表格出来再读：页面还在打开时注入会失败，表格在加载时读到 loading，都隔一秒再试；这一轮被停掉就不等了
// 等一个 Promise，但这一轮被停掉或超过期限就不等了（返回 null）
async function untilDone(p, alive, ms) {
  const end = Date.now() + ms;
  let done = false;
  p.finally(() => { done = true; }).catch(() => {});
  while (!done) {
    if (!alive() || Date.now() > end) return null;
    await sleep(200);
  }
  return p;
}

async function refReady(tabId, timeout, alive = () => true) {
  const until = Date.now() + timeout;
  for (;;) {
    if (!alive()) return null;
    try {
      const s = await untilDone((async () => {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['ref.js'], injectImmediately: true });
        return refCall(tabId, 'scan');
      })(), alive, Math.max(1000, until - Date.now()));
      if (s && !s.loading) return s;
    } catch (e) {
      if (/No tab with id/.test(e.message)) throw new Error('引荐页被关掉了');
    }
    if (Date.now() > until || !alive()) return null;
    await sleep(1000);
  }
}

// 已经开着这张表就直接用（不用再等登录和加载），没有就在后台开一个
async function refTab() {
  const open = (await chrome.tabs.query({ url: 'https://sim.3ue.co/*' })).find((t) => isRefPage(t.url));
  if (open) return { tabId: open.id, made: false };
  const t = await chrome.tabs.create({ url: REF_URL, active: false });
  return { tabId: t.id, made: true };
}

const refFrom = (c) => ({ bundled: !!c.bundled, items: c.items, at: c.at, total: c.total, short: c.short || '', prev: c.prev || null });
const refCache = async () => (await chrome.storage.local.get(REF_CACHE))[REF_CACHE] || null;

// 正在跑的那一轮：{ cancelled, committing, tabId, made, touched, finished }。停止 / 新的一轮都要等旧的一轮收拾完
let refJob = null;
// 我们后台开的那页，用户切过去看过、或者在里面跳到别的页面了，就归用户了：读完不关（Codex 10-12 第二轮 #1）。
// 按标签页记，一直记到那一轮收拾完——停止后马上重拉时，旧一轮还在收拾，用户碰它也要算在旧一轮身上（第三轮 #1）
const refTabJobs = new Map();
chrome.tabs.onActivated.addListener(({ tabId }) => { const j = refTabJobs.get(tabId); if (j) j.touched = true; });
chrome.tabs.onUpdated.addListener((tabId, info) => {
  const j = refTabJobs.get(tabId);
  if (j && info.url && !(j.isPage || isRefPage)(info.url)) j.touched = true;  // 托管站的那一轮带自己的 isPage
});

// 收拾这一轮用过的标签页：断开页面里的等待；自己开的、用户没碰过、还停在引荐页、又不在前台的才关，
// 用户开着的那页（还是这张表才）回第 1 页。侧边栏中途被关掉时这里跑不到：后台那页留着，下次拉取直接复用它。
// 停止时和这一轮自己结束时都会调，同一个标签页只收拾一次
function cleanupRefJob(job) {
  if (job.tabId == null) return Promise.resolve();
  if (job.cleanedTab !== job.tabId) {
    job.cleanedTab = job.tabId;
    const { tabId, made } = job;
    job.cleaning = (async () => {
      await withTimeout(refCall(tabId, 'cancel'), 3000).catch(() => {});
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || !isRefPage(t.url)) return;
      if (made && !job.touched && !t.active) await chrome.tabs.remove(tabId).catch(() => {});
      else if (!made) await refStep(tabId, 'first', t.url).catch(() => {});
    })().catch(() => {}).finally(() => { if (refTabJobs.get(tabId) === job) refTabJobs.delete(tabId); });
  }
  return job.cleaning;
}

async function loadRefs({ force = false } = {}) {
  if (refJob && !refJob.cancelled) return;  // 已经有一轮在跑：不开第二轮（双击、反复点页签）
  const prevJob = refJob;
  let finish;
  const job = { cancelled: false, tabId: null, made: false, touched: false, finished: new Promise((r) => { finish = r; }) };
  refJob = job;
  const alive = () => refJob === job && !job.cancelled;
  try {
    if (prevJob) await prevJob.finished;  // 被停掉的上一轮先收拾完
    if (!alive()) return;
    let cache = await refCache();
    if (!cache?.items?.length) {  // 本地还没有：用项目里带的那份，当成存着的那份（30 天从它的拉取时间算）
      const seed = await seedData('stripe-ref.json');
      if (seed?.items?.length) {
        // 另一个窗口可能已经完成拉取。预置表仅用于空缓存，不能覆盖新结果。
        cache = await navigator.locks.request(REF_CACHE, async () => {
          const latest = await refCache();
          if (latest?.items?.length) return latest;
          const initial = { ...seed, bundled:true };
          await chrome.storage.local.set({ [REF_CACHE]: initial });
          return initial;
        });
      }
    }
    if (!alive()) return;
    const has = !!cache?.items?.length;
    if (has) Object.assign(R, refFrom(cache));
    if (!force) { R.status = has ? 'done' : 'empty'; return; }
    // 对比的基线：存着的那份满 30 天了就拿它当上一份；没满 30 天时手动重拉，基线还是原来那份，节奏不乱
    const prev = siteBaseline(cache);
    Object.assign(R, { status: 'loading', stopping: false, err: null, page: 0, pages: 0, got: 0, made: false });
    render();
    const t = await refTab();
    Object.assign(job, t);
    refTabJobs.set(t.tabId, job);
    if (!alive()) return;
    R.made = t.made;
    render();
    const tabId = t.tabId;
    // 每次读表都核对还是不是这张表：用户开着的那页可能中途跳到别的域名
    const read = async (timeout) => {
      const s = await refReady(tabId, timeout, alive);
      if (s && !isRefPage(s.href)) throw new Error('引荐页跳到别的页面了，已停止');
      return s;
    };
    // 页码框在新一页画出来时会先显示 1、过一会儿才变成真页码：
    // 等到页码框显示第 page 页、且连着两次读到同一张表，这一页才算定下来
    const settle = async (page) => {
      const until = Date.now() + PAGE_TIMEOUT;
      let last = null;
      for (;;) {
        if (!alive()) return null;
        const s = await read(Math.max(1000, until - Date.now()));
        if (!alive()) return null;
        if (s && s.cur === page && last && last.cur === page && last.rows[0]?.d === s.rows[0]?.d) return s;
        if (Date.now() > until) throw new Error(`页码对不上：应在第 ${page} 页，表上是第 ${s?.cur ?? '?'} 页`);
        last = s;
        await sleep(300);
      }
    };
    let s = await read(REF_WAIT);
    if (!alive()) return;
    if (!s) throw new Error('1 分钟内没在引荐页上读到表格');
    await sleep(PAGE_GAP);
    s = await read(PAGE_TIMEOUT);
    if (!alive()) return;
    if (s && s.cur !== 1 && !await refStep(tabId, 'first', s.href)) {  // 开着的那页翻到了后面：先回第 1 页
      if (!alive()) return;
      throw new Error('回第 1 页超时');
    }
    const items = [], seen = new Set();
    let page = 1, size = 0;
    for (;;) {
      s = await settle(page);
      if (!s) return;
      size ||= s.rows.length;
      s.rows.forEach((r, i) => {
        // 保留原表各行及份额，判断首次出现和添加竞对时再归并别名。
        if (seen.has(r.d)) return;
        seen.add(r.d);
        items.push({ ...r, rank: (page - 1) * size + i + 1 });
      });
      Object.assign(R, { page, pages: s.pages, got: items.length });
      render();
      if (page >= s.pages || page >= REF_PAGE_CAP) break;
      await sleep(PAGE_GAP);
      if (!alive()) return;
      if (!await refStep(tabId, 'next', s.href)) {
        if (!alive()) return;
        throw new Error(`翻到第 ${page + 1} 页超时`);
      }
      page++;
    }
    // 表头写着一共多少个；读到的少了就照实说（多半是中途表格换了数据）
    const short = s.total && items.length < s.total ? `只读到 ${items.length} / ${s.total} 个` : '';
    const data = { items: items.filter((x) => !ignoredDomain(x.d)), at: Date.now(), total: s.total, short, prev };
    if (!alive()) return;
    // 写缓存这一下不能停（几毫秒）：开始写了，「停止」就不再生效，界面和存着的一定一致（Codex 10-12 第二轮 #5）
    job.committing = true;
    render();
    await navigator.locks.request(REF_CACHE, async () => {
      const current = await refCache();
      if (current?.at !== cache?.at) throw new Error('另一窗口已更新站点，请重开侧栏查看');
      await chrome.storage.local.set({ [REF_CACHE]: data });
    });
    Object.assign(R, refFrom(data), { status: 'done', err: null, filter: 'all' });
  } catch (e) {
    if (alive()) Object.assign(R, { status: R.items.length ? 'done' : 'error', err: e });
  } finally {
    await cleanupRefJob(job);
    if (refJob === job) refJob = null;
    finish();
    if (!job.cancelled) render();
  }
}

// 停止：这一轮作废，马上收拾标签页；等它退出后回到存着的那份。已经在写缓存了就不停（马上就写完）
async function stopRefs() {
  const job = refJob;
  if (!job || job.cancelled || job.committing) return;
  job.cancelled = true;
  R.stopping = true;
  render();
  cleanupRefJob(job);
  await job.finished;
  if (refJob) return;  // 已经开了新的一轮
  const cache = await refCache();
  if (refJob) return;
  if (cache?.items?.length) Object.assign(R, refFrom(cache), { status: 'done', err: null });
  else R.status = 'stopped';
  R.stopping = false;
  render();
}

function baselineDomains(domains) {
  return new Set(domains.map(d => ReportHost.withoutWww(normHost(d))));
}
function refIsNew(x) {
  if (!R.prev) return false;
  if (R._prevSet?.src !== R.prev) R._prevSet = {src:R.prev, set:baselineDomains(R.prev.domains)};
  return !R._prevSet.set.has(ReportHost.withoutWww(normHost(x.d)));
}

// ---------- 找站：域龄（用户 10-12 同意资深用户的建议：从在收钱的站里找新站）----------
// 复用本机服务查注册日：先一次 20 个拿本机已经查过的（秒出），再 6 路并发查没查过的。
// 主机名先归到可注册域名（app.mailerfind.com → mailerfind.com）；托管子域（*.vercel.app 之类）不查。
// R.dom：主机名 → { d: 可注册域名, hosted }；R.reg：可注册域名 → { reg, source }

const refRegOf = (x) => { const m = R.dom[x.d]; return m && !m.hosted ? R.reg[m.d] : null; };
const refYoung = (x) => { const r = refRegOf(x); return !!r?.reg && ageMonths(r.reg) < 12; };

function agePill(x) {
  const m = R.dom[x.d];
  if (!m) return '';
  if (m.hosted) return `<span class="tag" title="托管在 ${esc(m.hosted)} 上，平台的注册日没有参考价值">托管</span>`;
  const r = R.reg[m.d];
  if (!r?.reg) return '';
  return `<span class="age${ageMonths(r.reg) < 12 ? ' young' : ''}" title="${esc(m.d)} 注册于 ${esc(r.reg)}（${esc(r.source)}）">${ageText(r.reg)}</span>`;
}

// 主机名统一成服务那边的写法再比：小写、去掉末尾的点、非 ASCII 转 punycode（café.com → xn--caf-dma.com）
function normHost(h) {
  try { return new URL(`http://${String(h).trim().replace(/\.$/, '')}/`).hostname; } catch { return String(h).toLowerCase(); }
}

// 有查失败的，过一会儿再补：1 分钟、5 分钟、30 分钟，之后每小时一次（10-16：一直查不成的别每分钟整轮重来）；
// 服务没开的照旧隔一分钟试（开了马上能补上）
const REG_RETRY = [60e3, 5 * 60e3, 30 * 60e3, 60 * 60e3];
const regRetryWait = () => (R.regStatus === 'error' ? REG_RETRY[0] : REG_RETRY[Math.min(Math.max(R.regFails || 1, 1), REG_RETRY.length) - 1]);

async function lookupRefAges() {
  const items = R.items;
  // 这一份查完了就不再查；正在查的不重开；上次失败隔一会儿再试（Codex 10-12 第四轮 #6）
  // 查完的这一份：超过 3 天、而且有没查到注册日的，再问一遍（服务端的「没有」缓存也是 3 天）
  const stale = R.regFor === R.at && Date.now() - (R.regDoneAt || 0) > 3 * 86400000 && R.items.some((x) => R.dom[x.d] && !R.dom[x.d].hosted && !R.reg[R.dom[x.d].d]?.reg);
  if (!items.length || (R.regFor === R.at && !stale) || (R.regStatus === 'running' && R.regRunFor === R.at)) return;
  if (R.regErrFor === R.at && Date.now() - R.regErrAt < regRetryWait()) return;
  const at = R.at;
  const my = (R.regRun = (R.regRun || 0) + 1);
  const alive = () => my === R.regRun && R.at === at;
  Object.assign(R, { regStatus: 'running', regRunFor: at, regDone: 0, regTotal: 0, regErr: null });
  paintRefAges();
  try {
    // 服务一次最多归并 3000 个主机名：分批（第四轮 #8）
    const hosts = items.map((x) => normHost(x.d));
    const groups = [];
    for (let i = 0; i < hosts.length; i += 3000) {
      const r = await api('/normalize', { hosts: hosts.slice(i, i + 3000).map((h) => ({ h, via: 'link' })), pageHost: 'sim.3ue.co' });
      if (!alive()) return;
      groups.push(...r.items);
    }
    // 只认同站的归并结果。缺少租户信息时不能借用平台的注册日。
    const hostedOf = new Map(groups.map((g) => [g.domain, g.hosted]));
    const dom = {};
    for (const x of items) {
      const h = normHost(x.d);
      const d = ReportHost.siteKey(h);
      dom[x.d] = d && hostedOf.has(d) ? { d, hosted: hostedOf.get(d) || null } : null;
    }
    R.dom = dom;
    const look = [...new Set(Object.values(dom).filter((m) => m && !m.hosted).map((m) => m.d))];
    // 只长期留着查到的注册日；没查到的、出错的每一轮都重新问一遍（服务端自己缓存「没有」，注册局不公开的一直缓存）（第四轮 #5）
    for (const d of look) if (!R.reg[d]?.reg) delete R.reg[d];
    // 已经有注册日的不再问（用户 10-16：有数据的就不要再查了）；其余先问本机服务的缓存（不联网、秒回），
    // 这一步不算「在查」：进度只数真要联网查的那几个
    const ask = look.filter((d) => !R.reg[d]);
    Object.assign(R, { regTotal: 0, regDone: 0 });
    for (let i = 0; i < ask.length; i += 20) {
      const { results } = await api('/lookup', { domains: ask.slice(i, i + 20), cachedOnly: true });
      if (!alive()) return;
      Object.assign(R.reg, results);
    }
    const todo = ask.filter((d) => !R.reg[d]);
    R.regTotal = todo.length;
    paintRefAges(true);
    let next = 0, down = null, failed = 0;
    const worker = async () => {
      while (next < todo.length && alive() && !down) {
        const d = todo[next++];
        try {
          const { results } = await api('/lookup', { domains: [d] });
          if (!alive()) return;
          if (results[d]?.transient) failed++;  // 服务那边限流、超时：算没查成，过会儿补（第五轮 #5）
          else Object.assign(R.reg, results);
        } catch (e) {
          if (!alive()) return;  // 旧的一轮出错不许写进新的一轮（第四轮 #3）
          if (e.down) { down = e; return; }
          R.reg[d] = { reg: null, source: e.message };
          failed++;
        }
        R.regDone++;
        paintRefAges();
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (!alive()) return;
    if (down) throw down;
    // 有查失败的：这一份不算查完，过一会儿再补查那些（不然一次临时出错会挂 30 天）；连着失败就越隔越久
    Object.assign(R, failed ? { regStatus: 'done', regErrFor: at, regErrAt: Date.now(), regFails: (R.regFailsFor === at ? R.regFails || 0 : 0) + 1, regFailsFor: at }
      : { regStatus: 'done', regFor: at, regDoneAt: Date.now(), regFails: 0 });
  } catch (e) {
    if (!alive()) return;
    Object.assign(R, { regStatus: 'error', regErr: e, regErrFor: at, regErrAt: Date.now() });
  }
  paintRefAges(true);
}

// 查到一批就把列表里对应的胶囊换上（就地改，不重画整张表——重画会吞掉正好那一下的点击）；
// 最多 0.4 秒画一次。开着「1 年内注册」筛选时名单本身在变，才重画列表
let refPaintTimer = null;
function paintRefAges(now = false) {
  if (!now) { refPaintTimer ||= setTimeout(() => { refPaintTimer = null; paintRefAges(true); }, 400); return; }
  if (S.view !== 'refs' || R.status !== 'done') return;
  const young = R.items.filter(refYoung).length;
  const chip = view.querySelector('[data-act="r-young"]');
  if (chip) {
    chip.disabled = !young && R.regFor !== R.at && !R.young;
    chip.textContent = chip.disabled ? '注册日待查' : `1 年内注册 ${young}`;
  }
  const lookup = view.querySelector('[data-act="r-age"]');
  if (lookup) {
    lookup.disabled = R.regStatus === 'running' || R.regFor === R.at;
    lookup.textContent = R.regFor === R.at ? '查询完成' : R.regStatus === 'running' ? '查询中' : '联网查注册日';
  }
  const st = view.querySelector('#rregs');
  if (st) st.textContent = refRegText();
  if (R.young) return renderRefList();
  for (const el of view.querySelectorAll('#rlist .agecell')) {
    const html = agePill({ d: el.dataset.host });
    if (el.innerHTML !== html) el.innerHTML = html;
  }
}

const refRegText = () => (R.regStatus === 'running' ? (R.regTotal ? `在查注册日 ${R.regDone} / ${R.regTotal}` : '正在读取本机记录')
  : R.regStatus === 'error' ? (R.regErr?.down ? '没查注册日：本机查询服务没有响应' : `注册日没查完：${R.regErr?.message || ''}`) : '');

function refsShown() {
  const q = R.q.trim().toLowerCase();
  const matches = ReportHost.matchDomain(q);
  return R.items.filter((x) => (R.ind === 'all' || x.industry === R.ind) && (R.filter === 'all' || refIsNew(x)) && (!R.young || refYoung(x)) &&
    (!q || matches(x.d) || x.industry.toLowerCase().includes(q)));
}

// 两行信息条：第一行 名次 | 域名 + 打开 + 首次出现 | 份额；第二行 域龄（1 年内蓝底）· 行业（放不下就省略，「未知」不写）…… 全球排名
function refRow(x, no) {
  const ind = x.industry && x.industry !== '未知' ? x.industry : '';
  const rank = x.grank && x.grank !== '-' ? x.grank : '';
  return `<div class="hrow ref"><span class="c-rank" title="sim 表里第 ${esc(x.rank)} 名">${esc(no)}</span>
    <span class="dname"><a class="ext" href="${esc(domainUrl(ReportHost.withoutWww(normHost(x.d))))}" title="在 sim 看 ${esc(x.d)} 的新进关键词">${esc(x.d)}</a><a class="ext site" href="https://${esc(x.d)}/" title="打开 ${esc(x.d)}" aria-label="打开 ${esc(x.d)}">${ICON_OPEN}</a>${backlinksBtn(x.d)}${competitorBtn('domain', x.d)}${
      refIsNew(x) ? '<span class="badge new" title="上一份里没有">首次出现</span>' : ''}</span>
    <span class="c-share">${esc(x.share)}</span>
    <div class="tools refmeta"><span class="agecell" data-host="${esc(x.d)}">${agePill(x)}</span>${ind ? `<span class="ind" title="${esc(ind)}">${esc(ind)}</span>` : ''}${
      rank ? `<span class="grank" title="Similarweb 全球排名">全球 ${esc(rank)}</span>` : ''}</div></div>`;
}

function renderRefList() {
  const shown = refsShown();
  CompetitorPanel.bindBatch(view.querySelector('#rcount')?.parentElement, 'Stripe 站', shown.map(x => x.d));
  const list = view.querySelector('#rlist');
  const count = view.querySelector('#rcount');
  if (count) count.textContent = `${shown.length} 个`;
  const copy = view.querySelector('[data-act="r-copy"]');
  if (copy) { copy.textContent = `复制 ${shown.length} 个`; copy.disabled = !shown.length; }
  const no = new Map(R.items.map((x, i) => [x.d, i + 1]));
  if (list) list.innerHTML = shown.map((x) => refRow(x, no.get(x.d))).join('') || '<div class="empty">没有符合条件的站。</div>';
}

const tsvCell = (v) => { let t = String(v ?? '').replace(/[\t\r\n]+/g, ' '); if (/^[=+\-@]/.test(t)) t = "'" + t; return t; };

// 复制下面正显示的这些站（按当前筛选），粘到表格里一行一个
async function copyRefs(btn) {
  const shown = refsShown();
  const no = new Map(R.items.map((x, i) => [x.d, i + 1]));
  const lines = ['名次\t域名\t变化\t行业\t全球排名\t占 Stripe 引荐\t注册日\t域龄'];
  for (const x of shown) {
    const m = R.dom[x.d], r = refRegOf(x);
    lines.push([no.get(x.d), x.d, refIsNew(x) ? '首次出现' : '', x.industry, x.grank === '-' ? '' : x.grank, x.share,
      m?.hosted ? `托管于 ${m.hosted}` : r?.reg || '', r?.reg ? ageText(r.reg) : ''].map(tsvCell).join('\t'));
  }
  await navigator.clipboard.writeText(lines.join('\n'));
  btn.textContent = `已复制 ${shown.length} 个`;
}

const REF_ABOUT = '向 checkout.stripe.com 引荐流量的网站（不代表成交）· sim 近 28 天 · 全球';

function renderRefs() {
  if (R.status === 'idle') { view.innerHTML = ''; loadRefs(); return; }
  if (R.status === 'empty') {
    view.innerHTML = `<div class="list"><section class="card"><h2>找出向 Stripe 引荐访客的网站</h2>
      <p>请先登录 sim.3ue.co，确保能查看引荐表。点击后会打开表格，逐页读取近 28 天的数据并查询域名注册日。</p>
      <button class="btn primary" type="button" data-act="r-refresh">拉取引荐网站</button></section></div>`;
    return;
  }
  if (R.status === 'done' && !R.bundled && (R.regFor !== R.at || Date.now() - (R.regDoneAt || 0) > 3 * 86400000)) setTimeout(() => lookupRefAges(), 0);
  const top = '<div class="list">';
  if (R.status === 'stopped') {
    view.innerHTML = `${top}<section class="card"><h2>已停止</h2><p>还没有存下来的 Stripe 引荐网站。</p>
      <button class="btn primary big" type="button" data-act="r-refresh">重新拉取</button></section></div>`;
    return;
  }
  if (R.status === 'error') {
    view.innerHTML = `${top}<section class="card err"><h2>${ICON_ALERT}没读到 Stripe 引荐网站</h2>
      <p>${esc(R.err?.message)}。先打开引荐页，看得到表格后再点「重新读取」。</p>
      <div class="btns start"><a class="btn primary ext" href="${esc(REF_URL)}">打开引荐页</a>
      <button class="btn" type="button" data-act="r-refresh">重新读取</button></div></section></div>`;
    return;
  }
  let html = top;
  if (R.status === 'loading') {
    const pct = R.pages ? Math.round((R.page / R.pages) * 100) : 0;
    const where = R.stopping ? '正在停止…' : R.page ? `第 ${R.page} / ${R.pages} 页`
      : R.made ? '在后台开了一个 sim 引荐页，等表格出来…' : '等引荐页上的表格出来…';
    html += `<section class="status"><div class="stat-row"><div class="stat"><span class="big">${R.got}</span><span class="unit">个站</span></div>
      <button class="btn" type="button" data-act="r-stop"${R.stopping || refJob?.committing ? ' disabled' : ''}>${R.stopping ? '正在停止' : refJob?.committing ? '正在保存' : '停止'}</button></div>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <div class="meta">${where}</div></section>`;
    if (!R.items.length) { view.innerHTML = html + '</div>'; return; }
  }
  const inds = new Map();
  for (const x of R.items) if (x.industry) inds.set(x.industry, (inds.get(x.industry) || 0) + 1);
  if (R.ind !== 'all' && !inds.has(R.ind)) R.ind = 'all';
  const opts = ['<option value="all">全部行业</option>',
    ...[...inds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `<option value="${esc(k)}"${R.ind === k ? ' selected' : ''}>${esc(k)} ${n}</option>`)].join('');
  const waitingForAge = R.regFor !== R.at && !R.young && !R.items.some(refYoung);
  const newN = R.prev ? R.items.filter(refIsNew).length : 0;
  const chip = (k, label, n) => `<button class="fbtn" type="button" data-act="r-filter" data-f="${k}" aria-pressed="${R.filter === k}"${n || k === 'all' ? '' : ' disabled'}>${label} ${n}</button>`;
  const md = (t) => new Date(t).toLocaleDateString('sv').slice(5);
  if (R.status !== 'loading') {
    html += `<section class="status"><div class="stat-row"><div class="stat"><span class="big">${R.items.length}</span><span class="unit">个站</span></div>
        <span class="btns"><button class="btn" type="button" data-act="r-copy" title="复制下面正显示的这些站（按当前筛选），粘到表格里一行一个">复制</button>
        <button class="btn" type="button" data-act="r-refresh" title="从引荐表重新采集">重新拉取</button></span></div>
      <div class="meta" title="${esc(REF_ABOUT)}">Stripe 引荐 · ${R.bundled ? '预置站点 · ' + new Date(R.at).toLocaleDateString('sv') : md(R.at) + ' 拉取'} · ${refDue(R.at) ? '已满 30 天，可重新拉取' : '手动更新'}${R.prev ? ` · 比 ${md(R.prev.at)}` : ''}${R.short ? ` · ${esc(R.short)}` : ''}${R.err ? ` · 更新失败：${esc(R.err.message)}` : ''}</div>
      <div class="chips">${R.prev ? chip('all', '全部', R.items.length) + chip('new', '首次出现', newN) : ''}<button class="fbtn" type="button" data-act="r-young" aria-pressed="${!!R.young}" title="仅统计有注册日记录的域名"${waitingForAge ? ' disabled' : ''}>${waitingForAge ? '注册日待查' : '1 年内注册 ' + R.items.filter(refYoung).length}</button>
        ${R.bundled && R.regFor !== R.at ? `<button class="fbtn" type="button" data-act="r-age"${R.regStatus==='running'?' disabled':''}>联网查注册日</button>` : ''}
        <span id="rregs" class="meta">${esc(refRegText())}</span></div>
      </section>`;
  }
  html += `<div class="sticky ref-sticky"><div class="toolbar two"><input class="search" type="search" placeholder="搜域名或行业" value="${esc(R.q)}" aria-label="搜域名或行业" data-act="r-search">
      <select class="sel" data-act="r-ind" aria-label="按行业筛选">${opts}</select></div>
    <div class="colhead ref"><span class="c-rank">#</span><span class="c-kw">网站 · <span id="rcount"></span></span><span class="c-share" title="占 checkout.stripe.com 引荐流量的份额">占引荐</span></div></div>
    <div id="rlist"></div></div>`;
  view.innerHTML = html;
  renderRefList();
}

// ================= 托管站：托管平台（vercel.app 等）上新出现、已经在拿搜索流量的子域名 =================
// 仅在手动拉取时读取近 28 天自然搜索新页面，按子域名合并。每个平台独立保存。

const HOST_PLATFORMS = ['vercel.app', 'github.io', 'netlify.app', 'pages.dev', 'lovable.app', 'onrender.com', 'replit.app'];  // 10-17 都在 sim 上核过有表
const HOST_PAGES = 3;
const landUrl = (p) => `${SIM}/organicsearch/pageAnalysis/landing-pages-v2/*/999/28d?key=${encodeURIComponent(p)}` +
  `&pageFilter=${encodeURIComponent(JSON.stringify([{ url: p, searchType: 'domain' }]))}&webSource=Total&Change=New&selectedPageTab=Organic`;
// 是不是这个平台的那张表（着陆页、近 28 天、全球、自然、新点击量）
function isLandPage(url, p) {
  try {
    const h = new URL(url).hash;
    const q = new URLSearchParams(h.slice(h.indexOf('?') + 1));
    if (!isSim({ url }) || !h.startsWith('#/organicsearch/pageAnalysis/landing-pages-v2/*/999/28d?') ||
        q.size !== 5 || q.get('key') !== p || q.get('Change') !== 'New' ||
        q.get('selectedPageTab') !== 'Organic' || q.get('webSource') !== 'Total') return false;
    const filters = JSON.parse(q.get('pageFilter'));
    return Array.isArray(filters) && filters.length === 1 && filters[0]?.url === p &&
      filters[0].searchType === 'domain' && Object.keys(filters[0]).length === 2;
  } catch { return false; }
}
const T = { status: 'idle', platform: null, view: null, filter: 'all', q: '', seq: 0 };

async function landCall(tabId, name, ...args) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId }, injectImmediately: true,
    func: (n, a) => (window.__pkLand ? window.__pkLand[n](...a) : { error: 'NOLAND' }),
    args: [name, args],
  });
  if (result && result.error === 'NOLAND') throw new Error('着陆页刷新或跳走了，已停止');
  return result;
}
async function landStep(tabId, name, href) {
  const ok = await withTimeout(landCall(tabId, name, href), PAGE_TIMEOUT);
  if (ok === 'moved') throw new Error('着陆页跳到别的页面了，已停止');
  if (!ok) await landCall(tabId, 'cancel').catch(() => {});
  return ok === true;
}
async function landReady(tabId, timeout, alive) {
  const until = Date.now() + timeout;
  for (;;) {
    if (!alive()) return null;
    try {
      const s = await untilDone((async () => {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['landing.js'], injectImmediately: true });
        return landCall(tabId, 'scan');
      })(), alive, Math.max(1000, until - Date.now()));
      if (s && !s.loading) return s;
    } catch (e) {
      if (/No tab with id/.test(e.message)) throw new Error('着陆页被关掉了');
    }
    if (Date.now() > until || !alive()) return null;
    await sleep(1000);
  }
}
async function landTab(p) {
  const open = (await chrome.tabs.query({ url: 'https://sim.3ue.co/*' })).find((t) => isLandPage(t.url, p));
  if (open) return { tabId: open.id, made: false };
  const t = await chrome.tabs.create({ url: landUrl(p), active: false });
  return { tabId: t.id, made: true };
}
// 同找站：自己开的、用户没碰过、还停在这张表、又不在前台的才关；用户开着的那页回第 1 页
function cleanupLandJob(job) {
  if (job.tabId == null) return Promise.resolve();
  if (job.cleanedTab !== job.tabId) {
    job.cleanedTab = job.tabId;
    const { tabId, made } = job;
    job.cleaning = (async () => {
      await withTimeout(landCall(tabId, 'cancel'), 3000).catch(() => {});
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || !job.isPage(t.url)) return;
      if (made && !job.touched && !t.active) await chrome.tabs.remove(tabId).catch(() => {});
      else if (!made) await landStep(tabId, 'first', t.url).catch(() => {});
    })().catch(() => {}).finally(() => { if (refTabJobs.get(tabId) === job) refTabJobs.delete(tabId); });
  }
  return job.cleaning;
}

// 「65.8K 2.86%」→ 65800, 2.86
function parseClicks(s) {
  const text = String(s ?? '').trim();
  if (/^[-—–]$/.test(text)) return { n:null, share:null };
  const m = text.match(/^<?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([KMB])?(?:\s*<?\s*(\d+(?:\.\d+)?)\s*%)?$/i);
  const n = m ? Number(m[1].replace(/,/g, '')) * ({ K:1e3, M:1e6, B:1e9 }[m[2]?.toUpperCase()] || 1) : NaN;
  if (!Number.isFinite(n) || Number(m[3]) > 100) throw new Error('点击量缺失或格式错误，请等报表加载完成后重试');
  return { n:Math.round(n), share:m[3] == null ? null : Number(m[3]) };
}
// 一行一个新落地页 → 一个子域名一条：点击量、占比、新页数、关键词数相加，热搜词按点击量先后去重；按点击量排
function groupHosts(rows, p) {
  const by = new Map(), seen = new Set();
  let hasClicks = false;
  for (const r of rows) {
    let url;
    try { url = new URL(r.url); } catch { throw new Error('无法读取着陆页链接，请检查原表后重试'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || seen.has(url.href)) {
      throw new Error('着陆页链接不完整或重复，请检查原表后重试');
    }
    seen.add(url.href);
    const host = ReportHost.withoutWww(url.hostname);
    if (host === p) continue;
    if (!host.endsWith('.' + p)) throw new Error('着陆页与所选平台不符，请检查原表后重试');
    const c = r.parsed;
    if (c.n !== null) hasClicks = true;
    const g = by.get(host) || { d: host, clicks: null, share: null, pages: 0, kws: 0, url: r.url, tops: [] };
    // 任一新页明确标为未知时，不把部分已知的和当作完整数据。
    g.clicks = !g.pages ? c.n : g.clicks == null || c.n == null ? null : g.clicks + c.n;
    g.share = !g.pages ? c.share : g.share == null || c.share == null ? null : g.share + c.share;
    g.pages++;
    g.kws += r.kws || 0;
    if (r.top && !g.tops.includes(r.top)) g.tops.push(r.top);
    by.set(host, g);
  }
  if (!hasClicks) throw new Error('未读到有效的子域名和点击量，请核对着陆页报表');
  return [...by.values()].sort((a, b) => (b.clicks ?? -1) - (a.clicks ?? -1)).map((g) => ({ ...g, share: g.share === null ? null : Math.round(g.share * 100) / 100 }));
}

// 每个平台单独缓存，沿用 Stripe 站的 30 天对比方式。兼容旧版保存在本机服务里的结果。
const hostedKey = p => 'hosted-v1:' + p;
async function legacyHosted(p) {
  const {snapshots} = await api('/snapshot/list', {kind:'hosted', key:p});
  const last = snapshots.find(s => s.n > 0);
  if (!last) return null;
  const {items} = await api('/snapshot/get', {id:last.id});
  if (!items?.length) throw new Error('没有读到上次保存的子域名');
  const prior = {at:last.created_at * 1000, items, total:Number(last.label.split('|')[1]) || null, coverage:last.coverage};
  const base = snapshots.find(s => s.n && prior.at - s.created_at * 1000 >= REF_TTL);
  if (base) {
    const older = await api('/snapshot/get', {id:base.id});
    if (!older.items?.length) throw new Error('没有读到之前的对比记录');
    prior.prev = {at:base.created_at * 1000, domains:older.items.map(x=>x.d)};
  }
  return prior;
}

async function hostedCache(p) {
  const key = hostedKey(p);
  const stored = (await chrome.storage.local.get(key))[key];
  if (stored?.items?.length && (!stored.bundled || stored.checkedLegacy)) return stored;
  let prior, checkedLegacy = false, importError;
  try {
    prior = await legacyHosted(p);
    checkedLegacy = true;
  } catch (e) {
    if (!e.down && !e.pairing) importError = '旧记录读取失败，请检查本机服务再重试';
  }
  const seed = !prior && (stored?.items?.length ? stored : (await seedData('hosted.json'))?.[p]);
  if (!prior && !seed?.items?.length) {
    if (importError) throw new Error(importError);
    return null;
  }
  const data = await navigator.locks.request(key, async () => {
    const latest = (await chrome.storage.local.get(key))[key];
    if (latest?.items?.length && (!latest.bundled || latest.checkedLegacy || !checkedLegacy)) return latest;
    const initial = prior || {...seed, bundled:true, checkedLegacy};
    await chrome.storage.local.set({[key]:initial});
    return initial;
  });
  // 读取失败仅提示本次，保留预置表，下次打开或刷新时再试。
  return importError && data.bundled && !data.checkedLegacy ? {...data, importError} : data;
}

function hostedView(p, data) {
  return {p, ...data, base:data?.prev ? baselineDomains(data.prev.domains) : null};
}

async function loadHostedView() {
  const seq = ++T.seq;
  try {
    if (!T.platform) {
      const saved = (await chrome.storage.local.get('hosted-platform'))['hosted-platform'];
      if (seq !== T.seq) return;
      T.platform = HOST_PLATFORMS.includes(saved) ? saved : HOST_PLATFORMS[0];
    }
    const p = T.platform;
    const data = await hostedCache(p);
    if (seq !== T.seq) return;
    T.view = hostedView(p, data);
    T.err = data?.importError ? new Error(data.importError) : null;
  } catch (e) {
    if (seq !== T.seq) return;
    T.platform ||= HOST_PLATFORMS[0];
    T.err = e;
  }
  T.status = 'done';
  render();
}

let landJob = null;
async function loadHosted() {
  if (landJob && !landJob.cancelled) return;
  const prevJob = landJob;
  const p = T.platform;
  ++T.seq;
  let finish;
  const job = { cancelled: false, tabId: null, made: false, touched: false, isPage: (u) => isLandPage(u, p), finished: new Promise((r) => { finish = r; }) };
  landJob = job;
  const alive = () => landJob === job && !job.cancelled;
  try {
    if (prevJob) await prevJob.finished;
    if (!alive()) return;
    Object.assign(T, { status: 'loading', loadingFor: p, stopping: false, err: null, page: 0, got: 0, target: null, made: false });
    render();
    // 用户可能在首次离线浏览之后才配对服务，先确认本机有没有已保存的表。
    const baseline = await hostedCache(p);
    if (!alive()) return;
    if (baseline) T.view = hostedView(p, baseline);
    if (baseline?.importError) throw new Error(baseline.importError);
    const expectedAt = baseline?.at;
    const t = await landTab(p);
    Object.assign(job, t);
    refTabJobs.set(t.tabId, job);
    if (!alive()) return;
    T.made = t.made;
    render();
    const tabId = t.tabId;
    const read = async (timeout) => {
      const s = await landReady(tabId, timeout, alive);
      if (s && !isLandPage(s.href, p)) throw new Error('着陆页跳到别的页面了，已停止');
      return s;
    };
    // 同找站：页码框新画出来时先显示 1，等它显示第 page 页、且连着两次读到同一张表才算定下来
    const settle = async (page) => {
      const until = Date.now() + PAGE_TIMEOUT;
      let last = null;
      for (;;) {
        if (!alive()) return null;
        const s = await read(Math.max(1000, until - Date.now()));
        if (!alive()) return null;
        if (s && s.cur === page && last && last.cur === page && last.rows[0]?.url === s.rows[0]?.url) return s;
        if (Date.now() > until) throw new Error(`页码对不上：应在第 ${page} 页，表上是第 ${s?.cur ?? '?'} 页`);
        last = s;
        await sleep(300);
      }
    };
    let s = await read(REF_WAIT);
    if (!alive()) return;
    if (!s) throw new Error('1 分钟内没在着陆页上读到表格');
    await sleep(PAGE_GAP);
    s = await read(PAGE_TIMEOUT);
    if (!alive()) return;
    if (s && s.cur !== 1 && !await landStep(tabId, 'first', s.href)) {
      if (!alive()) return;
      throw new Error('回第 1 页超时');
    }
    const rows = [];
    let page = 1, priorClicks = Infinity;
    for (;;) {
      s = await settle(page);
      if (!s) return;
      if (!Number.isInteger(s.total) || !Number.isInteger(s.pages) || s.total <= 0 ||
          s.pages !== Math.ceil(s.total / 100) || (page > 1 && s.total !== job.total) ||
          s.rows.length !== Math.min(100, s.total - rows.length)) {
        throw new Error('页数或行数与报表不一致，请等表格加载完成后重试');
      }
      job.total = s.total;
      for (const row of s.rows) {
        if (row.rank !== rows.length + 1 || (row.change && !/^(新|New)$/i.test(row.change))) {
          throw new Error('名次不连续或报表含非新页，请检查着陆页后重试');
        }
        const parsed = parseClicks(row.clicks);
        if (parsed.n !== null) {
          if (parsed.n > priorClicks) throw new Error('请将着陆页按点击量降序排列后重试');
          priorClicks = parsed.n;
        }
        rows.push({...row, parsed});
      }
      Object.assign(T, { page, got: rows.length, target:Math.min(HOST_PAGES * 100, s.total) });
      render();
      if (page >= s.pages || page >= HOST_PAGES) break;
      await sleep(PAGE_GAP);
      if (!alive()) return;
      if (!await landStep(tabId, 'next', s.href)) {
        if (!alive()) return;
        throw new Error(`翻到第 ${page + 1} 页超时`);
      }
      page++;
    }
    if (!alive()) return;
    const items = groupHosts(rows, p);
    job.committing = true;
    render();
    const key = hostedKey(p);
    const data = await navigator.locks.request(key, async () => {
      const current = (await chrome.storage.local.get(key))[key];
      if (current?.at !== expectedAt) throw new Error('另一窗口已更新该平台，请重新打开托管站');
      const next = {items, total:s.total, coverage:rows.length, at:Date.now(), prev:siteBaseline(current)};
      await chrome.storage.local.set({[key]:next});
      return next;
    });
    Object.assign(T, { view:hostedView(p, data), err:null, q:'', filter:'all' });
    scrollTop('hosted');
  } catch (e) {
    if (alive()) T.err = e;
  } finally {
    await cleanupLandJob(job);
    if (landJob === job) landJob = null;
    finish();
    if (!job.cancelled) {
      T.status = 'done';
      render();
    }
  }
}

async function stopLand() {
  const job = landJob;
  if (!job || job.cancelled || job.committing) return;
  job.cancelled = true;
  T.stopping = true;
  render();
  cleanupLandJob(job);
  await job.finished;
  if (landJob) return;
  Object.assign(T, { status: 'done', stopping: false });
  render();
}

const fmtClicks = (n) => (n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K` : String(n));
const hostIsNew = x => !!T.view?.base && !T.view.base.has(ReportHost.withoutWww(x.d));

function hostedShown() {
  const q = T.q.trim().toLowerCase();
  const matches = ReportHost.matchDomain(q);
  return T.view.items.filter(x => (T.filter === 'all' || hostIsNew(x)) &&
    (!q || matches(x.d) || x.tops?.some(word => word.toLowerCase().includes(q))));
}

async function copyHosted(btn) {
  const shown = hostedShown();
  const no = new Map(T.view.items.map((x, i) => [x.d, i + 1]));
  const lines = ['名次\t子域名\t变化\t点击量\t新页数\t关键词数\t热搜词\t着陆页'];
  for (const x of shown) {
    lines.push([no.get(x.d), x.d, hostIsNew(x) ? '首次出现' : '', x.clicks, x.pages, x.kws,
      (x.tops || []).join(' | '), x.url].map(tsvCell).join('\t'));
  }
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    btn.textContent = `已复制 ${shown.length} 个`;
  } catch {
    btn.textContent = '复制失败，重试';
  }
}

function hostRow(x, no) {
  const tops = x.tops || [];
  const [top, ...more] = tops;
  const kw = top ? `<a class="ext kwlink" href="${esc(kwUrl(top))}" title="${esc(tops.join('\n'))}">${esc(top)}</a>${namesBtn(top)}` : '';
  return `<div class="hrow host"><span class="c-rank">${no}</span>
    <span class="dname"><a class="ext" href="${esc(domainUrl(x.d))}" title="在 sim 查看 ${esc(x.d)}">${esc(x.d)}</a><a class="ext site" href="${esc(x.url)}" title="打开 ${esc(x.url)}" aria-label="打开 ${esc(x.d)} 的着陆页">${ICON_OPEN}</a>${backlinksBtn(x.d)}${competitorBtn('domain', x.d)}${hostIsNew(x) ? '<span class="badge new" title="对比表里没有">首次出现</span>' : ''}</span>
    <span class="c-share" title="近 28 天自然搜索点击量，按本次采集的新页面汇总">${fmtClicks(x.clicks)}</span>
    <div class="tools hostmeta">${kw}<span class="meta2" title="新页 ${x.pages ?? 0} 个 · 关键词 ${x.kws ?? 0} 个（各页相加，可能有重复）· 占 ${esc(T.view.p)} 新页点击 ${x.share == null ? '—' : x.share + '%'}">${x.pages ?? 0} 页 · ${x.kws ?? 0} 词${more.length ? ` · 另 ${more.length} 个热搜词` : ''}</span></div></div>`;
}

function renderHostedList() {
  const shown = hostedShown();
  CompetitorPanel.bindBatch(view.querySelector('#hcount')?.parentElement, '托管站 · ' + T.view.p, shown.map(x => x.d));
  const copy = view.querySelector('[data-act="h-copy"]');
  if (copy) { copy.textContent = `复制 ${shown.length} 个`; copy.disabled = !shown.length; }
  view.querySelector('#hcount').textContent = `${shown.length} 个`;
  const no = new Map(T.view.items.map((x,i) => [x.d, i+1]));
  view.querySelector('#hlist').innerHTML = shown.map(x => hostRow(x,no.get(x.d))).join('') ||
    '<div class="empty">没有符合条件的子域名。</div>';
}

function renderHosted() {
  if (T.status === 'idle') { T.status = 'loading-view'; loadHostedView(); }
  const p = T.platform;
  const sel = `<select class="sel hostsel" data-act="h-platform" aria-label="托管平台"${landJob ? ' disabled' : ''}>${HOST_PLATFORMS.map((x) => `<option${x === p ? ' selected' : ''}>${x}</option>`).join('')}</select>`;
  if (T.status === 'loading-view' && !T.view) { view.innerHTML = '<div class="list"><div class="empty">正在读…</div></div>'; return; }
  let html = '<div class="list">';
  if (T.status === 'loading') {
    const where = T.stopping ? '正在停止…' : T.page ? `第 ${T.page} / ${Math.ceil(T.target / 100)} 页` : T.made ? '在后台开了一个 sim 着陆页，等表格出来…' : '等着陆页上的表格出来…';
    html += `<section class="status"><div class="stat-row"><div class="stat"><span class="big">${T.got || 0}</span><span class="unit">/ ${T.target || '…'} 个新页 · ${esc(T.loadingFor)}</span></div>
      <button class="btn" type="button" data-act="h-stop"${T.stopping || landJob?.committing ? ' disabled' : ''}>${T.stopping ? '正在停止' : '停止'}</button></div>
      <div class="bar"><i style="width:${T.target ? Math.round(T.got / T.target * 100) : 0}%"></i></div>
      <div class="meta">${where}</div></section>`;
  }
  const v = T.view && T.view.p === p ? T.view : null;
  if (!v || !v.items) {
    if (T.status !== 'loading') {
      html += `<section class="card"><div class="stat-row">${sel}</div><h2>${esc(p)} 上新出现的落地页</h2>
        <dl><dt>来源</dt><dd>sim 着陆页 · 自然 · 新点击量 · 近 28 天</dd><dt>读取</dt><dd>按点击量前 ${HOST_PAGES * 100} 个新页，按子域名合并</dd></dl>
        ${T.err ? `<p>没拉成：${esc(T.err.message)}。<a class="ext" href="${esc(landUrl(p))}">打开着陆页</a> 看得到表格后再拉。</p>` : ''}
        <button class="btn primary big" type="button" data-act="h-load">拉取</button></section>`;
    }
    view.innerHTML = html + '</div>';
    return;
  }
  const newN = v.base ? v.items.filter(hostIsNew).length : 0;
  if (T.filter === 'new' && !newN) T.filter = 'all';
  const chip = (k, label, n) => `<button class="fbtn" type="button" data-act="h-filter" data-f="${k}" aria-pressed="${T.filter === k}"${n ? '' : ' disabled'}>${label} ${n}</button>`;
  if (T.status !== 'loading') {
    const date = at => new Date(at).toLocaleDateString('sv');
    const scope = v.coverage ? v.total > v.coverage ? `按点击量取前 ${v.coverage} 个新页` : `${v.coverage} 个新页` : '';
    html += `<section class="status"><div class="stat-row"><div class="stat"><span class="big">${v.items.length}</span><span class="unit">个子域名</span></div>
        <span class="btns"><button class="btn" type="button" data-act="h-copy" title="复制筛选结果，可粘贴到表格">复制</button>
        <button class="btn" type="button" data-act="h-load">重新拉取</button></span></div>
      <div class="meta" title="sim 近 28 天自然搜索 · 同一子域名的新页面合并显示">${v.bundled ? '预置数据' : '已拉取'} · ${date(v.at)}${scope ? ' · ' + scope : ''}${v.prev ? ' · 比 ' + date(v.prev.at) : ''}</div>
      ${T.err ? `<div class="meta" role="alert">更新失败，保留原数据 · ${esc(T.err.message)}</div>` : ''}
      ${v.base ? `<div class="chips">${chip('all','全部',v.items.length)}${chip('new','首次出现',newN)}</div>` : ''}
      </section>`;
  }
  html += `<div class="sticky ref-sticky"><div class="toolbar two"><input class="search" type="search" placeholder="搜子域名或热搜词" aria-label="搜子域名或热搜词" data-act="h-search" value="${esc(T.q)}">
      ${sel}</div>
    <div class="colhead ref"><span class="c-rank">#</span><span class="c-kw">子域名 · <span id="hcount"></span></span><span class="c-share" title="近 28 天自然搜索点击量">点击量</span></div></div>
    <div id="hlist"></div></div>`;
  view.innerHTML = html;
  renderHostedList();
}

// ================= 查域名：一个关键词的各种组合 × 常用后缀，注册了没有、哪天注册的 =================
// 用户 10-12 要的：给一个关键词，查它合理组合在 .com .net .org .ai .io .app .video 下的注册情况，
// 完整域名 + 注册时间，从近到远排（后来又加了 .wiki）。复用本机服务的 RDAP → whois；查「能不能注册」不用 3 天内的「没有」缓存（recheck）

const NAME_TLDS = ['com', 'net', 'org', 'ai', 'io', 'app', 'video', 'wiki'];  // wiki：用户 10-12 加
const NAME_STOP = new Set(['to', 'for', 'and', 'the', 'a', 'an', 'of', 'in', 'on', 'with', 'by', 'at', 'my', 'your']);
const N = { q: '', draft: '', word: null, status: 'idle', forms: [], rows: [], done: 0, run: 0 };
const nameHistory = window.createRecentQueries('name-query-history-v1', q => normKw(q).toLowerCase(), () => {
  if (S.view === 'names') render();
});

function recentNameButtons() {
  if (!nameHistory.items.length) return '';
  const buttons = nameHistory.items.map(q => `<button type="button" class="fbtn" data-act="n-recent" data-kw="${esc(q)}"
    title="重新查询「${esc(q)}」" aria-label="重新查询 ${esc(q)}">${esc(q)}</button>`).join('');
  return `<div class="name-recent" role="group" aria-label="最近查询">
    <div class="stat-row"><span>最近查询</span><button type="button" data-act="n-clear" aria-label="清空最近查询">清空</button></div>
    <div class="chips">${buttons}</div></div>`;
}

// 组合：连写、连字符、去掉 to / for / the 这类虚词（连写、连字符）、to → 2、for → 4
function nameForms(kw) {
  let t = kw.trim().toLowerCase();
  if (!/\s/.test(t)) t = t.replace(/\.[a-z]{2,}$/, '');  // 贴进来的是域名：去掉后缀
  const plain = t.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');  // é → e；中文等其他文字不硬转，整个不查
  if (/[^\x00-\x7f]/.test(plain)) return [];
  const words = plain.split(/[^a-z0-9]+/).filter(Boolean);
  const out = [];
  const add = (f) => { if (f && f.length <= 63 && !out.includes(f)) out.push(f); };
  const both = (ws) => { add(ws.join('')); if (ws.length > 1) add(ws.join('-')); };
  if (!words.length) return out;
  both(words);
  const core = words.filter((w) => !NAME_STOP.has(w));
  if (core.length && core.length < words.length) both(core);
  if (words.includes('to') && words.length > 1) add(words.map((w) => (w === 'to' ? '2' : w)).join(''));
  if (words.includes('for') && words.length > 1) add(words.map((w) => (w === 'for' ? '4' : w)).join(''));
  return out;
}

// 一个域名查到的结果归成四种：有注册日 / 注册了但不公开日期 / 没注册 / 没查成
function nameState(r) {
  if (!r) return 'pending';
  if (r.reg) return 'reg';
  if (r.free) return 'free';
  if (/不公开|无注册日/.test(r.source || '')) return 'hidden';
  return 'fail';
}

// 查一个域名注册了没有（一律重查，不用 3 天内的「没有」缓存）
async function checkName(row, alive) {
  try {
    const { results } = await api('/lookup', { domains: [row.d], recheck: true });
    if (alive()) row.r = results[row.d] || { reg: null, source: '没有结果' };
  } catch (e) {
    if (!alive()) return null;
    if (e.down) return e;
    row.r = { reg: null, source: e.message };
  }
  return null;
}

async function runNames(q, { retry = false } = {}) {
  const forms = nameForms(q);
  // 断线重试上次的词时，用户可能已经在输入下一个词。
  if (!retry) {
    N.draft = q;
    N.word = findNameWord(q);
  }
  const history = forms.length ? nameHistory.save(q) : null;
  const my = ++N.run;
  const alive = () => my === N.run;
  Object.assign(N, { q, forms, status: forms.length ? 'running' : 'bad', done: 0, err: null, sug: [], sugStatus: forms.length ? 'loading' : '', sugErr: '',
    rows: forms.flatMap((f) => NAME_TLDS.map((t) => ({ d: `${f}.${t}`, r: null }))) });
  scrollTop('names');
  render();
  if (!forms.length) return;
  let next = 0, down = null;
  const worker = async () => {
    while (next < N.rows.length && alive() && !down) {
      const e = await checkName(N.rows[next++], alive);
      if (!alive()) return;
      if (e) { down = e; return; }
      N.done++;
      render();
    }
  };
  // 模型建议（本机服务 /names/suggest，走 CCPA）：和常规组合同时跑；给的每个域名只查它本身
  const suggest = (async () => {
    try {
      const r = await api('/names/suggest', { keyword: q });
      if (!alive()) return;
      if (r.disabled || !r.domains?.length) { Object.assign(N, { sugStatus: 'off', sugErr: r.disabled || r.error || '模型没给出建议' }); return render(); }
      const have = new Set(N.rows.map((x) => x.d));
      Object.assign(N, { sug: r.domains.filter((d) => !have.has(d)).map((d) => ({ d, r: null })), sugStatus: 'checking' });
      render();
      let k = 0;
      await Promise.all(Array.from({ length: 3 }, async () => {
        while (k < N.sug.length && alive()) {
          const row = N.sug[k++];
          if (await checkName(row, alive) && alive()) row.r = { reg: null, source: '本机查询服务没有响应' };  // 断线：标成没查成，别一直「查询中」
          if (alive()) render();
        }
      }));
      if (alive()) { N.sugStatus = 'done'; render(); }
    } catch (e) {
      if (alive()) { Object.assign(N, { sugStatus: 'off', sugErr: e.down ? '本机查询服务没有响应' : e.message }); render(); }
    }
  })();
  await Promise.all([Promise.all(Array.from({ length: 6 }, worker)), suggest, history]);
  if (!alive()) return;
  Object.assign(N, down ? { status: 'error', err: down } : { status: 'done' });
  render();
}

// 常规组合：注册日从近到远，注册了但不公开日期的、没查成的跟在后面，没注册的放最后；
// 模型建议是拿来挑能注册的：没注册的放最前
function namesSorted(rows, freeFirst = false) {
  const rank = freeFirst ? { free: 0, reg: 1, hidden: 2, fail: 3, pending: 4 } : { reg: 0, hidden: 1, fail: 2, pending: 3, free: 4 };
  return [...rows].sort((a, b) => {
    const sa = nameState(a.r), sb = nameState(b.r);
    if (sa !== sb) return rank[sa] - rank[sb];
    return sa === 'reg' ? b.r.reg.localeCompare(a.r.reg) : 0;
  });
}

function nameRow(x) {
  const st = nameState(x.r);
  const name = st === 'free' ? `<div class="dname"><span>${esc(x.d)}</span></div>`
    : `<div class="dname"><a class="ext" href="${esc(domainUrl(ReportHost.withoutWww(normHost(x.d))))}" title="在 sim 看 ${esc(x.d)} 的新进关键词">${esc(x.d)}</a>` +
      `<a class="ext site" href="https://${esc(x.d)}/" title="打开 ${esc(x.d)}" aria-label="打开 ${esc(x.d)}">${ICON_OPEN}</a>${st === 'reg' || st === 'hidden' ? backlinksBtn(x.d) : ''}</div>`;
  if (st === 'reg') return `<div class="drow">${name}<span class="c-reg" title="来源：${esc(x.r.source)}">${esc(x.r.reg)}</span><span class="c-age">${ageText(x.r.reg)}</span></div>`;
  const text = { pending: '查询中…', hidden: '已注册 · 不公开注册日', fail: '没查成', free: '<span class="badge free">未注册</span>' }[st];
  return `<div class="drow${st === 'free' ? ' free' : ''}">${name}<span class="c-miss" title="${esc(x.r?.source || '')}">${text}</span></div>`;
}

// 筛选可能隐藏已有词。只查已加载的词库和历史，保留传入的大小写。
function findNameWord(kw) {
  const key = kw.toLowerCase();
  const match = w => w.kw.toLowerCase() === key;
  return W.items.find(w => w.kw === kw) || wordArchive.find(w => w.kw === kw) ||
    W.items.find(match) || wordArchive.find(match) || null;
}

// 列表跳转只传当前词，不自动请求注册局或域名建议模型。
function openNames(kw = '') {
  if (kw) {
    N.word = findNameWord(kw);
    if (kw !== N.q) {
      ++N.run;
      Object.assign(N, { status:'idle', q:'', rows:[], forms:[], sug:[], err:null });
    }
    N.draft = kw;
    scrollTop('names');
  }
  setView('names');
  view.querySelector('[data-act="n-input"]')?.focus({preventScroll:true});
}

function nameContext() {
  const w = N.word;
  if (!w) return '';
  const heat = w.gpts == null ? '' : ' · 近 7 天热度为 GPTs 的 ' + fmtGpts(w.gpts).replace('×', ' 倍');
  return `<div class="name-context"><div class="meta">来自找词 · ${esc(wordDirection(w))}${heat}</div>${w.desc ? `<div>${esc(w.desc)}</div>` : ''}</div>`;
}

function renderNames() {
  const count = (s) => N.rows.filter((x) => nameState(x.r) === s).length;
  let html = `<div class="list"><section class="status">
    <form class="namebar" data-act="n-form"><input class="search" type="search" data-act="n-input" placeholder="关键词，比如 pdf to jpg" value="${esc(N.draft)}" aria-label="关键词" autocomplete="off">
      <button class="btn primary" type="submit">查询</button></form>${recentNameButtons()}${nameContext()}`;
  if (nameHistory.temporary) html += '<div class="meta" role="status">最近查询的变更仅在当前侧栏生效。</div>';
  if (N.status === 'bad') html += '<div class="meta">只能查英文字母和数字组成的关键词。</div>';
  if (N.forms.length) {
    html += `<div class="meta">「${esc(N.q)}」的组合 · ${N.forms.map(esc).join(' · ')} × .${NAME_TLDS.join(' .')}</div>`;
    html += `<div class="meta">${N.status === 'running' ? `查询中 ${N.done} / ${N.rows.length} · ` : ''}已注册 ${count('reg') + count('hidden')} · <span class="ok">未注册 ${count('free')}</span>${count('fail') ? ` · 没查成 ${count('fail')}` : ''}</div>`;
  }
  html += '</section>';
  if (N.status === 'error' && N.err?.down) html += serviceDownCard('查注册日');
  if (N.rows.length) {
    html += '<div class="sticky"><div class="colhead"><span class="c-kw">域名</span><span class="c-reg">注册日</span><span class="c-age">域龄</span></div></div>';
    html += '<div class="group">常规组合</div>' + namesSorted(N.rows).map(nameRow).join('');
    const sugFree = N.sug.filter((x) => nameState(x.r) === 'free').length;
    const sugHead = { loading: '模型建议 · 正在想…', checking: `模型建议 · 查询中 · 未注册 ${sugFree}`, done: `模型建议 · ${N.sug.length} 个 · 未注册 ${sugFree}`, off: `模型建议 · 没有：${N.sugErr}` }[N.sugStatus];
    if (sugHead) html += `<div class="group">${esc(sugHead)}</div>` + namesSorted(N.sug, true).map(nameRow).join('');
  }
  view.innerHTML = html + '</div>';
  if (N.rows.length) {
    const registered = [...N.rows, ...N.sug].filter(x => ['reg','hidden'].includes(nameState(x.r)));
    CompetitorPanel.bindBatch(view.querySelector('.colhead .c-kw'), '查域名 · 已注册', registered.map(x => x.d), '已注册的加入竞对');
  }
}

// ---------- 事件 ----------

function queryDomain(value, { keepWww = false } = {}) {
  const raw = value.trim();
  if (/\s/.test(raw)) throw new Error('请输入有效域名，例如 example.com');
  const u = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port || host.length > 253 ||
      !host.includes('.') || !host.split('.').every((part) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(part))) {
    throw new Error('请输入有效域名，例如 example.com');
  }
  return keepWww ? host : ReportHost.withoutWww(host);
}

function openBacklinks(value) {
  if (value?.trim()) {
    let domain;
    // 搜索框也可以输入行业、关键词或片段，仅完整域名或网址可以直接带入。
    try { domain = queryDomain(value, { keepWww:true }); } catch { domain = ''; }
    if (domain) window.SemBacklinksPanel.openDomain(domain);
  }
  setView('backlinks');
}

$('#query-kind')?.addEventListener('change', () => {
  $('#query-input').placeholder = $('#query-kind').value === 'domain' ? '输入域名或网址查数据' : '输入关键词查数据';
  $('#query-message').textContent = '';
});
$('#query-form')?.addEventListener('submit', async (ev) => {
  if (S.view === 'hot' && clearHotIntent(HOT)) render();
  ev.preventDefault();
  const q = $('#query-input').value.trim(), btn = ev.target.querySelector('button');
  if (!q || btn.disabled) return;
  btn.disabled = true;
  $('#query-message').textContent = '';
  try {
    const url = $('#query-kind').value === 'domain' ? domainUrl(queryDomain(q)) : kwUrl(q);
    await chrome.tabs.create({ url, active: true });
  } catch (e) { $('#query-message').textContent = `查询失败：${e.message}`; }
  finally { btn.disabled = false; }
});

// 新标签页打开。先挂在收集用的那个标签页后面；那个标签页关了或挪到别的窗口时 Chrome 会拒绝，
// 就不带 opener 再开一次；还不行就用 window.open，并把原因写在面板顶上
async function openTab(url, background, opener) {
  const errors = [];
  if (opener != null) {
    try { await chrome.tabs.create({ url, active: !background, openerTabId: opener }); return; } catch (e) { errors.push(e.message); }
  }
  try { await chrome.tabs.create({ url, active: !background }); return; } catch (e) { errors.push(e.message); }
  if (!window.open(url, '_blank')) {
    view.insertAdjacentHTML('afterbegin', `<div class="ctxnote">打不开链接：${esc(errors.join('；'))}</div>`);
  }
}

// 结果里的链接一律新标签页打开；按住 ⌘/Ctrl 在后台打开
view.addEventListener('click', async (ev) => {
  const M = S.view === 'hot' ? HOT : null;
  const a = ev.target.closest('a.ext');
  if (a) {
    if (M && clearHotIntent(M)) render();
    ev.preventDefault();
    openTab(a.href, ev.metaKey || ev.ctrlKey, S.view === 'hot' ? HOT.job.tabId : S.view === 'domains' ? D.tabId : null);
    return;
  }
  const el = ev.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT') return;
  const act = el.dataset.act;
  if (M?.pending && ['hot-scope', 'hot-window', 'hot-gone-window', 'hot-more', 'hot-filter', 'hot-gone'].includes(act)) return;
  if (M && !['collect', 'collect-all', 'resume', 'hot-refresh'].includes(act) && clearHotIntent(M)) render();
  if (act === 'scan') runDomains();
  else if (act === 'retry') M ? probeHot(M, { explicit: true }) : S.view === 'names' ? runNames(N.q, { retry: true }) : runDomains();
  else if (act === 'copy-cmd') { await navigator.clipboard.writeText(SERVICE_CMD); el.textContent = '已复制'; }
  else if (act === 'dom-sort') {
    D.sortDesc = D.sort === el.dataset.f && !D.sortDesc;
    D.sort = el.dataset.f;
    render();
  }
  else if (act === 'dom-filter') { D.filter = el.dataset.f; scrollTop('domains'); render(); }
  else if (act === 'dom-gone') { D.goneOpen = !D.goneOpen; render(); }
  else if (act === 'dom-copy') copyDomains(el);
  else if (act === 'go-domains') setView('domains');
  else if (act === 'hot-refresh') probeHot(M, { explicit: true });
  else if (act === 'collect') runCollect(HOT, { resume: false });
  else if (act === 'collect-all') runCollect(HOT, { resume: false, scope: 'all' });
  else if (act === 'resume') runCollect(HOT, { resume: true });
  else if (act === 'stop') { const j = HOT.job; j.stopReq = true; pageCall(j.tabId, 'cancel').catch(() => {}); render(); }
  else if (act === 'hot-scope') { const j = HOT.job; j.scopeFilter = el.dataset.f; j.shownLimit = 200; j.offset = 0; scrollTop(S.view); render(); }
  else if (act === 'hot-window' || act === 'hot-gone-window') { const j = HOT.job; const field = act === 'hot-window' ? 'offset' : 'goneOffset'; j[field] = Math.max(0, (j[field] || 0) + +el.dataset.step * 200); scrollTop(S.view); render(); }
  else if (act === 'hot-more') { HOT.job.shownLimit += 200; render(); }
  else if (act === 'hot-filter') { HOT.job.filter = el.dataset.f; HOT.job.offset = 0; scrollTop(S.view); render(); }
  else if (act === 'hot-gone') { const j = HOT.job; j.goneOpen = !j.goneOpen; render(); }
  else if (act === 'export') exportHot(HOT);
  else if (act === 'check-setup') $('#open-settings').click();
  else if (act === 'w-refresh') loadWords({ force: true });
  else if (act.startsWith('w-') && Object.hasOwn(WC_FILTERS, act.slice(2))) changeWords({ [act.slice(2)]: el.dataset.f });
  else if (act === 'w-reset') changeWords(wordDefaults);
  else if (act === 'w-creative-added') changeWords({...wordDefaults,added:true,medium:'either',sort:'relevance'});
  else if (act === 'w-advanced') { W.advanced=!W.advanced; render({scheduleJudge:false}); }
  else if (act === 'w-preset') {
    const key = el.dataset.preset;
    if (WordSignals.activePreset(W)===key) changeWords(WordSignals.defaults);
    else changeWords({...WordSignals.defaults,...WordSignals.presets[key],
      sort:key==='new'?'appearDate':'heat',ascending:false});
  }
  else if (act === 'w-clear-signals') changeWords({...WordSignals.defaults,sort:'heat',ascending:false,advanced:false});
  else if (act === 'w-order') changeWords({sort:el.dataset.order,ascending:W.sort===el.dataset.order && !W.ascending});
  else if (act === 'w-audit') loadWords({force: true, full: true});
  else if (act === 'w-quick') changeWords({quick: el.dataset.f});
  else if (act === 'w-fav' || act === 'w-ignore') syncWordMarks([el.dataset.kw,
    el.getAttribute('aria-pressed') === 'true' ? '' : act === 'w-fav' ? 'favorite' : 'ignored']);
  else if (act === 'w-sort' || act === 'w-growth') {
    const sort = act === 'w-growth' ? 'growth' : 'heat';
    changeWords({ sort, ascending: W.sort === sort && !W.ascending });
  }
  else if (act === 'w-prev' || act === 'w-next') changeWords({ page: W.page + (act === 'w-next' ? 1 : -1) });
  else if (act === 'r-age') { R.regErrFor = null; lookupRefAges(); }
  else if (act === 'r-refresh') loadRefs({ force: true });
  else if (act === 'r-stop') stopRefs();
  else if (act === 'r-filter') { R.filter = el.dataset.f; scrollTop('refs'); render(); }
  else if (act === 'r-young') { R.young = !R.young; scrollTop('refs'); render(); }
  else if (act === 'n-go') openNames(el.dataset.kw);
  else if (act === 'n-recent') runNames(el.dataset.kw);
  else if (act === 'n-clear') { await nameHistory.save(''); view.querySelector('[data-act="n-input"]')?.focus({preventScroll:true}); }
  else if (act === 'bl-go') openBacklinks(el.dataset.domain);
  else if (act === 'watch-go') {
    const { domain, kw } = el.dataset;
    setView('watch');
    window.CompetitorPanel.handoff(domain ? { domain } : { keyword: kw });
  }
  else if (act === 'r-copy') copyRefs(el);
  else if (act === 'h-copy') copyHosted(el);
  else if (act === 'h-load') loadHosted();
  else if (act === 'h-stop') stopLand();
  else if (act === 'h-filter') { T.filter = el.dataset.f; scrollTop('hosted'); render(); }

});

view.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  const details = ev.target.closest('details[open]');
  if (!details || !view.contains(details)) return;
  ev.preventDefault();
  details.open = false;
  details.querySelector(':scope > summary')?.focus({ preventScroll: true });
});

$('#query-form')?.addEventListener('input', ev => {
  if (ev.target.id === 'query-input') S.queryFrom = S.view;
  if (S.view === 'hot' && clearHotIntent(HOT)) render();
});

view.addEventListener('input', (ev) => {
  const field=ev.target.dataset.signal;
  if (field && ev.target.tagName==='INPUT' && ev.target.type!=='checkbox') {
    W[field]=ev.target.value;
    W.page=1;
    renderWordList();
    return;
  }
  if (['w-search','r-search','h-search'].includes(ev.target.dataset.act)) S.queryFrom = null;
  if (ev.target.dataset.act === 'w-search') { W.q = ev.target.value; W.page = 1; scrollTop('words'); renderWordList(); }
  else if (ev.target.dataset.act === 'r-search') { R.q = ev.target.value; renderRefList(); }
  else if (ev.target.dataset.act === 'h-search') { T.q = ev.target.value; scrollTop('hosted'); renderHostedList(); }
  else if (ev.target.dataset.act === 'n-input') {
    N.draft = ev.target.value;
    if (N.word && N.word.kw.toLowerCase() !== N.draft.toLowerCase()) {
      N.word = null;
      view.querySelector('.name-context')?.remove();
    }
  }

});

view.addEventListener('change', async (ev) => {
  const el = ev.target;
  const field=el.dataset.signal;
  if (field) {
    if (el.tagName==='INPUT' && el.type!=='checkbox') return;
    const patch = {[field]:el.type==='checkbox'?el.checked:el.value};
    if (field==='metric' && W.change==='zero') patch.change='all';
    if (field==='change' && ['unknown','zero'].includes(el.value)) Object.assign(patch,{minChange:'',maxChange:''});
    if ((field==='dateField' && W.sort===W.dateField) || (field==='metric' && W.sort===W.metric)) patch.sort=el.value;
    return changeWords(patch);
  }
  if (el.dataset.act === 'w-page') changeWords({ page: Number(el.value) });
  else if (el.dataset.act === 'w-recommended' || el.dataset.act === 'w-added') changeWords({ [el.dataset.act.slice(2)]: el.checked });
  else if (el.dataset.act === 'dom-base') {
    await pickDomainBase(+el.value);
    render();
  } else if (el.dataset.act === 'h-platform') {  // 换平台：读它存着的那份；记住选的哪个
    if (landJob || !HOST_PLATFORMS.includes(el.value)) return;
    Object.assign(T, { platform: el.value, filter:'all', q:'', status:'loading-view', view:null, err:null });
    chrome.storage.local.set({'hosted-platform':el.value}).catch(e => console.warn('未保存托管平台',e.message));
    scrollTop('hosted');
    render();
    loadHostedView();
  } else if (el.dataset.act === 'r-ind') {
    R.ind = el.value; scrollTop('refs'); render();
  } else if (el.dataset.act === 'hot-target') {
    const M = HOT, target = Number(el.value);
    if (M.pending?.type === 'refresh') {
      el.value = String(M.target);
      return;
    }
    if (M.job.status === 'running' || M.pending?.committing || !HOT_TARGETS.includes(target)) return;
    clearHotIntent(M);
    M.target = target;
    render();
  } else if (el.dataset.act === 'hot-base') {
    const M = HOT;
    const job = M.job;
    if (M.pending || job.baseLoading) return;
    clearHotIntent(M);
    job.baseLoading = true;
    job.compareErr = null;
    const result = pickHotBase(job, +el.value);
    render();
    try { await result; } catch (e) { job.compareErr = e; }
    finally { job.baseLoading = false; }
    if (M.job === job) { job.offset = 0; render(); }
  }
});

// 页签只切换视图；每个视图有自己的主按钮
$('#tab-sem')?.addEventListener('click', () => {
  $(`#tab-${S.semView || 'words'}`)?.click();
});
$('.platforms')?.addEventListener('keydown', (ev) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
  const ids = ['sem', 'ahrefs', 'trends'].filter(id => $(`#tab-${id}`));
  const current = ids.indexOf(['ahrefs', 'trends'].includes(S.view) ? S.view : 'sem');
  const id = ev.key === 'Home' ? ids[0] : ev.key === 'End' ? ids.at(-1) : ids[(current + (ev.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
  ev.preventDefault();
  const tab = $(`#tab-${id}`);
  tab.click(); tab.focus();
});
// 只沿用当前模块里输入的内容，旧页面留下的快捷查询不跟着跳转。
function toolbarQuery(kind) {
  const local = kind === 'keyword' ? (S.view === 'words' ? W.q : '')
    : S.view === 'refs' ? R.q : S.view === 'hosted' ? T.q : '';
  const quick = S.queryFrom === S.view && $('#query-kind').value === kind ? $('#query-input').value.trim() : '';
  return quick || local.trim();
}
$('#tab-backlinks').onclick = () => openBacklinks(toolbarQuery('domain'));
$('#tab-domains').onclick = () => setView('domains');
$('#tab-words').onclick = () => setView('words');
$('#tab-refs').onclick = () => setView('refs');
// 托管站：每次切过来都读一下存着的最新一份（别的地方可能刚拉过）
$('#tab-hosted').onclick = () => { setView('hosted'); if (T.status === 'done' && !landJob) loadHostedView(); };
$('#tab-watch').onclick = () => setView('watch');
$('#tab-names').onclick = () => openNames(toolbarQuery('keyword'));
// 查域名：回车或点「查询」
view.addEventListener('submit', async (ev) => {
  if (ev.target.dataset.act !== 'n-form') return;
  ev.preventDefault();
  const q = ev.target.querySelector('[data-act="n-input"]').value;
  if (q.trim()) runNames(q.trim());
});
function openHotView() {
  setView('hot');
  if (!selectedHotJob(HOT.job)) probeHot(HOT);
  else remarkPage(HOT);
}
$('#tab-hot').onclick = openHotView;

// 换了标签页、或页面跳转：顶栏跟着变；还没开始收集的「新进热词」重新看一下当前页。
// 当前标签页和网址都没变就不重画——重画会换掉整个列表，正好夹在按下和松开鼠标之间的那一下点击会丢
let lastTabKey = '';
async function onTabChange() {
  await refreshContext();
  const key = `${S.tab?.id}|${S.tab?.url}`;
  const source = HOT.job.armed?.tab || (HOT.pending?.type === 'collect' && HOT.pending.tab);
  const cleared = source && !sameHotTab(source, S.tab) && clearHotIntent(HOT);
  if (key === lastTabKey && !cleared) return;
  lastTabKey = key;
  if (S.view === 'backlinks') return window.SemBacklinksPanel?.onContext();
  if (S.view === 'ahrefs') return window.AhrefsPanel?.onContext();
  if (S.view === 'trends') return window.TrendsPanel?.onContext();
  if (S.view === 'hot' && !HOT.pending && !selectedHotJob(HOT.job)) await probeHot(HOT);
  else {
    if (D.status === 'notsim' && isSim(S.tab)) D.status = 'idle';
    render();
  }
}
chrome.tabs.onActivated.addListener(onTabChange);
// 收集 / 扫描用的那个标签页关了：标记一下，结果照样留着
chrome.tabs.onRemoved.addListener((tabId) => {
  const job = HOT.job;
  if (job.armed?.tab.id === tabId || HOT.pending?.tab?.id === tabId) clearHotIntent(HOT);
  if (tabId === job.tabId) { job.tabGone = true; if (job.status === 'running') job.stopReq = true; }
  if (tabId === D.tabId) D.tabGone = true;
  render();
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (S.tab && tabId === S.tab.id && (info.url || info.status === 'complete')) onTabChange();
});
window.addEventListener('focus', () => {
  if (heldView) return;
  if (S.view === 'words' && W.status === 'done') { renderWordList(); syncWordMarks(); }
});

// 打开时优先识别当前报表，普通页面默认进入找词。
(async () => {
  if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once:true}));
  if (await window.SettingsReady) return setView('words');
  await refreshContext();
  lastTabKey = `${S.tab?.id}|${S.tab?.url}`;
  if (location.hash === '#watch') return setView('watch');
  if (/^https:\/\/app\.ahrefs\.com\/site-explorer\/(?:refdomains|organic-keywords)(?:\?|$)/.test(S.tab?.url || '')) setView('ahrefs');
  else if (/^https:\/\/trends\.google\.com\/(?:trends\/)?explore(?:\?|$)/.test(S.tab?.url || '')) setView('trends');
  else if (isSim(S.tab) && isKeywordPage(S.tab.url)) openHotView();
  else if (isSim(S.tab)) setView('domains');
  else setView('words');  // 不在 sim 上时，找词照样能用
})();
