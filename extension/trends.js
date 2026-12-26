// 读取当前 Trends 表格，显式采集可定位到相关搜索并翻页。
(() => {
  if (window.__pkTrends?.version === 6) return;
  const clean = s => String(s ?? '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
  const labels = { top: /^(热门查询|热门搜索|Top queries|Top searches)$/i, rising: /^(热度上升的查询|热度上升的搜索|Rising queries|Rising searches)$/i };
  const prev = /^(返回上一页|上一页|Go to previous page|Previous page)$/i;
  const next = /^(转到下一页|下一页|Go to next page|Next page)$/i;
  function table(group) {
    return [...document.querySelectorAll('table[aria-label]')].find(t => labels[group].test(t.getAttribute('aria-label')));
  }
  function scope(t, waitForTables = false) {
    for (let p = t.parentElement; p && p !== document.body; p = p.parentElement) {
      if ([...p.querySelectorAll('button[aria-label]')].some(b => next.test(b.getAttribute('aria-label')))) return p;
    }
    if (waitForTables) return null;
    throw new Error('没有找到相关查询的分页控件');
  }
  function readChange(cell) {
    const value = clean(cell.textContent);
    const arrow = value.match(/^(north|south|↑|↓)\s*/i);
    if (!arrow) return value;
    const amount = value.slice(arrow[0].length).trim();
    if (!/^[+\-−]?\s*\d/.test(amount)) return amount;
    return (/south|↓/i.test(arrow[1]) ? '-' : '+') + amount.replace(/^[+\-−]\s*/, '');
  }
  function groupData(group, waitForTables) {
    const t = table(group);
    if (!t && waitForTables) return null;
    if (!t) throw new Error('未读到关联搜索，点「刷新」加载当前页词表');
    const box = scope(t, waitForTables);
    if (!box) return null;
    const rows = [...t.querySelectorAll('tbody tr')].filter(r => r.cells.length >= 4).map(r => {
      const metric = r.querySelector('[data-query][data-search-interest]');
      const interest = clean(metric?.getAttribute('aria-label') || '').replace(/^[^:：]*[:：]\s*/, '');
      return { rank: Number(clean(r.cells[0].textContent)), kw: clean(metric?.getAttribute('data-query') || r.cells[1].textContent),
        interest: interest || clean(metric?.getAttribute('data-search-interest')),
        change: readChange(r.cells[3]),
        seedIndex: Number(metric?.getAttribute('data-selected-query-index') || 0) };
    });
    const page = [...box.querySelectorAll('[aria-label]')].map(e => e.getAttribute('aria-label')).find(s => /共\s*[\d,]+\s*行|\bof\s*[\d,]+/i.test(s));
    const totalMatch = page?.match(/共\s*([\d,]+)\s*行|\bof\s*([\d,]+)/i);
    if (!totalMatch || rows.some(r => !Number.isInteger(r.rank) || r.rank < 1 || !r.kw)) {
      if (waitForTables) return null;
      throw new Error('相关查询数量或行数据未就绪');
    }
    const total = Number((totalMatch[1] || totalMatch[2]).replace(/,/g, ''));
    if (total < 0 || total > 1000) throw new Error('相关查询数量超出预期，请核对页面');
    const buttons = [...box.querySelectorAll('button[aria-label]')];
    const button = re => buttons.find(b => re.test(b.getAttribute('aria-label')));
    return { rows, total, start: rows[0]?.rank || 0, end: rows.at(-1)?.rank || 0,
      hasPrev: !!button(prev) && !button(prev).disabled, hasNext: !!button(next) && !button(next).disabled };
  }
  function scan(waitForTables = false) {
    const groups = { top: groupData('top', waitForTables), rising: groupData('rising', waitForTables) };
    if (!groups.top || !groups.rising) return null;
    const indices = [...new Set(Object.values(groups).flatMap(g => g.rows.map(r => r.seedIndex)))];
    if (indices.length > 1 && waitForTables) return null;
    if (indices.length > 1) throw new Error('两组查询的主词不一致，等待页面更新后重试');
    const u = new URL(location.href), q = u.searchParams.get('q') || '';
    const terms = q.split(',').map(s => { try { return decodeURIComponent(s); } catch { return s; } });
    // 比较页空占位表没有选中主词的信息，不能归给第一个词。
    if (terms.length > 1 && !indices.length) {
      if (waitForTables) return null;
      throw new Error('关联搜索尚未显示当前主词，点「刷新」重试');
    }
    const seed = terms[indices[0] || 0];
    if (!seed) throw new Error('无法确认当前主词，请在 Trends 里选择一个主词');
    u.hash = ''; u.searchParams.sort();
    const context = { url: u.href, seed, geo: u.searchParams.get('geo') || 'Worldwide',
      date: u.searchParams.get('date') || 'today 12-m', searchType: u.searchParams.get('gprop') || 'web' };
    return { ctx: JSON.stringify(context), context, groups };
  }
  function revealRelated(url, deadline) {
    if (location.href !== url || Date.now() >= deadline || !document.body) return false;
    const label = /^(Related searches|Related queries|相关搜索|相关查询|关联的搜索)$/i;
    for (const heading of document.body.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
      if (!label.test(clean(heading.textContent).replace(/\s+/g, ' ')) ||
          heading.closest('a, button, nav, [role="button"]') ||
          getComputedStyle(heading).visibility !== 'visible' || !heading.getClientRects().length) continue;
      if (Date.now() >= deadline) return false;
      heading.scrollIntoView({ block:'center', inline:'nearest', behavior:'instant' });
      return true;
    }
    return false;
  }
  function move(group, direction) {
    if (!Object.hasOwn(labels, group) || !['prev', 'next'].includes(direction)) throw new Error('无效翻页');
    const t = table(group);
    if (!t) throw new Error('相关查询表格已消失');
    const re = direction === 'prev' ? prev : next;
    const b = [...scope(t).querySelectorAll('button[aria-label]')].find(b => re.test(b.getAttribute('aria-label')));
    if (!b || b.disabled) return false;
    b.click(); return true;
  }
  window.__pkTrends = { version: 6, scan, move, revealRelated };
})();
