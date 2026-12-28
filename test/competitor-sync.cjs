'use strict';
// 在内存里替代本机服务和 Ahrefs 采集，不打开浏览器或读写用户数据。
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname,'../extension/competitor-sync.js'),'utf8');
const report = (id,keyword='search') => ({id,domain:id+'.example',rows:[{keyword,position:1}]});
function setup(reports, failure='') {
  const signals=[], sent=[], known=['existing'];
  let states=0;
  const api=vm.runInNewContext(source+'\nCompetitorSync',{
    TextEncoder, chrome:{runtime:{getManifest:()=>({host_permissions:['http://127.0.0.1:1234/*']})}},
    BroadcastChannel:class {postMessage(value){signals.push(value)}},
    navigator:{locks:{request:(name,run)=>{assert.equal(name,'competitor-sync');return run()}}},
    CompetitorAhrefs:{collect:async ids=>{
      if (failure==='collect') throw Error('本机采集记录读取失败');
      return {reports:reports.filter(r=>!ids.includes(r.id)),warnings:['原始提醒'],repairs:[{domain:'retry.com'}]};
    }},
    RadarLocal:{request:async(url,opt)=>{
      assert.equal(opt.method,'POST');
      if(url.endsWith('/state')){
        if (++states===1 && failure==='initial' || states>1 && failure==='refresh') throw Error('状态读取失败');
        return {ok:true,json:async()=>({known:[...known],sites:['saved']})};
      }
      assert.ok(url.endsWith('/import'));
      const items=JSON.parse(opt.body).reports, ids=items.map(r=>r.id);
      sent.push({ids,size:Buffer.byteLength(opt.body)});
      if (failure==='offline' || (failure==='disconnect' && sent.length===3)) throw Error('服务离线');
      if (failure==='413') return {ok:false,status:413};
      if (ids.includes('bad')) return {ok:true,json:async()=>({error:'日期无效'})};
      known.push(...ids);
      return {ok:true,json:async()=>({ok:true})};
    }}
  });
  return {api,signals,sent};
}
(async()=>{
  // UTF-8 字节数大于字符数，不能用字符串长度估算请求。每份表在请求间保持完整。
  const wide='词'.repeat(2_700_000), huge=report('huge',wide+wide);
  const batched=setup([report('a',wide),huge,report('b',wide),report('c')]);
  const result=await batched.api.sync();
  assert.equal(result.repairs[0].domain,'retry.com');
  assert.deepEqual(batched.sent.map(x=>x.ids),[['a'],['b','c']]);
  assert.ok(batched.sent.every(x=>x.size<16_000_000));
  assert.deepEqual(result.data.known,['existing','a','b','c']);
  assert.equal(batched.api.fits(huge),false);
  assert.equal(batched.api.fits(report('fit',wide)),true);
  assert.deepEqual([...result.oversized],['huge']);
  assert.match(result.warnings.join(' '),/原始提醒.*huge\.example.*16 MB/);
  assert.deepEqual(batched.signals,['update']);
  await batched.api.sync();
  assert.equal(batched.sent.length,2);
  assert.equal(batched.signals.length,1);
  await assert.rejects(batched.api.call('import',{reports:[huge]}),/16 MB.*分批/);
  assert.equal(batched.sent.length,2);
  const mixed=setup([report('one'),report('bad'),report('two')]);
  const partial=await mixed.api.sync();
  assert.deepEqual(partial.data.known,['existing','one','two']);
  assert.match(partial.warnings.join(' '),/bad\.example.*日期无效/);
  assert.ok(mixed.sent.length<=5);
  assert.deepEqual(mixed.signals,['update']);
  const disconnected=setup([report('one'),report('bad')],'disconnect');
  const saved=await disconnected.api.sync();
  assert.deepEqual(saved.data.known,['existing','one']);
  assert.equal(disconnected.sent.length,3);
  assert.deepEqual(disconnected.signals,['update']);
  assert.match(saved.warnings.join(' '),/服务离线/);
  for (const [failure,message] of [['collect','本机采集记录读取失败'],['offline','服务离线'],['refresh','状态读取失败'],['413','16 MB']]){
    const {api,signals,sent}=setup([report('ok')],failure);
    const {data,warnings,repairs}=await api.sync();
    assert.equal(repairs===null,failure==='collect');
    assert.deepEqual(data.known,['existing']);
    assert.deepEqual(data.sites,['saved']);
    assert.ok(warnings.join(' ').includes(message),failure);
    assert.equal(sent.length,failure==='collect'?0:1);
    assert.equal(signals.length,failure==='refresh'?1:0);
  }
  await assert.rejects(setup([],'initial').api.sync(),/状态读取失败/);
  const manual=setup([]);
  await manual.api.call('import',{reports:[report('small')]});
  assert.deepEqual(manual.signals,['update']);
  console.log('competitor-sync OK');
})().catch(e=>{console.error(e);process.exitCode=1});
