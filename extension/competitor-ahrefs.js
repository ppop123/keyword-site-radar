/* global AhrefsStore, ReportHost */
// 只读取本机已完成的自然关键词报表。关键词行的流量不能当作整站或落地页的访问量。
const CompetitorAhrefs = (() => {
  const regions = new Intl.DisplayNames('en', {type:'region', fallback:'none'});

  const singleMarket = code => /^[A-Z]{2}$/.test(code) && !['ZZ','WW','EU','UN'].includes(code) && !!regions.of(code);
  function source(job) {
    let u;
    try { u = new URL(job.sourceUrl); } catch { return null; }
    if (u.origin !== 'https://app.ahrefs.com' || u.pathname !== '/site-explorer/organic-keywords' ||
        u.username || u.password) return null;
    const params = u.searchParams;
    if (['mode', 'target', 'country', 'currentDate'].some(key => params.getAll(key).length > 1)) return null;
    const raw = (params.get('target') || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
    const host = raw.split('/')[0].replace(/\.$/, '');
    if (host.length > 253 || !host.includes('.') || /^[\d.]+$/.test(host) ||
        host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    const mode = params.get('mode') || 'domain';
    const country = (params.get('country') || '').toUpperCase();
    // “今天”只代表已保存的采集日。后续重新打开时不能改成当天日期。
    if (!Number.isSafeInteger(job.updatedAt) || job.updatedAt <= 0 || job.updatedAt > Date.now()) return null;
    const d = new Date(job.updatedAt);
    const completed = [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
    const observed = params.get('currentDate') === 'today';
    const date = observed ? completed : params.get('currentDate');
    const day = new Date(date + 'T00:00:00Z');
    const dated = /^[1-9]\d{3}-\d\d-\d\d$/.test(date) && date <= completed &&
      Number.isFinite(day.getTime()) && day.toISOString().slice(0,10) === date;
    const scoped = !raw.includes('/') && ['domain','subdomains'].includes(mode);
    // 只有重新采集时才能改用整站、指定市场或采集日，绝不改写原表的含义。
    return {target:host,domain:ReportHost.withoutWww(host),mode:scoped?mode:'domain',
      country:singleMarket(country)?country:'',date:dated?date:completed,observed,valid:scoped&&dated&&singleMarket(country)};
  }

  function snapshot(job, meta) {
    if (!meta?.valid || !Number.isSafeInteger(job.count) || job.count < 1 || job.count !== job.total) return null;
    const {mode,target,domain,country,date,observed} = meta;
    const columns = Array.isArray(job.columns) ? job.columns : [];
    const rank = columns.findIndex(c => /^(current )?(position|rank)$/i.test(c));
    if (rank < 0 || columns.filter(c => /^(current )?(position|rank)( \(\d+\))?$/i.test(c)).length !== 1) return null;
    const type = columns.findIndex(c => /^(position|ranking|traffic) type$/i.test(c));
    return {job, mode, rank, type, target, info:{source:'Ahrefs', domain, country, date, ...(observed ? {observed:true} : {})}};
  }

  function readRow(row, {job, target, mode, rank, type}) {
    if (!Array.isArray(row.values) || row.values.length !== job.columns.length ||
        /^(paid|paid search|ads?|sponsored|ppc)$/i.test(row.values[type])) return null;
    const keyword = typeof row.keyword === 'string' && row.keyword.trim().replace(/\s+/g,' ');
    const value = row.values?.[rank];
    if (!keyword || keyword.length > 300 || !/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < 1) return null;
    const links = new Set();
    for (const raw of String(row.rankingUrls || '').split('\n')) {
      if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\]/.test(raw)) continue;
      let page;
      try { page = new URL(raw); } catch { continue; }
      if (page.username || page.password || page.port) continue;
      if (!ReportHost.inReportScope(page.hostname, target, mode === 'subdomains')) continue;
      page.search = page.hash = '';
      links.add(page.href);
    }
    const [url] = links;
    return links.size === 1 && url.length <= 1500 ? {keyword, position:+value, url} : null;
  }

  const keyOf = ({domain,country,date}) => [domain,country,date].join('|');
  async function reportId(job) {
    const bytes = new TextEncoder().encode(JSON.stringify([job.key, job.runId, job.revision]));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return 'ahrefs:' + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2,'0')).join('');
  }
  function plan(repairs, knownIds, site) {
    const known = new Set(knownIds), unique = new Map();
    for (const task of repairs) {
      const country = task.country || (singleMarket(site?.country) ? site.country : '');
      const id = task.matches[country];
      if (id && known.has(id)) continue;
      const next = {...task,country,id};
      unique.set(keyOf(next),next);
    }
    return [...unique.values()];
  }

  async function collect(knownIds = []) {
    const reports = [], warnings = [], repairs = [], known = new Set(knownIds), selected = new Map();
    const available = new Map();
    function queue(meta) {
      if (!meta || !ReportHost.siteKey(meta.target)) {
        warnings.push('一份 Ahrefs 报表无法确认域名或来源，请从官方域名页重新采集。');
        return;
      }
      const {target,domain,country,date,mode} = meta;
      repairs.push({target,domain,country,date,mode});
    }
    for (const job of await AhrefsStore.keywordSnapshots()) {
      const meta = source(job);
      const capture = snapshot(job,meta);
      if (!capture) { queue(meta); continue; }
      const key = keyOf(capture.info);
      // 同一站点同一天重采或换筛选时不拼接多个报表，以最后完成的一份为准。
      if (!selected.has(key) || job.updatedAt > selected.get(key).job.updatedAt) selected.set(key, capture);
    }
    for (const capture of selected.values()) {
      const {job, info} = capture;
      const id = await reportId(job);
      const scope = [info.domain,info.date].join('|');
      if (!available.has(scope)) available.set(scope,{});
      const matches = available.get(scope);
      if (known.has(id)) { matches[info.country]=id; continue; }
      const rows = [];
      try {
        for (let offset = 0; offset < job.count; offset += 500) {
          const batch = await AhrefsStore.read(job, offset, 500);
          if (batch.length !== Math.min(job.count - offset, 500)) throw Error('未读到完整报表');
          for (const row of batch) {
            const result = readRow(row, capture);
            if (result) rows.push(result);
          }
        }
      } catch {
        warnings.push(info.domain + ' 的 Ahrefs 报表读取不完整，请重新检查。');
        queue(source(job));
        continue;
      }
      if (rows.length && rows.length < job.count) warnings.push(info.domain + ' 的 Ahrefs 报表有 ' +
        (job.count - rows.length) + ' 条记录无法确认关键词、排名或对应页面，已跳过。');
      if (rows.length) {
        matches[info.country]=id;
        reports.push({id, ...info, rows});
      } else queue(source(job));
    }
    for (const task of repairs) task.matches=available.get([task.domain,task.date].join('|')) || {};
    return {reports, warnings, repairs};
  }
  async function validatePage(job,rows) {
    const capture=snapshot(job,source(job));
    if (!capture) throw Error('请在 Ahrefs 显示当前排名列 Position，再点修复。');
    const valid=rows.map(row=>readRow(row,capture)).filter(Boolean);
    if (!valid.length) throw Error('请在 Ahrefs 显示当前排名和排名网址，再点修复。');
    return {id:await reportId(job),...capture.info,rows:valid};
  }
  return {collect,plan,validatePage,reportId};
})();
