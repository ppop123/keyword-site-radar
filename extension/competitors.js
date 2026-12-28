'use strict';
const $ = id=>document.getElementById(id);
const icons={
 open:'M14 4h6v6 M10 14 20 4 M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6',
 radar:'M20 12a8 8 0 1 1-8-8 M16 12a4 4 0 1 1-4-4 M12 12 20 4 M12 12h.01',
 grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z', plus:'M12 5v14 M5 12h14',
 chev:'m9 6 6 6-6 6',back:'m15 6-6 6 6 6',down:'m6 9 6 6 6-6',up:'m6 15 6-6 6 6',
 direct:'M2 12h5m10 0h5M12 2v5m0 10v5 M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M12 12h.01',
 chart:'M3 18 10 11l4 4 7-9 M15 6h6v6',close:'M6 6l12 12M6 18 18 6',save:'m5 12 4 4L19 6',
 side:'M3 5h18v14H3z M14 5v14',edit:'M5 15 16 4l4 4L9 19l-5 1z M14 6l4 4',info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 16v-5 M12 8v.1',
 search:'M18 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M16 16l5 5',refresh:'M3 5v6h6M4 10a8 8 0 1 1 1 7',
 globe:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18 M12 3c6 5 6 13 0 18-6-5-6-13 0-18'
};
const icon=(id,s=16)=>`<svg aria-hidden="true" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[id]}"/></svg>`;
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const colors=['#3062dd','#008a8d','#ca5662','#6848bf','#e48528','#234565','#147859','#ad4069','#3846a9','#0c749e'];
const shapes=['M5 7h14v10H5z M5 14l4-4 4 4 2-2 4 4','M4 6h7v6H4z M14 6h6v12h-6z M4 15h7v3H4z','M5 4h10l4 4v12H5z M14 4v6h5 M8 13h7 M8 16h5','M3 17 10 5l4 7 3-5 4 10H3z','M5 16a7 7 0 1 1 14 0M9 16a3 3 0 1 1 6 0M12 19v.1','M3 12 12 4l9 8-9 8z M8 12l4-3 4 3-4 3z','M6 6h8a5 5 0 0 1 0 10h-4M6 10h8M6 6v14','M4 6h16L4 18h16 M8 10l4 4','M4 8l8-4 8 4-8 4z M4 12l8 4 8-4 M4 16l8 4 8-4','M4 14l4-4 4 4 7-7 M14 7h5v5'];
const mark=(n,s=30)=>`<span class="mark" style="--sz:${s}px;--bg:${colors[n%colors.length]}"><svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${shapes[n%shapes.length]}"/></svg></span>`;


const modes={pending:'待确认',tracked:'已跟踪',ignored:'已忽略'},groups={direct:'直接竞对',growth:'增长参考'};
const num=n=>n.toLocaleString('en-US',{maximumFractionDigits:1});
const shortNum=n=>n.toLocaleString('en',{notation:'compact',maximumFractionDigits:1});
const rows=s=>s.rows;
const count=(s,status='pending',group='')=>rows(s).filter(r=>r.status===status&&(!group||r.group===group)).length;
function filteredRows(){
 const candidates=rows(site).filter(r=>r.status===status&&r.group===group);
 const strong=candidates.filter(r=>r.shared>=2);
 const canFilter=group==='direct'&&strong.length>0&&strong.length<candidates.length;
 return {canFilter,strong,list:canFilter&&sharedOnly?strong:candidates};
}
let sites=[],site,status='pending',group='direct',chosen='',expanded='',overview=false,focus=false,noticeTimer;
let busy=false, deferred=null, pendingChange=false, take=25, refreshJob, liveReceipt, warnings=[], running=false, loadId=0;
let sharedOnly=false;
let repairTasks=[], knownReports=[], oversized=[], repairProgress='', repairError='';
const sizeKey=r=>['ahrefs-oversize-v1',r.target,r.mode,r.country,r.date].join('|');
function pendingRepairs(blocked=[]){
 return CompetitorAhrefs.plan(repairTasks,knownReports,site).filter(r=>{
  if(oversized.includes(r.id))return false;
  const limit=!r.id&&localStorage.getItem(sizeKey(r));
  if(limit)blocked.push(r.domain+' · '+limit+'，请在 Ahrefs 缩小范围后手动采集。');
  return !limit;
 });
}
const market=s=>s.country==='US'?'美国':s.country==='WW'?'全球':s.country;
const btn=(cmd,label,cls='',value='',attrs='')=>`<button type="button" data-cmd="${cmd}" data-value="${esc(value)}" class="${cls}" ${attrs}>${label}</button>`;
const flag=v=>'aria-pressed="'+v+'"';
function toast(msg){clearTimeout(noticeTimer);$('notice').textContent=msg;noticeTimer=setTimeout(()=>$('notice').textContent='',2800)}

const addSite=()=>btn('new',icon('plus')+'添加我的站','btn plusown');
const siteTitle=s=>`${mark(s.n,30)}<span class="grow domain">${esc(s.d)}<small class="small">${esc(s.name||market(s))}</small></span>`;
const siteList=()=>(sites.length>3?'<input type="search" data-filter-sites placeholder="搜索域名或备注" aria-label="搜索域名或备注">':'')+
 sites.map(s=>btn('site',siteTitle(s)+`<span class="pill">${count(s)}</span>`,'site '+(site===s&&!overview?'on':''),s.d,flag(site===s&&!overview))).join('');
document.addEventListener('input',e=>{
 if(!e.target.matches('[data-filter-sites]'))return;
 const q=e.target.value.trim().toLowerCase();
 const matches=ReportHost.matchDomain(q);
 for(const el of e.target.parentNode.querySelectorAll('[data-cmd=site]')){
  el.hidden=!matches(el.dataset.value)&&!el.querySelector('.domain').textContent.toLowerCase().includes(q);
 }
});
function allSites(){
 const list=sites.slice().sort((a,b)=>count(b)-count(a));
 return `<div class="split"><h1>全部站点</h1><span class="narrow">${addSite()}</span></div>
 <p class="muted overview">按待确认数量排序。直接竞对和增长参考两列只统计待确认的站。</p>
 <div class="table"><div class="allrow labels"><span>我的站点</span><span>直接竞对</span><span>增长参考</span><span>已跟踪</span><span>站点地图变化</span></div>
 ${list.map(s=>{
  const tracking=rows(s).filter(r=>r.status==='tracked');
  const changes=tracking.filter(r=>r.map?.added>0);
  const total=changes.reduce((n,r)=>n+r.map.added,0);
  const missing=tracking.filter(r=>r.map?.added==null).length;
  return btn('site',`<span class="row">${siteTitle(s)}</span>
   <span><span class="compact">直接竞对 </span><b class="link">${count(s,'pending','direct')}</b></span>
   <span><span class="compact">增长参考 </span><b class="link">${count(s,'pending','growth')}</b></span>
   <span><span class="compact">已跟踪 </span>${tracking.length}</span>
   <span class="last">${total?'新增 '+total+' 页':tracking.length>missing?'未见新增':'暂无对比'}<small>${missing?missing+' 站暂无对比':changes.length?changes.length+' 站有变化':''}</small></span>${icon('chev') }`,'allrow',s.d)
 }).join('')}</div><p class="small under">汇总各站最近两次完整记录。首次采集后要等下一次才能比较。</p>`;
}

function card(d,n=28){
 let code=0;
 for(const ch of d)code=(code*31+ch.charCodeAt(0))%colors.length;
 return mark(code,n);
}
function repairBanner(){
 const blocked=[],list=pendingRepairs(blocked);
 const note=blocked.length?'<div class="banner">'+esc(blocked.join(' '))+'</div>':'';
 if(!list.length&&!repairProgress)return note;
 const first=list.find(task=>task.country)||list[0];
 const label=first?(first.domain+(list.length>1?' 等 '+list.length+' 份报表':' · '+(first.country?market(first):'全球'))):'';
 const message=repairProgress||repairError||('Ahrefs · '+label+' 待修复');
 return '<div class="banner split"><span class="grow">'+esc(message)+'</span>'+
   btn('repair-ahrefs',repairProgress?'修复中…':repairError?'重试':'修复','solid','',repairProgress?'disabled':'')+'</div>'+note;
}
function render(){
 const header=`<header class="top"><div class="row brand"><span class="logo">${icon('radar',20)}</span>竞对</div>
 <div class="split">${btn('refresh',icon('refresh',14)+'刷新','muted') }${btn('import','导入','muted') }${btn('help','数据来源','muted')}
 ${window.top===window?'':btn('window','独立页 ↗','muted loads')}</div></header>`;
 const banner=repairBanner()+(warnings.length?`<div class="banner">${esc(warnings.join(' '))}</div>`:'');
 if(!site){
  $('app').innerHTML=header+banner+`<div class="todo blank"><h2>先添加你的网站</h2><p class="muted">只要自己的域名，就能从已有排名和公开首页找词，再找提供相同功能的站。</p>${addSite()}</div>`;
  return;
 }
 const {canFilter,strong,list}=filteredRows();
 if(!canFilter)sharedOnly=false;
 const current=list.find(r=>r.d===chosen)||list[0];
 chosen=current?.d||'';
 $('app').innerHTML=header+banner+`<div class="main">
 <aside class="side"><h3>我的站点 · ${sites.length}</h3>
 ${btn('all',icon('grid',18)+'<span class="grow">全部站点</span><span class="pill">'+sites.reduce((n,s)=>n+count(s),0)+'</span>','site '+(overview?'on':''))}
 ${siteList()}${addSite()}<p class="foot small">站名旁为待确认数。<br>数据保存在这台电脑。</p></aside>
 <main class="workspace ${focus?'focused':''}">
 ${overview?allSites():`<div class="sitebar narrow split">${btn('choose',mark(site.n,20)+'<span class="grow domain">'+esc(site.d)+'</span>'+icon('down',14),'btn') }${addSite()}</div>
 <div class="headline split"><div class="row grow"><span class="lead">${mark(site.n,44)}</span><div class="grow">
 <h1 class="domain">${esc(site.d)}</h1><div class="row muted"><span class="domain">${site.name?esc(site.name)+' · ':''}${market(site)}</span>${btn('edit',icon('edit',14),'icon','','aria-label="编辑站点" title="编辑站点"')}</div></div></div>
 <div class="line">${btn('discover','重新发现','soft')}${site.country==='US'?btn('live','在线发现','soft'):''}${btn('manual',icon('plus',14)+'加对标站','btn addmanual')}</div></div>
${site.homepage&&site.homepage!==site.d?`<p class="small">识别首页　${esc(site.homepage)}　·　排名按 ${esc(site.d)} 归并</p>`:''}
${discoveryInfo(site)}
 <div class="tabs">${Object.entries(modes).map(([k,v])=>btn('mode',v+'<span class="pill">'+count(site,k)+'</span>',status===k?'active':'',k,flag(status===k))).join('')}</div>
 <div class="split switchrow"><div class="switch">${Object.entries(groups).map(([k,v])=>btn('group',icon(k==='direct'?'direct':'chart')+v+'<span class="num">'+count(site,status,k)+'</span>',group===k?'active':'',k,flag(group===k))).join('')}</div>
 <span class="muted row">${icon('globe',14)} ${market(site)} · 自然搜索</span></div>
 ${current?`<div class="board"><div class="resultscol"><div class="results">
 ${canFilter?`<div class="caption">${btn('filter','至少 2 个共同词 · '+strong.length+' 站','filter','',flag(sharedOnly))}</div>`:''}
 <div class="colhead"><span>#</span><span class="row wrap">网站 · ${list.length} 个
 ${status==='pending'?btn('track-many','全部跟踪','row-action'):''}</span>
 <span>${group==='direct'?'匹配词':'月增幅'}</span></div>
 ${list.slice(0,take).map(candidate).join('')}</div>
 ${list.length>take?btn('more','查看更多 · 还有 '+(list.length-take)+' 站','btn more'):''}
 <div class="small under">${group==='direct'?'共同词按同源、同地区、同批次的排名计算。只命中相关词的站需再核实。':'比较连续完整月的整站自然流量估算。'}</div></div>
 <div class="detail">${detail(current)}</div></div>`:empty()}
 `}
 </main></div>`;
}

function discoveryInfo(s){
 const groups=[
  ['本站排名',s.rankTerms],
  [s.profile?.source==='model'?'AI 推断':'首页提取',s.profile?.terms],
  ['上次在线检索',s.onlineTerms],
  ['手动补充',s.seeds]
 ].filter(([,terms])=>terms?.length);
 const clues=s.clues||[];
 const terms=[...new Set(groups.flatMap(([,words])=>words))];
 if(!terms.length)return '';
 return `<div class="signals"><details><summary>关键词来源 · ${terms.length} <span class="sample">${esc(terms.slice(0,2).join('、'))}</span></summary>
 ${groups.map(([label,words])=>`<p><b>${label}</b>　${esc(words.join('、'))}</p>`).join('')}
 <p class="muted">首页和 AI 识别的词用于找站。只有排名报表才能证明搜索位次。</p></details>
 ${clues.length?`<details class="clues"><summary>站点线索 · ${clues.length} <span class="muted">待核实</span></summary>
 <p>以下线索未验证排名和增长。AI 建议的域名可能不存在。</p>
 ${btn('track-clues','全部加入竞对 · '+clues.length,'link')}
 ${clues.map(x=>`<div class="clue"><div class="grow domain"><b>${keywordReport(x.d)}</b>
 <small class="small">${esc(x.source)}${x.at?' · '+new Date(x.at).toLocaleDateString('zh-CN'):''}　${esc(x.term)}</small></div>
 ${btn('clue','查看线索','soft',x.d)}</div>`).join('')}</details>`:''}</div>`;
}

function empty(){
 const other=group==='direct'?'growth':'direct',n=count(site,status,other);
 const msg=status==='pending'?(group==='growth'?'暂无可确认的连续增长':'暂无新的直接竞对'):status==='tracked'?'这组还没有跟踪的站':'这组没有忽略的站';
 return `<div class="blank"><h2>${msg}</h2><p class="muted">${status==='pending'?(group==='growth'?'需要相关词和连续三个完整月份的同市场自然流量。':'还没找到有排名依据的同类站。请先看站点线索，或用「重新发现」核对本站功能。'):'在这个站点做的选择只影响当前项目。'}</p>
 ${n?btn('group','看'+groups[other]+' · '+n,'solid',other):status==='pending'?(site.country==='US'?btn('live','在线发现 · 付费','solid'):btn('discover','重新发现','solid')):btn('mode','返回待确认','solid','pending')}</div>`;
}
const fmtPct=t=>!t||t.pct==null?'暂无对比':(t.pct>0?'+':'')+t.pct+'%';
function summary(r){
 const m=r.matches[0],t=r.trend;
 if(!m)return r.manual?'手动跟踪，暂无匹配的排名。':'保留了你的选择，暂无匹配的排名。';
 if(r.group==='growth'&&t)return `命中「${esc(m.kw)}」。${t.month} 整站自然流量估算从 ${num(t.history.at(-2)[1])} 变为 ${num(t.history.at(-1)[1])}。`;
 const lead=r.matches.find(x=>x.mine&&x.position<x.mine);
 if(lead)return `${r.leading} 个词它排得更靠前。「${esc(lead.kw)}」它第 ${lead.position}，你第 ${lead.mine}。`;
 if(r.shared)return `「${esc(m.kw)}」它第 ${m.position}，你第 ${m.mine}。${r.leading?'':'共同词里你的排名都不低于它。'}`;
 return `它的「${esc(m.kw)}」排第 ${m.position}。命中相关词，未看到你的同批排名。`;
}
function controls(r,quick=false){
 const b=quick?'row-action':'solid',secondary=quick?'row-action secondary':'btn';
 if(r.status==='pending')return btn('ignore','忽略',secondary,r.d)+btn('track',(quick?'':icon('plus',14))+'跟踪',b,r.d);
 if(r.status==='ignored')return btn('restore','恢复到待确认',b,r.d);
 return btn('restore','移回待确认',secondary,r.d)+btn('move','移至'+groups[r.group==='direct'?'growth':'direct'],b,r.d);
}

function pageLink(url,label=''){
 return url?`<a href="${esc(url)}" target="_blank" rel="noreferrer noopener">${esc(label||url.replace(/^https?:\/\//,''))} ↗</a>`:'报表未提供网址';
}
function mapText(m){
 return !m?'未更新':m.error?esc(m.error):m.added!=null?`${m.day} · 新增 ${num(m.added)} 页，移除 ${num(m.removed)} 页`:m.day?`${m.day} · 已记录 ${num(m.n)} 页，等待下次比较`:'尚未采集站点地图';
}
function keywordReport(d){
 return `<a class="keyword-report" href="${esc(domainUrl(d))}" target="_blank" rel="noopener noreferrer" title="查看 ${esc(d)} 全球近 28 天的新进非品牌自然词">${esc(d)}</a>`;
}
function rowEvidence(r,compact=false){
 const m=r.matches.find(x=>x.mine&&x.position<x.mine)||r.matches[0];
 if(r.group==='growth'&&r.trend){
  const h=r.trend.history;
  if(compact)return shortNum(h.at(-2)[1])+'→'+shortNum(h.at(-1)[1]);
  return '月流量 '+num(h.at(-2)[1])+' → '+num(h.at(-1)[1]);
 }
 if(m)return m.kw+' · 对方第 '+m.position+(m.mine?'，我第 '+m.mine:'');
 return r.manual?'手动添加 · 暂无排名':'暂无匹配排名';
}
function mapBrief(m){
 if(m?.error)return '地图异常';
 if(m?.added!=null)return m.added||m.removed?'地图 +'+shortNum(m.added)+' / −'+shortNum(m.removed):'地图无增删';
 if(m?.n!=null)return '地图 '+shortNum(m.n)+' 页';
 return m?'地图未采集':'地图未更新';
}
function candidate(r,index){
 const domain=esc(r.d),evidence=esc(rowEvidence(r,true));
 const tracked=r.status==='tracked';
 const change=tracked?'<span class="map-brief">'+mapBrief(r.map)+'</span>':'';
 const modified=tracked&&r.map?.relastmod?' · '+num(r.map.relastmod)+' 页的修改日期有变化':'';
 const title=esc(rowEvidence(r))+(tracked?' · 站点地图 · '+mapText(r.map)+modified:'');
 const flow=r.group==='growth'&&r.trend?'<span class="flow-label">月流量 </span>':'';
 const metric=r.group==='growth'?(r.trend?.pct==null?'—':fmtPct(r.trend)):
  r.shared?num(r.shared)+' 共同词':r.matched?num(r.matched)+' 相关词':'—';
 const home=`<a class="home" href="https://${domain}/" target="_blank" rel="noopener noreferrer" title="打开 ${domain}" aria-label="打开 ${domain}">${icon('open',14)}</a>`;
 const backlinks=window===window.top?
  `<a class="row-action" href="backlinks.html?q=${encodeURIComponent(r.d)}" target="_blank" rel="noopener noreferrer">外链</a>`:
  btn('backlinks','外链','row-action',r.d);
 const pick=flag(chosen===r.d)+' aria-label="查看 '+domain+' 的依据"';
 return `<article class="candidate ${chosen===r.d?'selected':''}">
 <span class="c-rank">${index+1}</span>
 <span class="dname">${keywordReport(r.d)}${home}${backlinks}${btn('pick','依据','row-action',r.d,pick)}</span>
 <span class="c-share">${metric}</span>
 <div class="tools">${btn('pick','<span>'+flow+evidence+'</span>'+change,'pick',r.d,'title="'+title+'"')}
 <div class="quick">${controls(r,true)}</div></div></article>`;
}
function trend(t){
 const max=Math.max(1,...t.history.map(row=>row[1]));
 return `<section><h3>自然搜索月流量 <small>${market(site)} · ${esc(t.source)} 估算</small></h3>
 <div class="split"><b class="metric">${num(t.history.at(-2)[1])} → ${num(t.history.at(-1)[1])}</b><b class="${t.delta>0?'green':''}">${fmtPct(t)}</b></div>
 <div class="small">${t.history.at(-2)[0]} 至 ${t.month} · ${t.delta>0?'增加':'减少'} ${num(Math.abs(t.delta))}</div>
 <svg class="chart" role="img" aria-label="月趋势" viewBox="0 0 316 100">${t.history.map(([m,v],i)=>{
  const h=Math.round(v*64/max),x=i*52+26;
  return `<rect x="${x-14}" y="${80-h}" width="28" height="${h}" rx="3" fill="${i===t.history.length-1?'#0d8863':'#bfe4d8'}"><title>${m} · ${num(v)}</title></rect><text x="${x}" y="${75-h}" text-anchor="middle" fill="#364658" font-size="11">${v.toLocaleString('en',{notation:'compact',maximumFractionDigits:1})}</text><text x="${x}" y="96" text-anchor="middle" fill="#637187" font-size="11">${+m.slice(5)}月</text>`;
 }).join('')}</svg>
 ${t.pages.length?'<h3>同期增长的页面</h3>'+t.pages.map(p=>`<div class="muted long">${pageLink(p.url)}<br>${num(p.prev)} → ${num(p.now)}</div>`).join(''):'<div class="small">只有整站变化，暂不能确定哪些页面带来增长。</div>'}</section>`;
}
function evidence(r){
 if(!r.matches.length)return '';
 return `<section><h3>排名依据 <small>· ${market(site)}自然搜索</small></h3>
 <div class="keyword keys"><span>搜索词</span><span>我的站</span><span>对方</span><span></span></div>
 ${r.matches.map((m,i)=>{
  const open=expanded===''?i===0:expanded===String(i);
  return `<div class="kwbox ${open?'open':''}">${btn('keyword',`<span>${esc(m.kw)}</span><span>${m.mine?'#'+m.mine:'未知'}</span>${m.position<m.mine?'<strong>#'+m.position+'</strong>':'<span>#'+m.position+'</span>'}${icon(open?'up':'down',14)}`,'keyword',String(i),'aria-expanded="'+open+'"')}
  ${open?`<div class="paths"><span>我的站</span><span>${m.mine?pageLink(m.ownUrl):'未见同批排名'}</span><span>对方</span><span>${pageLink(m.url)}</span><span>来源</span><span>${esc(m.source)} · ${m.date} 报表</span></div>`:''}</div>`;
 }).join('')}
 <p class="evidence">共同词 ${r.shared} 个，另有 ${r.matched-r.shared} 个相关词。蓝色表示对方排在前面。${r.matched>r.matches.length?'仅展示前 '+r.matches.length+' 个词。':''}</p></section>`;
}
function detail(r){
 const other=sites.filter(s=>s!==site).map(s=>[s,rows(s).find(e=>e.d===r.d)]).filter(pair=>pair[1]);
 const m=r.matches[0], info=m?`${esc(m.source)} · ${m.date} 报表`:'暂无排名报表';
 return `<div class="compact">${btn('back',icon('back')+'返回'+groups[group],'back')}</div>
 <div class="row detailtop">${card(r.d,36)}<div class="grow domain"><b>${keywordReport(r.d)}</b>
 <small class="small">${r.manual?'手动添加':!r.qualified?'待复核':r.shared?'自动发现':'相关词匹配'} · ${modes[status]}</small></div>
 <span class="tag ${group==='growth'?'up':''}">${groups[group]}</span></div>
 <p class="intro">${summary(r)}</p><div class="small">${info}</div>
 <div class="actions row wrap">${pageLink('https://'+r.d+'/','网站首页')}${controls(r)}</div>
 ${r.status==='tracked'?`<section><h3 class="split">站点地图 ${btn('scan',running?'更新中…':'更新','soft',r.d,running?'disabled':'')}</h3>
 <p class="muted">${mapText(r.map)}</p><div class="small">${r.map?.base?'与 '+r.map.base+' 比较':''}</div>
 ${r.map?.relastmod!=null?`<div class="small">${r.map.relastmod} 页的修改日期有变化</div>`:''}
 ${[['新增网址',r.map?.urls],['移除网址',r.map?.removedUrls]].map(([label,urls])=>urls?.length?
  `<details class="roll small"><summary>${label} · 前 ${urls.length} 条</summary>${urls.map(url=>pageLink(url)).join('<br>')}</details>`:'').join('')}</section>`:''}
 ${group==='growth'&&r.trend?trend(r.trend):''}
 ${other.length?`<section><h3>它和我的其他站</h3>${other.map(([s,t])=>btn('cross',mark(s.n,20)+`<span class="grow domain">${esc(s.d)}</span><span class="muted">${t.shared?t.shared+' 个共同词':t.matched?'相关词匹配':'已保留'}</span><span class="tag grey">${modes[t.status]}</span>${icon('chev',14)}`,'cross',s.d)).join('')}</section>`:''}
 ${evidence(r)}
 ${!r.trend?'<section class="small">近期暂无可比较的整月自然流量。</section>':group==='direct'?trend(r.trend):''}`;
}

function openSite(s,r){
 site=s;overview=false;focus=!!r;expanded='';chosen=r?.d||'';take=25;sharedOnly=false;
 status=r?.status||Object.keys(modes).find(k=>count(site,k))||'pending';
 group=r?.group||(count(site,status,'direct')||!count(site,status,'growth')?'direct':'growth');
 localStorage.setItem('selectedCompetitorSite',site.d);
}
function showDialog(title,inside){
 $('modal').innerHTML=`<div class="split"><h2 id="dialogTitle">${title}</h2>${btn('close',icon('close',18),'icon','','aria-label="关闭"')}</div>${inside}`;
 if(!$('modal').open)$('modal').showModal();
}
function editor(title,body,label,save){
 showDialog(title,`<form id="editor">${body}<div id="error" class="warning" role="alert"></div>
 <div class="row actions">${btn('close','取消','btn')}<button class="solid" type="submit">${label}</button></div></form>`);
 const f=$('editor');
 f.querySelector('input:not([readonly]),textarea')?.focus();
 f.onsubmit=async e=>{
  e.preventDefault();
  if(busy)return;
  busy=true;
  const submit=f.querySelector('[type=submit]');
  const data=new FormData(f);
  submit.textContent='处理中…';submit.disabled=true;
  $('modal').querySelectorAll('button,input,select,textarea').forEach(x=>x.disabled=true);
  try{
   const message=await save(data,f);
   $('modal').close();scrollTo(0,0);
   if(typeof message==='function')message();
   else if(message)toast(message);
  }catch(err){
   $('error').textContent=err.message;
   $('modal').querySelectorAll('button,input,select,textarea').forEach(x=>x.disabled=false);
   if(f.elements.useAi)f.elements.useAi.disabled=f.elements.localOnly.checked;
   submit.textContent=label;
  }finally{busy=false}
 };
}
const call=CompetitorSync.call;
let initialized=false,stats={};
async function load(sync=false,d='',target='',showList=false){
 const id=++loadId;
 const result=sync?await CompetitorSync.sync():{data:await call('state')};
 if(id!==loadId)return;
 const data=result.data;
 stats={reports:data.reports,months:data.months,aiReady:data.aiReady};
 knownReports=data.known;
 if(sync){
  warnings=result.warnings;
  if(result.repairs){repairTasks=result.repairs;oversized=result.oversized;repairError=''}
  else if(repairProgress)throw Error('未能读取本机报表，请重试。');
 }
 liveReceipt=data.receipt;running=data.running;
 const last=d||site?.d||localStorage.getItem('selectedCompetitorSite');
 sites=data.sites.map((s,n)=>({...s,n}));
 const s=sites.find(x=>x.d===last)||sites[0];
 if(s&&(d||site?.d!==s.d))openSite(s,s.rows.find(r=>r.d===target));
 else site=s;
 if(showList)focus=false;
 if(focus&&!site?.rows.some(r=>r.d===chosen&&r.status===status&&r.group===group))focus=false;
 render();initialized=true;
 if(deferred){const value=deferred;deferred=null;receiveCompetitor(value)}
 clearTimeout(refreshJob);
 if(running)refreshJob=setTimeout(refreshNow,2000);
}
function showError(e){
 if(!initialized) $('app').innerHTML=`<div class="todo blank"><h2>无法读取本机数据</h2><p>${esc(e.message)}</p>${btn('refresh','重新连接','btn')}</div>`;
 else {warnings=[e.message];render()}
}
function refreshNow(){
 if(busy||$('modal').open){pendingChange=true;return}
 load().catch(showError);
}
CompetitorSync.changes.onmessage=refreshNow;
$('modal').oncancel=e=>{if(busy)e.preventDefault()};
$('modal').onclose=()=>{if(pendingChange){pendingChange=false;refreshNow()}};
function selectSite(name='project'){
 return `<label>我的站点<select name="${name}">${sites.map(s=>`<option value="${esc(s.d)}" ${site===s?'selected':''}>${esc(s.d)}</option>`).join('')}</select></label>`;
}
function discoveryForm(value={},again=false){
 const d=again?site.d:'';
 const extra=value.keyword?[value.keyword]:[];
 const fields=again?`<p class="note">${esc(site.homepage||d)} · ${market(site)}</p>`:
  `<label>我的域名<input name="domain" required maxlength="300" placeholder="例如 example.com" autocomplete="off"></label>
  ${extra.length?`<p class="note">同时保留这个词　${esc(extra[0])}</p>`:''}
  ${value.domains?`<p class="note">先添加自己的站点，再确认要跟踪的 ${value.domains.length} 个域名。</p>`:''}`;
 editor(again?'重新发现':'添加我的站',fields+`<p class="muted">${again?'':'默认美国市场，保存后可编辑。'}先匹配本机排名，再读取本站公开首页，自动找词和同类站。</p>
 <label class="opt"><input type="checkbox" name="localOnly">仅用本机数据</label>
 ${stats.aiReady?`<label class="opt"><input type="checkbox" name="useAi">使用 AI 提炼关键词</label>
 <p class="small">仅本次向已配置的需求说明模型发送域名和公开首页片段，可能收费。</p>`:'<p class="small">可在「设置 → 模型网关」启用需求说明模型，让 AI 帮你提炼关键词。</p>'}
 <p class="small">不会自动提交 DataForSEO 付费查询。</p>`,again?'开始发现':'添加并自动发现',async (data,f)=>{
  let domain=d;
  const label=f.querySelector('[type=submit]');
  if(!again){
   const added=await call('add',{domain:data.get('domain').trim(),seeds:extra});
   domain=added.domain;
  }
  warnings=[];
  // 项目已保存。网络失败不重建项目，也不自动重发模型请求。
  if(!data.has('localOnly')){
   label.textContent='正在识别首页…';
   try{
    const res=await call('discover',{domain,confirmed:true,useAi:data.has('useAi')});
    if(res.warning)warnings.push(res.warning);
   }catch(e){warnings.push(domain+' · '+e.message+' 已保留本机记录。')}
  }
  try{await load(false,domain)}
  catch(e){showError(Error('项目已保存，读取结果失败。请点「刷新」，不要重复提交。'+e.message));return}
  if(value.domains)return ()=>trackMany(value);
  return '已匹配本机报表 · '+count(site)+' 个待确认';
 });
 const form=$('editor');
 form.elements.localOnly.onchange=()=>{
  const ai=form.elements.useAi;
  if(ai){ai.checked=false;ai.disabled=form.elements.localOnly.checked}
 };
}

function form(type,value={}){
 if(type==='new')return discoveryForm(value);
 const manual=type==='manual',edit=type==='edit';
 const title=manual?'手动添加对标站':'编辑站点';
 editor(title,`${manual?selectSite():''}<label>${manual?'对标站域名':'我的域名'}<input name="domain" placeholder="例如 mysite.com" autocomplete="off" required maxlength="300" value="${esc(edit?site.d:value.domain||'')}" ${edit?'readonly':''}></label>
 ${manual?`<label>归入<select name="type">${Object.entries(groups).map(([g,v])=>`<option value="${g}" ${group===g?'selected':''}>${v}</option>`).join('')}</select></label>`:`
 <label>站点备注 <small>可选</small><input name="note" maxlength="60" placeholder="例如 图片去背景" value="${edit?esc(site.name):''}"></label>
 <label>市场 <small>美国 US，全球 WW，或其他两位地区代码</small><input name="country" maxlength="2" pattern="[a-zA-Z]{2}" required value="${edit?site.country:'US'}"></label>
 <label>关注词 <small>可选，用逗号或换行分隔</small><textarea name="seeds" rows="4" maxlength="5000" placeholder="remove background, white background">${esc(edit?site.seeds.join('\n'):value.keyword||'')}</textarea></label>`}
 <p class="small">保存后只匹配本机数据。在线查询和站点地图更新都需要单独确认。</p>`,
 manual?'添加并跟踪':'保存并匹配',async data=>{
 const domain=data.get('domain').trim();
 if(manual){
  const saved=await call('mark',{project:data.get('project'),domain,group:data.get('type'),status:'tracked',manual:true});
  await load(false,data.get('project'),saved.domain);return '已加入跟踪';
 }
 const seeds=data.get('seeds').split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
 const saved=await call('edit',{domain,name:data.get('note'),country:data.get('country').toUpperCase(),seeds});
 await load(false,saved.domain);
 return '已匹配本机报表 · '+count(site)+' 个待确认';
 });
}
function trackMany({domains,source,initialGroup='direct'}){
 const options=Object.entries(groups).map(([k,label])=>`<option value="${k}" ${initialGroup===k?'selected':''}>${label}</option>`).join('');
 editor('批量加入竞对',`<p class="note">${esc(source)} · 筛选出 ${domains.length} 个域名</p>
 <div class="batch-list" tabindex="0">${esc(domains.join('\n'))}</div>
 ${selectSite()}<label>新站归入<select name="type">${options}</select></label>
 <p class="small">已有分组保持不变。自动跳过重复域名、自有站、已跟踪和已忽略的站。只在本机保存。</p>`,
 '全部加入跟踪',async data=>{
  const project=data.get('project');
  let result;
  try{result=await call('track-many',{project,domains,group:data.get('type')})}
  catch(e){
   if(e.message==='不支持的操作')throw Error('请先在源码目录执行 python3 manage.py restart 重启本机服务，再点一次加入。');
   throw e;
  }
  const reasons={own:'自有站',duplicate:'重复',tracked:'已跟踪',ignored:'已忽略',invalid:'无效'};
  const skipped=Object.entries(reasons).filter(([k])=>result[k]).map(([k,v])=>v+' '+result[k]);
  const message=[project,'新增跟踪 '+result.added+' 站',...skipped].join(' · ');
  try{await load(false,project,result.first,true)}
  catch(e){showError(Error(message+'。读取最新结果失败，请点「刷新」。'+e.message));return}
  return message;
 });
}
function receiveCompetitor(value){
 if(!initialized||busy){deferred=value;return}
 if(value.domains)return site?trackMany(value):discoveryForm(value);
 if(value.domain){
  if(!site)return showDialog('先添加你的站点',`<p>保存自己的域名后，再把 ${esc(value.domain)} 加入对标站。</p>${addSite()}`);
  return form('manual',value);
 }
 if(!site)return form('new',value);
 editor('加入关注词',selectSite()+`<p class="note">${esc(value.keyword)}</p>`,'保存并匹配',async data=>{
  const s=sites.find(x=>x.d===data.get('project'));
  await call('edit',{domain:s.d,name:s.name,country:s.country,seeds:[...new Set([...s.seeds,value.keyword])]});
  await load(false,s.d);return '已加入关注词';
 });
}
window.receiveCompetitor=receiveCompetitor;
function importData(){
 editor('导入自然排名或月流量',`<p class="muted">选择 CSV 或 TSV，原文件合计最多 32 MB，转换后最多 16 MB。下方的来源、市场和日期只用于补齐缺少的列。</p>
 <label>报表<input name="files" type="file" accept=".csv,.tsv,.txt" multiple required></label>
 <label>数据来源<input name="source" placeholder="Ahrefs 或 Semrush"></label>
 <label>市场<input name="country" placeholder="例如 US" maxlength="2"></label>
 <label>报表日期<input name="date" type="date"></label>
 <details class="space small"><summary>查看列名和口径</summary>
 <p class="long">排名表<br>source,country,domain,date,keyword,position,url,brand</p>
 <p class="long">月流量表<br>source,country,domain,month,organic_visits,url</p>
 月份用 YYYY-MM。整站流量留空网址，单页填完整 URL。只导入同口径完整月份。相同来源和地区下，更新的排名表会替代同站旧表。</details>`,'导入并自动匹配',async data=>{
  const payload={reports:[],traffic:[]},notes=[];
  const files=data.getAll('files');
  if(files.reduce((n,f)=>n+f.size,0)>32000000)throw Error('请按站点分批导入，每批不超过 32 MB。');
  for(const f of files){
   const bytes=new Uint8Array(await f.arrayBuffer());
   const enc=bytes[0]===255&&bytes[1]===254?'utf-16le':bytes[0]===254&&bytes[1]===255?'utf-16be':'utf-8';
   const batch=await CompetitorImport.parse(new TextDecoder(enc).decode(bytes),Object.fromEntries(data));
   payload.reports.push(...batch.reports);payload.traffic.push(...batch.traffic);notes.push(...batch.warnings);
  }
  await call('import',payload);warnings=notes;await load(false,site?.d);
  return '已导入 '+payload.reports.length+' 份排名表和 '+payload.traffic.length+' 条流量记录';
 });
}
function paid(){
 const d=site.d;
 editor('确认本次付费查询',`<p>查询 <b class="long">${esc(d)}</b> 的美国自然排名、同词网站、双方排名页面和历史自然流量。</p>
 <p class="muted">将向 DataForSEO 提交域名、相关词和候选站域名。最多查 20 个词、6 组交集和 70 个站的历史流量。</p>
 <p class="note long">自动查询本站排名，再补充已识别的搜索词。${esc([...new Set([...(site.rankTerms||[]),...(site.profile?.terms||[]),...site.seeds,...(site.onlineTerms||[])])].slice(0,8).join('、'))}</p>
 <p>按当前价预计不超过 0.50 美元。只执行一次，可能需要等待。请保持本页打开。</p>`,'确认查询一次',async()=>{
 // 付费提交后不再恢复原表单。即使读取状态失败，也只能重读本机结果。
 let receipt;
 try{
  receipt=await call('live',{domain:d,confirmed:true});
 }catch(error){
  warnings=[error.message,'未收到本次回执。若请求已发出，请先核对账单，再决定是否重新查询。'];
  render();return;
 }
 liveReceipt=receipt;
 warnings=[receipt.cost==null?'费用未知，请在服务商处核对。':'本次费用 $'+receipt.cost,...receipt.warnings];
 render();
 try{await load(false,d)}
 catch(error){
  warnings.push('读取结果失败。点「刷新」重读本机记录，不会再次付费。'+error.message);
  render();
 }
 return '查询结束，请查看本次记录';
 });
}
function help(){
 const r=liveReceipt;
 const url=site?'https://app.ahrefs.com/site-explorer/organic-keywords?'+new URLSearchParams({target:site.d,mode:'subdomains',country:site.country.toLowerCase(),currentDate:'today'}):'';
 showDialog('数据来源与发现规则',`<p>本机已收录 ${stats.reports} 份排名表和 ${stats.months} 条月度流量记录。</p>
 <p><b>直接竞对</b><br>同一市场里至少命中两个词。优先看同来源、同日且双方都有的排名。只有相关词的站需要你再判断。</p>
 <p><b>增长参考</b><br>近期命中相关词，且同来源、同市场的三个完整月份自然流量连续上涨。已有两个共同排名词时，优先放在直接竞对，仍展示增长证据。</p>
 <p class="muted">Ahrefs 自然关键词采集完成后自动匹配，也可导入 CSV。在线发现使用 DataForSEO 美国英语数据库，报表日期为查询日，未返回网址的只显示排名。所有排名和估算都受覆盖范围限制。</p>
 ${url&&site.country!=='WW'?pageLink(url,'打开本站 Ahrefs 自然关键词'):''}
 ${r?`<p class="note">最近一次在线发现<br>${esc(r.project)} · ${r.date} · ${r.cost==null?'费用未知':'$'+r.cost}<br>${esc(r.warnings.join(' '))}</p>`:''}
 <p class="small">刷新只读本机报表，不会产生费用。付费查询请在设置中填写 DataForSEO 账号，勾选「竞对在线发现」即可。Trends 自动查 KD 可独立关闭。</p>`);
}

async function repairReports(){
 const project=site?.d,marketCode=site?.country;
 const checkMarket=()=>{
  if(project!==site?.d||marketCode!==site?.country)throw Error('当前站点或市场已变化，请确认后重试。');
 };
 const requested=pendingRepairs().sort((a,b)=>Number(!a.country)-Number(!b.country));
 if(!requested.length)return;
 busy=true;
 repairError='';
 repairProgress='正在核对本机报表…';
 render();
 try{
  await navigator.locks.request('competitor-repair',{ifAvailable:true},async lock=>{
   if(!lock)throw Error('另一窗口正在修复，请稍后刷新。');
   await load(true);
   checkMarket();
   const failed=[];
   let tooLarge=false;
   for(const task of requested){
    const {domain,country,date}=task;
    const current=pendingRepairs().find(r=>r.domain===domain&&r.country===country&&r.date===date);
    if(!current){
     if(!repairTasks.some(r=>r.domain===domain&&r.date===date&&knownReports.includes(r.matches[country])))
       failed.push(domain+' 的报表已变化，请刷新后核对。');
     continue;
    }
    if(!country)throw Error(site?'请在「编辑站点」选择单个国家或地区。':'请先添加自己的站点，确定补采市场。');
    if(current.id){failed.push(domain+' 的本机报表尚未导入。');continue}
    const update=(n,total)=>{
     repairProgress=domain+' · '+(n?'已采集 '+n+' / '+total:'正在读取 Ahrefs…');
     render();
    };
    update();
    let id;
    try{id=await repairAhrefsReport(current,update)}
    catch(e){
     if(e instanceof OversizedAhrefsReport){
      localStorage.setItem(sizeKey(current),e.message);
      tooLarge=true;
      continue;
     }
     if(!/没有关键词|显示当前排名/.test(e.message))throw e;
     failed.push(domain+' · '+e.message);continue;
    }
    repairProgress=domain+' · 正在匹配竞对…';
    render();
    await load(true);
    checkMarket();
    if(!knownReports.includes(id))failed.push(domain+' 已补采，本机尚未确认导入。');
   }
   if(failed.length)throw Error((failed.length>1?failed.length+' 份待处理。':'')+failed[0]);
   if(!tooLarge)toast('报表已修复，竞对已更新');
  });
 }catch(e){
  repairError=/登录/.test(e.message)?'请登录 Ahrefs 后重试。':
   /No tab with id|Frame with ID|Cannot access/.test(e.message)?'无法读取 Ahrefs，请检查登录和网站权限。':e.message;
  if(!pendingRepairs().length)warnings.push(repairError);
 }finally{
  busy=false;repairProgress='';render();
  if(deferred){const value=deferred;deferred=null;receiveCompetitor(value)}
  if(pendingChange){pendingChange=false;refreshNow()}
 }
}

async function click(el){
 const cmd=el.dataset.cmd,v=el.dataset.value;
 if(busy)return;
 if(cmd==='close')return $('modal').close();
 if(cmd==='window')return chrome.tabs.create({url:chrome.runtime.getURL('competitors.html')});
 if(cmd==='backlinks')return window.parent.openBacklinks(v);
 if(cmd==='refresh'){await load(true);return toast('本机数据已刷新')}
 if(cmd==='repair-ahrefs')return repairReports();
 if(cmd==='import')return importData();
 if(cmd==='help')return help();
 if(cmd==='discover')return discoveryForm({},true);
 if(cmd==='clue'){
  const clue=site.clues.find(x=>x.d===v);
  if(clue)showDialog('待核实的站点',`<p class="long">${keywordReport(v)}</p><p>线索来自${esc(clue.source)}，相关词为「${esc(clue.term)}」。请先确认域名和网站功能，暂未核实流量。</p>
   <div class="actions row wrap">${pageLink('https://'+v+'/','访问网站')}${btn('manualClue','加对标站','btn',v)}</div>`);
  return;
 }
 if(cmd==='manualClue')return form('manual',{domain:v});
 if(cmd==='track-clues')return trackMany({domains:site.clues.map(x=>x.d),source:'站点线索'});
 if(cmd==='track-many'&&status==='pending')return trackMany({domains:filteredRows().list.map(r=>r.d),source:'待确认 · '+groups[group],initialGroup:group});
 if(cmd==='live')return paid();
 if(cmd==='choose')return showDialog('我的站点',`<div class="side" style="display:flex;background:white;padding:10px 0;border:none">${btn('all',icon('grid')+'全部站点','site')}${siteList()}${addSite()}</div>`);
 if(cmd==='scan'){
  const project=site.d;
  return editor('更新站点地图',`<p class="long">读取 ${esc(v)} 的公开站点地图，首次更新建立基线。另一天再次更新后，可比较新增和移除的网址。</p><p class="small">仅在本机比较，不调用付费接口。</p>`,'更新这个站',async()=>{
    const result=await call('scan',{domain:v,project,confirmed:true});
    await load();return result.started?'已开始更新':'已有更新进行中';
  });
 }
 if(['manual','edit','new'].includes(cmd))return form(cmd);
 if($('modal').open)$('modal').close();
 if(cmd==='all'){overview=true;focus=false}
 if(['site','cross'].includes(cmd))repairError='';
 if(cmd==='site'||cmd==='cross'){
  const s=sites.find(s=>s.d===v);
  openSite(s,cmd==='cross'?rows(s).find(r=>r.d===chosen):null);
 }
 if(cmd==='mode'||cmd==='group'){
  if(cmd==='mode'){status=v;if(!count(site,status,group)&&count(site,status))group=group==='direct'?'growth':'direct'}
  else group=v;
  chosen='';expanded='';focus=false;take=25;sharedOnly=false;
 }
 if(cmd==='filter'){sharedOnly=!sharedOnly;chosen='';expanded='';focus=false;take=25}
 if(cmd==='more')take+=25;
 if(cmd==='pick'){chosen=v;expanded='';focus=true}
 if(cmd==='back')focus=false;
 if(cmd==='keyword'){
  expanded=el.getAttribute('aria-expanded')==='true'?'none':v;
  const scroll=document.querySelector('.detail').scrollTop;
  render();document.querySelector('.detail').scrollTop=scroll;
  document.querySelector('button[data-cmd="keyword"][data-value="'+v+'"]').focus({preventScroll:true});return;
 }
 if(['track','ignore','restore','move'].includes(cmd)){
  const nextGroup=cmd==='move'?(group==='direct'?'growth':'direct'):group;
  const next=({track:'tracked',ignore:'ignored',restore:'pending',move:'tracked'})[cmd];
  const project=site.d;
  busy=true;
  try{
   await call('mark',{project,domain:v,status:next,group:nextGroup});
   group=nextGroup;chosen=cmd==='move'?v:'';focus=cmd==='move';expanded='';
   await load();
   toast(v+' · '+(cmd==='move'?'已移至'+groups[group]:cmd==='restore'?'已移回待确认':modes[next])+' · '+project);
  }finally{busy=false}
 } else render();
 if(['all','cross','site','back'].includes(cmd)||$('stage').clientWidth<=827&&cmd!=='more')scrollTo(0,0);
}
document.addEventListener('click',e=>{
 const el=e.target.closest('[data-cmd]');
 if(el)click(el).catch(showError);
});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('modal').open&&focus){focus=false;render();scrollTo(0,0)}});
$('app').innerHTML='<div class="todo">正在读取本机报表…</div>';
// 先显示项目，读取本机 Ahrefs 历史期间仍可操作。
load().then(()=>load(true)).catch(showError);

