// 揀貨紀錄／連線失敗「先排隊、排程一次寫」的離線測試台（後端 2026-12-24.254）
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/pick_log_queue_harness.js /tmp/CodeRun.js
//
// 驗：
//   1. 揀貨送出、揀貨完成、緩揀、掃錯：請求裡不碰揀貨紀錄分頁，只排進佇列
//   2. 排程寫進分頁：新的在最上面、順序對、一次插入、佇列清空
//   3. 揀貨完成數「取消／掃錯次數」：還在佇列的也算進去
//   4. 佇列排不進去（Script Properties 出錯）：當場寫，紀錄不會掉
//   5. 寫分頁失敗：放回佇列，下一輪再寫
//   6. 連線失敗回報：不拿全域鎖、排隊；排程在鎖裡寫進系統紀錄
//   7. 每日統計前先把佇列寫進去
const fs = require('fs'), vm = require('vm');

const EVENTS = [];
function makeSheet(name, rows){
  const sh = {
    _name: name, _rows: rows.map(r => r.slice()), _failWrite: false,
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => r.length).concat([1])); },
    insertRowsBefore(at, n){ EVENTS.push({t: 'insert', sheet: sh._name, at, n}); const blank = []; for(let i = 0; i < n; i++) blank.push([]); sh._rows.splice(at - 1, 0, ...blank); },
    getRange(r, c, nr, nc){
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const api = {
        getValues(){ EVENTS.push({t: 'read', sheet: sh._name});
          const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = [];
            for(let j = 0; j < nc; j++) t.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]); o.push(t); } return o; },
        getValue(){ return api.getValues()[0][0]; },
        setValues(v){ if(sh._failWrite) throw new Error('模擬寫入失敗');
          EVENTS.push({t: 'write', sheet: sh._name, r, c});
          for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]);
            const row = sh._rows[r - 1 + i]; for(let j = 0; j < v[i].length; j++) row[c - 1 + j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); },
        setNumberFormat(){ return api; }, clearFormat(){ return api; }, setNote(){ return api; },
        createTextFinder(text){ const tf = { matchEntireCell(){ return tf; }, matchCase(){ return tf; },
          findAll(){ const out = []; for(let i = 0; i < nr; i++){ if(String((sh._rows[r - 1 + i] || [])[c - 1] ?? '') === text) out.push({getRow: () => r + i}); } return out; } }; return tf; },
      };
      return api;
    },
    appendRow(v){ this._rows.push(v.slice()); },
    getProtections(){ return []; }, setName(n){ this._name = n; },
  };
  return sh;
}
const CACHE = {};
const scriptCache = {
  get: k => (CACHE[k] === undefined ? null : CACHE[k]), put: (k, v) => { CACHE[k] = v; }, remove: k => { delete CACHE[k]; },
  removeAll: ks => ks.forEach(k => delete CACHE[k]),
  getAll: ks => { const o = {}; ks.forEach(k => { if(CACHE[k] !== undefined) o[k] = CACHE[k]; }); return o; },
  putAll: o => Object.keys(o).forEach(k => { CACHE[k] = o[k]; }),
};
const PROPS = {};
let PROPS_BROKEN = false;
const props = {
  getProperty: k => (PROPS[k] === undefined ? null : PROPS[k]),
  setProperty: (k, v) => { if(PROPS_BROKEN) throw new Error('模擬 Properties 出錯'); PROPS[k] = String(v); },
  setProperties: o => { if(PROPS_BROKEN) throw new Error('模擬 Properties 出錯'); Object.keys(o).forEach(k => { PROPS[k] = String(o[k]); }); },
  getProperties: () => Object.assign({}, PROPS),
  deleteProperty: k => { delete PROPS[k]; },
};
const LOCKS = {script: 0};
const SHEETS = {};
const BACKEND = { getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS),
  insertSheet: n => (SHEETS[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei', getName: () => 'be', getId: () => 'be' };
const sandbox = {
  console, Logger: { log(){} },
  Session: { getEffectiveUser: () => ({ getEmail: () => 't@example.invalid' }) },
  Utilities: { formatDate: () => '2026/12/24 10:00:00', sleep(){} },
  CacheService: { getScriptCache: () => scriptCache },
  PropertiesService: { getScriptProperties: () => props },
  LockService: { getScriptLock: () => ({ tryLock: () => { LOCKS.script++; return true; }, releaseLock(){} }),
                 getDocumentLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  ScriptApp: { getProjectTriggers: () => [], WeekDay: { MONDAY: 1 }, TriggerSource: { CLOCK: 'CLOCK' } },
  ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
  HtmlService: {}, MimeType: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => BACKEND, openById: () => BACKEND, flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {ORDERS_HEADER, HEADER_LABELS, SHEET_ORDERS, SHEET_PICKLOG, PICKLOG_HEADER, SHEET_SYSLOG, SYSLOG_HEADER, statusToText,"
  + " markPickedBatch, markPickDone, setPickHold, logPickScanMiss, countPickEvents_, orderIndexCacheClear_, logQueueFlush_, logQueueRead_,"
  + " LOG_NEWEST_TOP_PROP, NO_LOCK_ACTIONS, doPost, computeDailyKpi_, BACKEND_VERSION,"
  + " resetNewestTop: function(){ _logNewestTop_ = null; }};\n",
  sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

const H = X.ORDERS_HEADER, disp = H.map(h => X.HEADER_LABELS[h] || h);
const orderRow = o => H.map(h => o[h] === undefined ? '' : o[h]);
const items = JSON.stringify([{sku: 'A', qty: 1}, {sku: 'B', qty: 2}]);
const PH = X.PICKLOG_HEADER;
const col = h => PH.indexOf(h);
function reset(newestTop){
  Object.keys(PROPS).forEach(k => delete PROPS[k]);
  Object.keys(CACHE).forEach(k => delete CACHE[k]);
  if(newestTop) PROPS[X.LOG_NEWEST_TOP_PROP] = '1';
  X.resetNewestTop();
  const rows = [disp];
  for(let i = 0; i < 20; i++) rows.push(orderRow({orderNo: 'N' + i, status: X.statusToText('pending'), itemsJson: items}));
  SHEETS[X.SHEET_ORDERS] = makeSheet(X.SHEET_ORDERS, rows);
  X.orderIndexCacheClear_();
  // 揀貨紀錄裡已經有一筆舊的取消（數次數要跟佇列的加在一起）
  const old = PH.map(() => ''); old[col('logTime')] = '2026/12/24 09:00:00'; old[col('orderNo')] = 'N5'; old[col('action')] = '取消揀貨';
  SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [PH.map(h => X.HEADER_LABELS[h] || h), old]);
  SHEETS[X.SHEET_SYSLOG] = makeSheet(X.SHEET_SYSLOG, [X.SYSLOG_HEADER.map(h => X.HEADER_LABELS[h] || h)]);
  EVENTS.length = 0; LOCKS.script = 0; PROPS_BROKEN = false;
}
const pickSheetTouched = () => EVENTS.some(e => e.sheet === X.SHEET_PICKLOG && (e.t === 'write' || e.t === 'insert'));
const queued = kind => X.logQueueRead_(kind).rows;
const logRows = () => SHEETS[X.SHEET_PICKLOG]._rows.slice(1).filter(r => r.some(v => String(v == null ? '' : v) !== ''));

console.log('【請求只排隊，不碰揀貨紀錄分頁】');
reset(true);
X.markPickedBatch([
  {orderNo: 'N5', sku: 'A', action: 'pick', pickerId: 'S1', pickerName: '甲', qty: 1, time: '2026/12/24 10:01:00'},
  {orderNo: 'N5', sku: 'B', action: 'pick', pickerId: 'S1', pickerName: '甲', qty: 2, time: '2026/12/24 10:01:05'},
]);
X.markPickedBatch([{orderNo: 'N5', sku: 'B', action: 'unpick', pickerId: 'S1', time: '2026/12/24 10:01:10'}]);
X.logPickScanMiss({code: 'ZZZ', orderNo: 'N5', pickerId: 'S1', time: '2026/12/24 10:01:20'});
X.setPickHold({orderNo: 'N6', hold: true, reason: '找不到', pickerId: 'S1', pickerName: '甲', time: '2026/12/24 10:01:30'});
ck('揀貨送出／掃錯／緩揀：揀貨紀錄分頁一格都沒寫', !pickSheetTouched(), EVENTS.filter(e => e.sheet === X.SHEET_PICKLOG));
ck('5 筆都在佇列裡、順序照發生先後', queued('pick').map(r => r[col('logTime')]).join(',') ===
  '2026/12/24 10:01:00,2026/12/24 10:01:05,2026/12/24 10:01:10,2026/12/24 10:01:20,2026/12/24 10:01:30', queued('pick'));
ck('訂單表的已揀狀態照常當場寫（現場畫面看的是這個）',
  JSON.parse(SHEETS[X.SHEET_ORDERS]._rows[6][H.indexOf('pickedJson')]).A !== undefined);

console.log('\n【揀貨完成：還在佇列的取消／掃錯也要算】');
const done = X.markPickDone({orderNo: 'N5', pickerId: 'S1', pickerName: '甲', time: '2026/12/24 10:02:00', unpicked: 0, transferPending: 0});
const c = X.countPickEvents_('N5');
ck('取消 2 次（分頁 1 + 佇列 1）、掃錯 1 次（佇列）', c.cancelCount === 2 && c.scanMiss === 1, c);
ck('揀貨完成的結果有反映「過程有修正」', /修正/.test(String(done.揀貨結果 || '')), done);
ck('揀貨完成本身也只排隊', !pickSheetTouched() && queued('pick').length === 6);

console.log('\n【排程一次寫進分頁】');
EVENTS.length = 0;
const out = X.logQueueFlush_();
ck('回報寫了 6 筆', out.pick === 6, out);
ck('只插入一次（不是每批插一次）', EVENTS.filter(e => e.t === 'insert' && e.sheet === X.SHEET_PICKLOG).length === 1,
  EVENTS.filter(e => e.t === 'insert'));
const lr = logRows();
ck('新的在最上面：第一列是 10:02 揀貨完成、最下面是原本那筆 09:00',
  lr[0][col('logTime')] === '2026/12/24 10:02:00' && lr[0][col('action')] === '揀貨完成' && lr[lr.length - 1][col('logTime')] === '2026/12/24 09:00:00',
  lr.map(r => r[col('logTime')] + ' ' + r[col('action')]));
ck('中間照時間新到舊', lr.map(r => r[col('logTime')]).join(',') ===
  '2026/12/24 10:02:00,2026/12/24 10:01:30,2026/12/24 10:01:20,2026/12/24 10:01:10,2026/12/24 10:01:05,2026/12/24 10:01:00,2026/12/24 09:00:00');
ck('沒有 undefined／null 寫進去', lr.every(r => r.every(v => v !== undefined && v !== null)));
ck('佇列清空', queued('pick').length === 0 && !Object.keys(PROPS).some(k => k.indexOf('logq_') === 0));
ck('寫完數次數一樣是 2／1（不會重複算）', (() => { const x = X.countPickEvents_('N5'); return x.cancelCount === 2 && x.scanMiss === 1; })());
ck('沒拿全域寫入鎖（揀貨紀錄只有排程在寫）', LOCKS.script === 0, LOCKS);
ck('佇列是空的時候排程什麼都不寫', (() => { EVENTS.length = 0; const o = X.logQueueFlush_(); return o.pick === 0 && !pickSheetTouched(); })());

console.log('\n【送到的先後跟揀的時間不一樣：照揀的時間排】');
reset(true);
// 甲那台 10:05:52 先送到；乙那台 10:05:51、10:05:50 那兩件攢著，晚一點才送到
X.markPickedBatch([{orderNo: 'N1', sku: 'A', action: 'pick', pickerId: 'S1', qty: 1, time: '2026/12/24 上午10:05:52'}]);
X.markPickedBatch([{orderNo: 'N2', sku: 'A', action: 'pick', pickerId: 'S2', qty: 1, time: '2026/12/24 上午10:05:50'},
                   {orderNo: 'N2', sku: 'B', action: 'pick', pickerId: 'S2', qty: 2, time: '2026/12/24 上午10:05:51'}]);
X.logQueueFlush_();
ck('新到舊照揀的時間：10:05:52、10:05:51、10:05:50', logRows().slice(0, 3).map(r => r[col('logTime')].slice(-8)).join(',') === '10:05:52,10:05:51,10:05:50',
  logRows().map(r => r[col('logTime')]));

console.log('\n【舊排法（往下接）也對】');
reset(false);
X.markPickedBatch([{orderNo: 'N1', sku: 'A', action: 'pick', pickerId: 'S1', qty: 1, time: 't1'},
                   {orderNo: 'N1', sku: 'B', action: 'pick', pickerId: 'S1', qty: 2, time: 't2'}]);
X.logQueueFlush_();
ck('接在最後面、照先後', logRows().map(r => r[col('logTime')]).join(',') === '2026/12/24 09:00:00,t1,t2', logRows());

console.log('\n【佇列排不進去：當場寫，紀錄不會掉】');
reset(true);
PROPS_BROKEN = true;
X.markPickedBatch([{orderNo: 'N2', sku: 'A', action: 'pick', pickerId: 'S1', qty: 1, time: '2026/12/24 11:00:00'}]);
ck('直接寫進揀貨紀錄', logRows()[0][col('logTime')] === '2026/12/24 11:00:00', logRows());

console.log('\n【寫分頁失敗：放回佇列，下一輪再寫】');
reset(true);
X.markPickedBatch([{orderNo: 'N3', sku: 'A', action: 'pick', pickerId: 'S1', qty: 1, time: '2026/12/24 12:00:00'}]);
SHEETS[X.SHEET_PICKLOG]._failWrite = true;
let threw = false; try{ X.logQueueFlush_(); }catch(e){ threw = true; }
ck('這一輪失敗，紀錄還在佇列', threw && queued('pick').length === 1, queued('pick'));
ck('「寫入中」標記有清掉（下一輪才進得來）', !CACHE['logqFlushBusyV1']);
SHEETS[X.SHEET_PICKLOG]._failWrite = false;
X.logQueueFlush_();
ck('下一輪寫進去了、佇列清空', logRows()[0][col('logTime')] === '2026/12/24 12:00:00' && queued('pick').length === 0);

console.log('\n【別的排程正在寫：這一輪跳過，不會重複寫】');
reset(true);
X.markPickedBatch([{orderNo: 'N4', sku: 'A', action: 'pick', pickerId: 'S1', qty: 1, time: 't'}]);
CACHE['logqFlushBusyV1'] = '1';
ck('回報 busy、沒寫', X.logQueueFlush_().busy === true && queued('pick').length === 1);
delete CACHE['logqFlushBusyV1'];

console.log('\n【連線失敗回報：不拿全域鎖，排隊】');
reset(true);
ck('logNetFailures 在免鎖清單', !!X.NO_LOCK_ACTIONS.logNetFailures);
const r1 = JSON.parse(X.doPost({postData: {contents: JSON.stringify({action: 'logNetFailures',
  entries: [{time: '2026/12/24 上午10:07:00', action: 'markPickedBatch', message: 'Fetch is aborted', staffId: 'S05'}]})}}));
ck('回應正常、收到 1 筆', r1.ok && (r1.收到 === 1 || (r1.result && r1.result.收到 === 1)), r1);
ck('沒拿全域鎖、系統紀錄沒寫', LOCKS.script === 0 && SHEETS[X.SHEET_SYSLOG]._rows.length === 1, {LOCKS, n: SHEETS[X.SHEET_SYSLOG]._rows.length});
ck('在佇列裡', queued('net').length === 1);
X.logQueueFlush_();
const sl = SHEETS[X.SHEET_SYSLOG]._rows;
ck('排程在鎖裡寫進系統紀錄', sl.length === 2 && sl[1][X.SYSLOG_HEADER.indexOf('event')] === '連線失敗' && LOCKS.script >= 1, sl);
ck('佇列清空', queued('net').length === 0);

console.log('\n【大批次切成好幾格（一格上限 9KB）】');
reset(true);
const big = [];
for(let i = 0; i < 120; i++) big.push({orderNo: 'N7', sku: 'SKU' + i, action: 'pick', pickerId: 'S1', pickerName: '甲', qty: 1,
  baseName: '很長的品名'.repeat(10), time: '2026/12/24 13:' + String(i).padStart(3, '0')});
X.markPickedBatch(big);
const keys = Object.keys(PROPS).filter(k => k.indexOf('logq_pick_') === 0);
ck('切成多格、每格都在 9KB 以內', keys.length > 1 && keys.every(k => PROPS[k].length < 9000), keys.map(k => PROPS[k].length));
ck('讀回來 120 筆、順序沒亂', (() => { const q = queued('pick'); return q.length === 120 && q.every((r, i) => r[col('sku')] === 'SKU' + i); })());

console.log('\n【每日統計前先把佇列寫進去】');
reset(true);
X.markPickedBatch([{orderNo: 'N8', sku: 'A', action: 'pick', pickerId: 'S1', qty: 1, time: '2026/12/24 14:00:00'}]);
try{ X.computeDailyKpi_(); }catch(e){ /* 測試台沒有出貨紀錄等分頁，統計本身算不完沒關係 */ }
ck('佇列已寫進揀貨紀錄', queued('pick').length === 0 && logRows()[0][col('logTime')] === '2026/12/24 14:00:00', queued('pick'));

console.log(fail ? '\n有 ' + fail + ' 項沒過' : '\n全部通過');
process.exit(fail ? 1 : 0);
