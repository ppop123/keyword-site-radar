'use strict';
// 与 service/site_domains.py 共用同一份公共后缀快照，离线也能区分平台与租户。
globalThis.ReportHost = (() => {
  const sets = key => ReportSuffixes[key].map(words => new Set(words.split(' ')));
  const normal = sets('normal'), wild = sets('wild'), except = sets('except');
  function suffixLength(labels, includePrivate) {
    const has = (table, key) => table[0].has(key) || (includePrivate && table[1].has(key));
    const n = labels.length;
    for (let i = 0; i < n; ++i) {
      const name = labels.slice(i).join('.');
      if (has(except, name)) return n - i - 1;
      if (has(normal, name) || (i + 1 < n && has(wild, labels.slice(i + 1).join('.')))) return n - i;
    }
    return 0;
  }
  function siteKey(host) {
    const labels = host.toLowerCase().replace(/\.+$/, '').split('.');
    if (labels.length < 2 || labels.some(s => !s)) return null;
    const n = suffixLength(labels, false);
    if (!n || n >= labels.length) return null;
    const m = suffixLength(labels, true);
    return labels.slice(-(Math.max(n, m) + 1)).join('.');
  }
  function withoutWww(host) {
    host = host.toLowerCase().replace(/\.+$/, '');
    while (host.startsWith('www.') && host.slice(4).includes('.')) {
      const parent = host.slice(4);
      if (siteKey(host) !== siteKey(parent)) break;
      host = parent;
    }
    return host;
  }
  // 明细限定在原报表主机及其子域。www 别名只允许同名匹配，不能扩大子域范围。
  function inReportScope(host, target, includeSubdomains) {
    host = host.toLowerCase().replace(/\.$/, '');
    target = target.toLowerCase().replace(/\.$/, '');
    return host === target || withoutWww(host) === withoutWww(target) ||
      (includeSubdomains && host.endsWith('.' + target) && siteKey(host) === siteKey(target));
  }
  // 搜索保留原来的片段匹配。粘贴完整网址时，额外匹配同名的 www 别名。
  function matchDomain(query) {
    let exact;
    if (query.includes('.') && !/\s/.test(query)) {
      try {
        const url = new URL(query.includes('://') ? query : 'https://' + query);
        if (/^https?:$/.test(url.protocol) && !url.username && !url.password && siteKey(url.hostname))
          exact = withoutWww(url.hostname);
      } catch { /* 搜索词也可能是域名片段或行业名。 */ }
    }
    return host => host.includes(query) || (!!exact && withoutWww(host) === exact);
  }
  return Object.freeze({siteKey, withoutWww, inReportScope, matchDomain});
})();

const SIM = 'https://sim.3ue.co/#';
// 域名的新进非品牌关键词页
const domainUrl = (d) => `${SIM}/organicsearch/pageAnalysis/website-keyword-v2/*/999/28d?key=${encodeURIComponent(d)}` +
  `&pageFilter=${encodeURIComponent(JSON.stringify([{ url: d, searchType: 'domain' }]))}` +
  '&webSource=Total&IncludeBranded=false&IncludeNoneBranded=true&Change=New&selectedPageTab=Organic&comparedDuration=';
