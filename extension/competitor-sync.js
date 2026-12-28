/* global RadarLocal, CompetitorAhrefs */
const CompetitorSync = (() => {
  const base = chrome.runtime.getManifest().host_permissions.find(x => x.startsWith('http://127.0.0.1:')).slice(0,-2);
  const changes = new BroadcastChannel('competitors-updated');
  const limit = 16_000_000; // 与本机服务的请求体上限一致，按 UTF-8 字节数计
  const tooLarge = '转换后的报表超过 16 MB，请按站点分批导入。';
  const encoder = new TextEncoder();
  class RejectedReport extends Error {}

  async function send(op, body) {
    const r = await RadarLocal.request(base+'/competitor/'+op, {
      method:'POST', headers:{'Content-Type':'application/json','X-Page-Helper':'1'}, body
    });
    if (r.status===413) throw new RejectedReport(tooLarge);
    if (!r.ok) throw Error('竞对服务出错，HTTP '+r.status);
    const result = await r.json();
    if (result.error) throw new RejectedReport(result.error);
    return result;
  }
  async function call(op, body={}) {
    const json=JSON.stringify(body);
    if (op==='import' && encoder.encode(json).length>limit) throw Error(tooLarge);
    const result=await send(op,json);
    if (op!=='state') changes.postMessage('update');
    return result;
  }

  // 只在服务明确拒绝整批数据时拆分，单份报表绝不拆行。网络错误不重发。
  async function importBatch(items, progress) {
    try {
      await send('import','{"reports":['+items.map(x=>x.json).join(',')+']}');
      progress.changed=true;
    } catch (e) {
      if (!(e instanceof RejectedReport)) throw e;
      if (items.length===1) {
        progress.warnings.push(items[0].domain+' 的 Ahrefs 报表未导入。'+e.message);
        return;
      }
      const mid=Math.floor(items.length/2);
      await importBatch(items.slice(0,mid),progress);
      await importBatch(items.slice(mid),progress);
    }
  }

  const fits=report=>encoder.encode(JSON.stringify({reports:[report]})).length<=limit;
  function* batches(reports,warnings,oversized) {
    const envelope='{"reports":[]}'.length;
    let items=[], size=envelope;
    for (const report of reports) {
      const json=JSON.stringify(report);
      const bytes=encoder.encode(json).length;
      if (envelope+bytes>limit) {
        oversized.push(report.id);
        warnings.push(report.domain+' 的 Ahrefs 报表超过 16 MB，请缩小采集范围后重新采集。');
        continue;
      }
      if (items.length && size+1+bytes>limit) {
        yield items;
        items=[];
        size=envelope;
      }
      size+=bytes+(items.length?1:0);
      items.push({domain:report.domain,json});
    }
    if (items.length) yield items;
  }

  async function sync() {
    return navigator.locks.request('competitor-sync',async ()=>{
      let data=await call('state');
      const warnings=[],oversized=[];
      let repairs=null;
      const progress={changed:false,warnings};
      try {
        const batch=await CompetitorAhrefs.collect(data.known);
        warnings.push(...batch.warnings);
        repairs=batch.repairs;
        for (const items of batches(batch.reports,warnings,oversized)) await importBatch(items,progress);
      } catch (e) {
        warnings.push('Ahrefs 同步未完成。'+e.message);
      }
      if (progress.changed) {
        changes.postMessage('update');
        try { data=await call('state'); }
        catch (e) { warnings.push('报表已导入，暂时显示同步前的数据。'+e.message); }
      }
      return {data,warnings,repairs,oversized};
    });
  }
  return {call,sync,changes,fits};
})();
