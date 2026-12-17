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
// 只「讀」別的試算表，一格都不寫：
//   - 「規格選項_圖片_貨號對應_四賣場總表」的「貨號對應選項」：各賣場的蝦皮售價（主要價格）
//     這張表是出貨系統每週「蝦皮資料更新」匯進來的，價格就是那次匯出當下的蝦皮價格
//   - ERP 庫存表「山物地圖(快取)」：品名、規格、定價、特惠價（＝COSMOS 裡的價格，拿來對照）
//   - 出貨系統後端試算表的「條碼轉品號」「條碼補充」「品名補充」「商品主圖」：條碼→品號、圖片
// 只「寫」自己這份試算表的「POS結帳紀錄」。
//
// 價格規則：
//   1. 蝦皮有上架 → 用蝦皮價。同一個品號掛在好幾個賣場時，照 SHOPEE_SHOP_PRIORITY 的順序挑賣場；
//      清單裡的賣場都沒有，就取所有賣場裡最低的那個價格。
//   2. 蝦皮沒上架 → 退回 ERP 價（有特惠價且比定價低用特惠價，否則定價），畫面上標「ERP價」。

const POS_BACKEND_VERSION = '2026-12-17.2';

// 同一個品號在好幾個賣場上架、價格不同時，以哪個賣場為準（照順序，名稱用「包含」比對）。
const SHOPEE_SHOP_PRIORITY = ['秀山莊'];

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
const IMAGE_PREFIX = 'https://s-cf-tw.shopeesz.com/file/';

// ---- 自己的資料 ----
const SHEET_SALES = 'POS結帳紀錄';
const SALES_HEADER = ['單號','時間','收銀人員','品號','品名','規格','數量','價格來源','蝦皮價','ERP價','成交單價','小計',
                      '整單折扣','整單應收','狀態','備註','裝置'];
const COL = {}; SALES_HEADER.forEach(function(h, i){ COL[h] = i + 1; });
const MAX_ITEMS = 200;
const LOOKUP_MAX = 30;
const CODE_CACHE_TTL = 21600;     // 條碼→品號 6 小時
const ITEM_CACHE_TTL = 300;       // 品名／價格 5 分鐘：ERP 改價最慢 5 分鐘生效
const LOCK_WAIT_MS = 20000;

// ================= 入口 =================
function doGet(e){
  return respond({ok: true, app: '文山前台POS', version: POS_BACKEND_VERSION});
}

// 寫入的動作（結帳、作廢）拿這個專案自己的鎖——跟出貨系統是不同的專案，鎖也是不同的。
const WRITE_ACTIONS = {posCheckout: 1, posVoid: 1};

function doPost(e){
  let body;
  try{ body = JSON.parse(e.postData.contents); }
  catch(err){ return respond({ok: false, error: '請求格式不對'}); }
  try{
    const run = function(){
      switch(body.action){
        case 'posLookup': return posLookup_(body);
        case 'publicPriceLookup': return publicPriceLookup_(body);
        case 'posCheckout': return posCheckout_(body);
        case 'posVoid': return posVoid_(body);
        case 'posDaySummary': return posDaySummary_(body);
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

// 蝦皮各賣場的價格：「貨號對應選項」裡 商品選項貨號＝這個品號 的每一列。
let _shopeeCol_ = null;
function shopeeColumns_(sh){
  if(_shopeeCol_) return _shopeeCol_;
  const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function(x){ return String(x || '').trim(); });
  const col = {};
  ['賣場名稱','商品名稱','商品規格名稱','商品選項貨號','價格'].forEach(function(h){ col[h] = header.indexOf(h) + 1; });
  if(!col['商品選項貨號'] || !col['價格']) throw new Error('蝦皮價格表欄位跟預期不符（缺 商品選項貨號／價格）');
  return (_shopeeCol_ = col);
}
function shopeePrices_(sku){
  const sh = openById_(SHOPEE_SOURCE_ID).getSheetByName(SHOPEE_TAB);
  if(!sh) throw new Error('找不到蝦皮價格表「' + SHOPEE_TAB + '」分頁');
  const col = shopeeColumns_(sh);
  const last = sh.getLastRow();
  if(last < 2) return [];
  const cells = sh.getRange(2, col['商品選項貨號'], last - 1, 1).createTextFinder(sku).matchEntireCell(true).findAll();
  const width = Math.max(col['賣場名稱'], col['商品名稱'], col['商品規格名稱'], col['商品選項貨號'], col['價格']);
  const out = [], seenShop = {};
  cells.slice(0, 20).forEach(function(c){
    const v = sh.getRange(c.getRow(), 1, 1, width).getValues()[0];
    const get = function(h){ return col[h] ? v[col[h] - 1] : ''; };
    if(String(get('商品選項貨號') || '').trim() !== sku) return;
    const p = normPrice_(get('價格'));
    if(p === '' || !(Number(p) > 0)) return;
    const shop = String(get('賣場名稱') || '').trim();
    if(seenShop[shop]) return;   // 同賣場重複上架只取第一筆
    seenShop[shop] = 1;
    out.push({shop: shop, price: Number(p), itemName: String(get('商品名稱') || '').trim(),
              specName: String(get('商品規格名稱') || '').trim()});
  });
  return out;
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

// 蝦皮價格表的「資料更新時間」＝檔案最後修改時間（每週匯入時會變）
function shopeeUpdatedAt_(){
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
    const c = String(x || '').trim();
    if(c && !seen[c] && c.length <= 64){ seen[c] = 1; list.push(c); }
  });
  if(!list.length) return {ok: false, error: '請提供條碼或品號'};
  if(list.length > LOOKUP_MAX) return {ok: false, error: '一次最多查 ' + LOOKUP_MAX + ' 個'};

  const skuOf = resolveCodes_(list);
  const cache = CacheService.getScriptCache();
  const ikey = function(s){ return 'item2_' + (withImage ? 'i_' : '') + s; };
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
    const pick = pickShopee_(x.shopee);
    if(pick){
      x.found = true;
      x.price = pick.price; x.priceSource = 'shopee'; x.shop = pick.shop;
      if(!x.name) x.name = pick.itemName;
      if(!x.spec) x.spec = pick.specName;
    }else{
      x.price = x.erpPrice; x.priceSource = x.erpPrice === null ? '' : 'erp'; x.shop = '';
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

// 收銀台：蝦皮價（各賣場）＋ERP 價都給，畫面上標出跟 COSMOS 不一樣、要改價的品項。
function posLookup_(body){
  return lookupCore_((body && body.codes) || [], false);
}

// 顧客自助查價（公開頁面）：只回品名、規格、售價、圖。沒有庫存、儲位、成本、賣場資訊。
function publicPriceLookup_(body){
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
  // 整單層級的欄位（折扣／應收／備註）只寫第一列，加總才不會重複算
  const rows = lines.map(function(l, i){
    const first = i === 0;
    return [receiptNo, now, cashier, l.sku, l.name, l.spec, l.qty, l.source, l.shopee, l.erp, l.unit, l.lineTotal,
            first ? discount : '', first ? total : '', '正常', first ? note : '', device];
  });
  const start = sh.getLastRow() + 1;
  sh.getRange(start, COL['品號'], rows.length, 1).setNumberFormat('@');   // 純數字品號不能被吃掉前導零
  sh.getRange(start, 1, rows.length, SALES_HEADER.length).setValues(rows);
  return {ok: true, receiptNo: receiptNo, time: now, subtotal: subtotal, discount: discount,
          total: total};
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
                            total: 0, discount: 0,
                            qty: 0, voided: false, items: []};
        order.push(no);
      }
      if(g(v, '整單應收') !== '') r.total = Number(g(v, '整單應收')) || 0;
      if(g(v, '整單折扣') !== '') r.discount = Number(g(v, '整單折扣')) || 0;
      if(String(g(v, '狀態')) === '作廢') r.voided = true;
      r.qty += Number(g(v, '數量')) || 0;
      r.items.push({sku: String(g(v, '品號') || ''), name: String(g(v, '品名') || ''),
                    qty: Number(g(v, '數量')) || 0, unitPrice: Number(g(v, '成交單價')) || 0});
    });
  }
  let total = 0, count = 0, voidCount = 0, qty = 0;
  order.forEach(function(no){
    const r = receipts[no];
    if(r.voided){ voidCount++; return; }
    count++; total += r.total; qty += r.qty;
  });
  return {ok: true, date: day, count: count, voidCount: voidCount, qty: qty, total: round2_(total),
          receipts: order.map(function(no){ return receipts[no]; }).reverse()};
}

// 第一次部署後在編輯器執行一次：確認讀得到三個來源、建好銷售紀錄分頁。
function setupCheck(){
  const lines = ['文山前台POS 環境檢查　' + POS_BACKEND_VERSION];
  try{ const sh = openById_(ERP_SOURCE_ID).getSheetByName(ERP_TAB);
       lines.push('ERP「' + ERP_TAB + '」：' + (sh ? sh.getLastRow() + ' 列' : '找不到分頁')); }
  catch(err){ lines.push('ERP 打不開：' + err); }
  try{ const sh = openById_(SHOPEE_SOURCE_ID).getSheetByName(SHOPEE_TAB);
       lines.push('蝦皮價格表「' + SHOPEE_TAB + '」：' + (sh ? sh.getLastRow() + ' 列，更新於 ' + shopeeUpdatedAt_() : '找不到分頁')); }
  catch(err){ lines.push('蝦皮價格表打不開：' + err); }
  try{ const ship = openById_(SHIP_BACKEND_ID);
       [TAB_BARCODE, TAB_BARCODE_PATCH, TAB_NAME_PATCH, TAB_IMAGE].forEach(function(t){
         const sh = ship.getSheetByName(t); lines.push('出貨後端「' + t + '」：' + (sh ? sh.getLastRow() + ' 列' : '沒有（可以沒有）'));
       }); }
  catch(err){ lines.push('出貨系統後端打不開：' + err); }
  salesSheet_();
  lines.push('「' + SHEET_SALES + '」分頁：OK');
  Logger.log(lines.join('\n'));
  return lines.join('\n');
}
