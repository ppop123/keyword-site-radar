// 侧栏与离线表格共用 KD 比较规则、哥飞链接和官网图标。
window.TrendsReport = (() => {
  const trendUrl = keyword => 'https://trends.google.com/explore?geo=Worldwide&q=' + encodeURIComponent([keyword,'gpts'].map(encodeURIComponent).join(',')) + '&date=today%201-m';
  const mineUrl = keyword => 'https://seo.web.cafe/mine/?seed=' + encodeURIComponent(keyword);
  // 来源：https://seo.web.cafe/favicon.svg；内嵌以便离线阅读且不逐行请求外部图片。
  const gefeiIcon = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCIgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiBmaWxsPSJub25lIj4KICA8IS0tIHNlby53ZWIuY2FmZSDnvZHnq5nlm77moIc655Cl54+A5bqVICsg5rex54OY54SZ5Li75Zu+5b2iIC0tPgogIDxyZWN0IHdpZHRoPSI2NCIgaGVpZ2h0PSI2NCIgcng9IjE0IiBmaWxsPSIjRThBMTNDIi8+CiAgPGxpbmUgeDE9IjQzLjUiIHkxPSI0My41IiB4Mj0iNTUiIHkyPSI1NSIgc3Ryb2tlPSIjMkIxRDE2IiBzdHJva2Utd2lkdGg9IjciIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIvPgogIDxjaXJjbGUgY3g9IjI3LjUiIGN5PSIyNy41IiByPSIxOS41IiBzdHJva2U9IiMyQjFEMTYiIHN0cm9rZS13aWR0aD0iNC42Ii8+CiAgPGNpcmNsZSBjeD0iMjcuNSIgY3k9IjI3LjUiIHI9IjEzIiBmaWxsPSIjMkIxRDE2Ii8+CiAgPHBhdGggZD0iTTE5LjUgMzMgTDI1IDI2LjUgTDI4LjggMjkuNSBMMzUuNSAyMS41IiBzdHJva2U9IiNFOEExM0MiIHN0cm9rZS13aWR0aD0iMy40IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4KICA8cGF0aCBkPSJNMzAuNSAyMS41IEwzNS41IDIxLjUgTDM1LjUgMjYuNSIgc3Ryb2tlPSIjRThBMTNDIiBzdHJva2Utd2lkdGg9IjMuNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+Cjwvc3ZnPgo=';
  const sortIcon = '<svg aria-hidden="true" viewBox="0 0 10 14" width="10" height="14"><path class="kd-up" d="M5 1 9 5H1Z"/><path class="kd-down" d="m5 13-4-4h8Z"/></svg>';
  function compareKD(a, b, order) {
    const av=a.kd?.value, bv=b.kd?.value, ak=Number.isFinite(av), bk=Number.isFinite(bv);
    if (!ak || !bk) return ak ? -1 : bk ? 1 : 0;
    return order * (av - bv);
  }
  function compareChange(a, b, order, group='all') {
    function value(row) {
      const values=(row.sources||[]).filter(s=>group==='all'||s.group===group).map(s=>{
        if (typeof s.change==='number') return Number.isFinite(s.change)?s.change:null;
        const text=String(s.change??'').trim().replace(/−/g,'-');
        if (/^(暴增|飙升|breakout)$/i.test(text)) return Infinity;
        const match=text.match(/^([↑↓])?\s*([+-]?)\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)\s*[%％]$/);
        if (!match) return null;
        const n=Number(match[2]+match[3].replace(/,/g,''));
        if (!Number.isFinite(n)) return null;
        return match[1]==='↓'?-Math.abs(n):n;
      }).filter(x=>x!==null);
      return values.length?Math.max(...values):null;
    }
    const av=value(a),bv=value(b);
    if (av===null||bv===null) return av===null?(bv===null?0:1):-1;
    return av===bv?0:order*(av>bv?1:-1);
  }
  function metricText(row, field, group='all') {
    const sources=(row.sources||[]).filter(s=>group==='all'||s.group===group),labels={top:'热门',rising:'上升'};
    return sources.map(s=>{
      const value=s[field],text=value==null||value===''?'—':String(value);
      return (sources.length>1?(labels[s.group]||s.group)+'：':'')+text;
    }).join('\n')||'—';
  }
  function boot(compareKD, compareChange, mineUrl, gefeiIcon, metricText) {
    const data=JSON.parse(document.getElementById('report-data').textContent),list=document.getElementById('words');
    let order=0,changeOrder=0;
    const onlyNew=document.getElementById('new-only'),newCount=data.rows.filter(x=>x.isNew).length;
    onlyNew.disabled=!data.canCompare;document.getElementById('new-label').textContent=data.canCompare?`只看新增（${newCount}）`:'只看新增（未比较）';
    onlyNew.parentElement.title=data.canCompare?'与上次完整词表比较':'没有完整对比基准时不判断新增';
    document.getElementById('seed').textContent=data.context.seed;
    document.getElementById('count').textContent=`${data.rows.length} 个关键词 · 已生成 ${data.rows.filter(x=>x.need).length} 条需求说明`;
    document.getElementById('source').textContent=[data.context.geo==='Worldwide'?'全球':data.context.geo,({'now 7-d':'近7天','today 1-m':'近1个月'}[data.context.date]||data.context.date),data.context.capturedAt?new Date(data.context.capturedAt).toLocaleString('zh-CN',{hour12:false}):''].filter(Boolean).join(' · ');
    function draw(){
      const query=document.getElementById('query').value.toLowerCase(),rows=data.rows.filter(x=>x.kw.toLowerCase().includes(query)&&(!onlyNew.checked||x.isNew));
      if(changeOrder)rows.sort((a,b)=>compareChange(a,b,changeOrder));
      else if(order)rows.sort((a,b)=>compareKD(a,b,order));
      list.replaceChildren();
      document.getElementById('change-heading').setAttribute('aria-sort',changeOrder===1?'ascending':changeOrder===-1?'descending':'none');
      document.getElementById('kd-heading').setAttribute('aria-sort',order===1?'ascending':order===-1?'descending':'none');
      for(const row of rows){
        const tr=document.createElement('tr'),word=document.createElement('td'),need=document.createElement('td'),interest=document.createElement('td'),change=document.createElement('td'),kd=document.createElement('td');
        const wrap=document.createElement('div'),a=document.createElement('a'),gf=document.createElement('a'),img=document.createElement('img');
        wrap.className='word';a.className='term';a.textContent=row.kw;a.href=row.url;a.target='_blank';a.rel='noopener noreferrer';
        gf.className='gefei';gf.href=mineUrl(row.kw);gf.target='_blank';gf.rel='noopener noreferrer';gf.title='哥飞需求挖掘：'+row.kw;gf.setAttribute('aria-label',gf.title);
        img.src=gefeiIcon;img.alt='';img.width=20;img.height=20;gf.append(img);wrap.append(a,gf);
        if(row.isNew){const badge=document.createElement('small');badge.textContent='新增';wrap.append(badge)}
        word.append(wrap);need.textContent=row.need||'需求说明尚未生成';kd.className='kd';kd.textContent=row.kd?(row.kd.value??'暂无数据'):'未查';
        kd.title=row.kd?`${row.kd.source} · 美国/英语 · ${new Date(row.kd.checkedAt).toLocaleString('zh-CN',{hour12:false})}`:'KD 尚未查询';
        interest.className='interest';change.className='change';interest.textContent=metricText(row,'interest');change.textContent=metricText(row,'change');
        tr.append(word,need,interest,change,kd);list.append(tr);
      }
      if(!rows.length){const tr=document.createElement('tr'),td=document.createElement('td');td.colSpan=5;td.textContent='没有匹配的关键词';tr.append(td);list.append(tr)}
    }
    document.getElementById('query').addEventListener('input',draw);onlyNew.addEventListener('change',draw);
    document.getElementById('sort-kd').addEventListener('click',()=>{order=order===1?-1:1;changeOrder=0;draw()});
    document.getElementById('sort-change').addEventListener('click',()=>{changeOrder=changeOrder===-1?1:-1;order=0;draw()});draw();
  }
  function build(job,_mode,urlForKeyword=trendUrl){
    const data={context:job.context,canCompare:job.status!=='paused'&&!!(job.baseline||job.rows.some(x=>x.isNew)),rows:job.rows.map(x=>({kw:x.kw,need:x.need||'',isNew:!!x.isNew,kd:x.kd||null,sources:x.sources,url:urlForKeyword(x.kw)}))};
    const encoded=JSON.stringify(data).replace(/</g,'\\u003c').replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>关键词需求说明</title><style>
:root{font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#302b25;background:#faf9f6}*{box-sizing:border-box}body{margin:0}.shell{max-width:1100px;margin:auto;padding:32px 28px}header{border-bottom:1px solid #e2dbd1;padding-bottom:16px}h1{font-size:25px;margin:0 0 8px;font-weight:650}header p{font-size:13px;color:#74634e;margin:4px 0}#query{font:inherit;background:#fff;border:1px solid #dcd3c6;border-radius:6px;padding:8px 12px;width:min(100%,330px);margin:0}.report-filters{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin:20px 0}.new-filter{font-size:12px;color:#74634e;display:flex;gap:6px;align-items:center}.new-filter input{margin:0;accent-color:#8e522e}.new-filter:has(input:disabled){opacity:.65}.table-scroll{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain}.scroll-hint{display:none;font-size:11px;color:#74634e;margin:4px 0}table{min-width:680px;width:100%;table-layout:fixed;border-collapse:collapse}col:first-child{width:28%}col:nth-child(2){width:36%}col:nth-child(3){width:13%}col:nth-child(4){width:15%}col:last-child{width:8%}th,td{padding:14px 12px;border-bottom:1px solid #e2dbd1;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{font-size:12px;color:#74634e;padding-block:9px}th:first-child,td:first-child{padding-left:0}th:last-child,td:last-child{padding-right:0}td.interest,td.change{white-space:pre-line;font-variant-numeric:tabular-nums;font-size:13px}td.kd{text-align:right;font-variant-numeric:tabular-nums;font-size:13px}.word{display:block}.term{color:#8e522e;font-weight:600;text-decoration:none}.term:hover{text-decoration:underline}.gefei{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;vertical-align:middle}.gefei img{display:block}.word small{font-size:10px;color:#286245}button{font:inherit;color:inherit;cursor:pointer;background:none;border:0;padding:0}.sort{display:flex;align-items:center;gap:5px;width:100%;min-height:24px}#sort-kd{justify-content:flex-end}.sort svg{fill:#c1b7aa}th[aria-sort=ascending] .kd-up,th[aria-sort=descending] .kd-down{fill:#8e522e}footer{margin-top:24px;color:#74634e;font-size:11px}:is(input,a,button,.table-scroll):focus-visible{outline:2px solid #b9804e;outline-offset:3px}@media(max-width:740px){.scroll-hint{display:block}}@media(max-width:650px){.shell{padding:22px 14px}h1{font-size:21px}th,td{padding:12px 6px}td{font-size:12px}.term{font-size:13px}.gefei{width:24px;height:24px}.gefei img{width:18px;height:18px}}@media print{input{display:none}.shell{padding:0;max-width:none}tr{break-inside:avoid}}</style></head><body><main class="shell"><header><h1><span id="seed"></span>：关键词需求</h1><p id="source"></p><p id="count"></p></header><div class="report-filters"><input id="query" type="search" aria-label="搜索关键词" placeholder="搜索关键词"><label class="new-filter"><input id="new-only" type="checkbox"><span id="new-label">只看新增</span></label></div><p class="scroll-hint">左右滑动查看完整表格</p><div class="table-scroll" tabindex="0" aria-label="关键词表，可左右滚动"><table aria-label="关键词需求词表"><colgroup><col><col><col><col><col></colgroup><thead><tr><th scope="col">关键词</th><th scope="col">用户需求</th><th scope="col" title="Trends 页面原值">搜索热度</th><th scope="col" id="change-heading" title="Trends 页面原值" aria-sort="none"><button class="sort" id="sort-change" title="按变化排序；两组取较大值，暴增最高，无数据置后">变化 ${sortIcon}</button></th><th scope="col" id="kd-heading" aria-sort="none"><button class="sort" id="sort-kd" title="按 KD 排序，点击切换升降序">KD ${sortIcon}</button></th></tr></thead><tbody id="words"></tbody></table></div><footer>点击词名与 gpts 比较；旁边的哥飞图标打开需求挖掘。KD：DataForSEO · 美国/英语，查询时间见 KD 提示。</footer></main><script id="report-data" type="application/json">${encoded}</script><script>(${boot.toString()})(${compareKD.toString()},${compareChange.toString()},${mineUrl.toString()},${JSON.stringify(gefeiIcon)},${metricText.toString()});</script></body></html>`;
  }
  return {build,trendUrl,mineUrl,gefeiIcon,sortIcon,compareKD,compareChange,metricText};
})();
