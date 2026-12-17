// 文山前台 POS 後端的離線測試台
//
// 用法（在 pos 資料夾裡）：cp Code.gs /tmp/PosRun.js && node tests/pos_harness.js /tmp/PosRun.js
//
// 重點：
//   1. 掃國際碼（各種寫法）要對到品號；價格用蝦皮價（照賣場優先順序），沒上架才退回 ERP 價
//   2. 顧客查價不能洩漏內部資料
//   3. 結帳金額以後端重算為準；同一張單送兩次只記一次
//   4. 作廢不刪列；當日合計不算作廢的單
//   5. 別的試算表（ERP、出貨後端）一格都不寫
const fs = require('fs'), vm = require('vm');

let WRITES_TO_FOREIGN = 0;
function makeSheet(name, rows, foreign){
  const sh = {
    _name: name, _rows: rows.map(r => r.slice()), _frozen: 0,
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r && r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => (r || []).length).concat([1])); },
    setFrozenRows(n){ this._frozen = n; },
    appendRow(row){ if(foreign) WRITES_TO_FOREIGN++; this._rows[this.getLastRow()] = row.slice(); },
    getRange(r, c, nr, nc){
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const w = () => { if(foreign) WRITES_TO_FOREIGN++; };
      const rng = {
        getValues(){ const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r - 1 + i] || []; const t = [];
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
                if(exact ? v === text : v.indexOf(text) >= 0) out.push({getRow: () => r + i});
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
function book(sheets){ return {getSheetByName: n => sheets[n] || null}; }

const CACHE = {};
const scriptCache = {
  get: k => (CACHE[k] === undefined ? null : CACHE[k]), put: (k, v) => { CACHE[k] = v; },
  getAll: ks => { const o = {}; ks.forEach(k => { if(CACHE[k] !== undefined) o[k] = CACHE[k]; }); return o; },
  putAll: o => Object.keys(o).forEach(k => { CACHE[k] = o[k]; }),
};
const MINE = {};
const activeSS = {
  getSpreadsheetTimeZone: () => 'Asia/Taipei',
  getSheetByName: n => MINE[n] || null,
  insertSheet: n => (MINE[n] = makeSheet(n, [])),
};
const BOOKS = {};
let NOW = '2026/12/17 10:00:00';
let lockOk = true;
const sandbox = {
  console, Logger: { log(){} },
  DriveApp: { getFileById: () => ({ getLastUpdated: () => new Date() }) },
  Utilities: { formatDate: (d, tz, fmt) => fmt === 'yyyy/MM/dd' ? NOW.slice(0, 10) : NOW },
  CacheService: { getScriptCache: () => scriptCache },
  LockService: { getScriptLock: () => ({ tryLock: () => lockOk, releaseLock(){} }) },
  ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
  SpreadsheetApp: { getActiveSpreadsheet: () => activeSS, openById: id => BOOKS[id], flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const src = fs.readFileSync(process.argv[2], 'utf8')
  + "\n;globalThis.__x = {posLookup_, publicPriceLookup_, posCheckout_, posVoid_, posDaySummary_, sellPrice_, doPost, doGet,"
  + " ERP_SOURCE_ID, SHIP_BACKEND_ID, SHEET_SALES};\n";
vm.runInContext(src, sandbox, { filename: 'Code.gs' });
const X = sandbox.__x;

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

// ---------- ERP：第 2 列表頭、第 3 列起資料；這裡故意把定價／特惠價放在非預設欄，測表頭偵測 ----------
const head = new Array(16).fill(''); head[0] = '品號'; head[1] = '品名'; head[2] = '規格'; head[14] = '定價'; head[15] = '特惠價';
const erpRows = [new Array(16).fill('過期表頭'), head];
function erp(sku, name, spec, list, special){ const r = new Array(16).fill(''); r[0] = sku; r[1] = name; r[2] = spec; r[8] = 5; r[14] = list; r[15] = special; erpRows.push(r); }
erp('SKU-A', '冰絲魔術頭巾', '深林之木', 350, 299);
erp('SKU-B', '大寬嘴水壺', '灰藍', 990, '');
erp('SKU-C', '登山杖', '', 1200, 1500);
erp('SKU-D', '只有特惠價', '', '', '88');
erp('SKU-E', '沒價格', '', '', '');
erp('00123', '純數字品號', '', '1,280', '');
BOOKS['1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4'] = book({'山物地圖(快取)': makeSheet('山物地圖(快取)', erpRows, true)});
// 蝦皮價格表：SKU-A 掛兩個賣場（秀山莊 279、ODM 259）→ 照優先順序取秀山莊；
// SKU-C 只在 ODM／XLAND → 取最低；SKU-F 蝦皮有、ERP 沒有；SKU-B、SKU-D 沒上架 → ERP 價
const SH = ['賣場ID','賣場名稱','商品ID','商品名稱','商品選項ID','商品規格名稱','選項序號','選項名稱','選項圖片','第二階規格','商品選項貨號','價格','對應方式'];
const sp = (shop, item, spec, sku, price) => ['S', shop, 'I', item, 'M', spec, 1, spec, '', '', sku, price, ''];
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
ck('國際碼對到 SKU-A、用蝦皮價（優先賣場秀山莊 279，不是較低的 ODM 259）', by['4710000000017'].sku === 'SKU-A' && by['4710000000017'].price === 279 && by['4710000000017'].priceSource === 'shopee' && /秀山莊/.test(by['4710000000017'].shop), by['4710000000017']);
ck('兩個賣場都列出來', by['4710000000017'].shopee.length === 2, by['4710000000017'].shopee);
ck('ERP 價也附上（對照 COSMOS）', by['4710000000017'].erpPrice === 299 && by['4710000000017'].listPrice === '350', by['4710000000017']);
ck('有更新時間', !!r.updatedAt);
ck('品名規格帶出來', by['4710000000017'].name === '冰絲魔術頭巾' && by['4710000000017'].spec === '深林之木');
ck('前導 0 被吃掉的 11 碼也對得到；蝦皮沒上架退回 ERP 價', by['12345678905'].sku === 'SKU-B' && by['12345678905'].price === 990 && by['12345678905'].priceSource === 'erp', by['12345678905']);
ck('條碼補充表對得到；優先賣場沒有就取最低 1050', by['ZZ-777'].sku === 'SKU-C' && by['ZZ-777'].price === 1050 && by['ZZ-777'].shop === 'XLAND', by['ZZ-777']);
ck('直接掃品號', by['SKU-B'].ok && by['SKU-B'].price === 990);
ck('查不到 → not_found', !by['NOPE'].ok && by['NOPE'].reason === 'not_found', by['NOPE']);
ck('ERP 沒價格、蝦皮價格空白 → no_price', !by['SKU-E'].ok && by['SKU-E'].reason === 'no_price', by['SKU-E']);
ck('蝦皮有、ERP 沒有 → 用蝦皮的品名規格', by['SKU-F'].ok && by['SKU-F'].price === 450 && by['SKU-F'].name === '蝦皮才有的帽子' && by['SKU-F'].spec === '黑' && by['SKU-F'].erpPrice === null, by['SKU-F']);
ck('品名補充有、ERP 沒有 → 帶品名、no_price', by['NEW-1'].name === '新到貨水壺' && by['NEW-1'].reason === 'no_price', by['NEW-1']);
ck('千分位價格、純數字品號', by['00123'].price === 1280, by['00123']);
ck('字串型特惠價', by['SKU-D'].price === 88, by['SKU-D']);
ck('一次最多 30 個', X.posLookup_({ codes: Array.from({ length: 31 }, (_, i) => 'K' + i) }).ok === false);
ck('第二次查走快取（快取裡有品號）', Object.keys(CACHE).some(k => k === 'item2_SKU-A'));

console.log('\n【顧客查價】');
r = X.publicPriceLookup_({ code: '4710000000017' });
ck('查得到', r.ok && r.found, r);
ck('顧客看到的是蝦皮價', r.item.price === 279, r.item);
ck('有規格圖用規格圖', /imgSpec$/.test(r.item.image), r.item.image);
ck('只回顧客該看的欄位（沒有賣場、ERP、庫存）', Object.keys(r.item).sort().join(',') === 'image,name,price,sku,spec', Object.keys(r.item));
r = X.publicPriceLookup_({ code: 'SKU-B' });
ck('蝦皮沒上架的顯示 ERP 價', r.item.price === 990, r.item);
ck('查不到回 found:false', (r = X.publicPriceLookup_({ code: 'NOPE' })).ok === true && r.found === false, r);
ck('空字串回錯誤', X.publicPriceLookup_({ code: '' }).ok === false);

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

console.log('\n【入口】');
let out = JSON.parse(X.doPost({ postData: { contents: JSON.stringify({ action: 'publicPriceLookup', code: 'SKU-D' }) } }));
ck('doPost 查價', out.ok && out.found && out.item.price === 88, out);
lockOk = false;
out = JSON.parse(X.doPost({ postData: { contents: JSON.stringify({ action: 'posCheckout', sale: Object.assign({}, sale, { receiptNo: 'P20261218-090000-ZZ' }) }) } }));
ck('搶不到鎖回 JSON 錯誤、不寫', out.ok === false && /忙碌/.test(out.error) && sh.getLastRow() === 4, out);
out = JSON.parse(X.doPost({ postData: { contents: JSON.stringify({ action: 'publicPriceLookup', code: 'SKU-B' }) } }));
ck('查價不拿鎖（鎖被佔也查得到）', out.ok && out.found, out);
lockOk = true;
ck('壞掉的請求回 JSON 錯誤', JSON.parse(X.doPost({ postData: { contents: '{bad' } })).ok === false);
ck('不認得的動作', /unknown action/.test(JSON.parse(X.doPost({ postData: { contents: '{"action":"x"}' } })).error));
ck('doGet 回版本', JSON.parse(X.doGet({})).ok === true);

console.log('\n【別人的試算表】');
ck('ERP、蝦皮價格表、出貨後端一格都沒寫', WRITES_TO_FOREIGN === 0, WRITES_TO_FOREIGN);

console.log(fail ? '\n' + fail + ' 項失敗' : '\n全部通過');
process.exit(fail ? 1 : 0);
