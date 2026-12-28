// 本地导入同一市场的月搜索量，只按原词匹配。表头可以有别名，词本身只去首尾空白、转小写。
(() => {
  const normalize = s => s.trim().toLowerCase();
  const keyword = /^(?:keyword|keywords|search term|关键词|关键字|搜索词)$/;
  const volume = /^(?:volume|search volume|monthly search volume|(?:(?:avg\.?|average) )?monthly searches|月搜索量|搜索量|月均搜索量|平均每月搜索量|每月平均搜索量)$/;
  const fail = (line, message) => { throw Error('第 '+line+' 行：'+message); };

  function checkRow({cells,line}, size, count) {
    if (count > 50000) fail(line,'单次最多导入 50000 行。');
    if (cells.length !== size)
      fail(line,'列数或分隔符与表头不一致，请用双引号包住含逗号的数字。');
  }

  // 先跳过 Ads 导出的标题和日期，确定表头后始终使用相同分隔符。
  function parse(text, allowedKeywords) {
    const max = 5 * 1024 * 1024;
    if (typeof text !== 'string') throw Error('请提供 CSV 或 TSV 文本。');
    if (text.length > max || (text.length > max / 3 && new TextEncoder().encode(text).length > max))
      throw Error('文件过大，请拆分为不超过 5 MB 的文件。');
    if (/[\0\uFFFD]/.test(text)) throw Error('请使用 UTF-8 编码的 CSV 或 TSV 文件。');
    const allowed = new Set(Array.from(allowedKeywords, normalize));
    const rows = new Map();
    let skipped = 0, count = 0;
    const header = findHeader(text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'));
    for (const row of header.data()) {
      checkRow(row, header.size, ++count);
      const {cells, line} = row;
      const kw = normalize(cells[header.k]), raw = cells[header.v];
      if (!raw || !kw || !allowed.has(kw)) { skipped++; continue; }
      const n = Number(raw.replaceAll(',',''));
      if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(raw) || !Number.isSafeInteger(n))
        fail(line,'月搜索量须为非负整数，范围值、缩写或未知值请留空。');
      if (rows.has(kw)) {
        if (rows.get(kw) !== n) fail(line,'同一关键词的月搜索量有冲突，请先核对市场和统计时间。');
        skipped++;
      } else rows.set(kw,n);
    }
    return {rows:[...rows], skipped};
  }

  // 仅在多种分隔符都识别出表头时核对数据行宽度。逐行验证，不缓存整份表格。
  function resolveDelimiter(matches) {
    if (matches.length === 1) return matches[0];
    let invalid;
    const valid = matches.filter(header => {
      let count = 0;
      try {
        for (const row of header.data()) checkRow(row, header.size, ++count);
        return true;
      } catch (error) {
        invalid ??= error;
        return false;
      }
    });
    if (!valid.length) throw invalid;
    if (valid.length > 1) fail(valid[0].line,'表头分隔符不明确，请只保留一种分隔符。');
    return valid[0];
  }

  // 以首个同时含两种列名的表头为准，保留数据行的起点和原始行号。
  function findHeader(text) {
    const preamble = /^sep=([,;\t])\n/i.exec(text);
    const matches = [];
    let invalid;
    for (const separator of preamble ? [preamble[1]] : [',','\t',';']) {
      try {
        for (const {cells,line,next,nextLine} of records(text, separator, preamble?.[0].length, preamble ? 2 : 1)) {
          if (line > 12 || (matches.length && line > matches[0].line)) break;
          const labels = cells.map(s => normalize(s).replace(/[\s_]+/g,' '));
          const k = labels.findIndex(s => keyword.test(s));
          const v = labels.findIndex(s => volume.test(s));
          if (k < 0 || v < 0) continue;
          if (matches.length && line < matches[0].line) matches.length = 0;
          matches.push({k,v,line,data:() => records(text, separator, next, nextLine),size:cells.length,
            duplicate:labels.filter(s => keyword.test(s) || volume.test(s)).length > 2});
          break;
        }
      } catch (error) {
        // 用错分隔符也会让合法引号报错，所有候选均失败时保留原始错误。
        invalid ??= error;
      }
    }
    if (!matches.length) throw invalid || Error('请在前 12 行保留表头，包含关键词（Keyword）和月搜索量（Volume 或 Avg. monthly searches）。');
    const unique = matches.filter(header => !header.duplicate);
    if (!unique.length) fail(matches[0].line,'表头有重复列，请只保留一列关键词和一列月搜索量。');
    return resolveDelimiter(unique);
  }

  // 逐行处理 CSV 的转义双引号与字段内换行。
  function* records(text, separator, start = 0, line = 1) {
    let cells = [], field = '', quoted = false, closed = false;
    let first = line;
    for (let i = start; i <= text.length; i++) {
      const ch = text[i] ?? '\n';
      if (quoted) {
        if (ch === '"' && text[i+1] === '"') { field += '"'; i++; }
        else if (ch === '"') { quoted = false; closed = true; }
        else { field += ch; if (ch === '\n') line++; }
      } else if (ch === '\n' || ch === separator) {
        if (cells.length >= 256) fail(first,'单次最多导入 256 列。');
        cells.push(field.trim());
        field = ''; closed = false;
        if (ch === '\n') {
          if (cells.some(Boolean)) yield {cells, line:first, next:i+1, nextLine:line+1};
          cells = []; first = ++line;
        }
      } else if (closed) {
        if (!/\s/.test(ch)) fail(first,'引号后有多余字符。');
      } else if (ch === '"') {
        if (field.trim()) fail(first,'字段内的引号需要转义。');
        quoted = true;
      } else field += ch;
    }
    if (quoted) fail(first,'双引号未闭合。');
  }

  const api = {parse};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.WordVolumeImport = api;
})();
