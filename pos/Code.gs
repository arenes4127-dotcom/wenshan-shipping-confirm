// ================= 文山前台 POS 及顧客查價系統：後端 =================
//
// 跟「文山出貨確認系統」完全分開的 Apps Script 專案，綁在自己的試算表上
//（「文山前台POS-後端」）。這樣：
//   - 不跟揀貨／出貨搶同一把寫入鎖（12/14～16 忙線就是搶鎖）
//   - 不共用同一個部署：這邊出錯、部署、改壞，出貨系統完全不受影響
//   - 執行配額分開算
//
// 為什麼要這套：門市用的 COSMOS POS 沒辦法跟著蝦皮的價格隨時更新，兩邊價格會不同步。
// 這套只負責「照蝦皮價格算出結帳金額」；實際銷貨、開發票照舊在 COSMOS 做。
// 所以這裡沒有付款方式、找零、發票——只算錢、留一份計算紀錄方便對帳。
//
// 蝦皮價格有兩個來源，同一個賣場以「比較新的」為準：
//   - POS 自己的「蝦皮_<賣場ID>」分頁：門市人員在 POS「蝦皮資料」頁拖 mass_update 銷售資訊檔進來
//     （每天、甚至改價當下就能更新，不用等出貨系統每週匯入）
//   - 「規格選項_圖片_貨號對應_四賣場總表」的「貨號對應選項」（只讀）：出貨系統每週匯入的那份，當備援
//
// 只「讀」別的試算表，一格都不寫：
//   - 上面的「貨號對應選項」
//   - ERP 庫存表「山物地圖(快取)」：品名、規格、定價、特惠價（＝COSMOS 裡的價格，拿來對照）
//   - 出貨系統後端試算表的「條碼轉品號」「條碼補充」「品名補充」「商品主圖」：條碼→品號、圖片
// 只「寫」自己這份試算表：「POS結帳紀錄」「蝦皮_<賣場ID>」「蝦皮匯入紀錄」。
//
// 價格規則：
//   1. 蝦皮有上架 → 用蝦皮價。同一個品號掛在好幾個賣場、價格不同時，**取最低價**
//     （SHOPEE_SHOP_PRIORITY 是空的＝取最低；要改成某賣場優先再填）。
//   2. 蝦皮沒上架 → 退回 ERP 價（有特惠價且比定價低用特惠價，否則定價），畫面上標「ERP價」。
//   3. 蝦皮最低價比 ERP 價還貴 → 用 ERP 價（2026-12-17 使用者：「不用加收，以最低價結帳」）。
//      最後成交價一律是「蝦皮最低價」和「ERP 價」裡低的那個，所以不會比鼎新貴、不會要在鼎新加收。

const POS_BACKEND_VERSION = '2026-12-31.1';

// 同一個品號在好幾個賣場上架、價格不同時：空陣列＝取最低價（2026-12-17 使用者指定）。
// 要改成某個賣場優先，就照順序填賣場名稱（用「包含」比對），清單裡的都沒有才取最低。
const SHOPEE_SHOP_PRIORITY = [];

// 賣場代碼 → 名稱（跟出貨系統 SHOPEE_SHOPS 同一份）。匯出檔第 2 列第 4 欄是賣場ID。
const SHOPEE_SHOPS = {
  '875898924': '秀山莊', '1451255398': 'XLAND', '198785670': '青森戶外', '820820755': 'MCED',
  '174330525': 'ODM', '1192278230': 'ODM V2'
};
const POS_SHOPEE_PREFIX = '蝦皮_';           // POS 自己的蝦皮價格分頁：蝦皮_<賣場ID>
const POS_SHOPEE_HEADER = ['貨號','商品ID','商品名稱','選項ID','規格名稱','價格','更新時間','來源檔'];
const SHEET_IMPORT_LOG = '蝦皮匯入紀錄';
const IMPORT_LOG_HEADER = ['時間','人員','賣場ID','賣場','檔名','筆數','新增','更新','價格有變','沒變'];
const IMPORT_MAX_RECORDS = 30000;

// ---- 唯讀來源 ----
const ERP_SOURCE_ID = '1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4';   // 山物倉地圖（ERP 庫存表鏡像）
const ERP_TAB = '山物地圖(快取)';
const ERP_HEADER_ROW = 2;          // 第 1 列是過期的人工表頭，第 2 列才是庫存表自己的表頭
const ERP_FIRST_ROW = 3;
const ERP_DEFAULT_COL = {sku: 1, name: 2, spec: 3, list: 13, special: 14};
const SHOPEE_SOURCE_ID = '1DeqU2CnmM1XL-J3IudjDzc8OmMuv7Bqz';   // 規格選項_圖片_貨號對應_四賣場總表
const SHOPEE_TAB = '貨號對應選項';
const SHIP_BACKEND_ID = '1ogk_YvgJvFhjlnlF0QFiy1LaNMd89Qoe49slswk7Ubs';  // 出貨系統後端（只讀）
const TAB_BARCODE = '條碼轉品號';   // B 品號 C 條碼 D 品名
const TAB_BARCODE_PATCH = '條碼補充'; // A 條碼 B 品號 C 品名
const TAB_NAME_PATCH = '品名補充';   // A 品號 B 品名 C 規格
const TAB_IMAGE = '商品主圖';        // A 貨號 B 圖片ID C 規格圖ID
const TAB_STAFF = '人員';            // A 工號 B 姓名（出貨系統 APP 存人員名單時整份覆蓋）
const SHEET_STAFF_MIRROR = '人員(鏡射)';
const IMAGE_PREFIX = 'https://s-cf-tw.shopeesz.com/file/';
// 儲位（只讀）：文山倉儲位在 ERP 同一份「文山地圖」的「 文山倉儲位」分頁（A 品號 C 儲位，名稱前面有空白）；
// 山物倉儲位在「山物倉地圖」裡，分頁名稱不固定，同步時自己找：名稱有「儲位」、表頭有「品號」和「儲位」的那一頁。
const WS_LOC_TAB = '文山倉儲位';
const SHANWU_MAP_ID = '1rVAAGPeTc3p4m0xpKLnByteYELW1imuhLPhJhTmbI_8';   // 山物倉地圖
const SW_LOC_TAB = '儲位編號表';
const SW_STOCK_TAB = '庫存表';   // 山物地圖(快取) 的來源，用它的第 1 列當欄名

// ---- 自己的資料 ----
const SHEET_SALES = 'POS結帳紀錄';
const SALES_HEADER = ['單號','時間','收銀人員','品號','品名','規格','數量','價格來源','蝦皮價','ERP價','成交單價','小計',
                      '整單折扣','整單應收','狀態','備註','裝置','鼎新合計','價差','手開發票','客人電話','付款方式'];
// 付款方式：門市實際用的三種（2026-12-18 使用者）。收款仍在 COSMOS，這裡記下來方便每天對帳。
const PAY_METHODS = ['現金', '信用卡', 'LINE Pay'];
// 手開發票／客人電話：開二聯或三聯手開發票時要記客人聯絡電話（2026-12-17 使用者），寫在第一列。
// 鼎新合計：收銀人員在鼎新 COSMOS POS 刷完後看到的合計（手動填，可空白）；價差＝整單應收－鼎新合計
//（正數＝鼎新要加收、負數＝鼎新要折讓）。2026-12-17 使用者要求，最後兩欄是後來加的，舊紀錄空白。
const COL = {}; SALES_HEADER.forEach(function(h, i){ COL[h] = i + 1; });
const MAX_ITEMS = 200;
const LOOKUP_MAX = 30;
const CODE_CACHE_TTL = 21600;     // 條碼→品號 6 小時
const ITEM_CACHE_TTL = 300;       // 品名／價格 5 分鐘：ERP 改價最慢 5 分鐘生效
const LOCK_WAIT_MS = 30000;

// ================= 入口 =================
function doGet(e){
  return respond({ok: true, app: '文山前台POS', version: POS_BACKEND_VERSION});
}

// 寫入的動作（結帳、作廢）拿這個專案自己的鎖——跟出貨系統是不同的專案，鎖也是不同的。
const WRITE_ACTIONS = {posCheckout: 1, posVoid: 1, shopeeImport: 1, posSetInvoice: 1};
const INVOICE_KINDS = ['二聯', '三聯'];

function doPost(e){
  let body;
  try{ body = JSON.parse(e.postData.contents); }
  catch(err){ return respond({ok: false, error: '請求格式不對'}); }
  try{
    const run = function(){
      switch(body.action){
        case 'posLookup': return posLookup_(body);
        case 'publicPriceLookup': return publicPriceLookup_(body);
        case 'publicEnter': return publicEnter_(body);
        case 'publicSearch': return publicSearch_(body);
        case 'qrEntry': return qrEntry_(body);
        case 'posCheckout': return posCheckout_(body);
        case 'posVoid': return posVoid_(body);
        case 'posSetInvoice': return posSetInvoice_(body);
        case 'posDaySummary': return posDaySummary_(body);
        case 'shopeeImport': return shopeeImport_(body);
        case 'shopeeStatus': return shopeeStatus_(body);
        case 'staffList': return staffList_();
        case 'catalogInfo': return catalogInfo_();
        case 'catalog': return catalogDownload_(body);
        case 'posKeyCheck': return {ok: true, valid: posKeyOk_(body)};
        case 'syncCatalog': return syncCatalog_();
        case 'selfUpdate': return selfUpdate_({by: 'POS 按鈕'});
        case 'backendInfo': return backendInfo_();
        case '__versioncheck__': return {ok: true, version: POS_BACKEND_VERSION};
        default: return {ok: false, error: 'unknown action: ' + body.action};
      }
    };
    return respond(WRITE_ACTIONS[body.action] ? withLock_(run) : run());
  }catch(err){
    return respond({ok: false, error: String(err && err.message || err)});
  }
}

function respond(obj){
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function withLock_(fn){
  const lock = LockService.getScriptLock();
  if(!lock.tryLock(LOCK_WAIT_MS)) throw new Error('系統忙碌中，請稍候再試');
  try{ return fn(); }
  finally{
    try{ SpreadsheetApp.flush(); }catch(e){}
    try{ lock.releaseLock(); }catch(e){}
  }
}

// ================= 共用小工具 =================
const _ssMemo_ = {};
function openById_(id){ return _ssMemo_[id] || (_ssMemo_[id] = SpreadsheetApp.openById(id)); }
function tz_(){ return SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || 'Asia/Taipei'; }
function nowStamp_(){ return Utilities.formatDate(new Date(), tz_(), 'yyyy/MM/dd HH:mm:ss'); }
function round2_(n){ return Math.round(Number(n) * 100) / 100; }

// 跟出貨系統同一套規則：同一個國際碼的 11／12／13／14 碼寫法都算同一個。
// 掃描槍讀 Code 39 條碼會把前後的星號（起訖符號）一起送出來，例如「3076ST3I51003*」（2026-12-31 實際踩到）
function normCode_(x){ return String(x == null ? '' : x).trim().replace(/^\*+|\*+$/g, '').trim(); }
function barcodeVariants_(code){
  const c = String(code || '').trim();
  if(!c) return [];
  if(!/^\d+$/.test(c)) return [c];
  const core = c.replace(/^0+/, '');
  if(!core) return [c];
  const out = {}; out[c] = 1; out[core] = 1;
  [12, 13, 14].forEach(function(n){ if(core.length < n) out[('00000000000000' + core).slice(-n)] = 1; });
  return Object.keys(out);
}

// 在某一欄找「整格等於 text」的第一列，找不到回 0。
// 用 TextFinder 不用整欄讀：ERP 表兩萬多列，整欄讀一次要好幾秒。
function findRow_(sh, col, firstRow, text){
  const last = sh.getLastRow();
  if(last < firstRow) return 0;
  const cell = sh.getRange(firstRow, col, last - firstRow + 1, 1)
                 .createTextFinder(text).matchEntireCell(true).findNext();
  return cell ? cell.getRow() : 0;
}

function normPrice_(v){
  if(v === null || v === undefined) return '';
  if(typeof v === 'number') return isFinite(v) ? String(round2_(v)) : '';
  const t = String(v).replace(/[,，\s$＄元]/g, '');
  if(t === '') return '';
  const n = Number(t);
  return isFinite(n) ? String(round2_(n)) : '';
}

function sellPrice_(listPrice, specialPrice){
  const l = Number(listPrice), s = Number(specialPrice);
  const hasL = listPrice !== '' && isFinite(l) && l > 0;
  const hasS = specialPrice !== '' && isFinite(s) && s > 0;
  if(hasS && (!hasL || s < l)) return s;
  if(hasL) return l;
  return null;
}

// ================= 查價 =================
// 掃到的字串 → 品號。依序找：條碼轉品號（C 欄條碼，各種寫法）→ 條碼補充 → 都沒有就當它本身是品號。
function resolveCode_(code){
  let ship = null;
  try{ ship = openById_(SHIP_BACKEND_ID); }catch(err){ return code; }
  const variants = barcodeVariants_(code);
  const bc = ship.getSheetByName(TAB_BARCODE);
  if(bc){
    for(let i = 0; i < variants.length; i++){
      const r = findRow_(bc, 3, 2, variants[i]);
      if(r){
        const sku = String(bc.getRange(r, 2).getValue() || '').trim();
        if(sku) return sku;
      }
    }
  }
  const patch = ship.getSheetByName(TAB_BARCODE_PATCH);
  if(patch){
    for(let i = 0; i < variants.length; i++){
      const r = findRow_(patch, 1, 2, variants[i]);
      if(r){
        const sku = String(patch.getRange(r, 2).getValue() || '').trim();
        if(sku) return sku;
      }
    }
  }
  return code;
}

function resolveCodes_(codes){
  const cache = CacheService.getScriptCache();
  const key = function(c){ return 'code1_' + c; };
  const out = {};
  let hits = {};
  try{ hits = cache.getAll(codes.map(key)); }catch(err){}
  const put = {};
  codes.forEach(function(c){
    const h = hits[key(c)];
    if(h !== undefined && h !== null){ out[c] = h; return; }
    out[c] = resolveCode_(c);
    put[key(c)] = out[c];
  });
  try{ if(Object.keys(put).length) cache.putAll(put, CODE_CACHE_TTL); }catch(err){}
  return out;
}

let _erpCol_ = null;
function erpColumns_(sh){
  if(_erpCol_) return _erpCol_;
  const col = Object.assign({}, ERP_DEFAULT_COL);
  try{
    const header = sh.getRange(ERP_HEADER_ROW, 1, 1, Math.max(sh.getLastColumn(), ERP_DEFAULT_COL.special)).getValues()[0];
    header.forEach(function(h, i){
      const t = String(h || '').trim();
      if(t === '品名') col.name = i + 1;
      else if(t === '規格') col.spec = i + 1;
      else if(t === '定價') col.list = i + 1;
      else if(t === '特惠價') col.special = i + 1;
    });
  }catch(err){}
  return (_erpCol_ = col);
}

// 一個品號的品名／規格／價格。ERP 沒有的，品名退回「品名補充」（價格就沒有）。
function erpItem_(sku){
  const out = {sku: sku, found: false, name: '', spec: '', listPrice: '', specialPrice: ''};
  const sh = openById_(ERP_SOURCE_ID).getSheetByName(ERP_TAB);
  if(!sh) throw new Error('找不到 ERP「' + ERP_TAB + '」分頁');
  const col = erpColumns_(sh);
  const r = findRow_(sh, col.sku, ERP_FIRST_ROW, sku);
  if(r){
    const width = Math.max(col.sku, col.name, col.spec, col.list, col.special);
    const v = sh.getRange(r, 1, 1, width).getValues()[0];
    if(String(v[col.sku - 1] || '').trim() === sku){
      out.found = true;
      out.name = String(v[col.name - 1] || '').trim();
      out.spec = String(v[col.spec - 1] || '').trim();
      out.listPrice = normPrice_(v[col.list - 1]);
      out.specialPrice = normPrice_(v[col.special - 1]);
    }
  }
  if(!out.found){
    try{
      const np = openById_(SHIP_BACKEND_ID).getSheetByName(TAB_NAME_PATCH);
      const pr = np ? findRow_(np, 1, 2, sku) : 0;
      if(pr){
        const v = np.getRange(pr, 1, 1, 3).getValues()[0];
        out.found = true; out.name = String(v[1] || '').trim(); out.spec = String(v[2] || '').trim();
      }
    }catch(err){}
  }
  return out;
}

// 蝦皮各賣場的價格。兩個來源合併，同一個賣場以「比較新的」為準：
//   A. POS 自己的「蝦皮_<賣場ID>」分頁（POS 拖檔匯入）
//   B. 「貨號對應選項」（出貨系統每週匯入，只讀）
// 一個賣場在 A 裡有這個貨號就用 A；A 沒有（那個賣場沒匯過、或匯的那幾個分檔沒包含它）才用 B。
let _shopeeCol_ = null;
function shopeeColumns_(sh){
  if(_shopeeCol_) return _shopeeCol_;
  const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function(x){ return String(x || '').trim(); });
  const col = {};
  ['賣場ID','賣場名稱','商品名稱','商品規格名稱','商品選項貨號','價格'].forEach(function(h){ col[h] = header.indexOf(h) + 1; });
  if(!col['商品選項貨號'] || !col['價格']) throw new Error('蝦皮價格表欄位跟預期不符（缺 商品選項貨號／價格）');
  return (_shopeeCol_ = col);
}
function shopName_(id){ return SHOPEE_SHOPS[id] || ('賣場 ' + id); }

// A：POS 自己的分頁。整份試算表一次 TextFinder，再只留「蝦皮_」分頁第 1 欄的命中。
function posShopeePrices_(sku){
  const out = [];
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let cells = [];
  try{ cells = ss.createTextFinder(sku).matchEntireCell(true).findAll(); }catch(err){ return out; }
  const seen = {};
  cells.forEach(function(c){
    const sh = c.getSheet();
    const name = sh.getName();
    if(name.indexOf(POS_SHOPEE_PREFIX) !== 0 || c.getColumn() !== 1 || c.getRow() < 2) return;
    const shopId = name.slice(POS_SHOPEE_PREFIX.length);
    if(seen[shopId]) return;
    const v = sh.getRange(c.getRow(), 1, 1, POS_SHOPEE_HEADER.length).getValues()[0];
    if(String(v[0] || '').trim() !== sku) return;
    const p = normPrice_(v[5]);
    if(p === '' || !(Number(p) > 0)) return;
    seen[shopId] = 1;
    const at = v[6] instanceof Date ? Utilities.formatDate(v[6], tz_(), 'yyyy/MM/dd HH:mm') : String(v[6] || '');
    out.push({shopId: shopId, shop: shopName_(shopId), price: Number(p), itemName: String(v[2] || '').trim(),
              specName: String(v[4] || '').trim(), from: 'pos', at: at});
  });
  return out;
}

// B：「貨號對應選項」
function weeklyShopeePrices_(sku){
  const sh = openById_(SHOPEE_SOURCE_ID).getSheetByName(SHOPEE_TAB);
  if(!sh) throw new Error('找不到蝦皮價格表「' + SHOPEE_TAB + '」分頁');
  const col = shopeeColumns_(sh);
  const last = sh.getLastRow();
  if(last < 2) return [];
  const cells = sh.getRange(2, col['商品選項貨號'], last - 1, 1).createTextFinder(sku).matchEntireCell(true).findAll();
  const width = Math.max(col['賣場ID'], col['賣場名稱'], col['商品名稱'], col['商品規格名稱'], col['商品選項貨號'], col['價格']);
  const out = [], seenShop = {};
  cells.slice(0, 20).forEach(function(c){
    const v = sh.getRange(c.getRow(), 1, 1, width).getValues()[0];
    const get = function(h){ return col[h] ? v[col[h] - 1] : ''; };
    if(String(get('商品選項貨號') || '').trim() !== sku) return;
    const p = normPrice_(get('價格'));
    if(p === '' || !(Number(p) > 0)) return;
    const shopId = String(get('賣場ID') || '').trim();
    const shop = String(get('賣場名稱') || '').trim() || shopName_(shopId);
    const key = shopId || shop;
    if(seenShop[key]) return;   // 同賣場重複上架只取第一筆
    seenShop[key] = 1;
    out.push({shopId: shopId, shop: shop, price: Number(p), itemName: String(get('商品名稱') || '').trim(),
              specName: String(get('商品規格名稱') || '').trim(), from: 'weekly'});
  });
  return out;
}

function shopeePrices_(sku){
  const a = posShopeePrices_(sku);
  let b = [];
  try{ b = weeklyShopeePrices_(sku); }catch(err){ if(!a.length) throw err; }   // 備援表壞了，POS 自己有資料就照用
  const have = {};
  a.forEach(function(x){ have[x.shopId] = 1; });
  return a.concat(b.filter(function(x){ return !(x.shopId && have[x.shopId]); }));
}
function pickShopee_(list){
  if(!list.length) return null;
  for(let i = 0; i < SHOPEE_SHOP_PRIORITY.length; i++){
    const want = SHOPEE_SHOP_PRIORITY[i];
    const hit = list.find(function(x){ return x.shop.indexOf(want) >= 0; });
    if(hit) return hit;
  }
  return list.reduce(function(a, b){ return b.price < a.price ? b : a; });
}

// 蝦皮價格的「資料更新時間」：POS 最近一次拖檔匯入的時間；沒匯過就用每週那份表的修改時間
function shopeeUpdatedAt_(){
  try{
    const t = PropertiesService.getScriptProperties().getProperty('shopeeLastImport');
    if(t) return t;
  }catch(e){}
  return weeklyUpdatedAt_();
}
function weeklyUpdatedAt_(){
  const cache = CacheService.getScriptCache();
  try{ const hit = cache.get('shopeeUpd1'); if(hit) return hit; }catch(e){}
  let t = '';
  try{
    t = Utilities.formatDate(DriveApp.getFileById(SHOPEE_SOURCE_ID).getLastUpdated(), tz_(), 'yyyy/MM/dd HH:mm');
    if(t) cache.put('shopeeUpd1', t, 1800);
  }catch(e){}
  return t;
}

function imageUrl_(sku){
  try{
    const sh = openById_(SHIP_BACKEND_ID).getSheetByName(TAB_IMAGE);
    const r = sh ? findRow_(sh, 1, 2, sku) : 0;
    if(!r) return '';
    const v = sh.getRange(r, 1, 1, 3).getValues()[0];
    const id = String(v[2] || '').trim() || String(v[1] || '').trim();
    return id ? IMAGE_PREFIX + id : '';
  }catch(err){ return ''; }
}

// codes → [{code, ok, reason, sku, name, spec, price, priceSource, shop, shopee[], erpPrice, listPrice, specialPrice, image?}]
function lookupCore_(codes, withImage){
  const list = [], seen = {};
  (codes || []).forEach(function(x){
    const c = normCode_(x);
    if(c && !seen[c] && c.length <= 64){ seen[c] = 1; list.push(c); }
  });
  if(!list.length) return {ok: false, error: '請提供條碼或品號'};
  if(list.length > LOOKUP_MAX) return {ok: false, error: '一次最多查 ' + LOOKUP_MAX + ' 個'};
  // 商品主檔建好了就查主檔（快）；還沒建（剛安裝、還沒執行 setupCatalog）才走原本的即時查外部表
  if(catalogVersion_()) return catalogLookupCore_(list, withImage);

  const skuOf = resolveCodes_(list);
  const cache = CacheService.getScriptCache();
  // 匯入蝦皮資料後世代號 +1，舊的品項快取自然失效，剛匯入的價格馬上生效
  let gen = '0';
  try{ gen = PropertiesService.getScriptProperties().getProperty('shopeeGen') || '0'; }catch(e){}
  const ikey = function(s){ return 'item3_' + gen + '_' + (withImage ? 'i_' : '') + s; };
  const skus = [];
  list.forEach(function(c){ if(skus.indexOf(skuOf[c]) < 0) skus.push(skuOf[c]); });
  let hits = {};
  try{ hits = cache.getAll(skus.map(ikey)); }catch(err){}
  const info = {}, put = {};
  skus.forEach(function(s){
    const raw = hits[ikey(s)];
    if(raw){ try{ info[s] = JSON.parse(raw); return; }catch(err){} }
    const x = erpItem_(s);
    x.erpPrice = sellPrice_(x.listPrice, x.specialPrice);
    x.shopee = shopeePrices_(s);
    const pick = applyFinalPrice_(x);
    if(pick){
      x.found = true;
      if(!x.name) x.name = pick.itemName;
      if(!x.spec) x.spec = pick.specName;
    }
    if(withImage) x.image = x.found ? imageUrl_(s) : '';
    info[s] = x;
    put[ikey(s)] = JSON.stringify(x);
  });
  try{ if(Object.keys(put).length) cache.putAll(put, ITEM_CACHE_TTL); }catch(err){}

  return {ok: true, updatedAt: shopeeUpdatedAt_(), items: list.map(function(c){
    const x = info[skuOf[c]];
    if(!x.found) return {code: c, ok: false, sku: x.sku, reason: 'not_found'};
    return Object.assign({code: c, ok: x.price !== null, reason: x.price === null ? 'no_price' : ''}, x);
  })};
}

// 收銀台：蝦皮價（各賣場）＋ERP 價都給，畫面上標出跟 COSMOS 不一樣、要改價的品項；附規格縮圖。
function posLookup_(body){
  const r = lookupCore_((body && body.codes) || [], true);
  // 庫存、儲位是內部資料：要帶正確的收銀台金鑰才給（後端網址是公開的）
  if(r && r.ok && !posKeyOk_(body)){
    r.stockLocked = true;
    (r.items || []).forEach(function(x){ delete x.stock; delete x.stockTotal; delete x.wsLoc; delete x.swLoc; });
  }
  return r;
}
// 收銀台金鑰（系統設定分頁）：各倉庫存、儲位這類內部資料要有它才給
function posKeyOk_(body){
  const k = String((body && body.posKey) || '').trim().toUpperCase();
  if(!k) return false;
  // 2026-12-18：其他門市用「門市商品查詢」（store.html）也看得到庫存儲位，給另一組「門市查詢金鑰」——
  // 分開兩組，門市那組外流只要換門市那組，收銀台不受影響
  try{
    const st = settings_();
    return ['收銀台金鑰', '門市查詢金鑰'].some(function(n){ const v = String(st[n] || '').trim().toUpperCase(); return v && k === v; });
  }catch(e){ return false; }
}

// 顧客自助查價（公開頁面）：只回品名、規格、售價、圖。沒有庫存、儲位、成本、賣場資訊。
function publicPriceLookup_(body){
  // 店內 QR 換來的通行證、營業時間（見「顧客查價：店內動態 QR」那一段）
  const deny = checkPublicAccess_(body && body.session);
  if(deny) return deny;
  const code = String((body && body.code) || '').trim();
  if(!code) return {ok: false, error: '請掃描或輸入商品條碼'};
  const res = lookupCore_([code], true);
  if(!res.ok) return {ok: false, error: res.error};
  const x = res.items[0];
  if(!x.ok) return {ok: true, found: false, reason: x.reason};
  return {ok: true, found: true, updatedAt: res.updatedAt || '', item: {
    sku: x.sku, name: x.name, spec: x.spec, price: x.price, image: x.image || ''
  }};
}

// ================= 銷售紀錄 =================
function salesSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_SALES);
  if(!sh){
    sh = ss.insertSheet(SHEET_SALES);
    sh.appendRow(SALES_HEADER);
    try{
      sh.setFrozenRows(1);
      sh.getRange(1, 1, 1, SALES_HEADER.length).setFontWeight('bold');
      sh.getRange(1, 1).setNote('系統自動寫入，請勿手動改欄位順序或刪列。作廢請用 POS 的「作廢」，不要刪列。');
    }catch(e){}
  }else if(sh.getLastColumn() < SALES_HEADER.length){
    // 舊的分頁少了後來加的欄位：補上表頭（只補右邊，原有資料不動）
    try{
      sh.getRange(1, 1, 1, SALES_HEADER.length).setValues([SALES_HEADER]);
      sh.getRange(1, 1, 1, SALES_HEADER.length).setFontWeight('bold');
    }catch(e){}
  }
  return sh;
}

// 存一筆結帳計算。body.sale = {receiptNo, cashier, items:[{sku,name,spec,qty,priceSource,shopeePrice,erpPrice,unitPrice}],
//                              discount, note, device}
// 實際收款、開發票在 COSMOS；這裡只記「照蝦皮價算出來是多少」。
// 單號由前端產生（離線也能先開單）；同一張單送兩次只記一次。金額以後端重算為準。
function posCheckout_(body){
  const s = (body && body.sale) || {};
  const receiptNo = String(s.receiptNo || '').trim();
  if(!/^[A-Za-z0-9-]{6,40}$/.test(receiptNo)) return {ok: false, error: '單號格式不對'};
  const items = Array.isArray(s.items) ? s.items : [];
  if(!items.length) return {ok: false, error: '購物清單是空的'};
  if(items.length > MAX_ITEMS) return {ok: false, error: '一張單最多 ' + MAX_ITEMS + ' 項'};

  let subtotal = 0;
  const lines = [];
  for(let i = 0; i < items.length; i++){
    const it = items[i] || {};
    const sku = String(it.sku || '').trim();
    const qty = Number(it.qty), unit = Number(it.unitPrice);
    if(!sku) return {ok: false, error: '第 ' + (i + 1) + ' 項沒有品號'};
    if(!(qty > 0) || Math.floor(qty) !== qty || qty > 9999) return {ok: false, error: sku + ' 數量不對'};
    if(!isFinite(unit) || unit < 0) return {ok: false, error: sku + ' 單價不對'};
    const lineTotal = round2_(qty * unit);
    subtotal += lineTotal;
    const numOr = function(v){ return v === '' || v == null || !isFinite(Number(v)) ? '' : Number(v); };
    const srcMap = {shopee: '蝦皮', erp: 'ERP', manual: '手動'};
    lines.push({sku: sku, name: String(it.name || '').slice(0, 200), spec: String(it.spec || '').slice(0, 100),
                qty: qty, source: (srcMap[it.priceSource] || '手動') + (it.edited ? '（改價）' : ''),
                shopee: numOr(it.shopeePrice), erp: numOr(it.erpPrice), unit: unit, lineTotal: lineTotal});
  }
  subtotal = round2_(subtotal);
  const discount = round2_(Number(s.discount) || 0);
  if(discount < 0 || discount > subtotal) return {ok: false, error: '折扣金額不對'};
  const total = round2_(subtotal - discount);

  const sh = salesSheet_();
  if(findRow_(sh, COL['單號'], 2, receiptNo)) return {ok: true, duplicate: true, receiptNo: receiptNo, total: total};

  const now = nowStamp_();
  const cashier = String(s.cashier || '').slice(0, 40);
  const note = String(s.note || '').slice(0, 200);
  const device = String(s.device || '').slice(0, 40);
  const cosmosRaw = s.cosmosTotal;
  const cosmos = (cosmosRaw === '' || cosmosRaw == null || !isFinite(Number(cosmosRaw))) ? '' : round2_(Number(cosmosRaw));
  if(cosmos !== '' && cosmos < 0) return {ok: false, error: '鼎新合計不對'};
  const diff = cosmos === '' ? '' : round2_(total - cosmos);
  const inv = cleanInvoice_(s.invoiceKind, s.customerPhone);
  if(inv.error) return {ok: false, error: inv.error};
  const pay = String(s.payMethod || '').trim();
  if(pay && PAY_METHODS.indexOf(pay) < 0) return {ok: false, error: '付款方式不對：' + pay};
  // 以最低價結帳：鼎新合計比這邊低，就照鼎新收。少收的部分算進整單折扣，整單應收記實際收的錢
  //（2026-12-17 使用者：「不用加收，以最低價結帳」）。價差欄照樣記原本的差，方便對帳。
  const cosmosExtra = (cosmos !== '' && cosmos < total) ? round2_(total - cosmos) : 0;
  const finalTotal = round2_(total - cosmosExtra);
  const finalDiscount = round2_(discount + cosmosExtra);
  const finalNote = cosmosExtra ? ('依鼎新合計結帳（少收 ' + cosmosExtra + '）' + (note ? '；' + note : '')) : note;
  // 整單層級的欄位（折扣／應收／備註）只寫第一列，加總才不會重複算
  const rows = lines.map(function(l, i){
    const first = i === 0;
    return [receiptNo, now, cashier, l.sku, l.name, l.spec, l.qty, l.source, l.shopee, l.erp, l.unit, l.lineTotal,
            first ? finalDiscount : '', first ? finalTotal : '', '正常', first ? finalNote : '', device,
            first ? cosmos : '', first ? diff : '', first ? inv.kind : '', first ? inv.phone : '', first ? pay : ''];
  });
  const start = sh.getLastRow() + 1;
  sh.getRange(start, COL['品號'], rows.length, 1).setNumberFormat('@');   // 純數字品號不能被吃掉前導零
  sh.getRange(start, COL['客人電話'], rows.length, 1).setNumberFormat('@');   // 電話開頭的 0 不能被吃掉
  sh.getRange(start, 1, rows.length, SALES_HEADER.length).setValues(rows);
  return {ok: true, receiptNo: receiptNo, time: now, subtotal: subtotal, discount: finalDiscount,
          total: finalTotal, priceTotal: total, cosmosExtra: cosmosExtra, cosmosTotal: cosmos, cosmosDiff: diff};
}

// 手開發票種類、客人電話：種類只收 二聯／三聯／空白；電話只收數字和 + - ( ) 空白 #，數字 8～15 碼
function cleanInvoice_(kind, phone){
  const k = String(kind || '').trim();
  const p = String(phone || '').trim();
  if(k && INVOICE_KINDS.indexOf(k) < 0) return {error: '手開發票種類不對：' + k};
  if(p && (!/^[0-9+\-() #]{1,30}$/.test(p) || !/^\d{8,15}$/.test(p.replace(/\D/g, '').slice(0, 15)) || p.replace(/\D/g, '').length > 15)){
    return {error: '客人電話格式不對：' + p};
  }
  if(k && !p) return {error: '開手開發票要記客人聯絡電話'};
  return {kind: k, phone: p};
}

// 結帳完成後才開手開發票：把種類、電話補記到那張單（第一列）
function posSetInvoice_(body){
  const receiptNo = String((body && body.receiptNo) || '').trim();
  if(!receiptNo) return {ok: false, error: '請提供單號'};
  const inv = cleanInvoice_(body && body.kind, body && body.phone);
  if(inv.error) return {ok: false, error: inv.error};
  const sh = salesSheet_();
  const r = findRow_(sh, COL['單號'], 2, receiptNo);
  if(!r) return {ok: false, notFound: true, error: '找不到這張單：' + receiptNo};
  sh.getRange(r, COL['客人電話']).setNumberFormat('@');
  sh.getRange(r, COL['手開發票'], 1, 2).setValues([[inv.kind, inv.phone]]);
  return {ok: true, receiptNo: receiptNo, kind: inv.kind, phone: inv.phone};
}

// 作廢：那張單每一列狀態改「作廢」，備註補上誰、何時、為什麼。不刪列。
function posVoid_(body){
  const receiptNo = String((body && body.receiptNo) || '').trim();
  const by = String((body && body.by) || '').slice(0, 40);
  const reason = String((body && body.reason) || '').slice(0, 100);
  if(!receiptNo) return {ok: false, error: '請提供單號'};
  if(!by) return {ok: false, error: '請填作廢人員'};
  const sh = salesSheet_();
  const last = sh.getLastRow();
  if(last < 2) return {ok: false, error: '找不到這張單：' + receiptNo};
  const cells = sh.getRange(2, COL['單號'], last - 1, 1).createTextFinder(receiptNo).matchEntireCell(true).findAll();
  if(!cells.length) return {ok: false, error: '找不到這張單：' + receiptNo};
  const stamp = '作廢 ' + nowStamp_() + ' ' + by + (reason ? '：' + reason : '');
  let already = 0;
  cells.forEach(function(c){
    const r = c.getRow();
    const st = sh.getRange(r, COL['狀態']);
    if(String(st.getValue()) === '作廢'){ already++; return; }
    st.setValue('作廢');
    const nt = sh.getRange(r, COL['備註']);
    const old = String(nt.getValue() || '');
    nt.setValue(old ? old + '｜' + stamp : stamp);
  });
  if(already === cells.length) return {ok: true, receiptNo: receiptNo, alreadyVoided: true};
  return {ok: true, receiptNo: receiptNo, rows: cells.length};
}

// 某一天（預設今天）：每張單摘要＋依付款方式合計。作廢的列出來但不算進合計。
function posDaySummary_(body){
  const tz = tz_();
  const day = String((body && body.date) || '').trim() || Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  if(!/^\d{4}\/\d{2}\/\d{2}$/.test(day)) return {ok: false, error: '日期格式要 yyyy/MM/dd'};
  const sh = salesSheet_();
  const last = sh.getLastRow();
  const receipts = {}, order = [];
  if(last >= 2){
    const n = Math.min(last - 1, 5000);   // 只看最近 5000 列，一天的量遠小於這個
    const vals = sh.getRange(last - n + 1, 1, n, SALES_HEADER.length).getValues();
    const g = function(v, h){ return v[COL[h] - 1]; };
    vals.forEach(function(v){
      const time = g(v, '時間');
      const t = time instanceof Date ? Utilities.formatDate(time, tz, 'yyyy/MM/dd HH:mm:ss') : String(time || '');
      if(t.slice(0, 10) !== day) return;
      const no = String(g(v, '單號') || '');
      let r = receipts[no];
      if(!r){
        r = receipts[no] = {receiptNo: no, time: t, cashier: String(g(v, '收銀人員') || ''),
                            total: 0, discount: 0, invoiceKind: '', phone: '', payMethod: '',
                            qty: 0, voided: false, items: []};
        order.push(no);
      }
      if(g(v, '整單應收') !== '') r.total = Number(g(v, '整單應收')) || 0;
      if(g(v, '整單折扣') !== '') r.discount = Number(g(v, '整單折扣')) || 0;
      if(String(g(v, '狀態')) === '作廢') r.voided = true;
      if(g(v, '手開發票')) r.invoiceKind = String(g(v, '手開發票'));
      if(g(v, '客人電話')) r.phone = String(g(v, '客人電話'));
      if(g(v, '付款方式')) r.payMethod = String(g(v, '付款方式'));
      r.qty += Number(g(v, '數量')) || 0;
      r.items.push({sku: String(g(v, '品號') || ''), name: String(g(v, '品名') || ''),
                    qty: Number(g(v, '數量')) || 0, unitPrice: Number(g(v, '成交單價')) || 0});
    });
  }
  let total = 0, count = 0, voidCount = 0, qty = 0;
  const byPay = {};
  order.forEach(function(no){
    const r = receipts[no];
    if(r.voided){ voidCount++; return; }
    count++; total += r.total; qty += r.qty;
    const k = r.payMethod || '未記錄';
    byPay[k] = round2_((byPay[k] || 0) + r.total);
  });
  return {ok: true, date: day, count: count, voidCount: voidCount, qty: qty, total: round2_(total), byPay: byPay,
          receipts: order.map(function(no){ return receipts[no]; }).reverse()};
}

// ================= 蝦皮資料匯入（POS「蝦皮資料」頁拖檔）=================
// 前端用 SheetJS 讀 mass_update「銷售資訊」xlsx，解析成 records 送上來（每個檔一次）。
// body = {shopId, fileName, fileTime, by, pin, records:[[貨號, 商品ID, 商品名稱, 選項ID, 規格名稱, 價格], ...]}
//
// 依貨號「更新或新增」，不整張覆蓋：大賣場的銷售資訊會拆成 1.xlsx～5.xlsx，
// 整張覆蓋的話後面的檔會把前面的蓋掉。蝦皮下架的商品不會自己消失——
// 要清掉某賣場重來，在試算表把那個「蝦皮_<賣場ID>」分頁刪掉再重新匯入就好。
//
// 匯入密碼（選用）：指令碼屬性設 IMPORT_PIN 就要輸入才能匯入；沒設就不檢查。
function shopeeImport_(body){
  const pinNeed = PropertiesService.getScriptProperties().getProperty('IMPORT_PIN');
  if(pinNeed && String((body && body.pin) || '') !== pinNeed) return {ok: false, error: '匯入密碼不對', needPin: true};
  const shopId = String((body && body.shopId) || '').trim();
  if(!/^\d{3,15}$/.test(shopId)) return {ok: false, error: '賣場代碼不對：' + shopId};
  const recs = (body && body.records) || [];
  if(!Array.isArray(recs) || !recs.length) return {ok: false, error: '檔案裡沒有可匯入的商品'};
  if(recs.length > IMPORT_MAX_RECORDS) return {ok: false, error: '一個檔最多 ' + IMPORT_MAX_RECORDS + ' 列'};
  const fileName = String((body && body.fileName) || '').slice(0, 120);
  const by = String((body && body.by) || '').slice(0, 40);
  const now = nowStamp_();

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const name = POS_SHOPEE_PREFIX + shopId;
  let sh = ss.getSheetByName(name);
  if(!sh){
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, POS_SHOPEE_HEADER.length).setValues([POS_SHOPEE_HEADER]).setFontWeight('bold');
    try{ sh.setFrozenRows(1); sh.getRange(1, 1).setNote(shopName_(shopId) + '（' + shopId + '）的蝦皮價格，由 POS「蝦皮資料」頁匯入。要整個重來就刪掉這個分頁再匯入。'); }catch(e){}
  }
  const W = POS_SHOPEE_HEADER.length;
  const last = sh.getLastRow();
  const data = last >= 2 ? sh.getRange(2, 1, last - 1, W).getValues() : [];
  const bySku = {};
  data.forEach(function(r, i){ const k = String(r[0] || '').trim(); if(k && bySku[k] === undefined) bySku[k] = i; });

  let added = 0, updated = 0, priceChanged = 0, unchanged = 0, skipped = 0;
  const samples = [];
  const seenInFile = {};
  recs.forEach(function(r){
    if(!Array.isArray(r)) { skipped++; return; }
    const sku = String(r[0] || '').trim();
    if(!sku || sku.length > 64){ skipped++; return; }
    const price = normPrice_(r[5]);
    // 同一個賣場把同一個貨號上架兩次（實際檔案裡有）：跟多賣場一樣取低的那個
    if(seenInFile[sku] !== undefined){
      skipped++;
      const j = bySku[sku], cur = normPrice_(data[j][5]);
      if(price !== '' && Number(price) > 0 && (cur === '' || Number(price) < Number(cur))){
        data[j][1] = String(r[1] || '').slice(0, 30); data[j][2] = String(r[2] || '').slice(0, 200);
        data[j][3] = String(r[3] || '').slice(0, 30); data[j][4] = String(r[4] || '').slice(0, 120); data[j][5] = Number(price);
      }
      return;
    }
    seenInFile[sku] = 1;
    const row = [sku, String(r[1] || '').slice(0, 30), String(r[2] || '').slice(0, 200), String(r[3] || '').slice(0, 30),
                 String(r[4] || '').slice(0, 120), price === '' ? '' : Number(price), now, fileName];
    const i = bySku[sku];
    if(i === undefined){ bySku[sku] = data.length; data.push(row); added++; return; }
    const old = data[i];
    const oldP = normPrice_(old[5]);
    const same = old.slice(1, 6).map(String).join('\u0001') === row.slice(1, 6).map(String).join('\u0001');
    if(oldP !== price){
      priceChanged++;
      if(samples.length < 8) samples.push(sku + ' ' + (oldP || '—') + '→' + (price || '—'));
    }
    if(same){ unchanged++; data[i][6] = now; data[i][7] = fileName; return; }
    data[i] = row; updated++;
  });
  if(data.length){
    const rng = sh.getRange(2, 1, data.length, W);
    sh.getRange(2, 1, data.length, 1).setNumberFormat('@');   // 純數字貨號不能被吃掉前導零
    rng.setValues(data);
  }

  const props = PropertiesService.getScriptProperties();
  props.setProperty('shopeeGen', String((Number(props.getProperty('shopeeGen')) || 0) + 1));
  props.setProperty('shopeeLastImport', now.slice(0, 16));
  props.setProperty('shopeeImport_' + shopId, now.slice(0, 16));

  // 主檔裡這幾個貨號的蝦皮價直接改掉，不用等下一次同步
  let catalogPatched = false;
  try{
    const patchRows = [];
    recs.forEach(function(r){
      if(!Array.isArray(r)) return;
      const sku = String(r[0] || '').trim(), p = normPrice_(r[5]);
      if(sku && p !== '' && Number(p) > 0) patchRows.push({sku: sku, price: Number(p), name: String(r[2] || ''), spec: String(r[4] || '')});
    });
    // 同檔重複貨號取低的
    const low = {};
    patchRows.forEach(function(x){ if(!low[x.sku] || x.price < low[x.sku].price) low[x.sku] = x; });
    catalogPatched = patchCatalogShopee_(shopId, Object.keys(low).map(function(k){ return low[k]; }));
  }catch(err){ catalogPatched = false; }

  let log = ss.getSheetByName(SHEET_IMPORT_LOG);
  if(!log){ log = ss.insertSheet(SHEET_IMPORT_LOG); log.appendRow(IMPORT_LOG_HEADER); try{ log.setFrozenRows(1); }catch(e){} }
  log.appendRow([now, by, "'" + shopId, shopName_(shopId), fileName, recs.length, added, updated, priceChanged, unchanged]);

  return {ok: true, shopId: shopId, shop: shopName_(shopId), rows: recs.length, added: added, updated: updated,
          priceChanged: priceChanged, unchanged: unchanged, skipped: skipped, samples: samples, total: data.length, at: now,
          catalogPatched: catalogPatched, catalogVersion: catalogVersion_()};
}

// 各賣場目前的蝦皮價格資料：POS 匯入的筆數與時間、每週那份表的時間、要不要密碼。
function shopeeStatus_(body){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const shops = Object.keys(SHOPEE_SHOPS).map(function(id){
    const sh = ss.getSheetByName(POS_SHOPEE_PREFIX + id);
    return {shopId: id, shop: SHOPEE_SHOPS[id], rows: sh ? Math.max(0, sh.getLastRow() - 1) : 0,
            at: props.getProperty('shopeeImport_' + id) || ''};
  });
  return {ok: true, shops: shops, weeklyAt: weeklyUpdatedAt_(), needPin: !!props.getProperty('IMPORT_PIN'),
          rule: SHOPEE_SHOP_PRIORITY.length ? '優先賣場：' + SHOPEE_SHOP_PRIORITY.join('→') : '多賣場取最低價'};
}

// ================= 商品主檔（鏡射）=================
// 2026-12-17 實測：直接去外部大表搜尋，第一次查一個商品要 8～9 秒（蝦皮表 7 萬列、ERP 3 萬列、圖片 4.5 萬列，
// 每次都要各打開、各搜尋一次）。改成：
//   1. 定時同步（營業時間每小時一次，也可以手動按）把需要的欄位整份讀一次，合併成一份「商品主檔」，
//      分成 CATALOG_BUCKETS 桶，存在 POS 自己的「商品主檔(快取)」分頁，同時放進 CacheService。
//   2. 查價只讀「那一個貨號所在的那一桶」：快取有就幾十毫秒，沒有就讀自己分頁的一列。
//   3. 收銀台把整份主檔下載到機器上（版本有變才下載），掃描直接在本機查，幾乎即時、斷線也能查。
//   4. POS「蝦皮資料」匯入後，直接改主檔裡那幾個貨號，不用等下一次同步，馬上生效。
//
// 一個貨號在主檔裡是：[品名, 規格, 定價, 特惠價, 圖片ID, [[賣場, 價格, 來源], ...]]
//   賣場＝賣場ID（每週表沒有賣場ID時用賣場名稱）；來源 'w'＝每週那份表、'p'＝POS 匯入
// 條碼對照：條碼（11／12／13／14 碼各種寫法都展開）→ 貨號
const CATALOG_BUCKETS = 512;
const SHEET_CATALOG = '商品主檔(快取)';
const CATALOG_CHUNK = 40000;              // 試算表一格最多 5 萬字，切小一點
const CATALOG_CACHE_TTL = 21600;          // 6 小時（CacheService 上限）；每小時同步會重放
const CATALOG_SYNC_HOURS = [7, 22];       // 排程只在 7:00～22:59 跑

function bucketOf_(s){
  let h = 5381;
  const t = String(s);
  for(let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
  return (h >>> 0) % CATALOG_BUCKETS;
}
function catalogVersion_(){
  try{ return PropertiesService.getScriptProperties().getProperty('catalogVersion') || ''; }catch(e){ return ''; }
}

// ---- 1. 從外部來源整份讀進來（只讀）----
function readExternalCatalog_(){
  const items = {}, codes = {};
  const t0 = Date.now(), stat = {};
  // ERP
  const erp = openById_(ERP_SOURCE_ID).getSheetByName(ERP_TAB);
  if(!erp) throw new Error('找不到 ERP「' + ERP_TAB + '」分頁');
  const ec = erpColumns_(erp);
  // 各倉／門市庫存：表頭「規格」之後、「總計」之前的每一欄（ODM士林倉、三相之力、山物獵人網購倉、中華門市倉、
  // 門外漢門市倉、網購庫存倉、總倉、商品在途倉…），照表頭抓，以後多一個倉也會自動帶進來。總計另外記。
  // 表頭從哪裡來：2026-12-18 正式環境實測，山物地圖(快取) 第 2 列已經是資料（不是表頭），第 1 列是過期的人工表頭。
  // 快取是「山物倉地圖」→「庫存表」的 IMPORTRANGE，欄位位置一模一樣，所以欄名改讀來源「庫存表」第 1 列
  //（要有「品號」和「總計」才採用）；讀不到才退回快取自己的第 1、2 列。
  const clean = function(row){ return row.map(function(x){ return String(x || '').replace(/\s/g, ''); }); };
  let eh = null;
  try{
    const src = openById_(SHANWU_MAP_ID).getSheetByName(SW_STOCK_TAB);
    if(src){
      const h = clean(src.getRange(1, 1, 1, src.getLastColumn()).getValues()[0]);
      if(h[0] === '品號' && h.indexOf('總計') > 0){ eh = h; stat.stockHeaderFrom = '山物倉地圖「' + SW_STOCK_TAB + '」第 1 列'; }
    }
  }catch(err){}
  if(!eh){
    const two = erp.getRange(1, 1, 2, erp.getLastColumn()).getValues().map(clean);
    // 有「總計」的那列優先，再來是像表頭的那列（品號／品名），都沒有就第 1 列
    let k = [1, 0].find(function(i){ return two[i].indexOf('總計') >= 0; });
    if(k === undefined) k = [1, 0].find(function(i){ return two[i][0] === '品號' || two[i].indexOf('品名') >= 0; });
    if(k === undefined) k = 0;
    eh = two[k];
    stat.stockHeaderFrom = '山物地圖(快取)第 ' + (k + 1) + ' 列';
  }
  stat.erpHead = eh.slice(0, 20);   // 同步結果附上表頭，對不上時一看就知道實際欄名
  const iTotal = eh.indexOf('總計');
  let stockCols = [];
  if(iTotal > ec.spec){ for(let c = ec.spec; c < iTotal; c++) if(eh[c]) stockCols.push({col: c + 1, name: eh[c]}); }
  // 2026-12-18 正式環境實測：表頭裡沒有「總計」，一欄都沒抓到 → 改用欄名認：規格之後、名稱有「倉」「門市」或是「三相之力」的欄
  if(!stockCols.length){
    eh.forEach(function(n, i){
      if(i >= ec.spec && n && n !== '定價' && n !== '特惠價' && (/倉|門市/.test(n) || n === '三相之力')) stockCols.push({col: i + 1, name: n});
    });
  }
  stat.stockNames = stockCols.map(function(x){ return x.name; });
  const stockZero = stockCols.map(function(){ return 0; });   // ERP 沒有＝各倉都 0（ERP 只匯出有庫存的）
  const num = function(v){ const n = Number(String(v == null ? '' : v).replace(/[,\s]/g, '')); return isFinite(n) ? n : 0; };
  const elast = erp.getLastRow();
  // 從第 2 列開始讀（第 2 列已經是資料）；碰到像表頭的列（品號欄寫「品號」）就跳過
  const FIRST = 2;
  if(elast >= FIRST){
    const w = Math.max(ec.sku, ec.name, ec.spec, ec.list, ec.special, iTotal + 1,
                       stockCols.length ? stockCols[stockCols.length - 1].col : 0);
    erp.getRange(FIRST, 1, elast - FIRST + 1, w).getValues().forEach(function(v){
      const sku = String(v[ec.sku - 1] || '').trim();
      if(!sku || items[sku] || sku === '品號') return;
      // [品名, 規格, 定價, 特惠價, 圖片ID, 蝦皮[], 各倉庫存[], 文山儲位, 山物儲位, 總計]
      items[sku] = [String(v[ec.name - 1] || '').trim(), String(v[ec.spec - 1] || '').trim(),
                    normPrice_(v[ec.list - 1]), normPrice_(v[ec.special - 1]), '', [],
                    stockCols.map(function(x){ return num(v[x.col - 1]); }), '', '',
                    iTotal >= 0 ? num(v[iTotal]) : stockCols.reduce(function(a, x){ return a + num(v[x.col - 1]); }, 0)];   // 沒有總計欄就自己加
    });
  }
  stat.erp = Object.keys(items).length;
  const ship = openById_(SHIP_BACKEND_ID);
  // 品名補充：ERP 還沒有的新貨
  const np = ship.getSheetByName(TAB_NAME_PATCH);
  if(np && np.getLastRow() >= 2){
    np.getRange(2, 1, np.getLastRow() - 1, 3).getValues().forEach(function(v){
      const sku = String(v[0] || '').trim();
      if(sku && !items[sku]) items[sku] = [String(v[1] || '').trim(), String(v[2] || '').trim(), '', '', '', [], stockZero, '', '', 0, 'noerp'];
    });
  }
  // 每週蝦皮表：同賣場同貨號取低的
  const sp = openById_(SHOPEE_SOURCE_ID).getSheetByName(SHOPEE_TAB);
  if(sp && sp.getLastRow() >= 2){
    const sc = shopeeColumns_(sp);
    const w = Math.max(sc['賣場ID'], sc['賣場名稱'], sc['商品名稱'], sc['商品規格名稱'], sc['商品選項貨號'], sc['價格']);
    let n = 0;
    sp.getRange(2, 1, sp.getLastRow() - 1, w).getValues().forEach(function(v){
      const g = function(h){ return sc[h] ? v[sc[h] - 1] : ''; };
      const sku = String(g('商品選項貨號') || '').trim();
      if(!sku) return;
      const p = normPrice_(g('價格'));
      if(p === '' || !(Number(p) > 0)) return;
      const key = String(g('賣場ID') || '').trim() || String(g('賣場名稱') || '').trim();
      let it = items[sku];
      if(!it) it = items[sku] = [String(g('商品名稱') || '').trim(), String(g('商品規格名稱') || '').trim(), '', '', '', [], stockZero, '', '', 0, 'noerp'];
      const ex = it[5].find(function(x){ return x[0] === key; });
      if(ex){ if(Number(p) < ex[1]) ex[1] = Number(p); }
      else { it[5].push([key, Number(p), 'w']); n++; }
    });
    stat.weekly = n;
  }
  // 條碼：條碼轉品號（B 品號 C 條碼）優先，條碼補充（A 條碼 B 品號）補沒有的
  const addCode = function(code, sku){
    barcodeVariants_(code).forEach(function(v){ if(v !== sku && !codes[v]) codes[v] = sku; });
  };
  // ERP 庫存表只匯出「有庫存」的商品（2026-12-31 實測：山物倉地圖「庫存表」3.8 萬列，賣完的品號就不在裡面），
  // 所以賣完的商品掃條碼會查不到。條碼轉品號（D 欄品名）不看庫存，用它補回品名，至少查得到是什麼東西、各倉都沒貨。
  const addBare = function(sku, name){
    if(!sku || items[sku]) return false;
    items[sku] = [name, '', '', '', '', [], stockZero, '', '', 0, 'noerp'];
    return true;
  };
  const bc = ship.getSheetByName(TAB_BARCODE);
  if(bc && bc.getLastRow() >= 2){
    let n = 0;
    bc.getRange(2, 2, bc.getLastRow() - 1, 3).getValues().forEach(function(v){
      const sku = String(v[0] || '').trim(), code = String(v[1] || '').trim(), name = String(v[2] || '').trim();
      if(sku && name && addBare(sku, name)) n++;
      if(sku && code) addCode(code, sku);
    });
    stat.fromBarcode = n;
  }
  const bp = ship.getSheetByName(TAB_BARCODE_PATCH);
  if(bp && bp.getLastRow() >= 2){
    bp.getRange(2, 1, bp.getLastRow() - 1, 2).getValues().forEach(function(v){
      const code = String(v[0] || '').trim(), sku = String(v[1] || '').trim();
      if(sku && code) addCode(code, sku);
    });
  }
  // 文山倉儲位：「文山地圖」的「 文山倉儲位」（名稱前面有空白，去空白比對）A 品號 C 儲位
  try{
    const wsBook = openById_(ERP_SOURCE_ID);
    const ws = wsBook.getSheets().find(function(x){ return x.getName().trim() === WS_LOC_TAB; });
    if(ws && ws.getLastRow() >= 2){
      let n = 0;
      let add = 0;
      ws.getRange(2, 1, ws.getLastRow() - 1, 3).getValues().forEach(function(v){
        const sku = String(v[0] || '').trim(), name = String(v[1] || '').trim(), loc = String(v[2] || '').trim();
        // 文山倉有儲位、ERP 沒有的（賣完了）：也補回來（B 欄品名）
        if(sku && name && loc && addBare(sku, name)) add++;
        const it = items[sku];
        if(it && loc && !it[7]){ it[7] = loc; n++; }
      });
      stat.fromWsLoc = add;
      stat.wsLoc = n;
    }else stat.wsLoc = '找不到「' + WS_LOC_TAB + '」分頁';
  }catch(err){ stat.wsLoc = '讀不到：' + err; }
  // 山物倉儲位：「山物倉地圖」裡名稱有「儲位」的分頁，表頭（前 3 列內）要有「品號」和含「儲位」的欄
  try{
    const sw = openById_(SHANWU_MAP_ID);
    let found = null;
    // 使用者說山物的儲位在「儲位編號表」（2026-12-18），先看它，再看其他名稱有「儲位」的分頁
    const sheets = sw.getSheets().slice().sort(function(a, b){
      return (b.getName().trim() === SW_LOC_TAB ? 1 : 0) - (a.getName().trim() === SW_LOC_TAB ? 1 : 0);
    });
    const SKU_HEADS = ['品號', '貨號', '商品編號', '料號', '商品品號'];
    sheets.some(function(sh){
      const nm = sh.getName();
      if(nm.indexOf('儲位') < 0 || /紀錄|異動|log/i.test(nm) || sh.getLastRow() < 2) return false;
      const head = sh.getRange(1, 1, Math.min(3, sh.getLastRow()), Math.min(sh.getLastColumn(), 30)).getValues();
      for(let r = 0; r < head.length; r++){
        const row = head[r].map(function(x){ return String(x || '').trim(); });
        const iSku = row.findIndex(function(x){ return SKU_HEADS.indexOf(x) >= 0; });
        const iLoc = row.findIndex(function(x, i){ return i !== iSku && x.indexOf('儲位') >= 0; });
        if(iSku >= 0 && iLoc >= 0){ found = {sh: sh, row: r + 1, iSku: iSku, iLoc: iLoc}; return true; }
      }
      // 對不上的話，把「儲位編號表」前 3 列表頭記下來，同步結果看得到它實際長什麼樣
      if(nm.trim() === SW_LOC_TAB) stat.swLocHead = head.map(function(rw){ return rw.map(function(x){ return String(x || '').trim(); }).filter(Boolean).slice(0, 12).join('｜'); });
      return false;
    });
    if(found){
      let n = 0;
      const first = found.row + 1, cnt = found.sh.getLastRow() - found.row;
      if(cnt > 0) found.sh.getRange(first, 1, cnt, Math.max(found.iSku, found.iLoc) + 1).getValues().forEach(function(v){
        const it = items[String(v[found.iSku] || '').trim()], loc = String(v[found.iLoc] || '').trim();
        if(it && loc && !it[8]){ it[8] = loc; n++; }
      });
      stat.swLoc = n; stat.swLocTab = found.sh.getName();
    }else stat.swLoc = '山物倉地圖裡找不到儲位分頁（名稱要有「儲位」、表頭要有「品號」和「儲位」）';
  }catch(err){ stat.swLoc = '讀不到山物倉地圖：' + err; }
  // 商品圖：有規格圖用規格圖
  const im = ship.getSheetByName(TAB_IMAGE);
  if(im && im.getLastRow() >= 2){
    im.getRange(2, 1, im.getLastRow() - 1, 3).getValues().forEach(function(v){
      const it = items[String(v[0] || '').trim()];
      if(it && !it[4]) it[4] = String(v[2] || '').trim() || String(v[1] || '').trim();
    });
  }
  stat.codes = Object.keys(codes).length;
  stat.readMs = Date.now() - t0;
  return {items: items, codes: codes, stat: stat};
}

// ---- 2. 把 POS 自己匯入的蝦皮價格疊上去：同賣場以 POS 匯入為準 ----
function applyShopeeRow_(items, shopId, sku, price, name, spec){
  if(!(Number(price) > 0)) return;
  let it = items[sku];
  if(!it) it = items[sku] = [name || '', spec || '', '', '', '', []];
  const ex = it[5].find(function(x){ return x[0] === shopId; });
  if(ex){ ex[1] = Number(price); ex[2] = 'p'; }
  else it[5].push([shopId, Number(price), 'p']);
}
function mergePosShopee_(items){
  let n = 0;
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach(function(sh){
    const name = sh.getName();
    if(name.indexOf(POS_SHOPEE_PREFIX) !== 0 || sh.getLastRow() < 2) return;
    const shopId = name.slice(POS_SHOPEE_PREFIX.length);
    sh.getRange(2, 1, sh.getLastRow() - 1, 6).getValues().forEach(function(v){
      const sku = String(v[0] || '').trim();
      if(!sku) return;
      applyShopeeRow_(items, shopId, sku, normPrice_(v[5]), String(v[2] || '').trim(), String(v[4] || '').trim());
      n++;
    });
  });
  return n;
}

// ---- 3. 分桶、寫進自己的分頁＋快取 ----
function bucketize_(items, codes){
  const b = [];
  for(let i = 0; i < CATALOG_BUCKETS; i++) b.push({i: {}, c: {}});
  Object.keys(items).forEach(function(k){ b[bucketOf_(k)].i[k] = items[k]; });
  Object.keys(codes).forEach(function(k){ b[bucketOf_(k)].c[k] = codes[k]; });
  return b.map(function(x){ return JSON.stringify(x); });
}
// onlyBuckets：只有這幾桶有改（POS 匯入少量貨號時用），只寫那幾列；不給就整份重寫
function writeCatalog_(strs, meta, onlyBuckets){
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, strs.join('\n'), Utilities.Charset.UTF_8);
  const version = digest.map(function(x){ return ((x + 256) % 256).toString(16).padStart(2, '0'); }).join('').slice(0, 12);
  const props = PropertiesService.getScriptProperties();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_CATALOG);
  const changed = version !== props.getProperty('catalogVersion') || !sh;
  if(changed){
    if(!sh){
      sh = ss.insertSheet(SHEET_CATALOG);
      try{ sh.getRange(1, 1).setNote('POS 自動產生的商品主檔（鏡射 ERP、條碼、圖片、蝦皮價格），每小時同步一次。請勿手動修改。'); }catch(e){}
    }
    const toRow = function(s, i){
      const r = [i];
      for(let p = 0; p < s.length; p += CATALOG_CHUNK) r.push(s.slice(p, p + CATALOG_CHUNK));
      return r;
    };
    const curWidth = sh.getLastRow() >= 2 ? sh.getLastColumn() : 0;
    let partial = onlyBuckets && onlyBuckets.length && onlyBuckets.length <= 64 && sh.getLastRow() === CATALOG_BUCKETS + 1;
    if(partial){
      const rows = onlyBuckets.map(function(b){ return toRow(strs[b], Number(b)); });
      if(rows.some(function(r){ return r.length > curWidth; })) partial = false;   // 變長到要多一欄：整份重寫
      else rows.forEach(function(r){
        while(r.length < curWidth) r.push('');
        sh.getRange(Number(r[0]) + 2, 1, 1, curWidth).setValues([r]);
      });
    }
    if(!partial){
      const rows = strs.map(toRow);
      const width = Math.max.apply(null, rows.map(function(r){ return r.length; }));
      rows.forEach(function(r){ while(r.length < width) r.push(''); });
      sh.clearContents();
      sh.getRange(1, 1, 1, 2).setValues([['桶', '內容（JSON，跨欄接起來）']]);
      // 分批寫：一次寫整份一千多萬字，可能超過單次寫入的大小上限
      for(let i = 0; i < rows.length; i += 64){
        const part = rows.slice(i, i + 64);
        sh.getRange(2 + i, 1, part.length, width).setValues(part);
      }
    }
  }
  // 順序很重要（2026-12-17 實際踩到：收銀台下載到只有 55,081／63,076 項的主檔）：
  //   試算表的寫入會先排隊、晚一點才真的寫進去，版本號（指令碼屬性）卻是馬上生效。
  //   原本先改版本號，別台剛好在這幾秒下載，就拿到「新版本號＋寫到一半的資料」，而且之後版本一樣不會再下載。
  //   所以：先把寫入真的送出去（flush）→ 新版本的每一桶先放進快取 → 最後才改版本號。
  try{ SpreadsheetApp.flush(); }catch(e){}
  try{
    const cache = CacheService.getScriptCache();
    for(let i = 0; i < strs.length; i += 50){
      const put = {};
      for(let j = i; j < Math.min(i + 50, strs.length); j++) put['cat_' + version + '_' + j] = strs[j];
      cache.putAll(put, CATALOG_CACHE_TTL);
    }
  }catch(e){}
  if(meta && meta.count != null) props.setProperty('catalogCount', String(meta.count));
  if(changed) props.setProperty('catalogVersion', version);
  props.setProperty('catalogBuiltAt', nowStamp_().slice(0, 16));
  _bucketMemo_ = {};
  return {version: version, changed: changed};
}

// 讀整份主檔（每一桶的 JSON 字串）
// 賣完的商品會從 ERP 庫存表消失（ERP 只匯出有庫存的），價格也跟著不見。
// 同步時看上一份主檔：ERP 這次沒有、上次有 ERP 價格的，把上次的品名、規格、定價、特惠價、圖留下來，各倉庫存記 0，
// 標成 noerp（畫面會寫「ERP 目前沒有這個品號」）。重新進貨回到 ERP 後就以 ERP 為準。
function carryOverErp_(items, stockLen){
  let strs = null;
  try{ strs = readCatalogStrs_(); }catch(e){ strs = null; }
  if(!strs) return 0;
  const zero = []; for(let i = 0; i < stockLen; i++) zero.push(0);
  let n = 0;
  strs.forEach(function(str){
    if(!str) return;
    let o; try{ o = JSON.parse(str); }catch(e){ return; }
    Object.keys(o.i || {}).forEach(function(sku){
      const old = o.i[sku];
      if(!old || (old[2] === '' && old[3] === '')) return;   // 上次也沒有 ERP 價格：沒什麼好留
      const cur = items[sku];
      if(!cur){
        items[sku] = [old[0], old[1], old[2], old[3], old[4] || '', [], zero.slice(), '', '', 0, 'noerp'];
        n++;
      }else if(cur[10] === 'noerp' && cur[2] === '' && cur[3] === ''){
        cur[2] = old[2]; cur[3] = old[3];
        if(!cur[1]) cur[1] = old[1];
        if(!cur[4]) cur[4] = old[4] || '';
        n++;
      }
    });
  });
  return n;
}
function readCatalogStrs_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CATALOG);
  if(!sh || sh.getLastRow() < 2) return null;
  const vals = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  const strs = [];
  vals.forEach(function(r){ strs[Number(r[0])] = r.slice(1).join(''); });
  return strs;
}

// ---- 同步：外部來源整份讀（不拿鎖）→ 拿鎖疊 POS 匯入、寫入 ----
function syncCatalog_(){
  const t0 = Date.now();
  const ext = readExternalCatalog_();
  let staff = null;
  try{ staff = readShipStaff_(); }catch(e){ staff = null; }   // 讀不到人員不影響主檔
  return withLock_(function(){
    if(staff && staff.length) writeStaffMirror_(staff);
    const posRows = mergePosShopee_(ext.items);
    const carried = carryOverErp_(ext.items, (ext.stat.stockNames || []).length);
    const strs = bucketize_(ext.items, ext.codes);
    const count = Object.keys(ext.items).length;
    try{ PropertiesService.getScriptProperties().setProperty('stockNames', JSON.stringify(ext.stat.stockNames || [])); }catch(e){}
    const w = writeCatalog_(strs, {count: count});
    // 顧客搜尋索引：主檔有變、或還沒建過才重做
    let searchChunks = Number(PropertiesService.getScriptProperties().getProperty('searchChunks')) || 0;
    if(w.changed || !searchChunks) searchChunks = writeSearchIndex_(buildSearchText_(ext.items));
    return {ok: true, version: w.version, changed: w.changed, count: count, codes: ext.stat.codes, searchChunks: searchChunks,
            erp: ext.stat.erp, weekly: ext.stat.weekly || 0, posShopee: posRows,
            fromBarcode: ext.stat.fromBarcode || 0, fromWsLoc: ext.stat.fromWsLoc || 0, carried: carried,
            stockNames: ext.stat.stockNames || [], wsLoc: ext.stat.wsLoc, swLoc: ext.stat.swLoc, swLocTab: ext.stat.swLocTab || '',
            swLocHead: ext.stat.swLocHead || null, erpHead: ext.stat.erpHead || null, stockHeaderFrom: ext.stat.stockHeaderFrom || '',
            bytes: strs.reduce(function(a, s){ return a + s.length; }, 0), ms: Date.now() - t0};
  });
}

// 排程進入點（setupCatalog 會裝每小時一次的觸發器）
function syncCatalogTrigger(){
  const h = Number(Utilities.formatDate(new Date(), tz_(), 'H'));
  if(h < CATALOG_SYNC_HOURS[0] || h > CATALOG_SYNC_HOURS[1]) return;
  syncCatalog_();
}

// 第一次在編輯器執行一次：裝每小時同步的觸發器，並馬上同步一次。
function setupCatalog(){
  ScriptApp.getProjectTriggers().forEach(function(t){
    if(t.getHandlerFunction() === 'syncCatalogTrigger') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncCatalogTrigger').timeBased().everyHours(1).create();
  const r = syncCatalog_();
  const msg = '商品主檔同步完成：' + r.count + ' 個貨號、' + r.codes + ' 個條碼寫法、每週蝦皮價 ' + r.weekly +
              ' 筆、POS 匯入蝦皮價 ' + r.posShopee + ' 筆，約 ' + Math.round(r.bytes / 1024) + ' KB，耗時 ' +
              Math.round(r.ms / 1000) + ' 秒。已設定每小時（' + CATALOG_SYNC_HOURS[0] + ':00～' + CATALOG_SYNC_HOURS[1] + ':59）自動同步。' +
              '\n庫存欄：' + (r.stockNames || []).join('、') + '\n文山倉儲位：' + r.wsLoc + '　山物倉儲位：' + r.swLoc + (r.swLocTab ? '（分頁「' + r.swLocTab + '」）' : '');
  Logger.log(msg);
  return msg;
}

// ---- 讀一桶：快取 → 自己的分頁 ----
let _bucketMemo_ = {};
function readBucket_(i){
  const v = catalogVersion_();
  const key = v + '_' + i;
  if(_bucketMemo_[key]) return _bucketMemo_[key];
  const cache = CacheService.getScriptCache();
  let s = null;
  try{ s = cache.get('cat_' + key); }catch(e){}
  if(!s){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_CATALOG);
    if(!sh) return {i: {}, c: {}};
    // 第 i 桶固定寫在第 i+2 列；萬一對不上（有人動過分頁）才用搜尋找
    let row = sh.getRange(i + 2, 1, 1, sh.getLastColumn()).getValues()[0];
    if(Number(row[0]) !== i || row[0] === ''){
      const r = findRow_(sh, 1, 2, String(i));
      row = r ? sh.getRange(r, 1, 1, sh.getLastColumn()).getValues()[0] : [i, '{"i":{},"c":{}}'];
    }
    s = row.slice(1).join('');
    try{ cache.put('cat_' + key, s, CATALOG_CACHE_TTL); }catch(e){}
  }
  let obj;
  try{ obj = JSON.parse(s); }catch(e){ obj = {i: {}, c: {}}; }
  return (_bucketMemo_[key] = obj);
}

// 主檔裡的一筆 → 查價結果（跟 lookupCore_ 原本回傳的格式一樣）
// 最後成交價：蝦皮最低（或優先賣場）跟 ERP 價取低的。x 要先有 shopee（陣列）、erpPrice。
function applyFinalPrice_(x){
  const pick = pickShopee_(x.shopee || []);
  x.shopeePrice = pick ? pick.price : null;
  if(pick && (x.erpPrice === null || pick.price <= x.erpPrice)){
    x.price = pick.price; x.priceSource = 'shopee'; x.shop = pick.shop; x.shopAt = pick.at || '';
  }else{
    x.price = x.erpPrice; x.priceSource = x.erpPrice === null ? '' : 'erp'; x.shop = ''; x.shopAt = '';
  }
  return pick;
}
function itemFromCatalog_(sku, rec, withImage){
  if(!rec) return {sku: sku, found: false};
  const x = {sku: sku, found: true, name: rec[0], spec: rec[1], listPrice: rec[2], specialPrice: rec[3]};
  x.erpPrice = sellPrice_(x.listPrice, x.specialPrice);
  x.shopee = (rec[5] || []).map(function(s){ return {shopId: s[0], shop: SHOPEE_SHOPS[s[0]] || s[0], price: s[1], from: s[2] === 'p' ? 'pos' : 'weekly'}; });
  applyFinalPrice_(x);
  if(withImage) x.image = rec[4] ? IMAGE_PREFIX + rec[4] : '';
  // 庫存、儲位：只給收銀台（顧客查價那兩支只挑品名／規格／價格／圖回傳，不會帶出去）
  if(rec[6]){ const names = stockNames_(); x.stock = rec[6].map(function(q, i){ return {name: names[i] || ('倉' + (i + 1)), qty: q}; }); }
  x.stockTotal = rec[9] === undefined ? '' : rec[9];
  x.wsLoc = rec[7] || ''; x.swLoc = rec[8] || '';
  x.noErp = rec[10] === 'noerp';
  return x;
}
function catalogLookupCore_(list, withImage){
  const items = list.map(function(c){
    const cb = readBucket_(bucketOf_(c));
    const sku = cb.c[c] || c;
    const rec = (cb.i[sku] !== undefined) ? cb.i[sku] : readBucket_(bucketOf_(sku)).i[sku];
    const x = itemFromCatalog_(sku, rec, withImage);
    if(!x.found) return {code: c, ok: false, sku: sku, reason: 'not_found'};
    return Object.assign({code: c, ok: x.price !== null, reason: x.price === null ? 'no_price' : ''}, x);
  });
  return {ok: true, updatedAt: shopeeUpdatedAt_(), catalogVersion: catalogVersion_(), items: items};
}

// ---- POS 匯入蝦皮價格後，直接改主檔裡那幾個貨號，馬上生效 ----
function patchCatalogShopee_(shopId, rows){
  if(!catalogVersion_()) return false;
  const strs = readCatalogStrs_();
  if(!strs) return false;
  const touched = {};
  const parsed = {};
  rows.forEach(function(r){
    const b = bucketOf_(r.sku);
    if(!parsed[b]){ try{ parsed[b] = JSON.parse(strs[b] || '{"i":{},"c":{}}'); }catch(e){ parsed[b] = {i: {}, c: {}}; } }
    applyShopeeRow_(parsed[b].i, shopId, r.sku, r.price, r.name, r.spec);
    touched[b] = 1;
  });
  Object.keys(touched).forEach(function(b){ strs[b] = JSON.stringify(parsed[b]); });
  let count = null;
  try{ count = Number(PropertiesService.getScriptProperties().getProperty('catalogCount')) || null; }catch(e){}
  writeCatalog_(strs, {count: count}, Object.keys(touched));
  return true;
}

// ---- 給收銀台下載 ----
function catalogInfo_(){
  const p = PropertiesService.getScriptProperties();
  return {ok: true, version: p.getProperty('catalogVersion') || '', builtAt: p.getProperty('catalogBuiltAt') || '',
          count: Number(p.getProperty('catalogCount')) || 0, priority: SHOPEE_SHOP_PRIORITY, shops: SHOPEE_SHOPS,
          shopeeAt: shopeeUpdatedAt_(), stockNames: stockNames_()};
}
function stockNames_(){
  try{ return JSON.parse(PropertiesService.getScriptProperties().getProperty('stockNames') || '[]'); }catch(e){ return []; }
}
function catalogDownload_(body){
  const info = catalogInfo_();
  if(!info.version) return {ok: false, error: '商品主檔還沒建立（請在 Apps Script 執行一次 setupCatalog）'};
  let strs = readCatalogStrs_();
  if(!strs) return {ok: false, error: '商品主檔是空的'};
  // 沒有收銀台金鑰：拿掉各倉庫存、儲位（第 7～10 格），價格、品名、圖照給
  const keyOk = posKeyOk_(body);
  if(!keyOk){
    strs = strs.map(function(x){
      if(!x) return x;
      try{ const o = JSON.parse(x); Object.keys(o.i).forEach(function(k){ o.i[k] = o.i[k].slice(0, 6); }); return JSON.stringify(o); }catch(e){ return x; }
    });
  }
  info.stockLocked = !keyOk;
  // 圖片代碼保留：收銀畫面要顯示商品規格縮圖（2026-12-17 使用者）
  // 讀完再看一次版本號：讀的途中剛好換版的話，回報給前端「這份不完整」，前端稍後重抓
  const after = PropertiesService.getScriptProperties().getProperty('catalogVersion') || '';
  let empty = 0;
  for(let i = 0; i < CATALOG_BUCKETS; i++) if(!strs[i]) empty++;   // 不能用 filter：缺列時 strs 是稀疏陣列，filter 會跳過空洞
  return Object.assign(info, {buckets: strs, imagePrefix: IMAGE_PREFIX, bucketCount: CATALOG_BUCKETS,
                              consistent: after === info.version && empty === 0 && strs.length === CATALOG_BUCKETS});
}

// ================= 自動更新：從 GitHub master 拉最新程式，自己更新、自己重新部署 =================
// 2026-12-17 使用者：「授權自動更新執行」——不想每次改版都手動貼程式、手動部署。
// 做法：每小時（或 POS「設定」按「更新後端程式」）去 GitHub 讀 master 上的 pos/Code.gs、pos/appsscript.json，
// 版本號（POS_BACKEND_VERSION）跟正在跑的不一樣，就用 Apps Script API：
//   1. 換掉專案內容  2. 建一個新版本  3. 把「原本那個」網頁應用程式部署指到新版本（網址不變）
// 前提（一次就好）：https://script.google.com/home/usersettings 打開「Google Apps Script API」，
// 並在編輯器執行一次 setupAutoUpdate 授權。
//
// 安全閥：
//   - 下載的內容不像這支程式（404 頁、被截斷）就不更新
//   - 新版本要用到「現在還沒授權的權限」就不自動部署，記下來等人到編輯器執行一次 setupAutoUpdate
//   - 同一時間只跑一個更新
const AUTO_UPDATE_SRC = 'https://raw.githubusercontent.com/arenes4127-dotcom/wenshan-shipping-confirm/master/pos/';
const SHEET_UPDATE_LOG = '程式更新紀錄';
const SCRIPT_API = 'https://script.googleapis.com/v1/projects/';

function scriptApi_(method, path, payload){
  const opt = {method: method, muteHttpExceptions: true, contentType: 'application/json',
               headers: {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()}};
  if(payload !== undefined) opt.payload = JSON.stringify(payload);
  const res = UrlFetchApp.fetch(SCRIPT_API + ScriptApp.getScriptId() + path, opt);
  const code = res.getResponseCode();
  let body = {};
  try{ body = JSON.parse(res.getContentText() || '{}'); }catch(e){}
  if(code >= 300){
    const msg = (body.error && body.error.message) || ('HTTP ' + code);
    if(/has not been used|is disabled|not enabled|SERVICE_DISABLED|User has not enabled/i.test(msg)){
      throw new Error('還沒打開 Apps Script API：請到 https://script.google.com/home/usersettings 把「Google Apps Script API」打開，幾分鐘後再試');
    }
    throw new Error('Apps Script API ' + method + ' ' + path + ' 失敗：' + msg);
  }
  return body;
}

function fetchLatestSource_(){
  const get = function(name){
    const r = UrlFetchApp.fetch(AUTO_UPDATE_SRC + name + '?t=' + Date.now(), {muteHttpExceptions: true});
    if(r.getResponseCode() !== 200) throw new Error('讀不到 GitHub 上的 ' + name + '（HTTP ' + r.getResponseCode() + '）');
    return r.getContentText();
  };
  const code = get('Code.gs');
  const manifest = get('appsscript.json');
  const m = code.match(/const POS_BACKEND_VERSION = '([^']+)'/);
  if(!m || code.indexOf('function doPost(') < 0 || code.indexOf('function selfUpdate_(') < 0 || code.length < 20000){
    throw new Error('GitHub 上的 Code.gs 看起來不完整，不更新');
  }
  let mf;
  try{ mf = JSON.parse(manifest); }catch(e){ throw new Error('GitHub 上的 appsscript.json 格式不對，不更新'); }
  return {code: code, manifest: manifest, version: m[1], scopes: mf.oauthScopes || null};
}

function logUpdate_(row){
  try{
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sh = ss.getSheetByName(SHEET_UPDATE_LOG);
    if(!sh){ sh = ss.insertSheet(SHEET_UPDATE_LOG); sh.appendRow(['時間', '觸發', '原版本', '新版本', '結果']); try{ sh.setFrozenRows(1); }catch(e){} }
    sh.appendRow(row);
  }catch(e){}
}

// opts.by：'排程'／'POS 按鈕'／'手動'；opts.force：版本號一樣也重新部署
function selfUpdate_(opts){
  opts = opts || {};
  const by = opts.by || '手動';
  const cache = CacheService.getScriptCache();
  try{ if(cache.get('selfUpdating')) return {ok: true, busy: true, message: '已經有一個更新在跑'}; }catch(e){}
  try{ cache.put('selfUpdating', '1', 300); }catch(e){}
  try{
    const src = fetchLatestSource_();
    const props0 = PropertiesService.getScriptProperties();
    // 兩件事要分開看：
    //   程式（排程跑的是最新存檔）跟 GitHub 一樣了沒？
    //   網頁應用程式的部署指到「這一版」了沒？（2026-12-17 實際踩到：程式已經是新的，
    //   部署還指在舊版本，網址跑的還是舊程式，只看第一件事就以為不用更新）
    const codeSame = src.version === POS_BACKEND_VERSION;
    const deployedSame = props0.getProperty('deployedCodeVersion') === src.version;
    if(codeSame && deployedSame && !opts.force){
      props0.setProperty('lastUpdateCheck', nowStamp_().slice(0, 16));
      return {ok: true, upToDate: true, version: POS_BACKEND_VERSION};
    }
    // 現在專案裡的檔案（順便確認 API 打開了）
    const cur = scriptApi_('get', '/content');
    const curMf = (cur.files || []).find(function(f){ return f.name === 'appsscript'; });
    let curScopes = [];
    try{ curScopes = JSON.parse(curMf ? curMf.source : '{}').oauthScopes || []; }catch(e){}
    const newScopes = (src.scopes || []).filter(function(s){ return curScopes.indexOf(s) < 0; });
    if(newScopes.length){
      const msg = '新版本 ' + src.version + ' 要用到新的權限（' + newScopes.join('、') + '），請到 Apps Script 編輯器執行一次 setupAutoUpdate 授權';
      logUpdate_([nowStamp_(), by, POS_BACKEND_VERSION, src.version, '等待授權：' + msg]);
      return {ok: false, needAuth: true, error: msg};
    }
    // 1. 換內容（整份取代：這個專案只有 Code 跟 appsscript 兩個檔）。程式已經一樣就不用換，直接部署
    if(!codeSame || opts.force) scriptApi_('put', '/content', {files: [
      {name: 'appsscript', type: 'JSON', source: src.manifest},
      {name: 'Code', type: 'SERVER_JS', source: src.code}
    ]});
    // 2. 新版本
    const ver = scriptApi_('post', '/versions', {description: 'POS ' + src.version + '（自動更新）'});
    // 3. 原本那個網頁應用程式部署指到新版本（網址不變）
    const props = PropertiesService.getScriptProperties();
    let depId = props.getProperty('webAppDeploymentId');
    if(!depId){
      const list = scriptApi_('get', '/deployments').deployments || [];
      const webs = list.filter(function(d){
        return d.deploymentConfig && d.deploymentConfig.versionNumber &&
               (d.entryPoints || []).some(function(e){ return e.entryPointType === 'WEB_APP'; });
      }).sort(function(a, b){ return String(b.updateTime).localeCompare(String(a.updateTime)); });
      if(!webs.length) throw new Error('找不到網頁應用程式的部署（請先在編輯器「部署 → 新增部署作業」部署一次）');
      depId = webs[0].deploymentId;
      props.setProperty('webAppDeploymentId', depId);
    }
    scriptApi_('put', '/deployments/' + depId, {deploymentConfig: {
      scriptId: ScriptApp.getScriptId(), versionNumber: ver.versionNumber, manifestFileName: 'appsscript',
      description: 'POS ' + src.version + '（自動更新）'}});
    props.setProperty('lastUpdateCheck', nowStamp_().slice(0, 16));
    props.setProperty('deployedCodeVersion', src.version);
    props.setProperty('lastUpdate', nowStamp_().slice(0, 16) + ' ' + POS_BACKEND_VERSION + ' → ' + src.version);
    logUpdate_([nowStamp_(), by, POS_BACKEND_VERSION, src.version, '已更新並重新部署（版本 ' + ver.versionNumber + '）']);
    return {ok: true, updated: true, contentReplaced: !codeSame || !!opts.force, from: POS_BACKEND_VERSION, to: src.version, versionNumber: ver.versionNumber, deploymentId: depId};
  }catch(err){
    const msg = String(err && err.message || err);
    logUpdate_([nowStamp_(), by, POS_BACKEND_VERSION, '', '失敗：' + msg]);
    return {ok: false, error: msg};
  }finally{
    try{ cache.remove('selfUpdating'); }catch(e){}
  }
}

// 排程進入點（每小時）
// 2026-12-17：POS 專案背後是 Google 代管的隱藏 Cloud 專案，Apps Script API 打不開，
// 部署改由 GitHub Actions（.github/workflows/deploy-pos-backend.yml）用 clasp 做。
// 這個排程遇到「API 沒開」就把自己移除，免得每小時寫一筆失敗紀錄。
function autoUpdateTrigger(){
  const r = selfUpdate_({by: '排程'});
  if(r && !r.ok && /Apps Script API/.test(String(r.error || ''))){
    ScriptApp.getProjectTriggers().forEach(function(t){
      if(t.getHandlerFunction() === 'autoUpdateTrigger') ScriptApp.deleteTrigger(t);
    });
    logUpdate_([nowStamp_(), '排程', POS_BACKEND_VERSION, '', '已停用「後端自己更新」：改由 GitHub Actions 部署']);
  }
}

// 一次就好：在編輯器執行。授權、裝「每小時自動更新」，商品主檔還沒建就順便建，最後檢查一次更新。
function setupAutoUpdate(){
  ScriptApp.getProjectTriggers().forEach(function(t){
    if(t.getHandlerFunction() === 'autoUpdateTrigger') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('autoUpdateTrigger').timeBased().everyHours(1).create();
  const lines = ['已設定每小時自動從 GitHub 更新後端程式。'];
  const hasCatalogTrigger = ScriptApp.getProjectTriggers().some(function(t){ return t.getHandlerFunction() === 'syncCatalogTrigger'; });
  if(!catalogVersion_() || !hasCatalogTrigger) lines.push(setupCatalog());
  // 確認 API 打得通（沒打開會在這裡講清楚）
  try{ scriptApi_('get', '/content'); lines.push('Apps Script API：OK'); }
  catch(err){ lines.push('⚠ ' + err.message); }
  const r = selfUpdate_({by: '手動'});
  lines.push(r.upToDate ? '目前已是最新版 ' + r.version + '（網頁應用程式也已部署這一版）'
           : r.updated ? (r.contentReplaced ? '已更新程式並重新部署：' + r.from + ' → ' + r.to : '網頁應用程式已重新部署到 ' + r.to + '（網址不變）')
           : '更新檢查：' + (r.error || JSON.stringify(r)));
  Logger.log(lines.join('\n'));
  return lines.join('\n');
}

function backendInfo_(){
  const p = PropertiesService.getScriptProperties();
  const triggers = ScriptApp.getProjectTriggers().map(function(t){ return t.getHandlerFunction(); });
  return {ok: true, version: POS_BACKEND_VERSION, lastUpdate: p.getProperty('lastUpdate') || '',
          lastUpdateCheck: p.getProperty('lastUpdateCheck') || '',
          autoUpdate: triggers.indexOf('autoUpdateTrigger') >= 0, catalogSync: triggers.indexOf('syncCatalogTrigger') >= 0};
}

// ================= 顧客查價：店內動態 QR ＋ 通行證 ＋ 營業時間 =================
// 2026-12-17 使用者：要避免顧客離開賣場後還持續使用查價系統。做法（使用者選「動態 QR」）：
//   1. 櫃台螢幕開 qr.html，顯示一個每 5 分鐘換一次的 QR code（入場碼）。螢幕要輸入「QR 螢幕金鑰」才拿得到入場碼，
//      所以在店外拿不到有效的入場碼；拍照帶走的 QR 最多 10 分鐘就失效（接受目前和上一個時段）。
//   2. 顧客掃 QR → price.html 拿入場碼換一張「查價通行證」，預設 2 小時有效（而且不超過今天打烊時間）。
//   3. 營業時間以外一律不給查。
// 入場碼與通行證都是後端用祕密金鑰（指令碼屬性 QR_SECRET，第一次用到自動產生）簽出來的，網頁偽造不了。
// 營業時間、通行證時數、QR 螢幕金鑰都放在試算表「系統設定」分頁，直接改那一格就好。
const SHEET_SETTINGS = '系統設定';
const QR_WINDOW_SEC = 300;
const SESSION_MAX_LOOKUPS = 300;          // 一張通行證最多查幾次（擋大量抓價）
const DEFAULT_SETTINGS = [
  ['營業時間', '09:00-22:00', '顧客查價只在這段時間開放（台灣時間，格式 09:00-22:00）'],
  ['查價有效時數', '2', '顧客掃 QR 之後可以查價幾小時（不會超過當天打烊時間）'],
  ['QR螢幕金鑰', '', '櫃台 QR 螢幕（qr.html）第一次打開要輸入這組。外流了就清空這格，系統會換一組新的'],
  ['收銀台金鑰', '', '收銀台看各倉庫存、儲位要輸入這組（POS「設定」填一次）。沒有金鑰照樣能查價結帳，只是看不到庫存儲位。外流了就清空這格換一組'],
  ['門市查詢金鑰', '', '其他門市用「門市商品查詢」（store.html）第一次打開要輸入這組，才看得到價格以外的庫存、儲位。外流了就清空這格換一組（收銀台金鑰不受影響）'],
];

function settings_(){
  const cache = CacheService.getScriptCache();
  try{ const hit = cache.get('settings1'); if(hit) return JSON.parse(hit); }catch(e){}
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_SETTINGS);
  if(!sh){
    sh = ss.insertSheet(SHEET_SETTINGS);
    sh.getRange(1, 1, 1, 3).setValues([['項目', '值', '說明']]).setFontWeight('bold');
    sh.getRange(2, 1, DEFAULT_SETTINGS.length, 3).setValues(DEFAULT_SETTINGS);
    sh.getRange(2, 2, DEFAULT_SETTINGS.length, 1).setNumberFormat('@');
  }
  const out = {};
  const last = sh.getLastRow();
  const vals = last >= 2 ? sh.getRange(2, 1, last - 1, 2).getValues() : [];
  vals.forEach(function(v){ out[String(v[0] || '').trim()] = String(v[1] == null ? '' : v[1]).trim(); });
  // 沒設的補預設；QR 螢幕金鑰沒有就產生一組寫回去
  DEFAULT_SETTINGS.forEach(function(d){
    if(out[d[0]] !== undefined && out[d[0]] !== '') return;
    let val = d[1];
    if(d[0] === 'QR螢幕金鑰' || d[0] === '收銀台金鑰' || d[0] === '門市查詢金鑰') val = Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase();
    const row = vals.findIndex(function(v){ return String(v[0] || '').trim() === d[0]; });
    if(row >= 0) sh.getRange(row + 2, 2).setNumberFormat('@').setValue(val);
    else sh.appendRow([d[0], "'" + val, d[2]]);
    out[d[0]] = val;
  });
  try{ cache.put('settings1', JSON.stringify(out), 120); }catch(e){}
  return out;
}

function qrSecret_(){
  const p = PropertiesService.getScriptProperties();
  let s = p.getProperty('QR_SECRET');
  if(!s){ s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('QR_SECRET', s); }
  return s;
}
function hmacHex_(msg){
  return Utilities.computeHmacSha256Signature(msg, qrSecret_())
    .map(function(b){ return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join('');
}
function entryCode_(win){ return hmacHex_('e:' + win).slice(0, 12); }

// 營業時間：回傳 {open: 是否營業中, minutesLeft: 離打烊幾分鐘, hours: '09:00-22:00'}
function businessHours_(){
  const hours = settings_()['營業時間'] || '09:00-22:00';
  const m = hours.match(/(\d{1,2}):(\d{2})\s*[-~～－]\s*(\d{1,2}):(\d{2})/);
  const now = Utilities.formatDate(new Date(), tz_(), 'HH:mm').split(':');
  const cur = Number(now[0]) * 60 + Number(now[1]);
  if(!m) return {open: true, minutesLeft: 24 * 60, hours: hours};
  const o = Number(m[1]) * 60 + Number(m[2]), c = Number(m[3]) * 60 + Number(m[4]);
  return {open: cur >= o && cur < c, minutesLeft: c - cur, hours: m[1] + ':' + m[2] + '-' + m[3] + ':' + m[4]};
}

// 櫃台 QR 螢幕：拿目前的入場碼（要金鑰）
function qrEntry_(body){
  const st = settings_();
  if(String((body && body.key) || '').trim().toUpperCase() !== String(st['QR螢幕金鑰'] || '').toUpperCase()){
    return {ok: false, badKey: true, error: 'QR 螢幕金鑰不對（在「文山前台POS-後端」試算表的「系統設定」分頁）'};
  }
  const bh = businessHours_();
  const win = Math.floor(Date.now() / 1000 / QR_WINDOW_SEC);
  return {ok: true, code: entryCode_(win), nextChangeAt: (win + 1) * QR_WINDOW_SEC * 1000, windowSec: QR_WINDOW_SEC,
          open: bh.open, hours: bh.hours, sessionHours: Number(st['查價有效時數']) || 2};
}

// 顧客掃 QR：入場碼換通行證
function publicEnter_(body){
  const bh = businessHours_();
  if(!bh.open) return {ok: false, closed: true, hours: bh.hours, error: '查價服務只在營業時間 ' + bh.hours + ' 開放'};
  const e = String((body && body.e) || '').trim().toLowerCase();
  const win = Math.floor(Date.now() / 1000 / QR_WINDOW_SEC);
  if(!e || (e !== entryCode_(win) && e !== entryCode_(win - 1))){
    return {ok: false, needEntry: true, error: '這個 QR code 已經過期了，請重新掃描店內櫃台螢幕上的 QR code'};
  }
  const hrs = Math.max(0.25, Number(settings_()['查價有效時數']) || 2);
  const mins = Math.min(hrs * 60, Math.max(1, bh.minutesLeft));
  const exp = Date.now() + Math.round(mins * 60 * 1000);
  return {ok: true, session: exp + '.' + hmacHex_('s:' + exp).slice(0, 24), expiresAt: exp, hours: bh.hours};
}

// 查價前檢查：營業時間＋通行證。回傳 null＝可以查；否則回傳要給前端的錯誤
function checkPublicAccess_(token){
  const bh = businessHours_();
  if(!bh.open) return {ok: false, closed: true, hours: bh.hours, error: '查價服務只在營業時間 ' + bh.hours + ' 開放'};
  const t = String(token || '');
  const m = t.match(/^(\d{10,16})\.([0-9a-f]{24})$/);
  if(!m || hmacHex_('s:' + m[1]).slice(0, 24) !== m[2]){
    return {ok: false, needEntry: true, error: '請先掃描店內櫃台螢幕上的 QR code'};
  }
  if(Number(m[1]) < Date.now()) return {ok: false, needEntry: true, expired: true, error: '查價時間到了，請回到店內重新掃描櫃台螢幕上的 QR code'};
  const cache = CacheService.getScriptCache();
  const key = 'sessN_' + m[2];
  let n = 0;
  try{ n = Number(cache.get(key)) || 0; }catch(e){}
  if(n >= SESSION_MAX_LOOKUPS) return {ok: false, needEntry: true, error: '查詢次數太多了，請重新掃描櫃台螢幕上的 QR code'};
  try{ cache.put(key, String(n + 1), 21600); }catch(e){}
  return null;
}

// ================= 收銀人員：鏡射出貨系統的「人員」名單 =================
// 2026-12-17 使用者：收銀人員不要手打，直接用文山出貨的人員。
// 每小時同步主檔時順便把出貨後端的「人員」（A 工號 B 姓名）抄一份到自己的「人員(鏡射)」；
// POS 讀自己這份（快），出貨那邊暫時打不開也還有名單。還沒同步過才即時去讀出貨那份。
function readShipStaff_(){
  const sh = openById_(SHIP_BACKEND_ID).getSheetByName(TAB_STAFF);
  if(!sh || sh.getLastRow() < 2) return [];
  const out = [], seen = {};
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function(v){
    const id = String(v[0] == null ? '' : v[0]).trim(), name = String(v[1] == null ? '' : v[1]).trim();
    if(!name || seen[id + '|' + name]) return;
    seen[id + '|' + name] = 1;
    out.push({id: id, name: name});
  });
  return out;
}
function writeStaffMirror_(list){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_STAFF_MIRROR);
  if(!sh){
    sh = ss.insertSheet(SHEET_STAFF_MIRROR);
    try{ sh.getRange(1, 1).setNote('從文山出貨系統的「人員」自動抄過來（每小時），要改名單請在出貨 APP 改。'); }catch(e){}
  }
  const rows = [['工號', '姓名']].concat(list.map(function(x){ return [x.id, x.name]; }));
  const cur = sh.getLastRow() >= 1 ? sh.getRange(1, 1, sh.getLastRow(), 2).getValues() : [];
  if(JSON.stringify(cur.map(function(r){ return [String(r[0]), String(r[1])]; })) === JSON.stringify(rows)) return false;   // 沒變就不寫
  sh.clearContents();
  sh.getRange(1, 1, rows.length, 1).setNumberFormat('@');   // 工號可能是 001 這種，不能被吃掉前導零
  sh.getRange(1, 1, rows.length, 2).setValues(rows);
  try{ CacheService.getScriptCache().remove('staff1'); }catch(e){}
  return true;
}
function staffList_(){
  const cache = CacheService.getScriptCache();
  try{ const hit = cache.get('staff1'); if(hit) return {ok: true, staff: JSON.parse(hit), from: 'cache'}; }catch(e){}
  let list = [], from = 'mirror';
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_STAFF_MIRROR);
  if(sh && sh.getLastRow() >= 2){
    list = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues()
      .map(function(v){ return {id: String(v[0] == null ? '' : v[0]).trim(), name: String(v[1] == null ? '' : v[1]).trim()}; })
      .filter(function(x){ return x.name; });
  }
  if(!list.length){
    try{ list = readShipStaff_(); from = 'live'; }catch(e){ return {ok: false, error: '讀不到出貨系統的人員名單'}; }
  }
  try{ cache.put('staff1', JSON.stringify(list), 600); }catch(e){}
  return {ok: true, staff: list, from: from};
}

// ================= 顧客查價頁的模糊搜尋（後端搜）=================
// 收銀台把整份主檔下載到機器上自己搜；顧客的手機不適合下載 4MB 的主檔，所以由後端搜。
// 每小時同步主檔時順便做一份精簡的「搜尋索引」：一個貨號一行「正規化品號 \u0001 品號 \u0001 品號＋品名＋規格（小寫）」，
// 切段存在自己的「搜尋索引(快取)」分頁＋快取。搜尋時整份讀進來掃一遍（6 萬行，V8 掃一次很快），
// 排序規則跟收銀台一樣：品號開頭符合 > 品號包含 > 只有品名／規格符合。
// 價格、圖片再從主檔那幾桶拿（跟查價同一套，取最低價），沒有價格的不列給顧客看。
const SHEET_SEARCH = '搜尋索引(快取)';
const SEARCH_CHUNK = 25000;              // 一段 2.5 萬字：中文 3 bytes 也不會超過快取單值 100KB
const PUBLIC_SEARCH_MAX = 20;

function normKey_(s){ return String(s || '').toLowerCase().replace(/[\s\-_.\/]/g, ''); }
function buildSearchText_(items){
  const lines = [];
  Object.keys(items).forEach(function(sku){
    const r = items[sku];
    const text = (sku + ' ' + String(r[0] || '').slice(0, 80) + ' ' + String(r[1] || '').slice(0, 60)).toLowerCase().replace(/[\u0001\n]/g, ' ');
    lines.push(normKey_(sku) + '\u0001' + sku + '\u0001' + text);
  });
  return lines.join('\n');
}
function writeSearchIndex_(text){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_SEARCH);
  if(!sh){
    sh = ss.insertSheet(SHEET_SEARCH);
    try{ sh.getRange(1, 1).setNote('POS 自動產生的顧客搜尋索引，每小時跟商品主檔一起更新。請勿手動修改。'); }catch(e){}
  }
  const rows = [];
  for(let p = 0; p < text.length; p += SEARCH_CHUNK) rows.push([rows.length, text.slice(p, p + SEARCH_CHUNK)]);
  sh.clearContents();
  sh.getRange(1, 1, 1, 2).setValues([['段', '內容']]);
  for(let i = 0; i < rows.length; i += 64){
    const part = rows.slice(i, i + 64);
    sh.getRange(2 + i, 1, part.length, 2).setValues(part);
  }
  try{ SpreadsheetApp.flush(); }catch(e){}
  const ver = Utilities.getUuid().slice(0, 8);
  try{
    const cache = CacheService.getScriptCache();
    for(let i = 0; i < rows.length; i += 50){
      const put = {};
      rows.slice(i, i + 50).forEach(function(r){ put['sidx_' + ver + '_' + r[0]] = r[1]; });
      cache.putAll(put, CATALOG_CACHE_TTL);
    }
  }catch(e){}
  const props = PropertiesService.getScriptProperties();
  props.setProperty('searchChunks', String(rows.length));
  props.setProperty('searchVersion', ver);   // 最後才換版本號（跟主檔同一個道理）
  return rows.length;
}
let _searchMemo_ = null;
function readSearchIndex_(){
  if(_searchMemo_) return _searchMemo_;
  const props = PropertiesService.getScriptProperties();
  const ver = props.getProperty('searchVersion') || '';
  const n = Number(props.getProperty('searchChunks')) || 0;
  if(!ver || !n) return null;
  const keys = [];
  for(let i = 0; i < n; i++) keys.push('sidx_' + ver + '_' + i);
  let got = {};
  try{ got = CacheService.getScriptCache().getAll(keys); }catch(e){}
  let parts = keys.map(function(k){ return got[k]; });
  if(parts.some(function(x){ return x == null; })){
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SEARCH);
    if(!sh || sh.getLastRow() < 2) return null;
    const vals = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
    parts = [];
    vals.forEach(function(r){ parts[Number(r[0])] = String(r[1] || ''); });
    try{
      const cache = CacheService.getScriptCache();
      const put = {};
      parts.forEach(function(p, i){ put['sidx_' + ver + '_' + i] = p; });
      cache.putAll(put, CATALOG_CACHE_TTL);
    }catch(e){}
  }
  return (_searchMemo_ = parts.join(''));
}

// 回傳排好序的貨號（最多 limit 個）＋總筆數
function searchSkus_(q, limit){
  const text = readSearchIndex_();
  if(text === null) return null;
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const qk = normKey_(q);
  const hits = [];
  text.split('\n').forEach(function(line){
    const a = line.split('\u0001');
    if(a.length < 3) return;
    let rank;
    if(qk && a[0].indexOf(qk) === 0) rank = 0;
    else if(qk && a[0].indexOf(qk) > 0) rank = 1;
    else if(words.every(function(w){ return a[2].indexOf(w) >= 0 || a[0].indexOf(normKey_(w)) >= 0; })) rank = 2;
    else return;
    hits.push({sku: a[1], rank: rank});
  });
  hits.sort(function(x, y){ return x.rank - y.rank || x.sku.length - y.sku.length || (x.sku < y.sku ? -1 : 1); });
  return {skus: hits.slice(0, limit).map(function(h){ return h.sku; }), total: hits.length};
}

// 顧客查價頁：關鍵字搜尋（品號一部分、品名、規格）
function publicSearch_(body){
  const deny = checkPublicAccess_(body && body.session);
  if(deny) return deny;
  const q = String((body && body.q) || '').trim();
  if(q.length < 2) return {ok: false, error: '請至少輸入 2 個字'};
  if(q.length > 40) return {ok: false, error: '關鍵字太長了'};
  // 多抓一些：沒有價格的不給顧客看，濾掉後還要湊得到 20 筆
  const r = searchSkus_(q, PUBLIC_SEARCH_MAX * 3);
  if(!r) return {ok: false, error: '搜尋暫時不能用，請直接掃商品條碼'};
  const items = [];
  r.skus.forEach(function(sku){
    if(items.length >= PUBLIC_SEARCH_MAX) return;
    const x = itemFromCatalog_(sku, readBucket_(bucketOf_(sku)).i[sku], true);
    if(!x.found || x.price === null) return;
    items.push({sku: sku, name: x.name, spec: x.spec, price: x.price, image: x.image || ''});
  });
  return {ok: true, q: q, total: r.total, items: items, more: r.total > r.skus.length};
}

// 第一次部署後在編輯器執行一次：確認讀得到三個來源、建好銷售紀錄分頁。
function setupCheck(){
  const lines = ['文山前台POS 環境檢查　' + POS_BACKEND_VERSION];
  try{ const sh = openById_(ERP_SOURCE_ID).getSheetByName(ERP_TAB);
       lines.push('ERP「' + ERP_TAB + '」：' + (sh ? sh.getLastRow() + ' 列' : '找不到分頁')); }
  catch(err){ lines.push('ERP 打不開：' + err); }
  try{ const sh = openById_(SHOPEE_SOURCE_ID).getSheetByName(SHOPEE_TAB);
       lines.push('蝦皮價格表「' + SHOPEE_TAB + '」：' + (sh ? sh.getLastRow() + ' 列，更新於 ' + weeklyUpdatedAt_() : '找不到分頁')); }
  catch(err){ lines.push('蝦皮價格表打不開：' + err); }
  try{ const ship = openById_(SHIP_BACKEND_ID);
       [TAB_BARCODE, TAB_BARCODE_PATCH, TAB_NAME_PATCH, TAB_IMAGE].forEach(function(t){
         const sh = ship.getSheetByName(t); lines.push('出貨後端「' + t + '」：' + (sh ? sh.getLastRow() + ' 列' : '沒有（可以沒有）'));
       }); }
  catch(err){ lines.push('出貨系統後端打不開：' + err); }
  salesSheet_();
  lines.push('「' + SHEET_SALES + '」分頁：OK');
  const st = settings_();
  lines.push('顧客查價：營業時間 ' + st['營業時間'] + '，掃 QR 後 ' + st['查價有效時數'] + ' 小時內可查；櫃台 QR 螢幕金鑰：' + st['QR螢幕金鑰'] + '（在「系統設定」分頁）');
  const ci = catalogInfo_();
  lines.push('商品主檔：' + (ci.version ? ci.count + ' 個貨號，同步於 ' + ci.builtAt : '還沒建立 → 請執行 setupCatalog'));
  Logger.log(lines.join('\n'));
  return lines.join('\n');
}
