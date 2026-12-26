// 只读当前报表 DOM；翻页使用报表自己的控件，不访问私有接口。
(() => {
  if (window.__pkSemBacklinks?.version === 2) return;
  let cancelled = false;
  const $ = (s, root = document) => root?.querySelector(s);
  const value = el => el?.textContent?.trim() || '';
  const integer = (s, label) => { if (!/^\d+$/.test(s)) throw Error(label + '无法读取，已暂停'); return Number(s); };
  function scan() {
    const grid = $('[role="grid"][data-test-table="backlinks"]');
    const totalNode = $('[data-test-report-title-total]');
    const empty = $('[data-test-no-results], [data-test-table-empty]');
    if (value(totalNode) === '0' && empty && /no (?:results|backlinks)|没有|无结果|未找到/i.test(value(empty))) {
      return {url:location.href,page:1,totalPages:1,totalRows:0,pageSize:100,rangeStart:0,rangeEnd:0,rows:[]};
    }
    if (!grid || grid.getAttribute('aria-busy') === 'true' || $('[role="progressbar"]', grid)) return null;
    const input = $('[data-test-pagination-input] input');
    if (!input) return null; // 加载中会暂时保留旧行并移除分页，不能误认成一页报表。
    const page = integer(input.value, '页码');
    const end = $('[data-test-pagination-end-btn]');
    if (!input.max && !end) return null;
    const totalPages = input.max ? integer(input.max, '总页数') : integer(value(end), '总页数');
    const range = value(totalNode?.parentElement).match(/(\d[\d,]*)\s*-\s*(\d[\d,]*)\s*\(([^)]+)\)/);
    if (!range) return null;
    const number = s => integer(s.replace(/[,\s]/g,''),'结果范围');
    const rangeStart = number(range[1]), rangeEnd = number(range[2]), totalRows = number(range[3]);
    const pageSize = page === 1 ? rangeEnd : (rangeStart-1)/(page-1);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000 || totalPages !== Math.ceil(totalRows/pageSize) ||
        rangeStart !== (page-1)*pageSize+1 || rangeEnd !== Math.min(page*pageSize,totalRows)) return null;
    const bodyRows = [...grid.querySelectorAll('[data-test-tbody-tr]')];
    const count = grid.getAttribute('aria-rowcount');
    if ((count && /^\d+$/.test(count) && Number(count) !== bodyRows.length) || bodyRows.length !== rangeEnd-rangeStart+1) return null;
    // 没有行时，必须有明确的无结果提示，不能把载入中当成采集完成。
    if (!bodyRows.length) {
      const empty = $('[data-test-no-results], [data-test-table-empty]');
      if (!empty || !/no (?:results|backlinks)|没有|无结果|未找到/i.test(value(empty))) return null;
    }
    const rows = bodyRows.map(row => {
      const cell = name => $(`[role="gridcell"][name="${name}"]`, row);
      const source = cell('source'), target = cell('target'), first = cell('firstSeen');
      const sourceUrl = $('[data-test-source-url]', source)?.getAttribute('data-test-source-url');
      const targetUrl = $('[data-test-target-url]', target)?.getAttribute('data-test-target-url');
      if (!sourceUrl) throw Error('源页面 URL 无法读取，已暂停');
      if (!targetUrl) throw Error('目标 URL 无法读取，已暂停');
      const as = value(cell('ascore'));
      const ts = $('[data-test-timestamp]', first);
      const timestamp = ts?.getAttribute('data-test-timestamp');
      const firstSeenTs = timestamp == null ? null : integer(timestamp, '首次发现时间');
      const date = firstSeenTs == null ? null : new Date(firstSeenTs * 1000);
      if (date && Number.isNaN(date.getTime())) throw Error('首次发现时间无效');
      const redirect = value($('[data-test-redirect-code]', target));
      return {
        pageAs: as === '' || as === '—' || as === '-' ? null : integer(as, '页面 AS'),
        sourceTitle: value($('[data-test-source-title]', source)), sourceUrl,
        anchorText: value($('[data-test-anchor]', target)), targetUrl,
        redirectUrl: $('[data-test-redirect-url]', target)?.getAttribute('data-test-redirect-url') || '',
        redirectCode: redirect ? integer(redirect, '跳转状态') : null,
        firstSeenTs, firstSeenDate: date ? date.toISOString().slice(0,10) : '',
        firstSeenText: value(ts),
      };
    });
    return {url:location.href,page,totalPages,totalRows,pageSize,rangeStart,rangeEnd,rows};
  }
  const signature = s => JSON.stringify(s?.rows.map(({firstSeenText,firstSeenDate,...row})=>row));
  let before = null;
  const clearMove = () => { before=null; };
  function move(page) {
    if (cancelled) throw Error('已暂停');
    const current = scan();
    if (!current) throw Error('报表还没载入，请稍后刷新');
    if (!Number.isInteger(page) || page < 1 || page > current.totalPages) throw Error('页码无效');
    clearMove();
    if (current.page !== page) {
      // 分页控件更新不证明行已更新。内容相同时，要求旧行已被新的行节点替换。
      before = {signature:signature(current),rows:[...document.querySelectorAll('[data-test-tbody-tr]')]};
    }
    if (current.page === page) return;
    const next = $('[data-test-pagination-next-btn]'), first = $('[data-test-pagination-begin-btn]');
    if (page === current.page + 1 && next && !next.disabled) return next.click();
    if (page === 1 && first && !first.disabled) return first.click();
    const input = $('[data-test-pagination-input] input');
    if (!input || input.disabled) throw Error('报表无法跳转到指定页，进度已保留');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(page));
    input.dispatchEvent(new Event('input', {bubbles:true}));
    input.dispatchEvent(new Event('change', {bubbles:true}));
    input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', code:'Enter', bubbles:true}));
    input.dispatchEvent(new KeyboardEvent('keyup', {key:'Enter', code:'Enter', bubbles:true}));
  }
  async function read(page) {
    const deadline = Date.now() + 30000;
    let stable = '', since = 0;
    while (Date.now() < deadline) {
      if (cancelled) throw Error('已暂停');
      const s = scan();
      const key = s && signature(s);
      if (s && (!page || s.page === page) && (before === null || key !== before.signature || before.rows.every(row=>!row.isConnected))) {
        if (key !== stable) { stable = key; since = Date.now(); }
        if (Date.now() - since >= 400) { clearMove(); return s; }
      } else { stable = ''; since = 0; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('等待外链报表超时，进度已保留，请刷新后继续');
  }
  window.__pkSemBacklinks = {version:2, scan, move, read, cancel(){cancelled=true;clearMove();}, reset(){cancelled=false;clearMove();}};
})();
