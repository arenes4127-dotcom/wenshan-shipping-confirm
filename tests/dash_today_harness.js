// 儀表板／KPI統計「不用 TODAY()、改讀今天那一格」的離線測試台（後端 2026-12-24.256）
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/dash_today_harness.js /tmp/CodeRun.js
//
// 真的跑 setupDashboardSheet_、setupKpiSheet_（假試算表：所有格式方法都吞掉，只記公式和值），驗：
//   1. 產生的公式沒有任何一個含 TODAY()；原本用到今天的改成讀 '儀表板'!$AA$1
//   2. 剩下的 NOW() 只在便宜的那兩格（本頁最後計算時間、掃描中已經過幾分鐘），不在整欄掃的公式裡
//   3. 今天那一格寫的是今天（台北時區）的日期
//   4. 排程：日期對就不寫；換日、被清掉才寫
//   5. 部署後第一次排程：儀表板、KPI統計各重建一次，之後不再重建
const fs = require('fs'), vm = require('vm');

const FORMULAS = {};   // 'sheet!key' -> formula
const VALUES = {};
const NOTES = {};
let WRITES = 0;
function proxyChain(onCall){
  const p = new Proxy(function(){}, {
    get(_, prop){ if(prop === 'then') return undefined; return function(...a){ const r = onCall && onCall(prop, a); return r === undefined ? p : r; }; },
    apply(){ return p; },
  });
  return p;
}
function makeSheet(name){
  const sh = {
    _name: name,
    getName(){ return name; },
    getMaxRows(){ return 100; }, getMaxColumns(){ return 30; },
    getLastRow(){ return name === '每日統計' ? 3 : 1; }, getLastColumn(){ return name === '每日統計' ? HEADER_DAILY.length : 1; },
    getRange(a, b, c, d){
      const key = typeof a === 'string' ? a : (a + ',' + b + (c ? ',' + c + ',' + d : ''));
      const full = name + '!' + key;
      return proxyChain(function(prop, args){
        if(prop === 'setFormula'){ FORMULAS[full] = args[0]; return; }
        if(prop === 'setFormulas'){ args[0].forEach((row, i) => row.forEach((f, j) => { FORMULAS[full + '#' + i + ',' + j] = f; })); return; }
        if(prop === 'setValue'){ VALUES[full] = args[0]; WRITES++; return; }
        if(prop === 'setValues'){ VALUES[full] = args[0]; return; }
        if(prop === 'setNote'){ NOTES[full] = args[0]; return; }
        if(prop === 'getValue') return VALUES[full] === undefined ? '' : VALUES[full];
        if(prop === 'getValues' || prop === 'getDisplayValues'){
          if(name === '每日統計') return [HEADER_DAILY];
          return [['']];
        }
      });
    },
  };
  return new Proxy(sh, { get(t, prop){ if(prop in t) return t[prop]; return function(){ return proxyChain(); }; } });
}
const SHEETS = {};
const PROPS = {};
const props = { getProperty: k => (PROPS[k] === undefined ? null : PROPS[k]), setProperty: (k, v) => { PROPS[k] = String(v); }, deleteProperty: k => { delete PROPS[k]; },
  getProperties: () => Object.assign({}, PROPS), setProperties: o => Object.assign(PROPS, o) };
const BACKEND = {
  getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS),
  insertSheet: n => (SHEETS[n] = makeSheet(n)), getSpreadsheetTimeZone: () => 'Asia/Taipei', getName: () => 'be', getId: () => 'be', getUrl: () => 'u',
};
let CLOCK = new Date(2026, 11, 24, 11, 0, 0);
const pad = n => String(n).padStart(2, '0');
const sandbox = {
  console, Logger: { log(){} },
  Date: class extends Date { constructor(...a){ if(a.length) super(...a); else super(CLOCK.getTime()); } static now(){ return CLOCK.getTime(); } },
  Session: { getEffectiveUser: () => ({ getEmail: () => 't@example.invalid' }) },
  Utilities: { formatDate: (d) => d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()), sleep(){} },
  CacheService: { getScriptCache: () => ({ get: () => null, put(){}, remove(){} }) },
  PropertiesService: { getScriptProperties: () => props },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  ScriptApp: { getProjectTriggers: () => [], WeekDay: { MONDAY: 1 }, TriggerSource: { CLOCK: 'CLOCK' } },
  ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
  HtmlService: {}, MimeType: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => BACKEND, openById: () => BACKEND, flush(){},
    newConditionalFormatRule: () => proxyChain(), BorderStyle: {}, WrapStrategy: {} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const SRC = fs.readFileSync(process.argv[2], 'utf8');
vm.runInContext(SRC + "\n;globalThis.__x = {SHEET_DASHBOARD, SHEET_DAILY_STATS, setupDashboardSheet_, setupKpiSheet_, dashTodayTick_, dashTodayMigrate_,"
  + " dashTodayScheduled_, DASH_TODAY_CELL, DASH_TODAY_MIGRATE_PROP, dashTodayRef_};\n", sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;
// 每日統計的表頭：KPI 用到的欄位全部給齊
var HEADER_DAILY = ['日期'].concat(vm.runInContext("(function(){ var s = " + JSON.stringify(SRC.slice(SRC.indexOf('function setupKpiSheet_(){'), SRC.indexOf('function setupKpiSheet_(){') + 6000)) + "; var out = []; var re = /col\\('([^']+)'\\)/g, m; while((m = re.exec(s))) if(out.indexOf(m[1]) < 0) out.push(m[1]); var re2 = /'([^']+)'/g; var need = s.slice(s.indexOf('const need'), s.indexOf('];', s.indexOf('const need'))); while((m = re2.exec(need))) if(out.indexOf(m[1]) < 0) out.push(m[1]); return out; })()", sandbox));

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

SHEETS[X.SHEET_DAILY_STATS] = makeSheet(X.SHEET_DAILY_STATS);

console.log('【儀表板】');
X.setupDashboardSheet_();
const dashF = Object.entries(FORMULAS).filter(([k]) => k.startsWith(X.SHEET_DASHBOARD + '!'));
ck('有產生公式（測試台真的跑到了）', dashF.length > 40, dashF.length);
ck('沒有任何公式含 TODAY()', !dashF.some(([, f]) => /TODAY\(\)/i.test(f)), dashF.filter(([, f]) => /TODAY\(\)/i.test(f)).map(([k]) => k));
const REF = X.dashTodayRef_();
const usesRef = dashF.filter(([, f]) => f.indexOf(REF) >= 0);
ck('原本用到今天的改讀今天那一格（至少 10 個）', usesRef.length >= 10, usesRef.length);
const nowF = dashF.filter(([, f]) => /NOW\(\)/.test(f));
ck('NOW() 只剩便宜的兩格（A2 最後計算時間、E38 已經過幾分鐘）', nowF.length === 2 && nowF.every(([k]) => /!(A2|E38)$/.test(k)), nowF.map(([k]) => k));
ck('揀貨品質（整欄掃揀貨紀錄）讀今天那一格', dashF.some(([, f]) => /揀貨紀錄'!\$A:\$A/.test(f) && f.indexOf(REF) >= 0));
ck('本日訂單修改（掃系統紀錄）讀今天那一格', dashF.some(([, f]) => /系統紀錄'!\$A\$2:\$A/.test(f) && f.indexOf(REF) >= 0));
const anchor = VALUES[X.SHEET_DASHBOARD + '!' + X.DASH_TODAY_CELL];
ck('今天那一格寫的是今天', anchor && anchor.getFullYear() === 2026 && anchor.getMonth() === 11 && anchor.getDate() === 24, String(anchor));
ck('今天那一格有附註（不要手動改）', /不要手動改/.test(NOTES[X.SHEET_DASHBOARD + '!' + X.DASH_TODAY_CELL] || ''));

console.log('\n【KPI統計】');
const r = X.setupKpiSheet_();
const kpiF = Object.entries(FORMULAS).filter(([k]) => !k.startsWith(X.SHEET_DASHBOARD + '!'));
ck('有產生公式', kpiF.length > 30, {n: kpiF.length, r});
ck('沒有任何公式含 TODAY()', !kpiF.some(([, f]) => /TODAY\(\)/i.test(f)), kpiF.filter(([, f]) => /TODAY\(\)/i.test(f)).slice(0, 2));
ck('近7天／本月／上月等讀今天那一格', kpiF.filter(([, f]) => f.indexOf(REF) >= 0).length >= 20);
ck('上月寫法正確：EOMONTH(今天那一格,-1)', kpiF.some(([, f]) => f.indexOf('EOMONTH(' + REF + ',-1)') >= 0));

console.log('\n【排程：換日才寫】');
let w0 = WRITES;
ck('日期對：不寫', X.dashTodayTick_() === false && WRITES === w0);
CLOCK = new Date(2026, 11, 25, 0, 5, 0);
ck('換日：寫', X.dashTodayTick_() === true && VALUES[X.SHEET_DASHBOARD + '!' + X.DASH_TODAY_CELL].getDate() === 25);
VALUES[X.SHEET_DASHBOARD + '!' + X.DASH_TODAY_CELL] = '';
ck('被清掉：補回來', X.dashTodayTick_() === true && VALUES[X.SHEET_DASHBOARD + '!' + X.DASH_TODAY_CELL].getDate() === 25);

console.log('\n【部署後第一次排程：重建一次】');
let builds = 0, kpis = 0;
vm.runInContext('setupDashboardSheet_ = function(){ globalThis.__b(); }; setupKpiSheet_ = function(){ globalThis.__k(); }; appendSysLog_ = function(){};', sandbox);
sandbox.__b = () => builds++; sandbox.__k = () => kpis++;
delete PROPS[X.DASH_TODAY_MIGRATE_PROP];
X.dashTodayScheduled_();
X.dashTodayScheduled_();
X.dashTodayScheduled_();
ck('儀表板、KPI各只重建一次', builds === 1 && kpis === 1, {builds, kpis});
ck('記下做過了', PROPS[X.DASH_TODAY_MIGRATE_PROP] === '1');

console.log(fail ? '\n有 ' + fail + ' 項沒過' : '\n全部通過');
process.exit(fail ? 1 : 0);
