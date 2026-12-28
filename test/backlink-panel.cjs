// 离线侧栏，用完整采集页事件验证提交入口接线。仅模拟 Chrome API 和本机响应。
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH});
  try{
    const page=await browser.newPage({viewport:{width:395,height:845}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(4000);
    await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<!DOCTYPE html><html lang="zh"><body><main id="view"></main></body></html>'}));
    await page.goto('http://127.0.0.1:18793/');
    const ext = name=>path.resolve(__dirname,'../extension',name);
    await page.addStyleTag({path:ext('panel.css')});
    await page.evaluate(()=>{
      window.API='http://127.0.0.1:18793';
      window.view=document.getElementById('view');
      window.chrome ??= {};
      window.S={view:'backlinks',tableScroll:{}};
      window.render=()=>SemBacklinksPanel.render();
      window.scrollTop=()=>{};
      window.semrushBacklinksUrl=d=>'https://sem.3ue.co/analytics/backlinks/backlinks/?q='+d+'&searchType=domain';
      window.esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
      const url='https://sem.3ue.co/analytics/backlinks/backlinks/?q=demo.net&searchType=domain';
      const tab={id:1,status:'complete',url};
      window.activeTab=async()=>({...tab});
      const shape={url,pageSize:2,totalRows:2,totalPages:1};
      const run={...shape,domain:'demo.net',id:'abc',state:'paused',revision:0,savedPages:0,rowCount:0,createdAt:'2026-12-27'};
      window.pausedWww=()=>{tab.url=url.replace('demo.net','www.demo.net');run.url=tab.url;run.savedPages=1;run.rowCount=1;run.totalPages=2;run.state='paused'};
      window.otherFilters=()=>{tab.url+='&ba_rel=nofollow'};
      window.originalFilters=()=>{tab.url=run.url};
      let doc=0,checked=false;
      chrome.tabs={onRemoved:{addListener(){}},onUpdated:{addListener(){}},get:async()=>tab,reload:async()=>{doc++}};
      chrome.scripting={executeScript:async({args})=>[{documentId:String(doc+1),result:!args?'complete':{value:args?.[0]==='read'?{...shape,url:tab.url,totalPages:run.totalPages,page:args[1][0]||1,rows:[{},{}]}:true}}]};
      window.req=[];
      window.pending=0;
      window.moreRows=false;
      window.revision='d'.repeat(64);
      const row={sourceSite:'demo.org',sourceUrl:'https://demo.org/blog/art',targetUrl:'https://demo.net/',
        channelAction:'先提交',channelCategory:'工具目录与软件清单',channelReason:'在首页提交',channelCondition:'免费',
        autoReusable:true,entryLabel:'提交工具',entryUrl:'https://demo.org/submit',sourceDr:18,firstSeenDate:'2026-11-02'};
      window.RadarLocal={request:async(url,opt)=>{
        const action=url.split('/').pop(),q=JSON.parse(opt.body);
        req.push({action,q});
        if(action==='targets')return Response.json({items:['demo.net']});
        if(action==='runs'){
          if(window.checkRepeat && !q.reportUrl)return Response.json({items:[{...run,state:'complete'}],total:1});
          if(window.checkRepeat)await new Promise(resolve=>{window.finishCheckpoint=resolve});
          return Response.json({items:[run],total:1});
        }
        if(action==='get'||action==='verify')return Response.json(run);
        if(action==='start')return Response.json(Object.assign(run,{state:'paused',savedPages:0,rowCount:0}));
        if(action==='page')return Response.json(Object.assign(run,{savedPages:q.page,rowCount:2,state:'complete'}));
        if(action==='reusable'){checked=q.reusable;return Response.json(q)}
        if(action==='find-entries')return Response.json({queued:0,pending:0});
        if(action==='entry-status')return Response.json({pending:window.pending,generation:window.pending?1:2});
        if(action==='rows'){
          if(q.limit===500 && window.holdExport)await new Promise(resolve=>{window.finishExport=resolve});
          if(q.analysisRevision && q.analysisRevision!==window.revision)
            return Response.json({error:'外链分析已更新，请刷新后重试'},{status:400});
          const all=[{...row,reusable:checked},{...row,reusable:false,sourceUrl:'https://demo.org/other',channelCategory:'待判断',autoReusable:false,channelAction:'仅参考',entryUrl:''}];
          const items=all.filter(r=>(!q.onlyReusable||r.reusable)&&(!q.channelCategory||q.channelCategory===r.channelCategory)&&(!q.channelAction||q.channelAction===r.channelAction)&&(!q.autoReusable||r.autoReusable));
          const analysis={total:2,autoCount:1,categoryCounts:{'工具目录与软件清单':1,'待判断':1},actionCounts:{'先提交':1,'仅参考':1},revision:window.revision,pending:window.pending,generation:window.pending?1:2,available:1,batch:80};
          return Response.json({items,analysis,total:window.moreRows?101:items.length,sourceDomainCount:1,through:2,reusableRevision:'b'.repeat(64)});
        }
        throw Error(action);
      }};
    });
    for(const name of ['recent-queries.js','report-suffixes.js','report-links.js','sem-backlinks-shared.js','sem-backlinks-panel.js'])await page.addScriptTag({path:ext(name)});
    // 同一个已打开的报表可能收到多次焦点通知，不能丢掉首次读取的精确断点。
    await page.evaluate(()=>{window.checkRepeat=true;window.firstContext=SemBacklinksPanel.onContext()});
    await page.waitForFunction(()=>!!window.finishCheckpoint);
    await page.evaluate(async()=>{
      await SemBacklinksPanel.onContext();
      window.checkRepeat=false;
      window.finishCheckpoint();
      await window.firstContext;
    });
    assert.equal(await page.locator('[data-bl=resume]:enabled').count(),1);
    await page.evaluate(()=>SemBacklinksPanel.onContext(true));
    const last=action=>page.evaluate(a=>req.filter(r=>r.action===a).at(-1)?.q,action);
    const el=key=>page.locator('[data-bl="'+key+'"]');
    const ready=()=>page.locator('[data-bl="refresh"]:enabled').waitFor();
    const click=async key=>{await el(key).first().click();await ready().catch(async e=>{console.log(await page.locator("body").innerText(),errors,await page.evaluate(()=>req.map(r=>r.action)));throw e;})};
    const count=async n=>assert.equal(await page.locator('.bl-table tbody tr').count(),n);
    assert.equal((await last('rows')).analyze,true);
    assert.ok(await el('find-entries').isVisible(),'paused latest run still allows earlier complete history');
    assert.equal(await page.locator('.bl-channel a').first().getAttribute('href'),'https://demo.org/submit');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if(process.env.RADAR_EVIDENCE)await page.screenshot({path:path.join(process.env.RADAR_EVIDENCE,'panel.png')});
    await click('auto-reusable');await count(1);
    await el('channel-category').selectOption('工具目录与软件清单');await ready();
    const url=new URL(await page.locator('a[aria-label="在独立页面打开"]').evaluate(a=>a.href));
    assert.equal(url.searchParams.get('channelCategory'),'工具目录与软件清单');
    assert.equal(url.searchParams.get('autoReusable'),'1');
    await click('only-reusable');await count(0);
    await click('only-reusable');await count(1);
    await click('reuse');assert.equal((await last('reusable')).reusable,true);
    const [csv]=await Promise.all([page.waitForEvent('download'),click('export')]);
    assert.equal((await last('rows')).autoReusable,true);
    assert.match(fs.readFileSync(await csv.path(),'utf8'),/https:\/\/demo.org\/submit/);
    await click('auto-reusable');await click('clear-channels');await count(2);
    await click('start');
    assert.equal((await last('page')).discoverEntries,true);
    await page.locator('[data-bl="recent"][data-domain="demo.net"]').waitFor();
    await click('find-entries');assert.deepEqual(await last('find-entries'),{domain:'demo.net',through:2});
    await el('history').selectOption('abc');await ready();
    await click('find-entries');assert.deepEqual(await last('find-entries'),{runId:'abc'});
    await click('discover');await click('start');
    assert.equal((await last('page')).discoverEntries,false);
    assert.equal((await last('rows')).analyze,true);
    await page.clock.install();
    await page.evaluate(()=>{window.pending=1;window.moreRows=true});
    await click('refresh');
    await page.getByText(/正查找/).waitFor();
    await page.evaluate(()=>{S.view='sem'});
    await page.clock.fastForward(3600);
    await page.evaluate(()=>{window.pending=0;S.view='backlinks';return SemBacklinksPanel.onContext()});
    await page.clock.fastForward(3600);
    await page.getByText(/正查找/).waitFor({state:'hidden'});
    assert.ok(await last('entry-status'));
    await page.evaluate(()=>{window.pending=1;window.moreRows=false;window.holdExport=true});
    await click('refresh');
    await page.getByText(/正查找/).waitFor();
    await el('export').click();
    await page.waitForFunction(()=>!!window.finishExport);
    await page.evaluate(()=>{S.view='sem'});
    await page.clock.fastForward(3600);
    await page.evaluate(()=>{S.view='backlinks';return SemBacklinksPanel.onContext()});
    await Promise.all([page.waitForEvent('download'),page.evaluate(()=>{window.holdExport=false;window.finishExport()})]);
    await ready();
    await page.evaluate(()=>{window.pending=0;window.moreRows=true});
    await page.clock.fastForward(3600);
    await page.getByText(/正查找/).waitFor({state:'hidden'});
    await el('channel-action').selectOption('仅参考');await ready();
    await page.evaluate(()=>{window.revision='e'.repeat(64)});
    await click('next');
    assert.equal((await last('rows')).analysisRevision,'d'.repeat(64));
    await page.getByText(/外链分析已更新/).waitFor();
    await click('refresh');
    assert.equal((await last('rows')).offset,0);
    assert.equal((await last('rows')).analysisRevision,undefined);
    await page.evaluate(()=>pausedWww());
    await el('query').fill('demo');
    await click('find');
    await page.locator('.bl-target-options button').click();await ready();
    assert.equal(await el('resume').count(),1);
    assert.ok(await el('resume').isEnabled());
    await click('recent');
    assert.ok(await el('resume').isEnabled());
    await page.evaluate(()=>{otherFilters();return SemBacklinksPanel.onContext()});
    assert.equal(await page.locator('[data-bl=resume]:enabled').count(),0);
    await page.evaluate(()=>{originalFilters();return SemBacklinksPanel.onContext()});
    assert.equal(await page.locator('[data-bl=start]:enabled').count(),0);
    await click('resume');
    assert.equal((await last('verify')).page,1);
    assert.equal((await last('page')).page,2);
    assert.equal(new URL((await last('page')).url).searchParams.get('q'),'www.demo.net');
    assert.deepEqual(errors,[]);
    console.log('PASS: discovery, capture, filters, export and resume on matching report after domain selection');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
