// 侧栏和独立页面共用基线 CSV 字节规则及文件名。
(() => {
  const columns = [
    ['reportDomain','目标域名'],['pageAs','页面 AS'],['sourceTitle','源页面标题'],['sourceUrl','源页面 URL'],['anchorText','锚文本'],['targetUrl','目标 URL'],
    ['firstSeenDate','首次发现日期（UTC）'],['firstSeenTs','首次发现时间戳'],['firstSeenText','首次发现原文'],['sourceHost','来源主机'],['sourceSite','来源网站'],
    ['reusable','可复用'],['targetHost','目标主机'],['redirectUrl','跳转 URL'],['redirectCode','跳转状态码'],['capture','采集 ID'],['capturedAt','采集时间'],['page','采集页码'],
    ['captureCount','观测次数'],['firstCollectedAt','首次采集时间'],['lastCollectedAt','最近采集时间'],['reportUrl','报表筛选网址'],
  ];
  const csvCell = value => {
    let s = String(value??'');
    if (typeof value === 'string' && /^[\s\u0000-\u001f]*[=+\-@]/.test(s)) s = "'"+s;
    return /[",\r\n]/.test(s) ? '"'+s.replaceAll('"','""')+'"' : s;
  };
  const kinds = {domain:'目标域名', sourceSite:'来源网站', sourceUrl:'来源页面'};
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
    kinds, columns, csvCell, csvFileName, verifyDrRevision, findTargetDomains, renderTargetChoices,
  });
})();
