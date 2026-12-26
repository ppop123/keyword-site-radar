// 完整页与断点同一事务提交；全量结果只按窗口读取，侧边栏不保留整张表。
const CollectionStore = (() => {
  let opening;
  const range = (key) => IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
  const words = (key) => IDBKeyRange.bound([key], [key, []]);
  const empty = () => ({ count: 0, zero: 0, zeroRed: 0 });
  // 与已保存的全量统计保持一致，避免恢复旧记录后筛选条数与分页总数不同。
  const isHot = (x) => x.trafficType !== 'paid' && x.ratio > 5 && /^\s*(?:0(?:\.0+)?|[-–—]?)\s*$/.test(x.kd);
  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const req = indexedDB.open('keyword-site-radar-collections', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
        const rows = db.createObjectStore('rows', { keyPath: 'id' });
        rows.createIndex('keyword', ['key', 'kw']);
        db.createObjectStore('baseline', { keyPath: 'id' }).createIndex('job', 'key');
        db.createObjectStore('gone', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { opening = null; reject(req.error); };
    });
    return opening;
  }
  function transaction(db, stores, write, work) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, write ? 'readwrite' : 'readonly', write ? { durability: 'strict' } : {});
      let result, failure;
      const set = (v) => { result = v; };
      const fail = (message) => { failure = new Error(message); tx.abort(); };
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(failure || tx.error || new Error('本地采集数据读写失败'));
      work(tx, set, fail);
    });
  }
  const check = (meta, runId, fail) => {
    if (!meta || (runId && meta.runId !== runId)) { fail('该采集任务已被另一窗口接管，请重新打开侧边栏恢复最新进度'); return false; }
    return true;
  };
  function putRows(tx, meta, page, summary) {
    for (const x of page.items) {
      const rank = (page.cur - 1) * meta.pageSize + x.i + 1;
      tx.objectStore('rows').put({ ...x, key: meta.key, id: [meta.key, rank], rank, page: page.cur });
      summary.count++;
      if (isHot(x)) { summary.zero++; if (x.red) summary.zeroRed++; }
    }
  }
  async function save(meta, page = null, reset = false, previousRunId = meta.runId, expectedReset) {
    return transaction(await open(), ['jobs', 'pages', 'rows', 'baseline', 'gone'], true, (tx, set, fail) => {
      const jobs = tx.objectStore('jobs'), req = jobs.get(meta.key);
      req.onsuccess = () => {
        const old = req.result;
        if (reset === true && expectedReset !== undefined &&
          (expectedReset === null ? !!old : !old || old.runId !== expectedReset.runId ||
            old.lastPage !== expectedReset.lastPage || old.updatedAt !== expectedReset.updatedAt)) {
          return fail('断点已更新，请刷新后重试');
        }
        if (!reset && old?.runId && old.runId !== previousRunId) return fail('该采集任务已被另一窗口接管，请重新打开侧边栏恢复最新进度');
        // 接管时还要比较游标：同一令牌可能已由原窗口多提交了几页。
        if (!reset && old && meta.runId !== previousRunId && old.lastPage !== meta.lastPage) {
          return fail('采集进度已更新，请重新打开侧边栏读取最新断点后继续');
        }
        const next = { ...old, ...meta, updatedAt: Date.now() };
        if (reset) {
          for (const name of ['pages', 'rows', 'gone']) tx.objectStore(name).delete(range(meta.key));
          const stale = tx.objectStore('baseline').index('job').openCursor(IDBKeyRange.only(meta.key));
          stale.onsuccess = () => { const c = stale.result; if (c) { c.delete(); c.continue(); } };
          next.summary = empty(); next.diskVersion = 2; next.diff = null;
        }
        if (page) {
          if (!reset && old && page.cur !== old.lastPage + 1) return fail('采集断点不连续，已停止以保留原有数据');
          tx.objectStore('pages').put({ id: [meta.key, page.cur], scan: page });
          if (meta.scope === 'all') {
            next.summary = { ...(next.summary || empty()) };
            putRows(tx, next, page, next.summary);
            next.diff = null;
          }
        }
        jobs.put(next); set(next);
      };
    });
  }
  // 旧版本断点逐页建立索引，迁移与版本标记原子提交，不把全部页读入 JS。
  async function migrate(meta) {
    if (meta.scope !== 'all' || meta.diskVersion === 2) return meta;
    return transaction(await open(), ['jobs', 'pages', 'rows'], true, (tx, set, fail) => {
      const req = tx.objectStore('jobs').get(meta.key);
      req.onsuccess = () => {
        const current = req.result;
        if (!check(current, meta.runId, fail)) return;
        if (current.diskVersion === 2) return set(current);
        tx.objectStore('rows').delete(range(meta.key));
        const summary = empty(); let last = 0;
        const cursor = tx.objectStore('pages').openCursor(range(meta.key));
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (c) {
            if (c.value.scan.cur !== last + 1) return fail('采集断点不连续，请重新收集');
            putRows(tx, current, c.value.scan, summary); last++; c.continue();
          } else {
            if (last !== current.lastPage) return fail('采集断点与已保存页面不一致');
            const next = { ...current, summary, diskVersion: 2 };
            tx.objectStore('jobs').put(next); set(next);
          }
        };
      };
    });
  }
  async function latest(kind, ctx, scope = null, url = null) {
    // 元数据与热词页属于同一个只读快照，不能在两次事务之间混入另一轮任务。
    const saved = await transaction(await open(), ['jobs', 'pages'], false, (tx, set) => {
      const r = tx.objectStore('jobs').getAll();
      r.onsuccess = () => {
        const eligible = r.result.filter(x => x.kind === kind && (!scope || x.scope === scope) &&
          (x.ctx === ctx || (url && x.scope === 'all' && x.recovery && x.url === url)));
        const meta = eligible.sort((a, b) => Number(b.ctx === ctx) - Number(a.ctx === ctx) || b.updatedAt - a.updatedAt)[0];
        if (!meta) return set(null);
        if (meta.scope === 'all') return set({ meta, pages: [] });
        const pages = tx.objectStore('pages').getAll(range(meta.key));
        pages.onsuccess = () => set({ meta, pages: pages.result.map(x => x.scan) });
      };
    });
    if (!saved) return null;
    return { meta: await migrate(saved.meta), pages: saved.pages };
  }
  async function readPage(key, cur, runId) {
    return transaction(await open(), ['jobs', 'pages'], false, (tx, set, fail) => {
      const r = tx.objectStore('jobs').get(key);
      r.onsuccess = () => { if (!check(r.result, runId, fail)) return; const p = tx.objectStore('pages').get([key, cur]); p.onsuccess = () => set(p.result?.scan); };
    });
  }
  async function windowRows(key, { offset = 0, limit = 200, hot = false, first = false, gone = false, runId, lastPage, baseId } = {}) {
    return transaction(await open(), ['jobs', gone ? 'gone' : 'rows'], false, (tx, set, fail) => {
      const r = tx.objectStore('jobs').get(key);
      r.onsuccess = () => {
        const meta = r.result;
        if (!check(meta, runId, fail)) return;
        if (lastPage != null && meta.lastPage !== lastPage) return fail('采集结果已变化，请重新导出');
        if (baseId != null && meta.diff?.baseId !== baseId) return fail('对比结果已变化，请重新读取');
        const items = []; let skipped = 0;
        const req = tx.objectStore(gone ? 'gone' : 'rows').openCursor(range(key));
        req.onsuccess = () => {
          const c = req.result;
          if (!c || items.length >= limit) return set({ items, meta });
          if (!hot && !first && offset && !skipped) { skipped = offset; c.advance(offset); return; }
          const x = c.value;
          if ((!hot || isHot(x)) && (!first || x.first)) { if (skipped++ >= offset) items.push(x); }
          c.continue();
        };
      };
    });
  }
  async function compare(key, runId, baseId, fetchBatch) {
    const db = await open(), cacheKey = key + crypto.randomUUID();
    try {
      // 先完整缓存基线，再写对比标记；下载中断不会留下半份可见的对比结果。
      await transaction(db, ['jobs', 'baseline'], true, (tx, set, fail) => {
        const r = tx.objectStore('jobs').get(key);
        r.onsuccess = () => { if (check(r.result, runId, fail)) {
            tx.objectStore('jobs').put({ ...r.result, diff: null, compareToken: cacheKey });
            const stale = tx.objectStore('baseline').index('job').openCursor(IDBKeyRange.only(key));
            stale.onsuccess = () => { const c = stale.result; if (c) { c.delete(); c.continue(); } };
          } };
      });
      for (let offset = 0; ; offset += 500) {
        const batch = await fetchBatch(offset, 500);
        if (!Array.isArray(batch.items) || !Number.isInteger(batch.total)) throw new Error('本机服务需要重启以支持分批读取快照');
        await transaction(db, ['jobs', 'baseline'], true, (tx, set, fail) => {
          const r = tx.objectStore('jobs').get(key);
          r.onsuccess = () => {
            if (!check(r.result, runId, fail)) return;
            if (r.result.compareToken !== cacheKey) return fail('历史对比已被另一窗口接管，请重新选择对比查询');
            batch.items.forEach((x, i) => { if (x.pass) tx.objectStore('baseline').put({ ...x, key, id: [cacheKey, x.kw], order: Number.isInteger(x.rank) && x.rank > 0 ? x.rank : offset + i + 1 }); });
          };
        });
        if (offset + batch.items.length >= batch.total) break;
        if (!batch.items.length) throw new Error('快照分页不完整');
      }
      return await transaction(db, ['jobs', 'rows', 'baseline', 'gone'], true, (tx, set, fail) => {
        const r = tx.objectStore('jobs').get(key);
        r.onsuccess = () => {
          const meta = r.result;
          if (!check(meta, runId, fail)) return;
          if (meta.compareToken !== cacheKey) return fail('历史对比已被另一窗口接管，请重新选择对比查询');
          const diff = { baseId, first: 0, zero: 0, gone: 0 };
          tx.objectStore('gone').delete(range(key));
          const row = tx.objectStore('rows').openCursor(range(key));
          row.onsuccess = () => {
            const c = row.result;
            if (!c) {
              const base = tx.objectStore('baseline').openCursor(words(cacheKey));
              base.onsuccess = () => {
                const b = base.result;
                if (!b) { tx.objectStore('jobs').put({ ...meta, diff }); set(diff); return; }
                const exists = tx.objectStore('rows').index('keyword').getKey([key, b.value.kw]);
                exists.onsuccess = () => {
                  if (!exists.result && b.value.rank <= (meta.summary?.count || 0)) {
                    diff.gone++; tx.objectStore('gone').put({ ...b.value, id: [key, b.value.order] });
                  }
                  b.continue();
                };
              };
              return;
            }
            const base = tx.objectStore('baseline').get([cacheKey, c.value.kw]);
            base.onsuccess = () => {
              const x = { ...c.value, first: !base.result, baseOrder: base.result?.order };
              if (x.first) { diff.first++; if (isHot(x)) diff.zero++; }
              c.update(x); c.continue();
            };
          };
        };
      });
    } finally {
      await transaction(db, ['baseline'], true, tx => tx.objectStore('baseline').delete(words(cacheKey)));
    }
  }
  return { isHot, save, latest, readPage, window: windowRows, compare };
})();
