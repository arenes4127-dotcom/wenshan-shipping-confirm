// 蝦皮資料更新（APP 拖檔案）：自動認賣場與檔案種類、預覽不寫、更新／新增／價格異動／媒體資訊的圖
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/shopee_import_harness.js /tmp/CodeRun.js
// 目標表「貨號對應選項」是記憶體裡的假表，不碰真的檔案。
const fs = require('fs'), vm = require('vm');
function makeSheet(name, rows){
  const sh = { _name: name, _rows: rows.map(r => r.slice()), _writes: 0,
    getName(){ return this._name; },
    getLastRow(){ let last = 0; this._rows.forEach((r, i) => { if(r.some(v => String(v == null ? '' : v) !== '')) last = i + 1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r => r.length).concat([1])); },
    getRange(r, c, nr, nc){
      nr = nr == null ? 1 : nr; nc = nc == null ? 1 : nc;
      const api = {
        getValues(){ const o = []; for(let i = 0; i < nr; i++){ const row = sh._rows[r-1+i] || []; const t = []; for(let j = 0; j < nc; j++) t.push(row[c-1+j] === undefined ? '' : row[c-1+j]); o.push(t); } return o; },
        setValues(v){ sh._writes++; for(let i = 0; i < v.length; i++){ while(sh._rows.length < r + i) sh._rows.push([]); if(!sh._rows[r-1+i]) sh._rows[r-1+i] = []; for(let j = 0; j < v[i].length; j++) sh._rows[r-1+i][c-1+j] = v[i][j]; } return api; },
        setValue(v){ return api.setValues([[v]]); }, setNumberFormat(){ return api; },
      };
      return api;
    },
  };
  return sh;
}
const H = ['賣場ID','賣場名稱','商品ID','商品名稱','商品選項ID','商品規格名稱','選項序號','選項名稱','選項圖片','第二階規格','商品選項貨號','價格','對應方式'];
const TARGET = {}, BACKEND = {}, CACHE = {}, PROPS = {};
const LOCKS = {script: 0, doc: 0, released: 0, docBusy: false};
const sandbox = { console, Logger: {log(){}}, Date,
  Utilities: { formatDate: () => '2026/12/10 12:00:00', sleep(){} },
  CacheService: { getScriptCache: () => ({ get: k => CACHE[k] || null, put: (k, v) => { CACHE[k] = v; }, remove: k => { delete CACHE[k]; }, removeAll: ks => ks.forEach(k => delete CACHE[k]),
    getAll: () => ({}), putAll(){} }) },
  LockService: { getScriptLock: () => { LOCKS.script++; return { tryLock: () => true, releaseLock(){} }; },
                 getDocumentLock: () => { LOCKS.doc++; return { tryLock: () => !LOCKS.docBusy, releaseLock(){ LOCKS.released++; } }; } },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => (PROPS[k] === undefined ? null : PROPS[k]), setProperty: (k, v) => { PROPS[k] = String(v); } }) },
  ScriptApp: { getProjectTriggers: () => [] }, ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } }, HtmlService: {}, DriveApp: {},
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => BACKEND[n] || null, insertSheet: n => (BACKEND[n] = makeSheet(n, [])), getSpreadsheetTimeZone: () => 'Asia/Taipei',
      getSheets: () => Object.values(BACKEND), deleteSheet: sh => { delete BACKEND[sh.getName()]; } }),
    openById: () => ({ getSheetByName: n => TARGET[n] || null, getSheets: () => Object.values(TARGET) }), flush(){} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.argv[2], 'utf8') + '\n;globalThis.__x = {shopeeApplyFile_, shopeeDetect_, SPEC_IMAGE_TAB, doPost, NO_LOCK_ACTIONS, shopeeRemoveOldTabsOnce_};', sandbox);
const X = sandbox.__x;
let fail = 0;
const ck = (c, m, x) => { console.log((c ? '✅ ' : '❌ ') + m + (c || x === undefined ? '' : '　' + JSON.stringify(x))); if(!c) fail++; };

// 蝦皮 sales_info 匯出檔的樣子：第 1 列英文欄名、第 2 列 sales_info＋賣場ID、第 3 列中文表頭、4～6 列說明、第 7 列起資料
const salesFile = (shopId, rows) => [
  ['et_title_product_id','et_title_product_name','et_title_variation_id','et_title_variation_name','et_title_parent_sku','et_title_variation_sku','et_title_variation_price','ps_gtin_code','et_title_variation_stock'],
  ['sales_info','35b74571cd927608dc4cc2b998b916cb','0', shopId, '{"search_condition":{}}'],
  ['商品ID','商品名稱','商品選項ID','商品規格名稱','主商品貨號','商品選項貨號','價格','國際條碼 (GTIN)','庫存'],
  ['','','','','','','必填','','必填'], ['','','','','','','','',''], ['','','','','','','請為商品價格輸入 1 - 499999 的數字，','',''],
].concat(rows);
const reset = () => {
  TARGET[X.SPEC_IMAGE_TAB] = makeSheet(X.SPEC_IMAGE_TAB, [H,
    ['875898924','秀山莊','100','手套','1001','淺灰','1','淺灰','https://img/old-gray','','SKU-A',500,'完全相符'],
    ['875898924','秀山莊','100','手套','1002','黑白','2','黑白','','','SKU-C',500,'完全相符'],
    ['1451255398','XLAND','900','別賣場同貨號','9001','','1','','','','SKU-A',777,'無規格(單一SKU)'],
  ]);
};
const T = () => TARGET[X.SPEC_IMAGE_TAB]._rows;

console.log('【認檔案】');
ck(X.shopeeDetect_(salesFile('875898924', [])).shopName === '秀山莊', '第 2 列的賣場ID 875898924 → 秀山莊');
let r = X.shopeeApplyFile_({name: 'x.xlsx', values: salesFile('123456', [['1','a','2','','','S1','10','','1']])}, true);
ck(!r.ok && /不認得的賣場代碼 123456/.test(r.error), '不認得的賣場：擋下、說清楚', r);
r = X.shopeeApplyFile_({name: 'x.xlsx', values: [['品號','品名'], ['A','B']]}, true);
ck(!r.ok && /不像蝦皮/.test(r.error), '不是蝦皮匯出檔：擋下', r);

console.log('\n【銷售資訊：預覽】');
reset();
const sales = salesFile('875898924', [
  ['100','手套','1001','淺灰','','SKU-A','520','00','3'],      // 價格 500→520
  ['100','手套','1002','黑白','','SKU-C','500','00','2'],      // 沒變
  ['100','手套','1003','粉色','','SKU-D','1,280','00','1'],    // 新增（價格有千分位）
  ['200','帽子','2001','','HAT-1','','300','00','1'],          // 新增，主商品貨號
  ['300','沒貨號','3001','','','','100','00','1'],             // 沒貨號：略過
  ['100','手套','1003','粉色','','SKU-D','1280','00','1'],     // 同一檔重複：不重複新增
]);
const before = JSON.stringify(T());
r = X.shopeeApplyFile_({name: '1.xlsx', values: sales}, true);
ck(r.ok && r.shop === '秀山莊' && r.typeName === '銷售資訊', '預覽：認出秀山莊、銷售資訊', r);
ck(r.updated === 1 && r.unchanged === 1 && r.added === 2 && r.priceChanged === 1 && r.noSku === 1, '預覽數字：更新 1、沒變 1、新增 2、價格有變 1、沒貨號 1', r);
ck(r.priceSamples[0] === 'SKU-A：500 → 520', '列出價格變動', r.priceSamples);
ck(JSON.stringify(T()) === before, '預覽沒有寫入');

console.log('\n【銷售資訊：確認寫入】');
r = X.shopeeApplyFile_({name: '1.xlsx', values: sales}, false);
const t = T(), find = (shop, sku) => t.find(x => x[0] === shop && x[10] === sku);
ck(find('875898924', 'SKU-A')[11] === 520 && find('875898924', 'SKU-A')[8] === 'https://img/old-gray', 'SKU-A 價格改 520，原本的圖保留');
ck(find('1451255398', 'SKU-A')[11] === 777, '別的賣場同貨號（XLAND SKU-A）沒被動到');
ck(find('875898924', 'SKU-D') && find('875898924', 'SKU-D')[11] === 1280 && find('875898924', 'SKU-D')[6] === 3, '新增 SKU-D：價格 1280（千分位去掉）、選項序號 3');
ck(find('875898924', 'HAT-1') && find('875898924', 'HAT-1')[12] === '無規格(單一SKU)', '新增 HAT-1（沒規格的單品）');
ck(t.filter(x => x[10] === 'SKU-D').length === 1, '同一檔重複的貨號只新增一列');
ck(TARGET[X.SPEC_IMAGE_TAB]._writes <= 2, '整段寫回（不是一格一格）：寫入 ' + TARGET[X.SPEC_IMAGE_TAB]._writes + ' 次');
r = X.shopeeApplyFile_({name: '1.xlsx', values: sales}, true);
ck(r.updated === 0 && r.added === 0 && r.unchanged === 5, '再預覽一次：全部沒變（5 筆，含同檔重複那筆）', r);

console.log('\n【媒體資訊：選項圖片】');
const media = [
  ['et_title_product_id','et_title_product_name','option_1_for_variation_1','option_image_1_for_variation_1','option_2_for_variation_1','option_image_2_for_variation_1'],
  ['media_info','hash','0','875898924','{}'],
  ['商品ID','商品名稱','選項1','選項1圖片','選項2','選項2圖片'],
  ['','','','','',''],
  ['100','手套','淺灰','https://img/new-gray','黑白','https://img/new-bw'],
];
r = X.shopeeApplyFile_({name: 'm.xlsx', values: media}, true);
ck(r.ok && r.typeName === '媒體資訊' && r.imageUpdated === 2, '預覽：媒體資訊、2 張圖要更新', r);
X.shopeeApplyFile_({name: 'm.xlsx', values: media}, false);
ck(find('875898924', 'SKU-A')[8] === 'https://img/new-gray' && find('875898924', 'SKU-C')[8] === 'https://img/new-bw', '淺灰、黑白的圖寫進去');
ck(find('875898924', 'SKU-A')[11] === 520, '圖片更新不動價格');


console.log('\n【媒體資訊：蝦皮真實檔案的欄名（et_title_ 前綴）＋主商品圖】');
// 2026-12-10 用使用者的真實匯出檔才發現：欄名是 et_title_option_1_for_variation_1，不是 option_1_for_variation_1
const realMedia = [
  ['et_title_product_id','et_title_parent_sku','et_title_product_name','et_title_product_category','ps_item_cover_image','ps_item_image.1',
   'et_title_variation_1','et_title_option_1_for_variation_1','et_title_option_image_1_for_variation_1','et_title_option_2_for_variation_1','et_title_option_image_2_for_variation_1'],
  ['media_info','hash','0','875898924','{"search_condition":{}}'],
  ['商品ID','主商品貨號','商品名稱','商品分類','主商品圖片','商品圖片 1','規格名稱','選項1','選項1圖片','選項2','選項2圖片'],
  ['','','','','必填','選填'],
  ['','','','','請輸入圖片的 URL','請輸入圖片的 URL'],
  ['','','','','','','','','','',''],
  ['100','','手套','x','https://img/cover-100','https://img/p1','顏色','淺灰','https://img/real-gray','黑白','https://img/real-bw'],
  ['200','HAT-1','帽子','x','https://img/cover-200','','','','','',''],
];
r = X.shopeeApplyFile_({name: 'mass_update_media_info_875898924.xlsx', values: realMedia}, true);
ck(r.ok && r.typeName === '媒體資訊' && r.products === 2, '認得真實欄名、讀到 2 個商品', r);
X.shopeeApplyFile_({name: 'mass_update_media_info_875898924.xlsx', values: realMedia}, false);
ck(find('875898924', 'SKU-A')[8] === 'https://img/real-gray' && find('875898924', 'SKU-C')[8] === 'https://img/real-bw', '選項圖依選項名稱寫進去');
ck(find('875898924', 'HAT-1')[8] === 'https://img/cover-200', '單一規格商品沒有選項圖：用主商品圖補');
ck(find('875898924', 'SKU-D')[8] === 'https://img/cover-100', '粉色這個選項沒放圖、格子空的：用主商品圖補');
const realMedia2 = JSON.parse(JSON.stringify(realMedia)); realMedia2[7][4] = 'https://img/cover-200-new';
r = X.shopeeApplyFile_({name: 'm2.xlsx', values: realMedia2}, true);
ck(r.imageUpdated === 0, '已經有圖的不會被主商品圖蓋掉', r);

console.log('\n【確認更新不拿鎖】一個檔要寫 35～50 秒；全域鎖給揀貨出貨、文件鎖給改儲位，匯入用「進行中」標記');
ck(X.NO_LOCK_ACTIONS.shopeeImport === 1, 'shopeeImport 不走全域鎖');
LOCKS.script = 0; LOCKS.doc = 0; LOCKS.released = 0;
let out = X.doPost({postData: {contents: JSON.stringify({action: 'shopeeImport', name: 'm2.xlsx', values: realMedia})}});
let body = JSON.parse(out);
ck(body.ok && LOCKS.script === 0 && LOCKS.doc === 0 && !CACHE['shopeeImportBusyV1'], '全域鎖、文件鎖都不拿（文件鎖讓給改儲位），「進行中」標記用完有清掉', {LOCKS, body});
CACHE['shopeeImportBusyV1'] = String(Date.now());   // 另一個匯入正在寫
out = X.doPost({postData: {contents: JSON.stringify({action: 'shopeeImport', name: 'm2.xlsx', values: realMedia})}});
body = JSON.parse(out);
ck(!body.ok && /另一個蝦皮檔還在寫入/.test(body.error), '另一個匯入還在跑：明講請等它寫完', body);
delete CACHE['shopeeImportBusyV1'];

console.log('\n【舊的蝦皮貼上分頁刪一次】');
['蝦皮資料更新', '蝦皮資料更新-銷售資料', '蝦皮資料更新-圖片資料', '「蝦皮資料更新-圖片資料」的副本', '訂單', '價格快照'].forEach(n => { BACKEND[n] = makeSheet(n, [['x']]); });
X.shopeeRemoveOldTabsOnce_();
ck(!BACKEND['蝦皮資料更新'] && !BACKEND['蝦皮資料更新-銷售資料'] && !BACKEND['蝦皮資料更新-圖片資料'] && !BACKEND['「蝦皮資料更新-圖片資料」的副本'], '四個舊分頁（含手動複製的那份）都刪了');
ck(BACKEND['訂單'] && BACKEND['價格快照'], '其他分頁沒被動到');
BACKEND['蝦皮資料更新'] = makeSheet('蝦皮資料更新', [['有人自己又建了一個']]);
X.shopeeRemoveOldTabsOnce_();
ck(!!BACKEND['蝦皮資料更新'], '只做一次：之後有人自己建同名分頁不會又被刪');

console.log('\n【ODM V2（1192278230）】');
const v2 = [['et_title_product_id'], ['sales_info', 'h', '0', '1192278230', '{}'], ['商品ID','商品名稱','商品選項ID','商品規格名稱','主商品貨號','商品選項貨號','價格'], ['', '', '', '', '', '', '必填'],
  ['900', 'ODM V2 帽子', '9001', '黑', '', 'SKU-A', '600']];
r = X.shopeeApplyFile_({name: 'mass_update_sales_info_1192278230.xlsx', values: v2}, false);
ck(r.ok && r.shop === 'ODM V2' && r.added === 1, '認得 ODM V2、新增一列', r);
ck(find('1192278230', 'SKU-A') && find('1192278230', 'SKU-A')[1] === 'ODM V2' && find('1192278230', 'SKU-A')[11] === 600, '存自己的賣場ID／名稱（商品連結要用它自己的）');
ck(find('875898924', 'SKU-A')[11] === 520, '同貨號在秀山莊那一列不受影響');
console.log(fail ? '\n失敗 ' + fail + ' 項' : '\n全部通過');
process.exit(fail ? 1 : 0);
