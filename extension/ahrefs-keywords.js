// 页面加载时可能短暂显示零条，等同一空表稳定后再确认。
async function waitForAhrefsTable(scan) {
  const end = Date.now() + 30000; let emptySince = 0, emptyKey = '';
  do {
    const value = await scan();
    if (value && !value.empty) return value;
    if (value?.empty) {
      const key = JSON.stringify([value.url, value.detailUrl, value.total]);
      if (key !== emptyKey) { emptyKey = key; emptySince = Date.now(); }
      if (Date.now() - emptySince >= 3000) return value;
    } else { emptyKey = ''; emptySince = 0; }
    await new Promise(resolve=>setTimeout(resolve,250));
  } while (Date.now() < end);
  throw new Error('等待 Ahrefs 表格超时，进度已保留');
}

// 手动采集与竞对补采共用整表校验。提交前逐页回读，防止中途换表或同页重排。
async function collectAhrefsKeywords(meta, resume, readPage, commit) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
  const digest = async rows => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(rows))))].map(b => b.toString(16).padStart(2, '0')).join('');
  const verifyPages = async () => {
    for (const check of meta.pageChecks || []) {
      const p = await readPage(check.offset);
      if (await digest(p.items) !== check.digest) throw new Error('已保存关键词页内容变化，请重新采集');
    }
  };
  if (resume) await verifyPages();
  while (meta.total === null || meta.count < meta.total) {
    const offset = meta.offset, p = await readPage(offset), limit = +new URL(meta.sourceUrl).searchParams.get('limit') || 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || p.items.length !== Math.min(limit, p.total - offset)) throw new Error('关键词分页条数不完整，进度已保留');
    const rows = p.items.map(r => ({ ...r, sourceReport: p.url }));
    meta = await commit({ total: p.total, columns: p.columns, pagesDone: meta.pagesDone + 1, offset: offset + limit,
      pageChecks: [...(meta.pageChecks || []), { offset, digest: await digest(p.items) }], status: 'running' }, rows);
    await sleep(300);
  }
  await verifyPages();
}
