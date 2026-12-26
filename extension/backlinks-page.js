/* global SemBacklinksShared */
(() => {
  'use strict';
  const API='http://127.0.0.1:18793';
  const {kinds, columns, csvCell, csvFileName, verifyDrRevision, findTargetDomains, renderTargetChoices} = SemBacklinksShared;
  const get = id => document.getElementById('bp-' + id);
  const wrap = document.querySelector('.bp-table-wrap');
  const tbody = get('detail-table').querySelector('tbody');
  const sitesBody = get('sites-table').querySelector('tbody');
  const defaults = {kind:'domain', q:'', run:'', reusable:false, order:'', drOrder:'', offset:0};
  const params = new URLSearchParams(location.search);
  const kind = params.get('kind') || 'domain';
  const page = params.get('page') || '1';
  const pageNumber = /^[1-9]\d{0,6}$/.test(page) && (Number(page)-1)*100 <= 100000000 ? Number(page) : 1;
  const runParam = params.get('run') || '';
  const drOrder = ['asc','desc'].includes(params.get('dr')) ? params.get('dr') : '';
  const initial = {
    ...defaults, kind:Object.hasOwn(kinds, kind) ? kind : 'domain',
    q:Object.hasOwn(kinds, kind) ? (params.get('q') || '').trim() : '',
    run:runParam.trim() && runParam.length <= 64 ? runParam : '',
    reusable:params.get('reusable') === '1',
    order:!drOrder && ['asc','desc'].includes(params.get('order')) ? params.get('order') : '', drOrder,
    offset:drOrder || params.get('view') === 'sites' ? 0 : (pageNumber-1)*100,
  };
  let draft = {kind:initial.kind, q:initial.q};
  const views = {detail:{last:initial, shown:null, stale:false},
    sites:{last:{minDomains:params.get('common') === '1' ? 2 : 1, offset:params.get('view') === 'sites' ? (pageNumber-1)*100 : 0}, shown:null, stale:false}};
  let active = params.get('view') === 'sites' ? 'sites' : 'detail';
  let readSeq = 0, reading = false, initialLoading = true, busy = '', targetPicker = null;
  const node = (tag, text, className) => {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  for (const [value, label] of Object.entries(kinds)) {
    const option = node('option', label); option.value = value; get('kind').append(option);
  }
  get('kind').value = draft.kind; get('query').value = draft.q;

  function alert(message) {
    const {shown} = views[active];
    get('alert').textContent = message; get('alert').hidden = !message;
    if (!shown && message) get('summary').textContent = message;
  }
  function controls() {
    const {shown, stale} = views[active];
    const isSites = active === 'sites';
    const picking = !isSites && Boolean(targetPicker);
    get('target-picker').hidden = !picking;
    get('pager').hidden = picking;
    for (const id of ['kind','query','find','reusable-label','export']) get(id).hidden = isSites;
    get('common-label').hidden = !isSites;
    get('dr-credit').hidden = isSites || picking || !shown?.rows.length;
    get('common').checked = views.sites.shown?.minDomains === 2;
    get('common').disabled = Boolean(busy);
    for (const view of ['detail','sites']) {
      get(view).disabled = Boolean(busy); get(view).setAttribute('aria-pressed',String(active === view));
      get(view+'-table').hidden = active !== view || picking || !views[view].shown;
    }
    const singleFlight = Boolean(busy);
    const dependent = picking || !shown || stale || reading || singleFlight;
    get('kind').disabled = singleFlight || initialLoading;
    for (const id of ['find','refresh']) get(id).disabled = singleFlight || initialLoading;
    for (const id of ['sort','sort-dr','reusable','history']) get(id).disabled = dependent;
    get('export').disabled = dependent || !shown?.total;
    get('export').textContent = busy === 'export' ? '正在导出…' : '导出CSV';
    get('prev').disabled = dependent || shown.offset === 0;
    get('next').disabled = dependent || shown.offset + 100 >= shown.total;
    for (const button of (isSites ? sitesBody : tbody).querySelectorAll('button')) button.disabled = dependent;
    // 可复用筛选和排序始终反映最后一次成功显示的条件。
    get('reusable').checked = shown?.reusable || false;
    wrap.setAttribute('aria-busy', String(reading));
  }
  function queryBody(query, limit = 100) {
    return {
      ...(query.q ? {[query.kind]:query.q} : {}), ...(query.run ? {runId:query.run} : {}),
      ...(query.order ? {firstSeenOrder:query.order} : {}), onlyReusable:query.reusable,
      ...(query.drOrder ? {drOrder:query.drOrder} : {}), ...(query.drRevision ? {drRevision:query.drRevision} : {}),
      offset:query.offset, limit, ...(query.through != null ? {through:query.through} : {}),
      ...(query.revision != null && (query.reusable || limit === 500) ? {reusableRevision:query.revision} : {}),
    };
  }
  async function request(action, body) {
    let response;
    try {
      response = await RadarLocal.request(API + '/sem-backlinks/' + action, {method:'POST',
        headers:{'Content-Type':'application/json','X-Page-Helper':'1'}, body:JSON.stringify(body), signal:AbortSignal.timeout(30000)});
    } catch (e) { if (e.pairing) throw e; throw Error('本机服务没有响应，请启动服务后点刷新'); }
    if (action === 'sites' && response.status === 404) throw Object.assign(Error('HTTP 404'), {status:404});
    let result;
    try { result = await response.json(); }
    catch { throw Error('本机服务回包不是有效 JSON'); }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('本机服务回包无效');
    if (response.status !== 200 || result.error) {
      throw Object.assign(Error(typeof result.error === 'string' ? result.error : `本机服务出错（HTTP ${response.status}）`), {status:response.status});
    }
    return result;
  }
  function validateRows(result) {
    if (!Array.isArray(result.items) || !Number.isSafeInteger(result.total) || result.total < 0 ||
        !Number.isSafeInteger(result.through) || result.through < 0 || !Number.isSafeInteger(result.sourceDomainCount) || result.sourceDomainCount < 0 ||
        typeof result.reusableRevision !== 'string' || !/^[a-f0-9]{64}$/.test(result.reusableRevision) ||
        result.items.some(row => !row || typeof row.sourceUrl !== 'string' || typeof row.targetUrl !== 'string' || typeof row.sourceSite !== 'string' || typeof row.reusable !== 'boolean')) {
      throw Error('本机服务回包无效');
    }
    return result;
  }
  function validateSites(result) {
    if (!Array.isArray(result.items) || !Number.isSafeInteger(result.total) || result.total < 0 ||
        !Number.isSafeInteger(result.through) || result.through < 0 || result.items.some(row =>
          !row || typeof row.sourceSite !== 'string' || !Array.isArray(row.targetDomains) ||
          row.targetDomains.some(domain => typeof domain !== 'string') ||
          ['targetDomainCount','linkCount','sourcePageCount','reusablePageCount'].some(key => !Number.isSafeInteger(row[key]) || row[key] < 0))) {
      throw Error('本机服务回包无效');
    }
    return result;
  }
  const fresh = query => Object.hasOwn(query,'minDomains') ? {minDomains:query.minDomains, offset:query.offset} :
    {kind:query.kind, q:query.q, run:query.run, reusable:query.reusable,
      order:query.order, drOrder:query.drOrder, offset:query.offset};
  function canonical(view, query) {
    const search = new URLSearchParams();
    if (view === 'sites') {
      search.set('view','sites');
      if (query.minDomains === 2) search.set('common','1');
      if (query.offset) search.set('page',String(query.offset/100+1));
      return location.pathname + '?' + search;
    }
    if (query.q) {
      if (query.kind !== 'domain') search.set('kind', query.kind);
      search.set('q',query.q);
    }
    if (query.run) search.set('run',query.run);
    if (query.reusable) search.set('reusable','1');
    if (query.order) search.set('order',query.order);
    if (query.drOrder) search.set('dr',query.drOrder);
    if (query.offset && !query.drOrder) search.set('page',String(query.offset/100+1));
    return location.pathname + (search.size ? '?' + search : '');
  }
  function link(url) {
    if (!/^https?:\/\//i.test(url)) return node('span', url || '—');
    const anchor = node('a', url); anchor.setAttribute('href',url);
    anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; return anchor;
  }
  function renderShown(scroll) {
    const {shown, stale} = views[active];
    if (!shown) {
      get('summary').textContent = '正在读取…'; get('range').textContent = '';
      get('run').hidden = true; get('empty').hidden = true;
      wrap.scrollTop = 0; return;
    }
    const fragment = document.createDocumentFragment();
    shown.rows.forEach((row, index) => {
      const tr = node('tr');
      const cell = content => { const td = node('td'); td.append(content); tr.append(td); return td; };
      cell(node('span', shown.offset + index + 1)).className = 'bp-number-cell';
      if (active === 'sites') {
        const site = node('button', row.sourceSite, 'bl-source'); site.type = 'button';
        site.addEventListener('click', () => {
          if (reading || views.sites.stale || busy) return;
          draft = {kind:'sourceSite', q:row.sourceSite}; get('kind').value = draft.kind; get('query').value = draft.q;
          active = 'detail'; read('detail',{...defaults, ...draft});
        });
        cell(site); cell(node('span', row.targetDomainCount)); cell(node('span', row.targetDomains.join('、')));
        for (const key of ['linkCount','sourcePageCount','reusablePageCount']) cell(node('span', row[key]));
        fragment.append(tr); return;
      }
      const source = cell(link(row.sourceUrl));
      const reuse = node('button', row.reusable ? '可复用 ✓' : '可复用', 'btn bl-reuse');
      reuse.type = 'button'; reuse.setAttribute('aria-pressed',String(row.reusable));
      // 使用存储原值；浏览器的 anchor.href 会规范化大小写和默认端口。
      reuse.addEventListener('click', () => mark(row)); source.append(reuse);
      cell(node('span', row.pageAs ?? '—')).className = 'bp-number-cell';
      const hasScore = Number.isFinite(row.sourceDr);
      const site = node('button', hasScore ? row.sourceDr : '—', 'bl-source num');
      site.type = 'button';
      site.title = `查看 ${row.sourceSite} 的来源外链`;
      site.setAttribute('aria-label', `DR4 ${hasScore ? row.sourceDr : '暂无'}，${site.title}`);
      site.addEventListener('click', () => {
        if (reading || stale || busy) return;
        draft = {kind:'sourceSite', q:row.sourceSite}; get('kind').value = draft.kind; get('query').value = draft.q;
        read('detail',{...fresh(shown), ...draft, run:'', offset:0});
      });
      cell(site);
      const title = cell(node('span', row.sourceTitle || '—'));
      title.append(node('span', row.sourceSite, 'bp-source-site'));
      cell(node('span', row.anchorText || '—'));
      cell(node('span', row.firstSeenDate || row.firstSeenText || '—'));
      cell(link(row.targetUrl));
      cell(node('span', row.reportDomain || '—'));
      fragment.append(tr);
    });
    const position = wrap.scrollTop;
    (active === 'sites' ? sitesBody : tbody).replaceChildren(fragment);
    if (active === 'sites') {
      get('summary').textContent = `来源网站汇总 · ${shown.total} 个来源网站${shown.minDomains === 2 ? ' · 只看多个目标域名的共同来源' : ''}`;
      get('run').hidden = true;
      get('range').textContent = `第 ${shown.total ? shown.offset+1 : 0}–${Math.min(shown.offset+100,shown.total)} 个 / 共 ${shown.total} 个来源网站 · 第 ${shown.total ? shown.offset/100+1 : 1} / ${Math.max(1,Math.ceil(shown.total/100))} 页`;
    } else {
      get('summary').textContent = `${shown.q ? kinds[shown.kind] + ' ' + shown.q : '全部'} · ${shown.run ? '本次原始记录' : '历史汇总（去重）'} · ${shown.total} 条外链 · ${shown.targetDomains} 个目标域名`;
      get('run').hidden = !shown.run;
      get('range').textContent = `第 ${shown.total ? shown.offset+1 : 0}–${Math.min(shown.offset+100,shown.total)} 条 / 共 ${shown.total} 条 · 第 ${shown.total ? shown.offset/100+1 : 1} / ${Math.max(1,Math.ceil(shown.total/100))} 页`;
      for (const [id, order] of [['sort', shown.order], ['sort-dr', shown.drOrder]]) {
        get(id).closest('th').setAttribute('aria-sort', order === 'desc' ? 'descending' : order === 'asc' ? 'ascending' : 'none');
        get(id+'-arrow').textContent = order === 'desc' ? '▼' : order === 'asc' ? '▲' : '↕';
      }
    }
    get('empty').hidden = shown.rows.length > 0;
    get('empty').textContent = shown.through === 0 ? '本机还没有保存的外链，请在插件侧栏「外链」中采集 Semrush 报表。' : active === 'sites' ? '没有符合条件的来源网站。' : '没有匹配的记录。';
    wrap.scrollTop = scroll ? 0 : position;
  }
  function selectTarget(domain) {
    if (reading || busy || active !== 'detail' || !targetPicker) return;
    const {shown} = views.detail;
    if (shown) history.replaceState(null, '', canonical('detail', shown));
    draft = {kind:'domain', q:domain}; get('kind').value = draft.kind; get('query').value = draft.q;
    read('detail',{...fresh(shown || defaults), ...draft, run:'', reusable:false, offset:0});
  }
  async function lookupTargets(query) {
    const seq = ++readSeq;
    const picker = targetPicker = {query, items:null};
    reading = true; wrap.scrollTop = 0;
    get('summary').textContent = '选择目标域名';
    get('run').hidden = true; get('empty').hidden = true;
    alert(''); controls();
    renderTargetChoices(get('target-picker'), picker, selectTarget);
    try {
      const items = await findTargetDomains(request, query);
      if (seq !== readSeq) return;
      picker.items = items;
      const search = new URLSearchParams({match:'contains'});
      if (query) search.set('q', query);
      history.replaceState(null, '', location.pathname + '?' + search);
    } catch (error) {
      if (seq !== readSeq) return;
      picker.failed = true;
      alert(error.message);
    } finally {
      if (seq === readSeq) {
        reading = false; initialLoading = false;
        renderTargetChoices(get('target-picker'), picker, selectTarget); controls();
      }
    }
  }
  async function read(view, query, {scroll = true, afterMark = false} = {}) {
    if (view === 'detail') targetPicker = null;
    const seq = ++readSeq;
    const state = views[view];
    state.last = {...query}; reading = true; renderShown(false); alert(''); controls();
    const load = current => view === 'sites' ? request('sites',{
      minDomains:current.minDomains, offset:current.offset, limit:100,
      ...(current.through != null ? {through:current.through} : {}),
    }).then(validateSites) : request('rows',queryBody(current)).then(validateRows).then(result => {
      verifyDrRevision(result, current);
      return result;
    });
    try {
      let current = {...query};
      let result = await load(current);
      if (seq !== readSeq) return;
      while (current.offset > 0 && current.offset >= result.total) {
        current.offset = Math.max(0,Math.ceil(result.total/100)-1)*100;
        current.drRevision = result.drRevision;
        state.last = {...current};
        result = await load(current);
        if (seq !== readSeq) return;
      }
      state.shown = {...fresh(current), through:result.through, revision:result.reusableRevision, drRevision:result.drRevision,
        rows:result.items, total:result.total, targetDomains:result.sourceDomainCount};
      state.stale = false; renderShown(scroll);
      history.replaceState(null,'',canonical(view,state.shown));
    } catch (error) {
      if (seq !== readSeq) return;
      state.stale = true;
      alert(view === 'sites' && error.status === 404 ? '本机服务版本较旧，不支持来源网站汇总，请重启本机服务后点刷新' :
        afterMark ? '已更改标记，但列表刷新失败，请点刷新' : state.shown ? '读取失败，保留上次结果：' + error.message : error.status === 400 ? '查询条件无效：' + error.message : error.message);
    } finally {
      if (seq === readSeq) { reading = false; initialLoading = false; controls(); }
    }
  }
  async function mark(row) {
    const {shown, stale} = views.detail;
    if (active !== 'detail') return;
    if (!shown || stale || reading || busy) return;
    busy = 'mark'; alert(''); controls();
    try {
      let result;
      try { result = await request('reusable',{sourceUrl:row.sourceUrl, reusable:!row.reusable}); }
      catch (error) {
        if (error.status === 400) alert('标记失败，未更改：' + error.message);
        else { views.detail.stale = true; alert('标记结果未知，请点刷新确认'); }
        return;
      }
      if (result.sourceUrl !== row.sourceUrl || result.reusable !== !row.reusable) {
        views.detail.stale = true; alert('标记结果未知，请点刷新确认'); return;
      }
      await read('detail',{...fresh(shown), through:shown.through, drRevision:shown.drRevision}, {scroll:false, afterMark:true});
    } finally { busy = ''; controls(); }
  }
  async function exportCsv() {
    const {shown, stale} = views.detail;
    if (active !== 'detail') return;
    if (!shown || stale || reading || busy || !shown.total) return;
    const snap = shown;
    busy = 'export'; alert(''); controls();
    try {
      const chunks = ['\uFEFF' + columns.map(([,label]) => label).join(',') + '\r\n'];
      let start = 0, expected;
      do {
        const result = validateRows(await request('rows',queryBody({...snap, offset:start},500)));
        verifyDrRevision(result, snap);
        expected ??= result.total;
        if (result.through !== snap.through || result.reusableRevision !== snap.revision ||
            result.total !== expected || result.total !== snap.total || (!result.items.length && start < expected)) {
          throw Error('导出范围发生变化，请重试');
        }
        chunks.push(...result.items.map(row => columns.map(([key]) => csvCell(key === 'reusable' ? (row[key] ? 1 : 0) : row[key])).join(',') + '\r\n'));
        start += result.items.length;
      } while (start < expected);
      const url = URL.createObjectURL(new Blob(chunks,{type:'text/csv;charset=utf-8'}));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = csvFileName(snap.q || '全部'); anchor.click();
      setTimeout(() => URL.revokeObjectURL(url),60000);
    } catch (error) { views.detail.stale = true; alert(error.message); }
    finally { busy = ''; controls(); }
  }
  get('query').addEventListener('input', () => { draft.q = get('query').value; });
  get('kind').addEventListener('change', () => { draft.kind = get('kind').value; });
  get('form').addEventListener('submit', event => {
    event.preventDefault(); if (active !== 'detail' || busy || initialLoading) return;
    const query = draft.q.trim();
    if (draft.kind === 'domain') lookupTargets(query);
    else read('detail',{...fresh(views.detail.shown || defaults), kind:draft.kind, q:query, run:'', offset:0});
  });
  get('refresh').addEventListener('click', () => {
    if (!busy && !initialLoading) {
      if (active === 'detail' && targetPicker) { lookupTargets(targetPicker.query); return; }
      const query = fresh(views[active].shown || views[active].last);
      if (query.drOrder) query.offset = 0;
      read(active,query);
    }
  });
  get('common').addEventListener('change', () => {
    if (active !== 'sites' || busy) return;
    const base = views.sites.shown || views.sites.last;
    read('sites',{...fresh(base), minDomains:get('common').checked ? 2 : 1, offset:0});
  });
  get('reusable').addEventListener('change', () => {
    const {shown, stale} = views.detail;
    if (active === 'detail' && shown && !reading && !stale && !busy) read('detail',{...fresh(shown), reusable:!shown.reusable, offset:0});
  });
  for (const [id, key] of [['sort','order'],['sort-dr','drOrder']]) get(id).addEventListener('click', () => {
    const {shown, stale} = views.detail;
    if (active === 'detail' && shown && !reading && !stale && !busy) {
      read('detail',{...fresh(shown), order:'', drOrder:'', [key]:shown[key] === 'desc' ? 'asc' : 'desc', offset:0});
    }
  });
  for (const [id, delta] of [['prev',-100],['next',100]]) get(id).addEventListener('click', () => {
    const {shown, stale} = views[active];
    if (shown && !reading && !stale && !busy) read(active,{...shown, offset:shown.offset+delta});
  });
  get('history').addEventListener('click', () => {
    const {shown, stale} = views.detail;
    if (active === 'detail' && shown && !reading && !stale && !busy) read('detail',{...fresh(shown), run:'', offset:0});
  });
  for (const view of ['detail','sites']) get(view).addEventListener('click', () => {
    if (busy || active === view) return;
    active = view;
    if (view === 'detail' && targetPicker) { lookupTargets(targetPicker.query); return; }
    const {shown, last} = views[view];
    read(view,shown?.drRevision ? {...fresh(shown),through:shown.through,drRevision:shown.drRevision}
                           : fresh(shown || last));
    wrap.scrollTop = 0;
  });
  get('export').addEventListener('click',exportCsv);
  if (active === 'detail' && initial.kind === 'domain' && params.get('match') === 'contains') lookupTargets(initial.q);
  else read(active,views[active].last);
})();
