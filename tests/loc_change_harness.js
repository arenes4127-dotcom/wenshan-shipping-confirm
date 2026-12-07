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
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const api = {
        getValues(){ const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = []; for(let j = 0; j < nc; j++) t.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]); o.push(t); } return o; },
        setValues(v){ for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]); const row = sh._rows[r - 1 + i]; for(let j = 0; j < v[i].length; j++) row[c - 1 + j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); }, getValue(){ return api.getValues()[0][0]; },
        setNumberFormat(){ return api; }, setNote(){ return api; },
      };
      return api;
    },
    appendRow(v){ this._rows.push(v.slice()); },
  };
  return sh;
}
const CACHE = {};
const SHEETS = {}, MAP = {};
const BACKEND = { getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS), insertSheet: n => (SHEETS[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei' };
const LOCMAP = { getSheetByName: n => MAP[n] || null, getSheets: () => Object.values(MAP) };
const sandbox = { console, Logger: {log(){}}, Date,
  Utilities: { formatDate: (d, tz, f) => f === 'yyMMdd' ? '261207' : f === 'yyyy/MM/dd' ? '2026/12/07' : '2026/12/07 10:00:00', sleep(){} },
  CacheService: { getScriptCache: () => ({ get: k => CACHE[k] || null, put: (k, v) => { CACHE[k] = v; }, remove: k => { delete CACHE[k]; }, removeAll: ks => ks.forEach(k => delete CACHE[k]),
    getAll: ks => { const o = {}; ks.forEach(k => { if(CACHE[k] !== undefined) o[k] = CACHE[k]; }); return o; }, putAll: o => Object.assign(CACHE, o) }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty(){} }) },
  ScriptApp: { getProjectTriggers: () => [] }, ContentService: {}, HtmlService: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => BACKEND, openById: id => id === '1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4' ? LOCMAP : BACKEND, flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {changeLocation, changeLocationBatch, parseLocList_, removeLocFromCell_, mergeLocNote_, buildLocNote_, validateLocBody_, SHEET_LOCLOG, LOCLOG_HEADER, HEADER_LABELS, locIndexCacheClear_};\n",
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
  X.locIndexCacheClear_();
}
const map = () => MAP[' 文山倉儲位']._rows;
const base = {kind: '揀貨時發現', staffId: 'S09', staffName: '杜振弘'};

console.log('【儲位格式】層後面帶「上／下」');
let p = X.parseLocList_('B03-4、B05-1下');
ck('「B03-4、B05-1下」解析成兩個儲位（以前 B05-1下 被當註記）', JSON.stringify(p.list) === '["B03-4","B05-1下"]' && !p.extra, p);
ck('移除 B05-1下：只拿掉它', X.removeLocFromCell_('B03-4、B05-1下', 'B05-1下') === 'B03-4');

console.log('\n【庫存數量＋人工備註】寫回文山地圖');
reset();
let r = X.changeLocation(Object.assign({sku: '2076212T16027I', toLocation: 'B05-1下', mode: 'replace', qty: 5, note: '外箱破損'}, base));
const L1 = map()[1];
ck('改儲位成功', r.ok, r);
ck('C 儲位改成 B05-1下、D 更新＝日期＋人名第二個字', L1[2] === 'B05-1下' && L1[3] === '261207振', L1.slice(2, 4));
ck('L 重要訊息備註：系統那段帶數量、人工備註、原本人寫的備註都在', L1[11] === '儲位異動：B03-4、B05-1下 → B05-1下（2026/12/07 杜振弘）數量 5｜外箱破損｜有做記號，詢問康哥', L1[11]);
const log = SHEETS[X.SHEET_LOCLOG]._rows;
ck('儲位異動紀錄：表頭多一欄「庫存數量」', log[0][X.LOCLOG_HEADER.length - 1] === '庫存數量', log[0]);
ck('儲位異動紀錄：數量 5、備註「外箱破損」', log[1][X.LOCLOG_HEADER.indexOf('stockCount')] === 5 && log[1][X.LOCLOG_HEADER.indexOf('note')] === '外箱破損', log[1]);

console.log('\n【再改一次】舊的系統那段被換掉，人工備註不重複');
r = X.changeLocation(Object.assign({sku: '2076212T16027I', toLocation: 'B03-4', mode: 'add', qty: 0, note: '外箱破損'}, base));
ck('新增存放點成功', r.ok && map()[1][2] === 'B05-1下、B03-4', [r, map()[1][2]]);
ck('L：只剩最新的系統那段（數量 0 也會寫）、外箱破損只有一次、人寫的還在', map()[1][11] === '儲位異動：B05-1下 → B05-1下、B03-4（2026/12/07 杜振弘）數量 0｜外箱破損｜有做記號，詢問康哥', map()[1][11]);

console.log('\n【沒填數量、沒填備註】跟以前一樣');
r = X.changeLocation(Object.assign({sku: '2076212R6001F', toLocation: 'B01-3', mode: 'replace'}, base));
ck('L：只有系統那段、沒有「數量」字樣；舊的系統那段被換掉', map()[2][11] === '儲位異動：B01-2上 → B01-3（2026/12/07 杜振弘）', map()[2][11]);
ck('紀錄的庫存數量是空的', SHEETS[X.SHEET_LOCLOG]._rows.slice(-1)[0][X.LOCLOG_HEADER.indexOf('stockCount')] === '');

console.log('\n【擋掉不合理的數量】');
reset();
['-1', '2.5', 'abc'].forEach(function(q){
  const rr = X.changeLocation(Object.assign({sku: 'S3', toLocation: 'C01-2', mode: 'replace', qty: q}, base));
  ck('數量「' + q + '」被擋、地圖沒被改', !rr.ok && /整數/.test(rr.error) && map()[3][2] === 'C01-1', rr);
});
ck('備註裡的「｜」換成「／」，不會被當成分段', X.mergeLocNote_('', '儲位異動：X', 'A｜B') === '儲位異動：X｜A／B');

console.log('\n【批次】一樣帶備註（數量只有單件才送）');
reset();
r = X.changeLocationBatch(Object.assign({skus: ['2076212R6001F', 'S3'], toLocation: 'D02-1', mode: 'replace', note: '整箱移位'}, base));
ck('兩件都成功、L 都有「整箱移位」', r.ok && r.okCount === 2 && map()[2][11].indexOf('｜整箱移位') > 0 && map()[3][11].indexOf('｜整箱移位') > 0, [map()[2][11], map()[3][11]]);

console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n儲位異動全部通過');
process.exit(fail ? 1 : 0);
