// 訂單資料多台共用（getStateShared_）的離線測試台（後端 2026-12-24.257）
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/state_share_harness.js /tmp/CodeRun.js
//
// Utilities.gzip／ungzip／base64 用 node 的 zlib 模擬；getState 換成計次的假函式（這裡只測共用這一層）。驗：
//   1. 第一台：讀表、存進快取；10 秒內第二台：不讀表、拿到一模一樣的內容
//   2. 超過 10 秒：重讀
//   3. 沒帶 shared、或不是 lean：每次都讀表（寫完拉權威資料、出貨紀錄頁）
//   4. 片段缺一片、內容被改壞、長度對不上：當沒中，照舊讀表，不會回壞資料
//   5. 太大（超過 8 片）：不共用，照舊每次讀，回應照樣完整
//   6. 換版本部署後，舊版存的不拿
//   7. 中文、emoji 來回不變
const fs = require('fs'), vm = require('vm'), zlib = require('zlib');

const CACHE = {};
const cache = {
  get: k => (CACHE[k] === undefined ? null : CACHE[k]), put: (k, v) => { CACHE[k] = String(v); }, remove: k => { delete CACHE[k]; },
  getAll: ks => { const o = {}; ks.forEach(k => { if(CACHE[k] !== undefined) o[k] = CACHE[k]; }); return o; },
  putAll: o => { Object.keys(o).forEach(k => { if(String(o[k]).length > 100000) throw new Error('快取一格超過 100KB'); CACHE[k] = String(o[k]); }); },
  removeAll: ks => ks.forEach(k => delete CACHE[k]),
};
class FakeBlob {
  constructor(data, type){ this._b = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.from(data.map(x => x & 255)) : Buffer.from(String(data), 'utf8'); this._t = type; }
  getBytes(){ return Array.from(this._b).map(x => (x > 127 ? x - 256 : x)); }   // Apps Script 的 byte 是有號的
  getDataAsString(){ return this._b.toString('utf8'); }
}
let NOW = 1000000;
const sandbox = {
  console, Logger: { log(){} },
  Date: class extends Date { constructor(...a){ if(a.length) super(...a); else super(NOW); } static now(){ return NOW; } },
  Utilities: {
    newBlob: (d, t) => new FakeBlob(d, t),
    gzip: b => new FakeBlob(zlib.gzipSync(b._b)),
    ungzip: b => new FakeBlob(zlib.gunzipSync(b._b)),
    base64Encode: bytes => Buffer.from(bytes.map(x => x & 255)).toString('base64'),
    base64Decode: s => Array.from(Buffer.from(s, 'base64')).map(x => (x > 127 ? x - 256 : x)),
    formatDate: () => '', sleep(){},
  },
  CacheService: { getScriptCache: () => cache },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null, setProperty(){}, getProperties: () => ({}) }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  ScriptApp: { getProjectTriggers: () => [], WeekDay: { MONDAY: 1 }, TriggerSource: { CLOCK: 'CLOCK' } },
  ContentService: { createTextOutput: t => ({ _t: t, setMimeType(){ return this; }, getContent(){ return this._t; } }), MimeType: { JSON: 'json' } },
  Session: { getEffectiveUser: () => ({ getEmail: () => 't@example.invalid' }) },
  HtmlService: {}, MimeType: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSpreadsheetTimeZone: () => 'Asia/Taipei', getSheetByName: () => null }), flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {doGet, getStateShared_, STATE_SHARE_META_KEY, STATE_SHARE_TTL_MS, BACKEND_VERSION};\n", sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;
let READS = 0, SIZE = 300;
vm.runInContext('getState = function(o){ return globalThis.__fakeState(o); };', sandbox);
sandbox.__fakeState = function(o){
  READS++;
  const orders = {};
  for(let i = 0; i < SIZE; i++) orders['2612' + String(i).padStart(10, '0')] = {orderNo: '2612' + String(i).padStart(10, '0'), status: i % 5 ? 'shipped' : 'pending',
    store: '青森', items: i % 5 ? undefined : [{sku: 'SKU' + i, name: '羊毛五指襪 🧦（藍色,S）' + i, qty: 1}], read: READS};
  return {ok: true, orders, staff: [{id: 'S06', name: '郭慧玉'}], version: X.BACKEND_VERSION, lean: !!(o && o.lean)};
};

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
const get = params => X.doGet({parameter: params}).getContent();
const reset = () => { Object.keys(CACHE).forEach(k => delete CACHE[k]); READS = 0; };

console.log('【10 秒內共用】');
reset();
const a = get({lean: '1', shared: '1'});
ck('第一台：讀表一次', READS === 1);
ck('存進快取（說明＋片段）', !!CACHE[X.STATE_SHARE_META_KEY] && Object.keys(CACHE).some(k => k.indexOf('stateShareV1_') === 0));
NOW += 4000;
const b = get({lean: '1', shared: '1'});
ck('4 秒後第二台：不讀表', READS === 1, READS);
ck('拿到一模一樣的內容', a === b);
ck('中文、emoji 來回不變', JSON.parse(b).staff[0].name === '郭慧玉' && /🧦/.test(b));
NOW += 7000;
get({lean: '1', shared: '1'});
ck('超過 10 秒：重讀', READS === 2, READS);

console.log('\n【要最新的：每次都讀】');
reset();
get({lean: '1', shared: '1'});
get({lean: '1'}); get({lean: '1'});
ck('沒帶 shared：每次讀表', READS === 3, READS);
get({shared: '1'});
ck('不是 lean（出貨紀錄頁）：讀表', READS === 4, READS);
ck('不是 lean 時回應有 log 鍵的那條路照舊（沒走共用）', JSON.parse(get({})).lean === false);

console.log('\n【快取壞掉：當沒中，不回壞資料】');
reset();
get({lean: '1', shared: '1'});
const pieceKey = Object.keys(CACHE).find(k => k.indexOf('stateShareV1_') === 0);
delete CACHE[pieceKey];
let r = get({lean: '1', shared: '1'});
ck('少一片：重讀、回完整的', READS === 2 && JSON.parse(r).ok === true, READS);
reset();
get({lean: '1', shared: '1'});
const k2 = Object.keys(CACHE).find(k => k.indexOf('stateShareV1_') === 0);
CACHE[k2] = CACHE[k2].slice(0, -20) + 'AAAAAAAAAAAAAAAAAAAA';
r = get({lean: '1', shared: '1'});
ck('內容被改壞：重讀、回完整的', READS === 2 && JSON.parse(r).ok === true, READS);
reset();
get({lean: '1', shared: '1'});
const meta = JSON.parse(CACHE[X.STATE_SHARE_META_KEY]); meta.len += 1; CACHE[X.STATE_SHARE_META_KEY] = JSON.stringify(meta);
get({lean: '1', shared: '1'});
ck('長度對不上：重讀', READS === 2, READS);

console.log('\n【換版本部署後】');
reset();
get({lean: '1', shared: '1'});
const m2 = JSON.parse(CACHE[X.STATE_SHARE_META_KEY]); m2.v = '舊版'; CACHE[X.STATE_SHARE_META_KEY] = JSON.stringify(m2);
get({lean: '1', shared: '1'});
ck('舊版存的不拿', READS === 2, READS);

console.log('\n【實際大小：1,450 筆、兩成待出貨】');
reset(); SIZE = 1450;
r = get({lean: '1', shared: '1'});
const pieces = Object.keys(CACHE).filter(k => k.indexOf('stateShareV1_') === 0);
console.log('     JSON ' + Math.round(r.length / 1024) + 'KB → ' + pieces.length + ' 片、共 ' + Math.round(pieces.reduce((s, k) => s + CACHE[k].length, 0) / 1024) + 'KB');
ck('存得進去（不超過 8 片）', pieces.length >= 1 && pieces.length <= 8);
NOW += 1000;
ck('第二台拿得到', get({lean: '1', shared: '1'}) === r && READS === 1);

console.log('\n【太大：不共用，回應照樣完整】');
reset(); SIZE = 120000;
r = get({lean: '1', shared: '1'});
ck('沒存（超過 8 片）', !CACHE[X.STATE_SHARE_META_KEY]);
ck('回應完整', Object.keys(JSON.parse(r).orders).length === 120000);
get({lean: '1', shared: '1'});
ck('下一台照舊讀表', READS === 2, READS);

console.log(fail ? '\n有 ' + fail + ' 項沒過' : '\n全部通過');
process.exit(fail ? 1 : 0);
