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
    const p=await browser.newPage();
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
    await p.click('[data-sort=growth]');
    assert.equal(await first.innerText(),'word 2');
    await p.click('[data-key=today]');
    assert.equal(await p.locator('tbody tr').count(),1);
    await p.click('summary');
    assert.match(await p.locator('details').innerText(), /0\.01×/);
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
    assert.deepEqual(errors,[]);
    console.log('PASS web library, growth, pagination, history, today, bidirectional marks, search, escaping');
  } finally {
    server.stdin.end();
    await browser?.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
