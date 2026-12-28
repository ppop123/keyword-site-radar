// Load an unpacked copy in a clean profile. No external accounts, installs, or paid APIs.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const manifest = require('../extension/manifest.json');
const api = manifest.host_permissions.find(u => u.startsWith('http://127.0.0.1:')).slice(0,-2);
const words = require('../extension/seed/webcafe.json');
const refs = require('../extension/seed/stripe-ref.json');
const hosted = require('../extension/seed/hosted.json');
const record = 'example incremental fixture ' + words.at;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-test-'));
const app = path.join(temp,'standalone');
const ext = path.join(app,'extension');
const home = path.join(temp,'home');
const control = action => execFileSync('python3', ['-B', 'manage.py', action], {
  cwd:app,env:{...process.env, HOME:home},timeout:20000,encoding:'utf8',
});
function copySource() {
  for (const name of ['extension','service','data','manage.py']) {
    fs.cpSync(path.join(root,name),path.join(app,name),{recursive:true,
      filter:p => !p.endsWith('__pycache__') && !p.endsWith('.DS_Store')});
  }
}
let extensionCode, webCode;
async function post(endpoint,body={}) {
  const res = await fetch(api+endpoint,{method:'POST',headers:{'X-Radar-Key':extensionCode,'X-Page-Helper':'1','Content-Type':'application/json'},
    body:JSON.stringify(body),redirect:'error'});
  assert.equal(res.status,200,endpoint);
  return res.json();
}
const stamp = offset => new Date(words.batch.at + offset).toISOString();
const slug = offset => '/data/updates/' + stamp(offset).slice(0,16).replace(':','');
const indexRow = offset => '<li><a href="'+slug(offset)+'">看这一批 1 个词</a><time datetime="'+stamp(offset)+'"></time></li>';
// 这次补录在批次游标的回看窗口内，若错用快照或检查时间就会漏掉。
const overlap = -86400000 + 120000;
assert.ok(words.batch.at + overlap < Math.min(words.at, words.checkedAt) - 86400000);
const index = offsets => '<main><h1>更新记录</h1><ul>'+offsets.map(indexRow).join('')+'</ul>'+
  '<nav aria-label="翻页">第 1 / 1 页 · 共 '+offsets.length+' 批</nav></main>';
const detail = offset => '<main><h1>这一批</h1><time datetime="'+stamp(offset)+'"></time><section><h2>新词</h2>1 个'+
  '<li><a href="/keywords/fixture" aria-label="查看关键词 '+record+'"></a><span>'+record+
  '</span><span>工具</span><span>新词</span><p>Fixture</p><span>值得做</span><span>GPTs ×'+
  (offset===overlap?1:2)+'</span></li></section></main>';
async function exercise() {
  fs.mkdirSync(home);
  copySource();
  control('check');
  // Start with the service offline to verify recovery during first use.
  let browser;
  const errors=[], external=[], local=[], batches=[];
  let panel, malformed=false;
  const capture = async name => {
    if (process.env.RADAR_EVIDENCE) await panel.screenshot({path:path.join(process.env.RADAR_EVIDENCE,name+'.png')});
  };
  async function checkHostedRows(expected) {
    await panel.waitForFunction(n=>document.querySelectorAll('#hlist .hrow.host').length===n,expected.length);
    const rows=panel.locator('#hlist .hrow.host');
    assert.deepEqual(await rows.locator('.dname a:first-child').allTextContents(),expected.map(x=>x.d));
    assert.equal(await rows.locator('.trends, a[href*="trends.google.com"]').count(),0);
    assert.equal(await rows.locator('a:not(.kwlink)').filter({hasText:/^Trends$/}).count(),0);
    const copy=panel.locator('[data-act=h-copy]');
    assert.equal(await copy.innerText(),'复制 '+expected.length+' 个');
    assert.equal(await copy.isDisabled(),!expected.length);
  }
  async function checkPlatform(name) {
    const {items}=hosted[name];
    assert.ok(items.length>0,name);
    await checkHostedRows(items);
    assert.equal(await panel.inputValue('[data-act=h-platform]'),name);
    assert.equal(await panel.inputValue('[data-act=h-search]'),'');
    await checkQuickQuery();
    assert.ok(await panel.locator('#tab-trends').isVisible());
  }
  let landingMode='', landingReads=0;
  function landingHTML() {
    if (landingMode==='multi') {
      return `<main>URL (301)</main><div class="swReactTable-wrapper"></div>
        <div><div><div><input value="1"></div>out of 4</div>
        <button onclick="show(1)"><svg></svg></button><button><svg></svg></button>
        <button onclick="show(+document.querySelector('input').value+1)"><svg></svg></button></div>
        <script>
        window.visits=[];
        function show(page){
          visits.push(page);
          document.querySelector('input').value=page;
          const start=(page-1)*100;
          let html='';
          for(let rank=start+1;rank<=Math.min(start+100,301);rank++){
            const url='https://item'+rank+'.netlify.app/';
            const cell=(k,v)=>'<div data-table-row="'+(rank-start-1)+'" data-automation-column-key="'+k+'">'+v+'</div>';
            html+=cell('',rank)+cell('Url','<a href="'+url+'">'+url+'</a>')+
              cell('ClicksShare',302-rank)+cell('KeywordsCount',1)+cell('SearchTerm','test');
          }
          document.querySelector('.swReactTable-wrapper').innerHTML=html;
        }
        show(1);
        </script>`;
    }
    const domain=hosted['netlify.app'].items[0].d;
    const mixed=landingMode==='mixed' || landingMode==='unknown';
    const names=mixed ? ['new-site.pages.dev','new-site.pages.dev'] : [domain,'fixture-radar.netlify.app','fixture-radar.netlify.app'];
    const total=landingMode==='short' ? 4 : names.length;
    const cells=names.map((host,i)=>{
      const row={Url:'<a href="https://'+host+'/page'+i+'">'+host+'</a>',
        ClicksShare:mixed ? [landingMode==='unknown'?'—':'15 5%','—'][i] : [landingMode==='sort'?'3 1%':'15 5%',landingMode==='missing'?'':'14 4%','13 3%'][i],
        KeywordsCount:'2',SearchTerm:'fixture '+i};
      return '<div data-table-row="'+i+'">'+(i+1)+'</div>'+Object.entries(row).map(([key,val])=>'<div data-table-row="'+i+'" data-automation-column-key="'+key+'">'+val+'</div>').join('');
    });
    return '<main>URL ('+total+')</main><div class="swReactTable-wrapper">'+cells.join('')+
      '</div><div><div><div><input value="1"></div>out of 1</div></div>';
  }
  async function exerciseHostedUpdate() {
    const legacy={...hosted['pages.dev'].items[0],d:'local-fixture.pages.dev',url:'https://local-fixture.pages.dev/'};
    await post('/snapshot/save',{kind:'hosted',key:'pages.dev',label:'pages.dev|1',items:[legacy],coverage:1});
    await panel.click('#tab-hosted');
    await checkPlatform('replit.app');
    const select=panel.locator('[data-act=h-platform]');
    const importURL=api+'/snapshot/list';
    await panel.route(importURL,route=>route.fulfill({status:500,json:{error:'fixture'}}));
    await select.selectOption('pages.dev');
    await checkPlatform('pages.dev');
    await panel.getByText(/旧记录读取失败/).waitFor();
    await panel.unroute(importURL);
    // Simulate service recovery after the entry was already open. Stop before accessing any site.
    const native=await panel.evaluateHandle(()=>landTab);
    await panel.evaluate(()=>{ landTab=async()=>{throw Error('fixture stop before external request');}; });
    await panel.click('[data-act=h-load]');
    await panel.getByText(/fixture stop before external request/).waitFor();
    await checkHostedRows([legacy]);
    await panel.evaluate(fn=>{landTab=fn;},native);
    await native.dispose();
    await select.selectOption('netlify.app');
    await checkPlatform('netlify.app');
    assert.equal(landingReads,0);
    const key='hosted-v1:netlify.app';
    const snapshot=()=>panel.evaluate(async k=>(await chrome.storage.local.get(k))[k],key);
    const existing=await snapshot();
    existing.at=Date.now()-31*86400000;
    await panel.evaluate(({key,existing})=>chrome.storage.local.set({[key]:existing}),{key,existing});
    await select.selectOption('pages.dev');
    await checkHostedRows([legacy]);
    await select.selectOption('netlify.app');
    await checkPlatform('netlify.app');
    const reload=panel.locator('[data-act=h-load]');
    // Prepare a routed tab before scanning. A Chrome-created background tab can navigate before Playwright attaches.
    landingMode='valid';
    const simTab=await browser.newPage();
    const simUrl=await panel.evaluate(()=>landUrl('netlify.app'));
    assert.deepEqual(await panel.evaluate(()=>['65.8K 2.86%','1,234','0 0%','—'].map(parseClicks)),[
      {n:65800,share:2.86},{n:1234,share:null},{n:0,share:0},{n:null,share:null}
    ]);
    await assert.rejects(panel.evaluate(()=>parseClicks('12 broken')), /点击量缺失/);
    assert.equal(await panel.evaluate(url=>{
      const wrong=new URL(url);
      const params=new URLSearchParams(wrong.hash.split('?')[1]);
      params.set('pageFilter',JSON.stringify([{url:'wrong.example',searchType:'domain'}]));
      wrong.hash=wrong.hash.split('?')[0]+'?'+params;
      return isLandPage(wrong.href,'netlify.app') || isLandPage(url+'&sort=Url','netlify.app');
    },simUrl),false);
    await simTab.goto(simUrl);
    await panel.bringToFront();
    await reload.click();
    const fresh=panel.locator('[data-act=h-filter][data-f=new]');
    await fresh.waitFor();
    assert.equal(await fresh.innerText(),'首次出现 1');
    assert.equal(await panel.locator('#hlist .host').count(),2);
    const saved=await snapshot();
    assert.equal(saved.prev.at,existing.at);
    assert.equal(saved.items[0].clicks,27);
    assert.deepEqual(saved.items[0].tops,['fixture 1','fixture 2']);
    await fresh.click();
    await checkHostedRows([saved.items[0]]);
    await reload.click();
    await reload.waitFor();
    assert.equal((await snapshot()).prev.at,existing.at,'early repeat should keep comparison');
    assert.equal(landingReads,1);
    landingMode='short';
    await simTab.reload();
    const before=await snapshot();
    await reload.click();
    await panel.getByText(/更新失败，保留原数据/).waitFor();
    assert.deepEqual(await snapshot(),before);
    await checkHostedRows(before.items);
    assert.equal(landingReads,2);
    await reload.click();
    await panel.click('[data-act=h-stop]');
    await reload.waitFor();
    assert.deepEqual(await snapshot(),before);
    for (const [mode,message] of [['missing',/点击量缺失/],['sort',/点击量降序/]]) {
      landingMode=mode;
      await simTab.reload();
      await reload.click();
      await panel.getByText(message).waitFor();
      assert.deepEqual(await snapshot(),before);
    }
    landingMode='multi';
    await simTab.reload();
    await reload.click();
    await checkHostedRows(Array.from({length:300},(_,i)=>({d:'item'+(i+1)+'.netlify.app'})));
    assert.deepEqual(await simTab.evaluate(()=>window.visits),[1,2,3,1]);
    assert.equal((await snapshot()).coverage,300);
    // The standalone service just saved this snapshot. Like Stripe, it is too new for a monthly comparison.
    await select.selectOption('pages.dev');
    await checkHostedRows([legacy]);
    const imported=()=>panel.evaluate(async()=> (await chrome.storage.local.get('hosted-v1:pages.dev'))['hosted-v1:pages.dev']);
    const recent=await imported();
    assert.equal(recent.items[0].d,legacy.d);
    assert.ok(Date.now()-recent.at<86400000);
    assert.deepEqual(await panel.evaluate(row=>siteBaseline({...row,at:Date.now()-31*86400000}).domains,recent),[legacy.d]);
    landingMode='mixed';
    await simTab.goto(await panel.evaluate(()=>landUrl('pages.dev')));
    await simTab.reload();
    await panel.bringToFront();
    await reload.click();
    await reload.waitFor();
    assert.equal(await panel.locator('[role=alert]').count(),0);
    const updated=await imported();
    assert.equal(updated.prev,null);
    assert.equal(await fresh.count(),0);
    assert.deepEqual(updated.items.map(x=>[x.d,x.pages,x.clicks]),[['new-site.pages.dev',2,null]]);
    assert.equal(await panel.locator('#hlist .host .c-share').innerText(),'—');
    landingMode='unknown';
    await simTab.reload();
    await reload.click();
    await panel.getByText(/未读到有效的子域名和点击量/).waitFor();
    assert.deepEqual(await imported(),updated);
    await simTab.close();
    landingMode='';
    await select.selectOption('replit.app');
    await checkPlatform('replit.app');
    await panel.click('#tab-words');
    await panel.locator('#wlist .word').first().waitFor();
  }
  async function checkQuickQuery(open=false) {
    const toggle=panel.locator('#quick-query');
    assert.ok(await toggle.isVisible());
    assert.equal(await toggle.getAttribute('aria-expanded'),String(open));
    assert.equal(await panel.locator('#query-form').isVisible(),open);
  }
  async function toggleQuickQuery(open) {
    await panel.click('#quick-query');
    await checkQuickQuery(open);
    if (open) assert.equal(await panel.evaluate(()=>document.activeElement.id),'query-input');
  }
  async function exerciseToolbar() {
    const nav=panel.locator('#sem-tabs button');
    assert.deepEqual(await nav.allTextContents(),['找词','Stripe 站','托管站','新进热词','本页域名','外链','查域名','竞对']);
    assert.equal(await panel.locator('#tab-kd').count(),0);
    for (const width of [300,320,364,560,974]) {
      await panel.setViewportSize({width,height:770});
      await checkQuickQuery();
      assert.ok(await panel.locator('.top-row').evaluate(el=>el.scrollWidth<=el.clientWidth),'header fits '+width);
      assert.ok(await nav.evaluateAll(items=>items.every(el=>el.scrollWidth<=el.clientWidth)), 'toolbar fits '+width);
      assert.equal(await nav.evaluateAll(items=>new Set(items.map(el=>el.offsetTop)).size),width>=560 ? 1 : 2);
    }
    await capture('toolbar-wide');
    await panel.setViewportSize({width:364,height:770});
    await capture('toolbar');
    const term=words.items.find(w=>w.kw==='claude duet') || words.items.find(w=>w.desc && w.gpts && /^[a-z]+ [a-z]+$/.test(w.kw));
    const search=panel.locator('[data-act=w-search]');
    const nameInput=panel.locator('[data-act=n-input]');
    const info=panel.locator('.name-context');
    const lookups=[], suggestions=[];
    await panel.route(api+'/lookup',route=>{
      const d=route.request().postDataJSON().domains[0];
      lookups.push(d);
      return route.fulfill({json:{results:{[d]:d.endsWith('.org') ? {free:true} : {reg:'2024-02-01',source:'test'}}}});
    });
    await panel.route(api+'/names/suggest',route=>{
      suggestions.push(route.request().postDataJSON().keyword);
      return route.fulfill({json:{domains:[]}});
    });
    const hotDomain='www.docs.example.com';
    const targets=await panel.evaluate(domain=>{
      const card=document.createElement('div');
      card.innerHTML=hotRow({url:'https://'+domain+'/tool',kw:'fixture',rank:1,kd:'40'},1,new Map(),'all',HOT);
      const query=new URLSearchParams(new URL(card.querySelector('a.topurl').href).hash.split('?')[1]);
      return [card.querySelector('[data-act=bl-go]').dataset.domain,query.get('key'),
        JSON.parse(query.get('pageFilter'))[0].url,queryDomain('https://'+domain+'/tool')];
    },hotDomain);
    assert.deepEqual(targets,[hotDomain,'docs.example.com','docs.example.com','docs.example.com']);
    assert.equal(await panel.evaluate(()=>queryDomain('https://www.com')), 'www.com');
    await assert.rejects(panel.evaluate(()=>queryDomain('https://www')), /有效域名/);
    assert.ok(await search.isVisible());
    await toggleQuickQuery(true);
    await panel.fill('#query-input',term.kw);
    await panel.click('#tab-names');
    assert.equal(await nameInput.inputValue(),term.kw);
    assert.ok((await info.innerText()).includes(term.desc));
    assert.deepEqual([lookups,suggestions],[[],[]]);
    await panel.click('#tab-words');
    await checkQuickQuery();
    await toggleQuickQuery(true);
    await panel.fill('#query-input','');
    await toggleQuickQuery(false);
    await panel.click('[data-act=w-quick][data-f=favorite]');
    await search.fill(term.kw.toUpperCase());
    assert.equal(await panel.locator('#wlist .word').count(),0);
    await panel.click('#tab-names');
    assert.equal(await nameInput.inputValue(),term.kw.toUpperCase());
    assert.ok((await info.innerText()).includes(term.desc));
    assert.deepEqual([lookups,suggestions],[[],[]]);
    await panel.click('#tab-words');
    await panel.click('[data-act=w-quick][data-f=all]');
    await search.fill(term.kw);
    const row=panel.locator('#wlist .word').filter({has:panel.getByText(term.kw,{exact:true})}).first();
    const names=row.locator('[data-act=n-go]');
    assert.equal(await names.innerText(),'查域名');
    const rowHeat=await row.locator('.c-gpts').evaluate(el=>el.firstChild.textContent.replace('×',''));
    await names.click();
    assert.equal(await nameInput.inputValue(),term.kw);
    assert.ok((await info.innerText()).includes(term.desc));
    assert.ok(rowHeat && (await info.innerText()).includes(rowHeat+' 倍'));
    assert.deepEqual([lookups,suggestions],[[],[]]);
    await capture('name-context');
    await nameInput.fill('another query');
    assert.ok(await info.isHidden());
    await panel.click('#tab-words');
    assert.equal(await search.inputValue(),term.kw);
    await panel.click('#tab-names');
    assert.equal(await nameInput.inputValue(),term.kw);
    assert.ok((await info.innerText()).includes(term.desc));
    assert.deepEqual([lookups,suggestions],[[],[]]);
    await panel.click('[data-act=n-form] button');
    await panel.getByText(/已注册 .*未注册/).first().waitFor();
    await panel.waitForFunction(()=>N.status==='done');
    const d=term.kw.replaceAll(' ','')+'.com';
    assert.ok(lookups.includes(d));
    assert.deepEqual(suggestions,[term.kw]);
    assert.equal(await panel.locator('.drow.free [data-act=bl-go]').count(),0);
    await openLinks(panel.locator('.drow [data-act=bl-go][data-domain="'+d+'"]'),d,null);
    await panel.unroute(api+'/lookup');
    await panel.unroute(api+'/names/suggest');
    await panel.click('#tab-words');
    await search.fill('');
    await panel.click('#tab-refs');
    const ref=panel.locator('#rlist .ref').first();
    const site=await ref.locator('.dname a').first().innerText();
    const url=await panel.evaluate(d=>semrushBacklinksUrl(d),site);
    const run=await post('/sem-backlinks/start',{url,totalPages:1,pageSize:1,totalRows:1});
    await post('/sem-backlinks/page',{id:run.id,revision:run.revision,url,page:1,totalPages:1,pageSize:1,totalRows:1,
      rangeStart:1,rangeEnd:1,rows:[{sourceUrl:'https://source.example.org/test',sourceTitle:'Test',anchorText:'test',
        targetUrl:'https://'+site+'/',pageAs:1,firstSeenTs:1796414039,firstSeenDate:'2026-12-04',firstSeenText:'test'}]});
    await panel.fill('[data-act=r-search]',site);
    await openLinks(panel.locator('#tab-backlinks'),site,1);
    await panel.click('#tab-refs');
    await panel.fill('[data-act=r-search]','');
    await openLinks(ref.locator('[data-act=bl-go]'),site,1);
    await panel.locator('[data-bl=fill-dr]').click();
    await panel.getByText(/请在「设置」里启用 Ahrefs DR4/).waitFor();
    assert.ok(!local.includes('/sem-backlinks/start'));
    await panel.route(api+'/sem-backlinks/dr4',r=>{
      assert.equal(r.request().postDataJSON().domain,site);
      return r.fulfill({json:{queried:1,updated:1,missing:0}});
    });
    await panel.route(api+'/sem-backlinks/rows',async r=>{
      const response=await r.fetch();
      const data=await response.json();
      data.items[0].sourceDr=0;
      data.items[0].sourceDrAt=1796688264527;
      return r.fulfill({response,json:data});
    });
    await panel.click('[data-bl=fill-dr]');
    await panel.locator('.bl-rating').getByText('0',{exact:true}).waitFor();
    await panel.getByText(/已更新 1 个来源域名/).waitFor();
    assert.match(await panel.locator('.bl-rating').getAttribute('title'),/2026-12-08/);
    await capture('dr4-filled');
    await panel.unroute(api+'/sem-backlinks/rows');
    await panel.unroute(api+'/sem-backlinks/dr4');
    await panel.locator('.bl-table tbody tr').first().waitFor();
    assert.ok((await panel.locator('.bl-table').innerText()).includes(site));
    await panel.click('#tab-hosted');
    await checkPlatform('replit.app');
    const host=panel.locator('#hlist .host').first();
    const subdomain=await host.locator('.dname a').first().innerText();
    await openLinks(host.locator('[data-act=bl-go]'),subdomain,null);
    assert.equal(await panel.locator('.bl-table').count(),0);
    await capture('backlinks-target');
    await panel.click('[data-bl=exit-domain]');
    await panel.getByText(/1 条外链/).first().waitFor();
    assert.equal(await panel.inputValue('[data-bl=query]'),'');
    await panel.click('#tab-words');
    await toggleQuickQuery(true);
    await panel.selectOption('#query-kind','domain');
    await panel.fill('#query-input','https://'+hotDomain+'/test?x=1');
    await openLinks(panel.locator('#tab-backlinks'),hotDomain,null);
    await panel.click('#tab-words');
    await checkQuickQuery();
    await toggleQuickQuery(true);
    await panel.fill('#query-input','');
    await panel.selectOption('#query-kind','keyword');
    await toggleQuickQuery(false);
    assert.ok(!local.includes('/sem-backlinks/start') && !local.includes('/watch/state'));
    const target='higgsfield.ai';
    const go=panel.locator('#rlist [data-act=bl-go][data-domain="higgsfield.ai"]');
    await panel.click('#tab-refs');
    await interceptReportOpens();
    await panel.route(api+'/sem-backlinks/runs',r=>r.fulfill({status:503,json:{error:'模拟历史读取失败'}}));
    await go.click();
    await panel.getByText('模拟历史读取失败',{exact:true}).waitFor();
    assert.equal(await panel.locator('[data-bl=start]:enabled').count(),0);
    assert.deepEqual(await panel.evaluate(()=>{restoreCreate();return reportOpens;}),[]);
    await panel.unroute(api+'/sem-backlinks/runs');
    await panel.click('#tab-refs');
    // 离开后再返回也不应让之前的查询自动抢走焦点。
    await interceptReportOpens();
    let answer;
    const delayed=new Promise(resolve=>{answer=resolve;});
    await panel.route(api+'/sem-backlinks/runs',async r=>{await delayed;await r.continue();});
    await go.click();
    await panel.getByText(/正在查本机记录/).waitFor();
    await panel.click('#open-settings');
    await panel.locator('#settings').waitFor();
    await panel.keyboard.press('Escape');
    await panel.locator('#settings').waitFor({state:'hidden'});
    answer();
    await panel.getByText(/尚未采集/).waitFor();
    await panel.unroute(api+'/sem-backlinks/runs');
    assert.deepEqual(await panel.evaluate(()=>{restoreCreate();return reportOpens;}),[]);
    await panel.click('#tab-refs');
    await openLinks(go,target,null,async (report,url)=>{
      await capture('backlinks-ready');
      const other=url.replace(target,'other.example.org');
      // 只改变绑定标签的查询结果，不发送 onUpdated。撤销跳转后应自动恢复。
      const historyReads=()=>local.filter(p=>p==='/sem-backlinks/runs' || p==='/sem-backlinks/rows').length;
      const beforeCancel=historyReads();
      await panel.evaluate(async ({url,other})=>{
        const {get,query}=chrome.tabs;
        const report=(await query({currentWindow:true})).find(t=>t.url===url);
        const tab=t=>t.id===report.id && window.pendingReport ? {...t,status:'loading',pendingUrl:other} : t;
        window.pendingReport=true;
        chrome.tabs.get=async id=>tab(await get(id));
        chrome.tabs.query=async options=>(await query(options)).map(tab);
        window.restoreReport=()=>{chrome.tabs.get=get;chrome.tabs.query=query;delete window.pendingReport;};
      },{url,other});
      try {
        await panel.locator('[data-bl=start]:enabled').waitFor({state:'hidden'});
        await panel.evaluate(()=>{window.pendingReport=false;});
        await panel.locator('[data-bl=start]:enabled').waitFor();
        assert.equal(historyReads(),beforeCancel,'撤销未提交的跳转不应重新读取外链或历史');
      } finally { await panel.evaluate(()=>restoreReport()); }
      await panel.click('[data-bl=report]');
      await panel.waitForFunction(async expected=>(await activeTab())?.url===expected,url);
      await panel.bringToFront();
      let finish;
      const pending=new Promise(resolve=>{finish=resolve;});
      await report.route(other,async route=>{await pending;await route.fulfill({body:'Other report'});});
      const requested=report.waitForRequest(other);
      // 请求刻意挂起，导航失败也要先释放拦截，再交给外层关闭测试服务。
      const moving=report.goto(other).then(()=>null,error=>error);
      await requested;
      try {
        await panel.locator('[data-bl=start]:enabled').waitFor({state:'hidden'});
      } finally {
        finish();
        const navigationError=await moving;
        if (navigationError) throw navigationError;
      }
      assert.equal(await panel.locator('[data-bl=start]:enabled').count(),0);
      await report.goto(url);
      await panel.locator('[data-bl=start]:enabled').waitFor();
      assert.ok(!local.includes('/sem-backlinks/start'),'自动打开报表不应自动采集');
      // 旧筛选有暂停断点，最新采集则是另一组筛选的空报表。
      await post('/sem-backlinks/start',{url:url+'&fixture=paused',totalPages:1,totalRows:1,pageSize:1});
      const saved=panel.waitForResponse(r=>r.url()===api+'/sem-backlinks/page');
      await panel.click('[data-bl=start]');
      assert.equal((await saved).status(),200);
      await panel.locator('[data-bl=history]:enabled').waitFor();
    });
    await panel.click('#tab-refs');
    await openLinks(go,target,0);
    await panel.locator('[data-bl=history]').waitFor();
    await panel.getByText(/已有采集记录，当前没有可展示的外链/).waitFor();
    // 模拟侧栏看到相同 URL 的加载中、完成两次更新。
    let releaseRead;
    const holdRead=new Promise(resolve=>{releaseRead=resolve;});
    const pausedRequest=req=>req.url()===api+'/sem-backlinks/runs' && req.postDataJSON().reportUrl?.includes('fixture=paused');
    let readAttempts=0;
    const delayCheckpoint=async route=>{
      if (pausedRequest(route.request())) {
        if (++readAttempts === 1) await holdRead;
        else if (readAttempts === 2) return route.fulfill({status:503,json:{error:'断点暂不可用'}});
      }
      await route.continue();
    };
    await panel.route(api+'/sem-backlinks/runs',delayCheckpoint);
    try {
      await Promise.all([panel.waitForRequest(pausedRequest), panel.evaluate(async domain=>{
        const original=activeTab, get=chrome.tabs.get;
        const report={id:-1,url:semrushBacklinksUrl(domain)+'&fixture=paused',status:'loading'};
        activeTab=async()=>({...report});
        chrome.tabs.get=async id=>id===report.id ? {...report} : get(id);
        window.restorePaused=()=>{activeTab=original;chrome.tabs.get=get;delete window.pausedReport;};
        window.pausedReport=report;
        await SemBacklinksPanel.onContext();
        report.status='complete';
        window.readingCheckpoint=SemBacklinksPanel.onContext();
      },target)]);
      // 第一次读取还未完成时跳转，撤销后仍须重新取得同筛选的暂停断点。
      await panel.evaluate(async ()=>{
        pausedReport.pendingUrl='https://example.org/';
        await SemBacklinksPanel.onContext();
      });
      releaseRead();
      await panel.evaluate(async ()=>{
        await readingCheckpoint;
        delete pausedReport.pendingUrl;
        await SemBacklinksPanel.onContext();
      });
      assert.equal(readAttempts,2,'首次读取失效后应补查');
      assert.equal(await panel.locator('[data-bl=resume]:enabled').count(),0);
      // 503 不能当成已核实的空结果。只改变标签状态，等待插件自行发现并恢复。
      await panel.evaluate(()=>{pausedReport.pendingUrl='https://example.org/';});
      await panel.locator('[data-bl=start]:enabled').waitFor({state:'hidden'});
      await panel.evaluate(()=>{delete pausedReport.pendingUrl;});
      await panel.locator('[data-bl=resume]:enabled').waitFor();
      assert.equal(await panel.locator('[data-bl=resume]:enabled').count(),1,'应能继续同一筛选的暂停采集');
    } finally {
      releaseRead();
      await panel.unroute(api+'/sem-backlinks/runs',delayCheckpoint);
      await panel.evaluate(()=>restorePaused());
    }
    await panel.click('#tab-words');
  }
  async function interceptReportOpens() {
    // Chrome 新标签的首次导航可能先于 Playwright 接管。先打开空白页，再由测试加载拦截的报表。
    await panel.evaluate(()=>{
      const create=chrome.tabs.create;
      window.reportOpens=[];
      window.restoreCreate=()=>{chrome.tabs.create=create;};
      chrome.tabs.create=({url,...options})=>{
        reportOpens.push({url,...options});
        return create({...options,url:'about:blank'});
      };
    });
  }
  async function openLinks(button,domain,count,checkReport) {
    assert.equal(await button.innerText(),'外链');
    await interceptReportOpens();
    const hasHistory=count!==null;
    const opened=hasHistory ? null : browser.waitForEvent('page');
    const started=panel.waitForRequest(r=>r.url()===api+'/sem-backlinks/rows' && r.postDataJSON().domain===domain);
    await button.click();
    await started;
    const expected=await panel.evaluate(d=>semrushBacklinksUrl(d),domain);
    const tabs=()=>panel.evaluate(url=>chrome.tabs.query({currentWindow:true}).then(all=>
      all.filter(t=>t.url===url || t.pendingUrl===url).map(t=>t.id)),expected);
    if (hasHistory) {
      await panel.waitForFunction(n=>document.querySelector('[data-bl-results]')?.textContent.startsWith(n+' 条外链'),count);
      assert.equal(await panel.locator('[data-bl=kind]').count(),0);
      assert.equal(await panel.locator('[data-bl=query]').getAttribute('aria-label'),'目标域名');
      assert.equal(await panel.inputValue('[data-bl=query]'),domain);
      assert.deepEqual(await tabs(),[],'已采集过的站点留在本机历史');
    } else {
      const report=await opened;
      assert.deepEqual(await panel.evaluate(()=>reportOpens),[{url:expected,active:true}]);
      await report.goto(expected);
      assert.equal((await tabs()).length,1,'未采集过的站点应直接打开目标报表');
      assert.equal(new URL(report.url()).searchParams.get('q'),domain);
      await panel.bringToFront();
      if (domain!=='fixture-training.pages.dev') {
        await panel.locator('[data-bl=start]:enabled').waitFor();
        assert.match(await panel.locator('[data-bl-results]').innerText(),/尚未采集/);
        await panel.click('[data-bl=refresh]');
        await panel.locator('[data-bl=start]:enabled').waitFor();
        assert.equal((await tabs()).length,1);
      }
      if (checkReport) await checkReport(report,expected);
      await report.close();
      await panel.locator('[data-bl=start]:enabled').waitFor({state:'hidden'});
    }
    assert.equal(await panel.evaluate(()=>{restoreCreate();return reportOpens.length;}),hasHistory?0:1);
    assert.equal(await panel.locator('#sem-tabs [aria-selected=true]').getAttribute('id'),'tab-backlinks');
  }
  async function exerciseHotKeywords() {
    const page=await browser.newPage();
    const native=await panel.evaluateHandle(()=>activeTab);
    try {
      // 多月报表只有「规模」，不能冒充 28 天流量。链接只替换路径里的周期。
      const multi='https://sim.3ue.co/#/organicsearch/pageAnalysis/website-keyword-v2/*/999/6m?key=fixture.example'+
        '&pageFilter=%5B%7B%22url%22%3A%22fixture.example%22%2C%22searchType%22%3A%22domain%22%7D%5D'+
        '&webSource=Total&IncludeBranded=false&IncludeNoneBranded=true&Change=New&selectedPageTab=Organic&comparedDuration=';
      const report28=multi.replace('/999/6m?', '/999/28d?');
      const mockTable=route=>route.fulfill({contentType:'text/html; charset=utf-8',body:
        '<table><thead><tr><th>关键词</th><th>KD</th><th data-automation-field-header="kwVolume">规模</th>'+
        '<th>平均体量</th></tr></thead><tbody><tr><td>sample</td><td>0</td><td>1200</td><td>100</td></tr></tbody></table>'});
      await page.route('https://sim.3ue.co/**',mockTable);
      await page.goto(multi);
      await panel.evaluate(url=>{
        activeTab=async()=>(await chrome.tabs.query({url:'https://sim.3ue.co/*'})).find(t=>t.url===url);
      },multi);
      await panel.click('#tab-hot');
      const changePeriod=panel.locator('[data-hot-period="28d"]');
      await changePeriod.waitFor();
      assert.equal(await changePeriod.getAttribute('href'),report28);
      assert.equal(await page.locator('.pk-hot-orange, .pk-hot-red').count(),0);
      assert.equal(await panel.locator('[data-act=collect]').count(),0);
      const openerTabId=await panel.evaluate(async ()=>(await activeTab()).id);
      await interceptReportOpens();
      const opened=browser.waitForEvent('page');
      await changePeriod.click();
      const newReport=await opened;
      assert.deepEqual(await panel.evaluate(()=>{restoreCreate();return reportOpens;}),[{url:report28,active:true,openerTabId}]);
      assert.equal(page.url(),multi);
      await newReport.close();
      await page.unroute('https://sim.3ue.co/**',mockTable);
      await page.goto('about:blank');
      await page.route('https://sim.3ue.co/**',route=>route.fulfill({contentType:'text/html; charset=utf-8',
        body:'<!doctype html><meta charset="utf-8"><table><thead><tr><th>关键词</th><th>KD</th>'+
          '<th>28 天流量</th><th>平均体量</th></tr></thead><tbody>'+
          '<tr id="hot"><td>fixture zero</td><td>0</td><td>600</td><td>100</td></tr>'+
          '<tr id="kd"><td>fixture high</td><td>40</td><td>2500</td><td>100</td></tr></tbody></table>'+
          '<a href="https://fixture-training.pages.dev/">test site</a>'}));
      await page.goto('https://sim.3ue.co/#/organicsearch/pageAnalysis/website-keyword-v2/*/999/28d?key=fixture.example&selectedPageTab=Organic');
      // 测试面板本身也是一个标签页。只替换当前标签页的选择，保留真实脚本注入和读表。
      await panel.evaluate(url=>{
        activeTab=async()=>(await chrome.tabs.query({url:'https://sim.3ue.co/*'})).find(t=>t.url===url);
      },page.url());
      const target=panel.locator('[data-act=hot-target]');
      async function checkHot(count) {
        await page.locator('#hot.pk-hot-orange').waitFor();
        assert.equal(await page.locator('tr.pk-hot-orange, tr.pk-hot-red').count(),1);
        await panel.locator('[data-run-state=idle]').waitFor();
        assert.equal(await panel.locator('#sem-tabs [aria-selected=true]').getAttribute('id'),'tab-hot');
        assert.equal(await panel.locator('#hot-modes, #tab-kd, [data-mode=kd]').count(),0);
        assert.equal(await target.inputValue(),count);
      }
      await panel.click('#tab-hot');
      await checkHot('100');
      assert.equal(await changePeriod.count(),0);
      await checkQuickQuery();
      await toggleQuickQuery(true);
      await target.selectOption('200');
      await checkQuickQuery(true);
      await toggleQuickQuery(false);
      await capture('hot-keywords');
      await panel.click('#nav-toggle');
      assert.equal(await panel.locator('#nav-current').innerText(),'Sem › 新进热词');
      await panel.click('#nav-current');
      assert.equal(await panel.evaluate(()=>document.activeElement.id),'tab-hot');
      await panel.click('#tab-ahrefs');
      await panel.click('#tab-sem');
      await checkHot('200');
      await checkQuickQuery();
      await panel.click('[data-act=collect]');
      await panel.locator('[data-run-state=done]').waitFor();
      const keywords=panel.locator('.hrow .kw');
      assert.deepEqual(await keywords.allTextContents(),['fixture zero']);
      await panel.click('[data-act=collect-all]');
      await panel.locator('[data-act=hot-scope][data-f=all]').waitFor();
      await panel.waitForFunction(()=>HOT.job.reason==='end' && HOT.job.status==='done' && document.querySelectorAll('.hrow .kw').length===2);
      assert.deepEqual(await keywords.allTextContents(),['fixture zero','fixture high']);
      assert.equal(await panel.locator('.hrow').last().locator('.c-num').first().innerText(),'40');
      assert.deepEqual(await panel.evaluate(()=>HOT.job.summary),{count:2,zero:1,zeroRed:0});
      const csv=await panel.evaluate(async()=>{
        const original=downloadBlob;
        let file;
        try {
          downloadBlob=(name,blob)=>{ file=blob; };
          await exportHot(HOT);
          return await file.text();
        } finally { downloadBlob=original; }
      });
      assert.match(csv,/fixture high"?,"?40"?,/);
      await panel.click('[data-act=hot-scope][data-f=hot]');
      await panel.waitForFunction(()=>document.querySelectorAll('.hrow .kw').length===1);
      assert.deepEqual(await keywords.allTextContents(),['fixture zero']);
      await panel.click('[data-act=collect]');
      await panel.waitForFunction(()=>HOT.job.scope==='hot' && HOT.job.restored);
      assert.deepEqual(await keywords.allTextContents(),['fixture zero']);
      // 第一页保存后暂停，再从第二页继续。空 KD 达标，正好 5 倍不达标。
      await page.evaluate(()=>{
        document.body.insertAdjacentHTML('beforeend','<ul class="ant-pagination"><li title="1/2"></li>'+
          '<li class="ant-pagination-item-1"></li><li class="ant-pagination-item-2"></li>'+
          '<li class="ant-pagination-next"></li></ul>');
        const table=document.querySelector('tbody'), first=table.innerHTML;
        function show(n) {
          document.querySelector('li[title]').title=n+'/2';
          document.querySelector('.ant-pagination-next').classList.toggle('ant-pagination-disabled',n===2);
          table.innerHTML=n===1 ? first :
            '<tr><td>fixture blank</td><td></td><td>2100</td><td>100</td></tr>'+
            '<tr><td>fixture boundary</td><td>0</td><td>500</td><td>100</td></tr>';
        }
        for (const n of [1,2]) document.querySelector('.ant-pagination-item-'+n).onclick=()=>show(n);
      });
      await panel.click('[data-act=collect]');
      await panel.waitForFunction(()=>HOT.job.status==='running' && HOT.job.lastPage===1);
      await panel.click('[data-act=stop]');
      await panel.locator('[data-run-state=paused]').waitFor();
      await panel.click('[data-act=resume]');
      await panel.locator('[data-run-state=done]').waitFor();
      assert.deepEqual(await keywords.allTextContents(),['fixture zero','fixture blank']);
      await page.locator('#hot.pk-hot-orange').waitFor();
      // 恢复旧的全量断点。旧计数不把 00、00.0 算作热词，首批 200 条和末页必须与它一致。
      await panel.evaluate(async()=>{
        const meta=collectionMeta(HOT,{...HOT.job,scope:'all',runId:'legacy-all',lastPage:1,total:1,pageSize:203});
        const items=Array.from({length:203},(_,i)=>({i,kw:'saved '+i,first:true,ratio:6,kd:['00','00.0'][i] ?? '0'}));
        await CollectionStore.save(meta,{cur:1,items},true);
        await CollectionStore.save({...meta,diskVersion:2,
          summary:{count:203,zero:201,zeroRed:0,high:0,highRed:0},
          diff:{baseId:55,first:203,zero:201,high:0,gone:0}});
      });
      await panel.click('[data-act=collect-all]');
      await panel.locator('[data-act=hot-filter][data-f=first]').waitFor();
      assert.equal(await panel.evaluate(()=>HOT.job.restored),true);
      await panel.click('[data-act=hot-scope][data-f=hot]');
      await panel.waitForFunction(()=>!HOT.job.windowLoading && HOT.job.scopeFilter==='hot');
      assert.equal(await keywords.first().innerText(),'saved 2');
      await panel.click('[data-act=hot-filter][data-f=first]');
      await panel.waitForFunction(()=>!HOT.job.windowLoading && HOT.job.filter==='first');
      assert.equal(await keywords.count(),200);
      await panel.click('[data-act=hot-window][data-step="1"]');
      await panel.waitForFunction(()=>!HOT.job.windowLoading && HOT.job.offset===200);
      assert.deepEqual(await keywords.allTextContents(),['saved 202']);
      assert.ok(await panel.locator('[data-act=hot-window][data-step="1"]').isDisabled());
      const legacy={kind:'hotkd',key:'fixture',items:[]};
      await post('/snapshot/list',legacy);
      await assert.rejects(post('/snapshot/save',legacy),{actual:400,expected:200});
      await panel.click('#tab-domains');
      assert.ok(await panel.locator('#query-form').isVisible());
      assert.ok(await panel.locator('#quick-query').isHidden());
      await panel.click('[data-act=scan]');
      await panel.waitForFunction(()=>D.status==='done');
      await openLinks(panel.locator('.drow [data-act=bl-go][data-domain="fixture-training.pages.dev"]'),'fixture-training.pages.dev',null);
      await panel.click('#tab-words');
      await panel.locator('#wlist .word').first().waitFor();
    } finally {
      await panel.evaluate(fn=>{activeTab=fn;},native);
      await native.dispose();
      await page.close();
    }
  }
  async function exerciseHostedOffline() {
    await panel.click('[data-return]');
    await panel.locator('#wlist .word .trends').first().waitFor();
    await panel.click('#tab-hosted');
    const platform=panel.locator('[data-act=h-platform]');
    await platform.selectOption('replit.app');
    await checkPlatform('replit.app');
    assert.deepEqual((await platform.locator('option').allTextContents()).sort(),Object.keys(hosted).sort());
    assert.equal(panel.viewportSize().width,364);
    await capture('hosted');
    for (const width of [300,320,364]) {
      await panel.setViewportSize({width,height:770});
      assert.ok(await panel.locator('#view .list').evaluate(el=>el.scrollWidth<=el.clientWidth),'hosted width '+width);
    }
    await panel.click('#nav-toggle');
    assert.match(await panel.locator('#nav-current').innerText(),/托管站.*replit\.app/);
    await panel.click('#nav-toggle');
    const {items}=hosted['replit.app'];
    const links=panel.locator('#hlist .hrow.host').first().locator('.dname a');
    const sim=new URL(await links.first().getAttribute('href'));
    assert.equal(sim.origin,'https://sim.3ue.co');
    assert.equal(new URLSearchParams(sim.hash.split('?')[1]).get('key'),items[0].d);
    assert.equal(await links.nth(1).getAttribute('href'),items[0].url);
    // 只捕获扩展页面写入的文本，不接触系统剪贴板。
    await panel.evaluate(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.hostedTSV=text;}}});
    });
    const search=panel.locator('[data-act=h-search]');
    const term=items.flatMap(x=>x.tops).find(t=>t?.trim() && !items.some(x=>x.d.toLowerCase().includes(t.toLowerCase())));
    assert.ok(term,'need a top search term absent from all domains');
    for (const query of [items[1].d.toUpperCase(),term]) {
      const shown=items.filter(x=>[x.d,...x.tops].some(s=>s.toLowerCase().includes(query.toLowerCase())));
      assert.ok(shown.length>0 && shown.length<items.length);
      await search.fill(query);
      await checkHostedRows(shown);
      await panel.evaluate(()=>{window.hostedTSV=null;});
      await panel.click('[data-act=h-copy]');
      await panel.waitForFunction(()=>typeof window.hostedTSV==='string');
      const [header,...lines]=(await panel.evaluate(()=>window.hostedTSV)).split('\n');
      assert.match(header,/^名次\t子域名\t/);
      assert.deepEqual(lines.map(line=>line.split('\t').slice(0,2)),shown.map(x=>[String(items.indexOf(x)+1),x.d]));
    }
    await search.fill('no-match.invalid.example');
    await checkHostedRows([]);
    await search.fill('');
    await checkPlatform('replit.app');
    await search.fill(items[1].d);
    for (const name of Object.keys(hosted).filter(p=>p!=='replit.app').concat('replit.app')) {
      await platform.selectOption(name);
      await checkPlatform(name);
    }
    await panel.waitForFunction(async()=>(await chrome.storage.local.get('hosted-platform'))['hosted-platform']==='replit.app');
    await panel.reload();
    await panel.locator('#wlist .word').first().waitFor();
    assert.ok(await panel.locator('#settings').isHidden());
    await panel.click('#tab-hosted');
    await checkPlatform('replit.app');
    await panel.click('#tab-words');
    await panel.locator('#wlist .word .trends').first().waitFor();
    await panel.click('#open-settings');
    await panel.getByText('python3 manage.py start',{exact:true}).first().waitFor();
  }
  try {

    async function launch() {
    browser = await chromium.launchPersistentContext(path.join(temp,'chrome'), {
      channel:'chromium',executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH,
      headless:true, viewport:{width:364,height:770},
      args:['--disable-extensions-except='+ext,'--load-extension='+ext,'--disable-background-networking',
        '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    browser.setDefaultTimeout(10000);

    await browser.route('**/*', async route=>{
      const u=new URL(route.request().url());
      if (u.protocol==='chrome-extension:') return route.continue();
      if (u.origin===api) {local.push(u.pathname); return route.continue();}
      if (u.origin==='https://sem.3ue.co' && u.pathname==='/analytics/backlinks/backlinks/') {
        return route.fulfill({contentType:'text/html',body:'<span data-test-report-title-total>0</span><p data-test-no-results>No backlinks</p>'});
      }
      if (landingMode && u.origin==='https://sim.3ue.co' && route.request().isNavigationRequest()) {
        landingReads++;
        return route.fulfill({contentType:'text/html; charset=utf-8',body:landingHTML()});
      }
      const offset = [overlap,60000,120000].find(value=>slug(value)===u.pathname);
      if (u.origin==='https://new.web.cafe' && (u.pathname==='/data/updates' || offset!==undefined)) {
        batches.push(u.pathname);
        let body;
        if (offset===undefined) {
          body=index(malformed==='detail'?[120000,60000,overlap,-172800000]:[60000,overlap,-172800000]);
          if (malformed==='index') body=body.replace('共 3 批','共 4 批');
        } else {
          body=detail(offset);
          if (malformed==='detail' && offset===120000) body=body.replace('</h2>1 个','</h2>2 个');
        }
        return route.fulfill({contentType:'text/html',body});
      }
      external.push(u.origin+u.pathname);
      return route.abort();
    });
    }
    await launch();
    const sw = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
    const url = new URL('panel.html',sw.url()).href;
    assert.equal(await sw.evaluate(()=>typeof chrome.alarms),'undefined');
    async function openPanel() {
      panel=await browser.newPage();
      panel.on('pageerror',e=>errors.push(e.message));
      await panel.goto(url);
    }
    await openPanel();
    await panel.getByText('使用前检查',{exact:true}).waitFor();
    await panel.getByText('python3 manage.py start',{exact:true}).first().waitFor();
    await panel.waitForFunction(()=>document.querySelector('#wlist .word') !== null);
    await exerciseHostedOffline();
    control('start');
    [extensionCode,webCode]=control('pair').trim().split('\n').map(row=>row.split(' ').pop());
    await panel.click('[data-refresh]');
    await panel.locator('[data-pair-code]').waitFor();
    await capture('pair-extension');
    const initial = await post('/settings/api/state');
    for (const id of ['gateway','dataforseo','typesafe','ahrefs']) assert.equal(initial[id].state,'disabled');
    assert.deepEqual((await post('/watch/state')).projects,[]);
    assert.equal((await post('/webcafe/state')).at,0);
    await panel.fill('[data-pair-code]',webCode);
    await panel.click('[data-connect]');
    await panel.getByText(/插件配对码不匹配/).waitFor();
    assert.ok(local.every(p=>p==='/health'),'unpaired extension cannot transmit payloads');
    const synced=panel.waitForResponse(r=>r.url()===api+'/webcafe/sync');
    await panel.fill('[data-pair-code]',extensionCode);
    // Both clicks in the same tick: the async pairing check cannot have finished before dismissal.
    await panel.evaluate(()=>{
      document.querySelector('[data-connect]').click();
      document.querySelector('[data-return]').click();
    });
    assert.equal((await synced).status(),200);
    assert.equal(await panel.locator('#settings').isHidden(),true);
    await panel.click('#tab-watch');
    const radar=panel.frameLocator('#competitor-view');
    await radar.locator('[data-cmd=new]:visible').first().waitFor();
    assert.equal(await panel.locator('#query-form').isVisible(),false);
    await radar.locator('[data-cmd=new]:visible').first().click();
    await radar.locator('[name=domain]').fill('site-test.com');
    assert.equal(await radar.locator('[name=seeds]').count(),0);
    assert.equal(await radar.locator('[name=useAi]').count(),0);
    await radar.locator('[name=localOnly]').check();
    await radar.locator('button[type=submit]').click();
    await radar.getByText('site-test.com',{exact:true}).first().waitFor({state:'attached'});
    assert.equal((await post('/competitor/state')).sites[0].d,'site-test.com');
    const radarAction=cmd=>radar.locator('[data-cmd="'+cmd+'"]:visible').first().click();
    const submitRadar=()=>radar.locator('button[type=submit]').click();
    await radarAction('import');
    const comparisons=['source,country,domain,date,keyword,position,url'];
    for (const [d,rank] of [['site-test.com',9],['rival-test.com',4]]) {
      for (const keyword of ['merge pdf','edit pdf']) {
        comparisons.push(`Ahrefs,US,${d},2025-01-01,${keyword},${rank},https://${d}/editor`);
      }
    }
    await radar.locator('[name=files]').setInputFiles({name:'positions.csv',mimeType:'text/csv',buffer:Buffer.from(comparisons.join('\n'))});
    await submitRadar();
    await radarAction('pick');
    await radar.locator('.paths a[href="https://rival-test.com/editor"]').first().waitFor();
    await radarAction('track');
    await radar.locator('[data-cmd=mode][data-value=tracked]').filter({hasText:'1'}).click();
    await radarAction('new');
    await radar.locator('[name=domain]').fill('another-test.com');
    // 只模拟隔离环境的首页读取，不访问测试域名。验证请求与渲染，真实匹配另由服务测试覆盖。
    await radar.locator('body').evaluate(()=>{
      const request=window.fetch;
      window.discoveryCalls=[];
      window.fetch=async(url,options)=>{
        if(String(url).endsWith('/competitor/discover')){
          const body=JSON.parse(options.body);
          window.discoveryCalls.push(body);
          return Response.json({warning:'示例首页暂时无法读取'});
        }
        return request(url,options);
      };
    });
    await submitRadar();
    await radar.locator('.banner').filter({hasText:'示例首页暂时无法读取'}).waitFor();
    assert.deepEqual(await radar.locator('body').evaluate(()=>window.discoveryCalls),
      [{domain:'another-test.com',confirmed:true,useAi:false}]);
    await radarAction('edit');
    await radar.locator('[name=seeds]').fill('merge pdf, edit pdf');
    await submitRadar();
    await radar.locator('[data-cmd=ignore][data-value="rival-test.com"]:visible').first().click();
    await radar.locator('[data-cmd=mode][data-value=ignored]').filter({hasText:'1'}).click();
    await radarAction('refresh');
    const byProject=(await post('/competitor/state')).sites;
    assert.deepEqual(byProject.map(s=>s.rows.map(r=>[r.d,r.status,r.shared])),[
      [['rival-test.com','tracked',2]],[['rival-test.com','ignored',0]]]);
    // 只在隔离的扩展页面替换付费接口。拿到回执后断线，刷新只能读本机记录。
    await radar.locator('body').evaluate(()=>{
      const request=window.fetch;
      window.paidCalls=0;
      let disconnected=false;
      window.fetch=async(url,options)=>{
        if(String(url).endsWith('/competitor/live')){
          window.paidCalls++;
          disconnected=true;
          return Response.json({project:'another-test.com',cost:0.035,date:'2025-01-01',warnings:[]});
        }
        if(disconnected&&String(url).endsWith('/competitor/state')){
          disconnected=false;
          throw Error('offline fixture');
        }
        return request(url,options);
      };
    });
    await radarAction('live');
    await submitRadar();
    await radar.locator('.banner').filter({hasText:/0\.035.*不会再次付费/}).waitFor();
    assert.equal(await radar.locator('dialog[open]').count(),0);
    await radarAction('refresh');
    await radar.locator('.banner').waitFor({state:'detached'});
    assert.equal(await radar.locator('body').evaluate(()=>window.paidCalls),1);
    assert.ok(!local.includes('/competitor/live')&&!local.includes('/competitor/scan'));
    await panel.click('#tab-words');
    await panel.click('#open-settings');
    await panel.locator('form[data-provider="typesafe"]').waitFor();
    const fresh=await post('/webcafe/state');
    assert.equal(fresh.at,words.at);
    assert.deepEqual(fresh.marks,{});
    await capture('first-run');
    assert.match(await panel.locator('[data-service]').innerText(), /已连接/);
    assert.equal(await panel.locator('[data-access="allowed"]').count(),6);
    const dfs=panel.locator('form[data-provider=dataforseo]');
    await dfs.locator('[name=competitorEnabled]').check();
    await dfs.locator('[name=login]').fill('test-account');
    await dfs.locator('[name=password]').fill('test-password');
    await dfs.locator('button[type=submit]').click();
    await dfs.getByText(/已保存，下次请求生效/).waitFor();
    const config=(await post('/settings/api/state')).dataforseo;
    assert.equal(config.competitorState,'ready');
    assert.equal(config.state,'disabled');
    const ahrefs=panel.locator('form[data-provider="ahrefs"]');
    await ahrefs.locator('[name=enabled]').check();
    await ahrefs.locator('[name=key]').fill('fixture-only');
    await ahrefs.locator('[data-check]').click();
    await ahrefs.getByText('仅检查本机配置，未连接 Ahrefs').waitFor();
    await ahrefs.locator('[name=enabled]').uncheck();
    await ahrefs.locator('[name=key]').fill('');
    const provider=panel.locator('form[data-provider="typesafe"]');
    await provider.locator('input[name=key]').fill('fixture-only');
    await provider.locator('button[type=submit]').click();
    await provider.getByText(/已保存，下次请求生效/).waitFor();
    await panel.locator('[data-return]').click();
    await panel.getByText(/预置词库/).first().waitFor();
    await panel.locator('#wlist .word').first().waitFor();
    const sendKeyword=panel.locator('#wlist [data-act=watch-go]').first();
    const focusKeyword=await sendKeyword.getAttribute('data-kw');
    await sendKeyword.click();
    await radar.locator('#editor .note').waitFor();
    assert.equal(await radar.locator('#editor .note').innerText(),focusKeyword);
    await radarAction('close');
    await panel.click('#tab-words');
    await checkQuickQuery();
    await capture('words');
    assert.equal(await panel.locator('.stat .big').innerText(),String(words.items.length));
    assert.equal(await panel.locator('[data-act="w-quick"][data-f=today] span').innerText(),'0');
    assert.deepEqual(batches,[]);
    const favorite=panel.locator('[data-act=w-fav]').first();
    const kw=await favorite.getAttribute('data-kw');
    const marked=panel.waitForResponse(r=>r.url()===api+'/webcafe/mark');
    await favorite.click();
    assert.equal((await (await marked).json()).marks[kw],'favorite');
    const stripeTab=panel.getByRole('tab',{name:'Stripe 站',exact:true});
    assert.equal(await stripeTab.count(),1);
    assert.match(await stripeTab.getAttribute('title'),/向 Stripe 结账页引流的网站/);
    await stripeTab.click();
    await panel.getByText(/预置站点/).waitFor();
    assert.equal(await panel.locator('#rlist .ref').count(),refs.total);
    assert.ok(!local.includes('/lookup') && !local.includes('/judge'));
    assert.equal(await panel.locator('[data-act=r-young]').isDisabled(),true,'Never claim zero young domains before a lookup');
    for (const width of [300,320,364,560]) {
      await panel.setViewportSize({width,height:770});
      assert.equal(await stripeTab.evaluate(el=>el.scrollWidth <= el.clientWidth),true,'Stripe tab fits '+width);
    }
    await panel.setViewportSize({width:364,height:770});
    await checkQuickQuery();
    await capture('referrals');
    await panel.click('#nav-toggle');
    assert.match(await panel.locator('#nav-current').innerText(),/Stripe 站/);
    await panel.click('#nav-toggle');
    await panel.click('#tab-words');
    await exerciseToolbar();
    await exerciseHotKeywords();
    await panel.click('[data-act=w-refresh]');
    await panel.getByText(/本次检查新增 1/).first().waitFor();
    assert.deepEqual(batches,['/data/updates',slug(overlap),slug(60000),'/data/updates']);
    const checkpoint = () => panel.evaluate(async kw=>{
      const {at,checkedAt,batch,history,items}=(await chrome.storage.local.get('webcafe-v2'))['webcafe-v2'];
      return {at,checkedAt,batch,points:new Map(history).get(kw)?.points,count:items.length};
    },record);
    const snapshot = await checkpoint();
    assert.deepEqual(snapshot.batch,{at:words.batch.at+60000,id:slug(60000).split('/').at(-1)});
    assert.deepEqual(snapshot.points,[[words.batch.at+overlap,1],[words.batch.at+60000,2]]);
    assert.equal(snapshot.count,words.items.length+1);
    assert.ok(Number.isFinite(snapshot.checkedAt));
    malformed='index';
    await panel.click('[data-act=w-refresh]');
    await panel.getByText(/更新失败/).first().waitFor();
    assert.deepEqual(await checkpoint(),snapshot);
    // 更新的批次已进入候选游标，最后一页详情缺行仍须整轮回滚。
    malformed='detail';
    batches.length=0;
    await panel.click('[data-act=w-refresh]');
    await panel.getByText(/批次词条不完整/).first().waitFor();
    assert.deepEqual(batches,['/data/updates',slug(overlap),slug(60000),slug(120000)]);
    assert.deepEqual(await checkpoint(),snapshot);
    assert.equal(await panel.locator('[data-act=w-quick][data-f=today] span').innerText(),'1');
    await exerciseHostedUpdate();
    await panel.evaluate(()=>CollectionStore.save({key:'test',kind:'hot',ctx:'test',runId:'test',lastPage:1},
      {cur:1,items:[]},true));
    assert.equal((await post('/watch/edit',{op:'add_project',domain:'fixture.example.com'})).ok,true);
    await browser.close();
    control('stop');
    copySource();
    // Simulate an in-place version upgrade with the same unpacked extension ID.
    const nextVersion = manifest.version + '.1';
    fs.writeFileSync(path.join(ext,'manifest.json'),JSON.stringify({...manifest,version:nextVersion}));
    const runtime = path.join(app,'service/runtime.py');
    fs.writeFileSync(runtime,fs.readFileSync(runtime,'utf8').replace(manifest.version,nextVersion));
    control('start');
    control('restart');
    await launch();
    await openPanel();
    assert.equal(await panel.evaluate(()=>chrome.runtime.getManifest().version),nextVersion);
    await panel.locator('#wlist .word').first().waitFor();
    assert.ok(await panel.locator('#settings').isHidden());
    assert.equal(await panel.locator('.stat .big').innerText(),String(words.items.length+1));
    await panel.click('#tab-hosted');
    await checkPlatform('replit.app');
    await panel.selectOption('[data-act=h-platform]','netlify.app');
    await panel.getByText('首次出现 300',{exact:true}).waitFor();
    assert.equal(await panel.locator('#hlist .host').count(),300);
    await panel.click('#tab-words');
    await panel.locator('#wlist .word').first().waitFor();
    assert.equal(await panel.evaluate(async()=>(await CollectionStore.latest('hot','test')).meta.lastPage),1);
    assert.equal((await post('/webcafe/state')).marks[kw],'favorite');
    const saved=await post('/settings/api/state');
    assert.equal(saved.typesafe.keySet,true);
    assert.equal(saved.typesafe.state,'disabled');
    assert.equal((await post('/watch/state')).projects[0].domain,'fixture.example.com');
    const page=await browser.newPage();
    await page.goto(api+'/app/words');
    await page.locator('#web-pair-code').waitFor();
    if (process.env.RADAR_EVIDENCE) await page.screenshot({path:path.join(process.env.RADAR_EVIDENCE,'pair-web.png')});
    await page.fill('#web-pair-code',extensionCode);
    await page.click('#web-pair-submit');
    await page.locator('#web-pair-error').filter({hasText:/.+/}).waitFor();
    await page.fill('#web-pair-code',webCode);
    await page.click('#web-pair-submit');
    await page.locator('#web-pairing').waitFor({state:'hidden'});
    await page.fill('#q',record);
    await page.getByText(record,{exact:true}).first().waitFor();
    await page.fill('#q',kw);
    await page.locator('[data-mark="favorite"][aria-pressed="true"]').first().waitFor();
    const webRequest=page.waitForResponse(r=>r.url().includes('/app/api/backlinks/'));
    await page.goto(api+'/app/');
    assert.equal((await webRequest).status(),200);
    assert.equal(await page.locator('#web-pairing').isVisible(),false);
    assert.equal(await page.locator('a[href="/app/words"]').count(),1);
    // Same port now belongs to a different macOS home. Neither client may send the old code or data.
    control('stop');
    const other = path.join(temp,'other-home');
    fs.mkdirSync(other);
    const elsewhere = action => execFileSync('python3',['-B','manage.py',action],{
      cwd:app,env:{...process.env,HOME:other},encoding:'utf8',timeout:20000,
    });
    elsewhere('start');
    try {
      local.length=0;
      await panel.evaluate(async () => {
        try { await api('/webcafe/state',{}); } catch (e) { if (e.pairing) return; throw e; }
        throw Error('another local profile accepted the previous pairing');
      });
      await panel.click('#open-settings');
      await panel.locator('[data-pair-code]').waitFor();
      await page.goto(api+'/app/words');
      await page.locator('#web-pair-code').waitFor();
      assert.ok(local.every(p=>p==='/health' || p.startsWith('/app/') && !p.startsWith('/app/api/')),
        'client must not submit data to a different account');
      const denied=await fetch(api+'/webcafe/state',{method:'POST',headers:{'X-Page-Helper':'1',
        'X-Radar-Key':extensionCode,'Content-Type':'application/json'},body:'{}'});
      assert.equal(denied.status,401);
    } finally { elsewhere('stop'); }
    assert.deepEqual(external,[]);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({status:'PASS',browser:browser.browser().version(),words:words.items.length,referrals:refs.total,
      hosted:Object.fromEntries(Object.entries(hosted).map(([name,v])=>[name,v.items.length])),
      tested:'fresh HOME + real unpacked panel in a tab, toolbar, collapsed quick query, keyword context, backlinks with automatic report handoff and zero-row capture, DR4 setup and manual fill, single hot filter and full CSV, hot pause/resume, permissions, offline hosted platforms, legacy data, manual Sim fixture, failed refresh, comparison, search and filtered TSV, offline recovery with immediate dismissal, scoped pairing, second HOME isolation, batch overlap, failed index/detail checkpoints, upgrade/reload preserving preferences, SQLite, IndexedDB, favorite, library and credentials',unexpected:external}));
  } catch(e) {
    if (panel && !panel.isClosed()) console.error((await panel.locator('body').innerText()).slice(0,380));
    console.error({errors,external,batches,local:local.slice(-10)});
    throw e;
  } finally {
    try {await browser?.close();} finally {control('stop');}
  }
}
exercise().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  fs.rmSync(temp,{force:true,recursive:true});
});
