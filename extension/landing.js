// 托管站：读 sim 上「着陆页 → 自然 → 新点击量」表（key 是托管平台，如 vercel.app）。Similarweb 自己的分栏表格，
// 格子带 data-table-row（从 0 数）和列名 data-automation-column-key（Url / ClicksShare / KeywordsCount / SearchTerm），按列名取，不靠列的顺序。
// 给侧边栏提供「读本页 / 下一页 / 回第 1 页 / 取消等待」；翻页节奏、超时由侧边栏控制（同 ref.js）。重复注入不会重复初始化。
(() => {
  const VERSION = 1;
  if (window.__pkLand && window.__pkLand.version === VERSION) return;
  window.__pkLand?.cancel?.();

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const wrap = () => document.querySelector('.swReactTable-wrapper');

  // 一行一组格子：{ 列名: 格子 }；名次那一格没有列名、内容是整数
  function rowCells() {
    const w = wrap();
    if (!w) return [];
    const rows = new Map();
    for (const c of w.querySelectorAll('[data-table-row]')) {
      const r = +c.getAttribute('data-table-row');
      if (!rows.has(r)) rows.set(r, {});
      const key = c.getAttribute('data-automation-column-key');
      if (key) rows.get(r)[key] = c;
      else if (/^\d+$/.test(norm(c.innerText))) rows.get(r).rank = c;
    }
    return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  }

  // 网址：格子里指向外站的链接（不是 sim 自己的），没有就用文字
  function urlOf(cell) {
    const a = [...cell.querySelectorAll('a[href]')].find((x) => /^https?:/.test(x.href) && !/(^|\.)3ue\.co$/.test(new URL(x.href).hostname));
    if (a) return a.href;
    const t = norm(cell.innerText).split(' ')[0];
    return t ? 'https://' + t.replace(/^https?:\/\//, '') : '';
  }

  // 表格底部：|‹ ‹ [页码] out of N › ›|（同 ref.js）
  function pager() {
    const inp = [...document.querySelectorAll('input')].find((i) => /out of\s*\d+/.test(i.closest('div')?.parentElement?.textContent || ''));
    if (!inp) return null;
    const bar = inp.parentElement.parentElement.parentElement;
    const m = bar.textContent.match(/out of\s*(\d+)/);
    return { inp, cur: +inp.value || 1, total: m ? +m[1] : 1, arrows: [...bar.querySelectorAll('svg')].map((s) => s.closest('button,[role=button],div')) };
  }

  const firstUrl = () => { const r = rowCells()[0]; return r?.Url ? norm(r.Url.innerText) : ''; };

  function scan() {
    const p = pager();
    const rows = rowCells().filter((r) => r.Url);
    if (!rows.length || !p) return { loading: true };
    return {
      rows: rows.map((r) => ({
        rank: r.rank ? +norm(r.rank.innerText) : null,
        url: urlOf(r.Url),
        clicks: norm(r.ClicksShare?.innerText),       // 「65.8K 2.86%」：点击量和占比
        change: norm(r.ClicksChange?.innerText),       // 「新」
        kws: +((norm(r.KeywordsCount?.innerText).match(/^[\d,]+/) || ['0'])[0].replace(/,/g, '')),
        top: norm(r.SearchTerm?.innerText).replace(/^-$/, ''),  // 热搜关键词
      })),
      cur: p.cur, pages: p.total, href: location.href,
      total: +((document.body.innerText.match(/URL\s*\(([\d,]+)\)/) || [])[1] || '').replace(/,/g, '') || null,
    };
  }

  // 等表格换成另一页：整张表连同页码栏会先拆掉再画；首行网址变了、页码栏也画回来了才算（同 ref.js）
  const waiting = new Set();
  const settle = (w, v) => { w.ob.disconnect(); waiting.delete(w); w.resolve(v); };
  function cancel() { for (const w of [...waiting]) settle(w, false); return true; }
  function waitForNewPage(prevFirst) {
    const ready = () => { const f = firstUrl(); return !!f && f !== prevFirst && !!pager(); };
    return new Promise((resolve) => {
      if (ready()) return resolve(true);
      const w = { resolve, ob: new MutationObserver(() => { if (ready()) settle(w, true); }) };
      waiting.add(w);
      w.ob.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
  }

  const moved = (href) => !!href && location.href !== href;

  async function next(href) {
    cancel();
    if (moved(href)) return 'moved';
    const p = pager();
    if (!p || p.cur >= p.total || !p.arrows[2]) return false;
    const before = firstUrl();
    p.arrows[2].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return waitForNewPage(before);
  }

  async function first(href) {
    cancel();
    if (moved(href)) return 'moved';
    const p = pager();
    if (!p || p.cur === 1) return true;
    const before = firstUrl();
    p.arrows[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return waitForNewPage(before);
  }

  window.__pkLand = { version: VERSION, scan, next, first, cancel };
})();
