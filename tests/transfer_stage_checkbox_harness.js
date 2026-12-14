// 調撥單匯入：「確認匯入」E2 的勾選框不見了要自己補回來（2026-12-14 現場截圖：E2 只剩空白一格）
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/transfer_stage_checkbox_harness.js /tmp/CodeRun.js
const fs = require('fs'), vm = require('vm');

const CELLS = {};   // A1 -> {value, box, inserts}
function cell(a1){ return CELLS[a1] || (CELLS[a1] = {value: '', box: false, inserts: 0}); }
const STAGE = {
  getName: () => '調撥單匯入',
  getRange: a1 => {
    const c = cell(a1);
    const api = {
      getA1Notation: () => a1, getSheet: () => STAGE,
      getValue: () => c.value,
      setValue: v => { c.value = v; return api; },
      getDataValidation: () => c.box ? {getCriteriaType: () => 'CHECKBOX'} : (c.otherDv ? {getCriteriaType: () => 'LIST'} : null),
      insertCheckboxes: () => { c.box = true; c.inserts++; return api; },
    };
    return api;
  },
};
const SS = { getSheetByName: n => n === '調撥單匯入' ? STAGE : null, getSpreadsheetTimeZone: () => 'Asia/Taipei' };
const sandbox = { console, Logger: {log(){}}, Date,
  Utilities: { formatDate: () => '2026/12/14 10:00:00', sleep(){} },
  CacheService: { getScriptCache: () => ({ get: () => null, put(){}, remove(){}, removeAll(){}, getAll: () => ({}), putAll(){} }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty(){} }) },
  ScriptApp: { getProjectTriggers: () => [] }, ContentService: {}, HtmlService: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => SS, openById: () => SS, flush(){},
    DataValidationCriteria: { CHECKBOX: 'CHECKBOX', VALUE_IN_LIST: 'LIST' } },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8') + '\n;globalThis.__x = {transferStageEnsureCheckbox_, onEdit};', sandbox);
const X = sandbox.__x;
let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

console.log('【E2 的勾選框不見了】');
cell('E2').value = '';
ck('補回來', X.transferStageEnsureCheckbox_(null) === true && cell('E2').box && cell('E2').value === false, cell('E2'));
ck('還在就不動（不重複插、不改值）', X.transferStageEnsureCheckbox_(null) === false && cell('E2').inserts === 1);

console.log('\n【有人把資料貼到第 2 列，蓋掉了勾選框】下一次編輯這一頁就補回來');
cell('E2').box = false; cell('E2').otherDv = true; cell('E2').value = '1';
X.onEdit({range: STAGE.getRange('A7')});   // 貼資料觸發的編輯（不是 E2）
ck('編輯這一頁的任何一格：E2 勾選框補回、值是沒勾', cell('E2').box && cell('E2').value === false && cell('E2').inserts === 2, cell('E2'));

console.log('\n【別的分頁、或沒有這一頁】不出錯');
ck('沒有「調撥單匯入」分頁：回 false，不丟錯', (function(){ const old = SS.getSheetByName; SS.getSheetByName = () => null; const r = X.transferStageEnsureCheckbox_(null); SS.getSheetByName = old; return r === false; })());

console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n全部通過');
process.exit(fail ? 1 : 0);
