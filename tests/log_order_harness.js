// 紀錄分頁「新的在最上面」的離線測試台
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/log_order_harness.js /tmp/CodeRun.js
//
// 驗：
//   1. 開關沒開之前照舊往下接（切換前不會一半在上一半在下）
//   2. 切換：出貨紀錄倒過來、同一次出貨的品項維持原本先後；揀貨紀錄倒過來；只做一次
//   3. 切換後：出貨／揀貨完成／緩揀／掃錯／點件都插在第 2 列，同一次出貨品項順序不變，
//      一批點件裡最後揀的在最上面
//   4. 讀的地方：APP 出貨紀錄清單仍是新到舊、同單出兩次以最新那次為準
//   5. 舊系統回寫紀錄依更新時間新到舊；被試算表轉成日期的時間欄讀回來是正常字串
//   6. 儀表板公式不再用 $2:$ 起算的範圍（第 2 列插入會被試算表自動改成 $3:$）
const fs = require('fs'), vm = require('vm');

function makeSheet(name, rows){
  const sh = {
    _name: name, _rows: rows.map(r => r.slice()), _maxRows: Math.max(rows.length, 1000), _fmtCleared: [],
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => r.length).concat([1])); },
    getMaxRows(){ return Math.max(this._maxRows, this._rows.length); },
    getMaxColumns(){ return 30; },
    insertRowsBefore(before, n){ const add = []; for(let i = 0; i < n; i++) add.push([]); this._rows.splice(before - 1, 0, ...add); this._maxRows += n; },
    insertRowsAfter(after, n){ const add = []; for(let i = 0; i < n; i++) add.push([]); this._rows.splice(after, 0, ...add); this._maxRows += n; },
    deleteRows(start, n){ this._rows.splice(start - 1, n); this._maxRows -= n; },
    getRange(r, c, nr, nc){
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const api = {
        getValues(){ const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = [];
          for(let j = 0; j < nc; j++) t.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]); o.push(t); } return o; },
        getDisplayValues(){ return api.getValues().map(x => x.map(String)); },
        getValue(){ return api.getValues()[0][0]; },
        setValues(v){ for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]);
            const row = sh._rows[r - 1 + i]; for(let j = 0; j < v[i].length; j++) row[c - 1 + j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); },
        clearContent(){ for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i]; if(row) for(let j = 0; j < nc; j++) row[c - 1 + j] = ''; } return api; },
        clearFormat(){ sh._fmtCleared.push([r, nr]); return api; },
        setNumberFormat(){ return api; }, setNote(){ return api; }, setFontWeight(){ return api; },
      };
      return api;
    },
    appendRow(v){ this._rows.push(v.slice()); },
    getProtections(){ return []; }, setName(n){ this._name = n; }, setFrozenRows(){},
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
const props = { getProperty: k => (PROPS[k] === undefined ? null : PROPS[k]), setProperty: (k, v) => { PROPS[k] = String(v); }, deleteProperty: k => { delete PROPS[k]; } };
const SHEETS = {};
const BACKEND = { getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS),
  insertSheet: n => (SHEETS[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei', getName: () => 'be', getId: () => 'be', getUrl: () => 'u' };
const pad = n => String(n).padStart(2, '0');
let CLOCK = new Date(2026, 11, 10, 9, 0, 0);
const sandbox = {
  console, Logger: { log(){} }, JSON, Date: class extends Date { constructor(...a){ if(a.length) super(...a); else super(CLOCK.getTime()); } static now(){ return CLOCK.getTime(); } },
  Session: { getEffectiveUser: () => ({ getEmail: () => 't@example.invalid' }), getScriptTimeZone: () => 'Asia/Taipei' },
  Utilities: { formatDate: (d, tz, f) => {
      const s = d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
      if(f === 'yyyy/MM/dd') return s.slice(0, 10);
      if(f === 'yyyyMMdd') return s.slice(0, 10).replace(/\//g, '');
      if(f === 'H') return String(d.getHours());
      return s; }, sleep(){} },
  CacheService: { getScriptCache: () => scriptCache },
  PropertiesService: { getScriptProperties: () => props },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  ScriptApp: { getProjectTriggers: () => [], WeekDay: { MONDAY: 1 }, TriggerSource: { CLOCK: 'CLOCK' } },
  ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
  HtmlService: {}, MimeType: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => BACKEND, openById: () => BACKEND, flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const SRC = fs.readFileSync(process.argv[2], 'utf8');
vm.runInContext(SRC
  + "\n;globalThis.__x = {SHEET_LOG, LOG_HEADER, HEADER_LABELS, SHEET_PICKLOG, PICKLOG_HEADER, SHEET_ORDERS, ORDERS_HEADER, statusToText,"
  + " SHEET_LEGACY_LEDGER, LEGACY_LEDGER_HEADER, LOG_NEWEST_TOP_PROP, LOG_NEWEST_TOP_SORT_PROP, logNewestTopMigrate_, logSortRows_, appendLogRow, markPickDone, setPickHold,"
  + " logPickScanMiss, markPickedBatch, getState, buildNativeStatusMap_, legacyReadLedger_, legacyWriteLedger_, legacyLedgerSorted_, orderIndexCacheClear_};\n",
  sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;
// 儀表板／顏色規則在假環境裡建不起來，換成記錄有沒有被叫到
let dashCalls = 0, colorCalls = 0;
vm.runInContext('setupDashboardSheet_ = function(){ globalThis.__dash(); }; setupLogSheetColors = function(){ globalThis.__color(); }; appendSysLog_ = function(){};', sandbox);
sandbox.__dash = () => dashCalls++;
sandbox.__color = () => colorCalls++;

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

const LH = X.LOG_HEADER, PH = X.PICKLOG_HEADER, OH = X.ORDERS_HEADER;
const lc = h => LH.indexOf(h), pc = h => PH.indexOf(h);
const logRow = (no, time, sku, req) => { const r = LH.map(() => ''); r[lc('orderNo')] = no; r[lc('time')] = time; r[lc('sku')] = sku; r[lc('requiredCount')] = req; r[lc('checkResult')] = '完成 ' + no + time; return r; };
const plRow = (no, t, act) => { const r = PH.map(() => ''); r[pc('orderNo')] = no; r[pc('logTime')] = t; r[pc('action')] = act; return r; };
const items = JSON.stringify([{sku: 'A', qty: 1}, {sku: 'B', qty: 1}]);
const orderRow = o => OH.map(h => o[h] === undefined ? '' : o[h]);

function setup(){
  Object.keys(SHEETS).forEach(k => delete SHEETS[k]);
  Object.keys(PROPS).forEach(k => delete PROPS[k]);
  vm.runInContext('_logNewestTop_ = null;', sandbox);
  SHEETS[X.SHEET_LOG] = makeSheet(X.SHEET_LOG, [LH.map(h => X.HEADER_LABELS[h] || h),
    logRow('O1', '2026/12/10 上午9:00:00', 'A', 2), logRow('O1', '2026/12/10 上午9:00:00', 'B', ''),
    logRow('O2', '2026/12/10 上午9:10:00', 'C', 1),
    logRow('O3', '2026/12/10 上午9:20:00', 'D', 3), logRow('O3', '2026/12/10 上午9:20:00', 'E', ''), logRow('O3', '2026/12/10 上午9:20:00', 'F', '')]);
  SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [PH.slice(), plRow('P1', '2026/12/10 08:00:00', '揀貨'), plRow('P2', '2026/12/10 08:05:00', '揀貨'), plRow('P3', '2026/12/10 08:10:00', '揀貨完成')]);
  SHEETS[X.SHEET_ORDERS] = makeSheet(X.SHEET_ORDERS, [OH.map(h => X.HEADER_LABELS[h] || h),
    orderRow({orderNo: 'N1', status: X.statusToText('pending'), itemsJson: items}),
    orderRow({orderNo: 'N2', status: X.statusToText('pending'), itemsJson: items})]);
  X.orderIndexCacheClear_();
}
const col = (sh, i) => SHEETS[sh]._rows.slice(1).filter(r => r.some(v => String(v) !== '')).map(r => r[i]);

console.log('【開關沒開】照舊往下接');
setup();
X.markPickDone({orderNo: 'N1', pickerId: 'S1', pickerName: '甲', time: '2026/12/10 08:20:00'});
ck('揀貨完成接在最底下', col(X.SHEET_PICKLOG, pc('orderNo')).join() === 'P1,P2,P3,N1', col(X.SHEET_PICKLOG, pc('orderNo')));
X.appendLogRow({orderNo: 'O4', time: '2026/12/10 上午9:30:00', items: [{sku: 'G'}, {sku: 'H'}], requiredCount: 2});
ck('出貨紀錄接在最底下', col(X.SHEET_LOG, lc('sku')).join() === 'A,B,C,D,E,F,G,H', col(X.SHEET_LOG, lc('sku')));
let st = X.getState();
ck('APP 出貨紀錄仍是新到舊', st.log.map(l => l.orderNo).join() === 'O4,O3,O2,O1', st.log.map(l => l.orderNo));

console.log('\n【切換】');
setup();
let r = X.logNewestTopMigrate_();
ck('回報排了幾列', r.ok && r.出貨紀錄 === 6 && r.揀貨紀錄 === 3, r);
ck('出貨紀錄依時間新到舊、組內品項順序不變', col(X.SHEET_LOG, lc('sku')).join() === 'D,E,F,C,A,B', col(X.SHEET_LOG, lc('sku')));
ck('需求件數仍在每組第一列', col(X.SHEET_LOG, lc('requiredCount')).join() === '3,,,1,2,', col(X.SHEET_LOG, lc('requiredCount')));
ck('揀貨紀錄依時間新到舊', col(X.SHEET_PICKLOG, pc('orderNo')).join() === 'P3,P2,P1', col(X.SHEET_PICKLOG, pc('orderNo')));
ck('儀表板與顏色規則都先重建', dashCalls === 1 && colorCalls === 1, [dashCalls, colorCalls]);
ck('開關打開', PROPS[X.LOG_NEWEST_TOP_PROP] === '1' && PROPS[X.LOG_NEWEST_TOP_SORT_PROP] === '1');
r = X.logNewestTopMigrate_();
ck('排程再跑一次什麼都不做', r.already && col(X.SHEET_PICKLOG, pc('orderNo')).join() === 'P3,P2,P1' && dashCalls === 1, r);

console.log('\n【現場實況：揀貨紀錄被手動排序過一段、後面又往下接、還有空白列】');
const mixed = [
  plRow('M1', '2026/8/27 上午10:20:56', '取消揀貨'), plRow('M2', '2026/8/10 下午3:53:15', '揀貨'),      // 手動排過：新到舊
  plRow('M3', '2026/12/9 下午3:51:22', '揀貨完成'), plRow('M4', '2026/12/3 下午1:50:19', '揀貨'),      // 再一段新到舊
  plRow('M5', '2026/12/10 上午10:56:48', '揀貨'), PH.map(() => ''), plRow('M6', '2026/12/10 上午11:49:09', '揀貨完成'),   // 之後往下接（舊到新），中間一列空白
  plRow('M7', '看不懂的時間', '揀貨')];
SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [PH.slice()].concat(mixed));
r = X.logNewestTopMigrate_(true);
let order = col(X.SHEET_PICKLOG, pc('orderNo'));
ck('依時間排：M6 M5 M3 M4 M1 M2，認不出時間的 M7 放最後', order.join() === 'M6,M5,M3,M4,M1,M2,M7', order);
ck('空白列不見了、總數不變', SHEETS[X.SHEET_PICKLOG]._rows.slice(1).filter(x => x.some(v => String(v) !== '')).length === 7 && r.揀貨紀錄 === 7, r);
X.logNewestTopMigrate_(true);
ck('選單重跑：結果一樣', col(X.SHEET_PICKLOG, pc('orderNo')).join() === 'M6,M5,M3,M4,M1,M2,M7');
// V1（倒過來那版）已經跑過、開關開著，但 V2 排序還沒做：排程要再排一次
delete PROPS[X.LOG_NEWEST_TOP_SORT_PROP];
SHEETS[X.SHEET_PICKLOG] = makeSheet(X.SHEET_PICKLOG, [PH.slice()].concat(mixed.slice().reverse()));
vm.runInContext('logNewestTopScheduled_();', sandbox);
ck('V1 倒錯了也會被 V2 排序救回來', col(X.SHEET_PICKLOG, pc('orderNo')).join() === 'M6,M5,M3,M4,M1,M2,M7', col(X.SHEET_PICKLOG, pc('orderNo')));
setup(); X.logNewestTopMigrate_();

console.log('\n【切換後寫入】都插在第 2 列');
X.appendLogRow({orderNo: 'O4', time: '2026/12/10 上午9:30:00', items: [{sku: 'G'}, {sku: 'H'}], requiredCount: 2});
ck('新的出貨在最上面、品項 G 在 H 前面', col(X.SHEET_LOG, lc('sku')).join() === 'G,H,D,E,F,C,A,B', col(X.SHEET_LOG, lc('sku')));
ck('需求件數在新那組的第一列', SHEETS[X.SHEET_LOG]._rows[1][lc('requiredCount')] === 2 && SHEETS[X.SHEET_LOG]._rows[2][lc('requiredCount')] === '');
ck('新插的列清掉沿用的表頭格式', SHEETS[X.SHEET_LOG]._fmtCleared.some(x => x[0] === 2 && x[1] === 2), SHEETS[X.SHEET_LOG]._fmtCleared);
X.markPickDone({orderNo: 'N1', pickerId: 'S1', pickerName: '甲', time: '2026/12/10 10:00:00'});
ck('揀貨完成在最上面', col(X.SHEET_PICKLOG, pc('orderNo'))[0] === 'N1');
X.setPickHold({orderNo: 'N2', hold: true, reason: '找不到', pickerId: 'S1', pickerName: '甲', time: '2026/12/10 10:01:00'});
ck('緩揀在最上面', col(X.SHEET_PICKLOG, pc('action'))[0] === '緩揀');
X.logPickScanMiss({code: 'ZZZ', orderNo: 'N2', time: '2026/12/10 10:02:00'});
ck('掃錯在最上面', col(X.SHEET_PICKLOG, pc('action'))[0] === '掃描不符');
X.markPickedBatch([
  {orderNo: 'N2', sku: 'A', action: 'pick', pickerId: 'S1', pickerName: '甲', time: '2026/12/10 10:03:00'},
  {orderNo: 'N2', sku: 'B', action: 'pick', pickerId: 'S1', pickerName: '甲', time: '2026/12/10 10:04:00'}]);
const times = col(X.SHEET_PICKLOG, pc('logTime'));
const hm = times.map(t => String(t).slice(11, 16));
ck('一批點件：最後揀的（10:04）在最上面，接著 10:03', hm[0] === '10:04' && hm[1] === '10:03', hm.slice(0, 4));
ck('整張揀貨紀錄由新到舊', hm.join() === '10:04,10:03,10:02,10:01,10:00,08:10,08:05,08:00', hm);

console.log('\n【讀的地方】');
st = X.getState();
ck('APP 出貨紀錄新到舊（不會被倒成舊到新）', st.log.map(l => l.orderNo).join() === 'O4,O3,O2,O1', st.log.map(l => l.orderNo));
ck('同一次出貨的品項順序不變', st.log[0].items.map(i => i.sku).join() === 'G,H', st.log[0].items);
X.appendLogRow({orderNo: 'O2', time: '2026/12/10 上午11:00:00', items: [{sku: 'C'}], requiredCount: 1, });
const nm = X.buildNativeStatusMap_();
ck('同一張單出兩次：舊核對表以最新那次為準', nm.O2 && nm.O2.time === '2026/12/10 上午11:00:00', nm.O2);

console.log('\n【舊系統回寫紀錄】');
const LGH = X.LEGACY_LEDGER_HEADER;
SHEETS[X.SHEET_LEGACY_LEDGER] = makeSheet(X.SHEET_LEGACY_LEDGER, [LGH.slice(),
  ['K1|A', 'K1', 'A', '甲', '2026/12/08 09:00:00', 'written', new Date(2026, 11, 8, 9, 0, 0)],   // 被試算表轉成日期的
  ['K2|A', 'K2', 'A', '乙', '2026/12/09 09:00:00', 'written', '2026/12/09 09:00:00'],
  ['K3|A', 'K3', 'A', '丙', '2026/12/07 09:00:00', 'written', '2026/12/07 09:00:00']]);
let led = X.legacyReadLedger_();
ck('日期型別的更新時間讀回來是 yyyy/MM/dd HH:mm:ss', led.map['K1|A'].updatedAt === '2026/12/08 09:00:00', led.map['K1|A']);
CLOCK = new Date(2026, 11, 10, 10, 0, 0);
X.legacyWriteLedger_(led, {'K4|B': {name: '丁', at: '2026/12/10 10:00:00', state: 'written'}, 'K3|A': {name: '丙', at: 'x', state: 'cleared'}});
const keys = () => SHEETS[X.SHEET_LEGACY_LEDGER]._rows.slice(1).filter(r => r[0]).map(r => r[0]);
ck('依更新時間新到舊：剛改的兩筆在上面', keys().join() === 'K4|B,K3|A,K2|A,K1|A', keys());
ck('列號跟著更新', led.map['K4|B'].row === 2 && led.map['K1|A'].row === 5, led.map);
ck('沒有多出或少掉列', keys().length === 4 && led.last === 5);
const before = JSON.stringify(SHEETS[X.SHEET_LEGACY_LEDGER]._rows);
X.legacyWriteLedger_(X.legacyReadLedger_(), {});
ck('沒有要改的就不寫', JSON.stringify(SHEETS[X.SHEET_LEGACY_LEDGER]._rows) === before);

console.log('\n【儀表板公式】');
const dash = SRC.slice(SRC.indexOf('function setupDashboardSheet_(){'));
const dashBody = dash.slice(0, dash.indexOf('\nfunction '));
const bad = dashBody.match(/\$\{(G|PL)\}!\$[A-Z]\$2:/g);
ck('出貨紀錄／揀貨紀錄不再用 $2:$ 起算（第 2 列插入會被改成 $3:$，最新那筆算不到）', !bad, bad);
ck('篩選「需求件數>0」時排除表頭（文字 > 0 在試算表是 TRUE）', !/FILTER\([^)]*\$\{G\}!\$R:\$R>0/.test(dashBody.replace(/ISNUMBER\(\$\{G\}!\$R:\$R\),\$\{G\}!\$R:\$R>0/g, 'OK')));
const colors = SRC.slice(SRC.indexOf('function setupLogSheetColors(){'));
ck('出貨紀錄顏色規則從第 1 列框起、排除表頭', /getRange\(1, 1, numRows, numCols\)/.test(colors.slice(0, 2000)) && /ROW\(\)>1/.test(colors.slice(0, 3000)));

console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n全部通過');
process.exit(fail ? 1 : 0);
