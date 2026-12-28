// 用一次性词库运行真实 HTTP 处理器，避免触碰用户数据。
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  const server = spawn('python3', ['-B','-u','-c',`
import server, tempfile, threading, sys
sys.path.insert(0, '..')
from manage import paired_handler
from pathlib import Path
with tempfile.TemporaryDirectory() as d:
    server.VAR = Path(d)
    server.apiconfig.PATH = server.VAR/'api-config.json'
    handler = paired_handler(server.Handler, {'web': 'b'*32, 'extension':'a'*32})
    with server.ThreadingHTTPServer(('127.0.0.1',0),handler) as http:
        t = threading.Thread(target=http.serve_forever)
        t.start()
        print(http.server_port)
        sys.stdin.readline()
        http.shutdown()
        t.join()
`], {cwd:require('node:path').resolve(__dirname, '../service'), stdio:['pipe','pipe','inherit']});
  let browser;
  try {
    const origin = 'http://127.0.0.1:'+Number((await once(server.stdout,'data'))[0]);
    const post = async (action,data={}) => {
      const res=await fetch(origin+'/webcafe/'+action,{method:'POST',headers:{'X-Radar-Key':'a'.repeat(32),'Content-Type':'application/json','X-Page-Helper':'1'},body:JSON.stringify(data)});
      assert.equal(res.status,200);
      return res.json();
    };
    browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL});
    const context=await browser.newContext();
    const p=await context.newPage();
    p.setDefaultTimeout(4000);
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(origin+'/app/');
    await p.fill('#web-pair-code','b'.repeat(32));
    await p.click('#web-pair-submit');
    await p.locator('#web-pairing').waitFor({state:'hidden'});
    await p.click('a[href="/app/words"]');
    await p.getByText(/词表会自动同步/).waitFor();
    const at=Date.now(), day=await p.evaluate(()=>new Date().toLocaleDateString('sv'));
    const items=Array.from({length:103},(_,i)=>({
      kw:'word '+i, gpts:i, day:i===2?day:'', dir:'工具',tags:['新词'],groups:['新词'],
      desc:'<img src=x>',points:[[at-1000,i===2?0.01:1],[at,i]]
    }));
    const today=new Date(at+8*3600000).toISOString().slice(0,10);
    const earlier=days=>new Date(Date.parse(today)-days*86400000).toISOString().slice(0,10);
    items[1].signal={at,appearDate:earlier(6),burstDate:today,week:0};
    items[2].signal={at,appearDate:earlier(7),week:-43};
    items[3].signal={at,appearDate:earlier(1),burstDate:earlier(1),week:62.5,
      spark:[4,6,8,10,13,14,18,19,20,22,23,24]};
    items[4].signal={at:at-10*86400000,week:'zero'};
    items[5].signal={at,appearDate:earlier(20),burstDate:earlier(21)};
    items[96].kw='image to video';
    items[97].kw='ai image generator';
    await post('sync',{at,items,coverage:'新词 103'});
    await p.click('#refresh');
    await p.getByText('共 103 个词').waitFor();
    const first=p.locator('tbody strong').first();
    assert.equal(await first.innerText(),'word 102');
    const wrap=p.locator('.table-wrap');
    await wrap.evaluate(el=>el.scrollTop=500);
    await p.click('#next');
    assert.equal(await wrap.evaluate(el=>el.scrollTop),0);
    assert.equal(await first.innerText(),'word 2');
    await p.selectOption('#page','1');
    assert.equal(await first.innerText(),'word 102');
    const names=()=>p.locator('tbody strong').allTextContents();
    const amount=(page,kw)=>page.locator('tbody tr').filter({has:page.getByText(kw,{exact:true})})
      .locator('.wf-amount').innerText();
    const assertSeed=async page=>{
      await page.selectOption('[data-focus=band]','known');
      assert.equal(await page.locator('#total').innerText(),'共 2 个词');
      assert.equal(await amount(page,'image to video'),'27,100');
      assert.equal(await amount(page,'ai image generator'),'673,000');
    };
    await assertSeed(p);
    for (const [key,count] of [['image',1],['video',1],['either',2]]) {
      const button=p.locator('[data-medium='+key+']');
      await button.click();
      assert.equal(await button.getAttribute('aria-pressed'),'true');
      assert.equal((await names()).length,count);
      await button.click();
      assert.equal(await p.locator('[data-medium][aria-pressed=true]').getAttribute('data-medium'),'all');
      assert.equal(await p.inputValue('[data-focus=band]'),'known');
      assert.equal((await names()).length,2);
    }
    const held=p.locator('#presets').getByText('冲高站稳',{exact:true});
    await held.click();
    assert.equal(await p.inputValue('#shape'),'held');
    assert.ok(await p.isChecked('#fresh'));
    await held.click();
    assert.equal(await p.inputValue('#shape'),'all');
    assert.equal(await p.isChecked('#fresh'),false);
    assert.equal(await p.inputValue('[data-focus=band]'),'known');
    assert.equal(await p.locator('#total').innerText(),'共 2 个词');
    assert.equal(await held.getAttribute('aria-pressed'),'false');
    await held.click();
    assert.equal(await held.getAttribute('aria-pressed'),'true');
    await p.uncheck('#fresh');
    assert.equal(await held.getAttribute('aria-pressed'),'false');
    await p.selectOption('#shape','all');
    await p.selectOption('[data-focus=band]','custom');
    await p.fill('[data-focus=maxVolume]','0');
    assert.equal(await p.locator('#total').innerText(),'共 0 个词');
    await p.selectOption('[data-focus=band]','unknown');
    assert.equal(await p.locator('#total').innerText(),'共 101 个词');
    await p.click('[data-medium=image]');
    assert.equal(await p.locator('#total').innerText(),'共 0 个词');
    await p.click('#reset');
    assert.equal(await p.locator('[data-focus=band]').inputValue(),'all');
    await p.click('[data-sort=appearDate]');
    assert.equal(await first.innerText(),'word 3');
    await p.click('[data-sort=appearDate]');
    assert.equal(await first.innerText(),'word 5');
    assert.match(await p.locator('tbody tr').first().innerText(),/来源日期顺序异常/);
    await p.click('[data-sort=burstDate]');
    assert.equal(await first.innerText(),'word 1');
    await p.selectOption('#range','7');
    assert.deepEqual(await names(),['word 1','word 3']);
    await p.selectOption('#dateField','burstDate');
    await p.selectOption('#range','custom');
    await p.fill('#from',today);
    await p.fill('#to',today);
    assert.deepEqual(await names(),['word 1']);
    await p.fill('#to',earlier(1));
    assert.ok(await p.locator('#signalError').innerText());
    await p.selectOption('#range','unknown');
    assert.equal(await p.locator('#total').innerText(),'共 100 个词');
    await p.click('#reset');
    await p.click('[data-sort=week]');
    assert.equal(await first.innerText(),'word 3');
    await p.click('[data-sort=week]');
    assert.equal(await first.innerText(),'word 2');
    await p.selectOption('#change','fall');
    assert.deepEqual(await names(),['word 2']);
    const row=p.locator('tbody tr');
    for (const text of [earlier(7),'-43%',today,'+19900.0%']) assert.ok((await row.innerText()).includes(text));
    await p.selectOption('#metric','growth');
    assert.deepEqual(await names(),['word 0']);
    await p.selectOption('#metric','week');
    await p.selectOption('#change','zero');
    assert.deepEqual(await names(),['word 4']);
    assert.match(await row.innerText(),/从 0 起量/);
    await p.check('#fresh');
    assert.deepEqual(await names(),[]);
    await p.uncheck('#fresh');
    await p.selectOption('#change','unknown');
    assert.equal(await p.locator('#total').innerText(),'共 99 个词');
    await p.selectOption('#change','all');
    await p.fill('#maxChange','62.5');
    await p.fill('#minChange','0');
    assert.deepEqual(await names(),['word 1','word 3']);
    await p.fill('#minHeat','3');
    assert.deepEqual(await names(),['word 3']);
    await p.selectOption('#shape','rising');
    assert.deepEqual(await names(),['word 3']);
    await p.click('tbody summary');
    assert.match(await p.locator('tbody details').innerText(),/22 → 23 → 24/);
    await p.selectOption('#shape','unknown');
    assert.deepEqual(await names(),[]);
    await p.locator('#presets').getByText('持续升温',{exact:true}).click();
    assert.deepEqual(await names(),['word 3']);
    assert.ok(await p.isChecked('#fresh'));
    await p.click('#reset');
    await p.setViewportSize({width:390,height:844});
    await p.selectOption('#range','custom');
    assert.equal(await p.evaluate(()=>document.body.scrollWidth<=innerWidth),true);
    await p.setViewportSize({width:1280,height:720});
    await p.click('#reset');
    assert.equal(await first.innerText(),'word 102');
    assert.equal(await p.locator('#total').innerText(),'共 103 个词');
    await p.click('[data-sort=growth]');
    assert.equal(await first.innerText(),'word 2');
    await p.click('[data-key=today]');
    assert.equal(await p.locator('tbody tr').count(),1);
    await p.click('tbody summary');
    assert.match(await p.locator('tbody details').innerText(), /0\.01×/);
    await p.click('[data-mark=favorite]');
    await p.getByText('已收藏',{exact:true}).waitFor();
    assert.equal((await post('state')).marks['word 2'],'favorite');
    await post('mark',{kw:'word 2',mark:'ignored'});
    await p.click('#refresh');
    await p.getByText('共 0 个词').waitFor();
    await p.click('[data-key=ignored]');
    await p.getByText('恢复',{exact:true}).click();
    await p.getByText('共 0 个词').waitFor();
    await p.click('#reset');
    await p.fill('#q','word 102');
    assert.equal(await p.locator('tbody tr').count(),1);
    assert.equal(await p.locator('img').count(),0);
    await p.click('#reset');
    const focusRead=p.waitForResponse(r=>r.url().endsWith('/words/list'));
    await p.evaluate(()=>window.dispatchEvent(new Event('focus')));
    assert.equal('items' in await (await focusRead).json(),false);
    await p.waitForFunction(()=>!document.querySelector('#refresh').disabled);
    await p.evaluate(()=>{const buttons=document.querySelectorAll('[data-mark=favorite]');buttons[0].click();buttons[1].click();});
    await p.waitForFunction(()=>document.querySelectorAll('[data-mark=favorite][aria-pressed=true]').length===2);
    assert.equal((await post('state')).marks['word 101'],'favorite');
    await p.selectOption('#trend','未标注');
    assert.equal(await p.locator('#total').innerText(),'共 103 个词');
    await p.fill('#q','unmatched keyword');
    await p.getByText('没有符合条件的词。').waitFor();
    await p.click('#reset');
    const requests=[];
    p.on('request',r=>requests.push(r.url(),r.postData()));
    await p.click('.wf-source summary');
    await p.setInputFiles('#word-focus input[type=file]',{name:'private-ads.tsv',mimeType:'text/tab-separated-values',
      buffer:Buffer.from('Keyword\tVolume\nword 2\t8181723\nword 1\t0')});
    await p.locator('[data-import-status]').filter({hasText:'已匹配 2'}).waitFor();
    await p.click('[data-sort=volume]');
    assert.deepEqual((await names()).slice(0,2),['word 2','word 1']);
    assert.deepEqual((await p.locator('.wf-amount').allTextContents()).slice(0,3),['8,181,723','0','未知']);
    // 第二份文件只覆盖一个预置词。遗漏的预置词和上一份导入的词都应为未知。
    await p.setInputFiles('#word-focus input[type=file]',{name:'private-ads-2.tsv',mimeType:'text/tab-separated-values',
      buffer:Buffer.from('Keyword\tVolume\nimage to video\t8181724')});
    await p.locator('[data-import-status]').filter({hasText:'已匹配 1'}).waitFor();
    const assertImported=async()=>{
      assert.equal(await amount(p,'image to video'),'8,181,724');
      assert.equal(await amount(p,'ai image generator'),'未知');
      await p.selectOption('[data-focus=band]','known');
      assert.deepEqual(await names(),['image to video']);
      await p.selectOption('[data-focus=band]','all');
    };
    await assertImported();
    const refresh=p.waitForResponse(r=>r.url().endsWith('/words/list'));
    await p.click('#refresh');
    await refresh;
    await p.waitForFunction(()=>!document.querySelector('#refresh').disabled);
    await assertImported();
    assert.doesNotMatch(await p.evaluate(()=>JSON.stringify([localStorage,sessionStorage])),/818172[34]|private-ads/);
    const another=await p.context().newPage();
    await another.goto(origin+'/app/words');
    await another.getByText('共 103 个词').waitFor({timeout:4000});
    await assertSeed(another);
    await another.close();
    await p.reload();
    await p.getByText('共 103 个词').waitFor();
    await assertSeed(p);
    assert.doesNotMatch(JSON.stringify(requests),/818172[34]|private-ads/);
    assert.deepEqual(errors,[]);
    console.log('PASS web library, Trends dates, numeric filters, weekly vs local growth, patterns, pagination, history, today, bidirectional marks, search, escaping');
  } finally {
    server.stdin.end();
    await browser?.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
