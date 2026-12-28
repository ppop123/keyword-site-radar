// 侧栏和独立页面共用基线 CSV 字节规则及文件名。
(() => {
  const columns = [
    ['reportDomain','目标域名'],['pageAs','页面 AS'],['sourceTitle','源页面标题'],['sourceUrl','源页面 URL'],['anchorText','锚文本'],['targetUrl','目标 URL'],
    ['firstSeenDate','首次发现日期（UTC）'],['firstSeenTs','首次发现时间戳'],['firstSeenText','首次发现原文'],['sourceHost','来源主机'],['sourceSite','来源网站'],
    ['reusable','可复用'],['targetHost','目标主机'],['redirectUrl','跳转 URL'],['redirectCode','跳转状态码'],['capture','采集 ID'],['capturedAt','采集时间'],['page','采集页码'],
    ['captureCount','观测次数'],['firstCollectedAt','首次采集时间'],['lastCollectedAt','最近采集时间'],['reportUrl','报表筛选网址'],
    ['channelCategory','外链类型'],['channelAction','复用建议'],['autoReusable','自动建议复用'],['channelCondition','提交条件'],
    ['entryLabel','入口类型'],['entryUrl','入口网址'],['entryStatus','入口依据'],['channelReason','判断理由'],['peerCount','其他目标域名数'],
  ];
  function safeEntry(row) {
    try {
      const url = new URL(row.entryUrl);
      return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        (url.hostname === row.sourceSite || (url.hostname === 'www.' + row.sourceSite &&
          ReportHost.siteKey(url.hostname) === ReportHost.siteKey(row.sourceSite))) ? url.href : '';
    } catch { return ''; }
  }
  function csvValue(row,key) {
    if (key === 'entryUrl') return safeEntry(row);
    if (key === 'autoReusable' || key === 'reusable') return row[key] == null ? '' : Number(row[key]);
    return row[key];
  }
  const escape = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  function channelHTML(row) {
    if (!row.channelCategory) return '';
    const url = safeEntry(row);
    const entry = url ? '<a class="ext" target="_blank" rel="noopener noreferrer" href="'+escape(url)+'">'+escape(row.entryLabel)+' ↗</a>' : '';
    const peers = row.peerCount > 0 ? '同一来源还链到本机记录中的 '+row.peerCount+' 个目标域名。' : '';
    const notes = [row.channelReason, peers, row.entryStatus].filter(Boolean).map(escape).join(' ');
    return '<div class="bl-channel"><span>'+escape(row.channelCategory)+'</span>'+
      '<div><b class="'+(row.autoReusable?'bl-suggest':'')+'">'+escape(row.channelAction)+'</b> '+entry+'</div>'+
      '<details><summary>'+escape(url ? row.channelCondition+' · 依据' : '判断依据')+'</summary>'+notes+'</details></div>';
  }
  const csvCell = value => {
    let s = String(value??'');
    if (typeof value === 'string' && /^[\s\u0000-\u001f]*[=+\-@]/.test(s)) s = "'"+s;
    return /[",\r\n]/.test(s) ? '"'+s.replaceAll('"','""')+'"' : s;
  };
  // 只保存完整主机名。保留托管子域名，绝不把页面路径和参数写入历史。
  function targetHost(value) {
    if (!value || /\s/.test(value)) return '';
    try {
      const url = new URL(value.includes('://') ? value : 'https://' + value);
      const host = url.hostname.replace(/\.$/, '');
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /^[\d.]+$/.test(host) ||
          !host.includes('.') || host.length > 253 || !host.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) return '';
      return host;
    } catch { return ''; }
  }
  function recentTargets(onChange) {
    // 同站的 www 只占一格，按钮仍用最近查询的原主机打开对应报表。
    const history = window.createRecentQueries('bl-target-history-v1', d => targetHost(d) === d ? ReportHost.withoutWww(d) : '', onChange);
    return {
      remember: domain => domain && history.save(domain),
      clear: () => history.save(''),
      markup(disabled, current) {
        const warning = history.temporary ? '<small role="status">最近查询的变更仅在当前页面生效。</small>' : '';
        if (!history.items.length) return warning;
        const buttons = history.items.map(d => `<button class="fbtn" type="button" data-bl="recent" data-domain="${escape(d)}"
          title="查看 ${escape(d)} 的外链" ${current===d?'aria-current="true"':''} ${disabled?'disabled':''}>${escape(d)}</button>`).join('');
        return `<div class="bl-recent" role="group" aria-label="最近查询的目标域名">
          <div class="stat-row"><span>最近查询</span><button type="button" data-bl="clear-recent" aria-label="清空最近查询的域名">清空</button></div>
          <div class="chips">${buttons}</div></div>${warning}`;
      },
    };
  }
  const csvFileName = label => `域名外链_${(label||'全部').replace(/[^\p{L}\p{N}.-]/gu,'_').slice(0,80)}_${new Date().toISOString().slice(0,10)}.csv`;
  function verifyDrRevision(result, {drOrder, drRevision}) {
    const received = result.drRevision;
    if (drRevision && received !== drRevision) throw Error('DR4 已更新，请刷新后重试');
    if (typeof received === 'string' && /^(?:0|[0-9a-f]{64})$/.test(received)) return received;
    if (drOrder) throw Object.assign(Error('本机服务版本较旧，不支持 DR4 排序'), {code:'DR4_UNSUPPORTED'});
    if (received !== undefined) throw Error('本机服务返回的 DR4 版本无效');
  }
  async function findTargetDomains(request, query) {
    let result;
    try {
      result = await request('targets', {query});
    } catch (error) {
      if (error.status !== 404) throw error;
      // 旧服务使用采集记录接口，候选仍只包含保存过外链的域名。
      const domains = new Set();
      const filter = query ? {domain:query, domainMatch:'contains'} : {};
      let offset = 0, total;
      do {
        const page = await request('runs', {...filter, offset, limit:1000});
        if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total) ||
            (!page.items.length && offset < page.total)) throw Error('本机服务返回的采集记录无效');
        for (const item of page.items) {
          if (item?.rowCount > 0) domains.add(item.domain);
        }
        offset += page.items.length; total = page.total;
      } while (offset < total);
      result = {items:[...domains].sort()};
    }
    const {items} = result;
    if (!Array.isArray(items) || items.some(item => typeof item !== 'string' || !item)) {
      throw Error('本机服务返回的目标域名列表无效');
    }
    return items;
  }
  function renderTargetChoices(container, choices, select) {
    container.replaceChildren();
    if (choices.failed) return;
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    if (!choices.items) status.textContent = '正在查找已采集域名…';
    else if (!choices.items.length) status.textContent = '没有匹配的已采集域名';
    else status.textContent = `${choices.items.length} 个已采集域名`;
    container.append(status);
    if (!choices.items?.length) return;
    const list = document.createElement('ul');
    list.className = 'bl-target-options';
    for (const domain of choices.items) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn';
      button.textContent = domain;
      button.addEventListener('click', () => select(domain));
      item.append(button);
      list.append(item);
    }
    container.append(list);
  }
  window.SemBacklinksShared = Object.freeze({
    targetHost, recentTargets, columns, csvCell, csvValue, channelHTML, csvFileName, verifyDrRevision, findTargetDomains, renderTargetChoices,
  });
})();
