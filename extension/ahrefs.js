// 官方 Ahrefs DOM reader：只读可见报表与页面提供的链接，不调用内部 API。
(() => {
  if (window.__pkAhrefs?.version === 13) return;
  window.__pkAhrefs?.cancel();
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  const text = el => norm(el?.innerText);
  const headers = t => [...(t.tHead?.rows[0]?.cells || [])].map(c => norm(c.textContent));
  function quantity(s) {
    const raw = norm(s), match = raw.match(/^((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)\s*([KMB])?$/i);
    if (!match || (!match[2] && match[1].includes('.'))) return null;
    const [whole, fraction = ''] = match[1].replace(/,/g, '').split('.');
    const places = match[2] ? { K: 3, M: 6, B: 9 }[match[2].toUpperCase()] : 0;
    // 按十进制补零，避免 16.1 * 1000 得到 16100.000000000002。
    if (fraction.length > places) return null;
    const value = Number(whole + fraction.padEnd(places, '0'));
    return Number.isSafeInteger(value) ? { value, exact: !match[2] } : null;
  }
  const tables = () => [...document.querySelectorAll('table')];
  const bodyRows = t => [...t.tBodies].flatMap(b => [...b.rows]);
  const external = cell => [...(cell?.querySelectorAll('a[href]') || [])].filter(a => /^https?:/.test(a.href) && new URL(a.href).hostname !== 'app.ahrefs.com');
  const count = (root, label) => {
    const match = norm(root).match(new RegExp(`(?:^|\\s)([\\d,.]+\\s*[KMB]?) ${label}(?:\\s|$)`, 'i'));
    return match ? quantity(match[1]) : null;
  };
  function main() {
    const t = tables().find(t => { const h = headers(t); return h.includes('Domain') && h.includes('Links to target'); });
    if (!t) return null;
    const h = headers(t), at = name => h.indexOf(name);
    const total = [...document.querySelectorAll('h1,h2,h3,h4')].map(e => count(e.textContent, 'domains?')).find(n => n !== null);
    if (total && !total.exact) throw new Error('域名总数仅显示缩写，无法核对全部分页，已暂停');
    const domains = bodyRows(t).flatMap(tr => {
      const cells = [...tr.cells], a = external(cells[at('Domain')])[0];
      if (!a || tr.closest('table') !== t) return [];
      const linksText = text(cells[at('Links to target')]), links = quantity(linksText);
      if (links === null) throw new Error('Links to target 条数无法识别，已暂停');
      return [{ domain: new URL(a.href).hostname, dr: text(cells[at('DR')]), links: links.value, linksText, linksExact: links.exact, dofollow: text(cells[at('Dofollow links')]), firstSeen: text(cells[at('First seen')]) }];
    });
    if (total == null || (!domains.length && total.value > 0)) return null;
    return { domains, total: total.value, url: location.href };
  }
  function records(t, maxItems = Infinity) {
    let previous = null;
    const h = headers(t), idx = name => h.findIndex(v => v.replace(/\s/g, '').startsWith(name.replace(/\s/g, '')));
    const items = [];
    for (const tr of bodyRows(t)) {
      if (items.length >= maxItems) break;
      const c = [...tr.cells], refCell = c[idx('Referring page')], ref = external(refCell)[0];
      if (tr.closest('table') !== t || tr.querySelector('th')) continue;
      const targetCell = c[idx('Anchor and target URL')], anchors = external(targetCell), dates = (c[idx('First seen')]?.innerText || '').trim().split('\n').map(norm).filter(Boolean);
      if (!anchors.length && !ref) continue;
      if (!anchors.length) throw new Error('链接明细缺少目标网址，已暂停');
      if (!ref && (!previous || text(refCell))) throw new Error('链接续行缺少来源页面，已暂停');
      const val = name => text(c[idx(name)]);
      const row = { ...(ref ? {} : previous), referringUrl: ref?.href || previous.referringUrl, title: ref ? text(ref) : previous.title, targetUrls: [...new Set(anchors.map(a => a.href))].join('\n'),
        anchor: text(anchors[0]) || anchors[0].querySelector('img')?.alt || '', context: text(targetCell),
        dr: val('DR'), ur: val('UR'), domainTraffic: val('Domain traffic'), referringDomains: val('Referring domains'), linkedDomains: val('Linked domains'),
        externalLinks: val('Ext.'), pageTraffic: val('Page traffic'), keywords: val('Kw.'), firstSeen: dates[0] || '', lastSeen: dates.slice(1).join(' ') };
      if (!ref) for (const key of ['dr','ur','domainTraffic','referringDomains','linkedDomains','externalLinks','pageTraffic','keywords']) row[key] = previous[key];
      previous = row; items.push(row);
    }
    return items;
  }
  const linkTable = () => tables().find(t => { const h = headers(t); return h.includes('Referring page') && h.includes('Anchor and target URL'); });
  const openLink = () => [...document.querySelectorAll('a[href]')].find(a => text(a) === 'Open in a new tab' && new URL(a.href).pathname === '/site-explorer/backlinks');
  const visible = el => {
    for (let e = el; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (e.hidden || e.getAttribute('aria-hidden') === 'true' || style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    }
    return true;
  };
  const loading = () => document.readyState !== 'complete' || [...document.querySelectorAll('[aria-busy="true"],[role="progressbar"],[role="status"]')].some(e => visible(e) && (e.getAttribute('role') !== 'status' || /loading|加载/i.test(text(e))));
  let pendingPage = null;
  const emptyTable = t => bodyRows(t).some(r => r.closest('table') === t && text(r) === 'No results found');
  function detail(domain, maxItems) {
    const a = openLink(), t = linkTable();
    if (!a || !t) return null;
    const u = new URL(a.href);
    if (JSON.stringify(JSON.parse(u.searchParams.get('domainNameRules') || 'null')) !== JSON.stringify(['is', domain, 'all'])) {
      throw new Error('展开明细的引用域名不一致，已暂停');
    }
    let total = null;
    for (let p = a.parentElement; p && p !== document.body; p = p.parentElement) {
      total = count(p.innerText, 'backlinks?'); if (total !== null) break;
    }
    const items = records(t, maxItems);
    const empty = !items.length && emptyTable(t);
    if (total === null || (!items.length && (!empty || loading()))) return null;
    return { items, total: total.value, totalExact: total.exact, empty, detailUrl: a.href, url: location.href };
  }
  function links(maxItems) {
    const t = linkTable(); if (!t) return null;
    const total = [...document.querySelectorAll('h1,h2,h3,h4,[class*="totalResults"],div,span')].filter(e => !e.children.length || e.matches('h1,h2,h3,h4,[class*="totalResults"]')).map(e => count(e.textContent, 'backlinks?')).find(n => n !== null);
    const items = records(t, maxItems);
    if (total == null || (!items.length && (total.value > 0 || !emptyTable(t) || loading()))) return null;
    return { items, total: total.value, totalExact: total.exact, empty: !items.length && emptyTable(t), url: location.href };
  }
  function keywords() {
    const t = tables().find(t => headers(t).includes('Keyword'));
    if (!t) return null;
    const total = [...document.querySelectorAll('h1,h2,h3,h4,[class*="totalResults"]')].map(e => count(e.textContent, 'keywords?')).find(n => n !== null);
    if (!total) return null;
    if (!total.exact) throw new Error('关键词总数仅显示缩写，无法核对全部分页');
    let start = 0; const seen = new Map();
    const defs = [...t.tHead.rows[0].cells].map(c => {
      const label = norm(c.textContent), span = c.colSpan || 1, at = start; start += span;
      const n = (seen.get(label) || 0) + 1; seen.set(label, n);
      return { label, name: label + (n > 1 ? ` (${n})` : ''), at, span };
    }).filter(c => c.label);
    const keywordCol = defs.find(c => c.label === 'Keyword'), items = [];
    for (const tr of bodyRows(t)) {
      if (tr.closest('table') !== t || tr.querySelector('th')) continue;
      const cells = [...tr.cells], group = d => cells.slice(d.at, d.at + d.span);
      const a = group(keywordCol).flatMap(c => [...c.querySelectorAll('a[href]')]).find(a => new URL(a.href).origin === location.origin && new URL(a.href).pathname.startsWith('/keywords-explorer/'));
      if (!a) {
        if (text(tr) && text(tr) !== 'No results found') throw new Error('关键词行缺少分析链接，已暂停以避免漏行');
        continue;
      }
      if (cells.length !== start) throw new Error('关键词表头与数据列不一致，已暂停');
      const keyword = text(a), keywordUrl = a.href;
      if (!keyword) throw new Error('关键词为空，已暂停');
      const rankingUrls = [...new Set(external(tr).map(a => a.href))].join('\n');
      items.push({ keyword, keywordUrl, rankingUrls, identity: new URL(location.href).searchParams.get('country') === 'allGlobal' ? keyword : JSON.stringify([keywordUrl, rankingUrls]),
        values: defs.map(d => group(d).map(text).filter(Boolean).join(' ')) });
    }
    if (!items.length && (total.value > 0 || !emptyTable(t) || loading())) return null;
    if (pendingPage) {
      if (+new URL(location.href).searchParams.get('offset') !== pendingPage.offset || loading() || JSON.stringify(items.map(r => r.identity)) === pendingPage.previous) return null;
      pendingPage = null;
    }
    return { items, columns: defs.map(d => d.name), total: total.value, empty: !items.length, url: location.href };
  }
  function page(offset) {
    const u = new URL(location.href), limit = +u.searchParams.get('limit') || 100;
    if (u.pathname !== '/site-explorer/organic-keywords' || !u.searchParams.has('offset') || !Number.isSafeInteger(offset) || offset < 0 || offset % limit) return false;
    if (+u.searchParams.get('offset') === offset) return true;
    const button = [...document.querySelectorAll('button[role="radio"]')].find(b => text(b) === String(offset / limit + 1) && visible(b) && !b.disabled);
    const before = keywords();
    if (!button || !before) return false;
    // SPA 先改地址、后换表格；旧行完全替换前不能按新页保存。
    pendingPage = { offset, previous: JSON.stringify(before.items.map(r => r.identity)) };
    button.click(); return true;
  }
  function close() {
    if (openLink()) [...document.querySelectorAll('button')].find(b => text(b) === 'Close')?.click();
  }
  function open(domain) {
    close();
    const t = tables().find(t => headers(t).includes('Links to target'));
    const h = t && headers(t), tr = t && bodyRows(t).find(tr => external(tr.cells[h.indexOf('Domain')]).some(a => new URL(a.href).hostname === domain));
    const button = tr?.cells[h.indexOf('Links to target')]?.querySelector('button');
    if (!button) throw new Error('当前页找不到该域名的 Links to target');
    button.click(); return true;
  }
  let cancelWait;
  function wait(kind, domain, maxItems) {
    return new Promise((resolve, reject) => {
      let done = false, ob, timer;
      const finish = (value, error) => { if (done) return; done = true; ob?.disconnect(); clearTimeout(timer); cancelWait = null; error ? reject(error) : resolve(value); };
      const check = () => {
        try {
          const result = scan(kind, domain, maxItems);
          if (result) finish(result);
        } catch (e) { finish(null, e); }
      };
      ob = new MutationObserver(check); ob.observe(document.body, { childList: true, subtree: true, characterData: true });
      timer = setTimeout(() => finish(null, new Error('等待 Ahrefs 表格超时，进度已保留')), 30000);
      cancelWait = () => finish(null, new Error('已停止')); check();
    });
  }
  function scan(kind, domain, maxItems) {
    const errors = [document.body];
    const errorText = root => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: node => {
        if (node.parentElement.closest('table,script,style,template,button,[role="button"],a,input,textarea,select,[contenteditable],[hidden],[aria-hidden="true"]')) return NodeFilter.FILTER_REJECT;
        // 筛选值是用户内容；静态筛选标签也不能当成服务报错。
        if (/^(?:Keyword|Anchor|Ref\.? page(?: domain| URL| title| author)?|Domain name|Target URL|Surrounding text)\b[^:]{0,40}:\s*/i.test(norm(node.nodeValue))) return NodeFilter.FILTER_REJECT;
        for (let e = node.parentElement; e; e = e.parentElement) {
          const style = getComputedStyle(e);
          if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || style.opacity === '0' || style.contentVisibility === 'hidden') return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      } });
      const words = []; while (walker.nextNode()) words.push(walker.currentNode.nodeValue);
      return norm(words.join(' '));
    };
    const statusText = errors.map(errorText).join(' ');
    if (/Access denied|Too many requests|Rate limit exceeded/i.test(statusText)) throw new Error('Ahrefs 拒绝访问或请求受限，请稍后继续');
    if (/Network error|Failed to fetch|Failed to load|Request failed|Something went wrong|Session (?:has )?expired|Please (?:log|sign) in|Sign in to continue/i.test(statusText)) throw new Error('Ahrefs 网络请求失败或登录已过期，进度已保留');
    return kind === 'main' ? main() : kind === 'keywords' ? keywords() : kind === 'detail' ? detail(domain, maxItems) : links(maxItems);
  }
  window.__pkAhrefs = { version: 13, main, detail, links, keywords, page, open, close, wait, scan, cancel: () => cancelWait?.() };
})();
