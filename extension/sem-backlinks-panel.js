/* global API, S, view, render, esc, activeTab, semrushBacklinksUrl, scrollTop */
// 外链原始数据默认逐页落本机 SQLite。侧栏只保留当前 100 条预览。
(() => {
  const {targetHost, recentTargets, columns, csvCell, csvValue, channelHTML, csvFileName, verifyDrRevision, findTargetDomains, renderTargetChoices} = window.SemBacklinksShared;
  let shownQuery = null, targetPicker = null, manualScope = false;
  let openedDomain = '', operation = '', refused = '', drMessage = '';
  let reportTabId = null, opening = null, handoff = 0;
  let drBatch = null, channels = {}, analysis = null, poll = null;
  let discover = localStorage.getItem('bl-public-entries') !== 'off';
  const options = () => busy ? {} : {analyze:true, ...channels};
  function resetChannels() {
    channels = {};
    analysis = null;
    clearTimeout(poll);
  }
  function waitForEntries() {
    clearTimeout(poll);
    if (!analysis?.pending) return;
    poll = setTimeout(async () => {
      if (S.view !== 'backlinks' || targetPicker || busy || readError) return;
      if (loading || operation || document.hidden) return waitForEntries();
      const id = readId;
      try {
        const status = await request('entry-status',{});
        if (id !== readId || busy || S.view !== 'backlinks') return;
        if (loading || operation || (status.pending && status.generation===analysis?.generation)) return waitForEntries();
        // 入口变化可能令记录移出筛选范围，重读时从第一页开始。
        if (channels.channelAction || channels.autoReusable) offset=0;
        await load();
      } catch (e) { if (id === readId) { error=e.message;redraw();waitForEntries(); } }
    }, 3500);
  }
  // 切换视图只撤销自动跳转，本机查询仍然可以完成。
  function cancelHandoff() {
    ++handoff;
    opening = null;
  }
  let source = null, run = null, reportRun = null, runs = [], historyOffset = 0, historyTotal = 0, rows = [], total = 0, domainCount = 0;
  let draft = '', filter = {}, runId = '', offset = 0;
  let through = null, readError = false, sourceRead = 0;
  let firstSeenOrder = '', drOrder = '', onlyReusable = false;
  let shownOffset = 0, shownFirstSeenOrder = '', shownDrOrder = '', reusableRevision = null, drRevision = null;
  let busy = false, loading = false, stopped = false, error = '', phase = '', initialized = false, readId = 0, runningTab = null;
  const redraw = () => { if (S.view === 'backlinks') render(); };
  const recent = recentTargets(redraw);
  const report = url => { try { const u = new URL(url); return u.origin === 'https://sem.3ue.co' && u.pathname === '/analytics/backlinks/backlinks/' && u.searchParams.get('searchType') === 'domain'; } catch { return false; } };
  function context(url) {
    const u = new URL(url);
    u.searchParams.delete('__gmitm');
    const keys=[...u.searchParams.keys()];
    if (new Set(keys).size !== keys.length) throw Error('报表含重复筛选参数，请刷新报表后重试');
    ['__gmitm','page','offset'].forEach(k => u.searchParams.delete(k)); u.hash = '';
    const q = u.searchParams.get('q') || '';
    u.searchParams.set('q', new URL(q.includes('://') ? q : 'https://'+q).hostname.toLowerCase().replace(/\.$/,''));
    u.searchParams.sort(); return u.href;
  }
  const reportContext = url => {try{return context(url);}catch{return '';}};
  function matchesTarget(tab) {
    if (!openedDomain) return true;
    const url = reportContext(tab.url);
    return !!url && new URL(url).searchParams.get('q') === openedDomain;
  }
  function matchesDomain(tab) {
    return !!tab && tab.status === 'complete' && !tab.pendingUrl && matchesTarget(tab);
  }
  // 独立页切回插件后，活动标签是插件自己。只沿用本次跳转绑定的报表。
  async function currentReport() {
    const tab = await activeTab();
    if (report(tab?.url)) return tab;
    if (!openedDomain || reportTabId == null || tab?.url !== location.href) return null;
    const self = await chrome.tabs.getCurrent();
    if (!self || self.id !== tab.id) return null;
    const tabs = await chrome.tabs.query({currentWindow:true});
    // 导航未提交时保留原报表的绑定，是否允许采集仍由 matchesDomain 判断。
    return tabs.find(t => t.id === reportTabId && report(t.url) && matchesTarget(t)) || null;
  }
  async function openReport(active = true) {
    if (!openedDomain || opening || busy || operation) return;
    const domain = openedDomain, id = readId;
    const token = opening = {};
    const current = () => opening === token && openedDomain === domain && S.view === 'backlinks' && id === readId;
    try {
      const tabs = await chrome.tabs.query({currentWindow:true});
      if (!current() || view.hidden || document.hidden) return;
      const matches = tabs.filter(t => report(t.url) && matchesDomain(t));
      const existing = matches.find(t => t.active) || matches.find(t => t.id === reportTabId) || matches[0];
      // 已打开的同域报表保留用户的筛选条件。
      const tab = existing ? (active ? await chrome.tabs.update(existing.id,{active:true}) : existing)
        : await chrome.tabs.create({url:semrushBacklinksUrl(domain),active});
      if (!current()) return;
      reportTabId = tab.id;
      error = '';
      onContext();
    } catch (e) {
      if (current()) { error = '报表打开失败，请重试。' + e.message; redraw(); }
    } finally {
      if (opening === token) opening = null;
    }
  }
  chrome.tabs.onRemoved.addListener(id => {
    if (id !== reportTabId) return;
    reportTabId = null;
    if (openedDomain && S.view === 'backlinks') onContext();
  });
  chrome.tabs.onUpdated.addListener((id, info) => {
    if (S.view === 'backlinks' && (id === reportTabId || id === source?.id || id === S.tab?.id) && (info.url || info.status)) onContext();
  });
  // Chrome 有时已能查到 pendingUrl，却要等新页面提交才发 onUpdated。
  // 只检查可操作或正在跳转的报表。导航撤销也可能不发事件。
  let reportCheck, checkedSource = null, pendingFrom = null;
  function watchReport() {
    clearTimeout(reportCheck);
    const shown=source;
    if (busy || !shown || (!matchesTarget(shown) && !resumableRun() && !shown.pendingUrl && shown.status!=='loading')) return;
    reportCheck=setTimeout(async () => {
      if (S.view!=='backlinks' || busy || source!==shown) return;
      if (document.hidden || view.hidden) return watchReport();
      const tab=await chrome.tabs.get(shown.id).catch(()=>null);
      if (S.view!=='backlinks' || busy || source!==shown) return;
      if (!tab || tab.status!==shown.status || tab.pendingUrl!==shown.pendingUrl || tab.url!==shown.url) return onContext();
      watchReport();
    }, 1000);
  }
  function resumableRun() {
    // 本机记录可归并为 example.com。续采只认原报表（含 www 和全部筛选），不放宽新采集的域名限制。
    const expected = source?.status === 'complete' && !source.pendingUrl && reportContext(source.url);
    if (!expected) return null;
    return [run, reportRun].find(item => item?.state === 'paused' &&
      (!openedDomain || item.domain === openedDomain || matchesDomain(source)) && reportContext(item.url) === expected) || null;
  }
  async function request(action, body) {
    let response;
    try {
      response = await RadarLocal.request(API+'/sem-backlinks/'+action, {method:'POST', headers:{'Content-Type':'application/json','X-Page-Helper':'1'},
        body:JSON.stringify(body), signal:AbortSignal.timeout(30000)});
    } catch (e) { if (e.pairing) throw e; throw Error('本机服务没有响应，请启动服务后刷新；已保存的数据保留'); }
    const result = await response.json();
    if (!response.ok || result.error) {
      throw Object.assign(Error(result.error || `本机服务出错（HTTP ${response.status}）`), {status:response.status});
    }
    return result;
  }
  async function call(tabId, action, ...args) {
    if (stopped && action!=='cancel') throw Error('已暂停');
    await chrome.scripting.executeScript({target:{tabId},files:['sem-backlinks.js']});
    if (stopped && action!=='cancel') throw Error('已暂停');
    const [result] = await chrome.scripting.executeScript({target:{tabId},func:async (action,args) => {
      try { return {value:await window.__pkSemBacklinks[action](...args)}; }
      catch(error) { return {error:error.message}; }
    },args:[action,args]});
    if (!result?.result || result.result.error) throw Error(result?.result?.error || '采集页面已关闭或刷新，进度已保留');
    return result.result.value;
  }
  let checkpointRead = 0;
  async function readReportRun(reportUrl) {
    if (!reportUrl) return {run:null, checked:false};
    const revision = ++checkpointRead;
    try {
      const history = await request('runs', {reportUrl,limit:1});
      return {run:history.items[0] || null, checked:true, revision};
    } catch (e) {
      // 续采状态暂不可用时仍可查询外链，已确认的同报表记录保留。
      const keep = e.status !== 400 && reportRun && reportContext(reportRun.url) === reportUrl;
      return {run:keep ? reportRun : null, checked:false, revision};
    }
  }
  async function onContext(explicit = false) {
    const id = ++sourceRead;
    try {
      const tab = await currentReport();
      if (id !== sourceRead) return;
      const previousReport = matchesDomain(source) && reportContext(source.url);
      // 只复用已查完断点的报表。首次查询途中发生跳转，撤销后仍要补查。
      if (explicit || !tab || tab.id !== source?.id) pendingFrom = null;
      else if (tab.pendingUrl && source?.status === 'complete' && !source.pendingUrl) {
        pendingFrom = source === checkedSource ? reportContext(source.url) : null;
      }
      source = tab;
      watchReport(); // 读取本机断点期间也要响应没有 onUpdated 的导航。
      const activeReport = source?.status === 'complete' && !source.pendingUrl && reportContext(source.url);
      const returned = activeReport && activeReport === pendingFrom;
      if (!source?.pendingUrl && source?.status !== 'loading') pendingFrom = null;
      if (busy || operation) { redraw(); if (!busy) waitForEntries(); return; }
      if (!explicit && !loading && !readError && !targetPicker) waitForEntries();
      if (returned) {
        checkedSource = source;
        return redraw();
      }
      // 域名入口已发起本机查询。切换浏览器标签只更新采集条件，不换查询对象。
      if (openedDomain && !explicit) {
        // 加载中已能看到新 URL，等报表就绪再按筛选读取断点。重复事件以最后一次读取为准。
        if (activeReport) {
          const latest = await readReportRun(activeReport);
          if (id !== sourceRead || latest.revision !== checkpointRead || busy || operation) return;
          reportRun = latest.run;
          checkedSource = latest.checked ? source : null;
        }
        redraw();
        return;
      }
      if (targetPicker && (explicit || activeReport && activeReport !== previousReport)) {
        const picker = targetPicker;
        const latest = await readReportRun(activeReport);
        if (id !== sourceRead || (activeReport && latest.revision !== checkpointRead) || busy || operation || picker !== targetPicker) return;
        reportRun = latest.run;
        checkedSource = latest.checked ? source : null;
        if (explicit) await lookupTargets(picker.query);
        else redraw();
        return;
      }
      if (!initialized || explicit) {
        initialized = true;
        if (explicit) {through=null;reusableRevision=null;drRevision=null;if (drOrder || readError || channels.channelAction || channels.autoReusable) offset=0;}
        if (source && !manualScope) {
          draft = targetHost(new URL(source.url).searchParams.get('q'));
          filter = {domain:draft}; runId = ''; offset = 0; historyOffset = 0; through = null;reusableRevision=null;drRevision=null;
        }
        await load();
      } else if (!targetPicker && activeReport && activeReport !== previousReport) {
        await load();
      } else redraw(); // 打开来源链接不替换历史表格。
    } catch(e) {
      if (id !== sourceRead) return;
      source = null;
      if (!initialized) { loading = false; readError = true; }
      error = e.message; redraw();
    }
  }
  async function lookupTargets(query, moveFocus = false) {
    const id = ++readId;
    const picker = targetPicker = {query, items:null};
    loading = true; error = ''; redraw();
    try {
      picker.items = await findTargetDomains(request, query);
    } catch (e) {
      if (id !== readId) return;
      picker.failed = true; error = e.message;
    } finally {
      if (id === readId) {
        loading = false; redraw();
        if (moveFocus && document.hasFocus() && document.activeElement === document.body) {
          view.querySelector('.bl-target-options button')?.focus();
        }
      }
    }
  }
  function resetScope() {
    cancelHandoff();
    checkedSource = pendingFrom = null;
    reportTabId = null;
    ++sourceRead;
    source = run = reportRun = shownQuery = targetPicker = null;
    rows = []; runs = []; total = domainCount = historyTotal = 0;
    shownOffset = 0; shownFirstSeenOrder = shownDrOrder = firstSeenOrder = drOrder = '';
    resetChannels();
    onlyReusable = readError = false;
    refused = '';
    scrollTop('backlinks');
    S.tableScroll.backlinks = 0;
  }
  function openDomain(domain, openIfMissing = true) {
    if (busy || operation) {
      refused = domain;
      scrollTop('backlinks');
      redraw();
      return;
    }
    resetScope();
    initialized = manualScope = true;
    draft = openedDomain = domain;
    filter = {domain}; runId=''; offset=0; historyOffset=0; through=null; reusableRevision=null; drRevision=null;
    load(openIfMissing ? handoff : null, null, true);
  }
  function exitDomain() {
    if (busy || operation) return;
    resetScope();
    ++readId;
    openedDomain = draft = runId = error = '';
    manualScope = initialized = false;
    filter = {}; offset = historyOffset = 0;
    loading = true; redraw();
    onContext(true);
  }
  function selectTarget(domain) {
    if (busy || loading) return;
    openDomain(domain, false);
    onContext();
  }
  async function load(autoOpenId = null, analysisRevision = null, rememberTarget = false) {
    targetPicker = null;
    drMessage = '';
    const id = ++readId;
    const query = {filter:{...filter}, runId, onlyReusable, firstSeenOrder, drOrder, drRevision, channels:{...channels}};
    const historyScope = filter.domain ? {...filter} : {};
    const reportUrl = matchesDomain(source) && !busy ? reportContext(source.url) : '';
    loading = true; error = ''; redraw();
    try {
      const [result, history, currentRun] = await Promise.all([
        request('rows', {...options(), ...filter, ...(analysisRevision?{analysisRevision}:{}), ...(runId ? {runId} : {}), ...(through==null?{}:{through}), ...(firstSeenOrder?{firstSeenOrder}:{}), ...(drOrder?{drOrder}:{}), ...(drRevision?{drRevision}:{}), ...(onlyReusable&&reusableRevision?{reusableRevision}:{}), onlyReusable, offset, limit:100}),
        request('runs', {...historyScope,offset:historyOffset,limit:100}),
        readReportRun(reportUrl),
      ]);
      if (id !== readId) return;
      if (!result.analysis && Object.keys(channels).length) throw Error('服务不支持分析筛选，请清除筛选并重启本机服务。');
      if (analysisRevision && result.analysis?.revision!==analysisRevision) throw Error('外链分析已更新，请刷新后重试');
      analysis = result.analysis || null;
      const revision = verifyDrRevision(result, query);
      if (rememberTarget) {
        await recent.remember(query.filter.domain);
        if (id !== readId) return;
      }
      if (offset>0 && offset>=result.total) {
        drRevision=revision;offset=Math.max(0,Math.ceil(result.total/100)-1)*100;return load(null,analysis?.revision);
      }
      shownQuery=query;
      shownOffset=offset;shownFirstSeenOrder=firstSeenOrder;shownDrOrder=drOrder;
      reusableRevision=result.reusableRevision;drRevision=revision;
      rows = result.items; through=result.through; readError=false; total = result.total; domainCount = result.sourceDomainCount; runs = history.items; historyTotal = history.total;
      if (!busy) {
        run = runId ? runs.find(r => r.id === runId) || null : runs[0] || null;
        // 重复通知会得到新的标签对象，按实际断点请求的先后顺序判定结果。
        if (reportUrl && currentRun.revision === checkpointRead && matchesDomain(source) && reportUrl === reportContext(source.url)) {
          reportRun = currentRun.run;
          checkedSource = currentRun.checked ? source : null;
        }
        // 站点跳转和最近查询沿用相同规则。已采集过的空报表、手动查询和刷新都留在本机。
        if (autoOpenId === handoff && total === 0 && historyTotal === 0 && S.view === 'backlinks') openReport();
      }
    } catch (e) {
      if (id !== readId) return;
      if (rememberTarget && e.status === 400 && e.message === '域名后缀无效') {
        openedDomain = '';
        return lookupTargets(query.filter.domain, true);
      }
      if (e.code === 'DR4_UNSUPPORTED') {
        drOrder = ''; drRevision = null; firstSeenOrder = shownFirstSeenOrder;
      }
      error = e.message; readError = true;
    }
    finally { if (id === readId) { loading = false; redraw(); if (!busy && !readError) waitForEntries(); } }
  }
  async function guard(tab, expected) {
    const now = await chrome.tabs.get(tab.id);
    if (!report(now?.url) || context(now.url) !== expected || (now.pendingUrl && context(now.pendingUrl) !== expected)) {
      throw Error('采集页的域名或筛选已变化，请切回原报表后继续；已有数据保留');
    }
  }
  async function reloadReport(tab, expected) {
    const [old] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>document.readyState});
    if (!old?.documentId) throw Error('无法确认报表文档，请更新 Chrome 后重试');
    if (stopped) return;
    await chrome.tabs.reload(tab.id);
    const deadline = Date.now()+30000;
    while (!stopped && Date.now()<deadline) {
      await guard(tab,expected);
      if (stopped) return;
      const current = await chrome.tabs.get(tab.id);
      if (current.status === 'complete' && !current.pendingUrl) {
        let fresh;
        try { [fresh] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>document.readyState}); }
        catch { /* 导航正在切换文档，继续等待；guard 会单独处理关闭和换页。 */ }
        if (fresh?.documentId && fresh.documentId !== old.documentId && fresh.result === 'complete') return;
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    if (!stopped) throw Error('刷新报表超时，进度已保留，请稍后继续');
  }
  async function collect(resume) {
    if (busy || loading || (resume ? !resumableRun() : !matchesDomain(source))) return;
    const shown = source && {...source};
    const resumeCandidate = resume ? resumableRun() : null;
    busy = true; stopped = false; error = ''; phase = '正在刷新报表'; ++sourceRead; redraw();
    try {
      source = await currentReport();
      if (!source) throw Error('请切到 Semrush 域名外链报表后采集');
      if (resume ? !resumableRun() : !matchesDomain(source)) throw Error(`请先打开 ${openedDomain} 的外链报表再采集`);
      if (!shown || shown.id!==source.id || context(shown.url)!==context(source.url)) {
        throw Error('当前报表已切换，请确认后再次采集');
      }
      const tab = {...source}, expected = context(tab.url);
      runningTab = tab.id;
      if (resume && (!resumeCandidate || context(resumeCandidate.url)!==expected)) throw Error('请切回这次采集的原报表及相同筛选后继续');
      if (resumeCandidate) run = resumeCandidate;
      await navigator.locks.request('page-helper-sem-backlinks', {ifAvailable:true}, async lock => {
        if (!lock) throw Error('另一个侧栏正在采集外链，请等待它结束');
        await guard(tab, expected);
        if (stopped) return;
        // 刷新并确认新的 Chrome documentId，避免新筛选 URL 配上旧表格。
        await reloadReport(tab,expected);
        if (stopped) return;
        await call(tab.id,'reset');
        if (stopped) return;
        let initial = await call(tab.id,'read');
        if (stopped) return;
        if (resume) {
          run = await request('get',{id:run.id});
          if (stopped || run.state==='complete') return;
          await guard(tab,expected);
          if (stopped) return;
          await call(tab.id,'move',Math.max(1,run.savedPages));
          if (stopped) return;
          const last = await call(tab.id,'read',Math.max(1,run.savedPages));
          await guard(tab,expected);
          if (stopped) return;
          if (context(last.url)!==expected) throw Error('采集页筛选已变化');
          if (run.savedPages) run=await request('verify',{...last,id:run.id,revision:run.revision});
        } else {
          await guard(tab,expected);
          if (stopped) return;
          await call(tab.id,'move',1);
          if (stopped) return;
          initial = await call(tab.id,'read',1);
          await guard(tab,expected);
          if (stopped) return;
          if (context(initial.url)!==expected) throw Error('采集页筛选已变化');
          run=await request('start',{url:initial.url,totalPages:initial.totalPages,totalRows:initial.totalRows,pageSize:initial.pageSize});
        }
        resetChannels(); onlyReusable=false;
        manualScope=!!openedDomain;draft=openedDomain||new URL(expected).searchParams.get('q')||run.domain;filter={domain:draft};runId='';offset=0;historyOffset=0;through=null;reusableRevision=null;drRevision=null;
        recent.remember(draft);
        while (!stopped && run.savedPages<run.totalPages) {
          const page=run.savedPages+1;
          phase=`正在读取第 ${page} 页`;redraw();
          await guard(tab,expected);
          if (stopped) break;
          await call(tab.id,'move',page);
          if (stopped) break;
          const snapshot=await call(tab.id,'read',page);
          await guard(tab,expected);
          if (stopped) break;
          if (context(snapshot.url)!==expected) throw Error('采集页筛选已变化');
          phase=`正在保存第 ${page} 页`;redraw();
          // 本页记录与断点同一事务提交，成功之后才允许翻页。
          run=await request('page',{...snapshot,id:run.id,revision:run.revision,discoverEntries:discover});
          through=null;reusableRevision=null;drRevision=null;await load();
        }
      });
    } catch(e) { if (!stopped) error=e.message; }
    finally {
      busy=false;runningTab=null;phase='';const problem=error || run?.entryWarning;
      const pending = load(), id = readId;
      await pending;
      if (id === readId && problem) { error=problem; redraw(); }
    }
  }
  const date = value => new Date(value).toLocaleString('zh-CN',{hour12:false});
  const href = (url,label) => `<a class="ext" href="${esc(url)}" title="${esc(url)}">${esc(label)}</a>`;
  const status = (r, live = false) => `${r.rowCount} 条 · ${r.savedPages} / ${r.totalPages} 页 · ${live ? (stopped?'正在暂停':'正在采集') : r.state === 'complete' ? '已采完' : '已暂停'}`;
  async function fillDr() {
    if (busy || loading || readError || !shownQuery || !total) return;
    const query = {...shownQuery.filter, ...shownQuery.channels, ...(analysis?.revision ? {analyze:true,analysisRevision:analysis.revision} : {}), onlyReusable:shownQuery.onlyReusable, through};
    if (shownQuery.runId) query.runId = shownQuery.runId;
    if (query.onlyReusable) query.reusableRevision = reusableRevision;
    const scope = JSON.stringify(query);
    if (drBatch?.scope === scope) query.after = drBatch.after;
    operation = '正在补齐 DR4';
    loading = true; error = drMessage = ''; redraw();
    try {
      const result = await request('dr4', query);
      drBatch = result.nextAfter ? {scope, after:result.nextAfter} : null;
      if (result.updated) {
        drRevision = null;
        if (drOrder) offset = 0;
        await load();
        if (readError) return;
      }
      drMessage = result.queried || result.missing ? `已更新 ${result.updated} 个来源域名的 DR4` : '所有可查来源都已有 DR4';
      if (result.missing) drMessage += `，还有 ${result.missing} 个未更新`;
      if (result.nextAfter) drMessage += '，再点一次继续';
    } catch (e) {
      error = e.status === 404 ? '请先重启新版服务，再补齐 DR4' : e.message;
    } finally {
      loading = false; operation = ''; redraw();
    }
  }
  async function markReusable(el) {
    if (busy || loading || readError) return;
    loading=true;operation='正在保存标记';error='';redraw();
    try { await request('reusable',{sourceUrl:el.dataset.url,reusable:el.getAttribute('aria-pressed')!=='true'}); }
    catch(e) {operation='';error=e.message;loading=false;redraw();return;}
    operation='';
    reusableRevision=null;
    await load();
  }
  function fullPageHref() {
    const params = new URLSearchParams();
    if (shownQuery.filter.domain) params.set('q',shownQuery.filter.domain);
    if (shownQuery.runId) params.set('run',shownQuery.runId);
    if (shownQuery.onlyReusable) params.set('reusable','1');
    for (const [name, v] of Object.entries(shownQuery.channels)) params.set(name, v === true ? '1' : v);
    if (shownQuery.firstSeenOrder) params.set('order',shownQuery.firstSeenOrder);
    if (shownQuery.drOrder) params.set('dr',shownQuery.drOrder);
    else if (shownOffset) params.set('page',String(shownOffset/100+1));
    return 'backlinks.html' + (params.size ? '?' + params : '');
  }
  function showChannels(disabled) {
    if (!analysis && !Object.keys(channels).length) return shownQuery && !loading && !busy ? '<small>自动分类不可用，请重启新版服务。</small>' : '';
    const select = (attr,label,key,counts) => {
      const values = {...counts};
      if (channels[key]) values[channels[key]] ??= 0;
      return '<select data-bl="'+attr+'" aria-label="'+label+'" '+disabled+'><option value="">'+label+'</option>'+
        Object.entries(values).map(([v,n])=>'<option '+(channels[key]===v?'selected':'')+' value="'+esc(v)+'">'+esc(v)+' · '+n+'</option>').join('')+'</select>';
    };
    const a = analysis || {};
    const note = a.pending ? '正查找 '+a.pending+' 个来源站的入口…' :
      [a.discovered ? '首页线索 '+a.discovered+' 站' : '',a.failed ? '访问失败 '+a.failed+' 站' : '',a.warning].filter(Boolean).join(' · ');
    const canFind = (!runId || run?.state === 'complete') && !a.pending && filter.domain && a.available &&
      !onlyReusable && !Object.keys(channels).length;
    return `<div class="bl-analysis">
      <div class="bl-history">${select('channel-category','全部外链类型','channelCategory',a.categoryCounts)}
      ${select('channel-action','全部复用建议','channelAction',a.actionCounts)}</div>
      <div class="bl-actions"><label class="bl-reuse-filter"><input type="checkbox" data-bl="auto-reusable" ${channels.autoReusable?'checked':''} ${disabled}>只看建议复用 · ${a.autoCount||0}</label>
      <label class="bl-reuse-filter"><input type="checkbox" data-bl="only-reusable" ${onlyReusable?'checked':''} ${disabled}>只看手动标记</label>
      ${Object.keys(channels).length?'<button data-bl="clear-channels" class="bl-source" '+disabled+'>清除分析筛选</button>':''}</div>
      ${note || canFind ? `<div class="bl-actions"><small role="status">${esc(note)}</small>${canFind?`<button class="bl-source" data-bl="find-entries" ${disabled||readError?'disabled':''} title="联网访问已采完的来源站公开首页，每次最多 ${a.batch} 站">联网补查入口 · 最多 ${Math.min(a.batch,a.available)} 站</button>`:''}</div>`:''}
    </div>`;
  }
  async function findEntries() {
    if (busy || loading || !filter.domain || readError) return;
    loading = true; operation = '正在查找入口'; error = ''; redraw();
    try {
      const result = await request('find-entries',runId ? {runId} : {domain:filter.domain,through});
      operation = ''; await load();
      if (!result.queued) { drMessage = '这次采集暂无可补查的站点。'; redraw(); }
    } catch (e) { error = e.message; operation = ''; loading = false; redraw(); }
  }
  function markup() {
    const disabled = busy || loading ? 'disabled' : '';
    const sortHeader = (key, label, order) =>
      `<th scope="col" aria-sort="${order==='desc'?'descending':order==='asc'?'ascending':'none'}"><button type="button" class="dom-sort bl-sort" data-bl="sort-${key}" ${disabled||readError?'disabled':''}><svg${order==='desc'?' class="down"':''} width="8" height="8" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${order?'m2 8 4-4 4 4':'m2 4 4-4 4 4M2 8l4 4 4-4'}"></path></svg>${label}</button></th>`;
    const rangeStart = shownOffset + 1;
    const rangeEnd = Math.min(shownOffset + 100, total);
    const range = rangeStart === rangeEnd ? rangeStart : `${rangeStart}–${rangeEnd}`;
    const pagination = total ? `<nav class="bl-pagination" aria-label="外链分页">
      <span class="bl-page-range"><strong>${range}</strong> / ${total} 条</span>
      <div class="bl-page-controls">
        <button class="btn bl-page-button" type="button" data-bl="prev" aria-label="上一页" title="上一页" ${disabled||readError||shownOffset===0?'disabled':''}></button>
        <span>第 ${Math.floor(shownOffset/100)+1} / ${Math.ceil(total/100)} 页</span>
        <button class="btn bl-page-button" type="button" data-bl="next" aria-label="下一页" title="下一页" ${disabled||readError||shownOffset+100>=total?'disabled':''}></button>
      </div>
    </nav>` : '';
    const reportDomain = source ? new URL(source.url).searchParams.get('q') : '';
    const resumeCandidate = resumableRun();
    const collectionRun = busy ? run : resumeCandidate || run;
    const uncollected = openedDomain && !readError && !onlyReusable && !runId && !total && !historyTotal;
    const ready = matchesDomain(source);
    const header = `<div class="list ahrefs-list bl-list"><section class="card bl-collection">
      <div class="bl-collection-head"><h2>域名外链</h2>
      <div class="bl-actions">${busy ? `<button class="btn primary" data-bl="stop" ${stopped?'disabled':''}>${stopped?'正在暂停':'暂停'}</button>` :
        openedDomain && !ready ? '' : `<button class="btn primary" data-bl="start" ${!ready || loading?'disabled':''}>采集</button>`}
        ${!busy && collectionRun?.state === 'paused' ? `<button class="btn" data-bl="resume" ${resumeCandidate&&!loading?'':'disabled'} title="切回原报表及相同筛选继续">继续采集</button>` : ''}
        <button class="btn" data-bl="refresh" ${disabled}>刷新</button></div></div>
      ${ready ? `<label class="bl-reuse-filter"><input type="checkbox" data-bl="discover" ${discover?'checked':''} ${disabled}>采完后从来源站公开首页查找入口（最多 ${analysis?.batch||80} 站）</label>` : ''}
      ${refused ? `<p role="alert">${busy || operation ? (busy ? '正在采集' : operation) + '，' : ''}未切到 ${esc(refused)}。
        <button type="button" class="btn" data-bl="retry-domain" ${busy||operation?'disabled':''}>重新查看</button></p>` : ''}
      ${openedDomain ? `<p ${uncollected?'data-bl-results role="status"':''}><strong>${esc(openedDomain)}</strong> · ${uncollected ? (busy?'正在采集':loading?'正在查本机记录…':'尚未采集'):'本机历史'}</p>
        ${uncollected && !loading && !busy ? `<p>${ready?'确认报表筛选条件后，点「采集」保存到本机。':'打开报表后，回到这里点「采集」。'}</p>` : ''}
        <div class="bl-actions">${busy || loading || operation ? '' : `<a class="btn ${ready?'outline':'primary'}" data-bl="report" href="${esc(semrushBacklinksUrl(openedDomain))}">${ready?'查看报表':'打开 Semrush 外链报表'}</a>`}
        <button type="button" class="btn" data-act="watch-go" data-domain="${esc(openedDomain)}" ${busy||operation?'disabled':''}>竞对</button>
        <button type="button" class="btn" data-bl="exit-domain" ${busy||operation?'disabled':''}>返回查询</button></div>`
        : reportDomain && reportDomain !== collectionRun?.domain ? `<p>当前报表 · ${esc(reportDomain)}</p>` : ''}
      ${collectionRun || busy ? `<p data-bl-status role="status">${collectionRun?esc(collectionRun.domain+' · '+status(collectionRun,busy)):''}${busy?esc((collectionRun?' · ':'')+phase):''}</p>`
        : !reportDomain && !openedDomain ? '<p>打开 Semrush 外链报表开始采集</p>' : ''}
      ${error ? `<p role="alert">${esc(error)}</p>` : ''}
    </section>`;
    const search = `<section class="card bl-query-card"><form class="bl-query" data-bl="form">
      <input class="search" data-bl="query" aria-label="目标域名" placeholder="输入目标域名或片段" autocomplete="off" value="${esc(draft)}" ${disabled}>
      <button class="btn" data-bl="find" type="submit" ${disabled}>查询</button></form>
      ${recent.markup(disabled || operation, !targetPicker && filter.domain)}`;
    if (uncollected) return header + search + '</section></div>';
    return header + search + `${targetPicker ? '</section><section class="bl-target-picker" aria-label="已采集目标域名"></section></div>' : `
      ${filter.domain && runs.length ? `<label class="bl-history">采集记录 <select data-bl="history" aria-label="外链采集记录" ${disabled}><option value="">全部历史（去重）</option>${runs.map(r=>`<option value="${r.id}" ${r.id===runId?'selected':''}>${esc(date(r.createdAt)+' · '+status(r))}</option>`).join('')}</select></label>${historyTotal>100?`<div class="bl-actions"><button class="btn" data-bl="older" ${disabled||historyOffset+100>=historyTotal?'disabled':''}>更早记录</button><button class="btn" data-bl="newer" ${disabled||historyOffset===0?'disabled':''}>较新记录</button><span>${historyOffset+1}–${Math.min(historyOffset+100,historyTotal)} / ${historyTotal}</span></div>`:''}` : ''}
      ${showChannels(disabled)}
      <div class="bl-result-bar">
        <div class="bl-result-meta"><p data-bl-results role="status">${readError?(shownQuery?'读取失败，保留上次结果':'读取失败，请刷新重试'):loading?'正在读盘…':`${total} 条外链 · ${domainCount} 个目标域名${runId?' · 本次原始记录':' · 历史汇总（去重）'}`}</p>
          <div class="bl-result-notes">
            ${shownQuery && !runId ? '<small>未再次采到不代表外链消失</small>' : ''}
            ${rows.length ? '<small class="bl-dr-credit">Domain Rating by <a class="ext" href="https://ahrefs.com/">Ahrefs</a></small>' : ''}
          </div>
        </div>
        <div class="bl-actions bl-result-actions">
          ${total ? `<button class="btn" data-bl="fill-dr" title="通过 Ahrefs 补齐当前结果中缺失或过期的来源评分" ${disabled || readError?'disabled':''}>${operation==='正在补齐 DR4'?'查询中…':'补齐 DR4'}</button>` : ''}
          ${!analysis && !Object.keys(channels).length ? `<label class="bl-reuse-filter"><input type="checkbox" data-bl="only-reusable" ${onlyReusable?'checked':''} ${disabled}>只看手动标记</label>` : ''}
          <button class="btn" data-bl="export" ${disabled || readError || !total?'disabled':''}>导出 CSV</button>
          ${shownQuery ? `<a class="ext" aria-label="在独立页面打开" href="${esc(fullPageHref())}">独立页</a>` : ''}
        </div>
      </div>
      ${drMessage ? `<p role="status">${esc(drMessage)}</p>` : ''}
    </section>${pagination}${rows.length ? `<div class="ah-table-wrap bl-table" tabindex="0" aria-label="外链数据，可左右滚动">
      <table><colgroup>${['source-url','as','dr','date','target-url'].map(c=>`<col class="bl-col-${c}">`).join('')}</colgroup>
        <thead><tr><th scope="col">源页面 URL</th><th scope="col">页面 AS</th>
          ${sortHeader('dr','来源 DR4',shownDrOrder)}${sortHeader('date','首次发现日期（UTC）',shownFirstSeenOrder)}
          <th scope="col">目标 URL</th></tr></thead>
        <tbody>${rows.map(r=>`<tr><td>${href(r.sourceUrl,r.sourceUrl)}${channelHTML(r)}<button class="btn bl-reuse" data-bl="reuse" data-url="${esc(r.sourceUrl)}" aria-pressed="${r.reusable}" ${disabled||readError?'disabled':''}>${r.reusable?'已手动标记 ✓':'手动标记'}</button></td>
          <td class="num">${r.pageAs??'—'}</td><td class="bl-rating num" title="${r.sourceDrAt ? '评分日期 '+new Date(r.sourceDrAt).toISOString().slice(0,10)+' · ' : ''}${esc(r.sourceSite)}"><span>${Number.isFinite(r.sourceDr)?r.sourceDr:'—'}</span></td>
          <td>${esc(r.firstSeenDate||r.firstSeenText||'—')}</td><td>${href(r.targetUrl,r.targetUrl)}</td></tr>`).join('')}</tbody>
      </table></div>` : loading || readError ? '' : (onlyReusable || Object.keys(channels).length) ? '<section class="card"><p>没有同时满足这些筛选条件的外链。</p></section>' : historyTotal && openedDomain && !onlyReusable && !runId ? '<section class="card"><p>已有采集记录，当前没有可展示的外链。</p></section>' : '<section class="card"><p>没有匹配的本地记录。请先采集，或换一个目标域名。</p></section>'}</div>`}`;
  }
  async function exportCsv() {
    if (busy || loading || readError) return;
    const selected = {...filter,...(runId?{runId}:{})};
    operation = '正在导出';
    const ordering = {...options(),...(analysis?.revision?{analysisRevision:analysis.revision}:{}),...(firstSeenOrder?{firstSeenOrder}:{}), ...(drOrder?{drOrder}:{}), onlyReusable};
    loading = true; error = ''; redraw();
    try {
      const chunks = ['\uFEFF'+columns.map(([,label])=>label).join(',')+'\r\n'];
      let start = 0, expected, markerRevision=reusableRevision, ratingRevision=drRevision;
      const snapshotThrough=through;
      do {
        const result = await request('rows',{...selected,...ordering,...(markerRevision?{reusableRevision:markerRevision}:{}),...(ratingRevision?{drRevision:ratingRevision}:{}),offset:start,limit:500,...(snapshotThrough==null?{}:{through:snapshotThrough})});
        const revision = verifyDrRevision(result, {drOrder, drRevision:ratingRevision});
        if (result.analysis?.revision !== analysis?.revision) throw Error('外链分析已更新，请刷新后重新导出');
        ratingRevision ??= revision;
        expected ??= result.total;markerRevision ??= result.reusableRevision;
        if (result.total !== expected || (!result.items.length && start < expected)) throw Error('导出范围发生变化，请重试');
        chunks.push(...result.items.map(row=>columns.map(([key])=>csvCell(csvValue(row,key))).join(',')+'\r\n'));
        start += result.items.length;
      } while(start < expected);
      const url = URL.createObjectURL(new Blob(chunks,{type:'text/csv;charset=utf-8'}));
      const a = document.createElement('a'); a.href=url; a.download=csvFileName(Object.values(selected)[0]||'全部');
      a.click(); setTimeout(()=>URL.revokeObjectURL(url),60000);
    } catch(e) { error = e.message; }
    finally { operation = ''; loading = false; redraw(); waitForEntries(); }
  }
  view.addEventListener('click', ev => {
    const el = ev.target.closest('[data-bl]'); if (!el || el.disabled) return;
    const act = el.dataset.bl;
    if (act === 'report') {
      ev.preventDefault();
      openReport(!(ev.metaKey || ev.ctrlKey));
    }
    if (act === 'exit-domain') exitDomain();
    if (act === 'retry-domain' && refused) { openDomain(refused); onContext(); }
    if (act === 'start') collect(false);
    if (act === 'resume') collect(true);
    if (act === 'stop') {
      stopped = true;
      const id = sourceRead;
      if (runningTab != null) call(runningTab,'cancel').catch(e => {
        if (busy && id === sourceRead) { error = e.message; redraw(); }
      });
      redraw();
    }
    if (act === 'refresh') onContext(true).catch(e=>{error=e.message;redraw();});
    if (act === 'find-entries') findEntries();
    if (act === 'clear-channels' && !busy && !loading) {channels={};offset=0;load();}
    if (act === 'fill-dr') fillDr();
    if (act === 'export') exportCsv();
    if (act === 'reuse') markReusable(el);
    if ((act === 'sort-date' || act === 'sort-dr') && !busy && !loading && !readError) {
      firstSeenOrder=act==='sort-date'?(shownFirstSeenOrder==='desc'?'asc':'desc'):'';
      drOrder=act==='sort-dr'?(shownDrOrder==='desc'?'asc':'desc'):'';
      drRevision=null;offset=0;load();
    }
    if ((act === 'older' || act === 'newer') && !busy && !loading) {
      historyOffset+=act==='older'?100:-100;
      runId='';through=null;reusableRevision=null;drRevision=null;offset=0;
      load();
    }
    if (act === 'recent' && !busy && !loading && !operation) { openDomain(el.dataset.domain); onContext(); }
    if (act === 'clear-recent') recent.clear();
    if ((act === 'prev' || act === 'next') && !busy && !loading) { offset=shownOffset+(act==='next'?100:-100);load(null,analysis?.revision); }
  });
  view.addEventListener('input', ev => { if (ev.target.dataset.bl === 'query') draft = ev.target.value; });
  view.addEventListener('change', ev => {
    const key = {'auto-reusable':'autoReusable','channel-category':'channelCategory','channel-action':'channelAction'}[ev.target.dataset.bl];
    if (key && !busy && !loading) {
      const value = key === 'autoReusable' ? ev.target.checked : ev.target.value;
      if (value) channels[key]=value;
      else delete channels[key];
      offset=0;load();
    }
    if (ev.target.dataset.bl === 'discover') {
      discover=ev.target.checked;localStorage.setItem('bl-public-entries',discover?'on':'off');
    }
    if (ev.target.dataset.bl === 'only-reusable') { onlyReusable=ev.target.checked;offset=0;through=null;reusableRevision=null;drRevision=null;load(); }
    if (ev.target.dataset.bl === 'history') { runId=ev.target.value;offset=0;through=null;reusableRevision=null;drRevision=null;load(); }
  });
  view.addEventListener('submit', ev => {
    if (ev.target.dataset.bl !== 'form') return;
    ev.preventDefault(); if(busy||loading) return;
    const q = draft.trim();
    const domain = targetHost(q);
    if (domain) return selectTarget(domain);
    openedDomain = refused = '';
    lookupTargets(q, ev.target.contains(document.activeElement));
  });
  window.SemBacklinksPanel = {
    render() {
      view.innerHTML = markup();
      watchReport();
      if (targetPicker) {
        const picker = view.querySelector('.bl-target-picker');
        renderTargetChoices(picker, targetPicker, selectTarget);
        if (targetPicker.items?.length) window.CompetitorPanel?.bindBatch(picker.querySelector('p'), '外链 · 目标域名', targetPicker.items);
      }
    },
    onContext, openDomain, cancelHandoff,
  };
})();
