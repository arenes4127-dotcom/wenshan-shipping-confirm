// 舊揀貨系統回寫（文山出貨資料「出貨訂單資料」的 AA/AB）離線測試台
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/legacy_pick_harness.js /tmp/CodeRun.js
//
// 舊系統那本試算表在這裡是假的（記憶體裡的表格），不會碰到任何真的 Google 試算表。
// 要驗的都是「不影響舊系統」那幾條規則：
//   只寫 AA、AB；有名字不蓋；揀齊才寫；取消只清自己寫的；列位移照樣對得上；預設關閉；預覽不寫。
const fs = require('fs'), vm = require('vm');

function makeSheet(name, rows){
  const sh = {
    _name: name, _rows: rows.map(r => r.slice()), _writes: [],
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => r.length).concat([1])); },
    clearContents(){ this._rows = []; return this; },
    getRange(r, c, nr, nc){
      if(typeof r === 'string') throw new Error('A1 not supported in mock');
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const read = () => { const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = [];
        for(let j = 0; j < nc; j++){ const v = row[c - 1 + j]; t.push(v === undefined ? '' : v); } o.push(t); } return o; };
      const api = {
        getValues: read,
        getDisplayValues(){ return read().map(row => row.map(v => v instanceof Date ? 'DATE' : String(v))); },
        getDisplayValue(){ return api.getDisplayValues()[0][0]; },
        getValue(){ return read()[0][0]; },
        setValues(v){ sh._writes.push({r, c, nr: v.length, nc: v[0].length});
          for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]);
            const row = sh._rows[r - 1 + i]; for(let j = 0; j < v[i].length; j++) row[c - 1 + j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); },
        clearContent(){ sh._writes.push({r, c, nr, nc, clear: true});
          for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i]; if(row) for(let j = 0; j < nc; j++) row[c - 1 + j] = ''; } return api; },
        setNumberFormat(){ return api; }, setNote(){ return api; },
        createTextFinder(text){
          const tf = { _whole: false, matchEntireCell(b){ tf._whole = b; return tf; },
            findAll(){ const out = []; for(let i = 0; i < nr; i++){ const v = String((sh._rows[r - 1 + i] || [])[c - 1] ?? '');
              if(tf._whole ? v === text : v.indexOf(text) >= 0) out.push({getRow: () => r + i}); } return out; } };
          return tf;
        },
      };
      return api;
    },
    appendRow(v){ this._rows.push(v.slice()); },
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
const SHEETS = {}, LEGACY_SHEETS = {};
const BACKEND = { getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS),
  insertSheet: n => (SHEETS[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei', getName: () => 'be', getId: () => 'be' };
const LEGACY = { getSheetByName: n => LEGACY_SHEETS[n] || null, getId: () => 'legacy' };
let openedIds = [];
const sandbox = {
  console, Logger: { log(){} }, Date,
  Session: { getEffectiveUser: () => ({ getEmail: () => 't@e.com' }) },
  Utilities: { formatDate: (d, tz, f) => f === 'H' ? '10' : '2026/12/02 10:00:00', sleep(){} },
  CacheService: { getScriptCache: () => scriptCache },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in PROPS ? PROPS[k] : null), setProperty: (k, v) => { PROPS[k] = v; } }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }), getUserLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  ScriptApp: { getProjectTriggers: () => [], WeekDay: { MONDAY: 1 }, TriggerSource: { CLOCK: 'CLOCK' } },
  ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
  HtmlService: {}, MimeType: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => BACKEND, flush(){},
    openById: id => { openedIds.push(id); return id === '14pIz63eSCutMgmufNdpfWQHPfVbWCc5bxAFhA7YLt88' ? LEGACY : BACKEND; } },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {ORDERS_HEADER, HEADER_LABELS, SHEET_ORDERS, SHEET_PICKLOG, SHEET_STAFF, STAFF_HEADER, statusToText,"
  + " markPickedBatch, setPickHold, getState, orderIndexCacheClear_, legacyPickSyncAll_, legacyPickPlan_, legacyApplyPlan_,"
  + " legacyPickMode_, SHEET_LEGACY_LEDGER, SHEET_LEGACY_PREVIEW, legacyAtToDate_, PICK_HOLD_KEY};\n",
  sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

// ---- 我們的後端：訂單、人員 ----
const H = X.ORDERS_HEADER, disp = H.map(h => X.HEADER_LABELS[h] || h);
const orderRow = o => H.map(h => o[h] === undefined ? '' : o[h]);
SHEETS[X.SHEET_ORDERS] = makeSheet(X.SHEET_ORDERS, [disp,
  orderRow({orderNo: 'O1', status: X.statusToText('pending'), itemsJson: JSON.stringify([{sku: 'A1', qty: 1}, {sku: 'B1', qty: 3}])}),
  orderRow({orderNo: 'O2', status: X.statusToText('pending'), itemsJson: JSON.stringify([{sku: 'C2', qty: 1}])}),
  orderRow({orderNo: 'O3', status: X.statusToText('pending'), itemsJson: JSON.stringify([{sku: 'D3', qty: 1}])}),
]);
X.orderIndexCacheClear_();
SHEETS[X.SHEET_STAFF] = makeSheet(X.SHEET_STAFF, [['編號', '姓名'], ['S03', '陳'], ['S07', '林']]);

// ---- 舊系統：出貨訂單資料（39 欄 A～AM，E=訂單、H=品號、AA=撿貨人、AB=撿貨時間） ----
function legacyRow(order, sku, aa, ab){
  const r = []; for(let i = 0; i < 39; i++) r.push('x' + i + '-' + order + sku);
  r[4] = order; r[7] = sku; r[26] = aa || ''; r[27] = ab || '';
  r[34] = '已包貨'; r[36] = '包貨人甲';        // 包貨欄位：我們絕對不能動
  return r;
}
const header = []; for(let i = 0; i < 39; i++) header.push('h' + i);
function buildLegacy(list){
  LEGACY_SHEETS['出貨訂單資料'] = makeSheet('出貨訂單資料', [header].concat(list.map(a => legacyRow.apply(null, a))));
  return LEGACY_SHEETS['出貨訂單資料'];
}
let L = buildLegacy([['O1', 'A1'], ['O1', 'B1'], ['O2', 'C2', '王小明', 'OLD'], ['O3', 'D3'], ['O9', 'Z9']]);
const snapshot = () => JSON.stringify(L._rows.map(r => r.filter((v, j) => j !== 26 && j !== 27)));
const before = snapshot();
const aa = (order, sku) => { const r = L._rows.find(x => x[4] === order && x[7] === sku); return r ? r[26] : undefined; };
const ab = (order, sku) => { const r = L._rows.find(x => x[4] === order && x[7] === sku); return r ? r[27] : undefined; };

console.log('【預設關閉】揀貨不會碰舊系統');
ck('沒設定過＝關閉', X.legacyPickMode_() === 'off');
openedIds = [];
X.markPickedBatch([{orderNo: 'O1', sku: 'A1', action: 'pick', pickerId: 'S03', qty: 1, time: '2026/12/02 10:01:00'}]);
ck('關閉時揀貨不會打開舊系統那本', !openedIds.includes('14pIz63eSCutMgmufNdpfWQHPfVbWCc5bxAFhA7YLt88'), openedIds);
ck('舊系統 AA 還是空的', aa('O1', 'A1') === '');

console.log('\n【預覽】只算不寫');
X.markPickedBatch([
  {orderNo: 'O1', sku: 'B1', action: 'pick', pickerId: 'S03', qty: 3, n: 2, time: '2026/12/02 10:02:00'},   // 部分揀
  {orderNo: 'O2', sku: 'C2', action: 'pick', pickerId: 'S07', qty: 1, time: '2026/12/02 10:03:00'},         // 舊系統已有人
]);
let r = X.legacyPickSyncAll_(true);
ck('預覽：要寫 1 格（O1/A1）、略過 1 格（O2 舊系統已有王小明）', r.ok && r.要寫入 === 1 && r.略過 === 1 && r.已寫入 === 0, r);
ck('預覽完舊系統一格都沒變', L._writes.length === 0 && aa('O1', 'A1') === '', L._writes);
const pv = SHEETS[X.SHEET_LEGACY_PREVIEW];
ck('預覽分頁有明細', pv && pv._rows.some(x => x[0] === '寫入' && x[1] === 'O1' && x[2] === 'A1' && x[5] === '陳'), pv && pv._rows);

console.log('\n【開啟】整張比對寫入');
PROPS.legacyPickMode = 'on';
r = X.legacyPickSyncAll_(false);
ck('寫入 1 格', r.ok && r.已寫入 === 1, r);
ck('O1/A1：AA＝陳（人員名，不是編號）', aa('O1', 'A1') === '陳', aa('O1', 'A1'));
const t = ab('O1', 'A1');
ck('O1/A1：AB 是 Date，時間＝揀貨時間 10:01', t instanceof Date && t.getHours() === 10 && t.getMinutes() === 1, String(t));
ck('部分揀（3 件只揀 2）不寫', aa('O1', 'B1') === '');
ck('舊系統已有撿貨人不覆蓋', aa('O2', 'C2') === '王小明' && ab('O2', 'C2') === 'OLD');
ck('AA、AB 以外的欄位（含包貨欄）完全沒變', snapshot() === before);
ck('每次寫入都只寫 AA:AB 兩格', L._writes.every(w => w.c === 27 && w.nc <= 2 && w.nr === 1), L._writes);
ck('回寫紀錄有 O1|A1＝written', SHEETS[X.SHEET_LEGACY_LEDGER]._rows.some(x => x[0] === 'O1|A1' && x[5] === 'written'));

console.log('\n【揀貨當下即時回寫】只處理這一批的訂單');
L._writes.length = 0;
X.markPickedBatch([{orderNo: 'O1', sku: 'B1', action: 'pick', pickerId: 'S03', qty: 3, n: 3, time: '2026/12/02 10:05:00'}]);
ck('B1 揀齊（n=3）→ 馬上寫入', aa('O1', 'B1') === '陳', aa('O1', 'B1'));
ck('只寫了 O1 的列', L._writes.every(w => L._rows[w.r - 1][4] === 'O1'), L._writes);

X.markPickedBatch([{orderNo: 'O3', sku: 'D3', action: 'pick', pickerId: 'S07', qty: 1, time: '2026/12/02 10:06:00'}]);
ck('O3/D3 揀 → 林', aa('O3', 'D3') === '林');

console.log('\n【緩揀】不算揀齊');
X.setPickHold({orderNo: 'O3', hold: true, reason: '數量不足', pickerId: 'S07', time: '2026/12/02 10:07:00'});
ck('緩揀標記不會被當成品號寫進舊系統', !L._rows.some(x => x[26] && x[7] === X.PICK_HOLD_KEY));

console.log('\n【取消】只清自己寫的');
X.markPickedBatch([{orderNo: 'O1', sku: 'A1', action: 'unpick', pickerId: 'S03', time: '2026/12/02 10:08:00'}]);
ck('新系統取消 A1 → 舊系統 AA、AB 清掉', aa('O1', 'A1') === '' && ab('O1', 'A1') === '');
// 舊系統的人把 D3 改成自己的名字之後，新系統取消 → 不能清
L._rows.find(x => x[4] === 'O3' && x[7] === 'D3')[26] = '王小明';
X.markPickedBatch([{orderNo: 'O3', sku: 'D3', action: 'unpick', pickerId: 'S07', time: '2026/12/02 10:09:00'}]);
ck('舊系統的人改過的名字，新系統取消也不清', aa('O3', 'D3') === '王小明');
// O2/C2 本來就是舊系統的王小明；新系統取消自己的揀貨也不能清
X.markPickedBatch([{orderNo: 'O2', sku: 'C2', action: 'unpick', pickerId: 'S07', time: '2026/12/02 10:10:00'}]);
X.legacyPickSyncAll_(false);
ck('舊系統自己揀的，新系統怎麼取消都不清', aa('O2', 'C2') === '王小明' && ab('O2', 'C2') === 'OLD');
ck('包貨欄位還是原樣', snapshot() === before);

console.log('\n【舊系統按了同步、列整個位移】用訂單＋品號重新找');
X.markPickedBatch([{orderNo: 'O1', sku: 'A1', action: 'pick', pickerId: 'S03', qty: 1, time: '2026/12/02 10:11:00'}]);
// 同步把整片重寫：順序打亂、前面多了別張單；AA 是 V2 繞回來的（A1 有、B1 這次沒繞回來）
L = buildLegacy([['O7', 'Q7'], ['O8', 'Q8'], ['O1', 'B1', ''], ['O3', 'D3', '王小明'], ['O1', 'A1', '陳']]);
r = X.legacyPickSyncAll_(false);
ck('B1 沒繞回來被洗掉 → 補寫回去', aa('O1', 'B1') === '陳', aa('O1', 'B1'));
ck('A1 本來就在 → 不重寫', r.已寫入 === 1, r);
ck('O7/O8 完全沒動', aa('O7', 'Q7') === '' && aa('O8', 'Q8') === '');

console.log('\n【搶寫】比對完到寫入之間，舊系統剛好有人按了');
const plan = X.legacyPickPlan_([{row: 2, key: 'O7|Q7', aa: ''}], {'O7|Q7': {name: '陳', at: '2026/12/02 10:20:00'}}, {}, null);
L._rows[1][26] = '舊系統的人';
const ap = X.legacyApplyPlan_(L, plan);
ck('讓給舊系統，不蓋', ap.raced === 1 && ap.wrote === 0 && L._rows[1][26] === '舊系統的人', ap);
ck('沒寫成的不記成「我們寫的」', !plan.ledgerUpd['O7|Q7'], plan.ledgerUpd);

console.log('\n【反方向】揀貨畫面顯示舊系統已揀');
L = buildLegacy([['O1', 'A1', '陳'], ['O1', 'B1', '陳'], ['O3', 'D3', '王小明'], ['O2', 'C2', '王小明']]);
X.legacyPickSyncAll_(false);
const st = X.getState({lean: true});
const it = (no, sku) => st.orders[no].items.find(i => i.sku === sku);
ck('O3/D3：顯示舊系統已揀＝王小明', it('O3', 'D3').legacyPicker === '王小明', it('O3', 'D3'));
ck('O1/A1：我們自己寫的不顯示成舊系統已揀', !it('O1', 'A1').legacyPicker, it('O1', 'A1'));
PROPS.legacyPickMode = 'off';
L._rows[1][26] = '';                                  // O1/A1 舊系統那邊被清掉
X.legacyPickSyncAll_(false);
ck('關閉回寫時：只讀不寫（被清掉的不會補）', L._rows[1][26] === '');
ck('關閉回寫時：舊系統已揀照樣顯示', X.getState({lean: true}).orders.O3.items[0].legacyPicker === '王小明');

const hm = s => { const d = X.legacyAtToDate_(s); return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + d.getMinutes() + ':' + d.getSeconds(); };
ck('前端格式「2026/12/2 下午3:05:09」→ 15:05:09', hm('2026/12/2 下午3:05:09') === '2026/12/2 15:5:9', hm('2026/12/2 下午3:05:09'));
ck('「上午12:10:00」→ 0:10', hm('2026/12/2 上午12:10:00') === '2026/12/2 0:10:0', hm('2026/12/2 上午12:10:00'));
ck('「下午12:10:00」→ 12:10', hm('2026/12/2 下午12:10:00') === '2026/12/2 12:10:0');
ck('後端格式「2026/12/02 09:07:05」', hm('2026/12/02 09:07:05') === '2026/12/2 9:7:5');
ck('認不出來的字串不會爆', X.legacyAtToDate_('亂寫') instanceof Date);

console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n舊系統回寫全部通過');
process.exit(fail ? 1 : 0);
