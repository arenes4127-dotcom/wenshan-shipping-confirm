// 調撥單重複匯入：擋住重複匯入、勾選框連點不會匯兩次、已經重複的可以清掉
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/transfer_dedupe_harness.js /tmp/CodeRun.js
// 全部在記憶體裡的假表上跑，不碰真的試算表。
const fs = require('fs'), vm = require('vm');

function makeSheet(name, rows){
  const sh = { _name: name, _rows: rows.map(r => r.slice()),
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => r.length).concat([1])); },
    getMaxRows(){ return Math.max(this._rows.length, 50); }, getMaxColumns(){ return 12; }, setFrozenRows(){}, setColumnWidth(){},
    appendRow(v){ const at = this.getLastRow(); this._rows[at] = v.slice(); },
    getRange(r, c, nr, nc){
      if(typeof r === 'string'){ const m = /^([A-Z])(\d+)$/.exec(r); c = m[1].charCodeAt(0) - 64; r = +m[2]; }
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const api = {
        getValues(){ const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r-1+i] || []; const t = []; for(let j = 0; j < nc; j++) t.push(row[c-1+j] === undefined ? '' : row[c-1+j]); o.push(t); } return o; },
        getDisplayValues(){ return api.getValues().map(x => x.map(v => String(v))); },
        getValue(){ return api.getValues()[0][0]; },
        setValues(v){ for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]); if(!sh._rows[r-1+i]) sh._rows[r-1+i] = []; for(let j = 0; j < v[i].length; j++) sh._rows[r-1+i][c-1+j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); },
        clearContent(){ for(let i = 0; i < nr; i++){ const row = sh._rows[r-1+i]; if(row) for(let j = 0; j < nc; j++) row[c-1+j] = ''; } return api; },
        setNumberFormat(){ return api; }, setFontWeight(){ return api; }, setFontColor(){ return api; }, setNote(){ return api; }, setBackground(){ return api; }, setFontSize(){ return api; },
        insertCheckboxes(){ return api; }, getA1Notation(){ return String.fromCharCode(64 + c) + r; },
        getSheet(){ return sh; },
      };
      return api;
    },
  };
  return sh;
}
const SHEETS = {};
const SS = { getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS),
  insertSheet: n => (SHEETS[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei' };
let clock = new Date(2026, 11, 8, 10, 0, 0).getTime();
const pad = n => String(n).padStart(2, '0');
const fmt = (d, f) => f === 'yyyyMMddHHmmss'
  ? d.getFullYear() + pad(d.getMonth()+1) + pad(d.getDate()) + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
  : f === 'yyyy/MM/dd' ? d.getFullYear() + '/' + pad(d.getMonth()+1) + '/' + pad(d.getDate())
  : d.getFullYear() + '/' + pad(d.getMonth()+1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
class FakeDate extends Date { constructor(...a){ if(a.length) super(...a); else super(clock); } static now(){ return clock; } }
const CACHE = {};
const sandbox = { console, Logger: {log(){}}, Date: FakeDate,
  Utilities: { formatDate: (d, tz, f) => fmt(d, f), sleep(){} },
  CacheService: { getScriptCache: () => ({ get: k => CACHE[k] || null, put: (k, v) => { CACHE[k] = v; }, remove: k => { delete CACHE[k]; } }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty(){} }) },
  ScriptApp: { getProjectTriggers: () => [] }, ContentService: {}, HtmlService: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => SS, openById: () => { throw new Error('不該開外部檔案'); }, flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8'), sandbox);
sandbox.mirrorTransferToWorkspace_ = () => ({ok: true});
sandbox.TRANSFER_HEADER = vm.runInContext('TRANSFER_HEADER', sandbox);
sandbox.TRANSFERLOG_HEADER = vm.runInContext('TRANSFERLOG_HEADER', sandbox);
sandbox.mirrorTransferToWorkspaceDebounced_ = () => ({ok: true});

let fail = 0;
const ck = (c, m, x) => { console.log((c ? '✅ ' : '❌ ') + m + (c || x === undefined ? '' : '　' + JSON.stringify(x))); if(!c) fail++; };

// 暫存分頁：B2 人員、E2 勾選框、第 6 列表頭
const stage = SHEETS['調撥單匯入'] = makeSheet('調撥單匯入', []);
const paste = rows => {
  stage.getRange(6, 1, 1, 4).setValues([['品號', '品名', '規格', '數量']]);
  stage.getRange(7, 1, rows.length, 4).setValues(rows);
  stage.getRange('B2').setValue('陳');
};
const TR = () => sandbox.readRows('調撥單', sandbox.TRANSFER_HEADER);
const DOC = [['A1', '襪子', '紅', 2], ['B2', '帽子', '', 1], ['C3', '傘', '黑', 3]];

console.log('【第一次匯入】');
paste(DOC);
let msg = sandbox.importTransferStage_(stage, '陳');
ck(/已匯入 3 個品項/.test(msg), '匯入 3 項', msg);

console.log('\n【同一張再貼一次 → 擋下來】');
clock += 3600e3;
paste(DOC);
msg = sandbox.importTransferStage_(stage, '陳');
ck(/沒有匯入/.test(msg) && /一模一樣/.test(msg), '擋下並說明跟哪一批一樣', msg);
ck(TR().length === 3, '調撥單還是 3 列');
ck(stage.getRange('A7').getValue() === 'A1', '暫存區沒被清掉（資料還在）');
ck(stage.getRange('A3').getValue() === '允許重複匯入', '出現「允許重複匯入」勾選框');

console.log('\n【順序不同、內容一樣 → 也擋】');
paste([DOC[2], DOC[0], DOC[1]]);
ck(/沒有匯入/.test(sandbox.importTransferStage_(stage, '陳')), '照擋');

console.log('\n【內容不一樣 → 正常匯入】');
paste([['A1', '襪子', '紅', 2], ['B2', '帽子', '', 1], ['C3', '傘', '黑', 4]]);
ck(/已匯入 3/.test(sandbox.importTransferStage_(stage, '陳')), '數量不同就是另一張，照常匯入');
ck(TR().length === 6, '調撥單 6 列');

console.log('\n【勾「允許重複匯入」→ 放行一次】');
clock += 1000;
paste(DOC);
stage.getRange('B3').setValue(true);
ck(/已匯入 3/.test(sandbox.importTransferStage_(stage, '陳')), '放行');
ck(stage.getRange('B3').getValue() === false, '勾選自動取消（只放行這一次）');

console.log('\n【勾選框連點：onEdit 觸發兩次只匯一次】');
for(const k in SHEETS) if(k === '調撥單') delete SHEETS[k];
clock += 86400e3 * 30;   // 超過比對天數，跟上面那些無關
const DOC2 = [['D4', '包', '', 1], ['E5', '鞋', '42', 2]];
paste(DOC2);
stage.getRange('E2').setValue(true);
const ev = {range: stage.getRange('E2')};
sandbox.onEdit(ev);
sandbox.onEdit(ev);   // 第二次：勾選框已經被第一次彈回 false
ck(TR().length === 2, '只匯入 2 列', TR().length);
ck(/已匯入 2/.test(stage.getRange('F2').getValue()), '結果訊息是第一次的（沒被第二次蓋掉）', stage.getRange('F2').getValue());

console.log('\n【清理：已經重複的（不同批次，後面那份一件都沒掃）】');
for(const k in SHEETS) if(k === '調撥單' || k === '調撥驗收紀錄') delete SHEETS[k];
const H = sandbox.TRANSFER_HEADER;
const row = o => H.map(h => o[h] === undefined ? '' : o[h]);
const base = {baseName: '', spec: '', unit: '', reason: '', price: '', priceTotal: '', extraNote: '', importedBy: '陳'};
const tr = makeSheet('調撥單', [H]);
SHEETS['調撥單'] = tr;
const put = (batch, at, sku, qty, scanned, status) => tr.appendRow(row(Object.assign({}, base,
  {batchId: batch, importedAt: at, sku, qty, scannedQty: scanned, status, doneAt: status === 'done' ? at : ''})));
put('TR20261208100000', '2026/12/08 10:00:00', 'A1', 2, 2, 'done');
put('TR20261208100000', '2026/12/08 10:00:00', 'B2', 1, 0, 'open');
put('TR20261208100000', '2026/12/08 10:00:00', 'C3', 3, 3, 'done');
put('TR20261208100512', '2026/12/08 10:05:12', 'A1', 2, 0, 'open');
put('TR20261208100512', '2026/12/08 10:05:12', 'B2', 1, 0, 'open');
put('TR20261208100512', '2026/12/08 10:05:12', 'C3', 3, 1, 'open');   // 多掃到 1 件（貨真的多來）
// 另一張無關的調撥單，不能被動到
put('TR20261208110000', '2026/12/08 11:00:00', 'Z9', 5, 0, 'open');
const before = JSON.stringify(tr._rows);
let r = sandbox.transferDedupe_(true);
ck(r.重複的匯入.length === 1 && r.會放棄 === 2 && r.要人判斷 === 1, '預覽：找到 1 組重複，放棄 2 列、1 列留給人判斷', r);
ck(JSON.stringify(tr._rows) === before, '預覽沒有寫入');
r = sandbox.transferDedupe_(false);
const rows = TR(), at = n => rows.find(x => x._row === n);
ck(at(5).status === 'cancelled' && at(6).status === 'cancelled', '重複那份 A1、B2 放棄', [at(5).status, at(6).status]);
ck(at(7).status === 'open' && Number(at(7).scannedQty) === 1, 'C3 原那份已收滿，多掃的 1 件留在重複那份（不放棄）', at(7));
ck(at(2).status === 'done' && at(3).status === 'open' && at(4).status === 'done', '保留那份照舊', [at(2).status, at(3).status, at(4).status]);
ck(at(8).status === 'open', '無關的調撥單沒被動到');
ck(sandbox.readRows('調撥驗收紀錄', sandbox.TRANSFERLOG_HEADER).filter(l => l.checkResult === 'cancelled').length === 2, '驗收紀錄留 2 筆放棄紀錄');
ck(sandbox.transferDedupe_(true).會放棄 === 0, '再跑一次：沒有東西要放棄');

console.log('\n【清理：同一秒觸發兩次（同一個批次編號，內容接著重複一遍）】');
delete SHEETS['調撥單'];
const tr2 = makeSheet('調撥單', [H]); SHEETS['調撥單'] = tr2;
const put2 = (sku, qty, scanned, status) => tr2.appendRow(row(Object.assign({}, base,
  {batchId: 'TR20261208140000', importedAt: '2026/12/08 14:00:00', sku, qty, scannedQty: scanned, status})));
put2('D4', 1, 1, 'done'); put2('E5', 2, 1, 'open'); put2('D4', 1, 0, 'open'); put2('E5', 2, 1, 'open');
r = sandbox.transferDedupe_(false);
const rows2 = sandbox.readRows('調撥單', H), at2 = n => rows2.find(x => x._row === n);
ck(r.會放棄 === 2, '認得出同一批裡重複了一遍，放棄後半', r);
ck(at2(3).status === 'done' && Number(at2(3).scannedQty) === 2, 'E5：後半掃到的 1 件併進前半，前半收滿', at2(3));
ck(at2(4).status === 'cancelled' && at2(5).status === 'cancelled', '後半兩列放棄');

console.log(fail ? '\n失敗 ' + fail + ' 項' : '\n全部通過');
process.exit(fail ? 1 : 0);
