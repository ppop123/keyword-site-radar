// 在临时 Chrome 配置中加载插件。拦截本机请求和新标签，不访问用户数据或真实报表。
const assert = require('node:assert/strict');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ext = path.resolve(__dirname, '../extension'), code = 'b'.repeat(32);
(async () => {
  const ctx = await chromium.launchPersistentContext('', {
    channel:'chromium', executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH, headless:true,
    viewport:{width:380,height:815}, args:['--disable-extensions-except='+ext,'--load-extension='+ext,
      '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']
  });
  try {
    ctx.setDefaultTimeout(5000);
    const calls=[], errors=[];
    let filled=false;
    const targets=['ezmaker.ai','higgsfield.ai','klingai.com','runwayml.com','pika.art','suno.com',
      'luma.ai','flux.ai','veo.ai','example.pages.dev','studio.example.pages.dev'];
    await ctx.route('**/*', route=>{
      const req=route.request(), url=new URL(req.url());
      if (url.protocol==='chrome-extension:') return route.continue();
      if (url.origin!=='http://127.0.0.1:18793') return route.abort();
      const reply=json=>route.fulfill({json});
      if (url.pathname==='/health') return reply({app:'keyword-site-radar',ok:true,
        version:require('../extension/manifest.json').version,extensionId:createHash('sha256').update(code).digest('hex')});
      if (!url.pathname.startsWith('/sem-backlinks/')) return route.abort();
      const action=url.pathname.split('/').pop(), q=req.postDataJSON();
      calls.push({action,q});
      if (action==='targets') return reply({items:targets.filter(t=>t.includes(q.query.toLowerCase()))});
      if (action==='sites') return reply({items:[],total:0,through:1});
      const domain=q.domain, absent=domain==='new.example';
      if (domain==='higgsfield.a' || domain==='studio.example.pag') {
        return route.fulfill({status:400,json:{error:'域名后缀无效'}});
      }
      if (action==='dr4') {
        filled=true;
        return reply({queried:1,updated:1,missing:0});
      }
      if (action==='runs') {
        if (domain==='error.example') return route.fulfill({status:503,json:{error:'模拟读取失败'}});
        const items=domain&&!absent?[{domain,id:'one',state:'complete',rowCount:1,savedPages:1,totalPages:1,createdAt:'2026-12-27'}]:[];
        return reply({items,total:items.length});
      }
      if (action!=='rows') return route.abort();
      const needsScore=domain==='klingai.com';
      const items=domain&&!absent&&domain!=='empty.example'&&!q.onlyReusable?[{
        reportDomain:domain,targetUrl:'https://'+domain+'/',sourceSite:'source.example',
        sourceUrl:'https://source.example/',sourceDr:needsScore?(filled?57.5:null):0,
        sourceDrAt:needsScore&&!filled?null:1796688264527,reusable:false,autoReusable:false}]:[];
      const analysis={revision:'b'.repeat(64),total:items.length,autoCount:0,categoryCounts:{},actionCounts:{}};
      return reply({items,total:items.length,through:1,sourceDomainCount:items.length,reusableRevision:'c'.repeat(64),
        analysis,drRevision:filled?'e'.repeat(64):'0'});
    });
    const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker');
    await sw.evaluate(key=>chrome.storage.local.set({'radar-extension-code-v1':key,'setup-dismissed-v1':true}),code);
    const p=await ctx.newPage();
    p.on('pageerror',e=>errors.push(e.message));
    const open=async(reload=false)=>{
      if (reload) await p.reload();
      else await p.goto(new URL('panel.html',sw.url()).href);
      await p.locator('#wlist .word').first().waitFor();
      await p.evaluate(()=>{
        window.opened=[];
        chrome.tabs.create=async opts=>{opened.push(opts.url);return {id:888}};
      });
      await p.click('#tab-backlinks');
      await ready();
    };
    const bl=k=>p.locator('[data-bl="'+k+'"]');
    const ready=()=>p.locator('[data-bl=refresh]:enabled').waitFor();
    const chips=page=>page.locator('[data-bl=recent]');
    const all=(page=p)=>chips(page).allTextContents();
    const front=async(page,domain)=>page.waitForFunction(d=>document.querySelector('[data-bl=recent]')?.textContent===d,domain);
    const rows=()=>calls.filter(c=>c.action==='rows').at(-1).q;
    const handoff=async v=>{await p.evaluate(v=>openBacklinks(v),v);await ready()};
    const submit=async v=>{await bl('query').fill(v);await bl('find').click();await ready()};
    await open();
    assert.equal(await bl('kind').count(),0);
    assert.equal(await bl('query').getAttribute('aria-label'),'目标域名');
    await p.evaluate(()=>localStorage.setItem('name-query-history-v1','["my keyword"]'));
    await submit('123');
    assert.equal(calls.at(-1).action,'targets');
    assert.deepEqual(await all(),[]);
    await submit('higgsfield.a');
    assert.deepEqual(await p.locator('.bl-target-options button').allTextContents(),['higgsfield.ai']);
    assert.deepEqual(await all(),[]);
    await submit('maker');
    assert.deepEqual(await all(),[]);
    await p.locator('.bl-target-options button').click();await ready();
    assert.equal(rows().domain,'ezmaker.ai');
    assert.deepEqual(await all(),['ezmaker.ai']);
    assert.equal(await bl('site').count(),0);
    assert.equal(await p.locator('.bl-rating span').textContent(),'0');
    assert.match(await p.locator('.bl-rating').getAttribute('title'),/2026-12-08/);
    await submit('https://EZMAKER.AI/try?private=1');
    assert.equal(rows().domain,'ezmaker.ai');
    assert.equal(await bl('query').inputValue(),'ezmaker.ai');
    assert.deepEqual(await all(),['ezmaker.ai']);
    await submit('www.ezmaker.ai');
    assert.equal(rows().domain,'www.ezmaker.ai');
    assert.deepEqual(await all(),['www.ezmaker.ai']);
    await submit('pages.dev');await submit('www.pages.dev');
    assert.deepEqual(await all(),['www.pages.dev','pages.dev','www.ezmaker.ai']);
    await submit('Higgsfield.ai');
    await front(p,'higgsfield.ai');
    for (const d of targets.slice(1)) await handoff(d);
    const expected=targets.slice(1).reverse();
    assert.deepEqual(await all(),expected);
    await handoff('https://HIGGSFIELD.AI./studio?private=1');
    const newest=['higgsfield.ai',...expected.slice(0,-1)];
    assert.deepEqual(await all(),newest);
    await open(true);
    assert.deepEqual(await all(),newest);
    const lookups=()=>calls.filter(c=>c.action==='targets').length;
    const before=lookups();
    await bl('only-reusable').click();await ready();
    await chips(p).last().click();await ready();
    assert.equal(lookups(),before);
    assert.equal(rows().domain,'klingai.com');
    assert.equal(rows().onlyReusable,false);
    assert.equal(await bl('query').inputValue(),'klingai.com');
    assert.equal(await p.locator('.bl-table tbody tr').count(),1);
    await front(p,'klingai.com');
    const ratings=p.locator('.bl-rating');
    assert.equal(await ratings.innerText(),'—');
    const recentBefore=await all();
    await bl('sort-dr').click();await ready();
    assert.equal(rows().drOrder,'desc');
    assert.equal(calls.filter(c=>c.action==='dr4').length,0);
    await bl('fill-dr').click();await ready();
    assert.deepEqual(calls.filter(c=>c.action==='dr4').map(c=>c.q),[
      {domain:'klingai.com',analyze:true,analysisRevision:'b'.repeat(64),onlyReusable:false,through:1}
    ]);
    assert.equal(await ratings.innerText(),'57.5');
    assert.match(await ratings.getAttribute('title'),/2026-12-08/);
    assert.equal(rows().drOrder,'desc');
    assert.equal(rows().drRevision,undefined);
    await p.getByText(/已更新 1 个来源域名的 DR4/).waitFor();
    await ratings.click();
    assert.equal(await bl('query').inputValue(),'klingai.com');
    assert.deepEqual(await all(),recentBefore);
    if (process.env.RADAR_EVIDENCE) {
      await p.mouse.move(0,0);
      const box=await p.locator('.bl-recent').boundingBox();
      await p.screenshot({path:path.join(process.env.RADAR_EVIDENCE,'recent-domains.png'),
        clip:{x:0,y:0,width:p.viewportSize().width,height:Math.ceil(box.y+box.height+8)}});
    }
    await handoff('empty.example');
    await handoff('error.example');
    assert.match(await p.locator('body').innerText(),/模拟读取失败/);
    assert.deepEqual(await p.evaluate(()=>opened),[]);
    await handoff('new.example');
    await p.waitForFunction(()=>opened.length===1);
    await p.locator('[data-bl=recent][data-domain="klingai.com"]').click();await ready();
    assert.equal(rows().domain,'klingai.com');
    await p.locator('[data-bl=recent][data-domain="new.example"]').click();
    await p.waitForFunction(()=>opened.length===2);
    assert.deepEqual((await p.evaluate(()=>opened)).map(u=>new URL(u).searchParams.get('q')),['new.example','new.example']);
    assert.ok(calls.every(c=>['targets','rows','runs','dr4'].includes(c.action)));
    assert.equal(calls.filter(c=>c.action==='dr4').length,1);
    await p.locator('[data-bl=recent][data-domain="klingai.com"]').click();await ready();
    const detail=await ctx.newPage();
    detail.on('pageerror',e=>errors.push(e.message));
    await detail.goto(new URL('backlinks.html',sw.url()).href);
    const stable=()=>detail.locator('.bp-table-wrap[aria-busy=false]').waitFor();
    await stable();
    assert.equal(await detail.locator('#bp-kind').count(),0);
    assert.equal(await detail.locator('#bp-query').getAttribute('aria-label'),'目标域名');
    assert.deepEqual(await all(detail),await all());
    const saved=await all(detail);
    await detail.fill('#bp-query','studio.example.pag');await detail.click('#bp-find');await stable();
    assert.deepEqual(await detail.locator('.bl-target-options button').allTextContents(),['studio.example.pages.dev']);
    assert.deepEqual(await all(detail),saved);
    await detail.fill('#bp-query','https://Pika.art/item?code=private');
    await detail.click('#bp-find');await stable();
    assert.equal(rows().domain,'pika.art');
    await front(p,'pika.art');
    await detail.fill('#bp-query','maker');await detail.click('#bp-find');await stable();
    await detail.locator('.bl-target-options button').click();await stable();
    await front(p,'ezmaker.ai');
    const n=lookups();
    await detail.locator('[data-bl=recent][data-domain="klingai.com"]').click();await stable();
    assert.equal(lookups(),n);
    assert.equal(rows().domain,'klingai.com');
    assert.equal(await detail.locator('#bp-detail-table tbody .bl-source').count(),0);
    assert.ok(calls.every(c=>!('sourceSite' in c.q)&&!('sourceUrl' in c.q)));
    await front(p,'klingai.com');
    await detail.click('#bp-sites');await stable();
    assert.ok(await chips(detail).first().isHidden());
    await detail.click('#bp-detail');await stable();
    const count=calls.length;
    await detail.click('[data-bl=clear-recent]');
    await chips(p).first().waitFor({state:'detached'});
    assert.equal(calls.length,count);
    assert.equal(await detail.locator('#bp-detail-table tbody tr').count(),1);
    assert.equal(await p.evaluate(()=>localStorage.getItem('name-query-history-v1')),'["my keyword"]');
    await detail.goto(new URL('backlinks.html?kind=sourceUrl&q=https%3A%2F%2Fprivate.example%2F',sw.url()).href);
    await stable();
    assert.ok(!rows().sourceUrl && !rows().domain);
    assert.deepEqual(await all(detail),[]);
    await detail.close();
    await open();
    assert.deepEqual(await all(),[]);
    await p.setViewportSize({width:325,height:610});
    await handoff('a'.repeat(63)+'.example');
    await front(p,'a'.repeat(63)+'.example');
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
      document.querySelector('.bl-recent').scrollWidth<=document.querySelector('.bl-recent').clientWidth));
    await bl('clear-recent').click();
    await chips(p).first().waitFor({state:'detached'});
    assert.equal(await p.locator('.bl-table tbody tr').count(),1);
    assert.deepEqual(errors,[]);
    console.log('PASS: target history, picker, 10-entry limit, persistence, handoff, shared detail, clear, layout, DR4 fill, zero, date and sorting');
  } finally {await ctx.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
