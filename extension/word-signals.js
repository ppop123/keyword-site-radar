// 侧栏和本机网页共用。仅在同一条曲线内比较，不拼接不同量纲或不同批次的指数。
globalThis.WordSignals = (() => {
  const defaults = {dateField:'appearDate',range:'all',from:'',to:'',metric:'week',change:'all',
    minChange:'',maxChange:'',minHeat:'',shape:'all',fresh:false};
  const shapes = {all:'全部走势',rising:'持续升温',surge:'突然冲高',held:'冲高站稳',cooling:'冲高回落',
    falling:'持续降温',steady:'相对平稳',mixed:'波动',unknown:'样本不足'};
  const presets = {
    new:{range:'7',shape:'surge',fresh:true},
    growing:{shape:'rising',fresh:true},
    held:{shape:'held',fresh:true},
    reversed:{change:'rise',shape:'cooling',fresh:true},
  };
  const presetNames = {new:'新词冲高',growing:'持续升温',held:'冲高站稳',reversed:'周涨但已回落'};
  // 用当前筛选条件判断选中状态，手动改动后不保留过期的快捷选择。
  function activePreset(filters) {
    return Object.keys(presets).find(key => Object.keys(defaults).every(field =>
      (field==='from' || field==='to') && filters.range!=='custom' ||
      filters[field] === (presets[key][field] ?? defaults[field])));
  }
  const DAY = 86400000;
  const day = t => Number.isFinite(t) && t > 0 && t < 8640000000000000 - DAY
    ? new Date(t + 8*3600000).toISOString().slice(0,10) : '';
  const asOf = (w,key='week') => day(w.signal?.fieldAt?.[key] ?? w.signal?.at);
  function validDate(s) {
    return typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) &&
      new Date(s).toISOString().slice(0,10) === s;
  }
  const date = (w,k) => validDate(w.signal?.[k]) ? w.signal[k] : '';
  const number = (w,k) => k === 'week' ? (Number.isFinite(w.signal?.week) ? w.signal.week : null)
    : (date(w,k) ? Date.parse(w.signal[k]) : null);
  function weekText(w) {
    const n = number(w,'week');
    return n == null ? (w.signal?.week === 'zero' ? '从 0 起量' : '—') : (n>0 ? '+' : '') + n + '%';
  }
  // 每天只留最后一次。遇到断档就截断，不把几次零散采集说成连续上涨。
  function localSeries(points) {
    const days = new Map();
    for (const [at,v] of points || []) {
      const d = Date.parse(day(at));
      if (Number.isFinite(d) && Number.isFinite(v) && v >= 0 && (!days.has(d) || at>=days.get(d)[0]))
        days.set(d,[at,v]);
    }
    const end = Math.max(...days.keys()), values = [];
    for (let d=end; days.has(d) && values.length<12; d-=DAY) values.unshift(days.get(d)[1]);
    return {values,asOf:day(end),source:'本机每日热度÷GPTs'};
  }
  function median(values) {
    const a = [...values].sort((x,y)=>x-y);
    return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2;
  }
  function pattern(w) {
    const spark = w.signal?.spark, sampled = asOf(w,'spark');
    const local = w.points?.length>=9 ? localSeries(w.points) : {values:[],asOf:''};
    const fromCard = sampled && Array.isArray(spark) && spark.length >= 9 &&
      spark.every(v => Number.isFinite(v) && v>=0 && v<=100) &&
      (local.values.length<9 || sampled>=local.asOf);
    const series = fromCard ? {source:'Web.Cafe 词内曲线',asOf:sampled,values:spark.slice(-12)} : local;
    const size = Math.floor(series.values.length/3);
    const v = series.values.slice(-size*3);
    const result = (key,reason) => ({key,label:shapes[key],values:v,asOf:series.asOf,reason});
    if (size<3) return result('unknown','需要至少 9 个词内曲线点或连续 9 天本机记录');
    const peak = Math.max(...v);
    if (!peak) return result('unknown','曲线全为 0，无法判断热度变化');
    const a = median(v.slice(0,size)), b = median(v.slice(size,2*size)), tail = v.slice(-size), c = median(tail);
    const high = v.lastIndexOf(peak), floor = peak*0.08;
    const up = (x,y) => y-x >= Math.max(floor,x*0.2);
    const down = (x,y) => x-y >= Math.max(floor,x*0.2);
    const nearTop = tail.filter(x=>x>=peak*0.65).length;
    const supported = nearTop >= Math.ceil(size*0.75);
    const center = median(v);
    const stable = v.filter(x=>Math.abs(x-center)<=peak*0.15).length >= v.length-1;
    const retreat = v.slice(high+1).filter((n,i)=>n<v[high+i]).length>=Math.ceil((v.length-high-1)*0.75)
      && v.at(-1)<=peak*0.75;
    const abrupt = v.slice(-2).some((n,i)=>n-v[v.length-3+i]>=0.4*peak);
    const climbing = v.slice(1).every((n,i)=>n>=v[i]) && v.slice(1).filter((n,i)=>n>v[i]).length>=v.length*0.7;
    const sliding = tail.every((n,i)=>i===0 || n<tail[i-1]) && tail.at(-1)<=tail[0]*0.85;
    let key = 'mixed';
    // 末端孤峰不算持续，早段高、一路下降也不算冲高后回落。
    if (fromCard && peak<5) key='mixed';
    else if (high>=v.length-2 && abrupt && peak>=Math.max(a,b)*1.8 && !supported && !climbing && v.at(-1)>=0.75*peak) key='surge';
    else if (high>=2 && high<v.length-2 && peak>=1.5*a && (retreat || sliding || (c<=peak*0.6 && v.at(-1)<=peak*0.65))) key='cooling';
    else if (down(a,b) && down(b,c) && v.at(-1)<=b) key='falling';
    else if (sliding) key='mixed';
    else if (up(a,b) && up(b,c) && (supported || climbing) && v.at(-1)>=c*0.75) key='rising';
    else if (peak>=1.5*a && supported && c>=peak*0.75 && v.at(-1)>=peak*0.65) key='held';
    else if (stable && Math.min(a,b,c)>=0.7*peak) key='steady';
    const fmt = x => Number(x.toPrecision(3));
    return result(key,series.source+' · '+series.asOf+' 采样。最近 '+v.length+' 点，每 '+size+' 点取中位数 '+
      [a,b,c].map(fmt).join(' → ')+'。峰值 '+fmt(peak)+'，最新 '+fmt(v.at(-1))+'，'+
      (key==='cooling'?'比峰值低 '+Math.round(100*(1-v.at(-1)/peak))+'%。':
        '末段有 '+nearTop+'/'+size+' 个点达到峰值的 65%。'));
  }

  function compile(options,now=Date.now()) {
    const f = {...defaults,...options}, custom = f.range==='custom';
    const invalid = error => ({error,matches:()=>false});
    const lower = days => day(now-(days-1)*DAY);
    const to = custom ? f.to : day(now);
    const from = custom ? f.from : lower(f.range==='today'?1:Number(f.range));
    if (custom && ((!from && !to) || (from && !validDate(from)) || (to && !validDate(to))))
      return invalid('请选择开始日期或结束日期');
    if (custom && from && to && from>to) return invalid('开始日期不能晚于结束日期');
    const num = x => x==='' || x==null ? null : Number(x);
    const noPct = ['unknown','zero'].includes(f.change);
    const min = noPct ? null : num(f.minChange), max = noPct ? null : num(f.maxChange), heat = num(f.minHeat);
    if ([min,max,heat].some(x=>x!==null && !Number.isFinite(x)) || heat<0) return invalid('请检查数值，热度不能为负数');
    if (min!==null && max!==null && min>max) return invalid('最低涨跌幅不能大于最高涨跌幅');
    const freshStart = lower(7), today = day(now);
    const recent = d => !!d && d>=freshStart && d<=today;
    function matches(w,growth) {
      if (heat!==null && (!Number.isFinite(w.gpts) || w.gpts<heat)) return false;
      if (f.range!=='all') {
        const d = date(w,f.dateField);
        if (f.range==='unknown' ? !!d : !d || (from && d<from) || (to && d>to)) return false;
      }
      const n = f.metric==='week' ? w.signal?.week : Number.isFinite(growth) ? Number(growth.toPrecision(12)) : null;
      const change = n==='zero' ? 'zero' : !Number.isFinite(n) ? 'unknown' : n>0 ? 'rise' : n<0 ? 'fall' : 'flat';
      if (f.change!=='all' && f.change!==change) return false;
      if ((min!==null || max!==null) && (!Number.isFinite(n) || (min!==null && n<min) || (max!==null && n>max))) return false;
      if (f.shape!=='all') {
        const p = pattern(w);
        if (p.key!==f.shape || (f.fresh && !recent(p.asOf || day(w.signal?.at)))) return false;
      }
      if (f.fresh && (f.shape==='all' || f.change!=='all' || min!==null || max!==null) &&
        !recent(f.metric==='week' ? asOf(w) : day(w.points?.at(-1)?.[0]))) return false;
      return true;
    }
    return {matches,error:''};
  }
  return {defaults,shapes,presets,presetNames,activePreset,day,validDate,date,asOf,number,weekText,pattern,compile};
})();
if (typeof module!=='undefined') module.exports = globalThis.WordSignals;
