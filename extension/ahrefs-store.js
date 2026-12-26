// Ahrefs 每批链接与进度一起落盘；与关键词断点分库保存。
const AhrefsStore = (() => {
  let opening;
  function db() {
    return opening ||= new Promise((resolve, reject) => {
      const r = indexedDB.open('keyword-site-radar-ahrefs', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('jobs', { keyPath: 'key' }); r.result.createObjectStore('links', { keyPath: 'id' }); };
      r.onsuccess = () => resolve(r.result); r.onerror = () => { opening = null; reject(r.error); };
    });
  }
  async function transaction(write, work) {
    return new Promise((resolve, reject) => {
      db().then(database => {
        const tx = database.transaction(['jobs', 'links'], write ? 'readwrite' : 'readonly', write ? { durability: 'strict' } : {});
        let value, error;
        tx.oncomplete = () => resolve(value); tx.onerror = tx.onabort = () => reject(error || tx.error || new Error('Ahrefs 记录读写失败'));
        work(tx, v => { value = v; }, message => { error = new Error(message); tx.abort(); });
      }, reject);
    });
  }
  function save(meta, rows = [], create = false, previousRunId = meta.runId, issue = null) {
    let completedKeywords = false;
    return transaction(true, (tx, set, fail) => {
      const jobs = tx.objectStore('jobs'), r = jobs.get(meta.key);
      r.onsuccess = () => {
        const old = r.result;
        if (!create && (!old || old.runId !== previousRunId || old.revision !== meta.revision)) return fail('进度已被另一窗口更新，请重开侧栏后继续');
        const count = old?.count || 0, next = { ...meta, count: count + rows.length, revision: (old?.revision || 0) + 1, updatedAt: Date.now() };
        // 域名完成标记与链接同事务保存，阻止跨页重叠后误报全量完成。
        const persist = () => {
          const finishing = old && meta.completedDomains === old.completedDomains + 1;
          const write = () => {
            completedKeywords = meta.kind === 'keywords' && meta.status === 'done' && old?.status !== 'done';
            if (issue) {
              if (!finishing || issue.domain !== meta.lastDomain || old.domainCount) return fail('异常断点不完整，已暂停');
              jobs.add({ ...issue, key: [meta.key, 'issue', issue.domain] });
              next.issueCount = (old.issueCount || 0) + 1;
              next.missingExpected = (old.missingExpected || 0) + issue.expected;
            }
            if (meta.kind === 'keywords') for (const row of rows) {
              const unique = jobs.add({ key: [meta.key, 'keyword', row.identity] });
              unique.onerror = () => fail('关键词跨页重复，已暂停以避免漏行');
            }
            rows.forEach((row, i) => tx.objectStore('links').put({ ...row, id: [meta.key, count + i] }));
            jobs.put({ ...next, domainGuardReady: true }); set({ ...next, domainGuardReady: true });
          };
          if (!finishing) return write();
          const key = [meta.key, 'domain', meta.lastDomain], check = jobs.get(key);
          check.onsuccess = () => {
            if (check.result) return fail('引用域名跨页重复，已暂停以避免漏行');
            jobs.add({ key, domain: meta.lastDomain }); write();
          };
        };
        if (old && !old.domainGuardReady) {
          // 旧版已采数据保留；只补齐完成标记，不重写链接或游标。
          const completedCount = count - (old.domainCount || 0);
          const cursor = tx.objectStore('links').openCursor(IDBKeyRange.bound([meta.key, 0], [meta.key, Math.max(0, completedCount - 1)]));
          cursor.onsuccess = () => {
            const c = cursor.result;
            if (c && completedCount) { jobs.put({ key: [meta.key, 'domain', c.value.domain], domain: c.value.domain }); c.continue(); }
            else {
              for (const d of JSON.parse(old.signature || '[]').slice(0, old.index || 0)) jobs.put({ key: [meta.key, 'domain', d.domain], domain: d.domain });
              persist();
            }
          };
        } else persist();
      };
    }).then(saved => {
      if (completedKeywords) window.dispatchEvent(new Event('competitor-data'));
      return saved;
    });
  }
  function keywordSnapshots() {
    return transaction(false, (tx, set) => {
      // 报表的键是字符串；逐词去重标记的键是数组，不需要逐条遍历。
      const r = tx.objectStore('jobs').getAll(IDBKeyRange.bound('', [], false, true));
      r.onsuccess = () => set(r.result.filter(job => job.kind === 'keywords' && job.status === 'done'));
    });
  }
  function latest(ctx, completeOnly = false) {
    return transaction(false, (tx, set) => {
      let latest = null; const r = tx.objectStore('jobs').openCursor();
      r.onsuccess = () => { const c = r.result; if (!c) return set(latest); const j = c.value; if (j.ctx === ctx && (!completeOnly || j.status === 'done') && (!latest || j.updatedAt > latest.updatedAt)) latest = j; c.continue(); };
    });
  }
  function read(meta, offset, limit = 200) {
    return transaction(false, (tx, set, fail) => {
      const r = tx.objectStore('jobs').get(meta.key);
      r.onsuccess = () => {
        if (!r.result || r.result.revision !== meta.revision || r.result.runId !== meta.runId) return fail('采集结果已更新，请重新导出');
        const rows = tx.objectStore('links').getAll(IDBKeyRange.bound([meta.key, offset], [meta.key, offset + limit - 1]));
        rows.onsuccess = () => set(rows.result);
      };
    });
  }
  function completed(meta, domain) {
    return transaction(false, (tx, set) => {
      const r = tx.objectStore('jobs').get([meta.key, 'domain', domain]); r.onsuccess = () => set(!!r.result);
    });
  }
  function readIssues(meta, offset = 0, limit = 200) {
    return transaction(false, (tx, set, fail) => {
      const jobs = tx.objectStore('jobs'), r = jobs.get(meta.key);
      r.onsuccess = () => {
        if (!r.result || r.result.revision !== meta.revision || r.result.runId !== meta.runId) return fail('采集结果已更新，请重新导出');
        const result = [], q = jobs.openCursor(IDBKeyRange.bound([meta.key, 'issue'], [meta.key, 'issue', '\uffff']));
        q.onsuccess = () => {
          const c = q.result;
          if (!c || result.length === limit) return set(result);
          if (offset) { const skip = offset; offset = 0; c.advance(skip); return; }
          result.push(c.value); c.continue();
        };
      };
    });
  }
  const claim = meta => save({ ...meta, runId: crypto.randomUUID(), status: 'running' }, [], false, meta.runId);
  return { save, latest, read, readIssues, claim, completed, keywordSnapshots };
})();
