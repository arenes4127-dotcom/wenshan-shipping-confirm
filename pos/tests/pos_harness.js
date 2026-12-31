// 文山前台 POS 後端的離線測試台
//
// 用法（在 pos 資料夾裡）：cp Code.gs /tmp/PosRun.js && node tests/pos_harness.js /tmp/PosRun.js
//
// 重點：
//   1. 掃國際碼（各種寫法）要對到品號；價格用蝦皮價（多賣場取最低），沒上架才退回 ERP 價
//   6. POS 拖檔匯入的蝦皮價格：依貨號更新、分檔不互蓋、匯入後馬上生效、同賣場蓋過每週那份
//   2. 顧客查價不能洩漏內部資料
//   3. 結帳金額以後端重算為準；同一張單送兩次只記一次
//   4. 作廢不刪列；當日合計不算作廢的單
//   5. 別的試算表（ERP、出貨後端）一格都不寫
const fs = require('fs'), vm = require('vm');

let WRITES_TO_FOREIGN = 0, READS_FROM_FOREIGN = 0;
function makeSheet(name, rows, foreign){
  const sh = {
    _name: name, _rows: rows.map(r => r.slice()), _frozen: 0,
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r && r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => (r || []).length).concat([1])); },
    setFrozenRows(n){ this._frozen = n; },
    clearContents(){ this._rows = []; },
    getMaxRows(){ return Math.max(this._rows.length, 1000); }, getMaxColumns(){ return 26; },
    appendRow(row){ if(foreign) WRITES_TO_FOREIGN++; this._rows[this.getLastRow()] = row.slice(); },
    getRange(r, c, nr, nc){
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const w = () => { if(foreign) WRITES_TO_FOREIGN++; };
      const rng = {
        getValues(){ if(foreign) READS_FROM_FOREIGN++; const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = [];
          for(let j = 0; j < nc; j++) t.push(row[c - 1 + j] === undefined ? '' : row[c - 1 + j]); o.push(t); } return o; },
        getValue(){ return this.getValues()[0][0]; },
        setValue(v){ w(); (sh._rows[r - 1] = sh._rows[r - 1] || [])[c - 1] = v; return this; },
        setValues(vs){ w(); vs.forEach((row, i) => row.forEach((v, j) => { (sh._rows[r - 1 + i] = sh._rows[r - 1 + i] || [])[c - 1 + j] = v; })); return this; },
        setNumberFormat(){ return this; }, setFontWeight(){ return this; }, setNote(){ return this; },
        createTextFinder(text){
          let exact = false;
          const tf = {
            matchEntireCell(b){ exact = b; return tf; },
            findAll(){
              const out = [];
              for(let i = 0; i < nr; i++) for(let j = 0; j < nc; j++){
                const v = String((sh._rows[r - 1 + i] || [])[c - 1 + j] ?? '');
                if(exact ? v === text : v.indexOf(text) >= 0) out.push({getRow: () => r + i, getColumn: () => c + j, getSheet: () => sh});
              }
              return out;
            },
            findNext(){ return tf.findAll()[0] || null; },
          };
          return tf;
        },
      };
      return rng;
    },
  };
  return sh;
}
function book(sheets){ return {getSheetByName: n => sheets[n] || null, getSheets: () => Object.keys(sheets).map(k => sheets[k])}; }

const CACHE = {};
const scriptCache = {
  get: k => (CACHE[k] === undefined ? null : CACHE[k]), put: (k, v) => { CACHE[k] = v; }, remove: k => { delete CACHE[k]; },
  getAll: ks => { const o = {}; ks.forEach(k => { if(CACHE[k] !== undefined) o[k] = CACHE[k]; }); return o; },
  putAll: o => Object.keys(o).forEach(k => { CACHE[k] = o[k]; }),
};
const MINE = {};
const activeSS = {
  getSpreadsheetTimeZone: () => 'Asia/Taipei',
  getSheetByName: n => MINE[n] || null,
  insertSheet: n => (MINE[n] = makeSheet(n, [])),
  getSheets: () => Object.values(MINE),
  // 整份試算表搜尋：每張分頁整片找
  createTextFinder: text => { let exact = false; const tf = { matchEntireCell(b){ exact = b; return tf; },
    findAll(){ let out = []; Object.values(MINE).forEach(sh => { const n = sh._rows.length; if(!n) return;
      const w = sh.getLastColumn(); out = out.concat(sh.getRange(1, 1, n, w).createTextFinder(text).matchEntireCell(exact).findAll()); }); return out; } };
    return tf; },
};
const PROPS = {};
const BOOKS = {};
const TRIGGERS = [];
// 自動更新用的假 GitHub／假 Apps Script API
const NET = { code: '', manifest: '{}', apiOn: true, curScopes: [], calls: [], deployments: [] };
const UrlFetchApp = { fetch: (url, opt) => {
  opt = opt || {};
  const resp = (code, body) => ({ getResponseCode: () => code, getContentText: () => typeof body === 'string' ? body : JSON.stringify(body) });
  if(url.indexOf('raw.githubusercontent.com') >= 0){
    if(/Code\.gs/.test(url)) return NET.code ? resp(200, NET.code) : resp(404, '404: Not Found');
    if(/appsscript\.json/.test(url)) return resp(200, NET.manifest);
  }
  if(url.indexOf('script.googleapis.com') >= 0){
    const m = (opt.method || 'get').toUpperCase(), path = url.split('/projects/SCRIPT1')[1];
    NET.calls.push(m + ' ' + path);
    if(opt.headers.Authorization !== 'Bearer tok') return resp(401, { error: { message: 'no auth' } });
    if(!NET.apiOn) return resp(403, { error: { message: 'User has not enabled the Apps Script API.' } });
    if(m === 'GET' && path === '/content') return resp(200, { files: [{ name: 'appsscript', source: JSON.stringify({ oauthScopes: NET.curScopes }) }, { name: 'Code', source: 'old' }] });
    if(m === 'PUT' && path === '/content'){ NET.lastContent = JSON.parse(opt.payload); return resp(200, {}); }
    if(m === 'POST' && path === '/versions') return resp(200, { versionNumber: 7 });
    if(m === 'GET' && path === '/deployments') return resp(200, { deployments: NET.deployments });
    if(m === 'PUT' && path.indexOf('/deployments/') === 0){ NET.lastDeploy = { id: path.split('/')[2], body: JSON.parse(opt.payload) }; return resp(200, {}); }
  }
  return resp(500, 'unexpected ' + url);
} };
let NOW = '2026/12/17 10:00:00';
let CLOCK = '10:00';   // 營業時間判斷用的「現在幾點」
let lockOk = true;
const sandbox = {
  console, Logger: { log(){} },
  DriveApp: { getFileById: () => ({ getLastUpdated: () => new Date() }) },
  Utilities: { formatDate: (d, tz, fmt) => fmt === 'yyyy/MM/dd' ? NOW.slice(0, 10) : fmt === 'H' ? '12' : fmt === 'HH:mm' ? CLOCK : NOW,
    getUuid: () => require('crypto').randomUUID(),
    computeHmacSha256Signature: (msg, key) => Array.from(require('crypto').createHmac('sha256', key).update(msg).digest()).map(b => b > 127 ? b - 256 : b),
    DigestAlgorithm: { MD5: 'md5' }, Charset: { UTF_8: 'utf8' },
    computeDigest: (alg, str) => Array.from(require('crypto').createHash('md5').update(str, 'utf8').digest()).map(b => b > 127 ? b - 256 : b) },
  ScriptApp: { getOAuthToken: () => 'tok', getScriptId: () => 'SCRIPT1', getProjectTriggers: () => TRIGGERS, deleteTrigger: t => { TRIGGERS.splice(TRIGGERS.indexOf(t), 1); },
    newTrigger: fn => ({ timeBased: () => ({ everyHours: n => ({ create: () => { const t = { getHandlerFunction: () => fn, n }; TRIGGERS.push(t); return t; } }) }) }) },
  CacheService: { getScriptCache: () => scriptCache },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => (PROPS[k] === undefined ? null : PROPS[k]), setProperty: (k, v) => { PROPS[k] = String(v); } }) },
  LockService: { getScriptLock: () => ({ tryLock: () => lockOk, releaseLock(){} }) },
  ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
  UrlFetchApp,
  SpreadsheetApp: { getActiveSpreadsheet: () => activeSS, openById: id => BOOKS[id], flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const src = fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {posLookup_, publicPriceLookup_, posCheckout_, posVoid_, posDaySummary_, sellPrice_, doPost, doGet, shopeeImport_, shopeeStatus_, syncCatalog_, setupCatalog, catalogDownload_, catalogInfo_, bucketOf_,"
  + " resetMemo: () => { _bucketMemo_ = {}; }, qrEntry_, publicEnter_, settings_, publicSearch_, staffList_, posSetInvoice_, posLookup_, selfUpdate_, setupAutoUpdate, backendInfo_, autoUpdateTrigger, POS_BACKEND_VERSION,"
  + " ERP_SOURCE_ID, SHIP_BACKEND_ID, SHEET_SALES};\n";
vm.runInContext(src, sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

// ---------- ERP：第 2 列表頭、第 3 列起資料；這裡故意把定價／特惠價放在非預設欄，測表頭偵測 ----------
const head = new Array(16).fill(''); head[0] = '品號'; head[1] = '品名'; head[2] = '規格'; head[14] = '定價'; head[15] = '特惠價';
// 各倉庫存（跟真的庫存表一樣的欄位順序），「總計」之後才是價格
['ODM士林倉', '三相之力', '山物獵人網購倉', '中華門市倉', '門外漢門市倉', '網購庫存倉', '總倉', '商品在途倉'].forEach((n, i) => { head[3 + i] = n; });
head[11] = '總計';
const erpRows = [new Array(16).fill('過期表頭'), head];
function erp(sku, name, spec, list, special){ const r = new Array(16).fill(''); r[0] = sku; r[1] = name; r[2] = spec; r[6] = 2; r[8] = 5; r[11] = 7; r[14] = list; r[15] = special; erpRows.push(r); }
erp('SKU-A', '冰絲魔術頭巾', '深林之木', 350, 299);
erp('SKU-B', '大寬嘴水壺', '灰藍', 990, '');
erp('SKU-C', '登山杖', '', 1200, 1500);
erp('SKU-D', '只有特惠價', '', '', '88');
erp('SKU-E', '沒價格', '', '', '');
erp('00123', '純數字品號', '', '1,280', '');
BOOKS['1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4'] = book({'山物地圖(快取)': makeSheet('山物地圖(快取)', erpRows, true),
  ' 文山倉儲位': makeSheet(' 文山倉儲位', [['品號', '品名', '儲位', '更新'], ['SKU-A', '頭巾', 'A-03-2', ''], ['SKU-B', '水壺', 'C-11-1', '']], true)});
// 山物倉地圖：儲位分頁名稱不固定，表頭在第 2 列、品號在第 2 欄
BOOKS['1rVAAGPeTc3p4m0xpKLnByteYELW1imuhLPhJhTmbI_8'] = book({'庫存表': makeSheet('庫存表', [head.slice()], true),
  '儲位異動紀錄': makeSheet('儲位異動紀錄', [['時間', '品號', '儲位'], ['x', 'SKU-A', '不該被讀到']], true),
  '舊儲位備份': makeSheet('舊儲位備份', [['品號', '儲位'], ['SKU-A', '舊的不該用']], true),
  '儲位編號表': makeSheet('儲位編號表', [['山物倉儲位表'], ['序', '商品編號', '品名', '目前儲位'], ['1', 'SKU-A', '頭巾', 'SW-B2-05'], ['2', 'SKU-C', '登山杖', 'SW-A1-01']], true)});
// 蝦皮價格表：SKU-A 掛兩個賣場（秀山莊 279、ODM 259）→ 取最低 259；
// SKU-C 只在 ODM／XLAND → 取最低；SKU-F 蝦皮有、ERP 沒有；SKU-B、SKU-D 沒上架 → ERP 價
const SH = ['賣場ID','賣場名稱','商品ID','商品名稱','商品選項ID','商品規格名稱','選項序號','選項名稱','選項圖片','第二階規格','商品選項貨號','價格','對應方式'];
const SHOPID = { '秀山莊戶外用品': '875898924', 'ODM 戶外': '174330525', 'XLAND': '1451255398' };
const sp = (shop, item, spec, sku, price) => [SHOPID[shop], shop, 'I', item, 'M', spec, 1, spec, '', '', sku, price, ''];
BOOKS['1DeqU2CnmM1XL-J3IudjDzc8OmMuv7Bqz'] = book({'貨號對應選項': makeSheet('貨號對應選項', [SH,
  sp('ODM 戶外', '冰絲頭巾 ODM', '深林之木', 'SKU-A', 259),
  sp('秀山莊戶外用品', '冰絲魔術頭巾', '深林之木', 'SKU-A', 279),
  sp('ODM 戶外', '登山杖', '', 'SKU-C', 1100),
  sp('XLAND', '登山杖', '', 'SKU-C', '1,050'),
  sp('秀山莊戶外用品', '蝦皮才有的帽子', '黑', 'SKU-F', 450),
  sp('秀山莊戶外用品', '價格空白', '', 'SKU-E', ''),
], true)});
BOOKS['1ogk_YvgJvFhjlnlF0QFiy1LaNMd89Qoe49slswk7Ubs'] = book({
  '條碼轉品號': makeSheet('條碼轉品號', [['', '品號', '條碼', '品名'], ['', 'SKU-A', '4710000000017', '冰絲魔術頭巾'],
                                        ['', 'SKU-B', '012345678905', '大寬嘴水壺']], true),
  '條碼補充': makeSheet('條碼補充', [['條碼', '品號', '品名'], ['ZZ-777', 'SKU-C', '登山杖']], true),
  '品名補充': makeSheet('品名補充', [['品號', '品名', '規格'], ['NEW-1', '新到貨水壺', '1L']], true),
  '人員': makeSheet('人員', [['id', 'name'], ['001', '小明'], ['002', '小華'], ['', ''], ['003', '阿美']], true),
  '商品主圖': makeSheet('商品主圖', [['貨號', '圖片ID', '規格圖ID'], ['SKU-A', 'imgMain', 'imgSpec'], ['SKU-B', 'imgB', '']], true),
});

console.log('【售價規則】');
ck('特惠價比定價低 → 特惠價', X.sellPrice_('350', '299') === 299);
ck('沒特惠價 → 定價', X.sellPrice_('990', '') === 990);
ck('特惠價比定價高 → 定價', X.sellPrice_('1200', '1500') === 1200);
ck('只有特惠價 → 特惠價', X.sellPrice_('', '88') === 88);
ck('都沒有 → null', X.sellPrice_('', '') === null);

console.log('\n【收銀查價】');
let r = X.posLookup_({ codes: ['4710000000017', '12345678905', 'ZZ-777', 'SKU-B', 'NOPE', 'SKU-E', 'NEW-1', '00123', 'SKU-D', 'SKU-F'] });
ck('查詢成功', r.ok === true, r);
const by = {}; r.items.forEach(x => { by[x.code] = x; });
ck('國際碼對到 SKU-A、多賣場取最低（ODM 259，不是秀山莊 279）', by['4710000000017'].sku === 'SKU-A' && by['4710000000017'].price === 259 && by['4710000000017'].priceSource === 'shopee' && /ODM/.test(by['4710000000017'].shop), by['4710000000017']);
ck('兩個賣場都列出來', by['4710000000017'].shopee.length === 2, by['4710000000017'].shopee);
ck('ERP 價也附上（對照 COSMOS）', by['4710000000017'].erpPrice === 299 && by['4710000000017'].listPrice === '350', by['4710000000017']);
ck('有更新時間', !!r.updatedAt);
ck('品名規格帶出來', by['4710000000017'].name === '冰絲魔術頭巾' && by['4710000000017'].spec === '深林之木');
ck('前導 0 被吃掉的 11 碼也對得到；蝦皮沒上架退回 ERP 價', by['12345678905'].sku === 'SKU-B' && by['12345678905'].price === 990 && by['12345678905'].priceSource === 'erp', by['12345678905']);
ck('條碼補充表對得到；取最低 1050', by['ZZ-777'].sku === 'SKU-C' && by['ZZ-777'].price === 1050 && by['ZZ-777'].shop === 'XLAND', by['ZZ-777']);
ck('直接掃品號', by['SKU-B'].ok && by['SKU-B'].price === 990);
ck('查不到 → not_found', !by['NOPE'].ok && by['NOPE'].reason === 'not_found', by['NOPE']);
ck('ERP 沒價格、蝦皮價格空白 → no_price', !by['SKU-E'].ok && by['SKU-E'].reason === 'no_price', by['SKU-E']);
ck('蝦皮有、ERP 沒有 → 用蝦皮的品名規格', by['SKU-F'].ok && by['SKU-F'].price === 450 && by['SKU-F'].name === '蝦皮才有的帽子' && by['SKU-F'].spec === '黑' && by['SKU-F'].erpPrice === null, by['SKU-F']);
ck('品名補充有、ERP 沒有 → 帶品名、no_price', by['NEW-1'].name === '新到貨水壺' && by['NEW-1'].reason === 'no_price', by['NEW-1']);
ck('千分位價格、純數字品號', by['00123'].price === 1280, by['00123']);
ck('字串型特惠價', by['SKU-D'].price === 88, by['SKU-D']);
ck('一次最多 30 個', X.posLookup_({ codes: Array.from({ length: 31 }, (_, i) => 'K' + i) }).ok === false);
ck('第二次查走快取（快取裡有品號）', Object.keys(CACHE).some(k => k === 'item3_0_i_SKU-A'));

console.log('\n【顧客查價：店內動態 QR】');
let rr = X.publicPriceLookup_({ code: '4710000000017' });
ck('沒掃 QR 不能查', rr.ok === false && rr.needEntry === true, rr);
const st = X.settings_();
ck('系統設定分頁自動建好、產生 QR 螢幕金鑰', !!MINE['系統設定'] && /^[0-9A-F]{8}$/.test(st['QR螢幕金鑰']) && st['營業時間'] === '09:00-22:00', st);
ck('QR 螢幕金鑰不對拿不到入場碼', X.qrEntry_({ key: 'WRONG' }).badKey === true);
const qe = X.qrEntry_({ key: st['QR螢幕金鑰'].toLowerCase() });
ck('金鑰對（大小寫不拘）就拿到入場碼', qe.ok && /^[0-9a-f]{12}$/.test(qe.code) && qe.windowSec === 300 && qe.open === true, qe);
ck('亂打的入場碼換不到通行證', X.publicEnter_({ e: 'abcdefabcdef' }).needEntry === true);
const en = X.publicEnter_({ e: qe.code });
ck('入場碼換到通行證、約 2 小時', en.ok && /^\d+\.[0-9a-f]{24}$/.test(en.session) && Math.abs(en.expiresAt - Date.now() - 2 * 3600e3) < 5000, en);
const SESS = en.session;
ck('竄改過的通行證不能用', X.publicPriceLookup_({ session: SESS.replace(/^\d+/, String(Date.now() + 9e9)), code: '4710000000017' }).needEntry === true);
ck('過期的通行證不能用', (() => { const exp = Date.now() - 1000; const sig = require('crypto').createHmac('sha256', '').update('x').digest('hex'); return X.publicPriceLookup_({ session: exp + '.' + sig.slice(0, 24), code: 'x' }).needEntry === true; })());
CLOCK = '21:00';
const en2 = X.publicEnter_({ e: X.qrEntry_({ key: st['QR螢幕金鑰'] }).code });
ck('快打烊時掃：通行證只到打烊（21:00 掃 → 1 小時）', en2.ok && Math.abs(en2.expiresAt - Date.now() - 3600e3) < 5000, en2);
CLOCK = '22:30';
ck('打烊後不能換通行證', X.publicEnter_({ e: qe.code }).closed === true);
ck('打烊後拿著通行證也不能查', X.publicPriceLookup_({ session: SESS, code: '4710000000017' }).closed === true);
ck('打烊後 QR 螢幕會知道是打烊', X.qrEntry_({ key: st['QR螢幕金鑰'] }).open === false);
CLOCK = '10:00';
(() => { const sig = SESS.split('.')[1]; CACHE['sessN_' + sig] = '300';
  ck('一張通行證查太多次（300）就要重掃', X.publicPriceLookup_({ session: SESS, code: '4710000000017' }).needEntry === true);
  delete CACHE['sessN_' + sig]; })();

console.log('\n【顧客查價】');
r = X.publicPriceLookup_({ session: SESS, code: '4710000000017' });
ck('查得到', r.ok && r.found, r);
ck('顧客看到的是蝦皮最低價', r.item.price === 259, r.item);
ck('有規格圖用規格圖', /imgSpec$/.test(r.item.image), r.item.image);
ck('只回顧客該看的欄位（沒有賣場、ERP、庫存）', Object.keys(r.item).sort().join(',') === 'image,name,price,sku,spec', Object.keys(r.item));
r = X.publicPriceLookup_({ session: SESS, code: 'SKU-B' });
ck('蝦皮沒上架的顯示 ERP 價', r.item.price === 990, r.item);
ck('查不到回 found:false', (r = X.publicPriceLookup_({ session: SESS, code: 'NOPE' })).ok === true && r.found === false, r);
ck('空字串回錯誤', X.publicPriceLookup_({ session: SESS, code: '' }).ok === false);

console.log('\n【結帳】');
const sale = {
  receiptNo: 'P20261217-100000-AB', cashier: '小明', discount: 50,
  items: [{ sku: 'SKU-A', name: '冰絲魔術頭巾', spec: '深林之木', qty: 2, priceSource: 'shopee', shopeePrice: 299, erpPrice: 299, unitPrice: 299 },
          { sku: 'SKU-B', name: '大寬嘴水壺', spec: '灰藍', qty: 1, priceSource: 'erp', shopeePrice: '', erpPrice: 990, unitPrice: 990 }],
  total: 1,
};
r = X.posCheckout_({ sale });
ck('結帳成功', r.ok === true, r);
ck('金額後端重算 598+990-50=1538', r.total === 1538 && r.subtotal === 1588, r);
ck('沒有付款／找零欄位', r.paid === undefined && r.change === undefined, r);
const sh = MINE[X.SHEET_SALES];
ck('建了 POS銷售紀錄、兩列明細', sh && sh.getLastRow() === 3, sh && sh._rows);
ck('整單欄位只寫第一列', sh._rows[1][13] === 1538 && sh._rows[2][13] === '', sh._rows);
ck('沒填鼎新合計：最後兩欄空白', sh._rows[1][17] === '' && sh._rows[1][18] === '', sh._rows[1]);
r = X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100009-CS', cosmosTotal: '1500' }) });
ck('鼎新合計 1500 比這邊 1538 低：照鼎新收 1500，不加收', r.ok && r.total === 1500 && r.priceTotal === 1538 && r.cosmosExtra === 38 && r.cosmosDiff === 38, r);
ck('紀錄：整單應收 1500、折扣 50+38=88、價差 38、備註寫依鼎新合計', (rr => rr[13] === 1500 && rr[12] === 88 && rr[17] === 1500 && rr[18] === 38 && /依鼎新合計結帳（少收 38）/.test(rr[15]))(sh._rows.find(x => x[0] === 'P20261217-100009-CS')), sh._rows.find(x => x[0] === 'P20261217-100009-CS'));
r = X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100011-CS', cosmosTotal: '1600' }) });
ck('鼎新合計 1600 比這邊高：照這邊 1538 收，價差 −62（鼎新要折讓）', r.ok && r.total === 1538 && r.cosmosExtra === 0 && r.cosmosDiff === -62, r);
sh._rows = sh._rows.filter(x => x[0] !== 'P20261217-100011-CS');
r = X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100012-IV', invoiceKind: '三聯', customerPhone: '0912-345-678' }) });
ck('結帳時記三聯＋電話', r.ok && (rr => rr[19] === '三聯' && rr[20] === '0912-345-678')(sh._rows.find(x => x[0] === 'P20261217-100012-IV')), sh._rows.find(x => x[0] === 'P20261217-100012-IV'));
ck('開發票沒填電話擋下', X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100013-IV', invoiceKind: '二聯' }) }).ok === false);
ck('電話格式不對擋下', X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100014-IV', invoiceKind: '二聯', customerPhone: 'abc' }) }).ok === false);
ck('發票種類亂填擋下', X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100015-IV', invoiceKind: '四聯', customerPhone: '0912345678' }) }).ok === false);
r = X.posSetInvoice_({ receiptNo: 'P20261217-100009-CS', kind: '二聯', phone: '(02)2345-6789 #12' });
ck('結帳後補記二聯＋市話', r.ok && (rr => rr[19] === '二聯' && rr[20] === '(02)2345-6789 #12')(sh._rows.find(x => x[0] === 'P20261217-100009-CS')), r);
ck('補記找不到單號', X.posSetInvoice_({ receiptNo: 'NOPE-0001', kind: '二聯', phone: '0912345678' }).notFound === true);
sh._rows = sh._rows.filter(x => x[0] !== 'P20261217-100012-IV');
r = X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100016-PM', payMethod: 'LINE Pay' }) });
ck('記付款方式', r.ok && sh._rows.find(x => x[0] === 'P20261217-100016-PM')[21] === 'LINE Pay', sh._rows.find(x => x[0] === 'P20261217-100016-PM'));
ck('付款方式亂填擋下', X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100017-PM', payMethod: '比特幣' }) }).ok === false);
(d => ck('當日合計依付款方式分（LINE Pay 有、沒記的算未記錄）', d.byPay && d.byPay['LINE Pay'] > 0 && d.byPay['未記錄'] > 0, d.byPay))(X.posDaySummary_({}));
sh._rows = sh._rows.filter(x => x[0] !== 'P20261217-100016-PM');
ck('鼎新合計是負數擋下', X.posCheckout_({ sale: Object.assign({}, sale, { receiptNo: 'P20261217-100010-CS', cosmosTotal: -5 }) }).ok === false);
X.posVoid_({ receiptNo: 'P20261217-100009-CS', by: '測試' });
sh._rows = sh._rows.filter(x => x[0] !== 'P20261217-100009-CS');
ck('記下價格來源、蝦皮價、ERP 價', sh._rows[1][7] === '蝦皮' && sh._rows[1][8] === 299 && sh._rows[2][7] === 'ERP' && sh._rows[2][8] === '', sh._rows);
r = X.posCheckout_({ sale });
ck('同一張單再送一次只記一次', r.ok && r.duplicate === true && sh.getLastRow() === 3, r);
const bad = (patch) => X.posCheckout_({ sale: Object.assign({}, sale, patch) }).ok === false;
ck('折扣大於小計擋下', bad({ receiptNo: 'P20261217-100002-AB', discount: 99999 }));
ck('數量非正整數擋下', bad({ receiptNo: 'P20261217-100003-AB', items: [{ sku: 'SKU-A', qty: 1.5, unitPrice: 1 }] }));
ck('單價負數擋下', bad({ receiptNo: 'P20261217-100004-AB', items: [{ sku: 'SKU-A', qty: 1, unitPrice: -1 }] }));
ck('單號格式不對擋下', bad({ receiptNo: '<script>' }));
r = X.posCheckout_({ sale: { receiptNo: 'P20261217-100100-CD', cashier: '小華',
  items: [{ sku: 'SKU-C', name: '登山杖', qty: 1, priceSource: 'shopee', shopeePrice: 1050, erpPrice: 1200, unitPrice: 1200, edited: true }] } });
ck('第二張', r.ok && r.total === 1200, r);
ck('改過價的標（改價）', sh._rows[3][7] === '蝦皮（改價）', sh._rows[3]);
ck('被擋下的單沒寫進去', sh.getLastRow() === 4, sh.getLastRow());

console.log('\n【當日合計／作廢】');
r = X.posDaySummary_({});
ck('今天 2 張', r.ok && r.count === 2, r);
ck('合計 2738', r.total === 2738, r.total);
ck('最新的在最上面', r.receipts[0].receiptNo === 'P20261217-100100-CD');
ck('作廢要填人員', X.posVoid_({ receiptNo: 'P20261217-100000-AB' }).ok === false);
r = X.posVoid_({ receiptNo: 'P20261217-100000-AB', by: '店長', reason: '客人退貨' });
ck('作廢成功、兩列都改', r.ok && r.rows === 2, r);
ck('不刪列', sh.getLastRow() === 4);
ck('備註寫了誰作廢', /店長：客人退貨/.test(sh._rows[1][15]), sh._rows[1][15]);
r = X.posDaySummary_({});
ck('作廢的不算進合計', r.count === 1 && r.voidCount === 1 && r.total === 1200, r);
ck('再作廢一次回 alreadyVoided', X.posVoid_({ receiptNo: 'P20261217-100000-AB', by: '店長' }).alreadyVoided === true);
ck('找不到的單號', X.posVoid_({ receiptNo: 'NOPE-0000', by: '店長' }).ok === false);
NOW = '2026/12/18 09:00:00';
ck('隔天 0 張', X.posDaySummary_({}).count === 0);
ck('指定日期查前一天', X.posDaySummary_({ date: '2026/12/17' }).count === 1);

console.log('\n【蝦皮資料匯入】');
NOW = '2026/12/18 15:00:00';
ck('第一次查 SKU-A 是 259（放進快取）', X.posLookup_({ codes: ['SKU-A'] }).items[0].price === 259);
// 秀山莊分成兩個分檔匯入：part1 有 SKU-A（降價到 199）、SKU-G（新品），part2 有 SKU-B（蝦皮新上架）
r = X.shopeeImport_({ shopId: '875898924', fileName: '1.xlsx', by: '小明', records: [
  ['SKU-A', '111', '冰絲魔術頭巾', 'm1', '深林之木', '199'], ['SKU-G', '112', '新品手套', 'm2', 'L', '520'], ['', '1', '沒貨號', '', '', '10'] ] });
ck('匯入成功', r.ok && r.shop === '秀山莊' && r.added === 2 && r.skipped === 1, r);
ck('建了 蝦皮_875898924 分頁', !!MINE['蝦皮_875898924'] && MINE['蝦皮_875898924'].getLastRow() === 3);
ck('有寫匯入紀錄', MINE['蝦皮匯入紀錄'] && MINE['蝦皮匯入紀錄'].getLastRow() === 2);
let a = X.posLookup_({ codes: ['SKU-A', 'SKU-G'] });
ck('匯入後馬上生效（不等快取過期）：SKU-A 變 199、秀山莊', a.items[0].price === 199 && /秀山莊/.test(a.items[0].shop), a.items[0]);
ck('只在 POS 匯入裡有的新品也查得到', a.items[1].ok && a.items[1].price === 520 && a.items[1].name === '新品手套', a.items[1]);
r = X.shopeeImport_({ shopId: '875898924', fileName: '2.xlsx', records: [['SKU-B', '113', '大寬嘴水壺', 'm3', '灰藍', '890']] });
ck('第二個分檔不會蓋掉第一個', r.ok && MINE['蝦皮_875898924'].getLastRow() === 4 && X.posLookup_({ codes: ['SKU-G'] }).items[0].price === 520, r);
ck('蝦皮價取代 ERP 價', X.posLookup_({ codes: ['SKU-B'] }).items[0].price === 890);
// 同賣場在每週表裡的舊價（秀山莊 SKU-A 279）被 POS 匯入的 199 取代；ODM 259 照舊參與比價
a = X.posLookup_({ codes: ['SKU-A'] }).items[0];
ck('同賣場以 POS 匯入為準、別的賣場照用每週表', a.shopee.length === 2 && a.shopee.some(x => x.price === 199) && a.shopee.some(x => x.price === 259) && !a.shopee.some(x => x.price === 279), a.shopee);
r = X.shopeeImport_({ shopId: '875898924', fileName: '1.xlsx', records: [['SKU-A', '111', '冰絲魔術頭巾', 'm1', '深林之木', '299'], ['SKU-G', '112', '新品手套', 'm2', 'L', '520']] });
ck('再匯一次：漲價算「價格有變」、沒變的算沒變', r.ok && r.priceChanged === 1 && r.unchanged === 1 && r.updated === 1 && r.added === 0, r);
ck('列出價格變動例子', r.samples[0] === 'SKU-A 199→299', r.samples);
ck('漲價後最低變回 ODM 259', X.posLookup_({ codes: ['SKU-A'] }).items[0].price === 259);
ck('同一檔裡重複貨號：算一筆', X.shopeeImport_({ shopId: '174330525', records: [['SKU-Z', '1', 'z', '', '', '6'], ['SKU-Z', '2', 'z2', '', '', '5'], ['SKU-Z', '3', 'z3', '', '', '7']] }).skipped === 2);
ck('同一檔裡重複貨號：取較低的價格', X.posLookup_({ codes: ['SKU-Z'] }).items[0].price === 5, X.posLookup_({ codes: ['SKU-Z'] }).items[0]);
ck('賣場代碼不對擋下', X.shopeeImport_({ shopId: 'abc', records: [['X', '', '', '', '', '1']] }).ok === false);
ck('空檔擋下', X.shopeeImport_({ shopId: '875898924', records: [] }).ok === false);
r = X.shopeeStatus_({});
ck('狀態：秀山莊 3 筆、有時間、規則是取最低', r.ok && r.shops.find(x => x.shopId === '875898924').rows === 3 && !!r.shops.find(x => x.shopId === '875898924').at && r.rule === '多賣場取最低價', r);
PROPS.IMPORT_PIN = '1234';
ck('設了匯入密碼：沒密碼擋下', X.shopeeImport_({ shopId: '875898924', records: [['SKU-A', '', '', '', '', '1']] }).needPin === true);
ck('密碼對就可以', X.shopeeImport_({ shopId: '875898924', pin: '1234', records: [['SKU-A', '111', '冰絲魔術頭巾', 'm1', '深林之木', '299']] }).ok === true);
ck('狀態會說要密碼', X.shopeeStatus_({}).needPin === true);
delete PROPS.IMPORT_PIN;
r = JSON.parse(X.doPost({ postData: { contents: JSON.stringify({ action: 'shopeeImport', shopId: '1451255398', records: [['SKU-C', '9', '登山杖', '', '', '999']] }) } }));
ck('doPost 匯入（拿鎖）', r.ok && r.shop === 'XLAND', r);
ck('XLAND 降到 999 → 登山杖最低 999', X.posLookup_({ codes: ['SKU-C'] }).items[0].price === 999);
r = X.shopeeImport_({ shopId: '1451255398', records: [['SKU-D', '9', '只有特惠價', '', '', '120']] });
const dd = X.posLookup_({ codes: ['SKU-D'] }).items[0];
ck('蝦皮價（120）比 ERP 價（88）貴：用 ERP 價，不加收', dd.price === 88 && dd.priceSource === 'erp' && dd.shopeePrice === 120 && dd.shopee.length === 1, dd);
const da = X.posLookup_({ codes: ['SKU-A'] }).items[0];
ck('蝦皮比 ERP 便宜：照用蝦皮，也帶出蝦皮最低價', da.priceSource === 'shopee' && da.shopeePrice === da.price, da);

console.log('\n【商品主檔（鏡射）】');
const live = X.posLookup_({ codes: ['4710000000017', '12345678905', 'ZZ-777', 'SKU-B', 'NOPE', 'SKU-E', 'NEW-1', '00123', 'SKU-D', 'SKU-F', 'SKU-G'] });
let msg = X.setupCatalog();
ck('setupCatalog：裝好每小時觸發器', TRIGGERS.length === 1 && TRIGGERS[0].getHandlerFunction() === 'syncCatalogTrigger', TRIGGERS.length);
ck('setupCatalog：同步完成訊息', /商品主檔同步完成/.test(msg), msg);
X.setupCatalog();
ck('再跑一次不會裝兩個觸發器', TRIGGERS.length === 1);
ck('主檔分頁建好、512 桶', MINE['商品主檔(快取)'] && MINE['商品主檔(快取)'].getLastRow() === 513);
ck('有版本號', /^[0-9a-f]{12}$/.test(X.catalogInfo_().version), X.catalogInfo_());
READS_FROM_FOREIGN = 0;
const viaCat = X.posLookup_({ codes: ['4710000000017', '12345678905', 'ZZ-777', 'SKU-B', 'NOPE', 'SKU-E', 'NEW-1', '00123', 'SKU-D', 'SKU-F', 'SKU-G'] });
ck('查主檔：完全不讀外部試算表', READS_FROM_FOREIGN === 0, READS_FROM_FOREIGN);
const strip = r => r.items.map(x => [x.code, x.ok, x.reason, x.sku, x.name || '', x.spec || '', x.price == null ? null : x.price, x.priceSource || '', x.erpPrice == null ? null : x.erpPrice].join('|'));
const a1 = strip(live), a2 = strip(viaCat);
ck('主檔查到的結果跟即時查外部表一模一樣（品號、品名、規格、價格、來源、ERP價）', JSON.stringify(a1) === JSON.stringify(a2), a1.map((x, i) => x === a2[i] ? 'same' : x + ' ≠ ' + a2[i]));
ck('主檔查價的賣場一樣（主檔統一用標準賣場名稱）', viaCat.items.map(x => x.shop || '').join() === 'ODM,秀山莊,XLAND,秀山莊,,,,,,秀山莊,秀山莊', viaCat.items.map(x => x.shop));
ck('回傳主檔版本號', viaCat.catalogVersion === X.catalogInfo_().version);
r = X.publicPriceLookup_({ session: SESS, code: '4710000000017' });
ck('顧客查價走主檔：價格、圖片', r.found && r.item.price === 259 && /imgSpec$/.test(r.item.image), r.item);
Object.keys(CACHE).forEach(k => delete CACHE[k]); X.resetMemo();
ck('快取被清掉也查得到（改讀自己的分頁一列）', X.posLookup_({ codes: ['ZZ-777'] }).items[0].price === 999);
ck('快取清掉後也不讀外部', READS_FROM_FOREIGN === 0, READS_FROM_FOREIGN);
const v1 = X.catalogInfo_().version;
r = X.shopeeImport_({ shopId: '875898924', fileName: '3.xlsx', records: [['SKU-B', '113', '大寬嘴水壺', 'm3', '灰藍', '777'], ['SKU-H', '114', '新上架頭燈', 'm4', '白', '650']] });
ck('匯入後主檔馬上改好', r.ok && r.catalogPatched === true && r.catalogVersion !== v1, r);
X.resetMemo();
ck('匯入的新價格馬上查得到（SKU-B 777）', X.posLookup_({ codes: ['SKU-B'] }).items[0].price === 777);
ck('只在蝦皮新上架的商品也馬上查得到', X.posLookup_({ codes: ['SKU-H'] }).items[0].name === '新上架頭燈');
ck('條碼對照沒被匯入弄壞', X.posLookup_({ codes: ['12345678905'] }).items[0].sku === 'SKU-B');
X.syncCatalog_(); X.resetMemo();
ck('下一次整份同步後，POS 匯入的價格還在', X.posLookup_({ codes: ['SKU-B'] }).items[0].price === 777);
const dl = X.catalogDownload_();
ck('收銀台下載：512 桶', dl.ok && dl.buckets.length === 512, dl.error);
ck('完整下載標記為一致', dl.consistent === true, dl.consistent);
(() => { const sh = MINE['商品主檔(快取)']; const saved = sh._rows.slice(); sh._rows = sh._rows.slice(0, 450);
  const part = X.catalogDownload_();
  ck('寫到一半（少了幾十桶）時下載：標記為不一致，收銀台不會存', part.ok && part.consistent === false, part.consistent);
  sh._rows = saved; })();
ck('收銀台下載保留規格圖代碼（收銀畫面要顯示縮圖）', dl.buckets.some(x => x.indexOf('imgSpec') >= 0) && /shopeesz/.test(dl.imagePrefix));
ck('收銀台查價附縮圖網址', /imgSpec$/.test(X.posLookup_({ codes: ['4710000000017'] }).items[0].image));
let cnt = 0, codeCnt = 0; dl.buckets.forEach(b => { const o = JSON.parse(b); cnt += Object.keys(o.i).length; codeCnt += Object.keys(o.c).length; });
ck('下載內容的貨號數＝主檔貨號數', cnt === X.catalogInfo_().count && cnt >= 10, [cnt, X.catalogInfo_().count]);
ck('條碼各種寫法都展開了', codeCnt >= 6, codeCnt);
console.log('\n【庫存、儲位（鏡射）】');
let sy = X.syncCatalog_();
ck('庫存欄照表頭抓（規格之後、總計之前）', JSON.stringify(sy.stockNames) === JSON.stringify(['ODM士林倉', '三相之力', '山物獵人網購倉', '中華門市倉', '門外漢門市倉', '網購庫存倉', '總倉', '商品在途倉']), sy.stockNames);
ck('同步結果附上表頭、欄名來自山物倉地圖「庫存表」', Array.isArray(sy.erpHead) && sy.erpHead[0] === '品號' && /庫存表/.test(sy.stockHeaderFrom), [sy.erpHead && sy.erpHead[0], sy.stockHeaderFrom]);
ck('文山倉儲位讀到 2 筆', sy.wsLoc === 2, sy.wsLoc);
ck('山物倉儲位：優先用「儲位編號表」（表頭「商品編號」也認得），跳過別的儲位分頁和異動紀錄', sy.swLoc === 2 && sy.swLocTab === '儲位編號表', [sy.swLoc, sy.swLocTab]);
X.resetMemo();
const POSKEY = X.settings_()['收銀台金鑰'];
ck('系統設定自動產生收銀台金鑰', /^[0-9A-F]{8}$/.test(POSKEY), POSKEY);
let pl = X.posLookup_({ codes: ['SKU-A'] });
ck('沒金鑰：查價照常、但沒有庫存儲位', pl.ok && pl.items[0].price > 0 && pl.stockLocked === true && pl.items[0].stock === undefined && pl.items[0].wsLoc === undefined, pl.items[0]);
pl = X.posLookup_({ codes: ['SKU-A'], posKey: POSKEY.toLowerCase() });
const it0 = pl.items[0];
ck('有金鑰：各倉庫存（名稱＋數量）', !pl.stockLocked && it0.stock.length === 8 && it0.stock.find(s => s.name === '中華門市倉').qty === 2 && it0.stock.find(s => s.name === '山物獵人網購倉').qty === 0 && it0.stock.find(s => s.name === '網購庫存倉').qty === 5 && it0.stockTotal === 7, it0.stock);
ck('有金鑰：文山儲位、山物儲位', it0.wsLoc === 'A-03-2' && it0.swLoc === 'SW-B2-05', [it0.wsLoc, it0.swLoc]);
let cd = X.catalogDownload_({});
const recNo = JSON.parse(cd.buckets[X.bucketOf_('SKU-A')]).i['SKU-A'];
ck('沒金鑰下載主檔：拿掉庫存儲位', cd.stockLocked === true && recNo.length === 6, recNo.length);
cd = X.catalogDownload_({ posKey: POSKEY });
const recYes = JSON.parse(cd.buckets[X.bucketOf_('SKU-A')]).i['SKU-A'];
ck('有金鑰下載主檔：有庫存儲位', cd.stockLocked === false && recYes[7] === 'A-03-2' && recYes[8] === 'SW-B2-05' && recYes[6][5] === 5, recYes);
ck('主檔下載帶倉庫名稱', JSON.stringify(cd.stockNames) === JSON.stringify(sy.stockNames));
const STOREKEY = X.settings_()['門市查詢金鑰'];
ck('系統設定自動產生門市查詢金鑰（跟收銀台那組不同）', /^[0-9A-F]{8}$/.test(STOREKEY) && STOREKEY !== POSKEY, STOREKEY);
cd = X.catalogDownload_({ posKey: STOREKEY });
ck('門市查詢金鑰也能下載庫存儲位', cd.stockLocked === false && JSON.parse(cd.buckets[X.bucketOf_('SKU-A')]).i['SKU-A'][7] === 'A-03-2');
ck('金鑰錯誤當沒金鑰', X.posLookup_({ codes: ['SKU-A'], posKey: 'WRONG' }).stockLocked === true);
const pub = X.publicPriceLookup_({ session: SESS, code: 'SKU-A' });
ck('顧客查價永遠沒有庫存儲位', pub.ok && pub.item && pub.item.stock === undefined && pub.item.wsLoc === undefined, pub.item);

(() => {
  // 正式環境實際的樣子：快取第 2 列是資料、沒有表頭 → 欄名一樣從「庫存表」來，而且第 2 列那筆不能漏
  const erpSh = BOOKS['1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4'].getSheetByName('山物地圖(快取)');
  const savedRow = erpSh._rows[1];
  const r2 = new Array(16).fill(''); r2[0] = 'SKU-ROW2'; r2[1] = '第二列商品'; r2[7] = 1; r2[11] = 1; r2[14] = 11620; r2[15] = 6391;
  erpSh._rows[1] = r2;
  const s0 = X.syncCatalog_(); X.resetMemo();
  ck('快取第 2 列是資料：照樣從「庫存表」抓到 8 個倉', s0.stockNames.length === 8 && /庫存表/.test(s0.stockHeaderFrom), [s0.stockNames, s0.stockHeaderFrom]);
  const r2it = X.posLookup_({ codes: ['SKU-ROW2'], posKey: POSKEY }).items[0];
  ck('第 2 列那筆商品沒有漏掉（門外漢門市倉 1）', r2it.ok && r2it.stock.find(s => s.name === '門外漢門市倉').qty === 1 && r2it.stockTotal === 1, r2it);
  erpSh._rows[1] = savedRow;
  const stockSh = BOOKS['1rVAAGPeTc3p4m0xpKLnByteYELW1imuhLPhJhTmbI_8'].getSheetByName('庫存表');
  const savedHead = stockSh._rows[0]; stockSh._rows[0] = ['亂掉的表頭'];   // 來源表頭讀不到 → 退回快取自己的表頭
  const saved = erpSh._rows[1][11]; erpSh._rows[1][11] = '';   // 再拿掉「總計」
  const s2 = X.syncCatalog_();
  ck('表頭沒有「總計」：改用欄名認出 8 個倉', s2.stockNames.length === 8 && s2.stockNames[0] === 'ODM士林倉' && s2.stockNames[7] === '商品在途倉', s2.stockNames);
  X.resetMemo();
  const it = X.posLookup_({ codes: ['SKU-A'], posKey: POSKEY }).items[0];
  ck('沒有總計欄時自己加總（2+5=7）', it.stockTotal === 7 && it.stock.find(s => s.name === '網購庫存倉').qty === 5, [it.stockTotal, it.stock]);
  erpSh._rows[1][11] = saved; stockSh._rows[0] = savedHead; X.syncCatalog_(); X.resetMemo();
})();

console.log('\n【收銀人員：鏡射出貨系統人員】');
ck('同步後有「人員(鏡射)」分頁', !!MINE['人員(鏡射)'] && MINE['人員(鏡射)'].getLastRow() === 4, MINE['人員(鏡射)'] && MINE['人員(鏡射)']._rows);
let sl = X.staffList_();
ck('名單：工號（保留前導零）、姓名，空列略過', sl.ok && JSON.stringify(sl.staff) === JSON.stringify([{ id: '001', name: '小明' }, { id: '002', name: '小華' }, { id: '003', name: '阿美' }]), sl);
READS_FROM_FOREIGN = 0; delete CACHE.staff1;
sl = X.staffList_();
ck('讀自己的鏡射，不去讀出貨系統', sl.ok && sl.from === 'mirror' && READS_FROM_FOREIGN === 0, [sl.from, READS_FROM_FOREIGN]);

console.log('\n【顧客查價頁：模糊搜尋】');
ck('搜尋索引分頁建好', !!MINE['搜尋索引(快取)'] && MINE['搜尋索引(快取)'].getLastRow() >= 2);
let ps = X.publicSearch_({ session: SESS, q: 'sku-' });
ck('搜品號一部分（不分大小寫）', ps.ok && ps.total >= 5 && ps.items.every(x => /^SKU-/.test(x.sku)), ps);
ck('沒有價格的不給顧客看（SKU-E）', !ps.items.some(x => x.sku === 'SKU-E'), ps.items.map(x => x.sku));
ck('顧客看到的是取最低後的價格、有圖', (ps.items.find(x => x.sku === 'SKU-A') || {}).price === 259 && /imgSpec$/.test((ps.items.find(x => x.sku === 'SKU-A') || {}).image), ps.items.find(x => x.sku === 'SKU-A'));
ck('只回顧客該看的欄位', ps.items.every(x => Object.keys(x).sort().join() === 'image,name,price,sku,spec'), ps.items[0]);
ps = X.publicSearch_({ session: SESS, q: '冰絲 深林' });
ck('品名＋規格多關鍵字', ps.ok && ps.items.length === 1 && ps.items[0].sku === 'SKU-A', ps);
ps = X.publicSearch_({ session: SESS, q: 'skua' });
ck('少打 - 也找得到，品號開頭的排前面', ps.ok && ps.items[0].sku === 'SKU-A', ps.items.map(x => x.sku));
ck('沒通行證不能搜', X.publicSearch_({ q: 'sku' }).needEntry === true);
ck('少於 2 個字不搜', X.publicSearch_({ session: SESS, q: 's' }).ok === false);
ck('找不到回空清單', (r => r.ok && r.total === 0 && r.items.length === 0)(X.publicSearch_({ session: SESS, q: 'zzzqqq' })));
CLOCK = '23:00'; ck('打烊後不能搜', X.publicSearch_({ session: SESS, q: 'sku' }).closed === true); CLOCK = '10:00';
ck('同步沒變的話版本號不變', (() => { const v = X.catalogInfo_().version; X.syncCatalog_(); return X.catalogInfo_().version === v; })());

console.log('\n【自動更新】');
const myCode = fs.readFileSync(process.argv[2], 'utf8');
const SC = ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/script.projects'];
NET.code = myCode; NET.manifest = JSON.stringify({ oauthScopes: SC }); NET.curScopes = SC;
NET.deployments = [{ deploymentId: 'AKfyMAIN', deploymentConfig: { versionNumber: 3 }, entryPoints: [{ entryPointType: 'WEB_APP' }], updateTime: '2026-12-17T08:00:00Z' }];
r = X.selfUpdate_({ by: '排程' });
ck('程式跟 GitHub 同版、但部署還指在舊版：只重新部署、不換內容', r.ok && r.updated && r.contentReplaced === false && NET.calls.join(',') === 'GET /content,POST /versions,GET /deployments,PUT /deployments/AKfyMAIN', [r, NET.calls]);
ck('記下部署的是哪一版程式', PROPS.deployedCodeVersion === X.POS_BACKEND_VERSION, PROPS.deployedCodeVersion);
NET.calls = []; delete PROPS.webAppDeploymentId;
r = X.selfUpdate_({ by: '排程' });
ck('程式和部署都是最新：不動', r.ok && r.upToDate && NET.calls.length === 0, [r, NET.calls]);
const newCode = myCode.replace(/const POS_BACKEND_VERSION = '[^']+'/, "const POS_BACKEND_VERSION = '2099-01-01.1'");
NET.code = newCode;
NET.deployments = [
  { deploymentId: 'HEAD', deploymentConfig: {}, entryPoints: [{ entryPointType: 'WEB_APP' }], updateTime: '2026-12-17T09:00:00Z' },
  { deploymentId: 'AKfyOLD', deploymentConfig: { versionNumber: 1 }, entryPoints: [{ entryPointType: 'WEB_APP' }], updateTime: '2026-12-17T07:00:00Z' },
  { deploymentId: 'AKfyMAIN', deploymentConfig: { versionNumber: 3 }, entryPoints: [{ entryPointType: 'WEB_APP' }], updateTime: '2026-12-17T08:00:00Z' } ];
r = X.selfUpdate_({ by: '排程' });
ck('有新版：更新成功', r.ok && r.updated && r.to === '2099-01-01.1' && r.versionNumber === 7, r);
ck('順序：讀內容→換內容→建版本→查部署→改部署', NET.calls.join(',') === 'GET /content,PUT /content,POST /versions,GET /deployments,PUT /deployments/AKfyMAIN', NET.calls);
ck('換內容送了 Code 跟 appsscript 兩個檔', NET.lastContent.files.map(f => f.name).sort().join() === 'Code,appsscript' && NET.lastContent.files.find(f => f.name === 'Code').source === newCode);
ck('部署指到新版本 7（不是 HEAD、是最近更新的那個正式部署，網址不變）', NET.lastDeploy.id === 'AKfyMAIN' && NET.lastDeploy.body.deploymentConfig.versionNumber === 7, NET.lastDeploy);
ck('記下部署 ID，下次不用再查', PROPS.webAppDeploymentId === 'AKfyMAIN');
ck('寫了更新紀錄', MINE['程式更新紀錄'] && /已更新並重新部署/.test(MINE['程式更新紀錄']._rows[1][4]), MINE['程式更新紀錄'] && MINE['程式更新紀錄']._rows);
NET.calls = [];
X.selfUpdate_({ by: '排程' });
ck('第二次不再查部署清單', NET.calls.indexOf('GET /deployments') < 0, NET.calls);
NET.calls = []; NET.code = '<html>404</html>';
r = X.selfUpdate_({});
ck('GitHub 給的東西不像程式：不更新', r.ok === false && NET.calls.length === 0, r);
NET.code = ''; r = X.selfUpdate_({});
ck('GitHub 讀不到：不更新', r.ok === false && /讀不到/.test(r.error), r);
NET.code = newCode; NET.manifest = JSON.stringify({ oauthScopes: SC.concat(['https://www.googleapis.com/auth/gmail.send']) });
NET.calls = []; r = X.selfUpdate_({});
ck('新版本要新權限：不自動部署、說要授權', r.needAuth === true && NET.calls.join() === 'GET /content', [r, NET.calls]);
NET.manifest = JSON.stringify({ oauthScopes: SC }); NET.apiOn = false;
r = X.selfUpdate_({});
ck('Apps Script API 沒打開：講清楚去哪裡打開', r.ok === false && /usersettings/.test(r.error), r);
TRIGGERS.push({ getHandlerFunction: () => 'autoUpdateTrigger' });
X.autoUpdateTrigger();
ck('排程遇到 API 沒開：把自己移除', !TRIGGERS.some(t => t.getHandlerFunction() === 'autoUpdateTrigger'), TRIGGERS.map(t => t.getHandlerFunction()));
NET.apiOn = true;
CACHE.selfUpdating = '1';
ck('同時只跑一個更新', X.selfUpdate_({}).busy === true);
delete CACHE.selfUpdating;
NET.code = myCode; TRIGGERS.length = 0; X.setupCatalog();
msg = X.setupAutoUpdate();
ck('setupAutoUpdate：裝每小時自動更新觸發器，不重複', TRIGGERS.filter(t => t.getHandlerFunction() === 'autoUpdateTrigger').length === 1 && (X.setupAutoUpdate(), TRIGGERS.filter(t => t.getHandlerFunction() === 'autoUpdateTrigger').length === 1), TRIGGERS.map(t => t.getHandlerFunction()));
ck('setupAutoUpdate：回報 API OK，並把網頁應用程式重新部署到目前這一版', /Apps Script API：OK/.test(msg) && /已重新部署到/.test(msg), msg);
ck('setupAutoUpdate 再跑一次：已是最新版', /最新版/.test(X.setupAutoUpdate()));
r = X.backendInfo_();
ck('backendInfo：版本、兩個排程都在', r.version === X.POS_BACKEND_VERSION && r.autoUpdate && r.catalogSync, r);

console.log('\n【ERP 沒有的商品（賣完了）】');
{
  const ship = BOOKS['1ogk_YvgJvFhjlnlF0QFiy1LaNMd89Qoe49slswk7Ubs'];
  ship.getSheetByName('條碼轉品號')._rows.push(['', 'SOLD-1', '4719999999990', '已賣完的帽子']);
  BOOKS['1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4'].getSheets().find(x => x.getName().trim() === '文山倉儲位')._rows.push(['SOLD-2', '只剩儲位的杯子', 'D-01-1', '']);
  const before = X.posLookup_({ codes: ['SKU-B'], posKey: POSKEY }).items[0];
  const erpSh = BOOKS['1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4'].getSheetByName('山物地圖(快取)');
  const iB = erpSh._rows.findIndex(r => r && r[0] === 'SKU-B');
  const saved = erpSh._rows[iB]; erpSh._rows[iB] = [];
  const sy2 = X.syncCatalog_(); X.resetMemo();
  const s1 = X.posLookup_({ codes: ['4719999999990'], posKey: POSKEY }).items[0];
  ck('條碼轉品號有、ERP 沒有：掃條碼查得到品名，各倉 0、標 noErp', s1.found && s1.sku === 'SOLD-1' && s1.name === '已賣完的帽子' && s1.noErp && s1.stock.every(x => x.qty === 0) && s1.reason === 'no_price', s1);
  const s2 = X.posLookup_({ codes: ['SOLD-2'], posKey: POSKEY }).items[0];
  ck('文山倉儲位有、ERP 沒有：查得到品名和儲位', s2.found && s2.name === '只剩儲位的杯子' && s2.wsLoc === 'D-01-1' && s2.noErp, s2);
  const b2 = X.posLookup_({ codes: ['SKU-B'], posKey: POSKEY }).items[0];
  ck('上次在 ERP、這次不見了：留住上次的品名和定價／特惠價，各倉 0', b2.found && b2.noErp && b2.name === before.name && b2.listPrice === before.listPrice && b2.specialPrice === before.specialPrice && b2.stockTotal === 0 && b2.stock.every(x => x.qty === 0), [before, b2]);
  ck('同步結果回報補了幾筆', sy2.fromBarcode >= 1 && sy2.fromWsLoc >= 1 && sy2.carried >= 1, [sy2.fromBarcode, sy2.fromWsLoc, sy2.carried]);
  ck('條碼前後的星號（Code 39）去掉再查', X.posLookup_({ codes: ['*SKU-A*'] }).items[0].sku === 'SKU-A' && X.posLookup_({ codes: ['4719999999990*'] }).items[0].sku === 'SOLD-1');
  ck('沒金鑰：noErp 商品也不會帶出庫存儲位', X.posLookup_({ codes: ['SOLD-2'] }).items[0].wsLoc === undefined);
  erpSh._rows[iB] = saved;
  X.syncCatalog_(); X.resetMemo();
  const b3 = X.posLookup_({ codes: ['SKU-B'], posKey: POSKEY }).items[0];
  ck('重新進貨回到 ERP：以 ERP 為準、不再標 noErp', b3.found && !b3.noErp && b3.listPrice === before.listPrice, b3);
}

console.log('\n【入口】');
let out = JSON.parse(X.doPost({ postData: { contents: JSON.stringify({ action: 'publicPriceLookup', session: SESS, code: 'SKU-D' }) } }));
ck('doPost 查價', out.ok && out.found && out.item.price === 88, out);
lockOk = false;
out = JSON.parse(X.doPost({ postData: { contents: JSON.stringify({ action: 'posCheckout', sale: Object.assign({}, sale, { receiptNo: 'P20261218-090000-ZZ' }) }) } }));
ck('搶不到鎖回 JSON 錯誤、不寫', out.ok === false && /忙碌/.test(out.error) && sh.getLastRow() === 4, out);
out = JSON.parse(X.doPost({ postData: { contents: JSON.stringify({ action: 'publicPriceLookup', session: SESS, code: 'SKU-B' }) } }));
ck('查價不拿鎖（鎖被佔也查得到）', out.ok && out.found, out);
lockOk = true;
ck('壞掉的請求回 JSON 錯誤', JSON.parse(X.doPost({ postData: { contents: '{bad' } })).ok === false);
ck('不認得的動作', /unknown action/.test(JSON.parse(X.doPost({ postData: { contents: '{"action":"x"}' } })).error));
ck('doGet 回版本', JSON.parse(X.doGet({})).ok === true);

console.log('\n【別人的試算表】');
ck('ERP、蝦皮價格表、出貨後端一格都沒寫', WRITES_TO_FOREIGN === 0, WRITES_TO_FOREIGN);

console.log(fail ? '\n' + fail + ' 項失敗' : '\n全部通過');
process.exit(fail ? 1 : 0);
