// 在隔离的扩展中跑真实列表、筛选和跨页交接。拦截本机请求和外部报表。
const assert=require('node:assert/strict');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ext=path.resolve(__dirname,'../extension'),code='c'.repeat(32);
const row=(d,group='direct',status='tracked')=>({d,group,status,manual:true,matches:[],matched:0,shared:0});
const site=(d,rows=[])=>({d,rows,country:'US',name:'',seeds:[]});
const sample={kw:'scanning of documents',mine:42,position:27,date:'2026-12-27',source:'Example'};
const fixtures=[['pdf-tools.com','merge pdf'],['docs-to-pdf.com','convert doc to pdf'],
  ['scan-paper.com','scan to pdf'],['doc-reader.app','extract text from pdf'],['image-docs.ai','jpg to pdf']];
const pending=Array.from({length:29},(_,i)=>{
  const [d,kw]=fixtures[i-3]||['test'+i+'.com','pdf converter'];
  return {...row(d,'direct','pending'),manual:false,shared:i<27?2:0,matched:2,leading:i<27?1:0,
    matches:[{...sample,kw,mine:i<27?42:null,position:i+1}]};
});
Object.assign(pending[0],{d:'scan-docs.com',matches:[sample],matched:24,shared:20,leading:3});
Object.assign(pending[1],{d:'long-domain-for-document-scanning-and-conversion.pages.dev',
  matches:[{...sample,kw:'pdf to scanned pdf',position:6,mine:24}],matched:14,shared:10,leading:1});
Object.assign(pending[2],{d:'edit-pdf.com',matches:[{...sample,kw:'edit pdf',position:3,mine:12}],matched:8,shared:6,leading:2});
Object.assign(pending[27],{matched:5,matches:[{...sample,mine:null,kw:'convert pdf'}]});
const sites=[{...site('mine.com',[...pending,row('studio.pages.dev','growth'),row('www.pages.dev','growth'),row('www.co.uk','growth')]),seeds:['edit photos'],
  clues:[{d:'clue.com',source:'Example',term:'edit photos'}]},site('second.com')];
Object.assign(sites[0].rows.at(-3),{trend:{month:'2026-11',pct:27.5,up:true,delta:1100,source:'Example',
  history:[['2026-10',4000],['2026-11',5100]],pages:[]},map:{day:'2026-12-27',added:3,removed:1}});
sites[0].rows.at(-2).map={day:'2026-12-27',n:42};
sites[0].rows.at(-1).map={day:'2026-12-27',error:'本次站点地图未读完整，无法确认增删。'};
pending[0].map={day:'2026-12-27',added:0,removed:0,relastmod:1};
pending[1].map={day:'2026-12-27',added:10000,removed:10000};
(async()=>{
  const ctx=await chromium.launchPersistentContext('',{
    channel:'chromium',executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH,headless:true,
    viewport:{width:380,height:810},args:['--disable-extensions-except='+ext,'--load-extension='+ext,
      '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']
  });
  try{
    ctx.setDefaultTimeout(5000);
    const errors=[],writes=[],unexpected=[];
    const ahrefs=[],imports=[];
    let reject=false,signedIn=false,refuseImport=true,firstReport=true;
    await ctx.route('**/*',route=>{
      const req=route.request(),url=new URL(req.url()),reply=json=>route.fulfill({json});
      if(url.protocol==='chrome-extension:')return route.continue();
      if(url.hostname==='sim.3ue.co')return route.fulfill({body:'report',contentType:'text/html'});
      if(url.origin==='https://scan-docs.com')return route.fulfill({body:'website',contentType:'text/html'});
      if(url.origin==='https://app.ahrefs.com'&&url.pathname==='/login')
        return route.fulfill({contentType:'text/html',body:'<p>Session expired. Please log in.</p>'});
      if(url.origin==='https://app.ahrefs.com'&&url.pathname==='/site-explorer/organic-keywords'){
        ahrefs.push(url);
        if(!signedIn)return route.fulfill({contentType:'text/html',body:'<p>Session expired. Please log in.</p><script>history.replaceState(null,"","/login")</script>'});
        const offset=Number(url.searchParams.get('offset'));
        const rows=Array.from({length:Math.min(100,101-offset)},(_,i)=>
          '<tr><td><a href="/keywords-explorer/'+(offset+i)+'">fresh term '+(offset+i)+'</a></td><td>7</td>'+
          '<td><a href="https://www.artist.pages.dev/image">Image</a></td></tr>').join('');
        const table='<h1>101 keywords</h1><table><thead><tr><th>Keyword</th><th>Position</th><th>URL</th></tr></thead>'+
          '<tbody>'+rows+'</tbody></table>';
        if(!firstReport)return route.fulfill({contentType:'text/html',body:table});
        firstReport=false;
        // 先显示空占位，等插件实际读取这张表后再填入数据。
        return route.fulfill({contentType:'text/html',body:'<h1>0 keywords</h1><table><thead><tr><th>Keyword</th></tr></thead>'+
          '<tbody><tr><td>No results found</td></tr></tbody></table><script>'+
          'new MutationObserver(()=>{if(document.body.dataset.read)document.body.innerHTML='+JSON.stringify(table)+'}).observe(document.body,{attributes:true})</script>'});
      }
      if(url.origin!=='http://127.0.0.1:18793')return route.abort();
      if(url.pathname==='/health')return reply({app:'keyword-site-radar',ok:true,
        version:require('../extension/manifest.json').version,extensionId:createHash('sha256').update(code).digest('hex')});
      if(url.pathname==='/competitor/state')return reply({sites,known:imports.map(x=>x.id),reports:imports.length,months:0,running:false});
      if(url.pathname==='/competitor/import'&&req.method()==='POST'){
        if(refuseImport)return reply({error:'模拟本机拒绝'});
        imports.push(...req.postDataJSON().reports);return reply({ok:true});
      }
      if(url.pathname==='/competitor/add'&&!sites.length){
        const d=req.postDataJSON().domain;
        sites.push(site(d));return reply({ok:true,domain:d});
      }
      if(url.pathname==='/sem-backlinks/targets')return reply({items:['target.com','target.ai']});
      if(url.pathname==='/sem-backlinks/runs'){
        const domain=req.postDataJSON().domain;
        const items=domain==='www.pages.dev'?[{id:1,domain,createdAt:'2026-12-27',state:'complete',rowCount:0,savedPages:1,totalPages:1}]:[];
        return reply({items,total:items.length});
      }
      if(url.pathname==='/sem-backlinks/rows')return reply({items:[],total:0,through:1,sourceDomainCount:0,drRevision:'0'});
      if(url.pathname==='/competitor/track-many'){
        const q=req.postDataJSON();writes.push(q);
        if(reject)return reply({error:'不支持的操作'});
        const project=sites.find(s=>s.d===q.project);
        for(const d of q.domains){
          const r=project.rows.find(x=>x.d===d);
          if(r)r.status='tracked';else project.rows.push(row(d,q.group));
        }
        return reply({ok:true,added:q.domains.length,first:q.domains[0],duplicate:0,ignored:0,tracked:0,invalid:0,own:0});
      }
      if(url.pathname.startsWith('/competitor/')||url.pathname.endsWith('/dr4'))unexpected.push(url.pathname);
      return route.abort();
    });
    const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
    const manifest=await sw.evaluate(()=>chrome.runtime.getManifest());
    assert.equal(manifest.name,'新词新站点点通');
    assert.equal(manifest.action.default_title,manifest.name);
    assert.equal(manifest.version_name||manifest.version,manifest.version);
    await sw.evaluate(key=>chrome.storage.local.set({'radar-extension-code-v1':key,'setup-dismissed-v1':true}),code);
    const p=await ctx.newPage(),radar=p.frameLocator('#competitor-view');
    p.on('pageerror',e=>errors.push(e.message));
    const act=k=>p.locator('[data-act="'+k+'"]'),cmd=k=>radar.locator('[data-cmd="'+k+'"]:visible').first();
    const submit=radar.locator('#editor [type=submit]');
    const snap=async name=>{if(process.env.RADAR_EVIDENCE)await p.screenshot({path:path.join(process.env.RADAR_EVIDENCE,name+'.png')})};
    const opened=async (action,expected='https://sim.3ue.co/**')=>{
      const tab=ctx.waitForEvent('page');
      await action();
      const report=await tab;
      await report.waitForURL(expected);
      const url=report.url();await report.close();return url;
    };
    await p.goto(new URL('panel.html',sw.url()).href);
    await p.locator('#wlist .word').first().waitFor();
    const grouped=await p.evaluate(()=>HOST_PLATFORMS.map(platform=>{
      const rows=[platform,'www.'+platform,'www.studio.'+platform,'studio.'+platform]
        .map(d=>({url:'https://'+d+'/a',parsed:{n:3,share:null}}));
      return [platform,groupHosts(rows,platform).map(r=>[r.d,r.pages])];
    }));
    for(const [platform,groups] of grouped)
      assert.deepEqual(groups,[['studio.'+platform,2],['www.'+platform,1]]);
    const novelty=await p.evaluate(()=>{
      const old=R.prev;
      R.prev={domains:['WWW.Example.com.','pages.dev','www.demo.pages.dev']};
      const result=['example.com','www.pages.dev','demo.pages.dev','docs.example.com'].map(d=>refIsNew({d}));
      R.prev=old;
      return result;
    });
    assert.deepEqual(novelty,[false,true,false,true]);
    const accepts=await p.evaluate(()=>[
      ['assets.docs.example.com','www.docs.example.com'],
      ['docs.example.com','www.docs.example.com'],
      ['www.docs.example.com','docs.example.com'],
      ['assets.www.docs.example.com','www.docs.example.com'],
      ['www.pages.dev','pages.dev'],['pages.dev','www.pages.dev'],
      ['www.www.pages.dev','www.pages.dev'],
    ].map(([host,target])=>ReportHost.inReportScope(host,target,true)));
    assert.deepEqual(accepts,[false,true,true,true,false,false,true]);
    await p.click('#quick-query');
    await p.selectOption('#query-kind','domain');await p.fill('#query-input','https://studio.pages.dev/test');
    const standard=await opened(()=>p.press('#query-input','Enter'));
    assert.match(standard,/website-keyword-v2.*999\/28d.*key=studio.pages.dev.*IncludeBranded=false.*Change=New/);
    const special=[];
    for(const d of ['www.pages.dev','www.co.uk','www.docs.example.com','www.com','www.www.example.com','www.www.pages.dev']){
      await p.fill('#query-input','https://'+d+'/test');
      const url=await opened(()=>p.press('#query-input','Enter'));
      const params=new URLSearchParams(new URL(url).hash.split('?')[1]);
      const key=({'www.docs.example.com':'docs.example.com','www.www.example.com':'example.com',
                  'www.www.pages.dev':'www.pages.dev'})[d]||d;
      assert.equal(params.get('key'),key);
      assert.deepEqual(JSON.parse(params.get('pageFilter')),[{url:key,searchType:'domain'}]);
      const cross=await p.evaluate(d=>{
        const card=document.createElement('div'),raw='https://'+d+'/test';
        card.innerHTML=hotRow({url:raw,kw:'fixture',rank:1,kd:'40'},1,new Map(),'all',HOT);
        const values=[topHost(raw),card.querySelector('.topurl').href,
          card.querySelector('[data-act=bl-go]').dataset.domain];
        card.innerHTML=refRow({d,rank:1,share:'2%'},1);
        return [...values,card.querySelector('.dname a').href,
          card.querySelector('[data-act=bl-go]').dataset.domain];
      },d);
      assert.deepEqual(cross,[key,url,d,url,d]);
      special.push(url);
    }
    await p.click('#tab-watch');
    await radar.locator('.clues summary').click();
    await cmd('track-clues').click();
    assert.equal(await radar.locator('.batch-list').textContent(),'clue.com');
    await cmd('close').click();
    await radar.locator('.clues summary').click();
    const cards=radar.locator('.candidate');
    const firstCard=cards.first();
    assert.equal(await firstCard.locator('.mark').count(),0);
    assert.equal(await firstCard.locator('.c-rank').innerText(),'1');
    assert.equal(await firstCard.locator('.dname a.keyword-report').innerText(),'scan-docs.com');
    assert.equal(await firstCard.locator('a.home').getAttribute('href'),'https://scan-docs.com/');
    assert.equal(await opened(()=>firstCard.locator('a.home').click(),'https://scan-docs.com/'),'https://scan-docs.com/');
    assert.match(await firstCard.locator('.c-share').innerText(),/20.*共同词/);
    assert.match(await firstCard.locator('.tools').innerText(),/scanning of documents/);
    assert.equal(await firstCard.locator('[data-cmd=track]').count(),1);
    assert.equal(await firstCard.locator('[data-cmd=ignore]').count(),1);
    const dimensions=el=>{
      const name=el.querySelector('.dname a'),site=getComputedStyle(name);
      return [el.offsetHeight,name.getBoundingClientRect().left,site.fontSize,site.fontWeight,site.color,
        getComputedStyle(el).paddingInlineStart,getComputedStyle(el).rowGap];
    };
    const measure=await firstCard.evaluate(dimensions);
    assert.ok(measure[0]<=60,measure);
    for(const width of [320,480,380]){
      await p.setViewportSize({width,height:810});
      assert.ok(await cards.nth(1).evaluate(el=>{
        const link=el.querySelector('a.keyword-report');
        return link.scrollWidth>link.clientWidth&&el.scrollWidth<=el.clientWidth&&
          el.querySelector('.tools').scrollWidth<=el.querySelector('.tools').clientWidth;
      }),String(width));
      if(width===320)await snap('competitor-320');
    }
    await snap('competitor-direct');
    await cmd('more').click();
    assert.equal(await cards.last().locator('.c-rank').innerText(),'29');
    assert.match(await cards.nth(27).locator('.c-share').innerText(),/5.*相关词/);
    await firstCard.locator('[data-cmd=pick]').first().click();
    await radar.locator('.detail .intro').filter({hasText:'你第 42'}).waitFor();
    await cmd('back').click();
    await cmd('filter').click();
    assert.equal(await radar.locator('.candidate').count(),25);
    await cmd('track-many').click();
    await submit.waitFor();
    assert.equal(await radar.locator('[name=project]').inputValue(),'mine.com');
    await submit.click();
    await radar.locator('#modal').waitFor({state:'hidden'});
    assert.deepEqual(writes[0],{project:'mine.com',group:'direct',domains:pending.slice(0,27).map(r=>r.d)});
    await cmd('group').waitFor();
    await radar.locator('[data-cmd=group][data-value=growth]').click();
    const links=radar.locator('.candidate a.keyword-report'),link=links.first();
    assert.equal(await firstCard.locator('.c-share').innerText(),'+27.5%');
    assert.equal(await firstCard.locator('.map-brief').innerText(),'地图 +3 / −1');
    assert.match(await firstCard.locator('.pick').getAttribute('title'),/4,000 → 5,100.*2026-12-27.*新增 3 页，移除 1 页/);
    assert.match(await cards.nth(1).locator('.map-brief').innerText(),/42 页/);
    assert.match(await cards.nth(2).locator('.map-brief').innerText(),/地图异常/);
    assert.match(await cards.nth(2).locator('.pick').getAttribute('title'),/未读完整/);
    await p.setViewportSize({width:320,height:810});
    assert.ok(await firstCard.evaluate(el=>{
      const map=el.querySelector('.map-brief'),tools=el.querySelector('.tools');
      const traffic=el.querySelector('.pick > span');
      return map.clientWidth>=map.scrollWidth&&tools.clientWidth>=tools.scrollWidth&&el.offsetHeight<=60&&
        traffic.clientWidth>=traffic.scrollWidth&&traffic.innerText==='4K→5.1K';
    }));
    await snap('competitor-growth-320');
    await p.setViewportSize({width:380,height:810});
    assert.equal(await cards.nth(1).locator('.c-share').innerText(),'—');
    assert.ok(await firstCard.locator('[data-cmd=move]').isVisible());
    assert.ok(await firstCard.locator('[data-cmd=restore]').isVisible());
    assert.equal(await links.nth(1).getAttribute('href'),special[0]);
    assert.equal(await links.nth(2).getAttribute('href'),special[1]);
    assert.equal(await link.innerText(),'studio.pages.dev');
    assert.equal(await opened(()=>link.click()),standard);
    assert.equal(await p.locator('#tab-watch').getAttribute('aria-selected'),'true');
    assert.equal(await p.locator('#tab-hot').getAttribute('aria-selected'),'false');
    await cmd('pick').click();
    assert.equal(await radar.locator('.detail a.keyword-report').getAttribute('href'),standard);
    assert.equal(await radar.locator('.detail a[href="https://studio.pages.dev/"]').count(),1);
    await snap('competitor-detail');
    await cmd('back').click();
    await radar.locator('#notice').filter({hasText:'新增跟踪'}).waitFor({state:'hidden'});
    await snap('competitor-mobile');
    await cards.nth(1).locator('[data-cmd=backlinks]').click();
    await p.locator('[data-bl=history]').waitFor();
    assert.equal(await p.locator('[data-bl=query]').inputValue(),'www.pages.dev');
    await p.locator('[data-bl=exit-domain]').click();
    await p.click('#tab-watch');
    await cmd('refresh').waitFor();
    const standalone=await ctx.newPage();
    await standalone.setViewportSize({width:1280,height:800});
    await standalone.goto(new URL('competitors.html',sw.url()).href);
    await standalone.locator('[data-cmd=mode][data-value=tracked]').click();
    assert.match(await standalone.locator('.candidate a.keyword-report').first().getAttribute('href'),/key=scan-docs\.com&/);
    assert.equal(await standalone.locator('.candidate a.keyword-report').first().isVisible(),true);
    const tracked=standalone.locator('.candidate');
    assert.equal(await tracked.first().locator('.map-brief').innerText(),'地图无增删');
    assert.match(await tracked.first().locator('.pick').getAttribute('title'),/1 页的修改日期有变化/);
    await standalone.setViewportSize({width:320,height:810});
    const large=tracked.nth(1);
    assert.match(await large.locator('.pick').getAttribute('title'),/新增 10,000 页，移除 10,000 页/);
    assert.match(await large.locator('.map-brief').innerText(),/\+10K.*−10K/);
    assert.ok(await large.locator('.map-brief').evaluate(el=>el.clientWidth>=el.scrollWidth));
    await standalone.setViewportSize({width:1280,height:800});
    assert.equal(await standalone.locator('.candidate').first().getByText('外链',{exact:true}).getAttribute('href'),
      'backlinks.html?q=scan-docs.com');
    await standalone.locator('.candidate').nth(2).locator('[data-cmd=pick]').first().click();
    await standalone.locator('.detail a.keyword-report').filter({hasText:'edit-pdf.com'}).waitFor();
    if(process.env.RADAR_EVIDENCE)await standalone.screenshot({path:path.join(process.env.RADAR_EVIDENCE,'competitor-wide.png')});
    await standalone.close();

    // 旧全球表不能直接改成美国排名。一次点击应重新采集，登录失败时保留原表供重试。
    // 首次导航可能早于 Playwright 接管新标签。测试先等接管，再在同一后台标签加载拦截的页面。
    const existing=new Set(ctx.pages());
    await p.exposeBinding('attachFixture',async(_,url)=>{
      const tab=ctx.pages().find(t=>!existing.has(t)&&!t.isClosed())||
        await ctx.waitForEvent('page');
      existing.add(tab);
      await tab.goto(url);
    });
    const original=await radar.locator('#app').evaluate(()=>{
      const create=chrome.tabs.create;
      chrome.tabs.create=async options=>{
        if(options.active!==false)throw Error('修复不应切换当前标签页');
        const tab=await create({...options,url:'about:blank'});
        await window.attachFixture(options.url);
        if(window.pinFixture)await chrome.tabs.update(tab.id,{pinned:true});
        return chrome.tabs.get(tab.id);
      };
      const execute=chrome.scripting.executeScript;
      chrome.scripting.executeScript=async options=>{
        const result=await execute(options);
        if(result[0]?.result?.page?.empty)
          await execute({target:options.target,func:()=>{document.body.dataset.read='true'}});
        return result;
      };
      const sourceUrl='https://app.ahrefs.com/site-explorer/organic-keywords?target=www.artist.pages.dev'+
        '&country=allGlobal&mode=subdomains&currentDate=2024-01-23&secret=fixture';
      return AhrefsStore.save({key:crypto.randomUUID(),runId:crypto.randomUUID(),sourceUrl,
        ctx:sourceUrl,kind:'keywords',status:'done',total:1,columns:['Keyword','Position','URL']},
        [{identity:'old',keyword:'old term',values:['old term','99','Old'],rankingUrls:'https://www.artist.pages.dev/old'}],true);
    });
    await cmd('refresh').click();
    const repair=radar.locator('[data-cmd=repair-ahrefs]');
    await repair.waitFor();
    assert.equal(await repair.innerText(),'修复');
    assert.match(await radar.locator('#app').innerText(),/artist\.pages\.dev/);
    assert.equal(await radar.locator('#app').evaluate(el=>el.scrollWidth>el.clientWidth),false);
    assert.equal(ahrefs.length,0);
    await snap('ahrefs-fix');
    sites[0].country='CA';
    await repair.click();
    await radar.locator('.banner').filter({hasText:'市场已变化'}).waitFor();
    assert.equal(ahrefs.length,0);
    sites[0].country='US';
    await cmd('refresh').click();
    await radar.locator('.banner').filter({hasText:'美国'}).waitFor();
    await repair.evaluate(el=>{el.click();el.click()});
    await radar.locator('#app').filter({hasText:'登录'}).waitFor({timeout:12000});
    assert.equal(imports.length,0);
    assert.equal(ahrefs.length,1);
    assert.equal(ctx.pages().some(t=>t.url().startsWith('https://app.ahrefs.com/')),false,'不遗留自动跳转的登录标签');
    await snap('ahrefs-retry');
    await radar.locator('#app').evaluate(()=>{window.pinFixture=true});
    await repair.click();
    await radar.locator('.banner').filter({hasText:'登录'}).waitFor();
    const pinned=ctx.pages().find(t=>t.url().startsWith('https://app.ahrefs.com/login'));
    assert.ok(pinned,'保留用户固定的标签页');
    await pinned.close();
    await radar.locator('#app').evaluate(()=>{window.pinFixture=false});
    signedIn=true;
    await Promise.all([p.waitForResponse('http://127.0.0.1:18793/competitor/import',{timeout:12000}),repair.click()]);
    await radar.locator('.banner').filter({hasText:'模拟本机拒绝'}).waitFor();
    assert.equal(imports.length,0);
    assert.deepEqual(ahrefs.slice(2).map(u=>Number(u.searchParams.get('offset'))),[0,100,0,100]);
    refuseImport=false;
    await repair.click();
    await repair.waitFor({state:'hidden',timeout:12000});
    assert.equal(imports.length,1);
    const {id,...fresh}=imports[0];
    assert.ok(id);
    assert.deepEqual(fresh,{domain:'artist.pages.dev',source:'Ahrefs',country:'US',date:'2024-01-23',
      rows:Array.from({length:101},(_,i)=>({keyword:'fresh term '+i,position:7,url:'https://www.artist.pages.dev/image'}))});
    for(const url of ahrefs){
      assert.deepEqual(['target','country','mode','currentDate'].map(k=>url.searchParams.get(k)),
        ['www.artist.pages.dev','us','subdomains','2024-01-23']);
      assert.doesNotMatch(url.href,/secret|fixture/);
    }
    const requests=ahrefs.length;
    assert.equal(requests,6,'已补采的报表只重试本机导入');
    await radar.locator('#notice').filter({hasText:'本机数据已刷新'}).waitFor({state:'hidden'});
    await cmd('refresh').click();
    await radar.locator('#notice').filter({hasText:'本机数据已刷新'}).waitFor();
    assert.equal(await repair.count(),0);
    assert.equal(await radar.locator('.banner').count(),0);
    assert.equal(imports.length,1);
    assert.equal(ahrefs.length,requests);
    assert.equal(await radar.locator('#app').evaluate(async(_,job)=>
      (await AhrefsStore.read(job,0,1))[0].keyword,original),'old term');
    await radar.locator('#app').evaluate(async(_,job)=>{
      CompetitorSync.fits=()=>false;
      await AhrefsStore.save({...job,key:crypto.randomUUID(),sourceUrl:job.sourceUrl.replace('01-23','01-24')},[],true);
    },original);
    await cmd('refresh').click();
    await repair.click();
    await radar.locator('.banner').filter({hasText:'缩小'}).waitFor({timeout:12000});
    assert.equal(await repair.count(),0,'超限不能反复补采');
    assert.equal(imports.length,1);
    const attempted=ahrefs.length;
    await cmd('refresh').click();
    await radar.locator('#notice').filter({hasText:'本机数据已刷新'}).waitFor();
    assert.equal(await repair.count(),0);
    assert.equal(ahrefs.length,attempted);
    await radar.locator('#app').evaluate(()=>{delete window.pinFixture});

    await p.evaluate(()=>{
      Object.assign(R,{status:'done',bundled:true,at:Date.now(),items:['pic-one.com','pic-two.ai','clip.ai','pic-three.com'].map((d,i)=>
        ({d,rank:i+1,industry:i===3?'other':'design',share:'4%'}))});
      setView('refs');
    });
    await act('r-ind').selectOption('design');
    await act('r-search').fill('www.pic-one.com');
    assert.deepEqual(await p.evaluate(()=>refsShown().map(x=>x.d)),['pic-one.com']);
    await act('r-search').fill('nothing');
    assert.ok(await act('watch-many').isDisabled());
    await act('r-search').fill('pic');
    await snap('stripe-filter');
    assert.deepEqual(measure,await p.locator('.hrow.ref').first().evaluate(dimensions));
    await act('watch-many').click();
    await radar.locator('[name=project]').selectOption('second.com');
    await radar.locator('[name=type]').selectOption('growth');
    await snap('batch-select');
    reject=true;await submit.click();
    await radar.locator('#error').filter({hasText:'重启'}).waitFor();
    reject=false;await submit.click();
    await radar.locator('#modal').waitFor({state:'hidden'});
    assert.deepEqual(writes.at(-1),{project:'second.com',group:'growth',domains:['pic-one.com','pic-two.ai']});
    assert.equal(writes.length,3);
    await radar.locator('.candidate a.keyword-report').nth(1).waitFor();
    await snap('batch-result');
    const checkBatch=async expected=>{
      await act('watch-many').click();
      await submit.waitFor();
      assert.equal(await radar.locator('[name=project]').inputValue(),'second.com');
      assert.deepEqual((await radar.locator('.batch-list').innerText()).trim().split(/\s+/),expected);
      await cmd('close').click();
    };
    await p.click('#tab-hosted');
    const first=await p.locator('#hlist [data-act=watch-go]').first().getAttribute('data-domain');
    const [hostHeight,...hostStyle]=await p.locator('.hrow.host').first().evaluate(dimensions);
    assert.deepEqual(hostStyle,measure.slice(1));
    assert.ok([measure[0],measure[0]+3].includes(hostHeight),'托管站第二行的查域名按钮会增加 3px 行高');
    await act('h-search').fill('www.'+first);
    await checkBatch([first]);
    await p.evaluate(()=>{
      Object.assign(D,{status:'done',items:['old.com','new.ai','new.pages.dev'].map((domain,i)=>({domain,hosts:[domain],via:[],hosted:i===2?'pages.dev':''})),
        results:{},bases:[{id:'prev',at:Date.now(),day:'2026-01-01'}],baseSet:new Set(['old.com','gone.ai']),baseId:'prev',seen:{}});
      setView('domains');
    });
    await p.locator('[data-act=dom-filter][data-f=new]').click();
    await checkBatch(['new.ai','new.pages.dev']);
    await p.evaluate(()=>{
      Object.assign(N,{status:'done',sugStatus:'done',rows:[{d:'one.com',r:{reg:'2020-10-01'}},{d:'free.com',r:{free:true}}],sug:[{d:'two.com',r:{source:'不公开'}}]});
      setView('names');
    });
    assert.equal(await p.getByText('two.com',{exact:true}).isVisible(),true);
    await act('watch-many').click();
    await submit.click();
    await radar.locator('#modal').waitFor({state:'hidden'});
    assert.deepEqual(writes.at(-1),{project:'second.com',group:'direct',domains:['one.com','two.com']});
    await p.click('#tab-backlinks');
    await p.locator('[data-bl=find]:enabled').waitFor();
    await p.fill('[data-bl=query]','target');await p.click('[data-bl=find]');
    await checkBatch(['target.com','target.ai']);
    sites.length=0;
    await p.setViewportSize({width:320,height:740});
    await p.click('#tab-refs');
    await act('watch-many').click();
    await radar.locator('[name=domain]').fill('my-new.com');
    await radar.locator('[name=localOnly]').check();
    await submit.click();
    await radar.locator('.batch-list').waitFor();
    assert.equal(await radar.locator('[name=project]').inputValue(),'my-new.com');
    assert.equal(await radar.locator('.batch-list').textContent(),'pic-one.com\npic-two.ai');
    assert.equal(await radar.locator('#modal').evaluate(el=>el.scrollWidth>el.clientWidth),false);
    await cmd('close').click();
    assert.equal(writes.length,4);
    assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
    console.log('OK: compact competitor rows, website and backlinks, filtered batches, standard keyword reports, Ahrefs repair, login retry, verified pagination, import failure, local retry, history preservation.');
  }finally{await ctx.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
