// 訂單狀態篩選：中華宅配（中華調到文山再寄）要匯入，而且顯示成調中華；山物出照舊不匯入；
// 每日收尾的自動結案只結山物出，不能把中華宅配標成出貨完成。
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/routing_status_harness.js /tmp/CodeRun.js
// 全部在記憶體裡跑，不碰真的試算表。
const fs = require('fs'), vm = require('vm');
const sandbox = { console, Logger: {log(){}}, Date,
  Utilities: { formatDate: () => '2026/12/08 10:00:00', sleep(){} },
  CacheService: { getScriptCache: () => ({ get: () => null, put(){}, remove(){} }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty(){} }) },
  ScriptApp: { getProjectTriggers: () => [] }, ContentService: {}, HtmlService: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => SS, flush(){} },
};
let SS = null;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8'), sandbox);

let fail = 0;
const ck = (c, m) => { console.log((c ? '✅ ' : '❌ ') + m); if(!c) fail++; };

ck(sandbox.isHandledRoutingStatus_('中華宅配'), '中華宅配 會匯入');
ck(sandbox.isHandledRoutingStatus_(' 中華宅配 '), '前後有空白的中華宅配也會匯入');
ck(!sandbox.isHandledRoutingStatus_('山物出'), '山物出 不匯入');
ck(sandbox.isHandledRoutingStatus_('文山') && sandbox.isHandledRoutingStatus_('缺貨') && sandbox.isHandledRoutingStatus_('調中華'), '文山／缺貨／調中華 照舊匯入');
ck(!sandbox.isHandledRoutingStatus_('1'), '其他狀態（1）不匯入');

// 鏡像解析：2612079J10NKM9 這種單要進來，而且中華分配帶得到（前端靠它顯示「調中華」）
const header = ['日期','賣場','寄送方式','訂單','品號','品名','規格','數量','訂單狀態','文山儲位','文山','總倉','缺貨量','文山分配','山物分配','中華分配','OM分配'];
const rows = [header,
  ['2026/12/7','秀山莊','新竹物流','2612079J10NKM9','1155OD159231AS','長褲','S',1,'中華宅配','',0,0,0,0,0,1,0],
  ['2026/12/7','秀山莊','新竹物流','2612079J10NKM9','1155OD159221AS','圓領上衣','S',1,'中華宅配','',0,0,0,0,0,1,0],
  ['2026/12/7','秀山莊','7-11','X-SANWU','A1','品','',1,'山物出','',0,0,0,0,1,0,0],
];
const syslog = [];
sandbox.appendSysLog_ = function(){ syslog.push([].slice.call(arguments)); };
SS = { getSheetByName: n => n === '文山出貨V2' ? { getDataRange: () => ({ getValues: () => rows }) } : null,
       getSpreadsheetTimeZone: () => 'Asia/Taipei' };
const parsed = sandbox.autoSyncParseMirror_();
const o = parsed && parsed.orders['2612079J10NKM9'];
ck(!!o, '2612079J10NKM9（中華宅配）有被匯入');
ck(o && o.items.length === 2 && o.items.every(it => it.allocZh === 1 && it.allocWs === 0), '兩件的中華分配都是 1（會顯示成調中華）');
ck(parsed && !parsed.orders['X-SANWU'], '山物出的單沒有被匯入');
ck(syslog.length === 1 && /山物出/.test(syslog[0][3]) && !/中華宅配/.test(syslog[0][3]), '略過紀錄只列山物出');

// 每日收尾的自動結案
const ORDERS = [
  {orderNo:'Z1', routingStatus:'中華宅配', manualClose:'', _row:2},
  {orderNo:'S1', routingStatus:'山物出', manualClose:'', _row:3},
];
const written = {};
sandbox.readOrderRows = () => ORDERS;
sandbox.getSheet = () => ({ getRange: (r) => ({ setValue: v => { written[r] = v; }, setValues(){}, setNumberFormat(){ return this; } }), getLastRow: () => 1 });
const res = sandbox.batchCloseOtherWarehouseOrders_();
ck(written[3] === '出貨完成', '山物出照舊自動結案');
ck(written[2] === undefined, '中華宅配不會被自動標成出貨完成');
ck(res && res.已結案 === 1, '只結了 1 張');

if(fail){ console.log('\n失敗 ' + fail + ' 項'); process.exit(1); }
console.log('\n全部通過');
