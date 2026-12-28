// 两个入口共用同一批、同一市场的原词月搜索量。来源热度和月量互不填补。
globalThis.WordFocus = (() => {
  const media = {all:'不限',image:'生图',video:'生视频',either:'图或视频'};
  const levels = {all:'全部相关性',direct:'直接需求',related:'相关线索',possible:'待核实'};
  const intents = {all:'全部用途',create:'生成与特效',edit:'编辑与修复',prompt:'提示词',
    model:'模型与工具',access:'价格与使用',workflow:'接入与工作流',other:'其他场景'};
  const bands = {all:'不限月量',top:'>1M',large:'100K–1M',mid:'10K–<100K',small:'<10K',
    unknown:'月量未知',known:'有月量数据',custom:'自定义范围'};
  const defaults = {medium:'all',level:'all',intent:'all',band:'all',minVolume:'',maxVolume:''};
  const rank = {direct:3,related:2,possible:1};
  const norm = kw => kw.trim().toLowerCase();
  const grouped = new Intl.NumberFormat('en-US');
  const bucket = n => n == null ? 'unknown' : n<10000 ? 'small' :
    n<100000 ? 'mid' : n<=1000000 ? 'large' : 'top';
  const number = v => {
    const s = String(v).trim().replace(/，/g,',');
    if (!s) return null;
    return /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(s) ? Number(s.replace(/,/g,'')) : NaN;
  };
  // 存储和同步会生成新对象。只缓存当前批原词及说明，包含不相关的结果。
  function screening(classify = WordCreative.classify) {
    let current = new Map();
    function lookup(w) {
      const previous = current.get(w.kw);
      if (previous && previous.desc===w.desc) return previous;
      return {desc:w.desc,topic:classify(w)};
    }
    function screen(rows,addedKeys=[]) {
      const next = new Map(), added = new Set(addedKeys);
      const counts = {total:0,image:0,video:0,either:0};
      for (const w of rows) {
        const entry = lookup(w);
        next.set(w.kw,entry);
        if (!added.has(w.kw)) continue;
        counts.total++;
        if (entry.topic?.image) counts.image++;
        if (entry.topic?.video) counts.video++;
        if (entry.topic) counts.either++;
      }
      current = next;
      return counts;
    }
    return {screen,lookup};
  }
  function create(snapshot,topics=screening(),supplement=[]) {
    const data = new Map();
    const periods = new Map();
    for (const [kw,v] of snapshot.rows) {
      if (typeof kw!=='string' || !norm(kw) || !Number.isSafeInteger(v) || v<0 || data.has(norm(kw)))
        throw Error('原词月量表有重复或无效值');
      data.set(norm(kw),v);
    }
    for (const [kw,n,period] of supplement) {
      if (typeof kw!=='string' || !norm(kw) || data.has(norm(kw)) || !Number.isSafeInteger(n) || n<0 ||
          !/^\d{4}-\d{2} 至 \d{4}-\d{2}$/.test(period)) continue;
      data.set(norm(kw),n);
      periods.set(norm(kw),period);
    }
    const source = [snapshot.source,snapshot.market,snapshot.period,snapshot.at].filter(Boolean).join(' · ');
    const cache = new WeakMap();
    function info(w) {
      const entry = cache.get(w);
      if (entry && entry.kw===w.kw && entry.desc===w.desc) return entry;
      const key = norm(w.kw);
      const result = {kw:w.kw,desc:w.desc,key,topic:topics.lookup(w).topic,n:data.get(key) ?? null};
      cache.set(w,result);
      return result;
    }
    const volume = w => info(w).n;
    function label(w) {
      const {topic:t,n,key} = info(w);
      const period = periods.get(key);
      return {amount:n==null?'未知':grouped.format(n),period,
        source:period ? 'Google Ads · 美国英语 · '+period : source,
        tags:t?[t.image && t.video?'图和视频':t.image?'生图':'生视频',levels[t.level],intents[t.intent]].join(' · '):'',
        reason:t?.reason || ''};
    }
    function compare(key,asc) {
      const order = (x,y,ascending) => x==null || y==null ? Number(x==null)-Number(y==null) : ascending ? x-y : y-x;
      if (key==='volume') return (a,b) => order(volume(a),volume(b),asc);
      // 同一相关级别先看搜索量大的词，均未知时保留词库顺序。
      return (a,b) => order(rank[info(a).topic?.level],rank[info(b).topic?.level],asc) ||
        order(volume(a),volume(b),false);
    }
    function compile(options) {
      const f = {...defaults,...options};
      const custom = f.band==='custom';
      const min = custom ? number(f.minVolume) : null, max = custom ? number(f.maxVolume) : null;
      let error = '';
      if (custom && min==null && max==null) error='请填写最低或最高月搜索量。';
      else if ([min,max].some(n=>n!=null && !Number.isSafeInteger(n))) error='月搜索量请填写非负整数。';
      else if (min!=null && max!=null && min>max) error='最低月搜索量不能大于最高月搜索量。';
      const counts = {all:0,image:0,video:0,either:0};
      const totals = {all:0,known:0,unknown:0};
      // 只在图和视频合看时去重，保留原词用于收藏、链接和历史。不同筛选项各自去重。
      const seen = new Map();
      function first(w,scope) {
        const key = info(w).key;
        if (!seen.has(scope)) seen.set(scope,new Set());
        const keys = seen.get(scope);
        if (keys.has(key)) return false;
        keys.add(key);
        return true;
      }
      // 每个分组的计数排除自身条件，可预览切换后能看到多少词。
      function matches(w,count) {
        const {topic:t,n} = info(w);
        if (f.level!=='all' && t?.level!==f.level || f.intent!=='all' && t?.intent!==f.intent) return false;
        const mediumOK = f.medium==='all' || (f.medium==='either' ? t : t?.[f.medium]);
        const unique = count && t && first(w,'either');
        const group = bucket(n);
        if (count && mediumOK && (f.medium!=='either' || unique)) {
          totals.all++;
          if (n!=null) totals.known++;
          totals[group] = (totals[group]||0)+1;
        }
        const volumeOK = custom ? !error && n!=null && (min==null||n>=min) && (max==null||n<=max) :
          f.band==='all' || (f.band==='known' && n!=null) || f.band===group;
        if (!volumeOK) return false;
        if (!count) return !!mediumOK;
        counts.all++;
        if (unique) counts.either++;
        if (t?.image) counts.image++;
        if (t?.video) counts.video++;
        return !!mediumOK;
      }
      return {matches,counts,bands:totals,error,first};
    }
    function filter(rows,options={}) {
      const focus = compile(options);
      const shown = rows.filter(w=>focus.matches(w,true) && (options.medium!=='either' || focus.first(w,'shown')));
      return {...focus,shown};
    }
    return {source,volume,label,compare,compile,filter};
  }
  return {create,screening,defaults,media,levels,intents,bands};
})();
if (typeof module!=='undefined') module.exports = globalThis.WordFocus;
