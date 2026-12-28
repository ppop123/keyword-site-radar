/* global AhrefsStore, CompetitorAhrefs, CompetitorSync, collectAhrefsKeywords, waitForAhrefsTable */
class OversizedAhrefsReport extends Error {}
// 仅在用户点修复后读取官方报表。临时标签一旦被用户接管，就不再翻页或关闭。
async function repairAhrefsReport({target,country,date,mode}, progress) {
  const params=new URLSearchParams({target,mode,country:country.toLowerCase(),currentDate:date,
    compareDate:'dontCompare',limit:'100',offset:'0'});
  params.sort();
  const base='https://app.ahrefs.com/site-explorer/organic-keywords?';
  const sourceUrl=base+params;
  let expected=sourceUrl, touched=false;
  const tab=await chrome.tabs.create({url:sourceUrl,active:false});
  const activate=({tabId})=>{if(tabId===tab.id)touched=true};
  const match=url=>{
    if(!url?.startsWith(base))return false;
    const u=new URL(url);
    u.searchParams.sort();
    return u.href===expected;
  };
  const check=async()=>{
    const t=await chrome.tabs.get(tab.id);
    if(!match(t.pendingUrl||t.url))throw Error('报表已跳转，请确认 Ahrefs 已登录。');
    if(touched||t.active||t.pinned)throw Error('报表已被接管，补采已停止。');
    return !t.pendingUrl&&t.status==='complete';
  };
  const close=async()=>{
    try{
      const t=await chrome.tabs.get(tab.id);
      const url=t.pendingUrl||t.url;
      const login=/^https:\/\/app\.ahrefs\.com\/(?:user\/)?(?:login|sign-in)(?:[/?#]|$)/.test(url);
      if(!touched&&!t.active&&!t.pinned&&(match(url)||login))await chrome.tabs.remove(tab.id);
    }catch(e){if(!/No tab with id/.test(e.message))console.warn('关闭临时报表失败',e.message)}
  };
  chrome.tabs.onActivated.addListener(activate);
  window.addEventListener('pagehide',close);
  const meta={key:crypto.randomUUID(),runId:crypto.randomUUID(),kind:'keywords',ctx:JSON.stringify([sourceUrl,'keywords-v1']),
    sourceUrl,offset:0,pagesDone:0,count:0,total:null};
  const rows=[];
  let bytes=0;
  const readPage=async offset=>{
    params.set('offset',offset);
    const url=base+params;
    if(url!==expected){
      if(!await check())throw Error('报表正在切换，请重试。');
      expected=url;
      await chrome.tabs.update(tab.id,{url});
    }
    const deadline=Date.now()+30000;
    while(!await check()){
      if(Date.now()>deadline)throw Error('Ahrefs 加载超时，请稍后重试。');
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    const dest={tabId:tab.id};
    await chrome.scripting.executeScript({target:dest,files:['ahrefs.js']});
    const p=await waitForAhrefsTable(async()=>{
      if(!await check())throw Error('报表正在切换，请重试。');
      const [r]=await chrome.scripting.executeScript({target:dest,func:()=>{
        try{return {page:window.__pkAhrefs.scan('keywords')}}
        catch(e){return {error:e.message}}
      }});
      if(r?.result?.error)throw Error(r.result.error);
      return r?.result?.page;
    });
    if(!p||!match(p.url)||!await check())throw Error('Ahrefs 报表已变化，请重试。');
    if(!p.total)throw Error('这个日期没有关键词，请在 Ahrefs 换一天采集。');
    if(meta.total!==null&&(meta.total!==p.total||JSON.stringify(meta.columns)!==JSON.stringify(p.columns)))
      throw Error('报表行数或列已变化，请重试。');
    return p;
  };
  try{
    // 所有分页都核对成功后一次写入新快照，失败不留下半张表或覆盖原始采集断点。
    await collectAhrefsKeywords(meta,false,readPage,async(changes,page)=>{
      bytes+=new TextEncoder().encode(JSON.stringify(page)).length;
      if(bytes>64000000)throw new OversizedAhrefsReport('原始报表超过 64 MB');
      rows.push(...page);
      Object.assign(meta,changes,{count:rows.length});
      progress(meta.count,meta.total);
      return meta;
    });
    // 新建快照第一次落盘的 revision 为 1，先按本机服务的实际请求体计算大小。
    const report=await CompetitorAhrefs.validatePage({...meta,revision:1,updatedAt:Date.now()},rows);
    if(!CompetitorSync.fits(report))throw new OversizedAhrefsReport('导入数据超过 16 MB');
    const saved=await AhrefsStore.save({...meta,status:'done'},rows,true);
    return CompetitorAhrefs.reportId(saved);
  }finally{
    window.removeEventListener('pagehide',close);
    await close();
    chrome.tabs.onActivated.removeListener(activate);
  }
}
