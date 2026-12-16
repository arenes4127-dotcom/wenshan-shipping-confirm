// 儲位異動：庫存數量＋人工備註回寫「文山地圖」重要訊息備註、異動紀錄；儲位層數帶「上／下」也認得
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/loc_change_harness.js /tmp/CodeRun.js
// 「文山地圖」在這裡是假的（記憶體裡的表格），不會碰到真的試算表。
const fs = require('fs'), vm = require('vm');

function makeSheet(name, rows){
  const sh = { _name: name, _rows: rows.map(r => r.slice()),
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getRange(r, c, nr, nc){
      if(typeof r === 'string'){ const m = /^(\d+):(\d+)$/.exec(r); const api = {_rowSpec: +m[1], _rowTo: +m[2]}; return api; }
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const api = {
        getValues(){ sh._reads = (sh._reads || 0) + 1; const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = []; for(let j = 0; j < nc; j++) t.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]); o.push(t); } return o; },
        setValues(v){ sh._writes = (sh._writes || 0) + 1; for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]); const row = sh._rows[r - 1 + i]; for(let j = 0; j < v[i].length; j++) row[c - 1 + j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); }, getValue(){ return api.getValues()[0][0]; },
        setNumberFormat(){ return api; }, clearFormat(){ return api; }, setNote(){ return api; }, setFontWeight(){ return api; },
      };
      return api;
    },
    appendRow(v){ this._rows.push(v.slice()); },
    // Apps Script moveRows：把 rowSpec 那一列搬到「搬之前的第 dest 列」前面
    // 一次可以搬一整段（from:to），跟 Apps Script 一樣
    moveRows(spec, dest){ const from = spec._rowSpec, to = spec._rowTo || from; const blk = this._rows.splice(from - 1, to - from + 1); this._rows.splice(dest - 1, 0, ...blk); this._moves = (this._moves || 0) + 1; },
    insertRowsAfter(after, n){ const add = []; for(let i = 0; i < n; i++) add.push([]); this._rows.splice(after, 0, ...add); },
    deleteRows(start, n){ this._rows.splice(start - 1, n); },
    setFrozenRows(){},
  };
  return sh;
}
const CACHE = {};
const SHEETS = {}, MAP = {};
const BACKEND = { getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS), insertSheet: n => (SHEETS[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei' };
const LOCMAP = { getSheetByName: n => MAP[n] || null, getSheets: () => Object.values(MAP), insertSheet: n => (MAP[n] = makeSheet(n, [])) };
const LOCKN = {script: 0, doc: 0};
const sandbox = { console, Logger: {log(){}}, Date,
  Utilities: { formatDate: (d, tz, f) => f === 'yyMMdd' ? '261207' : f === 'yyyy/MM/dd' ? '2026/12/07' : '2026/12/07 10:00:00', sleep(){} },
  CacheService: { getScriptCache: () => ({ get: k => CACHE[k] || null, put: (k, v) => { CACHE[k] = v; }, remove: k => { delete CACHE[k]; }, removeAll: ks => ks.forEach(k => delete CACHE[k]),
    getAll: ks => { const o = {}; ks.forEach(k => { if(CACHE[k] !== undefined) o[k] = CACHE[k]; }); return o; }, putAll: o => Object.assign(CACHE, o) }) },
  LockService: { getScriptLock: () => { LOCKN.script++; return { tryLock: () => true, releaseLock(){} }; },
                 getDocumentLock: () => { LOCKN.doc++; return { tryLock: () => true, releaseLock(){} }; } },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty(){} }) },
  ScriptApp: { getProjectTriggers: () => [] }, ContentService: {}, HtmlService: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => BACKEND, openById: id => id === '1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4' ? LOCMAP : BACKEND, flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {changeLocation, changeLocationBatch, parseLocList_, removeLocFromCell_, mergeLocNote_, buildLocNote_, validateLocBody_, SHEET_LOCLOG, LOCLOG_HEADER, HEADER_LABELS, locIndexCacheClear_, locIndexCacheGet_, locIndex_, getLocMapSheet_, LOCMAP_RECENT_TAB, LOCMAP_RECENT_MAX, locPreNameFill_, LOC_PRE_NAME_MARK, locRecentFlush_, locWithLock_, NO_LOCK_ACTIONS};\n",
  sandbox, {filename: 'Code.gs'});
const X = sandbox.__x;
let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

// 文山倉儲位：A品號 B品名 C儲位 D更新 … L重要訊息備註
const row = (sku, name, loc, note) => { const r = [sku, name, loc, '251110安', '', '', '', '', '', '', '', note || '']; return r; };
function reset(){
  MAP[' 文山倉儲位'] = makeSheet(' 文山倉儲位', [['', '品名', '文山儲位', '更新：', '', '', '', '', '', '', '', '重要訊息 備註'],
    row('2076212T16027I', '美麗諾羊毛中筒襪 珊瑚紅粉', 'B03-4、B05-1下', '有做記號，詢問康哥'),
    row('2076212R6001F', '掛繩 黑灰格', 'B01-2上', '儲位異動：A01-1 → B01-2上（2026/11/01 陳）'),
    row('S3', '襪子', 'C01-1', '')]);
  delete SHEETS[X.SHEET_LOCLOG];
  delete MAP[X.LOCMAP_RECENT_TAB];
  delete CACHE['locRecentQueueV1'];
  X.locIndexCacheClear_();
}
const map = () => MAP[' 文山倉儲位']._rows;
// 列會被搬到最上面，所以一律用品號找列
const bySku = sku => map().find(r => r[0] === sku);
const base = {kind: '揀貨時發現', staffId: 'S09', staffName: '杜振弘'};

console.log('【儲位格式】層後面帶「上／下」');
let p = X.parseLocList_('B03-4、B05-1下');
ck('「B03-4、B05-1下」解析成兩個儲位（以前 B05-1下 被當註記）', JSON.stringify(p.list) === '["B03-4","B05-1下"]' && !p.extra, p);
ck('移除 B05-1下：只拿掉它', X.removeLocFromCell_('B03-4、B05-1下', 'B05-1下') === 'B03-4');

console.log('\n【庫存數量＋人工備註】寫回文山地圖');
reset();
let r = X.changeLocation(Object.assign({sku: '2076212T16027I', toLocation: 'B05-1下', mode: 'replace', qty: 5, note: '外箱破損'}, base));
const L1 = bySku('2076212T16027I');
ck('改儲位成功', r.ok, r);
ck('C 儲位改成 B05-1下、D 更新＝日期＋人名第二個字', L1[2] === 'B05-1下' && L1[3] === '261207振', L1.slice(2, 4));
ck('L 重要訊息備註：系統那段帶數量、人工備註、原本人寫的備註都在', L1[11] === '儲位異動：B03-4、B05-1下 → B05-1下（2026/12/07 杜振弘）數量 5｜外箱破損｜有做記號，詢問康哥', L1[11]);
const log = SHEETS[X.SHEET_LOCLOG]._rows;
ck('儲位異動紀錄：表頭多一欄「庫存數量」', log[0][X.LOCLOG_HEADER.length - 1] === '庫存數量', log[0]);
ck('儲位異動紀錄：數量 5、備註「外箱破損」', log[1][X.LOCLOG_HEADER.indexOf('stockCount')] === 5 && log[1][X.LOCLOG_HEADER.indexOf('note')] === '外箱破損', log[1]);

console.log('\n【再改一次】舊的系統那段被換掉，人工備註不重複');
r = X.changeLocation(Object.assign({sku: '2076212T16027I', toLocation: 'B03-4', mode: 'add', qty: 0, note: '外箱破損'}, base));
ck('新增存放點成功', r.ok && bySku('2076212T16027I')[2] === 'B05-1下、B03-4', [r, bySku('2076212T16027I')[2]]);
ck('L：只剩最新的系統那段（數量 0 也會寫）、外箱破損只有一次、人寫的還在', bySku('2076212T16027I')[11] === '儲位異動：B05-1下 → B05-1下、B03-4（2026/12/07 杜振弘）數量 0｜外箱破損｜有做記號，詢問康哥', bySku('2076212T16027I')[11]);

console.log('\n【沒填數量、沒填備註】跟以前一樣');
r = X.changeLocation(Object.assign({sku: '2076212R6001F', toLocation: 'B01-3', mode: 'replace'}, base));
ck('L：只有系統那段、沒有「數量」字樣；舊的系統那段被換掉', bySku('2076212R6001F')[11] === '儲位異動：B01-2上 → B01-3（2026/12/07 杜振弘）', bySku('2076212R6001F')[11]);
ck('紀錄的庫存數量是空的', SHEETS[X.SHEET_LOCLOG]._rows.slice(-1)[0][X.LOCLOG_HEADER.indexOf('stockCount')] === '');

console.log('\n【擋掉不合理的數量】');
reset();
['-1', '2.5', 'abc'].forEach(function(q){
  const rr = X.changeLocation(Object.assign({sku: 'S3', toLocation: 'C01-2', mode: 'replace', qty: q}, base));
  ck('數量「' + q + '」被擋、地圖沒被改', !rr.ok && /整數/.test(rr.error) && bySku('S3')[2] === 'C01-1', rr);
});
ck('備註裡的「｜」換成「／」，不會被當成分段', X.mergeLocNote_('', '儲位異動：X', 'A｜B') === '儲位異動：X｜A／B');

console.log('\n【批次】一樣帶備註（數量只有單件才送）');
reset();
r = X.changeLocationBatch(Object.assign({skus: ['2076212R6001F', 'S3'], toLocation: 'D02-1', mode: 'replace', note: '整箱移位'}, base));
ck('兩件都成功、L 都有「整箱移位」', r.ok && r.okCount === 2 && bySku('2076212R6001F')[11].indexOf('｜整箱移位') > 0 && bySku('S3')[11].indexOf('｜整箱移位') > 0, [bySku('2076212R6001F')[11], bySku('S3')[11]]);

console.log('\n【最新改的排最上面】文山倉儲位搬到第 2 列、最近儲位異動新的在最上面');
reset();
// 先把索引快取建起來（模擬平常是熱的）
X.locIndex_(X.getLocMapSheet_());
r = X.changeLocation(Object.assign({sku: 'S3', toLocation: 'C02-2', mode: 'replace'}, base));
ck('改 S3：成功', r.ok, r);
ck('S3 搬到第 2 列（表頭下面），其他照原本順序往下', map()[0][1] === '品名' && map()[1][0] === 'S3' && map()[2][0] === '2076212T16027I' && map()[3][0] === '2076212R6001F', map().map(x => x[0]));
let idx = X.locIndexCacheGet_();
ck('索引快取跟著修正（不用重建）：S3→2、原本 2、3 列的往下一列', idx && idx['S3'] === 2 && idx['2076212T16027I'] === 3 && idx['2076212R6001F'] === 4, idx);
X.locRecentFlush_();   // 最近儲位異動改成背景寫：模擬每 5 分鐘的排程寫一次
let rec = MAP[X.LOCMAP_RECENT_TAB]._rows;
ck('「最近儲位異動」分頁自動建好、第 1 列是表頭', rec[0][1] === '品號' && rec[0][4] === '新儲位', rec[0]);
ck('最近一筆在第 2 列：S3 C01-1 → C02-2、人員、更新', rec[1][1] === 'S3' && rec[1][3] === 'C01-1' && rec[1][4] === 'C02-2' && rec[1][7] === '杜振弘' && rec[1][5] === '261207振', rec[1]);
r = X.changeLocation(Object.assign({sku: '2076212R6001F', toLocation: 'B01-9', mode: 'replace', qty: 3}, base));
ck('再改另一件：它變第 2 列、S3 往下一列', map()[1][0] === '2076212R6001F' && map()[2][0] === 'S3' && map()[3][0] === '2076212T16027I', map().map(x => x[0]));
X.locRecentFlush_();   // 最近儲位異動改成背景寫：模擬每 5 分鐘的排程寫一次
rec = MAP[X.LOCMAP_RECENT_TAB]._rows;
ck('最近儲位異動：新的在最上面（2076212R6001F），上一筆往下', rec[1][1] === '2076212R6001F' && rec[2][1] === 'S3' && rec[1][8] === 3, rec.slice(1, 3));
idx = X.locIndexCacheGet_();
ck('索引快取仍然正確', idx['2076212R6001F'] === 2 && idx['S3'] === 3 && idx['2076212T16027I'] === 4, idx);
// 用快取查得到、而且查到的是對的那一列（核對品號）
r = X.changeLocation(Object.assign({sku: '2076212T16027I', toLocation: 'B05-1下', mode: 'replace'}, base));
ck('第三件也對：寫在它自己那一列、搬到最上面', r.ok && map()[1][0] === '2076212T16027I' && map()[1][2] === 'B05-1下', map()[1]);

console.log('\n【批次】改的列都搬到最上面，照文山地圖原本的順序（同一段一次搬，段內不打散）');
reset();
X.locIndex_(X.getLocMapSheet_());
r = X.changeLocationBatch(Object.assign({skus: ['S3', '2076212T16027I'], toLocation: 'D02-1', mode: 'replace'}, base));
ck('批次兩件：照原本順序 2076212T16027I 第 2 列、S3 第 3 列、沒改的那件在後面', r.ok && map()[1][0] === '2076212T16027I' && map()[2][0] === 'S3' && map()[3][0] === '2076212R6001F', map().map(x => x[0]));
ck('兩件都寫對儲位', map()[1][2] === 'D02-1' && map()[2][2] === 'D02-1' && map()[3][2] === 'B01-2上', map().map(x => x[2]));
idx = X.locIndexCacheGet_();
ck('批次後索引快取正確', idx['2076212T16027I'] === 2 && idx['S3'] === 3 && idx['2076212R6001F'] === 4, idx);
X.locRecentFlush_();   // 最近儲位異動改成背景寫：模擬每 5 分鐘的排程寫一次
rec = MAP[X.LOCMAP_RECENT_TAB]._rows;
ck('最近儲位異動：兩筆，批次順序（S3 在上）', rec.length === 3 && rec[1][1] === 'S3' && rec[2][1] === '2076212T16027I', rec.map(x => x[1]));

console.log('\n【速度】同款 20 件：一段一次搬、一次寫；原本是 20 次搬列＋一百多次讀寫（現場一批 50 秒）');
function bigMap(){
  const rows = [['', '品名', '文山儲位', '更新：', '', '', '', '', '', '', '', '重要訊息 備註']];
  for(let i = 0; i < 300; i++) rows.push(row('OTHER' + String(i).padStart(4, '0'), '別的', 'Z01-1', ''));
  for(let i = 0; i < 20; i++) rows.splice(150 + i, 0, row('2076252I75002' + String.fromCharCode(65 + i), '男款雪花手套', 'C06-2', ''));   // 第 151～170 列：同款連在一起
  MAP[' 文山倉儲位'] = makeSheet(' 文山倉儲位', rows);
  delete SHEETS[X.SHEET_LOCLOG]; delete MAP[X.LOCMAP_RECENT_TAB]; delete CACHE['locRecentQueueV1']; X.locIndexCacheClear_();
  X.locIndex_(X.getLocMapSheet_());
}
bigMap();
const fam = []; for(let i = 0; i < 20; i++) fam.push('2076252I75002' + String.fromCharCode(65 + i));
const SH = () => MAP[' 文山倉儲位'];
SH()._moves = 0; SH()._writes = 0; SH()._reads = 0;
r = X.changeLocationBatch(Object.assign({skus: fam.slice().reverse(), toLocation: 'C07-1', mode: 'replace'}, base));
ck('20 件都成功', r.ok && r.okCount === 20, r);
ck('連在一起的 20 件：只搬 1 次', SH()._moves === 1, SH()._moves);
ck('寫入只有 2 次（儲位＋更新一次、備註一次）', SH()._writes === 2, SH()._writes);
ck('讀取 3 次以內（分段讀＋搬完核對）', SH()._reads <= 3, SH()._reads);
ck('20 件在第 2～21 列、順序跟原本一樣、儲位都是 C07-1', fam.every((k, i) => map()[1 + i][0] === k && map()[1 + i][2] === 'C07-1'), map().slice(1, 22).map(x => x[0] + ' ' + x[2]));
ck('別的商品一列都沒被改到', map().filter(x => /^OTHER/.test(x[0])).every(x => x[2] === 'Z01-1' && x[11] === ''));
ck('回傳照送進來的順序、帶耗時', r.results[0].sku === fam[19] && r.timing && r.timing.搬列次數 === 1 && r.timing.件數 === 20, r.timing);
idx = X.locIndexCacheGet_();
ck('索引快取：20 件是 2～21、原本 2～150 的往下 20', fam.every((k, i) => idx[k] === 2 + i) && idx['OTHER0000'] === 22 && idx['OTHER0149'] === 171 && idx['OTHER0150'] === 172, {a: idx[fam[0]], o0: idx['OTHER0000'], o149: idx['OTHER0149'], o150: idx['OTHER0150']});
SH()._moves = 0; SH()._writes = 0;
r = X.changeLocationBatch(Object.assign({skus: fam, toLocation: 'C07-2', mode: 'replace'}, base));
ck('同一批再改一次：已經在最上面，一次都不用搬', r.ok && SH()._moves === 0 && r.after.top.alreadyOnTop === true && map()[1][2] === 'C07-2', [SH()._moves, r.after]);
console.log('\n【分散在三段】一段一次搬，三段搬三次，最後照原本順序排在最上面');
bigMap();
SH()._moves = 0;
const scattered = ['OTHER0010', 'OTHER0011', '2076252I75002A', '2076252I75002B', 'OTHER0290'];
r = X.changeLocationBatch(Object.assign({skus: scattered, toLocation: 'K01-1', mode: 'replace'}, base));
ck('三段搬三次', r.ok && SH()._moves === 3, SH()._moves);
ck('最上面依原本順序：OTHER0010、0011、手套 A、B、OTHER0290', JSON.stringify(map().slice(1, 6).map(x => x[0])) === JSON.stringify(scattered), map().slice(1, 6).map(x => x[0]));
ck('五件儲位都是 K01-1、其他沒動', map().slice(1, 6).every(x => x[2] === 'K01-1') && map().filter(x => x[2] === 'K01-1').length === 5);
idx = X.locIndexCacheGet_();
const truth = {}; map().forEach((x, i) => { if(i && x[0]) truth[x[0]] = i + 1; });
ck('索引快取跟實際列號完全一致', Object.keys(truth).every(k => idx[k] === truth[k]), Object.keys(truth).filter(k => idx[k] !== truth[k]).slice(0, 5));
console.log('\n【要移除的儲位它根本沒有】那一件不搬不寫，其他照做');
bySku('OTHER0100')[2] = 'Z01-1、Z02-2';   // 兩個存放點才能移除其中一個（唯一的那個不准移除）
r = X.changeLocationBatch(Object.assign({skus: ['OTHER0100', '2076252I75002C'], toLocation: 'Z01-1', mode: 'remove'}, base));
ck('有 Z01-1 的照常移除', r.results[0].ok && bySku('OTHER0100')[2] === 'Z02-2', r.results[0]);
ck('沒有 Z01-1 的那件回報原因、沒被搬也沒被改', !r.results[1].ok && bySku('2076252I75002C')[2] === 'C06-2', r.results[1]);

console.log('\n【原本就在新位置的：不寫、不搬、不記，算完成】');
bigMap();
bySku('2076252I75002B')[2] = 'C07-1';   // B 早就放在 C07-1
SH()._moves = 0; SH()._writes = 0;
const logBefore = (SHEETS[X.SHEET_LOCLOG] && SHEETS[X.SHEET_LOCLOG]._rows.length) || 0;
r = X.changeLocationBatch(Object.assign({skus: ['2076252I75002A', '2076252I75002B', '2076252I75002C'], toLocation: 'C07-1', mode: 'replace'}, base));
const rb = r.results.find(x => x.sku === '2076252I75002B');
ck('三件都算成功、B 標「原本就在」', r.ok && r.okCount === 3 && rb.unchanged === true, r.results);
ck('A、C 改好搬到最上面；B 沒被搬（留在原處）', map()[1][0] === '2076252I75002A' && map()[2][0] === '2076252I75002C' && bySku('2076252I75002B')[2] === 'C07-1' && map().indexOf(bySku('2076252I75002B')) > 3, map().slice(1, 4).map(x => x[0]));
ck('異動紀錄只記真的改的 2 件', SHEETS[X.SHEET_LOCLOG]._rows.length - Math.max(logBefore, 1) === 2, SHEETS[X.SHEET_LOCLOG]._rows.length);
ck('單件也一樣：原本就在 → 成功、沒寫', (function(){ SH()._writes = 0; const one = X.changeLocation(Object.assign({sku: '2076252I75002B', toLocation: 'C07-1', mode: 'replace'}, base)); return one.ok && one.unchanged && SH()._writes === 0; })());

console.log('\n【有人手動在那一頁插了一列（列號整批位移）】寫入照樣對、搬列照樣對');
reset();
X.locIndex_(X.getLocMapSheet_());   // 索引是舊的
MAP[' 文山倉儲位']._rows.splice(1, 0, ['手動插入', '人工加的', 'Z99-9', '', '', '', '', '', '', '', '', '']);
r = X.changeLocation(Object.assign({sku: '2076212R6001F', toLocation: 'B01-7', mode: 'replace'}, base));
ck('舊索引指錯列也不會寫錯：寫在 2076212R6001F 自己那列、搬到最上面', r.ok && map()[1][0] === '2076212R6001F' && map()[1][2] === 'B01-7', map().map(x => x[0] + ':' + x[2]));
ck('手動插入那一列沒被動到', bySku('手動插入')[2] === 'Z99-9');

console.log('\n【最近儲位異動只留最近的】');
reset();
MAP[X.LOCMAP_RECENT_TAB] = makeSheet(X.LOCMAP_RECENT_TAB, [['時間', '品號']].concat(Array.from({length: X.LOCMAP_RECENT_MAX}, (_, i) => ['舊', 'OLD' + i])));
r = X.changeLocation(Object.assign({sku: 'S3', toLocation: 'C09-9', mode: 'replace'}, base));
X.locRecentFlush_();   // 最近儲位異動改成背景寫：模擬每 5 分鐘的排程寫一次
rec = MAP[X.LOCMAP_RECENT_TAB]._rows;
ck('超過上限：最舊的刪掉、總數維持上限＋表頭', rec.length === X.LOCMAP_RECENT_MAX + 1 && rec[1][1] === 'S3' && rec[rec.length - 1][1] === 'OLD' + (X.LOCMAP_RECENT_MAX - 2), [rec.length, rec[rec.length - 1]]);

console.log('\n【新品號預先上架】主檔、庫存表都還沒有，APP 明確按了「當新品建檔」才建');
reset();
r = X.changeLocation(Object.assign({sku: '107620FB126AM', toLocation: 'C07-1', mode: 'replace', createIfMissing: true}, base));
ck('沒帶 preItems：照舊擋下（不建檔）', !r.ok && r.reason === 'not_in_erp' && !bySku('107620FB126AM'), r);
r = X.changeLocation(Object.assign({sku: '107620FB126AM', toLocation: 'C07-1', mode: 'replace', createIfMissing: true, preItems: {'107620FB126AM': 'KSHIDA 新款外套'}}, base));
ck('帶 preItems：建檔成功、儲位 C07-1', r.ok && r.created && bySku('107620FB126AM') && bySku('107620FB126AM')[2] === 'C07-1', [r, bySku('107620FB126AM')]);
ck('品名掛「（預先建檔）」', bySku('107620FB126AM')[1] === 'KSHIDA 新款外套' + X.LOC_PRE_NAME_MARK, bySku('107620FB126AM')[1]);
ck('一樣搬到最上面', map()[1][0] === '107620FB126AM');
r = X.changeLocation(Object.assign({sku: '4710000000017', toLocation: 'C07-1', mode: 'replace', createIfMissing: true, preItems: {'4710000000017': ''}}, base));
ck('全數字的商品條碼：不准當品號建檔', !r.ok && r.reason === 'bad_pre_sku' && /商品條碼/.test(r.error) && !bySku('4710000000017'), r);
r = X.changeLocationBatch(Object.assign({skus: ['107620FB126AL', 'S3'], toLocation: 'C07-2', mode: 'replace', createIfMissing: true, preItems: {'107620FB126AL': ''}}, base));
ck('批次：一件預先建檔＋一件既有的，兩件都成功', r.ok && r.okCount === 2 && bySku('107620FB126AL')[2] === 'C07-2' && bySku('S3')[2] === 'C07-2', r);
ck('品名留空也行：只有「（預先建檔）」', bySku('107620FB126AL')[1] === X.LOC_PRE_NAME_MARK, bySku('107620FB126AL')[1]);

console.log('\n【隔天庫存表有了：品名換成正式的】');
MAP['山物地圖(快取)'] = makeSheet('山物地圖(快取)', [['舊表頭'], ['品號','品名','規格','','','','','','網購庫存倉','總倉'],
  ['107620FB126AM', 'KSHIDA 男薄款單層防風抗水衝鋒衣 彩藍/M', '20FB126-A-M 彩藍', '', '', '', '', '', '1', '']]);
Object.keys(CACHE).forEach(k => delete CACHE[k]);
const fr = X.locPreNameFill_();
ck('有的補上、沒有的繼續等', fr.ok && fr.filled === 1 && fr.waiting === 1, fr);
ck('AM 品名換成庫存表的正式品名', bySku('107620FB126AM')[1] === 'KSHIDA 男薄款單層防風抗水衝鋒衣 彩藍/M', bySku('107620FB126AM')[1]);
ck('AL 還掛著（預先建檔），看得出來還沒進主檔', bySku('107620FB126AL')[1] === X.LOC_PRE_NAME_MARK);
ck('儲位沒被動到', bySku('107620FB126AM')[2] === 'C07-1');

console.log('\n【改儲位不佔全域寫入鎖】2026-12-14～16：改儲位每次佔全域鎖 12～52 秒，揀貨／出貨在後面排隊');
ck('changeLocation／changeLocationBatch 不走全域鎖', X.NO_LOCK_ACTIONS.changeLocation === 1 && X.NO_LOCK_ACTIONS.changeLocationBatch === 1);
reset();
LOCKN.script = 0; LOCKN.doc = 0;
r = X.locWithLock_('doPost:changeLocation', () => X.changeLocation(Object.assign({sku: 'S3', toLocation: 'C09-9', mode: 'replace'}, base)));
ck('改儲位拿的是文山地圖專用鎖（文件鎖），全域鎖一次都沒拿', r.ok && LOCKN.doc === 1 && LOCKN.script === 0, LOCKN);
ck('改儲位當下不寫「最近儲位異動」（先排隊）', !MAP[X.LOCMAP_RECENT_TAB] || MAP[X.LOCMAP_RECENT_TAB]._rows.length <= 1);
ck('排程寫入後就看得到', X.locRecentFlush_() === 1 && MAP[X.LOCMAP_RECENT_TAB]._rows[1][1] === 'S3');
ck('佇列寫完就清空，再跑一次不重複寫', X.locRecentFlush_() === 0 && MAP[X.LOCMAP_RECENT_TAB]._rows.filter(x => x[1] === 'S3').length === 1);
console.log('\n【新品一次建好幾列】原本每件新品各自整欄重讀一次（6 件新品光建檔 31～38 秒）');
reset();
SH && (MAP[' 文山倉儲位']._reads = 0);
r = X.changeLocationBatch(Object.assign({skus: ['107620FB126AM', '107620FB126AL', '107620FB126AXL'], toLocation: 'C07-1', mode: 'replace', createIfMissing: true,
  preItems: {'107620FB126AM': '', '107620FB126AL': '', '107620FB126AXL': ''}}, base));
ck('三件新品都建好、儲位 C07-1', r.ok && r.okCount === 3 && ['107620FB126AM', '107620FB126AL', '107620FB126AXL'].every(k => bySku(k) && bySku(k)[2] === 'C07-1'), r.results);
ck('建檔只整欄讀一次（不是每件一次）', MAP[' 文山倉儲位']._reads <= 4, MAP[' 文山倉儲位']._reads);

console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n儲位異動全部通過');
process.exit(fail ? 1 : 0);
