// 官方 Ahrefs 采集：主表逐域展开，小明细直接读取，大明细沿官方链接继续分页。
window.AhrefsPanel = (() => {
  const PER_DOMAIN_LIMIT = 3;
  let meta = null, source = null, preview = [], issuePreview = [], busy = false, stopped = false, error = '', probeId = 0, worker = null, workerUrl = null, workerTouched = false;
  let selectionRead = 0, explicitEmpty = false, sourcePending = false, sourceError = '', notice = '', armed = null, runningTab = null;
  chrome.tabs.onActivated.addListener(({ tabId }) => { if (tabId === worker) workerTouched = true; });
  chrome.tabs.onUpdated.addListener((id, info) => { if (id === worker && info.url && info.url !== workerUrl) workerTouched = true; });
  const isKeywords = url => { try { return new URL(url).pathname === '/site-explorer/organic-keywords'; } catch { return false; } };
  const isReport = url => { try { const u = new URL(url); return u.origin === 'https://app.ahrefs.com' && ['/site-explorer/refdomains', '/site-explorer/organic-keywords'].includes(u.pathname); } catch { return false; } };
  function context(url) { const u = new URL(url); u.searchParams.set('offset', '0'); u.searchParams.sort(); return JSON.stringify([u.href, isKeywords(url) ? 'keywords-v1' : PER_DOMAIN_LIMIT]); }
  function pageUrl(url, offset) { const u = new URL(url); u.searchParams.set('offset', offset); return u.href; }
  const samePage = (a, b) => { try { const canonical = x => { const u = new URL(x); u.searchParams.sort(); return u.href; }; return canonical(a) === canonical(b); } catch { return false; } };
  const terminal = job => ['done', 'done_with_errors'].includes(job?.status);
  const matches = (job, tab) => !!(job && tab && job.ctx === context(tab.url) &&
    (isKeywords(tab.url) ? job.kind === 'keywords' : (job.kind === 'links' || job.kind == null) && job.perDomainLimit === PER_DOMAIN_LIMIT));
  const resumable = (job, tab) => matches(job, tab) && !terminal(job);
  const sameRevision = (a, b) => !!(a && b && a.key === b.key && a.runId === b.runId && a.revision === b.revision);
  const sameTab = (a, b) => a?.id === b?.id && a?.url === b?.url;
  const redraw = () => { if (S.view === 'ahrefs') render(); };
  function previewMarkup(keywords) {
    if (!preview.length) return '';
    const columns = keywords ? meta.columns || [] : ['引用域名', '引用页面', '锚文本', '目标网址'];
    const hasKeyword = keywords && columns.includes('Keyword');
    return `<div class="ah-table-wrap" tabindex="0" aria-label="最近保存的链接或关键词，可左右滚动"><table aria-label="最近保存的 20 条记录">
      <thead><tr>${keywords && !hasKeyword ? '<th scope="col">关键词</th>' : ''}${columns.map(c => `<th scope="col">${esc(c)}</th>`).join('')}</tr></thead>
      <tbody>${preview.map(r => `<tr>${keywords ? (hasKeyword ? '' : `<td>${esc(r.keyword)}</td>`) +
        columns.map((c, i) => `<td>${esc(r.values[i])}</td>`).join('') :
        `<td>${esc(r.domain)}</td><td><span class="ah-link-title" title="${esc(r.title)}">${esc(r.title)}</span>
        <span class="ah-link-lines" title="${esc(r.referringUrl)}">${esc(r.referringUrl)}</span></td>
        <td><span class="ah-link-lines" title="${esc(r.anchor)}">${esc(r.anchor)}</span></td>
        <td><span class="ah-link-lines" title="${esc(r.targetUrls)}">${esc(r.targetUrls)}</span></td>`}</tr>`).join('')}</tbody></table></div>`;
  }
  function markup() {
    const keywords = meta ? meta.kind === 'keywords' : isKeywords(source?.url);
    const reportUrl = meta ? meta.sourceUrl : source?.url;
    const params = reportUrl && new URL(reportUrl).searchParams;
    const matched = matches(meta, source);
    const done = terminal(meta);
    const status = busy ? 'running' : done ? meta.status : meta ? 'paused' : 'idle';
    const disabled = selectionRead ? 'disabled' : '';
    const start = meta ? armed ? '再点一次：替换本表断点' : matched ? '从头采集' : '采集当前报表' : keywords ? '采集全部关键词' : '采集全部域名';
    const exportButton = (done || meta?.count) ? `<button class="btn${done ? ' primary' : ''}" data-ah="export" ${disabled}>导出 CSV</button>` : '';
    const actions = busy ? `<button class="btn primary" data-ah="stop" ${runningTab === null || stopped ? 'disabled' : ''}>暂停</button>` :
      `${meta && !done ? `<button class="btn primary" data-ah="resume" ${matched ? disabled : 'disabled title="请切回原报表及相同筛选后继续"'}>继续采集</button>` : ''}
      ${!meta && source ? `<button class="btn primary" data-ah="start" ${disabled}>${start}</button>` : ''}${exportButton}`;
    const filters = !params ? '' : keywords
      ? [params.get('country') === 'allGlobal' ? '全球' : params.get('country'), params.get('currentDate') === 'today' ? '今天' : params.get('currentDate'),
        params.get('compareDate') === 'dontCompare' ? '不比较' : params.get('compareDate')].filter(Boolean).join(' · ')
      : `${params.get('followType') === 'dofollow' ? '仅 Dofollow' : params.get('followType') || '全部链接类型'} · ${params.get('bestFilter') === 'nonSpammy' ? '排除垃圾链接' : '沿用源报表链接筛选'}`;
    const contextNote = selectionRead ? '正在读取当前页…' :
      meta && !matched ? source ? '当前标签页是另一张报表（目标或筛选不同），点「刷新」切换' : '当前标签页不是 Ahrefs 报表' : '';
    const progress = busy && runningTab !== null && meta?.total > 0 ? `<progress aria-label="采集进度" value="${keywords ? meta.count : meta.completedDomains}" max="${meta.total}"></progress>` : '';
    const savedTime = meta && hotSavedTime({ updatedAt: meta.updatedAt, status: runningTab !== null ? meta.status : 'paused' });
    return `<div class="list ahrefs-list"><section class="card" data-ah-status="${status}"><h2>Ahrefs ${keywords ? '自然关键词' : '引用链接'}</h2>
      ${params ? `<p title="${esc(reportUrl)}">${esc(params.get('target'))}${filters ? ` · ${esc(filters)}` : ''}</p>` :
        '<p>打开官方 Ahrefs 的 Organic keywords 或 Referring domains 页面，再点「刷新」。</p>'}
      ${!keywords && params ? '<p>每个引用域名最多采集 3 条链接明细。</p>' : ''}
      ${contextNote ? `<p class="ah-source-note" data-ctx-line>${contextNote}</p>` : ''}
      ${meta ? `<p><strong>${meta.count}</strong> ${keywords ? `条关键词 / ${meta.total ?? '…'}` : `条链接 · ${meta.issueCount ? '已处理' : '已完成'} ${meta.completedDomains} / ${meta.total ?? '…'} 个域名${meta.issueCount ? `（完整 ${meta.completedDomains - meta.issueCount}，异常 ${meta.issueCount}）` : ''}`} · ${meta.pagesDone} 页${status === 'done' ? ' · 已采完' : status === 'done_with_errors' ? ' · 遍历结束，仍有明细缺失' : status === 'paused' ? ' · 已暂停' : ''}</p>
      <p class="ah-saved">${esc(savedTime)}</p>` : ''}
      ${status === 'running' ? `<p role="status">${stopped ? '正在暂停' : runningTab === null ? '正在读取当前报表' : '正在采集'}</p>` : ''}
      ${progress}
      ${issuePreview.map(r => `<p>异常：${esc(r.domain)} · ${esc(r.reason)}</p>`).join('')}
      ${notice ? `<p role="status">${notice}</p>` : ''}
      ${error || sourceError ? `<p role="alert">${esc(error || sourceError)}</p>` : ''}
      <div class="acts">${actions}<button class="btn" data-ah="probe" ${busy ? 'disabled' : ''}>刷新</button></div>
      ${!busy && (meta?.issueCount || (meta && source) || meta?.previousComplete) ? `<div class="acts minor">
        ${meta && source ? `<button class="btn${armed ? ' armed' : ''}" data-ah="start" ${disabled}>${start}</button>` : ''}
        ${meta?.previousComplete && meta.status !== 'done' ? `<button class="btn" data-ah="previous" ${disabled}>导出上次完整 CSV</button>` : ''}
        ${meta?.issueCount ? `<button class="btn" data-ah="export-issues" ${disabled}>导出异常 CSV</button>` : ''}</div>` : ''}</section>
      ${previewMarkup(keywords)}</div>`;
  }
  async function readSelection(saved, fresh) {
    const rows = saved ? await AhrefsStore.read(saved, Math.max(0, saved.count - 20), 20) : [];
    if (!fresh()) return null;
    const issues = saved?.issueCount ? await AhrefsStore.readIssues(saved, 0, 20) : [];
    if (!fresh()) return null;
    if (saved && (rows.length !== Math.min(saved.count, 20) || issues.length !== Math.min(saved.issueCount || 0, 20))) {
      throw new Error('本地记录数量不完整');
    }
    if (saved && saved.status !== 'done' && saved.previousComplete == null) {
      saved.previousComplete = !!(await AhrefsStore.latest(saved.ctx, true));
      if (!fresh()) return null;
    }
    return { meta: saved, preview: rows, issuePreview: issues };
  }
  async function probe(passive = false, sourceOnly = false) {
    armed = null;
    // 主动刷新选中的报表可以先读完；随后只补读当前来源。
    if (busy || (passive && selectionRead)) {
      if (passive) sourcePending = true;
      return;
    }
    const id = ++probeId;
    const fresh = () => id === probeId;
    if (!passive) { selectionRead = id; error = ''; notice = ''; }
    redraw();
    try {
      const tab = await activeTab();
      if (!fresh()) return;
      source = isReport(tab?.url) ? tab : null;
      sourceError = '';
      if (!source) {
        if (!passive) error = '当前标签页不是 Ahrefs 报表，请切到报表后刷新';
        return;
      }
      if (passive && (meta || explicitEmpty || sourceOnly)) return;
      const saved = await AhrefsStore.latest(context(source.url));
      if (!fresh()) return;
      const selection = await readSelection(saved, fresh);
      if (selection && fresh()) {
        ({ meta, preview, issuePreview } = selection);
        explicitEmpty = !passive && !meta;
      }
    } catch (e) {
      if (!fresh()) return;
      const message = `读取当前 Ahrefs 报表失败：${humanError(e)}`;
      if (passive) sourceError = message;
      else error = message;
    } finally {
      if (selectionRead === id) selectionRead = 0;
      if (fresh()) {
        redraw();
        await reconcileSource();
      }
    }
  }
  async function reconcileSource() {
    if (!sourcePending) return;
    sourcePending = false;
    await probe(true, true);
  }
  async function call(tabId, action, ...args) {
    if (stopped && action !== 'cancel' && action !== 'close') throw new Error('已停止');
    if (action === 'wait') {
      const end = Date.now() + 30000; let emptySince = 0, emptyKey = '';
      do {
        const value = await call(tabId, 'scan', ...args);
        if (value && !value.empty) return value;
        if (value?.empty) {
          const key = JSON.stringify([value.url, value.detailUrl, value.total]);
          if (key !== emptyKey) { emptyKey = key; emptySince = Date.now(); }
          if (Date.now() - emptySince >= 3000) return value;
        } else { emptyKey = ''; emptySince = 0; }
        await sleep(250);
      } while (Date.now() < end);
      throw new Error('等待 Ahrefs 表格超时，进度已保留');
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: ['ahrefs.js'] });
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: (a, args) => { try { return { value: window.__pkAhrefs[a](...args) }; } catch (e) { return { error: e.message }; } }, args: [action, args] });
    if (!r?.result) throw new Error('Ahrefs 页面在读取时被刷新，进度已保留');
    if (r.result.error) throw new Error(r.result.error);
    return r.result.value;
  }
  async function guardMain(tabId, expectedUrl) {
    const tab = await chrome.tabs.get(tabId);
    if (!isReport(tab.url) || context(tab.url) !== meta.ctx || !samePage(tab.url, expectedUrl)) throw new Error('源页面或筛选已变化，请切回原表后继续');
    return tab;
  }
  async function navigate(tabId, url, mayNavigate = true) {
    if (stopped) throw new Error('已停止');
    const tab = await chrome.tabs.get(tabId);
    if (mayNavigate && !samePage(tab.url, url)) await chrome.tabs.update(tabId, { url });
    const end = Date.now() + 40000;
    while (true) {
      const now = await chrome.tabs.get(tabId);
      if (stopped) throw new Error('已停止');
      if (samePage(now.url, url) && !now.pendingUrl && now.status === 'complete') return;
      if (now.pendingUrl && !samePage(now.pendingUrl, url)) throw new Error('采集标签跳到了别的页面，已暂停');
      if (Date.now() > end) throw new Error(`页面加载超时（当前 offset=${now.url ? new URL(now.url).searchParams.get('offset') : '未提交'}，${now.status}），进度已保留`);
      await sleep(200);
    }
  }

  function verifyDetail(url, domain) {
    const u = new URL(url), base = new URL(meta.sourceUrl);
    if (u.origin !== base.origin || u.pathname !== '/site-explorer/backlinks' || u.searchParams.get('grouping') !== 'all' ||
        u.searchParams.get('domainNameRules') !== JSON.stringify(['is', domain, 'all'])) throw new Error('明细页面或引用域名不一致');
    const allowed = new Set(['offset', 'sort', 'sortDirection', 'domainNameRules']);
    for (const [key, value] of base.searchParams) if (!allowed.has(key) && u.searchParams.get(key) !== value) throw new Error('明细与源表的筛选参数不一致');
  }
  function enrich(items, d, reportUrl) {
    return items.map(r => {
      const host = new URL(r.referringUrl).hostname;
      if (host !== d.domain && !host.endsWith('.' + d.domain)) throw new Error('链接明细不属于当前引用域名');
      return { ...r, domain: d.domain, linksToTarget: d.linksText ?? d.links, domainDR: d.dr, dofollowLinks: d.dofollow,
        target: new URL(meta.sourceUrl).searchParams.get('target'), sourceReport: reportUrl };
    });
  }
  function checkDetail(detail, d) {
    // K/M/B 为四舍五入显示，只核对是否足够本次上限；精确总数仍须一致。
    if (Math.min(PER_DOMAIN_LIMIT, detail.total) !== Math.min(PER_DOMAIN_LIMIT, d.links) ||
        (d.linksExact !== false && detail.totalExact !== false && detail.total !== d.links)) {
      throw new Error(`${d.domain} 明细数量与 Links to target 不一致`);
    }
  }
  async function commit(changes, rows = [], issue = null) {
    meta = await AhrefsStore.save({ ...meta, ...changes }, rows, false, meta.runId, issue);
    if (rows.length) preview = [...preview, ...rows].slice(-20);
    if (issue) issuePreview = [...issuePreview, issue].slice(-20);
    redraw();
  }
  async function run(resume) {
    if (busy || selectionRead) return;
    const intent = resume ? null : armed;
    armed = null; notice = ''; error = ''; sourceError = '';
    const selected = meta, id = ++probeId;
    sourcePending = false; busy = true; stopped = false; redraw();
    let mainId, mainExpected, claimed = false;
    const guarded = () => guardMain(mainId, mainExpected);
    try {
      const tab = await activeTab();
      source = isReport(tab?.url) ? tab : null;
      if (resume && !resumable(meta, source)) throw new Error('请切回相同筛选的官方 Ahrefs 报表后继续');
      if (!source) throw new Error('请先打开要采集的官方 Ahrefs 报表');
      if (tab.pendingUrl && !samePage(tab.url, tab.pendingUrl)) throw new Error('当前报表正在切换，请稍后重试');
      const assertCurrent = () => {
        if (sourcePending || S.view !== 'ahrefs' || id !== probeId || meta !== selected) {
          throw new Error('当前报表已变化，请确认来源后重试');
        }
      };
      assertCurrent();
      mainId = tab.id; mainExpected = tab.url;
      if (!resume) {
        const ctx = context(tab.url);
        let latest, selection;
        if (!intent) {
          latest = await AhrefsStore.latest(ctx);
          assertCurrent();
          if (resumable(latest, tab) && !sameRevision(latest, meta)) {
            selection = await readSelection(latest, () => !sourcePending);
            assertCurrent();
          }
        } else latest = await AhrefsStore.latest(ctx);
        const previousComplete = latest?.status === 'done' || !!latest?.previousComplete ||
          (!!latest && latest.previousComplete == null && !!(await AhrefsStore.latest(ctx, true)));
        const current = await activeTab();
        assertCurrent();
        if (!sameTab(tab, current) || (current.pendingUrl && !samePage(current.url, current.pendingUrl))) {
          source = isReport(current?.url) ? current : null;
          throw new Error('当前报表已变化，请确认来源后重试');
        }
        if (selection) {
          ({ meta, preview, issuePreview } = selection);
          notice = '已显示当前报表的保存进度，可继续采集';
          return;
        }
        if (intent) {
          if (!sameTab(intent.tab, tab) || !resumable(meta, tab) || !sameRevision(intent.saved, meta) || !sameRevision(intent.saved, latest)) {
            throw new Error('报表或保存进度已变化，请重新确认后再试');
          }
        } else if (resumable(meta, tab)) {
          if (!sameRevision(meta, latest)) throw new Error('保存进度已变化，请刷新后重试');
          armed = { saved: meta, tab };
          return;
        }
        runningTab = mainId; redraw();
        meta = await AhrefsStore.save({ key: crypto.randomUUID(), runId: crypto.randomUUID(), sourceUrl: pageUrl(tab.url, 0), ctx, kind: isKeywords(tab.url) ? 'keywords' : 'links', perDomainLimit: PER_DOMAIN_LIMIT,
          offset: 0, index: 0, completedDomains: 0, pagesDone: 0, total: null, signature: '', detailUrl: '', detailOffset: 0, domainCount: 0,
          previousComplete,
          expected: 0, status: 'running', revision: 0 }, [], true);
        preview = []; issuePreview = [];
      } else {
        runningTab = mainId; redraw();
        meta = await AhrefsStore.claim(meta);
      }
      claimed = true;
      redraw();
      if (meta.kind === 'keywords') {
        const digest = async rows => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(rows))))].map(b => b.toString(16).padStart(2, '0')).join('');
        const readPage = async offset => {
          await guarded(); const url = pageUrl(meta.sourceUrl, offset);
          const moved = await call(mainId, 'page', offset);
          await navigate(mainId, url, !moved); mainExpected = url;
          const p = await call(mainId, 'wait', 'keywords'); await guarded();
          if (!samePage(p.url, url) || (meta.total !== null && p.total !== meta.total) || (meta.columns && JSON.stringify(p.columns) !== JSON.stringify(meta.columns))) throw new Error('关键词页码、总数或列结构变化，已暂停');
          return p;
        };
        const verifyPages = async () => {
          for (const check of meta.pageChecks || []) {
            const p = await readPage(check.offset);
            if (await digest(p.items) !== check.digest) throw new Error('已保存关键词页内容变化，请重新采集');
          }
        };
        if (resume) await verifyPages();
        while (meta.total === null || meta.count < meta.total) {
          const offset = meta.offset, p = await readPage(offset), limit = +new URL(meta.sourceUrl).searchParams.get('limit') || 100;
          if (!Number.isSafeInteger(limit) || limit < 1 || p.items.length !== Math.min(limit, p.total - offset)) throw new Error('关键词分页条数不完整，进度已保留');
          const rows = p.items.map(r => ({ ...r, sourceReport: p.url }));
          await commit({ total: p.total, columns: p.columns, pagesDone: meta.pagesDone + 1, offset: offset + limit,
            pageChecks: [...(meta.pageChecks || []), { offset, digest: await digest(p.items) }], status: 'running' }, rows);
          await sleep(300);
        }
        await verifyPages();
        await commit({ status: 'done' }); return;
      }
      while (true) {
        await guarded();
        const url = pageUrl(meta.sourceUrl, meta.offset);
        await navigate(mainId, url); mainExpected = url;
        const page = await call(mainId, 'wait', 'main');
        await guarded();
        if (page.url !== url) throw new Error('主表实际页码变化，已暂停');
        const limit = +new URL(url).searchParams.get('limit') || 100;
        if (meta.total !== null && page.total !== meta.total) throw new Error('源表域名数量变化，请重新采集');
        if (page.domains.length > limit || meta.offset + page.domains.length > page.total ||
            (meta.offset + page.domains.length < page.total && page.domains.length !== limit)) throw new Error('主表分页条数不完整，已暂停');
        const signature = JSON.stringify(page.domains);
        if (meta.signature && signature !== meta.signature) throw new Error('断点页内容变化，已暂停以避免漏行');
        await commit({ total: page.total, signature, status: 'running' });
        for (let i = meta.index; i < page.domains.length; i++) {
          if (stopped) throw new Error('已停止');
          await guarded();
          const d = page.domains[i], quota = Math.min(PER_DOMAIN_LIMIT, d.links), finished = { index: i + 1, completedDomains: meta.completedDomains + 1,
            expected: meta.expected + quota, detailUrl: '', detailOffset: 0, domainCount: 0, detailPages: [], lastDomain: d.domain };
          if (await AhrefsStore.completed(meta, d.domain)) throw new Error('引用域名跨页重复，已暂停以避免漏行');
          if (!d.links) { await commit(finished); continue; }
          if (!meta.detailUrl) {
            await call(mainId, 'open', d.domain);
            const detail = await call(mainId, 'wait', 'detail', d.domain, quota);
            await guarded();
            if (detail.url !== url) throw new Error('主表实际页码变化，已暂停');
            verifyDetail(detail.detailUrl, d.domain);
            if (!detail.empty) checkDetail(detail, d);
            if (detail.items.length > quota) throw new Error(`${d.domain} 明细超过采集上限，已暂停`);
            if (detail.items.length === quota) {
              await commit(finished, enrich(detail.items, d, detail.detailUrl));
              await call(mainId, 'close'); continue;
            }
            await commit({ detailUrl: detail.detailUrl, detailOffset: 0, domainCount: 0, detailPages: [] });
            await call(mainId, 'close');
          }
          verifyDetail(meta.detailUrl, d.domain);
          const fingerprint = items => JSON.stringify(items.map(r => [r.referringUrl, r.targetUrls, r.anchor, r.context]));
          async function readDetail(offset, take, reuse = false) {
            await guarded();
            const detailUrl = pageUrl(meta.detailUrl, offset);
            if (worker !== null && !reuse) {
              const current = await chrome.tabs.get(worker).catch(() => null);
              if (current && !current.active && !workerTouched && !current.pendingUrl && current.url === workerUrl) await chrome.tabs.remove(worker);
              worker = null;
            }
            // 每页创建新的后台页，不导航已存在的明细标签，避免归属检查后的用户切换竞争。
            if (reuse) {
              const current = worker !== null && await chrome.tabs.get(worker);
              if (!current || workerTouched || current.active || current.pendingUrl || current.url !== detailUrl) throw new Error('明细复核页面已变化，进度已保留');
            } else {
              workerUrl = detailUrl; workerTouched = false;
              worker = (await chrome.tabs.create({ url: detailUrl, active: false })).id;
            }
            await navigate(worker, detailUrl, false);
            const detail = await call(worker, 'wait', 'links', undefined, take);
            await guarded();
            const current = await chrome.tabs.get(worker);
            if (detail.url !== detailUrl || current.url !== detailUrl) throw new Error(`${d.domain} 明细页面变化，已暂停`);
            if (!(detail.empty && detail.total === 0 && offset === 0 && !meta.domainCount)) checkDetail(detail, d);
            return detail;
          }
          if (meta.domainCount && !meta.detailPages?.length) throw new Error('旧明细断点缺少校验记录，请重新采集');
          for (const checkpoint of meta.detailPages || []) {
            const checked = await readDetail(checkpoint.offset, checkpoint.take);
            if (fingerprint(checked.items) !== checkpoint.signature) throw new Error(`${d.domain} 已存明细页内容变化，请重新采集`);
          }
          while (meta.detailUrl) {
            const detailUrl = pageUrl(meta.detailUrl, meta.detailOffset);
            let detail = await readDetail(meta.detailOffset, quota - meta.domainCount);
            if (detail.empty && detail.total === 0 && !meta.domainCount && meta.detailOffset === 0) {
              // 保留同一页继续观察，避免每次重开都重复采信加载初期的空占位。
              await sleep(1500);
              detail = await readDetail(0, quota, true);
              if (detail.empty && detail.total === 0) {
                await commit(finished, [], { domain: d.domain, linksToTarget: d.linksText ?? String(d.links), expected: quota, collected: 0,
                  detailTotal: 0, reason: '主表有链接，官方独立明细确认无结果', target: new URL(meta.sourceUrl).searchParams.get('target'),
                  sourceReport: url, detailUrl, recordedAt: new Date().toISOString() });
                break;
              }
            }
            const size = +new URL(detailUrl).searchParams.get('limit') || 100, count = meta.domainCount + detail.items.length;
            if (!detail.items.length || count > quota || (count < quota && detail.items.length !== size)) throw new Error(`${d.domain} 明细分页条数不完整`);
            const rows = enrich(detail.items, d, detailUrl);
            if (count === quota) {
              // 连续翻页也可能在总数不变时重排；完成前复核已存页和本次末页。
              for (const checkpoint of [...(meta.detailPages || []), { offset: meta.detailOffset, take: detail.items.length, signature: fingerprint(detail.items) }]) {
                const checked = await readDetail(checkpoint.offset, checkpoint.take);
                if (fingerprint(checked.items) !== checkpoint.signature) throw new Error(`${d.domain} 明细页内容变化，请重新采集`);
              }
            }
            await commit(count === quota ? finished : { detailOffset: meta.detailOffset + size, domainCount: count,
              detailPages: [...(meta.detailPages || []), { offset: meta.detailOffset, take: detail.items.length, signature: fingerprint(detail.items) }] }, rows);
          }
        }
        await call(mainId, 'close');
        const end = meta.offset + page.domains.length >= page.total;
        if (end && (meta.completedDomains !== meta.total || meta.count + (meta.missingExpected || 0) !== meta.expected)) throw new Error('最终数量不一致，已暂停');
        await commit({ pagesDone: meta.pagesDone + 1, offset: end ? meta.offset : meta.offset + limit, index: end ? meta.index : 0,
          signature: end ? signature : '', status: end ? meta.issueCount ? 'done_with_errors' : 'done' : 'running' });
        if (end) break;
        await sleep(600);
      }
    } catch (e) {
      error = stopped ? '已暂停，已保存的数据可以导出或继续。' : humanError(e);
      if (claimed) try { await commit({ status: 'paused' }); } catch (saveError) { error += '；' + humanError(saveError); }
    } finally {
      if (worker !== null) {
        try { const t = await chrome.tabs.get(worker); if (!t.active && !workerTouched && !t.pendingUrl && t.url === workerUrl) await chrome.tabs.remove(worker); } catch { /* 标签已关闭或用户换了页面 */ }
        worker = null; workerUrl = null; workerTouched = false;
      }
      runningTab = null; busy = false; redraw();
      await reconcileSource();
    }
  }
  async function exportIssues() {
    if (!meta?.issueCount || busy) return;
    const selected = meta;
    const saved = { ...meta }, columns = [['目标','target'],['引用域名','domain'],['Links to target','linksToTarget'],['预期采集条数','expected'],['已采条数','collected'],['明细总数','detailTotal'],['原因','reason'],['源报表','sourceReport'],['明细页','detailUrl'],['记录时间','recordedAt']];
    const parts = ['\ufeff' + columns.map(c => csvCell(c[0])).join(',') + '\r\n'];
    try {
      for (let offset = 0; offset < saved.issueCount; offset += 200) {
        const rows = await AhrefsStore.readIssues(saved, offset, 200);
        if (rows.length !== Math.min(200, saved.issueCount - offset)) throw new Error('异常记录数量不完整');
        parts.push(rows.map(r => columns.map(c => csvCell(r[c[1]], true)).join(',')).join('\r\n') + '\r\n');
      }
      await AhrefsStore.read(saved, saved.count, 1);
      downloadBlob(`Ahrefs_采集异常_${(new URL(saved.sourceUrl).searchParams.get('target') || 'target').replace(/[^\w.-]/g, '_')}_${today()}.csv`, new Blob(parts, { type: 'text/csv;charset=utf-8' }));
    } catch (e) { if (selected === meta && !selectionRead && !busy) { error = humanError(e); redraw(); } }
  }
  async function exportCSV(previous = false) {
    if (!meta || busy) return;
    const selected = meta;
    let saved = { ...meta };
    if (previous) {
      try {
        saved = await AhrefsStore.latest(selected.ctx, true);
        if (!saved) throw new Error('未找到完整结果');
      } catch (e) {
        if (selected === meta && !busy) { error = humanError(e); redraw(); }
        return;
      }
      if (selected !== meta || selectionRead || busy) return;
    }
    const columns = saved.kind === 'keywords' ? [['目标', () => new URL(saved.sourceUrl).searchParams.get('target')],
      ...saved.columns.map((name, i) => [name, r => r.values[i]]), ['关键词分析页','keywordUrl'],['排名网址','rankingUrls'],['源报表','sourceReport']] : [['目标','target'],['引用域名','domain'],['Links to target','linksToTarget'],['域名 DR','domainDR'],['Dofollow links','dofollowLinks'],
      ['引用页面标题','title'],['引用页面网址','referringUrl'],['目标网址','targetUrls'],['锚文本','anchor'],['上下文','context'],['DR','dr'],['UR','ur'],
      ['域名流量','domainTraffic'],['引用域名数','referringDomains'],['链接域名数','linkedDomains'],['外部链接数','externalLinks'],['页面流量','pageTraffic'],['关键词数','keywords'],['首次发现','firstSeen'],['最近发现','lastSeen'],['源报表','sourceReport']];
    const parts = ['\ufeff' + columns.map(c => csvCell(c[0])).join(',') + '\r\n'];
    try {
      for (let offset = 0; offset < saved.count; offset += 200) {
        const rows = await AhrefsStore.read(saved, offset, 200);
        if (rows.length !== Math.min(200, saved.count - offset)) throw new Error('本地记录数量不完整');
        parts.push(rows.map(r => columns.map(c => csvCell(typeof c[1] === 'function' ? c[1](r) : r[c[1]], true)).join(',')).join('\r\n') + '\r\n');
      }
      await AhrefsStore.read(saved, saved.count, 1); // 最后确认没有混入其他窗口的新进度。
      downloadBlob(`Ahrefs_${saved.kind === 'keywords' ? '全部关键词' : '引用链接'}_${(new URL(saved.sourceUrl).searchParams.get('target') || 'target').replace(/[^\w.-]/g, '_')}_${today()}.csv`, new Blob(parts, { type: 'text/csv;charset=utf-8' }));
    } catch (e) { if (selected === meta && !selectionRead && !busy) { error = humanError(e); redraw(); } }
  }
  $('#tab-ahrefs').onclick = () => setView('ahrefs');
  view.addEventListener('click', ev => {
    const act = ev.target.closest('[data-ah]')?.dataset.ah;
    if (!act || (selectionRead && act !== 'probe')) return;
    if (act !== 'start' && armed) { armed = null; redraw(); }
    if (act === 'start') run(false);
    else if (act === 'resume') run(true);
    else if (act === 'export' || act === 'previous') exportCSV(act === 'previous');
    else if (act === 'export-issues') exportIssues();
    else if (act === 'probe') probe();
    else if (act === 'stop' && runningTab !== null && !stopped) {
      stopped = true; redraw();
      call(runningTab, 'cancel').catch(() => {});
      if (worker !== null) call(worker, 'cancel').catch(() => {});
    }
  });
  if (S.view === 'ahrefs') probe(true);
  return { render: () => { view.innerHTML = markup(); }, onContext: () => probe(true), isReport };
})();
