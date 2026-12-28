// 使用解压插件和临时浏览器配置，所有服务响应都来自本测试。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ext = path.resolve(__dirname, '../extension');
const code = 'a'.repeat(32);

(async () => {
  const ctx = await chromium.launchPersistentContext('', {
    channel:'chromium', executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH, headless:true,
    viewport:{width:380,height:815}, args:['--disable-extensions-except='+ext,'--load-extension='+ext,
      '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']
  });
  try {
    ctx.setDefaultTimeout(7000);
    const terms=[], lookups=[], errors=[];
    let offline=false;
    await ctx.route('**/*', route => {
      const req=route.request(), u=new URL(req.url());
      if (u.protocol==='chrome-extension:') return route.continue();
      if (u.origin!=='http://127.0.0.1:18793') return route.abort();
      const reply=json=>route.fulfill({json});
      if (u.pathname==='/health') return reply({app:'keyword-site-radar',ok:true,
        version:require('../extension/manifest.json').version,extensionId:createHash('sha256').update(code).digest('hex')});
      if (u.pathname==='/lookup') {
        const q=req.postDataJSON();
        lookups.push(q);
        if (offline) return route.abort();
        return reply({results:{[q.domains[0]]: {free:true}}});
      }
      if (u.pathname==='/names/suggest') {
        terms.push(req.postDataJSON().keyword);
        return reply({domains:['suggestion.example']});
      }
      return route.abort();
    });
    const sw=ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    await sw.evaluate(key=>chrome.storage.local.set({'radar-extension-code-v1':key,'setup-dismissed-v1':true}),code);
    const page=await ctx.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    const open=async()=>{
      await page.goto(new URL('panel.html',sw.url()).href);
      await page.locator('#wlist .word').first().waitFor();
      await page.click('#tab-names');
    };
    const input=page.locator('[data-act=n-input]'), recent=page.locator('[data-act=n-recent]');
    const list=()=>recent.allTextContents();
    const done=q=>page.waitForFunction(q=>N.status==='done' && N.q===q,q);
    const query=async q=>{await input.fill(q);await input.press('Enter');await done(q.trim())};
    await open();
    await input.fill('unsubmitted');
    assert.deepEqual(await list(),[]);
    await input.fill('中文');
    await input.press('Enter');
    await page.waitForFunction(()=>N.status==='bad');
    assert.deepEqual([await list(),terms,lookups],[[],[],[]]);
    await query('  VideoMaker  ');
    assert.deepEqual(await list(),['VideoMaker']);
    await query('AI   Art');
    await query('ai art');
    assert.deepEqual(await list(),['ai art','VideoMaker']);
    const examples=['imagen','flux','veo','kling','sora','pixverse','runway','luma','seedance'];
    for (const word of examples) await query(word);
    const expected=[...examples].reverse().concat('ai art');
    assert.deepEqual(await list(),expected);
    const before=[terms.length,lookups.length];
    await page.reload();
    await page.locator('#wlist .word').first().waitFor();
    await page.click('#tab-names');
    assert.deepEqual(await list(),expected);
    assert.deepEqual([terms.length,lookups.length],before);
    await recent.last().click();
    await done('ai art');
    assert.equal(await input.inputValue(),'ai art');
    assert.deepEqual(await list(),['ai art',...expected.slice(0,-1)]);
    assert.equal(terms.length,before[0]+1);
    assert.equal(terms.at(-1),'ai art');
    assert.ok(lookups.slice(before[1]).some(q=>q.domains[0]==='aiart.com' && q.recheck===true));
    assert.ok(lookups.slice(before[1]).some(q=>q.domains[0]==='suggestion.example' && q.recheck===true));
    if (process.env.RADAR_EVIDENCE) {
      const box=await page.locator('.name-recent').boundingBox();
      await page.mouse.move(0,0);
      await page.screenshot({path:path.join(process.env.RADAR_EVIDENCE,'recent-queries.png'),
        clip:{x:0,y:0,width:page.viewportSize().width,height:Math.ceil(box.y+box.height+6)}});
    }
    await page.click('#tab-words');
    await page.locator('[data-act=w-search]').fill('image to video');
    await page.locator('[data-act=n-go][data-kw="image to video"]').first().click();
    assert.equal(await input.inputValue(),'image to video');
    assert.equal(terms.length,before[0]+1);
    assert.ok(!(await list()).includes('image to video'));
    const info=page.locator('.name-context');
    const context=await info.innerText();
    await page.click('[data-act=n-form] button');
    await done('image to video');
    await query('unique-test-name');
    assert.equal(await info.count(),0);
    await recent.nth(1).click();
    await done('image to video');
    assert.equal(await info.innerText(),context);
    await page.setViewportSize({width:325,height:610});
    await query('x'.repeat(63));
    await query('a"><img src=x>');
    assert.equal(await page.locator('.name-recent img').count(),0);
    assert.equal(await recent.first().textContent(),'a"><img src=x>');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      document.querySelector('.name-recent').scrollWidth<=document.querySelector('.name-recent').clientWidth));
    const end=[terms.length,lookups.length];
    await page.click('[data-act=n-clear]');
    await recent.first().waitFor({state:'detached'});
    assert.deepEqual(await list(),[]);
    assert.ok(await page.locator('.drow').count());
    await page.reload();
    await page.locator('#wlist .word').first().waitFor();
    await page.click('#tab-names');
    assert.deepEqual(await list(),[]);
    assert.deepEqual([terms.length,lookups.length],end);
    // 模拟另一个窗口尚未收到 storage 事件，两边必须从最新记录合并。
    const other=await ctx.newPage();
    await other.addInitScript(()=>window.addEventListener('storage',e=>e.stopImmediatePropagation(),true));
    await other.goto(page.url());
    await other.locator('#wlist .word').first().waitFor();
    await other.click('#tab-names');
    const otherQuery=async q=>{
      const otherInput=other.locator('[data-act=n-input]');
      await otherInput.fill(q);
      await otherInput.press('Enter');
      await other.waitForFunction(q=>N.status==='done' && N.q===q,q);
    };
    await query('first');
    await otherQuery('second');
    assert.deepEqual(await other.locator('[data-act=n-recent]').allTextContents(),['second','first']);
    await page.locator('[data-act=n-recent][data-kw=second]').waitFor();
    await page.click('[data-act=n-clear]');
    await recent.first().waitFor({state:'detached'});
    await otherQuery('third');
    assert.deepEqual(await other.locator('[data-act=n-recent]').allTextContents(),['third']);
    await other.close();
    await recent.first().waitFor();
    assert.deepEqual(await list(),['third']);
    offline=true;
    await input.fill('image to video');
    await input.press('Enter');
    await page.locator('[data-act=retry]').waitFor();
    offline=false;
    await input.fill('next draft');
    const count=lookups.length;
    await page.click('[data-act=retry]');
    await done('image to video');
    assert.ok(lookups.slice(count).some(q=>q.domains[0]==='imagetovideo.com'));
    assert.equal(await input.inputValue(),'next draft');
    assert.equal(await info.count(),0);
    await page.click('[data-act=n-clear]');
    await recent.first().waitFor({state:'detached'});
    await page.evaluate(()=>{
      Storage.prototype.setItem=function(){throw new DOMException('storage unavailable','QuotaExceededError')};
    });
    await query('offline-cache');
    assert.deepEqual(await list(),['offline-cache']);
    await page.getByText(/仅在当前侧栏生效/).waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS: keyword history, validation, deduplication, 10-entry cap, persistence, recheck, layout, escaping and clear');
  } finally {await ctx.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
