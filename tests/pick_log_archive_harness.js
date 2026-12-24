// 揀貨紀錄「只留最近 7 天、舊的搬到封存分頁」的離線測試台（後端 2026-12-24.255）
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/pick_log_archive_harness.js /tmp/CodeRun.js
//
// 驗：
//   1. 超過 7 天的搬到「揀貨紀錄封存」、近 7 天的留著（順序不動）、認不出時間的留著、空白列丟掉
//   2. 封存分頁新的在最上面；第二晚再搬，新搬的插在最上面，整份還是新到舊
//   3. 原表多出來的格子整列刪掉（只清內容的話插入照樣慢）
//   4. 數量被誤轉成日期的轉回來（1899/12/31 → 1、2 月 3 日 → 2/3），數量欄鎖成文字
//   5. 第一次搬：封存分頁整份放進今晚的備份檔，之後不再重複
//   6. 佇列正在寫：這晚跳過，什麼都不動
//   7. 每晚備份：揀貨紀錄改整份抄（不是從上次列號往下抄）
//   8. 佇列寫入揀貨紀錄：數量欄先鎖成文字再寫
const fs = require('fs'), vm = require('vm');

const EVENTS = [];
function makeSheet(name, rows, spare){
  const sh = {
    _name: name, _rows: rows.map(r => r.slice()), _max: rows.length + (spare || 0), _fmt: {},
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => r.length).concat([1])); },
    getMaxRows(){ return Math.max(this._max, this._rows.length); },
    insertRowsBefore(at, n){ EVENTS.push({t: 'insert', sheet: sh._name, at, n}); const blank = []; for(let i = 0; i < n; i++) blank.push([]);
      while(sh._rows.length < at - 1) sh._rows.push([]); sh._rows.splice(at - 1, 0, ...blank); sh._max = sh.getMaxRows() + n; },
    deleteRows(at, n){ EVENTS.push({t: 'delete', sheet: sh._name, at, n});
      if(sh.getMaxRows() - n < 2) throw new Error('不能把凍結列以外的列全刪光');
      sh._rows.splice(at - 1, n); sh._max = sh.getMaxRows() - n; },
    getRange(r, c, nr, nc){
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const api = {
        getValues(){ const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = [];
            for(let j = 0; j < nc; j++) t.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]); o.push(t); } return o; },
        getValue(){ return api.getValues()[0][0]; },
        setValues(v){ EVENTS.push({t: 'write', sheet: sh._name, r, c, n: v.length});
          for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]);
            const row = sh._rows[r - 1 + i]; for(let j = 0; j < v[i].length; j++) row[c - 1 + j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); },
        setNumberFormat(f){ EVENTS.push({t: 'fmt', sheet: sh._name, r, c, nr, f}); for(let i = 0; i < nr; i++) sh._fmt[(r + i) + ':' + c] = f; return api; },
        clearFormat(){ return api; }, setNote(){ return api; }, setFontWeight(){ return api; }, setBackground(){ return api; },
        clearContent(){ for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i]; if(row) for(let j = 0; j < nc; j++) row[c - 1 + j] = ''; } return api; },
      };
      return api;
    },
    appendRow(v){ this._rows.push(v.slice()); this._max = Math.max(this._max, this._rows.length); },
    setFrozenRows(){}, setColumnWidth(){}, getFrozenRows(){ return 1; },
    getProtections(){ return []; }, setName(n){ this._name = n; },
  };
  return sh;
}
const CACHE = {};
const scriptCache = { get: k => (CACHE[k] === undefined ? null : CACHE[k]), put: (k, v) => { CACHE[k] = v; }, remove: k => { delete CACHE[k]; },
  removeAll: ks => ks.forEach(k => delete CACHE[k]),
  getAll: ks => { const o = {}; ks.forEach(k => { if(CACHE[k] !== undefined) o[k] = CACHE[k]; }); return o; },
  putAll: o => Object.keys(o).forEach(k => { CACHE[k] = o[k]; }) };
const PROPS = {};
const props = {
  getProperty: k => (PROPS[k] === undefined ? null : PROPS[k]), setProperty: (k, v) => { PROPS[k] = String(v); },
  setProperties: o => Object.keys(o).forEach(k => { PROPS[k] = String(o[k]); }), getProperties: () => Object.assign({}, PROPS),
  deleteProperty: k => { delete PROPS[k]; },
};
const SHEETS = {};
const BACKEND = { getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS),
  insertSheet: n => (SHEETS[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei', getName: () => 'be', getId: () => 'be' };
const pad = n => String(n).padStart(2, '0');
const sandbox = {
  console, Logger: { log(){} },
  Session: { getEffectiveUser: () => ({ getEmail: () => 't@example.invalid' }) },
  Utilities: { formatDate: (d, tz, f) => f === 'yyyy/M/d HH:mm:ss'
      ? d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
      : '2026/12/24 20:10:00', sleep(){} },
  CacheService: { getScriptCache: () => scriptCache },
  PropertiesService: { getScriptProperties: () => props },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }), getDocumentLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  ScriptApp: { getProjectTriggers: () => [], WeekDay: { MONDAY: 1 }, TriggerSource: { CLOCK: 'CLOCK' } },
  ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
  HtmlService: {}, MimeType: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => BACKEND, openById: () => BACKEND, flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {SHEET_PICKLOG, PICKLOG_HEADER, SHEET_PICKLOG_ARCHIVE, PICKLOG_KEEP_DAYS, PICKLOG_ARCHIVE_BACKUP_PROP, HEADER_LABELS,"
  + " LOG_NEWEST_TOP_PROP, pickLogArchive_, backupAuditSheets_, markPickedBatch, logQueueFlush_, ORDERS_HEADER, SHEET_ORDERS, statusToText,"
  + " orderIndexCacheClear_, resetNewestTop: function(){ _logNewestTop_ = null; }};\n",
  sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;
const SD = vm.runInContext('Date', sandbox);   // 沙盒裡的 Date（Code.gs 用 instanceof Date 判斷）

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

const PH = X.PICKLOG_HEADER, col = h => PH.indexOf(h), W = PH.length;
const HDR = PH.map(h => X.HEADER_LABELS[h] || h);
const row = (time, orderNo, qty, action) => { const r = PH.map(() => ''); r[col('logTime')] = time; r[col('orderNo')] = orderNo; r[col('qty')] = qty; r[col('action')] = action || '揀貨'; return r; };
const live = () => SHEETS[X.SHEET_PICKLOG]._rows.slice(1).filter(r => r.some(v => String(v == null ? '' : v) !== ''));
const arch = () => (SHEETS[X.SHEET_PICKLOG_ARCHIVE] ? SHEETS[X.SHEET_PICKLOG_ARCHIVE]._rows.slice(1).filter(r => r.some(v => String(v == null ? '' : v) !== '')) : []);
const orders = r => r.map(x => x[col('orderNo')]).join(',');
function setup(){
  Object.keys(PROPS).forEach(k => delete PROPS[k]); Object.keys(CACHE).forEach(k => delete CACHE[k]);
  Object.keys(SHEETS).forEach(k => delete SHEETS[k]);
  PROPS[X.LOG_NEWEST_TOP_PROP] = '1'; X.resetNewestTop();
  EVENTS.length = 0;
}

console.log('【第一晚：超過 7 天的搬走，近 7 天的留著】');
setup();
// 新的在最上面；12/24 晚上搬 → 切點 12/17 00:00
SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [HDR,
  row('2026/12/24 上午10:25:08', 'A24', new SD(1899, 11, 31)),          // 數量 1 被當成日期
  row('2026/12/24 上午10:20:00', 'B24', new SD(2026, 1, 3), '揀貨（部分）'),   // 「2/3」被當成 2 月 3 日
  row('2026/12/17 上午12:00:00', 'C17', 2),                             // 剛好在切點：留
  row('看不懂的時間', 'Z??', 1),                                         // 認不出：留
  ['', '', '', '', '', '', '', '', '', '', '', ''],                      // 空白列：丟
  row('2026/12/16 下午11:59:59', 'D16', 1),                             // 切點前一秒：搬
  row(new SD(2026, 11, 10, 9, 0, 0), 'E10', 3),                          // 早期沒鎖文字、時間是日期：搬
  row('2026/8/13 PM 2:04:05', 'F08', 1),                                 // 8 月英文 AM/PM：搬
], 50);
const r1 = X.pickLogArchive_({insertSheet: n => (SHEETS['備份:' + n] = makeSheet(n, []))}, new SD(2026, 11, 24, 20, 10, 0));
ck('搬 3 列、留 4 列', r1.moved === 3 && r1.kept === 4, r1);
ck('留下來的順序不動', orders(live()) === 'A24,B24,C17,Z??', orders(live()));
ck('封存分頁新到舊', orders(arch()) === 'D16,E10,F08', orders(arch()));
ck('數量 1899/12/31 → 1', live()[0][col('qty')] === 1, live()[0][col('qty')]);
ck('數量 2 月 3 日 → 2/3', live()[1][col('qty')] === '2/3', live()[1][col('qty')]);
ck('日期型的時間轉回文字', typeof arch()[1][col('logTime')] === 'string' && /^2026\/12\/10 09:00:00$/.test(arch()[1][col('logTime')]), arch()[1][col('logTime')]);
ck('原表數量欄、時間欄鎖成文字', SHEETS[X.SHEET_PICKLOG]._fmt['2:' + (col('qty') + 1)] === '@' && SHEETS[X.SHEET_PICKLOG]._fmt['2:' + (col('logTime') + 1)] === '@');
ck('封存分頁數量欄鎖成文字', SHEETS[X.SHEET_PICKLOG_ARCHIVE]._fmt['2:' + (col('qty') + 1)] === '@');
ck('多出來的格子整列刪掉：只剩表頭＋4 列＋1 列空白', SHEETS[X.SHEET_PICKLOG].getMaxRows() === 6, SHEETS[X.SHEET_PICKLOG].getMaxRows());
ck('第一次搬：封存分頁整份放進今晚的備份檔', r1.archiveBackedUp === true && !!SHEETS['備份:' + X.SHEET_PICKLOG_ARCHIVE]
  && SHEETS['備份:' + X.SHEET_PICKLOG_ARCHIVE].getLastRow() === 4 && PROPS[X.PICKLOG_ARCHIVE_BACKUP_PROP] === '1');
ck('「寫入中」標記用完有清掉', !CACHE['logqFlushBusyV1']);

console.log('\n【第二晚：新搬的插在封存最上面】');
// 過了一天：12/25 晚上搬 → 切點 12/18，C17 要搬；期間又寫了新的
SHEETS[X.SHEET_PICKLOG]._rows.splice(1, 0, row('2026/12/25 上午9:00:00', 'G25', 1));
const r2 = X.pickLogArchive_({insertSheet: n => (SHEETS['備份2:' + n] = makeSheet(n, []))}, new SD(2026, 11, 25, 20, 10, 0));
ck('這晚搬 1 列（C17）', r2.moved === 1, r2);
ck('封存整份還是新到舊', orders(arch()) === 'C17,D16,E10,F08', orders(arch()));
ck('原表剩 G25、A24、B24、Z??', orders(live()) === 'G25,A24,B24,Z??', orders(live()));
ck('封存分頁不會再整份備份第二次', !r2.archiveBackedUp && !SHEETS['備份2:' + X.SHEET_PICKLOG_ARCHIVE]);

console.log('\n【留下來的順便照時間重排】');
SHEETS[X.SHEET_PICKLOG]._rows.splice(1, 0, row('2026/12/25 上午9:00:01', 'H25', 1));   // 晚一秒的被排在下面
SHEETS[X.SHEET_PICKLOG]._rows.splice(1, 0, row('2026/12/25 上午8:59:59', 'I25', 1));
X.pickLogArchive_(null, new SD(2026, 11, 25, 20, 10, 0));
ck('新到舊（H25 9:00:01、G25 9:00:00、I25 8:59:59）', orders(live()).indexOf('H25,G25,I25') === 0, orders(live()));
SHEETS[X.SHEET_PICKLOG]._rows = SHEETS[X.SHEET_PICKLOG]._rows.filter(r => r[col('orderNo')] !== 'H25' && r[col('orderNo')] !== 'I25');   // 拿掉，下面的測試照原本的內容

console.log('\n【沒東西要搬】');
EVENTS.length = 0;
const r3 = X.pickLogArchive_(null, new SD(2026, 11, 25, 20, 10, 0));
ck('搬 0 列、封存分頁沒被插入', r3.moved === 0 && !EVENTS.some(e => e.t === 'insert'), r3);
ck('原表內容不變', orders(live()) === 'G25,A24,B24,Z??');

console.log('\n【佇列正在寫：這晚跳過】');
const before = JSON.stringify(SHEETS[X.SHEET_PICKLOG]._rows);
CACHE['logqFlushBusyV1'] = '1';
const r4 = X.pickLogArchive_(null, new SD(2026, 12, 30, 20, 10, 0));
ck('回報 busy、原表一格沒動', r4.busy === true && JSON.stringify(SHEETS[X.SHEET_PICKLOG]._rows) === before);
delete CACHE['logqFlushBusyV1'];

console.log('\n【全部都超過 7 天：原表只剩表頭，不會刪到出錯】');
setup();
SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [HDR, row('2026/12/01 上午9:00:00', 'H01', 1), row('2026/12/02 上午9:00:00', 'H02', 1)], 0);
let threw = null; let r5;
try{ r5 = X.pickLogArchive_(null, new SD(2026, 11, 24, 20, 10, 0)); }catch(e){ threw = e; }
ck('不會出錯', !threw, String(threw));
ck('原表空了、封存有 2 列（新到舊）', live().length === 0 && orders(arch()) === 'H02,H01', {live: live(), arch: orders(arch())});

console.log('\n【每晚備份：揀貨紀錄整份抄】');
setup();
SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [HDR, row('2026/12/24 上午9:00:00', 'N1', 1), row('2026/12/23 上午9:00:00', 'N0', 1)]);
PROPS['backupRowMarker_' + X.SHEET_PICKLOG] = '2';   // 舊的累加式標記（不管它）
const BK = {}; const bss = {insertSheet: n => (BK[n] = makeSheet(n, []))};
X.backupAuditSheets_(bss);
ck('備份檔的揀貨紀錄有全部 2 列（不是從上次列號往下抄）', BK[X.SHEET_PICKLOG] && BK[X.SHEET_PICKLOG].getLastRow() === 3,
  BK[X.SHEET_PICKLOG] && BK[X.SHEET_PICKLOG]._rows);

console.log('\n【佇列寫入：數量欄先鎖成文字再寫】');
setup();
const OH = X.ORDERS_HEADER, odisp = OH.map(h => X.HEADER_LABELS[h] || h);
SHEETS[X.SHEET_ORDERS] = makeSheet(X.SHEET_ORDERS, [odisp, OH.map(h => h === 'orderNo' ? 'Q1' : h === 'status' ? X.statusToText('pending') : h === 'itemsJson' ? '[{"sku":"A","qty":3}]' : '')]);
X.orderIndexCacheClear_();
SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [HDR]);
X.markPickedBatch([{orderNo: 'Q1', sku: 'A', action: 'pick', n: 2, qty: 3, pickerId: 'S1', time: '2026/12/24 10:00:00'}]);
EVENTS.length = 0;
X.logQueueFlush_();
const fi = EVENTS.findIndex(e => e.t === 'fmt' && e.sheet === X.SHEET_PICKLOG && e.c === col('qty') + 1 && e.f === '@');
const wi = EVENTS.findIndex(e => e.t === 'write' && e.sheet === X.SHEET_PICKLOG && e.c === 1);
ck('數量欄先鎖文字、再寫值', fi >= 0 && wi > fi, EVENTS.filter(e => e.sheet === X.SHEET_PICKLOG));
ck('部分揀寫成「2/3」', live()[0][col('qty')] === '2/3', live()[0]);

console.log(fail ? '\n有 ' + fail + ' 項沒過' : '\n全部通過');
process.exit(fail ? 1 : 0);
