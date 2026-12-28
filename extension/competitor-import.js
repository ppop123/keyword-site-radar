/* global ReportHost */
// 只解析本地文本。表头精确匹配，避免把历史排名、搜索量或流量变化读成当前值。
const CompetitorImport = (() => {
  const fields = {
    source:'source|provider|来源|数据来源|数据源',
    country:'country|country code|market|database|国家|国家代码|国家/地区|国家地区|地区|市场|数据库',
    domain:'domain|target domain|website|site|域名|网站|站点|目标域名',
    date:'date|snapshot date|report date|日期|报告日期|快照日期|采集日期',
    month:'month|year month|月份|年月',
    keyword:'keyword|search term|query|关键词|关键字|搜索词|查询词',
    position:'position|current position|rank|current rank|排名|位置|当前排名|当前排名位置|当前位置',
    previous:'previous position|previous rank|历史排名|上次排名|之前排名',
    type:'position type|ranking type|traffic type|排名类型|流量类型',
    url:'url|current url|ranking url|landing page|landing page url|page url|网址|当前网址|当前URL|排名网址|排名URL|落地页|落地页URL|页面网址',
    brand:'brand|branded|is brand|is branded|branded keyword|品牌词|是否品牌词|是否为品牌词',
    visits:'organic visits|organic search visits|organic traffic|organic search traffic|monthly organic visits|monthly organic traffic|自然流量|自然搜索流量|自然访问量|自然搜索访问量|月自然搜索流量',
    siteVisits:'domain organic visits|domain organic traffic|site organic visits|整站自然访问量|整站自然搜索访问量|整站自然流量|整站自然搜索流量',
    pageVisits:'page organic visits|page organic traffic|页面自然访问量|页面自然搜索访问量|页面自然流量|页面自然搜索流量',
  };
  const key = value => value.trim().toLowerCase().replace(/[\s_-]+/g,'');
  const aliases = new Map(Object.entries(fields).flatMap(([name,list])=>list.split('|').map(x=>[key(x),name])));
  const fail = (line,message) => { throw Error('第 '+line+' 行：'+message); };

  // 表头之外逐行读取，保留带引号字段中的分隔符、双引号和换行。
  function* records(input) {
    if (typeof input!=='string' || !input.trim()) throw Error('请选择有数据的 CSV 或 TSV 文件。');
    if (/[\0\uFFFD]/.test(input)) throw Error('文件编码不正确，请转成 UTF-8 后导入。');
    const text=input.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
    const preamble=/^sep=([,;\t])\n/i.exec(text);
    const start=preamble?.[0].length || 0;
    const header=text.slice(start).trimStart().split('\n',1)[0];
    const separator=preamble?.[1] || header.replace(/"(?:""|[^"])*"/g,'').match(/[,;\t]/)?.[0] || ',';
    let cells=[], field='', closed=false, line=start?2:1, first=line;
    let quoted=false;
    for (let i=start;i<=text.length;i++) {
      const ch=text[i] ?? '\n';
      if (quoted) {
        if (ch==='"' && text[i+1]==='"') { field+='"'; i++; }
        else if (ch==='"') { quoted=false; closed=true; }
        else { field+=ch; if (ch==='\n') line++; }
      } else if (ch===separator || ch==='\n') {
        cells.push(field.trim());
        field=''; closed=false;
        if (ch==='\n') {
          if (cells.some(Boolean)) yield {cells,line:first};
          cells=[]; first=++line;
        }
      } else if (closed) {
        if (!/\s/.test(ch)) fail(first,'引号后有多余字符。');
      } else if (ch==='"') {
        if (field.trim()) fail(first,'字段内的双引号需要转义。');
        quoted=true;
      } else field+=ch;
    }
    if (quoted) fail(first,'双引号未闭合。');
  }

  function market(value,line) {
    const code=value.toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) return code;
    if (/^(USA|UNITED STATES( OF AMERICA)?|美国)$/.test(code)) return 'US';
    if (/^(GLOBAL|WORLDWIDE|全球)$/.test(code)) return 'WW';
    fail(line,'请指定国家市场，使用两位国家代码，例如 US。全球用 WW。');
  }

  function dateOf(value,line,monthly) {
    const parts=/^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/.exec(value);
    if (!parts || (!monthly && !parts[3]) || Number(parts[1])<1 || +parts[2]<1 || +parts[2]>12)
      fail(line,monthly?'请指定有效月份 YYYY-MM。':'请指定有效快照日期 YYYY-MM-DD。');
    const month=parts[1]+'-'+parts[2].padStart(2,'0');
    if (!parts[3]) return month;
    const date=month+'-'+parts[3].padStart(2,'0');
    const day=new Date(date+'T00:00:00Z');
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0,10)!==date) fail(line,'日期不存在。');
    return monthly?month:date;
  }

  function pageURL(value,line) {
    let page;
    try { page=new URL(value); } catch { fail(line,'请填写完整的 http(s) 页面 URL。'); }
    if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\]/.test(value) || page.username || page.password)
      fail(line,'只接受不含登录信息的 http(s) 页面 URL。');
    return page;
  }

  function domainOf(value,page,line) {
    const host=page?.hostname.replace(/\.$/,'');
    let domain=value || host;
    if (!domain || /[\s\\?#@]/.test(domain)) fail(line,'请检查域名。');
    if (/^https?:\/\//i.test(domain)) domain=pageURL(domain,line).hostname;
    if (/[/:]/.test(domain)) fail(line,'请填写域名，不带路径或端口。');
    try { domain=new URL('https://'+domain).hostname.replace(/\.$/,''); }
    catch { fail(line,'域名格式不正确。'); }
    if (domain.length>253 || !domain.includes('.') || /^\d+(\.\d+)*$/.test(domain) ||
        domain.split('.').some(x=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x))) fail(line,'域名格式不正确。');
    domain=ReportHost.withoutWww(domain);
    if (host && host!==domain && (!host.endsWith('.'+domain) || ReportHost.siteKey(host)!==ReportHost.siteKey(domain)))
      fail(line,'页面 URL 不属于指定域名。');
    return domain;
  }

  function branded(value,line) {
    if (/^(1|true|yes|y|branded|是|品牌词)$/i.test(value)) return true;
    if (/^(0|false|no|n|non[- ]?branded|否|非品牌词)$/i.test(value)) return false;
    fail(line,'品牌词请填是、否、true、false、1、0 或留空。');
  }

  function visitCount(value,line) {
    const n=Number(value.replaceAll(',',''));
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value) || !Number.isSafeInteger(n))
      fail(line,'自然搜索访问量须为非负整数，缺失数据不能填成 0。');
    return n;
  }

  async function reportId(meta,rows) {
    const data=JSON.stringify([meta,Array.from(rows.keys()).sort()]);
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(data));
    return Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
  }

  async function parse(text,defaults={}) {
    const data=records(text), header=data.next().value;
    if (!header) throw Error('文件没有数据。');
    const col={};
    header.cells.forEach((label,i)=>{
      if (/^(adtitle|addescription|adcopy|广告标题|广告描述)$/.test(key(label))) fail(header.line,'不能导入付费广告报告。');
      const name=aliases.get(key(label));
      if (!name) return;
      if (name in col) fail(header.line,'重复列 '+label+'，请只保留一列。');
      col[name]=i;
    });
    const ranked='keyword' in col || 'position' in col;
    if (ranked && !['keyword','position','url'].every(k=>k in col))
      fail(header.line,'关键词报告需要关键词、当前排名和 URL 三列。');
    if (!ranked && !['visits','siteVisits','pageVisits'].some(k=>k in col))
      fail(header.line,'缺少自然搜索访问量（organic_visits），不能代用搜索量、点击量或变化值。');
    const warnings=[], groups=new Map(), traffic=new Map();
    if (ranked && 'visits' in col) warnings.push('已忽略关键词级自然流量。整站或页面月访问量请用 domain_organic_visits 或 page_organic_visits。');
    let lost=0, paid=0;
    for (const {cells,line} of data) {
      if (cells.length!==header.cells.length) fail(line,'列数与表头不一致，请检查分隔符或双引号。');
      const val=name=>cells[col[name]] || '';
      if (/^(paid|paid search|ads?|sponsored|ppc|付费|付费搜索|广告)$/i.test(val('type'))) { paid++; continue; }
      if (ranked && (/^(0|-|—|lost)$/i.test(val('position')) ||
          (!val('position') && /^[1-9]\d*$/.test(val('previous'))))) { lost++; continue; }
      const meta=name=>val(name) || String(defaults[name]??'').trim();
      const raw=meta('source');
      if (!raw) fail(line,'请指定数据来源，例如 Ahrefs 或 Semrush。');
      const source=/^ahrefs$/i.test(raw)?'Ahrefs':/^semrush$/i.test(raw)?'Semrush':raw;
      const country=market(meta('country'),line);
      const page=ranked || val('url') ? pageURL(val('url'),line) : null;
      const domain=domainOf(meta('domain'),page,line);
      const base={source,country,domain};
      if (ranked) {
        const date=dateOf(meta('date'),line,false);
        const keyword=val('keyword').replace(/\s+/g,' ');
        if (!keyword) fail(line,'关键词为空。');
        const position=Number(val('position'));
        if (!/^\d+$/.test(val('position')) || !Number.isSafeInteger(position) || position<1) fail(line,'当前排名须为正整数。');
        const row={keyword,position,url:page.href};
        if (val('brand')) row.brand=branded(val('brand'),line);
        const info={...base,date}, group=JSON.stringify(info);
        if (!groups.has(group)) groups.set(group,{info,rows:new Map()});
        groups.get(group).rows.set(JSON.stringify(row),row);
      }
      // 关键词行的流量通常只是这个词带来的估算，绝不按词相加推算整站或页面。
      function addVisits(value,perPage) {
        if (perPage && !page) fail(line,'页面自然搜索访问量需要填写 URL。');
        const month=dateOf(val('month') || meta('date'),line,true);
        const info={...base,month,...(perPage?{url:page.href}:{})};
        const id=JSON.stringify(info), visits=visitCount(value,line);
        if (traffic.has(id) && traffic.get(id).visits!==visits) fail(line,'同一来源、市场和月份的访问量冲突。');
        traffic.set(id,{...info,visits});
      }
      if (!ranked && 'visits' in col) addVisits(val('visits'),!!page);
      if (val('siteVisits')) addVisits(val('siteVisits'),false);
      if (val('pageVisits')) addVisits(val('pageVisits'),true);
      if (!ranked && !val('visits') && !val('siteVisits') && !val('pageVisits')) fail(line,'缺少自然搜索访问量。');
    }
    if (lost) warnings.push('已跳过 '+lost+' 行无当前排名的关键词。');
    if (paid) warnings.push('已跳过 '+paid+' 行付费广告。');
    if (!groups.size && !traffic.size) throw Error('没有可导入的当前排名或自然访问量数据。');
    const reports=[];
    for (const {info,rows} of groups.values()) {
      reports.push({id:await reportId(info,rows),...info,rows:Array.from(rows.values())});
    }
    return {reports,traffic:Array.from(traffic.values()),warnings};
  }
  return {parse};
})();
