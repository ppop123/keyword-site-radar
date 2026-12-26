/* global AhrefsStore */
// 只读取本机已完成的自然关键词报表。关键词行的流量不能当作整站或落地页的访问量。
const CompetitorAhrefs = (() => {
  const regions = new Intl.DisplayNames('en', {type:'region', fallback:'none'});

  function snapshot(job) {
    if (!Number.isSafeInteger(job.count) || !job.count || job.count !== job.total) return null;
    let u;
    try { u = new URL(job.sourceUrl); } catch { return null; }
    if (u.origin !== 'https://app.ahrefs.com' || u.pathname !== '/site-explorer/organic-keywords' ||
        u.username || u.password) return null;
    const params = u.searchParams;
    if (['mode', 'target', 'country', 'currentDate'].some(key => params.getAll(key).length > 1)) return null;
    const mode = params.get('mode') || 'domain';
    if (!['domain', 'subdomains'].includes(mode)) return null;
    const domain = (params.get('target') || '').trim().toLowerCase()
      .replace(/^https?:\/\//, '').replace(/\/$/, '').replace(/^www\./, '').replace(/\.$/, '');
    if (domain.length > 253 || !domain.includes('.') || /^[\d.]+$/.test(domain) ||
        domain.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    const country = (params.get('country') || '').toUpperCase();
    if (!/^[A-Z]{2}$/.test(country) || ['ZZ','WW','EU','UN'].includes(country) || !regions.of(country)) return null;
    // “今天”只代表已保存的采集日。后续重新打开时不能改成当天日期。
    if (!Number.isSafeInteger(job.updatedAt) || job.updatedAt <= 0 || job.updatedAt > Date.now()) return null;
    const d = new Date(job.updatedAt);
    const completed = [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
    const observed = params.get('currentDate') === 'today';
    const date = observed ? completed : params.get('currentDate');
    if (!/^[1-9]\d{3}-\d\d-\d\d$/.test(date) || date > completed) return null;
    const day = new Date(date + 'T00:00:00Z');
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0,10) !== date) return null;
    const columns = Array.isArray(job.columns) ? job.columns : [];
    const rank = columns.findIndex(c => /^(current )?(position|rank)$/i.test(c));
    if (rank < 0 || columns.filter(c => /^(current )?(position|rank)( \(\d+\))?$/i.test(c)).length !== 1) return null;
    const type = columns.findIndex(c => /^(position|ranking|traffic) type$/i.test(c));
    return {job, mode, rank, type, info:{source:'Ahrefs', domain, country, date, ...(observed ? {observed:true} : {})}};
  }

  function readRow(row, {job, info, mode, rank, type}) {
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
      const host = page.hostname.replace(/^www\./, '');
      if (host !== info.domain && !(mode === 'subdomains' && host.endsWith('.' + info.domain))) continue;
      page.search = page.hash = '';
      links.add(page.href);
    }
    const [url] = links;
    return links.size === 1 && url.length <= 1500 ? {keyword, position:+value, url} : null;
  }

  async function collect(knownIds = []) {
    const reports = [], warnings = [], known = new Set(knownIds), selected = new Map();
    let invalid = 0;
    for (const job of await AhrefsStore.keywordSnapshots()) {
      const capture = snapshot(job);
      if (!capture) { invalid++; continue; }
      const {domain, country, date} = capture.info;
      const key = [domain, country, date].join('|');
      // 同一站点同一天重采或换筛选时不拼接多个报表，以最后完成的一份为准。
      if (!selected.has(key) || job.updatedAt > selected.get(key).job.updatedAt) selected.set(key, capture);
    }
    if (invalid) warnings.push('已跳过 ' + invalid + ' 份 Ahrefs 报表。请用完整的单个国家或地区的域名报表，保留日期和当前排名列。');
    for (const capture of selected.values()) {
      const {job, info} = capture;
      const bytes = new TextEncoder().encode(JSON.stringify([job.key, job.runId, job.revision]));
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const id = 'ahrefs:' + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2,'0')).join('');
      if (known.has(id)) continue;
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
        continue;
      }
      if (rows.length < job.count) warnings.push(info.domain + ' 的 Ahrefs 报表有 ' +
        (job.count - rows.length) + ' 条记录无法确认关键词、排名或对应页面，已跳过。');
      if (rows.length) reports.push({id, ...info, rows});
    }
    return {reports, warnings};
  }
  return {collect};
})();
