/**
 * 文山出貨確認系統 —— 共用後端（部署為 Web App）
 *
 * 用途：讓多人、多台裝置同時使用同一份「待出貨清單／出貨紀錄／人員名單」，
 * 而不是各自存在自己瀏覽器的 localStorage 裡看不到彼此。
 *
 * 部署目標：獨立的專用試算表「文山出貨確認系統-後端」——
 * https://docs.google.com/spreadsheets/d/1ogk_YvgJvFhjlnlF0QFiy1LaNMd89Qoe49slswk7Ubs
 * 跟使用者的共用業務試算表「文山核對 工作區」（1vCCJS...，放文山出貨V2/出貨核對A/B/國際碼等
 * 原始工作表，使用者交代不可修改）完全分開，避免互相干擾。
 *
 * 部署步驟：
 * 1. 開啟上面那份試算表 → 擴充功能 → Apps Script，把這個檔案的內容整個貼進去（取代預設的 Code.gs）。
 * 2. 上方選單「部署」→「新增部署作業」→ 類型選「網頁應用程式」。
 *    - 執行身份：我（你自己的帳號）
 *    - 誰可以存取：任何人
 * 3. 部署後會得到一個網址（.../exec），把這個網址貼到系統的「設定」頁「後端 Web App 網址」欄位。
 * 4. 之後每次改這個腳本，記得「管理部署作業」→ 編輯 → 部署新版本，網址才會套用最新程式碼。
 */

// 每次改完這個檔案要重新部署時，把這個版本號也順手改一下（例如日期+序號）。
// 部署後直接用瀏覽器打開 .../exec 網址，檢查回傳JSON裡的 "version" 是不是這個數字，
// 就能確認 Apps Script 編輯器裡真的是最新內容、部署也真的套用了最新版本，不用再用其他方式猜。
const BACKEND_VERSION = '2026-12-24.258';

// 開外部試算表（SpreadsheetApp.openById）實測要350-570ms，同一次執行裡如果重複開
// 同一份試算表（例如查儲位時「文山地圖」被開了一次，找不到又在 cacheInfoFor_ 裡
// 重開一次），就是白付第二次的開檔成本。這裡不是CacheService那種跨次呼叫快取——
// _ssMemo_ 只是一個模組層級的物件，Apps Script 每次執行(doGet/doPost)都是全新的
// 全域作用域，不會殘留到下一次呼叫，所以在「同一次執行內」重複用同一個Spreadsheet
// 物件是安全的，不會有資料過期的問題（實際的儲存格資料還是即時從API讀，跟什麼時候
// openById無關）。全部 SpreadsheetApp.openById(...) 呼叫都改用這個。
const _ssMemo_ = {};
function openSheetMemo_(id){
  if(!_ssMemo_[id]) _ssMemo_[id] = SpreadsheetApp.openById(id);
  return _ssMemo_[id];
}

// 分頁標籤跟欄位標題都用繁體中文，方便直接打開試算表看。內部程式邏輯（讀寫用的key）
// 還是用英文代碼，兩者分開靠 HEADER_LABELS 對應，不用整份程式碼牽動風險太大的改法。
const SHEET_ORDERS = '訂單';
const SHEET_LOG = '出貨紀錄';
const SHEET_STAFF = '人員';
const SHEET_SYSLOG = '系統紀錄';

// 舊分頁名稱（英文版）：第一次執行如果找不到中文分頁、但找得到對應的舊英文分頁，
// 會自動把舊分頁改名成新的中文名稱，資料原封不動保留，不用手動搬。
const LEGACY_SHEET_NAMES = { '訂單':'Orders', '出貨紀錄':'Log', '人員':'Staff' };

// manualClose（人工結案）加在最後面（不是插進中間），既有資料列不會位移，不用跑migration。
// 這一欄是給主管直接在試算表裡用下拉選單處理「不是由文山實際掃描出貨」的訂單用的：
// 別的門市／倉庫已經出掉的、缺貨取消的、整張取消的，選一個結案原因，APP待出貨清單就不會再顯示，
// 但資料列本身留著（有紀錄可追），不是直接把訂單刪掉。
// logisticsConfirmed／logisticsTime 一樣加在最後面，既有資料列不會位移，不用跑migration。
// 這兩欄記的是「包裝完成之後，有沒有真的被掃進物流籃」——來源是人員本來就在用的
// 「統計V2」分頁（他們在那裡掃訂單號確認上籃），我們只讀不寫。
// pickedJson：這張訂單「哪些品號已經揀好了」，存成 {"品號":{"by":"工號","at":"時間"}} 的JSON。
// 放在訂單列上而不是另開一張表，是為了讓 getState 不用多讀一張表——揀貨畫面要能秒開，
// 而 getState 本來就已經要讀「訂單」分頁了。稽核用的逐筆紀錄另外寫「揀貨紀錄」分頁。
// itemsOverrideJson 是「訂單修改」分頁存下來的修改指令（缺貨不出／改數量／換貨號／加品項）。
// 為什麼要另外存一欄，而不是直接改 itemsJson：訂單每次同步都會從來源整列重寫，
// 直接改品項的話下一次同步（一天4次＋隨時手動）就被蓋回去，改了等於沒改。
// 存成「指令」而不是「改完的結果」，來源之後又變動（客服改了數量）也還套得上去。
const ORDERS_HEADER = ['orderNo','store','date','itemsJson','skuSummary','nameSummary','status','claimedBy','claimedAt','updatedAt','shipMethod','routingStatus','manualClose','logisticsConfirmed','logisticsTime','pickedJson','specialNote','itemsOverrideJson','pickDoneAt','pickDoneBy',
  // 一張訂單的時間軸。分散在各處的時間（揀貨紀錄、出貨紀錄）算得出來，但出貨紀錄每晚清空、
  // 揀貨紀錄要掃全表，KPI 每天都得重算一次很吃力，而且過了那天就再也回不去。
  // 把里程碑固定在訂單自己身上，之後不管算哪一段（進單→揀貨→出貨→進籃）都只讀這一張表。
  'createdAt','pickStartAt','shipStartAt','shipDoneAt'];
const SHEET_PICKLOG = '揀貨紀錄';
// APP 的兩個入口。正式網頁版（GitHub Pages）是倉庫裝置在用的；
// Drive 那份是同一支 index.html 的副本，網路連不到 GitHub 時的備援。
// 集中放在這裡，儀表板上的連結跟以後任何要顯示網址的地方都引用這兩個常數，
// 不要各自寫死一份——網址改掉時會漏改。
const APP_WEB_URL = 'https://arenes4127-dotcom.github.io/wenshan-shipping-confirm/';
const APP_DRIVE_FOLDER_ID = '1quwo_65K5YQMZtuLD-vkheg-g97kYond';
const APP_DRIVE_URL = 'https://drive.google.com/drive/folders/' + APP_DRIVE_FOLDER_ID;
// kind：文山／調撥。同樣是「打勾」，在文山貨架上揀到、跟等別的門店把貨送來，
// 是兩種完全不同的作業，效率也要分開看——沒有這一欄就只知道「今天打了幾個勾」。
// result/differenceDetails 只填在「揀貨完成」那一列，跟出貨紀錄同一個做法：
// 逐件的動作列不需要重複整張單的結論，填了反而看不出哪一列才是結案。
const PICKLOG_HEADER = ['logTime','orderNo','sku','baseName','location','qty','pickerId','pickerName','action','kind','result','differenceDetails'];
// 人工結案的三個選項，同時用在試算表的下拉選單驗證跟程式判斷，兩邊共用同一份定義不會不同步
const MANUAL_CLOSE_OPTIONS = ['出貨完成', '缺貨取消', '取消訂單'];
// 出貨紀錄改成「一列一品項」格式（品號一格一個，不再是itemsJson整包塞一欄+貨號/品名頓號串起來），
// 這樣原本另外開的「出貨紀錄明細」分頁就不需要了，兩個分頁合併成這一個。
// 同一次出貨如果有N個品項，出貨紀錄就會連續寫N列，訂單層級欄位（運單編號/包貨人員/完成時間等）每列都重複顯示。
// （原本另外開過一欄「verifyStatus」/「核對狀態」，後來依需求併回「核對結果」欄位本身，欄位已移除；
// 「無條碼手動核對明細」欄位也是同樣道理，後來依需求併回「差異明細」欄位，改成依貨號分別記錄。）
// hadNoBarcodeConfirm 原本放在最後面，2026-08-06再依需求移到differenceDetails前面——這是欄位中間插入
// （不是純append），既有資料列會跟著位移，需要跑一次migrateLogColumnReorder2_()把舊資料重新對齊。
const LOG_HEADER = ['store','orderNo','orderDate','waybill','shipMethod','sku','baseName','spec','qty','scanned','staffId','staffName','startTime','time','hadIssue','hadManualEdit','importedExternal','requiredCount','scannedCount','routingStatus','checkResult','hadNoBarcodeConfirm','differenceDetails','note'];
const STAFF_HEADER = ['id','name'];
// 系統自動處理掉的事情（目前只有「認領逾時自動釋放」）記在這裡，才不會無聲無息發生。
// 之後想看「是不是常常掉單、都是哪些人員/哪個時段」直接翻這個分頁就知道。
const SYSLOG_HEADER = ['logTime','event','orderNo','claimedBy','detail'];

// 內部欄位代碼 → 試算表裡實際顯示的繁體中文標題
const HEADER_LABELS = {
  orderNo:'訂單號', store:'賣場', date:'日期', itemsJson:'品項資料(JSON)',
  skuSummary:'貨號', nameSummary:'品名', status:'狀態',
  claimedBy:'認領人', claimedAt:'認領時間', updatedAt:'更新時間',
  orderDate:'訂單日期', waybill:'運單編號', staffId:'包貨人員工號', staffName:'包貨人員姓名',
  time:'完成時間', hadIssue:'曾觸發警示', hadManualEdit:'曾手動修改數量', importedExternal:'外部匯入',
  shipMethod:'寄送方式', note:'備註', stockCount:'庫存數量', id:'工號', name:'姓名',
  // 門市盤點。刻意不重用 store/staffId/qty 這些已經有別的語意的 key，
  // 撞名之後標題會在別的分頁上變成錯的字。
  sessionId:'場次編號', countStore:'門市', counterId:'盤點人工號', counterName:'盤點人姓名',
  startedAt:'開始時間', endedAt:'結束時間', countStatus:'狀態',
  countScannedQty:'掃描件數', countItemCount:'品項數', countDiffCount:'差異品項數',
  firstDetailRow:'明細起始列', countScanned:'實盤數', countExpected:'庫存表數量',
  countDiff:'差異', countResult:'核對結果',
  firstScanAt:'首次掃描', lastScanAt:'最後掃描', otherStock:'其他據點庫存',
  requiredCount:'需求件數', scannedCount:'掃描件數', routingStatus:'訂單狀態', checkResult:'核對結果',
  differenceDetails:'差異明細', startTime:'確認訂單開始時間',
  baseName:'品名', spec:'規格', sku:'品號', qty:'數量', scanned:'已掃數量',
  // 價格異動紀錄。貨號用另一個 key：sku 在別的分頁已經翻成「品號」，這張表使用者要的是「貨號」。
  labelSku:'貨號', addedBy:'加入人', addedAt:'加入時間',
  priceSku:'貨號', srcVersion:'來源版本', listPrice:'定價', specialPrice:'特惠價', priceDate:'日期', lastSeenAt:'最後更新時間',
  oldListPrice:'原始定價', oldSpecialPrice:'原始特惠價', newListPrice:'現行定價', newSpecialPrice:'現行特惠價',
  hadNoBarcodeConfirm:'曾無條碼手動核對', manualClose:'人工結案',
  logTime:'時間', event:'事件', detail:'說明',
  logisticsConfirmed:'確認物流', logisticsTime:'物流確認時間',
  pickedJson:'已揀品項(JSON)', specialNote:'特殊註記', pickerId:'揀貨人工號', pickerName:'揀貨人姓名', location:'儲位', action:'動作', kind:'類型', result:'揀貨結果',
  itemsOverrideJson:'品項修改(JSON)',
  pickDoneAt:'揀貨完成時間', pickDoneBy:'揀貨完成人',
  createdAt:'進單時間', pickStartAt:'開始揀貨時間', shipStartAt:'開始掃描時間', shipDoneAt:'出貨完成時間',
  // 調撥驗收
  batchId:'調撥批次', unit:'單位', reason:'原因', price:'零售價', priceTotal:'零售合計',
  extraNote:'其他欄位備註', scannedQty:'已掃數量', importedAt:'匯入時間', importedBy:'匯入人員',
  doneAt:'完成時間', checkerId:'驗收人員工號', checkerName:'驗收人員姓名',
  // 儲位異動
  fromLocation:'原儲位', toLocation:'新儲位', writeBack:'回寫結果', mode:'異動模式',
  moverId:'異動人員工號', moverName:'異動人員姓名'
};

function doGet(e){
  // ?lean=1 給背景輪詢用：只要訂單，不要出貨紀錄。
  // 舊版前端不帶這個參數，拿到的還是完整回應，所以前後端誰先上線都不會壞。
  const lean = !!(e && e.parameter && e.parameter.lean);
  // ?shared=1：背景輪詢、切分頁這種「晚幾秒沒關係」的，可以共用別台 10 秒內剛讀好的（見 getStateShared_）
  if(lean && e.parameter.shared) return getStateShared_();
  return respond(getState({lean: lean}));
}

// ---------------- 訂單資料多台共用（2026-12-24） ----------------
// 每台裝置每 20 秒背景刷新一次、切分頁也刷新，每一次後端都要整張讀訂單表（1,400 多列、含品項 JSON）。
// 12/24 早上現場截圖：一次 10～35 秒。幾台同時讀，後端更慢，寫入也跟著排隊。
// 改成：前端標明「可以共用」的請求（背景輪詢、切分頁、開啟時），10 秒內有別台剛讀好的就直接給同一份，不再讀表。
// 寫完要拉權威資料、本機查無補抓、按重新整理的不帶 shared，照舊每次都讀。
// 晚 10 秒的資料不會蓋掉自己剛做的事：前端本來就有本機覆蓋（剛點的揀貨、還沒送到的出貨），
// 而且請求本來就要好幾秒才回來，原本拿到的資料也是「幾秒前」的。
// 存法：整份 JSON 壓縮成 gzip → base64，切成 95KB 一片（快取一格上限 100KB）；
// 每一份用自己的編號當 key 的一部分，讀的人不會拿到兩份拼在一起的。
const STATE_SHARE_TTL_MS = 10000;
const STATE_SHARE_META_KEY = 'stateShareMetaV1';
const STATE_SHARE_PIECE = 95000;
const STATE_SHARE_MAX_PIECES = 8;
function stateShareRead_(){
  try{
    const cache = CacheService.getScriptCache();
    const metaRaw = cache.get(STATE_SHARE_META_KEY);
    if(!metaRaw) return null;
    const m = JSON.parse(metaRaw);
    if(!m || !(Date.now() - Number(m.t) < STATE_SHARE_TTL_MS) || BACKEND_VERSION !== m.v) return null;
    const keys = [];
    for(let i = 0; i < m.n; i++) keys.push('stateShareV1_' + m.g + '_' + i);
    const vals = cache.getAll(keys);
    if(keys.some(function(k){ return typeof vals[k] !== 'string'; })) return null;
    const bytes = Utilities.base64Decode(keys.map(function(k){ return vals[k]; }).join(''));
    const json = Utilities.ungzip(Utilities.newBlob(bytes, 'application/x-gzip')).getDataAsString('UTF-8');
    if(json.length !== m.len) return null;   // 對不上長度就當沒中，照舊讀表
    return json;
  }catch(err){ return null; }
}
function stateShareWrite_(json){
  try{
    const gz = Utilities.gzip(Utilities.newBlob(json, 'application/json'));
    const b64 = Utilities.base64Encode(gz.getBytes());
    const n = Math.ceil(b64.length / STATE_SHARE_PIECE);
    if(n > STATE_SHARE_MAX_PIECES) return false;   // 太大就不共用，照舊每次讀
    const g = String(Date.now()) + Math.random().toString(36).slice(2, 6);
    const put = {};
    for(let i = 0; i < n; i++) put['stateShareV1_' + g + '_' + i] = b64.slice(i * STATE_SHARE_PIECE, (i + 1) * STATE_SHARE_PIECE);
    const cache = CacheService.getScriptCache();
    cache.putAll(put, 60);   // 片段先放、說明最後放：讀的人看到說明時片段一定都在
    cache.put(STATE_SHARE_META_KEY, JSON.stringify({t: Date.now(), g: g, n: n, len: json.length, v: BACKEND_VERSION}), 60);
    return true;
  }catch(err){ return false; }
}
function getStateShared_(){
  const hit = stateShareRead_();
  if(hit) return ContentService.createTextOutput(hit).setMimeType(ContentService.MimeType.JSON);
  const json = JSON.stringify(getState({lean: true}));
  stateShareWrite_(json);
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

// 多人同步時，這些動作只讀不寫（不動文山地圖／訂單／出貨紀錄等共用表格，
// 頂多寫CacheService——那是Google自己管理的服務，本來就設計成給並發存取，
// 不需要跟其他人搶同一把鎖）。原本全部動作共用一把全域鎖，代表一個人查詢
// 慢就會卡住別人的寫入、甚至卡住其他人的查詢——查詢售價效能優化那次事故
// 就是因為這樣，一個慢查詢直接讓整個系統看起來斷線。這些動作跳過鎖，
// 讓查詢彼此、以及查詢跟寫入都能並行，不用排隊等同一把鎖。
const NO_LOCK_ACTIONS = {
  lookupLocation: 1, lookupLocations: 1, getLocationVocab: 1, findSiblingSkus: 1,
  listLocationContents: 1, getShopeePriceInfo: 1, getTransferPending: 1, __versioncheck__: 1,
  getCountSession: 1, listCountSessions: 1, searchLocations: 1, getBarcodePatch: 1,
  getLabelInfo: 1, getLabelQueue: 1, shopeeImportPreview: 1,
  shopeeImport: 1,   // 不拿全域鎖：自己用「進行中」標記（見 shopeeImportLocked_）
  // 改儲位只寫文山地圖（另一個檔）＋自己的異動紀錄，改拿文山地圖專用鎖（locWithLock_），不佔全域寫入鎖。
  // 2026-12-14～16：改儲位每次佔全域鎖 12～52 秒，揀貨、認領、出貨、調撥掃描在後面排隊 → 「系統忙碌」、連線失敗。
  changeLocation: 1, changeLocationBatch: 1,
  // 連線失敗回報只排隊（見 logQueuePush_），不寫試算表。12/24 它在全域鎖裡排隊、一次佔 4～24 秒。
  logNetFailures: 1
};

// ---------------- 寫入鎖 ----------------
// 原本鎖只在 doPost 取得，排程觸發器（autoSyncOrders_ / hourlySync_ 等）直接呼叫
// 業務函式，完全不經過它。實際後果不是慢，是 lost update：
//
//   09:00  autoSyncOrders_ → mergeOrders()  讀整張訂單表 → 逐列寫回
//   09:00  某人按「完成出貨」               寫同一列的 status / 時間軸
//
// 兩邊同時讀-改-寫同一列，後寫的蓋掉先寫的，出貨狀態可能被同步洗回「待出貨」。
// 這種錯誤不會有任何錯誤訊息，只會變成偶發的「明明出貨了怎麼又在待出貨清單」。
// 09:00/09:15/14:05/14:15 正好都是倉庫尖峰時段。
//
// 改法：把鎖下沉，排程進入點自己包一層，跟 doPost 搶同一把 script lock。
//
// ⚠️ 可重入問題：doPost 已經持有鎖時又呼叫被包起來的函式（例如用 runOneTimeSetup
// 手動觸發 autoSyncOrders_），同一次執行再 getScriptLock() 一次並等待會把自己卡死
// ——Apps Script 的 Lock 不是可重入的。用模組層級旗標擋掉。
// 旗標放模組層級是安全的：Apps Script 每次執行都是全新的全域作用域
// （跟 _ssMemo_ / _headerOk_ 同樣道理），不會殘留到下一次請求。
let _scriptLockHeld_ = false;
// 放鎖之後才做的事（見 runAfterLock_）
let _afterLockTasks_ = [];
// 鎖裡的工作可以在這裡留一句「我的時間花在哪幾段」，withScriptLock_ 只有在真的慢的時候
// 才會把它跟著寫進「系統紀錄」。平常不產生任何成本。
let _lockNote_ = '';
const SCRIPT_LOCK_WAIT_MS = 10000;
// 現場按下去的動作（doPost）等久一點也比直接失敗好。
//
// 11/02 11:39:37→:48 這 11 秒內 S06 的「完成出貨」連續 5 次搶不到鎖，每次都是
// 10 秒逾時。使用者看到的是五次錯誤，實際上他只要能排進去等一下就過了。
// 寫入逾時是 40 秒（POST_TIMEOUT_MS），所以等 25 秒還有餘裕把事情做完。
//
// 排程維持 10 秒：它們每 15~60 分鐘跑一次，搶不到就跳過這一輪，
// 下一輪會補上，沒必要為了排程把現場的人擋在門外。
const USER_LOCK_WAIT_MS = 25000;

// 佔用或等待超過這個時間就記一筆到「系統紀錄」。
//
// 為什麼要記：11/06 15:37 與 11/09 13:41 現場還是有人「完成出貨」等不到鎖——
// 而那時候使用者端已經是等 25 秒才放棄（.207）。等於有東西佔著鎖超過 25 秒。
// 嫌疑最大的是 hourlySync_：它在同一把鎖裡做四件事（syncNativeOrderSheet_、
// syncLogisticsConfirm_、closeBasketConfirmedPending_、syncSpecialNotes_），
// 每件都要讀外部表。但這題我已經猜錯三次了，不再憑嫌疑動手，先量出來。
const LOCK_SLOW_MS = 8000;

// 排一件「放鎖之後才做」的事。現在沒拿著鎖就直接做。
//
// 為什麼需要：調撥驗收每送一批掃描，就順便把資料鏡射到「文山出貨 工作區」（開外部
// 試算表、讀整張驗收紀錄、寫上千格），每 8 秒一次，而且是在寫入鎖裡做。驗收時每
// 1.2 秒送一批，等於一路都佔著鎖；人一轉去出貨，「完成出貨」就得排在它後面——
// 現場說的「驗收完調撥接著出貨會明顯延遲」。
// 鏡射寫的是另一份試算表，跟我們自己的表沒有搶寫的問題，不需要擋住別人。
// 文山地圖專用鎖（2026-12-16）：改儲位、每日補列、最近儲位異動的背景寫入彼此排隊，
// 但不擋揀貨／出貨／調撥（那些拿的是全域鎖 withScriptLock_）。用的是後端試算表的文件鎖，跟全域鎖是不同的兩把。
// 拿鎖的順序固定「全域 → 文山地圖」（每日補列在全域鎖裡再拿這把）；改儲位只拿這把、裡面不會再拿全域鎖，所以不會互卡。
// 等不到時的訊息格式跟全域鎖一樣（「等不到寫入鎖：doPost:…」）：鎖是在動作開始前拿的，APP 可以放心自動重送。
let _locLockHeld_ = false;
function locWithLock_(label, fn, waitMs){
  if(_locLockHeld_) return fn();
  const lock = LockService.getDocumentLock();
  const t0 = Date.now();
  if(!lock || !lock.tryLock(waitMs == null ? SCRIPT_LOCK_WAIT_MS : waitMs)){
    throw new Error('系統忙碌中，請稍候再試（等不到寫入鎖：' + label + '）');
  }
  const waited = Date.now() - t0, held0 = Date.now();
  _locLockHeld_ = true;
  try{ return fn(); }
  finally{
    try{ SpreadsheetApp.flush(); }catch(e){}
    _locLockHeld_ = false;
    try{ lock.releaseLock(); }catch(e){}
    const held = Date.now() - held0;
    if(held >= LOCK_SLOW_MS || waited >= LOCK_SLOW_MS){
      try{ appendSysLog_('儲位鎖佔用過久', '', '', label + '　佔用 ' + held + 'ms　等待 ' + waited + 'ms（不影響揀貨／出貨）'); }catch(e){}
    }
  }
}

function runAfterLock_(fn){
  if(_scriptLockHeld_){ _afterLockTasks_.push(fn); return; }
  try{ fn(); }catch(err){}
}

function withScriptLock_(label, fn, waitMs){
  if(_scriptLockHeld_) return fn();          // 本次執行已經持有，直接跑
  const lock = LockService.getScriptLock();
  // 用 tryLock（回傳布林）而不是 waitLock（丟例外），才能給出看得懂的訊息。
  // 原本 waitLock 寫在 try 外面，逾時會丟出未攔截的例外 → Web App 回傳 HTML 錯誤頁
  // 而不是 JSON → 前端 res.json() 解析失敗，使用者看到的是莫名其妙的訊息。
  const _lockT0_ = Date.now();
  if(!lock.tryLock(waitMs == null ? SCRIPT_LOCK_WAIT_MS : waitMs)){
    throw new Error('系統忙碌中，請稍候再試（等不到寫入鎖：' + label + '）');
  }
  const waitedMs = Date.now() - _lockT0_;
  _scriptLockHeld_ = true;
  const heldFrom = Date.now();
  try{
    return fn();
  }finally{
    // 放鎖之前先把還沒送出去的寫入真的寫進試算表。
    // Apps Script 的寫入會先攢著、等到下一次讀取或執行結束才送出。不先 flush 的話，
    // 鎖放掉的那一刻「出貨紀錄」的新列可能還沒落地，下一個拿到鎖的人去問「最後一列是哪一列」
    // 會拿到同一個位置，兩筆出貨紀錄寫在同一列，後寫的蓋掉先寫的。
    // 這段時間本來就要花（執行結束時也會送），只是從鎖外搬進鎖內，使用者等的總時間不變。
    try{ SpreadsheetApp.flush(); }catch(err){ /* flush 失敗不能蓋掉原本的回傳值或例外 */ }
    const heldMs = Date.now() - heldFrom;
    _scriptLockHeld_ = false;
    try{ lock.releaseLock(); }catch(err){ /* 釋放失敗不能蓋掉原本的回傳值或例外 */ }
    // 一定要「釋放之後」才寫紀錄——佔著鎖去寫 log 等於把要量的問題弄得更嚴重。
    // 只有真的慢才寫，平常這段是零成本。寫失敗完全忽略：診斷不能影響現場作業。
    if(heldMs >= LOCK_SLOW_MS || waitedMs >= LOCK_SLOW_MS){
      try{
        appendSysLog_('鎖佔用過久', '', '',
          label + '　佔用 ' + heldMs + 'ms　等待 ' + waitedMs + 'ms'
          + (_lockNote_ ? '　｜' + _lockNote_ : ''));
      }catch(err){ /* 診斷寫不進去就算了 */ }
    }
    _lockNote_ = '';   // 同一次執行可能拿好幾次鎖（排程），上一段的說明不能掛到下一段
    // 鎖已經放掉了，別人可以進來了——這時候才做那些「要做、但不需要佔著鎖做」的事。
    const tasks = _afterLockTasks_; _afterLockTasks_ = [];
    tasks.forEach(function(fn){ try{ fn(); }catch(err){ /* 鎖外的附帶工作失敗不影響主結果 */ } });
  }
}

function doPost(e){
  const body = JSON.parse(e.postData.contents);
  const needsLock = !NO_LOCK_ACTIONS[body.action];
  try{
    const run = function(){
    let result;
    switch(body.action){
      case 'mergeOrders': result = mergeOrders(body.orders || {}); break;
      case 'claimOrder': result = claimOrder(body.orderNo, body.staffId, body.staffName); break;
      case 'releaseOrder': result = releaseOrder(body.orderNo); break;
      case 'finalizeShipment': result = finalizeShipment(body.entry); break;
      case 'importShippedBatch': result = importShippedBatch(body.entries || []); break;
      case 'setStaffList': result = setStaffList(body.staff || []); break;
      case 'runOneTimeSetup': result = runOneTimeSetup(body.name, body.arg); break;
      case 'uploadFileToDrive': result = uploadFileToDrive(body.folderId, body.fileName, body.content, body.mimeType); break;
      case 'logNetFailures': result = logNetFailures(body.entries || []); break;
      case 'markPickedBatch': result = markPickedBatch(body.ops || []); break;
      case 'markPickDone': result = markPickDone(body); break;
      case 'setPickHold': result = setPickHold(body); break;
      case 'logPickScanMiss': result = logPickScanMiss(body); break;
      case 'lookupLocation': result = lookupLocation(body); break;
      case 'changeLocation': result = locWithLock_('doPost:changeLocation', function(){ return changeLocation(body); }); break;
      case 'lookupLocations': result = lookupLocations(body); break;
      case 'changeLocationBatch': result = locWithLock_('doPost:changeLocationBatch', function(){ return changeLocationBatch(body); }); break;
      case 'getLocationVocab': result = getLocationVocab(body); break;
      case 'findSiblingSkus': result = findSiblingSkus(body); break;
      case 'searchLocations': result = searchLocations(body); break;
      case 'getBarcodePatch': result = getBarcodePatch(); break;
      case 'getLabelInfo': result = getLabelInfo(body); break;
      case 'getLabelQueue': result = getLabelQueue(); break;
      case 'labelQueueOps': result = labelQueueOps(body); break;
      case 'bindBarcode': result = bindBarcode(body); break;
      case 'listLocationContents': result = listLocationContents(body); break;
      case 'getShopeePriceInfo': result = getShopeePriceInfo_(body); break;
      case 'shopeeImportPreview': result = shopeeApplyFile_(body, true); break;
      case 'shopeeImport': result = shopeeImportLocked_(body); break;
      case 'getTransferPending': result = getTransferPending(); break;
      case 'scanTransferBatch': result = scanTransferBatch(body.ops || []); break;
      case 'closeTransferItem': result = closeTransferItem(body); break;
      case 'refreshProductImages': result = importProductImages_(); break;
      case 'startCountSession': result = startCountSession(body); break;
      case 'countScanBatch': result = countScanBatch(body); break;
      case 'setCountQty': result = setCountQty(body); break;
      case 'finishCountSession': result = finishCountSession(body); break;
      case 'getCountSession': result = getCountSession(body); break;
      case 'listCountSessions': result = listCountSessions(body); break;
      case 'recheckCountSession': result = recheckCountSession(body); break;
      case 'cancelCountSession': result = cancelCountSession(body); break;
      // 部署腳本用來確認「doPost 這條路徑」也真的更新到新版了。
      // 只看 doGet 回報的版本號不夠：兩邊的更新有時差，doGet 已經是新版但 doPost
      // 還在跑舊程式碼的情況實際發生過好幾次，結果就是部署完馬上執行一次性函式時
      // 用到舊邏輯，而且不會報錯，很難發現。
      case '__versioncheck__': result = {ok:true, version: BACKEND_VERSION}; break;
      default: result = {ok:false, error:'unknown action: '+body.action};
    }
    return respond(result);
    };
    // 只讀的動作跳過鎖（見 NO_LOCK_ACTIONS）；其餘跟排程搶同一把
    return needsLock ? withScriptLock_('doPost:' + body.action, run, USER_LOCK_WAIT_MS) : run();
  }catch(err){
    // 鎖等不到也會走到這裡，回傳正常的 JSON 讓前端顯示得出訊息
    return respond({ok:false, error: String(err)});
  }
}

function respond(obj){
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Apps Script編輯器裡「選取函式來執行」下拉選單偶爾會卡住/漏列某些函式（曾經實際發生過，
// 重新整理、重開分頁都沒用），這裡開一個白名單讓一次性設定/修復函式也能直接用API觸發，
// 不用完全依賴那個下拉選單。只有白名單內的名字可以被呼叫，不能任意呼叫檔案裡其他函式。
const ONE_TIME_SETUP_FUNCTIONS = {
  migrateLogToPerItemFormat_: () => migrateLogToPerItemFormat_(),
  migrateLogColumnReorder_: () => migrateLogColumnReorder_(),
  migrateLogColumnReorder2_: () => migrateLogColumnReorder2_(),
  migrateOrdersColumnShift: () => migrateOrdersColumnShift(),
  setupLogSheetColors: () => setupLogSheetColors(),
  deleteLegacyEmptySheets: () => deleteLegacyEmptySheets(),
  setupImportedMirrorSheets: () => setupImportedMirrorSheets(),
  rebuildOrderDetailSheet_: () => rebuildOrderDetailSheet_(),
  deleteTestOrders_: () => deleteTestOrders_(),
  fixRequiredScannedCountDisplay_: () => fixRequiredScannedCountDisplay_(),
  fixScannedCountCheckmark_: () => fixScannedCountCheckmark_(),
  fixMismatchResolutionNote_: () => fixMismatchResolutionNote_(),
  fixOverScanNote_: () => fixOverScanNote_(),
  autoSyncOrders_: () => autoSyncOrders_(),
  backupAndClearShippingLog_: () => backupAndClearShippingLog_(),
  installAutomationTriggers_: () => installAutomationTriggers_(),
  legacyPickPreview_: () => legacyPickSyncAll_(true),
  setupOrderManualCloseDropdown_: () => setupOrderManualCloseDropdown_(),
  setupOrderSheetColors: () => setupOrderSheetColors(),
  setupDashboardSheet_: () => setupDashboardSheet_(),
  debugReadDashboard_: () => debugReadDashboard_(),
  releaseStaleClaims_: () => releaseStaleClaims_(),
  syncNativeOrderSheet_: () => syncNativeOrderSheet_(),
  syncLogisticsConfirm_: () => syncLogisticsConfirm_(),
  syncSpecialNotes_: () => syncSpecialNotes_(),
  closeCancelledByNote_: () => closeCancelledByNote_(),
  testCancelByNote_: () => testCancelByNote_(),
  previewCancelledByNote_: () => previewCancelledByNote_(),
  batchCloseOtherWarehouseOrders_: () => batchCloseOtherWarehouseOrders_(),
  closeBasketConfirmedPending_: () => closeBasketConfirmedPending_(),
  batchCloseOrdersBefore_: (arg) => batchCloseOrdersBefore_(arg),
  setupAmendSheet_: () => setupAmendSheet_(),
  importProductImages_: () => importProductImages_(),
  testLocationChange_: () => testLocationChange_(),
  analyzeLocMapWorkbook_: () => analyzeLocMapWorkbook_(),
  analyzeTransferSheet_: () => analyzeSheetStructure_({id:'1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ', gid:1717252418}),
  analyzeTransferTemplate_: () => analyzeSheetStructure_({id:'1_nWAeLo5lmOZ-zsmqVWqM99dGB0t1bSL-ZMdkWT0Q68'}),
  previewMissingLocationRows_: () => previewMissingLocationRows_(),
  syncMissingLocationRowsDaily_: () => syncMissingLocationRowsDaily_(),
  listAutomationTriggers_: () => listAutomationTriggers_(),
  repairScientificSkus_: () => repairScientificSkus_({dryRun:false}),
  previewScientificSkus_: () => repairScientificSkus_({dryRun:true}),
  dedupeLocationRows_: () => dedupeLocationRows_({dryRun:false}),
  previewDedupeLocationRows_: () => dedupeLocationRows_({dryRun:true}),
  testNewItemCreate_: () => testNewItemCreate_(),
  markSystemSheetsWithNotes_: () => markSystemSheetsWithNotes_(),
  debugTransferStageA4A5_: () => debugTransferStageA4A5_(),
  setupTransferStageSheet_: () => setupTransferStageSheet_(),
  testTransferFlow_: () => testTransferFlow_(),
  timeScanTransferBatch12_: () => timeScanTransferBatch12_(),
  timeSingleTransferScan_: () => timeSingleTransferScan_(),
  timeOrderLookup_: () => timeOrderLookup_(),
  testBackupAuditSheets_: () => testBackupAuditSheets_(),
  debugTransferHeaders_: () => debugTransferHeaders_(),
  debugLocLogHeaders_: () => debugLocLogHeaders_(),
  verifyArchiveResult_: () => verifyArchiveResult_(),
  timeGetState_: () => timeGetState_(),
  timeLookupLocations_: (arg) => timeLookupLocations_(arg),
  releaseOrderClaimNow_: (arg) => releaseOrderClaimNow_(arg && arg.orderNo),
  debugShoeSkuPatterns_: () => debugShoeSkuPatterns_(),
  debugTestRowSelection_: () => debugTestRowSelection_(),
  debugRecentLocAudit_: (arg) => debugRecentLocAudit_(arg),
  debugSampleSpecRows_: () => debugSampleSpecRows_(),
  debugCrossShopSkuCollisions_: () => debugCrossShopSkuCollisions_(),
  debugErpSourceHeader_: () => debugErpSourceHeader_(),
  odmCheckTarget_: () => odmCheckTarget_(),
  odmAppendRows_: (arg) => odmAppendRows_(arg && arg.rows),
  diagnoseArchiveBacklog_: () => diagnoseArchiveBacklog_(),
  diagnoseTriggers_: () => diagnoseTriggers_(),
  setupCountSheets_: () => setupCountSheets_(),
  setupCountDiffSheet_: () => setupCountDiffSheet_(),
  peekTransferStage_: () => peekTransferStage_(),
  mirrorTransferToWorkspace_: () => mirrorTransferToWorkspace_(),
  checkProductImageCoverage_: () => checkProductImageCoverage_(),
  testApplyItemOps_: () => testApplyItemOps_(),
  testAmendFlow_: () => testAmendFlow_(),
  testOnEditWiring_: () => testOnEditWiring_(),
  cleanupTestSysLogRows_: () => cleanupTestSysLogRows_(),
  testFlaggedSpill_: () => testFlaggedSpill_(),
  dailyMaintenance_: () => dailyMaintenance_(),
  findScriptProjects_: () => findScriptProjects_(),
  inspectSourceSpreadsheet_: (arg) => inspectSourceSpreadsheet_(arg),
  inspectSheetFormulas_: (arg) => inspectSheetFormulas_(arg),
  listFolder_: (arg) => listFolder_(arg),
  findSheetOwner_: (arg) => findSheetOwner_(arg),
  hourlySync_: () => hourlySync_(),
  testStaleClaimRelease_: () => testStaleClaimRelease_(),
  migrateOrderStatusToChinese_: () => migrateOrderStatusToChinese_(),
  archiveShippedOrders_: () => archiveShippedOrders_(),
  appendDailyStats_: () => appendDailyStats_(),
  setupKpiSheet_: () => setupKpiSheet_(),
  previewArchiveShippedOrders_: () => previewArchiveShippedOrders_(),
  fixCheckResultEmoji_: () => fixCheckResultEmoji_(),
  fixBooleanColumnEmoji_: () => fixBooleanColumnEmoji_(),
  mergeVerifyStatusIntoCheckResult_: () => mergeVerifyStatusIntoCheckResult_(),
  mergeNoBarcodeDetailIntoDifferenceDetails_: () => mergeNoBarcodeDetailIntoDifferenceDetails_(),
  fixNoteHadNoBarcodeConfirmShift_: () => fixNoteHadNoBarcodeConfirmShift_(),
  debugConditionalFormatRules_: () => debugConditionalFormatRules_(),
  authorizeDriveAccess_: () => authorizeDriveAccess_()
};
function runOneTimeSetup(name, arg){
  const fn = ONE_TIME_SETUP_FUNCTIONS[name];
  if(!fn) return {ok:false, error:'unknown setup function: '+name};
  const result = fn(arg);
  return {ok:true, ran:name, result: result===undefined ? null : result};
}

// Apps Script 編輯器上方的函式下拉選單「不會」列出結尾是底線的函式——Google 把 name_
// 當成 private 並刻意隱藏。我們的診斷函式全部叫 xxx_，所以在編輯器裡一個都選不到，
// 現場想自己跑一次診斷是辦不到的（實際卡住過：請人跑 diagnoseArchiveBacklog_，選單裡沒有）。
//
// 這支就是唯一的入口，名字刻意不帶底線，所以選單看得到。
// 用法：編輯器上方函式選單選「runDiagnostic」→ 按「執行」→ 看下方「執行記錄」。
// 不用改任何程式碼、不用傳參數。
//
// 裡面只放**唯讀**的診斷：不寫任何一格、不建測試列、不認領訂單。
// （這個專案有過「測掃描時不小心 claimOrder 認領了一張真實訂單」的紀錄，所以這條界線要守住。）
// 第三輪變因拆解。前兩輪的結果：
//   diagnoseDeleteRows        尾端刪 1 列                 → 成功
//   diagnoseArchiveDeleteSteps 尾端/中段/create()後 各刪 1 列 → 三個都成功
//   真正的歸檔                 8 次 deleteRows(列, ~50)      → lastRow 1453→1453，完全沒作用
//
// 剩下兩個從來沒被測到的差異：
//   (1) 一次刪 1 列 vs 一次刪 ~50 列（howMany 參數）
//   (2) 刪「同一次執行裡剛插進去的列」vs 刪「本來就在表上的列」
// 而且歸檔是連第一次呼叫都沒作用（lastRow 連 1 都沒掉），不是刪到一半停住。
//
// 這支全程只碰自己在表格最尾端造出來的列，不動任何真實訂單，也不改變真實資料的位置。
function diagnoseMultiRowDelete(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_ORDERS);
  const out = {試算表: ss.getName(), 分頁: sh ? sh.getName() : null};
  if(!sh){ out.結論 = '找不到「訂單」分頁'; Logger.log(JSON.stringify(out,null,2)); return JSON.stringify(out,null,2); }
  const N = 60;
  const mark = '__多列刪除測試_可刪除_' + new Date().getTime() + '__';

  function addRows(){
    const before = sh.getLastRow();
    sh.insertRowsAfter(before, N);
    const vals = [];
    for(let k = 0; k < N; k++) vals.push([mark + '_' + k]);
    sh.getRange(before + 1, 1, N, 1).setValues(vals);
    SpreadsheetApp.flush();
    return {start: before + 1, before: before, afterInsert: sh.getLastRow(),
            maxRows: sh.getMaxRows()};
  }
  function cleanup(start, before){
    // 刪不掉就把內容清掉，至少不要在訂單分頁留下一堆看起來像訂單的垃圾列
    if(sh.getLastRow() !== before){
      try{ sh.getRange(start, 1, sh.getLastRow() - start + 1, 1).clearContent(); SpreadsheetApp.flush(); }catch(e){}
      return '刪不掉，已清掉內容；表上會多出空列（不影響訂單資料，但 maxRows 會變大）';
    }
    return null;
  }

  // 測試一：一次刪掉 N 列（跟歸檔一樣的用法）
  try{
    const a = addRows();
    sh.deleteRows(a.start, N);
    SpreadsheetApp.flush();
    const after = sh.getLastRow();
    out['①一次刪' + N + '列'] = {原本: a.before, 插入後: a.afterInsert, 刪除後: after,
                                 應該少: N, 實際少: a.afterInsert - after, 刪得掉嗎: after === a.before};
    const c = cleanup(a.start, a.before); if(c) out['①善後'] = c;
  }catch(err){ out['①一次刪' + N + '列'] = '拋錯：' + err; }

  // 測試二：同樣 N 列，但一列一列刪（由下往上）
  try{
    const a = addRows();
    for(let r = a.start + N - 1; r >= a.start; r--) sh.deleteRows(r, 1);
    SpreadsheetApp.flush();
    const after = sh.getLastRow();
    out['②一列一列刪' + N + '次'] = {原本: a.before, 插入後: a.afterInsert, 刪除後: after,
                                      應該少: N, 實際少: a.afterInsert - after, 刪得掉嗎: after === a.before};
    const c = cleanup(a.start, a.before); if(c) out['②善後'] = c;
  }catch(err){ out['②一列一列刪' + N + '次'] = '拋錯：' + err; }

  // 測試三：先 flush 再「重新取得分頁 handle」才刪，排除 handle 狀態的影響
  try{
    const a = addRows();
    const sh2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
    sh2.deleteRows(a.start, N);
    SpreadsheetApp.flush();
    const after = sh2.getLastRow();
    out['③換新handle一次刪' + N + '列'] = {原本: a.before, 插入後: a.afterInsert, 刪除後: after,
                                           應該少: N, 實際少: a.afterInsert - after, 刪得掉嗎: after === a.before};
    const c = cleanup(a.start, a.before); if(c) out['③善後'] = c;
  }catch(err){ out['③換新handle一次刪' + N + '列'] = '拋錯：' + err; }

  const g = function(k){ const v = out[k]; return v && v.刪得掉嗎; };
  const one = g('①一次刪' + N + '列'), two = g('②一列一列刪' + N + '次'), three = g('③換新handle一次刪' + N + '列');
  out.結論 = (!one && two) ? '兇手找到了：一次刪多列（howMany>1）沒有作用，一列一列刪才有效。'
           : (one && two) ? '一次刪多列也正常。那差異不在 howMany，而在「刪的是本來就在表上的列」——下一步要往那邊查。'
           : (!one && !two) ? '連一列一列刪都失效了，跟前兩輪的結果矛盾，要重看整個執行環境。'
           : '結果混雜，看上面每一項的數字。';
  out.備註 = 'maxRows 目前 ' + sh.getMaxRows() + '、lastRow ' + sh.getLastRow();
  Logger.log(JSON.stringify(out, null, 2));
  return JSON.stringify(out, null, 2);
}

// 把「為什麼歸檔刪不動」的變因一個一個拆開測。
//
// 2026-10-14 量到的事實：deleteRows 對正確的試算表、正確的列號（314~720，已通過
// 訂單號驗證）呼叫 8 次，沒拋錯，lastRow 從 1453 到 1453，一列都沒少。
// 但 diagnoseDeleteRows 刪「最後一列」是成功的。兩者差在兩個地方：
//   (A) 中段的列 vs 最尾端的列
//   (B) 歸檔在刪列前做過 SpreadsheetApp.create() 建備份試算表
// 這支把兩個變因分開驗，全程只碰自己造出來的列。
//
// 唯一會動到真實資料位置的是步驟B：它會在中段插入一列（真實資料整體下移一列），
// 再把同一列刪掉（移回來）。萬一插得進去卻刪不掉，表上會留下一列空白——
// 那不會寫壞任何訂單（findOrderRow_ 一律先驗訂單號才寫），但要手動刪掉，
// 結論裡會明講。這個風險換到的是「中段到底能不能刪」這個關鍵答案。
function diagnoseArchiveDeleteSteps(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_ORDERS);
  const out = {試算表: ss.getName(), 分頁: sh ? sh.getName() : null};
  if(!sh){ out.結論 = '找不到「訂單」分頁'; Logger.log(JSON.stringify(out,null,2)); return JSON.stringify(out,null,2); }

  const mark = '__測試_可刪除_' + new Date().getTime() + '__';

  // 步驟A：尾端插一列再刪掉（重現 diagnoseDeleteRows 的已知成功案例，當作基準線）
  function endOfSheetTest(label){
    const before = sh.getLastRow();
    sh.insertRowsAfter(before, 1);
    sh.getRange(before + 1, 1).setValue(mark);
    SpreadsheetApp.flush();
    const mid = sh.getLastRow();
    sh.deleteRows(before + 1, 1);
    SpreadsheetApp.flush();
    const after = sh.getLastRow();
    return {步驟: label, 原本: before, 插入後: mid, 刪除後: after, 刪得掉嗎: after === before};
  }
  out.A_尾端刪列 = endOfSheetTest('create() 之前、表格尾端');

  // 步驟B：中段插一列再刪掉。挑第 314 列，就是歸檔實際要刪的範圍起點。
  const midRow = Math.min(314, Math.max(2, sh.getLastRow()));
  try{
    const before = sh.getLastRow();
    sh.insertRowsBefore(midRow, 1);
    sh.getRange(midRow, 1).setValue(mark);
    SpreadsheetApp.flush();
    const afterInsert = sh.getLastRow();
    const 插進去了 = sh.getRange(midRow, 1).getValue() === mark;
    sh.deleteRows(midRow, 1);
    SpreadsheetApp.flush();
    const afterDelete = sh.getLastRow();
    out.B_中段刪列 = {測試列: midRow, 原本: before, 插入後: afterInsert,
                      那一列寫進去了嗎: 插進去了, 刪除後: afterDelete,
                      刪得掉嗎: afterDelete === before};
    if(afterDelete !== before){
      out.B_要手動處理 = '第 ' + midRow + ' 列插進去了但刪不掉，表上多了一列空白，請手動刪除該列。';
    }
  }catch(err){ out.B_中段刪列 = '拋錯：' + err; }

  // 步驟C：照歸檔的做法建一份新試算表、搬進資料夾、再丟掉
  try{
    const tmp = SpreadsheetApp.create('__刪列變因測試_可刪除_' + new Date().getTime());
    tmp.getSheets()[0].setName(SHEET_ORDERS);   // 跟歸檔一樣：分頁也叫「訂單」
    const f = DriveApp.getFileById(tmp.getId());
    const folder = DriveApp.getFolderById(SHIPPED_ORDER_ARCHIVE_FOLDER_ID);
    folder.addFile(f); DriveApp.getRootFolder().removeFile(f);
    SpreadsheetApp.flush();
    SpreadsheetApp.setActiveSpreadsheet(ss);
    out.C_建新試算表 = {建立並搬檔: 'OK', 之後的作用中試算表: SpreadsheetApp.getActiveSpreadsheet().getName()};
    try{ DriveApp.getFileById(tmp.getId()).setTrashed(true); }catch(e){}
  }catch(err){ out.C_建新試算表 = '拋錯：' + err; }

  // 步驟D：create() 之後，尾端還刪得掉嗎
  const shAfter = ss.getSheetByName(SHEET_ORDERS);
  try{
    const before = shAfter.getLastRow();
    shAfter.insertRowsAfter(before, 1);
    shAfter.getRange(before + 1, 1).setValue(mark);
    SpreadsheetApp.flush();
    const mid = shAfter.getLastRow();
    shAfter.deleteRows(before + 1, 1);
    SpreadsheetApp.flush();
    const after = shAfter.getLastRow();
    out.D_create後尾端刪列 = {原本: before, 插入後: mid, 刪除後: after, 刪得掉嗎: after === before};
    if(after !== before){ out.D_要手動處理 = '第 ' + (before+1) + ' 列刪不掉，請手動刪除該列。'; }
  }catch(err){ out.D_create後尾端刪列 = '拋錯：' + err; }

  const a = out.A_尾端刪列 && out.A_尾端刪列.刪得掉嗎;
  const b = out.B_中段刪列 && out.B_中段刪列.刪得掉嗎;
  const d = out.D_create後尾端刪列 && out.D_create後尾端刪列.刪得掉嗎;
  out.結論 = (a && !b) ? '兇手是「中段的列刪不掉」，跟 create() 無關。'
           : (a && b && !d) ? '兇手是 SpreadsheetApp.create()：之後的刪列就失效了。'
           : (a && b && d) ? '三種情境都刪得掉。那兇手在歸檔流程的其他地方，不是這兩個變因。'
           : '基準線（步驟A）就失敗了，先看 A 的數字。';
  Logger.log(JSON.stringify(out, null, 2));
  return JSON.stringify(out, null, 2);
}

// 直接問試算表一個問題：這支腳本到底能不能從「訂單」分頁刪掉一列？
//
// 2026-10-13 現場：archiveShippedOrders_ 呼叫了 8 次 deleteRows、沒有拋任何錯、
// 執行也沒有逾時（每輪 11~13 秒），但一列都沒有被刪掉——連續 12 輪算出同一批 516 張，
// 產生 24 個大小都是 92,942 bytes 的備份檔。同一段程式碼 10/01 才剛把 1,353 列
// 成功降到 910 列，所以問題不在程式邏輯，在這張試算表現在的狀態。
//
// 這支會做一次「受控的寫入測試」：在最後一列底下補一列我們自己造的測試列，
// flush、量 lastRow、再把那一列刪掉、flush、再量一次。全程只碰自己造的那一列，
// 不會動到任何一張真實訂單。如果連自己剛加的那一列都刪不掉，就確定是試算表層面的
// 限制（保護範圍、權限、或分頁狀態），不是歸檔邏輯的問題。
function diagnoseDeleteRows(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_ORDERS);
  const out = {試算表: ss.getName(), 試算表ID: ss.getId(),
               分頁: sh ? sh.getName() : null, 分頁ID: sh ? sh.getSheetId() : null,
               執行身分: Session.getEffectiveUser().getEmail()};
  if(!sh){ out.結論 = '找不到「訂單」分頁'; Logger.log(JSON.stringify(out, null, 2)); return JSON.stringify(out, null, 2); }

  out.lastRow = sh.getLastRow();
  out.maxRows = sh.getMaxRows();
  out.最後一列底下還有幾列空的 = sh.getMaxRows() - sh.getLastRow();

  // 保護設定：整頁保護或範圍保護都可能讓寫入／刪列失敗
  function describeProtections(type, label){
    try{
      return sh.getProtections(type).map(function(p){
        let editors = '';
        try{ editors = p.getEditors().map(function(u){ return u.getEmail(); }).join(','); }catch(e){ editors = '(讀不到)'; }
        let range = '';
        try{ range = p.getRange() ? p.getRange().getA1Notation() : ''; }catch(e){}
        return {說明: p.getDescription(), 範圍: range, 我可以編輯嗎: p.canEdit(),
                只有我自己: (function(){ try{ return p.isWarningOnly(); }catch(e){ return null; } })(),
                編輯者: editors};
      });
    }catch(err){ return '讀取' + label + '保護設定失敗：' + err; }
  }
  out.整頁保護 = describeProtections(SpreadsheetApp.ProtectionType.SHEET, '整頁');
  out.範圍保護 = describeProtections(SpreadsheetApp.ProtectionType.RANGE, '範圍');

  // 受控寫入測試：只碰自己造的那一列
  const marker = '__刪列測試_可刪除_' + new Date().getTime() + '__';
  try{
    const before = sh.getLastRow();
    sh.getRange(before + 1, 1).setValue(marker);
    SpreadsheetApp.flush();
    const afterInsert = sh.getLastRow();
    const wroteOk = sh.getRange(afterInsert, 1).getValue() === marker;

    sh.deleteRows(afterInsert, 1);
    SpreadsheetApp.flush();
    const afterDelete = sh.getLastRow();

    out.寫入測試 = {原本lastRow: before, 補一列後: afterInsert, 那一列寫進去了嗎: wroteOk,
                    刪掉後: afterDelete, 刪列有生效嗎: afterDelete === before};
    if(!wroteOk){
      out.結論 = '連「寫入」都沒生效——問題比刪列更前面，先看保護設定與執行身分。';
    } else if(afterDelete !== before){
      out.結論 = '寫得進去但刪不掉：deleteRows 沒有拋錯卻沒有生效。這就是歸檔卡住的原因。';
      // 刪不掉的話那一列會留在表上，至少把內容清掉，不要留一列垃圾在訂單分頁裡
      try{ sh.getRange(afterInsert, 1).clearContent(); SpreadsheetApp.flush(); }catch(e){}
    } else {
      out.結論 = '寫入與刪列都正常。那歸檔卡住的原因在別處，不是試算表層面的限制。';
    }
  }catch(err){
    out.寫入測試 = '測試過程拋錯：' + err;
    out.結論 = '拋錯了——錯誤訊息本身就是答案，不用再猜。';
  }
  Logger.log(JSON.stringify(out, null, 2));
  return JSON.stringify(out, null, 2);
}

// 一直搬到沒得搬為止（或時間快用完為止）。名字不帶底線，選單選得到。
//
// 為什麼要這支：單次上限是 ARCHIVE_MAX_ROWS_PER_RUN，積壓一大就得手動連按好幾次
// runArchiveNow。這支幫忙連按，但每一批之間會放掉寫入鎖，現場人員的操作還是插得進來。
//
// 時間預算刻意抓得保守：Apps Script 的執行上限是 6 分鐘，而「被砍掉」在這條路徑上
// 代價很高（還在緩衝區的刪列會整批作廢）。所以用掉 3.5 分鐘就收手，把剩下的留給下一次，
// 不要去賭最後一批來不來得及跑完。
const ARCHIVE_LOOP_BUDGET_MS = 210000;   // 3.5 分鐘
const ARCHIVE_LOOP_MAX_ROUNDS = 12;
function runArchiveUntilDone(){
  const startedAt = Date.now();
  const rounds = [];
  let archived = 0, remaining = null, stopReason = '全部搬完';
  for(let i = 0; i < ARCHIVE_LOOP_MAX_ROUNDS; i++){
    if(Date.now() - startedAt > ARCHIVE_LOOP_BUDGET_MS){ stopReason = '時間預算用完，再按一次接著搬'; break; }
    const out = withScriptLock_('runArchiveUntilDone', function(){ return archiveShippedOrders_(); });
    // 安全檢查沒過時 archiveShippedOrders_ 是直接 return（沒有回傳值），
    // 那代表「刻意不動作」，不能當成暫時失敗一直重試。
    if(!out){ stopReason = '歸檔的安全檢查沒通過（看上面的 Logger 訊息），這一輪什麼都沒做'; break; }
    rounds.push({歸檔: out.歸檔, 剩餘: out.剩餘待歸檔, 備份檔: out.備份檔 || null});
    archived += (out.歸檔 || 0);
    remaining = out.剩餘待歸檔;
    if(!out.歸檔){ stopReason = '這一輪沒有東西可搬'; break; }
    // 刪列如果沒有真的落到試算表上，下一輪會重新算出「一模一樣」的待歸檔集合，
    // 於是同一批訂單被反覆備份、列卻一列都沒少。2026-10-13 現場就是這樣白跑 12 輪、
    // 產生 12 個內容相同的備份檔才停。發現兩輪之間「剩餘」沒有變就立刻收手，
    // 不要一直撞同一面牆。
    if(rounds.length >= 2 && out.剩餘待歸檔 === rounds[rounds.length - 2].剩餘){
      stopReason = '刪列沒有生效：連續兩輪算出來的待歸檔數量一樣（' + out.剩餘待歸檔
                 + '），代表上一輪備份了卻沒有真的從訂單分頁移除。已停止，請先跑 diagnoseDeleteRows。';
      break;
    }
    if(!out.剩餘待歸檔) break;
    if(i === ARCHIVE_LOOP_MAX_ROUNDS - 1) stopReason = '達到單次執行的輪數上限，再按一次接著搬';
  }
  const result = {本次總共歸檔: archived, 還剩下: remaining,
                  跑了幾輪: rounds.length, 為什麼停: stopReason,
                  耗時秒: Math.round((Date.now() - startedAt) / 1000), 每輪明細: rounds};
  Logger.log(JSON.stringify(result, null, 2));
  return JSON.stringify(result, null, 2);
}

// 只重建「每日維護（自動結案＋歸檔）」這一個觸發器。名字不帶底線，選單選得到。
//
// 為什麼需要這支、而不是直接跑 installAutomationTriggers_：那支會把十個排程全部砍掉重建，
// 為了修一個排程去動其他九個，風險不對等。這支只碰 dailyMaintenance_。
//
// 什麼情況要用：diagnoseTriggers_ 說觸發器在，但編輯器左側「執行項目」裡完全沒有
// dailyMaintenance_ 的紀錄。這代表它掛著但不會動——Google 在觸發器連續失敗後會自動
// 停用它，而被停用的觸發器仍然留在 getProjectTriggers() 的清單裡，所以光看清單看不出來。
// 刪掉重建會讓它重新開始排程。
//
// 時間維持 19:30，不能改到 20:30 之後：「文山出貨 工作區」自己有一個 20:30 的排程會把
// 「文山出貨V2」從模板還原（等於清空當天訂單）。歸檔要讀那份鏡像來判斷「這張訂單是不是
// 已經從來源消失了」，撞在一起跑的話鏡像是空的，歸檔的安全檢查會直接略過整批，
// 結果就是永遠不會真的歸檔。
function reinstallDailyMaintenanceTrigger(){
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(function(t){
    if(t.getHandlerFunction() === 'dailyMaintenance_'){ ScriptApp.deleteTrigger(t); removed++; }
  });
  ScriptApp.newTrigger('dailyMaintenance_').timeBased().atHour(19).nearMinute(30).everyDays(1).create();
  const now = ScriptApp.getProjectTriggers().filter(function(t){
    return t.getHandlerFunction() === 'dailyMaintenance_';
  }).length;
  // 發出請求不等於完成——建完一定要回頭數一次，這個系統在「以為裝好了其實沒裝」上面吃過虧。
  const out = {刪掉舊的: removed, 現在有幾個: now, 時間: '每天 19:30',
               結果: now === 1 ? 'OK' : '異常：預期剛好 1 個'};
  Logger.log(JSON.stringify(out, null, 2));
  return out;
}

// 手動把「已出貨且符合歸檔條件」的訂單搬走一批。名字不帶底線，所以編輯器的函式
// 下拉選單選得到——不用等晚上 19:30 的 dailyMaintenance_。
//
// 這支會「寫」資料（刪訂單列），跟 runDiagnostic 的唯讀性質不同，所以刻意分開兩支，
// 不要讓人以為按診斷會動到資料。
//
// 安全性跟排程走的是同一條路徑，一字不差：先讀來源鏡像分頁（讀不到就整個不動作）、
// 只搬已出貨且來源已無此訂單且出貨滿 SHIPPED_ORDER_RETENTION_DAYS 天的、
// 先在 Drive 建好備份檔再刪列（備份失敗會直接拋錯中斷，不會刪掉沒備份的資料）。
//
// 單次上限 ARCHIVE_MAX_ROWS_PER_RUN 筆。還有剩的話回傳值會寫「剩餘待歸檔」，
// 再按一次「執行」就好。
function runArchiveNow(){
  const out = withScriptLock_('runArchiveNow', function(){ return archiveShippedOrders_(); });
  const text = JSON.stringify(out, null, 2);
  Logger.log(text);
  return text;
}

const READ_ONLY_DIAGNOSTICS = [
  ['排程觸發器還在不在（歸檔沒跑的第一個可能原因）',        'diagnoseTriggers_'],
  ['封存積壓（已出貨卻沒歸檔的訂單，分別卡在哪一道保險）', 'diagnoseArchiveBacklog_'],
  ['getState 分段耗時（看時間花在讀哪一張表）',            'timeGetState_'],
  ['訂單查詢：全表掃描 vs 索引（看索引省了多少）',          'timeOrderLookup_']
];
function runDiagnostic(){
  const lines = ['文山出貨確認系統 唯讀診斷　' + BACKEND_VERSION,
                 new Date().toLocaleString('zh-TW'), ''];
  READ_ONLY_DIAGNOSTICS.forEach(function(pair){
    const title = pair[0], name = pair[1];
    lines.push('===== ' + title + ' =====');
    lines.push('(' + name + ')');
    // 一支失敗不能拖垮其他支——例如今天沒有訂單時 timeOrderLookup_ 本來就量不了，
    // 但封存積壓那支照樣有結果，那才是現在真正要看的東西。
    try{
      const out = ONE_TIME_SETUP_FUNCTIONS[name]();
      lines.push(JSON.stringify(out, null, 2));
    }catch(err){
      lines.push('這一項失敗了（其他項不受影響）：' + (err && err.message ? err.message : String(err)));
    }
    lines.push('');
  });
  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

// 暫時性診斷用：把出貨紀錄目前實際存的條件式格式規則（公式＋顏色＋範圍）以JSON回傳，
// 方便直接從API看到規則到底存成什麼樣子，不用猜。用完可以刪掉，不是常駐功能。
function debugConditionalFormatRules_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh) return {error:'no sheet'};
  const rules = sh.getConditionalFormatRules();
  return rules.map(r=>{
    const cond = r.getBooleanCondition();
    return {
      formula: cond ? cond.getCriteriaValues()[0] : null,
      background: cond ? cond.getBackground() : null,
      ranges: r.getRanges().map(rg=>rg.getA1Notation())
    };
  });
}

// 把APP原始碼（index.html）之類的檔案放進使用者自己的Google雲端硬碟指定資料夾——
// 這個腳本本來只用到SpreadsheetApp，第一次呼叫到DriveApp（雲端硬碟）時Google會需要
// 額外授權範圍，這一步一定要使用者自己在Apps Script編輯器裡手動執行這個函式一次
// 才會跳出授權視窗（透過API用HTTP呼叫沒有互動畫面，跳不出授權提示，只會直接失敗）。
// 之後授權過一次，不管是編輯器執行還是API呼叫都可以正常用。
// 同名檔案已存在就先丟進垃圾桶再建新的，不會越傳越多份同名檔案。
function uploadFileToDrive(folderId, fileName, content, mimeType){
  const folder = DriveApp.getFolderById(folderId);
  const existing = folder.getFilesByName(fileName);
  while(existing.hasNext()){ existing.next().setTrashed(true); }
  const file = folder.createFile(fileName, content, mimeType || MimeType.HTML);
  return {fileId: file.getId(), url: file.getUrl()};
}

// 專門用來觸發雲端硬碟授權畫面的函式——在 Apps Script 編輯器裡選這個、按「執行」，
// 才會跳出「這個應用程式需要存取你的Google帳戶」的授權視窗，點「允許」就完成授權，
// 之後 uploadFileToDrive 不管是編輯器執行還是API呼叫都能正常用了。跑一次就好，之後不用再跑。
function authorizeDriveAccess_(){
  // 一定要真的「寫」一次（不能只是讀），Google才會請求完整的drive寫入權限範圍，
  // 只讀資料夾名稱那種操作只會拿到唯讀權限，之後createFile()還是會失敗。
  const folder = DriveApp.getFolderById(APP_DRIVE_FOLDER_ID);
  const testFile = folder.createFile('_授權測試_可刪除', '測試寫入權限', MimeType.PLAIN_TEXT);
  testFile.setTrashed(true);
  Logger.log('雲端硬碟授權成功（讀寫都已確認）');
  // 建立/管理時間觸發器（installAutomationTriggers_要用）也是獨立的授權範圍，跟DriveApp分開，
  // 這裡一併順便觸發，不用再為了這個另外跑一次授權流程。
  ScriptApp.getProjectTriggers();
  Logger.log('時間觸發器管理權限授權成功。');
}

// 這幾張分頁完全由程式讀寫（掃描、匯入、排程都會直接改資料），
// 人手動改欄位或資料，輕則下次系統寫入時被蓋掉、重則欄位對不上造成資料錯位——
// 這種錯不會報錯，只會在某個沒人注意的地方悄悄算錯。所以每張都掛一個附註提醒。
const SYSTEM_SHEET_WARNING = [
  '\u26a0\ufe0f 此分頁由「文山出貨確認系統」自動讀寫，不是給人手動填的表單。',
  '請勿手動新增、刪除欄位，或直接修改儲存格內容——',
  '下次系統寫入時可能被覆蓋，欄位順序被打亂更會讓資料整批對錯位置，而且不會有任何錯誤提示。',
  '有異動需求請透過 APP 操作，或找系統維護人員。'
].join('\n');
// 「訂單」多一句：這張表雖然大部分是系統維護，但「人工結案」那一欄是刻意留給人用下拉選的。
const ORDERS_SHEET_WARNING = [SYSTEM_SHEET_WARNING, '',
  '例外：「人工結案」欄位是設計給人工用下拉選單選擇的，這一欄可以正常手動選。'
].join('\n');
// 「人員」的理由更具體：APP 存人員名單時會把這張表整份清掉重寫，手動改的東西留不住。
const STAFF_SHEET_WARNING = [
  '\u26a0\ufe0f 建議透過 APP「人員管理」新增／刪除人員，不要直接改這張表。',
  '原因：APP 存人員名單時（新增/刪除任何一位），這張表會被整份清空重寫一次，',
  '直接在這裡手動改的內容會在下一次存檔時被蓋掉，不會保留。'
].join('\n');
// 故意做成函式、不是頂層 const 直接組物件：SHEET_LOCLOG / SHEET_TRANSFER / SHEET_TRANSFERLOG
// 這幾個代碼宣告在檔案後面幾千行的地方，頂層程式碼是照順序整份執行的，
// 在它們宣告「之前」的地方就引用，會直接丟 ReferenceError 把整個後端弄掛
// （這個坑真的踩過——部署後 doPost 直接回「Cannot access 'SHEET_LOCLOG' before initialization」，
// 所有API瞬間全部打不通）。包成函式、等被呼叫時才組物件，那時候整份檔案早就載入完了。
function systemSheetNotesMap_(){
  const notes = {};
  notes[SHEET_ORDERS] = ORDERS_SHEET_WARNING;
  notes[SHEET_STAFF] = STAFF_SHEET_WARNING;
  [SHEET_LOG, SHEET_SYSLOG, SHEET_PICKLOG, SHEET_PICKLOG_ARCHIVE, SHEET_LOCLOG, SHEET_TRANSFER, SHEET_TRANSFERLOG,
   SHEET_COUNT_SESSION, SHEET_COUNT_DETAIL, SHEET_PRICE_LOG, SHEET_PRICE_SNAP]
    .forEach(function(n){ notes[n] = SYSTEM_SHEET_WARNING; });
  // 這 5 張版面是自訂的（不是走 getSheet()），各自的建立函式裡本來就有各自的附註，
  // 這裡是給「回填」用的同一套文字，跟那幾個函式裡寫的內容一致。
  notes[SHEET_DASHBOARD] = [SYSTEM_SHEET_WARNING, '',
    '這頁另外全部是公式，手動改任何一格會把公式蓋掉、那一格就不會再自動更新。'].join('\n');
  notes[SHEET_KPI] = [SYSTEM_SHEET_WARNING, '',
    '這頁的數字全部是公式算出來的，手動改任何一格會把公式蓋掉、那一格就不會再自動更新。'].join('\n');
  notes[SHEET_DAILY_STATS] = SYSTEM_SHEET_WARNING;
  notes[SHEET_DETAIL] = [SYSTEM_SHEET_WARNING, '',
    '這頁每次同步都會整份重建，手動改的內容留不住。'].join('\n');
  notes[SHEET_PRODUCT_IMAGE] = [SYSTEM_SHEET_WARNING, '',
    '這頁每次匯入都會整份重建，手動改的內容留不住。'].join('\n');
  return notes;
}

// 一次性：把警語附註補回已經存在的分頁（新分頁在 getSheet() 建立當下就會自動附上，
// 這個函式是給部署當下就已經存在的舊分頁用的，之後不需要再跑）。
function markSystemSheetsWithNotes_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const notes = systemSheetNotesMap_();
  const done = [], missing = [];
  Object.keys(notes).forEach(function(name){
    const sh = ss.getSheetByName(name);
    if(!sh){ missing.push(name); return; }
    sh.getRange(1, 1).setNote(notes[name]);
    done.push(name);
  });
  return {ok:true, 已加附註: done, 分頁不存在略過: missing};
}

// 表頭對齊原本是「每次呼叫都無條件寫回去」——那是一次真正的儲存格寫入，不是免費的。
// 掃一件調撥就會經過 getSheet 四次（調撥單、調撥驗收紀錄，鏡射時又各一次），
// 等於四次沒必要的寫入，而且會把整份試算表推進待flush狀態，回應前得等它寫完。
// 改成兩層：
//   1. 同一次執行內，同一張分頁只檢查一次（_headerOk_ memo）。跟 _ssMemo_ 同樣道理——
//      Apps Script 每次 doGet/doPost 都是全新的全域作用域，不會殘留到下一次呼叫，
//      所以這裡不需要擔心「表頭被改壞了但快取說已經檢查過」這種跨請求的問題。
//   2. 真的讀回來比對，只有對不上才寫。讀一列的成本遠低於寫一列。
// 自我修復的效果完全沒有變：表頭被手動改壞，下一次請求的第一次 getSheet 還是會修好。
const _headerOk_ = {};
function getSheet(name, header){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if(!sh && LEGACY_SHEET_NAMES[name]){
    const legacy = ss.getSheetByName(LEGACY_SHEET_NAMES[name]);
    if(legacy){ legacy.setName(name); sh = legacy; } // 沿用舊分頁資料，只是改名
  }
  const displayHeader = header.map(h => HEADER_LABELS[h] || h);
  if(!sh){
    sh = ss.insertSheet(name);
    sh.appendRow(displayHeader);
    // 新建立的分頁如果是系統維護清單裡的一員，當下就把警語附上，不用等回填函式。
    const note = systemSheetNotesMap_()[name];
    if(note) sh.getRange(1, 1).setNote(note);
    _headerOk_[name] = true;
  } else if(!_headerOk_[name]){
    // 不管是沿用舊分頁、或標題被手動改過，都強制對齊成目前這套中文標題——但先比對，
    // 一樣就不用寫（正常情況下每次請求都是一樣的，等於完全不用付這個寫入成本）
    const cur = sh.getRange(1, 1, 1, displayHeader.length).getValues()[0];
    const same = displayHeader.every(function(h, i){ return String(cur[i]) === String(h); });
    if(!same) sh.getRange(1, 1, 1, displayHeader.length).setValues([displayHeader]);
    _headerOk_[name] = true;
  }
  return sh;
}

function readRows(name, header){
  const sh = getSheet(name, header);
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return [];
  const values = sh.getRange(2, 1, lastRow-1, header.length).getValues();
  return values.map((row, i)=>{
    const obj = {_row: i+2};
    header.forEach((h, idx)=> obj[h] = row[idx]);
    return obj;
  });
}

// ---------------- state (讀取全部資料，給前端初始化/輪詢用) ----------------
// opts.lean：給每20秒的背景輪詢用，只要訂單、不要出貨紀錄。
//
// 為什麼要分 lean：現場實測（timeGetState_，1,353 筆訂單）
//   讀訂單表 1,131ms／讀出貨紀錄 285ms／讀人員 196ms／開試算表 241ms
//   後端總運算 1,962ms，但客戶端量到 4,603ms
// 中間那 2,640ms 差額是 622KB 的下載＋手持機上的 JSON.parse＋平台開銷。
// 也就是說「傳多少」跟「算多久」一樣重要，兩邊都要減。
// 出貨紀錄只有「出貨紀錄」那一頁在看，不需要每 20 秒跟著搬一次。
function getState(opts){
  const lean = !!(opts && opts.lean);
  const orderRows = readOrderRows();
  const orders = {};
  const legacySeen = legacySeenCached_();   // 舊揀貨系統已揀（只讀快取，見 legacyPickSyncAll_）
  orderRows.forEach(r=>{
    // 註：findItemBySku()（隨手從任何訂單找品名來顯示）因此找不到已出貨訂單的品項。
    // 那只影響顯示，而且它的呼叫端 findItemNameBySku 本來就寫著「都找不到就回空字串，
    // 讓畫面顯示貨號本身，不要硬掰一個名字出來」——優雅降級已經設計好了。
    // 已出貨的訂單只帶三個欄位就夠。
    //
    // 量過才知道體積在哪：1,353 筆、8 成已出貨時，拿掉品項之後回應仍有 607KB，
    // 剩下的幾乎全是「已出貨訂單的欄位名稱」——18 個 key 多半是空字串，但光 key
    // 本身每筆就要 400 多 bytes，乘上一千多筆就是幾百 KB。
    //
    // 前端對已出貨訂單只做三件事：掃到時講「此訂單已出貨」、CSV 匯入時去重、
    // 以及被 status 過濾掉。全部只需要 orderNo / status。date 留著是因為
    // refreshFromBackend 會對每張訂單跑 normalizeDateField，留著比較不會有意外
    // （少一個欄位它也不會爆，已驗過，但這個欄位很便宜）。
    if(r.status === 'shipped'){
      orders[r.orderNo] = {orderNo: r.orderNo, status: r.status, date: cellToText(r.date)};
      return;
    }
    const items = safeParse(r.itemsJson, []);
    orders[r.orderNo] = {
      orderNo: r.orderNo, store: r.store, date: cellToText(r.date),
      items: items, status: r.status,
      claimedBy: r.claimedBy || '', claimedAt: r.claimedAt || '',
      shipMethod: r.shipMethod || '', routingStatus: r.routingStatus || '',
      manualClose: String(r.manualClose || '').trim(),
      logisticsConfirmed: String(r.logisticsConfirmed || '').trim(),
      logisticsTime: String(r.logisticsTime || '').trim(),
      specialNote: String(r.specialNote || '').trim(),
      pickDoneAt: String(r.pickDoneAt || '').trim(),
      pickDoneBy: String(r.pickDoneBy || '').trim(),
      createdAt: cellToText(r.createdAt, true) || '',
      pickStartAt: cellToText(r.pickStartAt, true) || '',
      shipStartAt: cellToText(r.shipStartAt, true) || '',
      shipDoneAt: cellToText(r.shipDoneAt, true) || ''
    };
    // 把「已揀」狀態掛回各品項上，前端就不用自己再對一次——已出貨的訂單不需要，
    // 揀貨狀態只在出貨前有意義。
    if(r.status !== 'shipped'){
      const picked = safeParse(r.pickedJson, {});
      orders[r.orderNo].items.forEach(it=>{
        const hit = picked[it.sku];
        if(hit){
          const n = (hit.n === undefined || hit.n === null) ? null : Number(hit.n);
          if(n !== null && n < (Number(it.qty) || 0)){ it.pickedQty = n; }   // 揀到一部分：還不算揀齊
          else it.picked = true;
          it.pickedBy = hit.by || ''; it.pickedAt = hit.at || '';
        }
      });
      orders[r.orderNo].items.forEach(it=>{
        const lp = legacySeen[legacyKey_(r.orderNo, it.sku)];
        if(lp) it.legacyPicker = lp;
      });
      if(picked[PICK_HOLD_KEY]){
        const h = picked[PICK_HOLD_KEY];
        orders[r.orderNo].pickHold = {at: String(h.at || ''), by: String(h.by || ''), reason: String(h.reason || '')};
      }
    }
  });
  // 出貨紀錄現在存的是「一列一品項」，同一次出貨的N個品項會連續寫N列（訂單層級欄位重複），
  // 這裡依「訂單號+完成時間」把同一次出貨的品項列重新組回一筆帶items陣列的紀錄，
  // 維持給前端APP的資料格狀跟以前一樣（APP自己畫面上還是把出貨紀錄當「一次出貨一筆」呈現）。
  // lean 模式整段跳過：讀出貨紀錄實測 285ms，加上它在回應裡佔的體積，
  // 而這份資料只有「出貨紀錄」那一頁在看——不需要每 20 秒跟著搬一次。
  const logRows = lean ? [] : readRows(SHEET_LOG, LOG_HEADER);
  const logGroups = {};
  const logKeyOrder = [];
  logRows.forEach(r=>{
    const key = r.orderNo + '||' + r.time;
    if(!logGroups[key]){
      logGroups[key] = {
        orderNo: r.orderNo, orderDate: cellToText(r.orderDate), waybill: r.waybill,
        items: [], staffId: r.staffId, staffName: r.staffName,
        time: cellToText(r.time, true), hadIssue: textToBool(r.hadIssue), hadManualEdit: textToBool(r.hadManualEdit),
        importedExternal: textToBool(r.importedExternal), store: r.store, shipMethod: r.shipMethod, note: r.note,
        requiredCount: r.requiredCount || '', scannedCount: r.scannedCount || '',
        routingStatus: r.routingStatus || '', checkResult: r.checkResult || '',
        differenceDetails: r.differenceDetails || '', startTime: cellToText(r.startTime, true) || '',
        hadNoBarcodeConfirm: textToBool(r.hadNoBarcodeConfirm)
      };
      logKeyOrder.push(key);
    }
    if(r.sku || r.baseName){
      const displayName = r.spec ? `${r.baseName}（${r.spec}）` : (r.baseName || '');
      logGroups[key].items.push({sku: r.sku, name: displayName, baseName: r.baseName, spec: r.spec, qty: r.qty, scanned: r.scanned});
    }
  });
  // 最新的在前面：分頁切換成「新的在最上面」之後本來就是新到舊，不用再倒
  const log = logKeyOrder.map(k=>logGroups[k]);
  if(!logNewestTop_()) log.reverse();
  const staffRows = readRows(SHEET_STAFF, STAFF_HEADER);
  const staff = staffRows.map(r=>({id:r.id, name:r.name}));
  // lean 時不回 log 這個鍵（而不是回空陣列）——前端才分得出「這次沒要」跟
  // 「真的一筆都沒有」，不會把本機已經有的出貨紀錄清掉。
  const out = {ok:true, orders, staff, version: BACKEND_VERSION, lean: lean};
  if(!lean) out.log = log;
  return out;
}

function safeParse(json, fallback){
  try{ return json ? JSON.parse(json) : fallback; }catch(e){ return fallback; }
}

// 不管當初寫入時 Google試算表有沒有自動把「2026/8/5」這種字串轉成日期型別儲存格，
// 讀出來一律轉回固定格式的可讀文字，避免前端拿到UTC ISO時間字串
function cellToText(v, withTime){
  if(v instanceof Date){
    const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
    return Utilities.formatDate(v, tz, withTime ? 'yyyy/M/d HH:mm:ss' : 'yyyy/M/d');
  }
  return v;
}

// 出貨紀錄表的是非欄位存成中文「是／否」方便直接看試算表，讀回來時轉回真正的布林值給前端用
// 是/否文字後面加燈號emoji方便肉眼掃視：否＝綠燈（沒事），是＝橘燈（有觸發/有發生，要留意）。
function boolToText(b){ return b ? '是 🟠' : '否 🟢'; }
// 用indexOf而不是完全比對字串，這樣不管是舊資料（純「是」/「否」沒有emoji）
// 還是新資料（「是 🟠」/「否 🟢」）都能正確判讀，不用特地跑migration轉換舊資料。
function textToBool(v){ return v === true || String(v).indexOf('是') === 0; }

// 「狀態」欄比照是非欄位的做法：試算表裡存繁體中文方便直接看，程式內部（含前端APP）
// 一律還是用英文代碼判斷，兩邊靠這組對照轉換，不用把散在各處的狀態比較全部改掉。
// 文字後面加燈號emoji的做法跟出貨紀錄的是非欄位一致：即使沒開啟顏色格式（匯出CSV、
// 手機小螢幕看不清背景色）也能一眼看出狀態。藍＝還在排隊等出貨、橘＝有人正在處理、綠＝完成。
const STATUS_LABELS = {pending:'待出貨 🔵', scanning:'掃描中 🟠', shipped:'已出貨 🟢'};
const STATUS_FROM_LABEL = {'待出貨':'pending', '掃描中':'scanning', '已出貨':'shipped'};
function statusToText(s){ return STATUS_LABELS[s] || s || ''; }
// 三種格式都要讀得懂，才能不強制跑資料轉換也正常運作（轉換只是為了讓試算表看起來一致）：
//   舊的英文代碼（pending/scanning/shipped）、純中文（待出貨）、中文+燈號（待出貨 🔵）。
// 中文+燈號用「開頭比對」處理，比照 textToBool() 用 indexOf 的做法，
// 以後燈號要換或要在後面加字都不用再改這裡。
function textToStatus(v){
  const s = String(v||'').trim();
  if(STATUS_FROM_LABEL[s]) return STATUS_FROM_LABEL[s];
  for(const label in STATUS_FROM_LABEL){
    if(s.indexOf(label) === 0) return STATUS_FROM_LABEL[label];
  }
  return s;
}
// 讀「訂單」分頁一律走這個，狀態欄在這裡統一轉成英文代碼，
// 後面所有 row.status === 'shipped' 之類的判斷就完全不用動。
function readOrderRows(){
  const rows = readRows(SHEET_ORDERS, ORDERS_HEADER);
  rows.forEach(r=>{ r.status = textToStatus(r.status); });
  return rows;
}

// ---------------- 訂單號 → 列號索引 ----------------
// finalizeShipment / claimOrder / markPickDone 原本都是 readOrderRows() 整張讀
// （500多列 × 24欄，而且 itemsJson 那欄是大 JSON），只為了從裡面挑出一列。
// 這跟先前解決過兩次的是同一類問題，兩次的解法也都一樣是「建索引 + 只讀需要的那一列」：
//   cacheInfoFor_  整欄讀25,539列  4秒多 → 70-90ms
//   locIndex_      整欄重掃        1.6秒 → 46-114ms
// 這裡套用同一招到「訂單」分頁。
//
// ⚠️ 最重要的一點：索引存的是「列號」，而「訂單」分頁的列會被刪除——
// archiveShippedOrders_ 每天把已出貨訂單歸檔時會 deleteRow，後面所有列的列號整體往前位移。
// 拿著過期的列號直接寫入，就是把出貨狀態寫到「別張訂單」上，那是這個系統最嚴重的資料錯誤。
// 所以 findOrderRow_ 一律「讀出那一列、先驗證訂單號對不對得上，對不上就重建索引再試一次」。
// 這個設計讓快取失效漏掉也不會寫錯資料，最多只是多花一次重建的成本（自我修復）。
const ORDER_INDEX_CACHE_PREFIX = 'orderIdxV1_';
const ORDER_INDEX_CACHE_SHARDS = 10;
const ORDER_INDEX_CACHE_TTL_SEC = 300;

function orderIndexCacheGet_(){ return shardedCacheGet_(ORDER_INDEX_CACHE_PREFIX, ORDER_INDEX_CACHE_SHARDS); }
function orderIndexCacheSet_(idx){ shardedCacheSet_(ORDER_INDEX_CACHE_PREFIX, ORDER_INDEX_CACHE_SHARDS, idx, ORDER_INDEX_CACHE_TTL_SEC); }
function orderIndexCacheClear_(){ shardedCacheClear_(ORDER_INDEX_CACHE_PREFIX, ORDER_INDEX_CACHE_SHARDS); }

// 只讀訂單號那一欄來建索引：24欄變1欄，而且避開 itemsJson 那種大欄位。
function buildOrderIndex_(sh){
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return {};
  const col = sh.getRange(2, colOf(ORDERS_HEADER, 'orderNo'), lastRow - 1, 1).getValues();
  const idx = {};
  for(let i = 0; i < col.length; i++){
    const k = String(col[i][0]||'').trim();
    if(k && idx[k] === undefined) idx[k] = i + 2;   // 同號重複時以第一筆為準，跟 locIndex_ 一致
  }
  return idx;
}

function orderIndex_(sh, forceRebuild){
  if(!forceRebuild){
    try{
      const cached = orderIndexCacheGet_();
      if(cached) return cached;
    }catch(err){ /* 快取讀取失敗就當沒快取，往下重建一次 */ }
  }
  const idx = buildOrderIndex_(sh);
  try{ orderIndexCacheSet_(idx); }catch(err){ /* 存不進去不影響正確性，只是這次沒加速到 */ }
  return idx;
}

// 取代 readOrderRows().find(r => r.orderNo === orderNo)。
// 回傳物件的形狀跟 readRows() 產出的完全一樣（含 _row、status 已轉成英文代碼），
// 所以呼叫端除了這一行以外什麼都不用改。找不到回 null。
function findOrderRow_(sh, orderNo){
  const want = String(orderNo||'').trim();
  if(!want) return null;
  // 兩輪：第一輪用快取的索引，對不上第二輪強制重建再試。重建過還對不上就是真的沒有這張訂單。
  for(let attempt = 0; attempt < 2; attempt++){
    const idx = orderIndex_(sh, attempt > 0);
    const rowNum = idx[want];
    if(!rowNum){
      if(attempt > 0) return null;
      continue;                       // 可能是剛同步進來的新訂單，重建索引再找一次
    }
    const raw = sh.getRange(rowNum, 1, 1, ORDERS_HEADER.length).getValues()[0];
    if(String(raw[0]||'').trim() !== want){
      if(attempt > 0) return null;
      continue;                       // 列號位移了（歸檔刪過列），重建索引再試一次
    }
    const obj = {_row: rowNum};
    ORDERS_HEADER.forEach(function(h, i){ obj[h] = raw[i]; });
    obj.status = textToStatus(obj.status);
    return obj;
  }
  return null;
}

// 量測索引到底省了多少。**全程唯讀**，不建測試列、不寫任何一格——
// 這個專案有過「測相機掃描訂單號時不小心 claimOrder 認領了一張真實訂單」的紀錄，
// 效能量測沒有必要冒那種風險，比對查詢本身就夠了。
// 用法：{"action":"runOneTimeSetup","name":"timeOrderLookup_"}
function timeOrderLookup_(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return {ok:false, error:'訂單分頁沒有資料列，沒東西可以量'};

  // 拿最後一列的訂單號當樣本：最後一列是全表掃描最晚才找到的，對舊做法最不利，
  // 也最接近「剛同步進來的新訂單」這個真實情境。
  const sampleOrderNo = String(sh.getRange(lastRow, colOf(ORDERS_HEADER,'orderNo')).getValue()||'').trim();
  if(!sampleOrderNo) return {ok:false, error:'最後一列沒有訂單號'};

  // ① 舊做法：整張讀 + find
  const t0 = Date.now();
  const allRows = readOrderRows();
  const oldHit = allRows.find(function(r){ return String(r.orderNo||'').trim() === sampleOrderNo; });
  const fullScanMs = Date.now() - t0;

  // ② 新做法（冷）：索引不在快取裡，要先整欄讀一次建索引
  try{ orderIndexCacheClear_(); }catch(err){}
  const t1 = Date.now();
  const coldHit = findOrderRow_(sh, sampleOrderNo);
  const indexedColdMs = Date.now() - t1;

  // ③ 新做法（熱）：索引已在 CacheService 裡，只讀目標那一列。這是現場絕大多數請求的情況。
  const t2 = Date.now();
  const warmHit = findOrderRow_(sh, sampleOrderNo);
  const indexedWarmMs = Date.now() - t2;

  return {ok:true,
    orderRows: allRows.length,
    sampleOrderNo: sampleOrderNo,
    // 三種做法必須指到同一列，不然這個量測沒有意義
    sameRow: !!(oldHit && coldHit && warmHit
                && oldHit._row === coldHit._row && coldHit._row === warmHit._row),
    row: oldHit ? oldHit._row : null,
    fullScanMs: fullScanMs,
    indexedColdMs: indexedColdMs,
    indexedWarmMs: indexedWarmMs,
    speedupWarm: indexedWarmMs > 0 ? Math.round(fullScanMs / indexedWarmMs * 10) / 10 : null};
}

// 用欄位名稱查1-indexed欄號，不要用寫死的數字——加新欄位時舊的寫死數字會全部錯位
function colOf(header, name){
  const idx = header.indexOf(name);
  if(idx < 0) throw new Error('colOf: 找不到欄位 '+name);
  return idx + 1;
}

// 品項資料(JSON)不好直接在試算表裡看，另外拆出「貨號」「品名」兩欄方便肉眼掃視
// （一張訂單可能有多個品項，用頓號串起來，跟itemsJson欄位是同一份資料，只是多一種顯示方式）
function summarizeItems(items){
  const list = items || [];
  return {
    skuSummary: list.map(i=>i.sku).join('、'),
    nameSummary: list.map(i=>i.name).join('、')
  };
}

// ---------------- 訂單同步（合併，已出貨的不覆蓋） ----------------
function mergeOrdersCore_(incoming){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  // 先把逾時的認領放回待出貨，再讀資料——順序不能顛倒，不然下面的 keepClaim 會把
  // 那些其實早就沒人在處理的訂單當成「正在掃描中」保護起來，等於永遠釋放不掉。
  releaseStaleClaims_();
  const rows = readOrderRows();
  const byOrderNo = {};
  rows.forEach(r=> byOrderNo[r.orderNo] = r);

  let added=0, updated=0, skippedShipped=0;
  const now = new Date().toISOString();
  // 批次收集，不要在迴圈裡逐列寫——原因見迴圈後面 flushOrderRowWrites_ 的說明
  const rowUpdates = [];   // {row, values}：既有訂單，列號分散
  const rowAppends = [];   // values：新訂單，連續接在表尾

  Object.keys(incoming).forEach(orderNo=>{
    const o = incoming[orderNo];
    const existing = byOrderNo[orderNo];
    if(existing && existing.status === 'shipped'){ skippedShipped++; return; }
    // 主管在「訂單修改」分頁做過的調整，每次同步都要重新套一次——來源送過來的永遠是原始品項。
    const override = existing ? String(existing.itemsOverrideJson||'') : '';
    const finalItems = applyItemOps_(o.items||[], safeParse(override, []));
    const itemsJson = JSON.stringify(finalItems);
    const {skuSummary, nameSummary} = summarizeItems(finalItems);
    // 「日期」與時間軸那幾欄要強制設成純文字格式再寫入（避免試算表把「2026/8/5」
    // 自動吃成日期型別，讀回來變成 UTC ISO 或「Thu Aug 13 2026 ... GMT+0800」，
    // 解析時間的正則完全對不上、所有耗時算不出來——這個實際踩到過）。
    // 格式設定跟值一起移到 flushOrderRowWrites_ 批次處理。
    // 防呆：如果這張訂單目前正在被認領/掃描中，重新同步只更新品項/賣場等資料本身，
    // 不要動狀態／認領人／認領時間——不然等於把人家正在處理的訂單無聲無息退回待處理，
    // 之後如果又被別人認領，同一張訂單就可能被兩個人各自完成一次出貨，造成重複出貨紀錄。
    const keepClaim = existing && existing.status === 'scanning';
    // 用「欄位名稱→值」再依 ORDERS_HEADER 順序取值，之後再加欄位這裡完全不用改，
    // 也不會發生手寫的陣列少一格就整列往左位移的問題（出貨紀錄那邊已經吃過這種虧）。
    const rowObj = {
      orderNo: orderNo, store: o.store||'', date: String(o.date||''), itemsJson: itemsJson,
      skuSummary: skuSummary, nameSummary: nameSummary,
      status: statusToText(keepClaim ? existing.status : 'pending'),
      claimedBy: keepClaim ? existing.claimedBy : '',
      claimedAt: keepClaim ? existing.claimedAt : '',
      updatedAt: now, shipMethod: o.shipMethod||'', routingStatus: o.routingStatus||'',
      // 人工結案是主管在試算表裡自己填的，同步只是更新訂單內容，絕對不能把它洗掉——
      // 不然結案完的訂單下一輪自動同步就又跳回待出貨清單，等於白結。
      manualClose: existing ? (existing.manualClose||'') : '',
      // 物流籃確認同理：那是人員實際掃出來的結果，同步只更新訂單內容，不能覆蓋掉
      logisticsConfirmed: existing ? (existing.logisticsConfirmed||'') : '',
      logisticsTime: existing ? (existing.logisticsTime||'') : '',
      // 揀貨狀態是人員實際揀出來的，同步只更新訂單內容，不能洗掉
      pickedJson: existing ? (existing.pickedJson||'') : '',
      // 特殊註記是客服寫的，由 syncSpecialNotes_ 專門更新，一般同步不要動它
      specialNote: existing ? (existing.specialNote||'') : '',
      // 品項修改指令要留著，不然同步一次就把主管改過的內容洗掉了
      itemsOverrideJson: override,
      // 揀貨完成的時間與人也是現場做出來的，同步只更新訂單內容，不能洗掉
      pickDoneAt: existing ? (existing.pickDoneAt||'') : '',
      pickDoneBy: existing ? (existing.pickDoneBy||'') : '',
      // 進單時間只在第一次寫入時記，之後每次同步都沿用——
      // 每次同步都覆蓋的話它會變成「最後一次同步時間」，那就完全不是進單時間了。
      createdAt: (existing && existing.createdAt) ? existing.createdAt : nowStamp_(),
      pickStartAt: existing ? (existing.pickStartAt||'') : '',
      shipStartAt: existing ? (existing.shipStartAt||'') : '',
      shipDoneAt: existing ? (existing.shipDoneAt||'') : ''
    };
    const values = ORDERS_HEADER.map(h=>rowObj[h]);
    if(existing){ rowUpdates.push({row: existing._row, values: values}); updated++; }
    else { rowAppends.push(values); added++; }
  });
  flushOrderRowWrites_(sh, rowUpdates, rowAppends);
  // 同步可能新增了訂單列，索引要跟著失效，新訂單才不用等第一次「找不到→重建」才查得到。
  if(added) { try{ orderIndexCacheClear_(); }catch(err){} }
  return {ok:true, added, updated, skippedShipped};
}

// 手動同步（APP 按「同步」）走這支：合併完接著重建明細與顏色，一次做完。
// 排程走 autoSyncOrders_，那邊把這三步拆成各拿各的鎖，不要一口氣佔到底。
function mergeOrders(incoming){
  const result = mergeOrdersCore_(incoming);
  rebuildOrderDetailSheet_();
  // 顏色規則的範圍依實際列數計算，所以每次同步完（訂單列數可能變多）都要重新套用一次，
  // 新增的訂單才不會落在規則範圍外變成沒有顏色。順便也有自動修復的效果：
  // 萬一哪個一次性函式把分頁重建掉、規則跟著消失，下一次同步就會自己補回來。
  setupOrderSheetColors();
  return result;
}

// 把 mergeOrders 收集到的整批列一次寫回。
//
// 原本是在迴圈裡一列一次：setNumberFormat(日期) + setNumberFormat(時間軸4欄) + setValues，
// 等於每張訂單 3 次 RPC。1,000 筆就是 3,000 次來回。
// 這在以前只是慢；但現在 mergeOrders 是在寫入鎖保護下執行的——佔著鎖做 3,000 次來回，
// 等於尖峰時段（09:00/09:15/14:05/14:15 同步）把所有人擋在門外，那比它要解決的
// lost update 更糟。所以鎖下沉跟這個批次化必須一起做，不能只做一半。
//
// 做法跟 scanTransferBatch 一致：更新的列用「最小列～最大列」整段讀出來當底、
// 把要改的列蓋上去、再一次寫回（中間沒改到的列寫回去的還是它原本的值，不會覆蓋錯）。
// ⚠️ 「不會覆蓋錯」成立的前提，正是「全程在寫入鎖保護下，不會有其他寫入者插進來」
// ——這也是為什麼鎖一定要先下沉到排程，否則這個批次寫法本身就會變成新的覆蓋來源。
// 更新範圍異常分散時退回逐列，避免為了改幾列而重寫幾千列。
function flushOrderRowWrites_(sh, updates, appends){
  const W = ORDERS_HEADER.length;
  const dateCol = colOf(ORDERS_HEADER, 'date');
  // createdAt / pickStartAt / shipStartAt / shipDoneAt 是連續四欄，可以一次設格式
  const tlCol = colOf(ORDERS_HEADER, 'createdAt');

  if(updates && updates.length){
    const nums = updates.map(function(u){ return u.row; });
    const minR = Math.min.apply(null, nums), maxR = Math.max.apply(null, nums);
    const span = maxR - minR + 1;
    // 要改的列夠密集才值得整段讀寫；太分散就逐列處理
    if(span <= Math.max(updates.length * 4, 200)){
      const block = sh.getRange(minR, 1, span, W).getValues();
      updates.forEach(function(u){ block[u.row - minR] = u.values; });
      sh.getRange(minR, dateCol, span, 1).setNumberFormat('@');
      sh.getRange(minR, tlCol, span, 4).setNumberFormat('@');
      sh.getRange(minR, 1, span, W).setValues(block);
    }else{
      updates.forEach(function(u){
        sh.getRange(u.row, dateCol).setNumberFormat('@');
        sh.getRange(u.row, tlCol, 1, 4).setNumberFormat('@');
        sh.getRange(u.row, 1, 1, W).setValues([u.values]);
      });
    }
  }

  if(appends && appends.length){
    // 新訂單本來就連續接在表尾，一次寫完。這裡才取 getLastRow()：
    // 上面的更新不會增加列數，所以位置是對的。
    const start = sh.getLastRow() + 1;
    sh.getRange(start, dateCol, appends.length, 1).setNumberFormat('@');
    sh.getRange(start, tlCol, appends.length, 4).setNumberFormat('@');
    sh.getRange(start, 1, appends.length, W).setValues(appends);
  }
}

// ---------------- 自動排程：配合蝦皮隔日到貨，一天四次自動同步訂單，不用等人手動按同步鈕 ----------------
// 直接讀「文山出貨V2」鏡像分頁本身（IMPORTRANGE即時同步自真正源頭），不用像前端那樣還要fetch
// CSV文字自己解析——Apps Script可以直接用SpreadsheetApp拿到已經解析好型別的儲存格值，比較穩。
// 邏輯完全比照 index.html 的 syncOrders()：用「訂單」「品號」「數量」三欄判斷資料完整性，
// 用「訂單狀態」欄篩選只留本倉（文山）負責的訂單，同一張訂單同一個品號的數量會加總。
// 週六日／國定假日／颱風假不出貨：這裡完全不用特別處理，觸發器照排程執行，
// 只是那幾天源頭多半沒有「文山」狀態的新資料、同步等於空跑，訂單本身會照樣累積在「訂單」
// 分頁等到下一個營業日才被掃描出貨，跟平常一模一樣，不需要另外寫假日判斷邏輯。
// 本倉要負責出貨的「訂單狀態」：文山本身，加上調撥中的訂單（調中華／調OM／調山物／調中華+OM…）——
// 調撥的最後還是會回到文山出貨，先匯進來不用等來源改狀態才看得到；等來源把狀態改回「文山」也不會
// 變成兩張訂單（mergeOrders是同一個訂單號就更新既有那一列）。其餘狀態（山物出、1、2、3…）不屬於本倉。
// 這裡的判斷邏輯要跟 index.html 的 HANDLED_STATUS_MODES['文山+調撥'] 保持一致，
// 不然手動按同步跟自動排程同步會匯進不一樣的訂單。
// 來源沒填狀態的（空白）一律放行，跟前端一樣，不要因為來源漏填就整張訂單被擋掉沒人出貨。
function isHandledRoutingStatus_(status){
  const s = String(status||'').trim();
  if(!s) return true;
  // 「缺貨」也要收。這是實際踩到的問題：2026/8/12 的 2608114FD2T48C 在來源是「缺貨」，
  // 被這個篩選當成非本倉訂單擋掉，整張單在系統裡憑空消失，人員只好手動CSV貼進來再出。
  // 缺貨的單本質上還是文山的單，只是這一刻沒貨——它需要的是進到系統裡走缺貨不出／
  // 換貨／訂單修改的流程，而不是被丟掉。
  // 「中華宅配」也要收（2026/12/8 確認）：實際流程是中華把貨調到文山、由文山寄出，
  // 不是中華門市直接寄。2612079J10NKM9（新竹物流）就是被擋掉，揀貨頁找不到，
  // 但它明明在文山列印的純調貨單裡。分配欄（中華分配）會讓它自動顯示成「調中華」。
  // 真正不屬於本倉的只剩山物出。
  return s === '文山' || s === '缺貨' || s === '中華宅配' || s.indexOf('調') === 0;
}
const MIRROR_ORDER_SHEET_NAME = '文山出貨V2';
function autoSyncOrders_(){
  // 包鎖：mergeOrders 會逐列改寫整張「訂單」分頁，跟使用者的完成出貨／認領撞同一列。
  // 09:00/09:15/14:05/14:15 正好是倉庫尖峰，這支是 lost update 風險最高的一支。
  //
  // 量出來的數字（14 天）：23 次佔鎖超過 8 秒、平均 40.4 秒、最久 203.8 秒。
  // 它排在 09:00/09:15/14:05/14:15——正是倉庫最忙的時候，而現場「完成出貨」只等 25 秒。
  // 原本整支包在一把鎖裡：讀來源鏡像、解析、合併、重建明細分頁、重套顏色、
  // 再加三件外部同步，全部做完才放手。
  // 現在：
  //   1. 讀鏡像＋解析完全不拿鎖。那是讀「另一張分頁」的快照，跟訂單表的寫入無關；
  //      前端手動同步本來就是在瀏覽器抓好資料才送進來，快照晚幾秒是同一件事。
  //   2. 其餘每一件各拿各的鎖，件與件之間讓出（見 runLockedSteps_）。
  // 真正需要不可分割的只有「合併」那一步（讀訂單表→算→寫回），它還是整段在鎖裡。
  const parsed = autoSyncParseMirror_();
  if(!parsed) return;
  let result = null, logiScans;
  const steps = runLockedSteps_('autoSync', [
    ['merge',     function(){ result = mergeOrdersCore_(parsed.orders); return result; }],
    ['detail',    rebuildOrderDetailSheet_],
    ['colors',    setupOrderSheetColors],
    ['native',    syncNativeOrderSheet_, {noLock:true}],     // 順便把核對結果同步回舊的核對表單（不佔鎖，見 hourlySync_）
    ['logisticsRead', function(){ logiScans = readLogisticsScans_(); return {ok: logiScans !== null}; }, {noLock:true}],
    ['logistics', function(){ return syncLogisticsConfirm_(logiScans); }],     // 以及物流籃確認狀態
    ['notes',     syncSpecialNotes_]          // 以及客服寫的特殊註記
  ]);
  if(result){
    Logger.log('自動同步完成：新增'+result.added+'／更新'+result.updated+'／已出貨略過'+result.skippedShipped
      +'，非本倉略過'+parsed.skippedOtherWarehouse+'，資料欄位不全略過'+parsed.skippedRows+'。');
  }else{
    Logger.log('自動同步：合併這一步沒有完成（多半是等不到鎖），下一輪排程會補上。');
  }
  return steps;
}

// 讀來源鏡像並解析成 {訂單號: 訂單}。純讀取，不拿鎖。
// 回傳 null 代表這次沒東西可同步（原因已經寫進 Logger）。
function autoSyncParseMirror_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(MIRROR_ORDER_SHEET_NAME);
  if(!sh){ Logger.log('找不到「'+MIRROR_ORDER_SHEET_NAME+'」鏡像分頁，無法自動同步'); return; }
  const values = sh.getDataRange().getValues();
  if(values.length < 2){ Logger.log('鏡像分頁目前沒有資料列，略過這次自動同步'); return; }
  const header = values[0];
  const idx = name => header.indexOf(name);
  const iOrder = idx('訂單'), iSku = idx('品號'), iName = idx('品名'), iSpec = idx('規格'),
        iQty = idx('數量'), iStore = idx('賣場'), iDate = idx('日期'), iStatus = idx('訂單狀態'),
        iShipMethod = idx('寄送方式'),
        // 揀貨用：儲位決定走動路線，庫存讓人員當場判斷是不是真的缺貨
        iLocation = idx('文山儲位'), iStockWs = idx('文山'), iStockMain = idx('總倉'),
        // 分配欄位：決定這件是文山自己揀，還是要從別的門店調撥過來
        iShort = idx('缺貨量'), iAllocWs = idx('文山分配'), iAllocSp = idx('山物分配'),
        iAllocZh = idx('中華分配'), iAllocOm = idx('OM分配');
  if(iOrder < 0 || iSku < 0 || iQty < 0){
    Logger.log('鏡像分頁欄位格式不符（找不到訂單/品號/數量欄），無法自動同步');
    return;
  }

  const parsed = {};
  const skippedByStatus = {};   // 訂單狀態 → 被擋掉的訂單號（去重），寫進系統紀錄用
  let skippedRows = 0, skippedOtherWarehouse = 0;
  for(let i = 1; i < values.length; i++){
    const row = values[i];
    const orderNo = String(row[iOrder]||'').trim();
    const sku = String(row[iSku]||'').trim();
    const qty = parseInt(row[iQty], 10);
    if(!orderNo || !sku || isNaN(qty)){ skippedRows++; continue; }
    if(iStatus >= 0 && !isHandledRoutingStatus_(row[iStatus])){
      const st = String(row[iStatus]||'').trim() || '(空白)';
      if(!skippedByStatus[st]) skippedByStatus[st] = [];
      if(skippedByStatus[st].indexOf(orderNo) < 0) skippedByStatus[st].push(orderNo);
      skippedOtherWarehouse++;
      continue;
    }
    const spec = iSpec>=0 ? String(row[iSpec]||'').trim() : '';
    const baseName = iName>=0 ? String(row[iName]||'').trim() : sku;
    const name = spec ? `${baseName}（${spec}）` : baseName;
    const store = iStore>=0 ? String(row[iStore]||'').trim() : '';
    const date = iDate>=0 ? parseOrderDate_(row[iDate]) : '';
    const shipMethod = iShipMethod>=0 ? String(row[iShipMethod]||'').trim() : '';
    const routingStatus = iStatus>=0 ? String(row[iStatus]||'').trim() : '';
    const location = iLocation>=0 ? String(row[iLocation]||'').trim() : '';
    const stockWs = iStockWs>=0 ? String(row[iStockWs]||'').trim() : '';
    const stockMain = iStockMain>=0 ? String(row[iStockMain]||'').trim() : '';
    const num = i => { const v = i>=0 ? parseInt(row[i], 10) : 0; return isNaN(v) ? 0 : v; };
    const allocWs = num(iAllocWs), allocSp = num(iAllocSp), allocZh = num(iAllocZh),
          allocOm = num(iAllocOm), shortQty = num(iShort);
    if(!parsed[orderNo]) parsed[orderNo] = {orderNo, store, date, shipMethod, routingStatus, items:[]};
    const existingItem = parsed[orderNo].items.find(it=>it.sku===sku);
    if(existingItem){
      existingItem.qty += qty;
      existingItem.allocWs += allocWs; existingItem.allocSp += allocSp;
      existingItem.allocZh += allocZh; existingItem.allocOm += allocOm;
      existingItem.shortQty += shortQty;
    } else {
      parsed[orderNo].items.push({sku, name, baseName, spec, qty, location, stockWs, stockMain,
        allocWs, allocSp, allocZh, allocOm, shortQty});
    }
  }

  // 被篩掉的訂單要留紀錄。這次就是因為沒有紀錄，才得從來源鏡像一路回推才知道
  // 「它被當成非本倉訂單擋掉了」。訂單號只留前20筆，避免一次寫進幾百筆把系統紀錄洗版。
  if(Object.keys(skippedByStatus).length){
    const summary = Object.keys(skippedByStatus).map(function(k){
      return k + ' ' + skippedByStatus[k].length + ' 張';
    }).join('、');
    const sample = [];
    Object.keys(skippedByStatus).forEach(function(k){
      skippedByStatus[k].slice(0, 20).forEach(function(no){ sample.push(k + ':' + no); });
    });
    // 這裡要跟「被擋掉的訂單張數」比，不能跟 skippedOtherWarehouse 比——
    // 那是被擋掉的「資料列數」，一張單有幾個品項就有幾列，永遠大於張數，
    // 結果是明明全部列出來了卻標成「僅列部分」，看的人會以為還有沒顯示的單。
    const skippedOrderCount = Object.keys(skippedByStatus).reduce(function(n, k){
      return n + skippedByStatus[k].length;
    }, 0);
    appendSysLog_('同步略過非本倉訂單', '', '',
      summary + '　｜　' + sample.join('、') + (sample.length < skippedOrderCount ? '…（僅列部分）' : ''));
  }

  return {orders: parsed, skippedOtherWarehouse: skippedOtherWarehouse, skippedRows: skippedRows};
}

// 跟 index.html 的 parseOrderDate()/excelSerialToDateStr() 邏輯對應：純數字字串當Excel序列日期換算，
// 一般字串取空白前的日期部分。多一種SpreadsheetApp才會遇到的情況：儲存格本身已經是Date型別
// （getValues()讀到的是真正的Date物件，不是CSV那種一定是文字），直接用cellToText()的邏輯格式化。
function parseOrderDate_(raw){
  if(raw instanceof Date){
    return Utilities.formatDate(raw, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy/M/d');
  }
  const s = String(raw||'').trim();
  if(!s) return '';
  if(/^\d+(\.\d+)?$/.test(s)){
    const ms = Math.round((Number(s) - 25569) * 86400 * 1000);
    return Utilities.formatDate(new Date(ms), 'UTC', 'yyyy/M/d');
  }
  return s.split(' ')[0];
}

// ---------------- 自動排程：每天晚上把「出貨紀錄」備份成獨立試算表，備份完清空準備隔天使用 ----------------
// 出貨紀錄不會無限長大（對照效能：整批讀取的耗時會隨資料量增加），也符合使用者要的
// 「備份後清空舊資料，尚未出貨的新資料繼續照樣累積」——這裡的「舊資料」單純指出貨紀錄本身，
// 「訂單」分頁裡還沒出貨的訂單完全不受影響，繼續留著等下一個營業日被掃描（週末/假日也一樣）。
// 同名檔案已存在就先丟垃圾桶再建新的，同一天重跑不會留下好幾份重複的備份檔。
const SHIPPING_LOG_BACKUP_FOLDER_ID = '1fC7kFv-6ozYmrY1S_up55R_yslcu2qYE';
// APP 寫進來的時間都是 toLocaleString('zh-TW') 的格式：「2026/8/13 下午1:35:47」。
// 要算耗時就得先解析回時間；下午要 +12 小時，但「下午12點」本身就是12點不能再加，
// 「上午12點」則是0點——這兩個邊界不處理的話會算出差12小時的耗時。
function parseTwDateTime_(str){
  const s = String(str||'').trim();
  if(!s) return null;
  // 上午／下午（zh-TW）以外，8 月有一段是英文 AM／PM（「2026/8/13 PM 2:04:05」，223 筆），也要認得
  const m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\s*(上午|下午|AM|PM|am|pm)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM|am|pm)?/);
  if(!m) return null;
  let hour = parseInt(m[5], 10);
  const ap = String(m[4] || m[8] || '').toUpperCase();
  if((ap === '下午' || ap === 'PM') && hour < 12) hour += 12;
  if((ap === '上午' || ap === 'AM') && hour === 12) hour = 0;
  const d = new Date(parseInt(m[1],10), parseInt(m[2],10)-1, parseInt(m[3],10),
                     hour, parseInt(m[6],10), m[7] ? parseInt(m[7],10) : 0);
  return isNaN(d.getTime()) ? null : d;
}
function minutesBetween_(a, b){
  // 傳進來的可能是純文字，也可能是被試算表吃成日期型別的舊資料——
  // 先統一轉成「yyyy/M/d HH:mm:ss」再解析，不然舊資料一律算不出來。
  const d1 = parseTwDateTime_(cellToText(a, true)), d2 = parseTwDateTime_(cellToText(b, true));
  if(!d1 || !d2) return null;
  const mins = (d2 - d1) / 60000;
  // 負數或誇張的值多半是資料有問題（跨日、時間欄被改過），不要讓它污染平均
  return (mins < 0 || mins > 24 * 60) ? null : mins;
}
function avg_(arr){
  const v = arr.filter(function(x){ return typeof x === 'number' && !isNaN(x); });
  return v.length ? Math.round(v.reduce(function(a,b){ return a+b; }, 0) / v.length * 10) / 10 : '';
}

// 當天的作業面 KPI。刻意從原始資料算，不從儀表板抓：
// 儀表板只有「現在」的樣子，而這些要的是「今天整天發生了什麼」，
// 而且出貨紀錄20:00就會被清空，錯過這個時間點就再也算不出來。
function computeDailyKpi_(){
  logQueueFlushScheduled_();   // 還在佇列裡的揀貨紀錄先寫進去，今天的統計才算得到
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tz = ss.getSpreadsheetTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  const out = {};

  // ---- 出貨面：出貨紀錄是一列一品項，訂單層級欄位只填在第一列（需求件數>0） ----
  const logRows = readRows(SHEET_LOG, LOG_HEADER);
  const orderRows = logRows.filter(function(r){ return Number(r.requiredCount) > 0; });
  const durations = [], noBarcodeOrders = {};
  let perfect = 0, error = 0, manualEdit = 0;
  orderRows.forEach(function(r){
    const mins = minutesBetween_(r.startTime, r.time);
    if(mins !== null) durations.push(mins);
    const cr = String(r.checkResult||'');
    if(cr.indexOf('完成') === 0 && cr.indexOf('人工') < 0) perfect++;
    if(cr.indexOf('錯誤') === 0) error++;
    if(cr.indexOf('人工修正') >= 0) manualEdit++;
  });
  logRows.forEach(function(r){
    if(textToBool_(r.hadNoBarcodeConfirm)) noBarcodeOrders[r.orderNo] = true;
  });
  out['出貨張數'] = orderRows.length;
  out['出貨件數'] = logRows.reduce(function(n, r){ return n + (Number(r.scanned) || 0); }, 0);
  out['平均出貨耗時(分)'] = avg_(durations);
  out['最長出貨耗時(分)'] = durations.length ? Math.round(Math.max.apply(null, durations) * 10) / 10 : '';
  out['一次到位張數'] = perfect;
  out['一次到位率(%)'] = orderRows.length ? Math.round(perfect / orderRows.length * 1000) / 10 : '';
  out['錯誤張數'] = error;
  out['人工修正張數'] = manualEdit;
  out['無條碼核對張數'] = Object.keys(noBarcodeOrders).length;
  out['出貨人數'] = Object.keys(orderRows.reduce(function(m, r){
    if(String(r.staffName||'').trim()) m[r.staffName] = 1; return m;
  }, {})).length;

  // ---- 揀貨面：揀貨紀錄是累積的，要自己篩今天 ----
  // 不能用字串前綴比日期：揀貨紀錄的時間來自APP的 toLocaleString('zh-TW')，
  // 寫出來是「2026/8/13」不補零，而 today 是「2026/08/13」——直接比會全部對不到，
  // 結果是揀貨面的KPI整排0，看起來像沒人揀貨（第一次跑就踩到）。
  // 解析成日期再格式化，兩種寫法都吃得到。
  const pickRows = readRows(SHEET_PICKLOG, PICKLOG_HEADER).filter(function(r){
    const d = parseTwDateTime_(r.logTime);
    return d && Utilities.formatDate(d, tz, 'yyyy/MM/dd') === today;
  });
  if(logNewestTop_()) pickRows.reverse();   // 照時間先後走：同一張單按了兩次「揀貨完成」以最後那次為準
  const pickers = {}, doneOrders = {};
  let pickWs = 0, pickTr = 0, cancel = 0;
  const firstPickAt = {};
  pickRows.forEach(function(r){
    const act = String(r.action||'');
    if(act === '揀貨'){
      if(String(r.kind||'') === '調撥') pickTr++; else pickWs++;
      if(String(r.pickerName||'').trim()) pickers[r.pickerName] = 1;
      const t = String(r.logTime||'');
      if(!firstPickAt[r.orderNo] || t < firstPickAt[r.orderNo]) firstPickAt[r.orderNo] = t;
    } else if(act === '取消揀貨'){ cancel++; }
    else if(act === '揀貨完成'){ doneOrders[r.orderNo] = String(r.logTime||''); }
  });
  out['揀貨件數-文山'] = pickWs;
  out['揀貨件數-調撥調入'] = pickTr;
  out['取消揀貨次數'] = cancel;
  out['揀貨人數'] = Object.keys(pickers).length;
  out['揀貨完成張數'] = Object.keys(doneOrders).length;
  // 一張單從第一件被揀到按下「揀好了」的時間
  const pickSpans = Object.keys(doneOrders).map(function(no){
    return firstPickAt[no] ? minutesBetween_(firstPickAt[no], doneOrders[no]) : null;
  });
  out['平均揀貨耗時(分)'] = avg_(pickSpans);

  // ---- 時間軸：一張單走完各段各花多久 ----
  // 讀訂單分頁自己的里程碑欄位，不用再去翻揀貨紀錄／出貨紀錄。
  // 只看「今天出貨完成」的單：跨日的單如果照進單時間歸日，會把昨天的工作算到今天頭上。
  // 變數名不能叫 orderRows：同一個函式上面已經有一個「出貨紀錄的訂單層級列」用了這個名字，
  // 重複宣告會整支腳本掛掉。這裡讀的是「訂單分頁」，命名上也該分開。
  const orderTimeline = readOrderRows();
  const stage = {進單到開始揀:[], 開始揀到揀完:[], 揀完到開始掃:[], 掃描耗時:[], 進單到出貨:[]};
  let sameDay = 0;
  orderTimeline.forEach(function(r){
    const done = String(r.shipDoneAt||'').trim();
    if(!done) return;
    const d = parseTwDateTime_(done);
    if(!d || Utilities.formatDate(d, tz, 'yyyy/MM/dd') !== today) return;
    sameDay++;
    const push = function(key, a, b){
      const m = minutesBetween_(a, b);
      if(m !== null) stage[key].push(m);
    };
    push('進單到開始揀', r.createdAt, r.pickStartAt);
    push('開始揀到揀完', r.pickStartAt, r.pickDoneAt);
    push('揀完到開始掃', r.pickDoneAt, r.shipStartAt);
    push('掃描耗時', r.shipStartAt, done);
    push('進單到出貨', r.createdAt, done);
  });
  out['今日完成且有時間軸的張數'] = sameDay;
  Object.keys(stage).forEach(function(k){ out['平均' + k + '(分)'] = avg_(stage[k]); });

  // ---- 銜接面：揀完之後隔多久才出貨（包貨端塞不塞車） ----
  const shipTimeByOrder = {};
  orderRows.forEach(function(r){ shipTimeByOrder[r.orderNo] = String(r.time||''); });
  const waits = Object.keys(doneOrders).map(function(no){
    return shipTimeByOrder[no] ? minutesBetween_(doneOrders[no], shipTimeByOrder[no]) : null;
  });
  out['揀完到出貨平均等待(分)'] = avg_(waits);
  return out;
}

// hadNoBarcodeConfirm 存的是「是 🟠 / 否」這種顯示字，不是布林
function textToBool_(v){
  const s = String(v||'').trim();
  return s.indexOf('是') === 0 || s === 'TRUE' || s === 'true';
}

// ================= KPI 統計（日／月／年） =================
// 每日統計是一天一列的原始資料，人不會想從幾百列裡自己算月平均。
// 這張表把它彙總成三段：最近30天、各月、各年。
//
// 用公式而不是把算好的數字寫死：每天20:00多一列，公式隔天自己更新，
// 寫死的話得每天重跑一次彙總，漏跑一次就變成過期的數字掛在那裡沒人發現。
//
// 比率一律「先加總再相除」，不能拿每天的比率去平均——
// 出3張的那天跟出300張的那天權重會變成一樣，算出來的月一次到位率是錯的。
const SHEET_KPI = 'KPI統計';

// 欄位letter在建表當下依「每日統計」的表頭算出來，不寫死。
// 之後KPI欄位增減時重跑一次 setupKpiSheet_ 就好；沒重跑的話公式會指到別欄，
// 所以這裡也把當時的欄位名稱寫在表上，對不上時看得出來。
function colLetter2_(n){
  let out = '';
  while(n > 0){ const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = (n - 1 - r) / 26; }
  return out;
}

function setupKpiSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const src = ss.getSheetByName(SHEET_DAILY_STATS);
  if(!src) return {ok:false, error:'還沒有「' + SHEET_DAILY_STATS + '」分頁，請先執行 appendDailyStats_'};
  const header = src.getRange(1, 1, 1, src.getLastColumn()).getDisplayValues()[0]
                    .map(function(x){ return String(x||'').trim(); });
  const col = function(name){
    const i = header.indexOf(name);
    return i < 0 ? null : colLetter2_(i + 1);
  };
  const D = "'" + SHEET_DAILY_STATS + "'";
  const TD = dashTodayRef_();   // 不用 ' + TD + '，見 dashTodayRef_
  const need = ['出貨張數','出貨件數','一次到位張數','錯誤張數','人工修正張數','無條碼核對張數',
                '平均出貨耗時(分)','出貨人數','揀貨件數-文山','揀貨件數-調撥調入','取消揀貨次數',
                '揀貨人數','揀貨完成張數','平均揀貨耗時(分)','揀完到出貨平均等待(分)','新進訂單',
                '今日完成且有時間軸的張數','平均進單到開始揀(分)','平均開始揀到揀完(分)',
                '平均揀完到開始掃(分)','平均掃描耗時(分)','平均進單到出貨(分)'];
  const missing = need.filter(function(n){ return !col(n); });
  if(missing.length) return {ok:false, error:'每日統計缺少欄位：' + missing.join('、')};

  let sh = ss.getSheetByName(SHEET_KPI);
  if(!sh) sh = ss.insertSheet(SHEET_KPI);
  sh.clear();
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).breakApart();

  // 每一列＝一個指標，欄位＝各期間。用 SUMPRODUCT 對日期字串取年月，
  // 日期欄存的是文字（yyyy/MM/dd），LEFT 取前7碼就是年月、前4碼就是年。
  const dateCol = col('日期');
  const rows = [
    ['訂單量', ''],
    ['新進訂單', 'sum:' + col('新進訂單')],
    ['出貨張數', 'sum:' + col('出貨張數')],
    ['出貨件數', 'sum:' + col('出貨件數')],
    ['出貨品質', ''],
    ['一次到位率(%)', 'rate:' + col('一次到位張數') + ':' + col('出貨張數')],
    ['錯誤率(%)', 'rate:' + col('錯誤張數') + ':' + col('出貨張數')],
    ['人工修正張數', 'sum:' + col('人工修正張數')],
    ['無條碼核對張數', 'sum:' + col('無條碼核對張數')],
    ['效率', ''],
    ['平均出貨耗時(分)', 'wavg:' + col('平均出貨耗時(分)') + ':' + col('出貨張數')],
    ['每人每日出貨張數', 'ratio:' + col('出貨張數') + ':' + col('出貨人數')],
    ['揀貨', ''],
    ['揀貨件數-文山', 'sum:' + col('揀貨件數-文山')],
    ['揀貨件數-調撥調入', 'sum:' + col('揀貨件數-調撥調入')],
    ['取消揀貨次數', 'sum:' + col('取消揀貨次數')],
    ['揀貨完成張數', 'sum:' + col('揀貨完成張數')],
    ['平均揀貨耗時(分)', 'wavg:' + col('平均揀貨耗時(分)') + ':' + col('揀貨完成張數')],
    ['揀完到出貨平均等待(分)', 'wavg:' + col('揀完到出貨平均等待(分)') + ':' + col('揀貨完成張數')],
    ['時間軸（平均分鐘）', ''],
    ['進單→開始揀', 'wavg:' + col('平均進單到開始揀(分)') + ':' + col('今日完成且有時間軸的張數')],
    ['開始揀→揀完', 'wavg:' + col('平均開始揀到揀完(分)') + ':' + col('今日完成且有時間軸的張數')],
    ['揀完→開始掃', 'wavg:' + col('平均揀完到開始掃(分)') + ':' + col('今日完成且有時間軸的張數')],
    ['掃描耗時', 'wavg:' + col('平均掃描耗時(分)') + ':' + col('今日完成且有時間軸的張數')],
    ['進單→出貨（總前置）', 'wavg:' + col('平均進單到出貨(分)') + ':' + col('今日完成且有時間軸的張數')]
  ];

  // 期間定義：條件式直接寫在公式裡，日／月／年只差這一段
  const periods = [
    ['近7天', '(' + D + '!$' + dateCol + '$2:$' + dateCol + '<>"")*(IFERROR(DATEVALUE(' + D + '!$' + dateCol + '$2:$' + dateCol + '),0)>=' + TD + '-6)'],
    ['近30天', '(' + D + '!$' + dateCol + '$2:$' + dateCol + '<>"")*(IFERROR(DATEVALUE(' + D + '!$' + dateCol + '$2:$' + dateCol + '),0)>=' + TD + '-29)'],
    ['本月', 'EXACT(LEFT(' + D + '!$' + dateCol + '$2:$' + dateCol + ',7),TEXT(' + TD + ',"yyyy/MM"))'],
    ['上月', 'EXACT(LEFT(' + D + '!$' + dateCol + '$2:$' + dateCol + ',7),TEXT(EOMONTH(' + TD + ',-1),"yyyy/MM"))'],
    ['今年', 'EXACT(LEFT(' + D + '!$' + dateCol + '$2:$' + dateCol + ',4),TEXT(' + TD + ',"yyyy"))'],
    ['累計', '(' + D + '!$' + dateCol + '$2:$' + dateCol + '<>"")']
  ];

  const rng = function(c){ return D + '!$' + c + '$2:$' + c; };
  const build = function(spec, cond){
    const parts = spec.split(':');
    if(parts[0] === 'sum') return '=IFERROR(SUMPRODUCT(' + cond + ',N(' + rng(parts[1]) + ')),0)';
    // rate=百分比（要×100），ratio=純比值（例如每人每日張數，×100就變成4300那種鬼數字）。
    // 先前是用「spec字串裡有沒有『每人』」判斷，但spec裡只有欄位letter、永遠沒有那兩個字，
    // 所以一律當百分比處理——算出來看起來像個正常數字，只是大了100倍。
    if(parts[0] === 'rate' || parts[0] === 'ratio'){
      return '=IFERROR(ROUND(SUMPRODUCT(' + cond + ',N(' + rng(parts[1]) + '))'
        + '/SUMPRODUCT(' + cond + ',N(' + rng(parts[2]) + '))*'
        + (parts[0] === 'rate' ? '100' : '1') + ',1),"-")';
    }
    // 加權平均：用張數當權重。直接平均每日平均會讓小量的日子有一樣的份量。
    return '=IFERROR(ROUND(SUMPRODUCT(' + cond + ',N(' + rng(parts[1]) + '),N(' + rng(parts[2]) + '))'
      + '/SUMPRODUCT(' + cond + ',N(' + rng(parts[2]) + ')),1),"-")';
  };

  sh.getRange('A1').setValue('📊 揀貨・出貨 KPI（資料來源：每日統計，每天20:00寫入一列）');
  sh.getRange('A1').setNote([SYSTEM_SHEET_WARNING, '',
    '這頁的數字全部是公式算出來的，手動改任何一格會把公式蓋掉、那一格就不會再自動更新。'].join('\n'));
  sh.getRange('A1:H1').merge().setFontSize(15).setFontWeight('bold')
    .setBackground('#1c4587').setFontColor('#ffffff');
  sh.getRange('A2').setFormula('="更新於 "&TEXT(NOW(),"yyyy/MM/dd HH:mm")&"　｜　每日統計目前 "&COUNTA(' + D + '!$' + dateCol + '$2:$' + dateCol + ')&" 天資料"');
  sh.getRange('A2:H2').merge().setFontColor('#666666');

  const headRow = 4;
  sh.getRange(headRow, 1).setValue('指標');
  periods.forEach(function(p, i){ sh.getRange(headRow, 2 + i).setValue(p[0]); });
  sh.getRange(headRow, 1, 1, periods.length + 1).setFontWeight('bold').setBackground('#f3f3f3');

  rows.forEach(function(r, ri) {
    const row = headRow + 1 + ri;
    sh.getRange(row, 1).setValue(r[0]);
    if(!r[1]){   // 分段標題
      sh.getRange(row, 1, 1, periods.length + 1).setBackground('#cfe2f3').setFontWeight('bold')
        .setFontColor('#1c4587');
      return;
    }
    if(r[1].indexOf('null') >= 0) return;   // 對照不到欄位就留白，不要寫出壞公式
    periods.forEach(function(p, pi){
      sh.getRange(row, 2 + pi).setFormula(build(r[1], p[1]));
    });
  });

  const lastRow = headRow + rows.length;
  sh.getRange(headRow + 1, 2, rows.length, periods.length).setHorizontalAlignment('center');
  sh.setColumnWidth(1, 200);
  for(let i = 0; i < periods.length; i++) sh.setColumnWidth(2 + i, 95);
  sh.setFrozenRows(headRow);
  // 不凍結欄：標題列是整列合併的（A1:H1），凍結第1欄等於把合併範圍切一半，
  // Google 會直接拒絕並讓整個重建失敗。指標名稱那一欄本來就在最左邊，不凍也看得到。

  const note = lastRow + 2;
  sh.getRange(note, 1, 1, periods.length + 1).merge();
  sh.getRange(note, 1).setValue([
    '比率一律「先加總再相除」，不是把每天的比率平均——出3張的那天跟出300張的那天權重不該一樣。',
    '平均耗時用張數加權，同理。',
    '「每日統計」每天20:00寫一列，所以歷史從導入這個功能的那天開始，之前的日子沒有資料。',
    '之後如果在「每日統計」增減欄位，要重跑一次 setupKpiSheet_，公式才會指到正確的欄。'
  ].join('\n')).setFontSize(10).setFontColor('#666666').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(note, 74);

  return {ok:true, 分頁: SHEET_KPI, 指標數: rows.filter(function(r){ return r[1]; }).length,
          期間: periods.map(function(p){ return p[0]; })};
}

// ---------------- 每日統計：把當天的儀表板數字留成一列 ----------------
// 儀表板只看得到「現在」。出貨紀錄每晚清空、來源鏡像每晚重置，所以今天的數字
// 過了20:30就永遠問不到了——想知道上週三出了幾張、品質如何，現在完全查不出來。
// 每天備份出貨紀錄的同時，把當天的儀表板數字追加一列，久了就是一張趨勢表。
//
// 取值方式刻意用「找標籤」而不是寫死儲存格位置：這張儀表板的版面今天就搬過兩次，
// 寫死列號的話搬完照抄還是會抄到，而且抄到的是別的指標的數字——不會報錯、只是靜靜地錯。
// 找不到標籤就留白，寧可少一格也不要填一個錯的數字進歷史紀錄。
const SHEET_DAILY_STATS = '每日統計';
// 標籤 → 這一欄在每日統計表裡的名稱。順序就是欄位順序。
const DAILY_STAT_FIELDS = [
  ['今日新進訂單', '新進訂單'],
  ['今日已出貨（張）', '已出貨(張)'],
  ['今日出貨（件）', '出貨(件)'],
  ['今日掃描品項列數', '掃描品項列數'],
  ['今日已進物流籃', '已進物流籃'],
  ['今日未進物流籃', '未進物流籃'],
  ['今日換貨待補正', '換貨待補正'],
  ['今日應出（單）', '應出(單)'],
  ['未出（單）-文山 ⚠含前期', '未出-文山(含前期)'],
  ['未出（單）-調撥 ⚠含前期', '未出-調撥(含前期)'],
  ['今日山物出（單）', '山物出(單)'],
  ['今日中華宅配（單）', '中華宅配(單)'],
  ['完成 🟢', '品質-完成'],
  ['錯誤 🔴', '品質-錯誤'],
  ['待核對 🔵', '品質-待核對'],
  ['人工修正數量', '品質-人工修正數量'],
  // 出貨總張數是從「出貨紀錄」算的，已出貨(張)是從「訂單」分頁算的，兩個來源不同。
  // 兩者通常相等，不等的時候差額是有意義的：出貨後才被標人工結案的訂單會算進前者、
  // 不算進後者（實例：260807QQ9EFPVJ 今天出貨後被標了「出貨完成」）。
  // 兩個都留著，之後看歷史才查得出哪一天有這種情況、差了幾張。
  ['出貨總張數', '出貨總張數(紀錄)'],
  ['待出貨', '收盤待出貨'],
  ['　└ 文山', '收盤待出貨-文山'],
  ['　└ 調撥（待調入）', '收盤待出貨-調撥'],
  ['　└ 缺貨', '收盤待出貨-缺貨'],
  ['掃描中', '收盤掃描中'],
  ['已進物流籃未結案', '已進物流籃未結案'],
  ['已揀完待包', '收盤已揀完待包']
];

// 掃描儀表板上「標籤在左、數字在右」的那幾組欄位，做成 標籤→值 的對照。
// 概況區(A/B)、當日數據(D/E)、出貨品質(G/H) 三組都是這個結構。
function readDashboardLabels_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_DASHBOARD);
  if(!sh) return null;
  SpreadsheetApp.flush(); // 先讓公式算完，不然可能讀到上一次的值
  const rows = Math.min(sh.getLastRow(), 40);
  if(rows < 2) return null;
  const values = sh.getRange(1, 1, rows, 8).getDisplayValues();
  const map = {};
  values.forEach(function(row){
    [[0,1], [3,4], [6,7]].forEach(function(pair){
      const label = String(row[pair[0]]||'').trim();
      const value = String(row[pair[1]]||'').trim();
      if(label && value !== '' && map[label] === undefined) map[label] = value;
    });
  });
  return map;
}

function appendDailyStats_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const labels = readDashboardLabels_();
  if(!labels) return {ok:false, error:'讀不到儀表板'};
  const tz = ss.getSpreadsheetTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');

  // 作業面KPI（出貨耗時、揀貨件數…）從原始資料算，儀表板上沒有這些數字。
  // 出貨紀錄20:00就清空，錯過就永遠算不出來，所以一定要在備份前算完。
  const kpi = computeDailyKpi_();
  const kpiKeys = Object.keys(kpi);
  const header = ['日期', '記錄時間']
    .concat(DAILY_STAT_FIELDS.map(function(f){ return f[1]; }))
    .concat(kpiKeys);

  let sh = ss.getSheetByName(SHEET_DAILY_STATS);
  if(!sh){
    sh = ss.insertSheet(SHEET_DAILY_STATS);
    sh.setFrozenRows(1);
    sh.setFrozenColumns(1);
    sh.setColumnWidth(1, 100); sh.setColumnWidth(2, 80);
  }
  // 表頭每次都重寫：之後增減KPI欄位時，舊表頭留著會讓新欄位對不上名稱。
  // 欄位只增不減、也不改順序，既有資料才不會錯位（跟訂單分頁同一個原則）。
  sh.getRange(1, 1, 1, header.length).setValues([header])
    .setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange('A1').setNote(SYSTEM_SHEET_WARNING);
  // 同一天重複執行就覆蓋那一列，不要多寫一列——手動補跑或觸發器重試都可能發生，
  // 一天兩列會讓之後任何加總、平均都默默算錯。
  const lastRow = sh.getLastRow();
  const existing = lastRow >= 2
    ? sh.getRange(2, 1, lastRow - 1, 1).getDisplayValues().map(function(r){ return String(r[0]||'').trim(); })
    : [];
  const hitIdx = existing.indexOf(today);
  const targetRow = hitIdx >= 0 ? hitIdx + 2 : lastRow + 1;

  const missing = [];
  const row = [today, Utilities.formatDate(new Date(), tz, 'HH:mm')].concat(
    DAILY_STAT_FIELDS.map(function(f){
      // 標籤兩邊都要用同一套 trim 再比：儀表板上的子項目是用全形空格縮排的
      // （「　└ 文山」），而 JS 的 trim() 會把全形空格也吃掉，
      // 兩邊不一致就會三個子項目全部抓不到值——第一次跑就踩到了。
      const v = labels[f[0].trim()];
      if(v === undefined){ missing.push(f[0]); return ''; }
      const n = Number(String(v).replace(/,/g, ''));
      return isNaN(n) ? v : n;   // 數字就存成數字，之後才畫得出圖
    })
  ).concat(kpiKeys.map(function(k){ return kpi[k]; }));
  sh.getRange(targetRow, 1, 1, row.length).setValues([row]);
  sh.getRange(targetRow, 1).setNumberFormat('@');
  return {ok:true, 日期: today, 覆蓋既有列: hitIdx >= 0, 列: targetRow,
          找不到的標籤: missing, KPI: kpi};
}

function backupAndClearShippingLog_(){
  // 包鎖：會把「出貨紀錄」整片清空，清空當下如果有人正在 appendLogRow，那筆出貨紀錄會消失。
  return withScriptLock_('backupAndClearShippingLog_', backupAndClearShippingLogLocked_);
}

function backupAndClearShippingLogLocked_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const lastRow = sh.getLastRow();
  const lastCol = sh.getLastColumn();
  if(lastRow < 2){ Logger.log('出貨紀錄目前沒有資料，略過備份與清空'); return; }

  // 順序很重要：一定要在清空出貨紀錄「之前」把當天數字記下來。
  // 本日出貨張數/件數/品質分佈全都是從出貨紀錄算的，清掉之後這些數字就永遠回不來了。
  // 包在 try 裡：統計失敗不該連帶讓備份跟清空也不做，那會讓明天的資料疊在今天的上面。
  try{
    const stats = appendDailyStats_();
    Logger.log('每日統計：' + JSON.stringify(stats));
  }catch(err){
    Logger.log('每日統計寫入失敗（不影響備份）：' + err);
    try{ appendSysLog_('每日統計寫入失敗', '', '', String(err)); }catch(e){}
  }

  const tz = ss.getSpreadsheetTimeZone();
  const fileName = Utilities.formatDate(new Date(), tz, 'yyyy_MM_dd') + '_已出貨備份';
  const allValues = sh.getRange(1, 1, lastRow, lastCol).getValues();

  const folder = DriveApp.getFolderById(SHIPPING_LOG_BACKUP_FOLDER_ID);
  const existing = folder.getFilesByName(fileName);
  while(existing.hasNext()){ existing.next().setTrashed(true); }

  const backupSs = SpreadsheetApp.create(fileName);
  const backupSh = backupSs.getSheets()[0];
  backupSh.setName(SHEET_LOG);
  backupSh.getRange(1, 1, allValues.length, lastCol).setValues(allValues);
  // 備份檔另開一頁放當天的儀表板數字：光看幾百列出貨明細看不出「這天整體如何」，
  // 而備份檔常常是事後唯一還留著的東西。
  try{
    const labels = readDashboardLabels_();
    if(labels){
      const statSh = backupSs.insertSheet('當日儀表板');
      const rows = [['指標', '數值']].concat(
        DAILY_STAT_FIELDS.map(function(f){
          const v = labels[f[0].trim()];
          return [f[1], v === undefined ? '' : v];
        })
      );
      statSh.getRange(1, 1, rows.length, 2).setValues(rows);
      statSh.getRange(1, 1, 1, 2).setFontWeight('bold').setBackground('#f3f3f3');
      statSh.setColumnWidth(1, 200);
    }
  }catch(err){
    Logger.log('備份檔的儀表板頁寫入失敗（不影響出貨紀錄備份）：' + err);
  }

  // 使用者要求重新規劃每日備份：原本只備份「出貨紀錄」，其他需要留下來備查的資料
  // （人員名單、調撥單、系統紀錄、揀貨紀錄、儲位異動紀錄、調撥驗收紀錄、訂單）
  // 完全沒有備份機制——調撥單/調撥驗收紀錄尤其是真的踩過的坑：舊做法（工作區
  // 「調撥驗收」分頁）每天20:30被範本還原清空，使用者自己留了一份手動備份，
  // 代表這件事已經咬過人（見SHEET_TRANSFER定義處的註解）。包在try裡：這段失敗
  // 不能連累出貨紀錄本身的備份+清空，那才是每天一定要準時完成的事。
  try{
    const auditResult = backupAuditSheets_(backupSs);
    Logger.log('備查資料備份：' + JSON.stringify(auditResult));
  }catch(err){
    Logger.log('備查資料備份失敗（不影響出貨紀錄備份）：' + err);
    try{ appendSysLog_('每日備查資料備份失敗', '', '', String(err)); }catch(e){}
  }
  // 備份完才搬：今晚的備份檔裡有完整的最近 7 天
  try{
    const ar = pickLogArchive_(backupSs);
    if(ar && ar.moved) appendSysLog_('揀貨紀錄封存', '', '', '搬 ' + ar.moved + ' 列到「' + SHEET_PICKLOG_ARCHIVE + '」，揀貨紀錄留 '
      + ar.kept + ' 列（最近 ' + PICKLOG_KEEP_DAYS + ' 天）' + (ar.archiveBackedUp ? '；封存分頁已整份放進今晚的備份檔' : ''));
    else if(ar && ar.busy) appendSysLog_('揀貨紀錄封存略過', '', '', '佇列正在寫入，明晚再搬');
  }catch(err){
    try{ appendSysLog_('揀貨紀錄封存失敗', '', '', String(err)); }catch(e){}
  }

  const backupFile = DriveApp.getFileById(backupSs.getId());
  folder.addFile(backupFile);
  DriveApp.getRootFolder().removeFile(backupFile); // 只留在指定資料夾，不要同時出現在雲端硬碟根目錄

  if(logNewestTop_()){
    // 新的在最上面是「插入列」寫進來的：只清內容的話，空白列每天多一天的量、永遠不會被用回來，
    // 分頁會一直長大。整段刪掉；至少留一列空白（不能把凍結列以外的列全刪光，會出錯）。
    // 顏色規則從第 1 列框起，刪列只會讓框縮回來，規則本身還在。
    if(sh.getMaxRows() <= lastRow) sh.insertRowsAfter(lastRow, 1);
    sh.deleteRows(2, lastRow - 1);
  } else {
    sh.getRange(2, 1, lastRow - 1, lastCol).clearContent(); // 只清內容，條件式格式規則不會被清掉，明天新資料一樣自動套色
  }
  Logger.log('已備份 '+(allValues.length-1)+' 列出貨紀錄到「'+fileName+'」，並清空出貨紀錄分頁準備明天使用。');
}

// ---------------- 每日備查資料備份（2026-08-21重新規劃）----------------
// 稽核發現：出貨紀錄有備份+清空，已出貨訂單有歸檔，但其他一樣是「留下來備查」
// 的資料完全沒有備份機制——人員名單被整份清空重寫時沒有任何備份；調撥單/
// 調撥驗收紀錄從來沒被備份過（雖然目前沒有排程會清掉它們，但這正是舊「調撥
// 驗收」工作區分頁被20:30範本還原沖掉、使用者得自己手動留一份備份的同一個坑，
// 見SHEET_TRANSFER定義處的註解）；系統紀錄/揀貨紀錄/儲位異動紀錄這三個稽核
// 日誌雖然沒被清空，但也完全沒有另外的備份保護。
//
// 兩種備份策略分開處理，不能一律「整份複製」也不能一律「只複製新增列」：
//   全量快照（人員/調撥單/訂單）：這幾份表格的「既有列」內容會被之後的操作
//   持續修改（人員被整批取代；調撥單的scannedQty/status會隨掃描更新；訂單的
//   status/claimedBy等欄位會一直變動），只備份「新增的列」會漏掉「舊列後來
//   怎麼變化」，所以每天整份複製一次目前的完整狀態。
//   累加式（系統紀錄/揀貨紀錄/儲位異動紀錄/調撥驗收紀錄）：這四份是純粹的
//   紀錄檔，一列寫入後內容不會再被修改，只需要備份「上次備份之後新增的列」，
//   用Script Properties記住上次備份到第幾列，不用每天把從第一天累積到現在的
//   全部歷史重複複製一次，備份檔才不會一年比一年肥大。
function getBackupRowMarker_(key){
  const v = PropertiesService.getScriptProperties().getProperty('backupRowMarker_' + key);
  return v ? Number(v) : 1;   // 預設1＝表頭那一列，代表這個key還沒備份過任何資料列
}
function setBackupRowMarker_(key, row){
  PropertiesService.getScriptProperties().setProperty('backupRowMarker_' + key, String(row));
}

// 全量快照：把來源分頁目前的完整內容（含表頭）整個複製成備份檔裡的新分頁。
function backupFullSheetInto_(backupSs, sheetName, header){
  const sh = getSheet(sheetName, header);
  const lastRow = sh.getLastRow();
  const lastCol = Math.max(sh.getLastColumn(), header.length);
  const dst = backupSs.insertSheet(sheetName);
  if(lastRow >= 1){
    const vals = sh.getRange(1, 1, lastRow, lastCol).getValues();
    dst.getRange(1, 1, vals.length, lastCol).setValues(vals);
  }
  return {列數: Math.max(lastRow - 1, 0)};
}

// 累加式：只把「上次備份之後新增的列」複製到備份檔的新分頁，並把記號往前推進。
// 第一次呼叫（還沒有記號）視為記號在第1列，等於這次會把目前累積的全部歷史都
// 備份一次——這是刻意的：第一次上線這個功能時，之前累積的資料也要被涵蓋到，
// 不能只從「今天開始」算，不然開始日之前的歷史就永遠沒有備份過。
function backupIncrementalSheetInto_(backupSs, sheetName, header){
  const sh = getSheet(sheetName, header);
  const lastRow = sh.getLastRow();
  const marker = getBackupRowMarker_(sheetName);
  const fromRow = Math.max(marker + 1, 2);
  if(lastRow < fromRow){
    setBackupRowMarker_(sheetName, Math.max(lastRow, 1));
    return {新增列數: 0};
  }
  const lastCol = Math.max(sh.getLastColumn(), header.length);
  const n = lastRow - fromRow + 1;
  const vals = sh.getRange(fromRow, 1, n, lastCol).getValues();
  const dst = backupSs.insertSheet(sheetName);
  dst.getRange(1, 1, 1, header.length).setValues([header]);
  dst.getRange(2, 1, n, lastCol).setValues(vals);
  setBackupRowMarker_(sheetName, lastRow);
  return {新增列數: n};
}

function backupAuditSheets_(backupSs){
  logQueueFlushScheduled_();   // 佇列裡的先寫進分頁再備份
  const results = {};
  // 揀貨紀錄改整份（2026-12-24）：12/10 起新的插在最上面，「從上次的列號往下抄」抄到的是被往下推的舊列，
  // 新的反而沒抄到；之後每晚還會把舊的搬去封存、列號更對不上。現在它只留最近 7 天（幾千列），
  // 每晚整份抄一次最簡單，而且每一列會連續被 7 個晚上的備份檔各收一次，漏一兩晚也不會缺。
  [['人員', SHEET_STAFF, STAFF_HEADER],
   ['調撥單', SHEET_TRANSFER, TRANSFER_HEADER],
   ['訂單', SHEET_ORDERS, ORDERS_HEADER],
   ['揀貨紀錄', SHEET_PICKLOG, PICKLOG_HEADER]
  ].forEach(function(t){
    try{ results[t[0]] = backupFullSheetInto_(backupSs, t[1], t[2]); }
    catch(err){ results[t[0]] = {error: String(err)}; }
  });
  [['系統紀錄', SHEET_SYSLOG, SYSLOG_HEADER],
   ['儲位異動紀錄', SHEET_LOCLOG, LOCLOG_HEADER],
   ['調撥驗收紀錄', SHEET_TRANSFERLOG, TRANSFERLOG_HEADER]
  ].forEach(function(t){
    try{ results[t[0]] = backupIncrementalSheetInto_(backupSs, t[1], t[2]); }
    catch(err){ results[t[0]] = {error: String(err)}; }
  });
  return results;
}

// 安全測試：不能直接呼叫backupAndClearShippingLog_來測——那會真的清空「今天」
// 的出貨紀錄，今天實際出貨的紀錄還沒結束就會被提早清掉，不能拿來當測試手段。
// 改成只測backupAuditSheets_本身：建一份用完即丟的暫存試算表當備份目標（不影響
// 「出貨紀錄」正式備份檔），對正式的來源分頁做唯讀彙整（backupFullSheetInto_/
// backupIncrementalSheetInto_都只有讀來源、寫入目標試算表，不會動到來源分頁
// 本身一個字）。累加式備份會推進Script Properties裡的標記，測試前後刻意存檔
// 還原，才不會讓「今晚真正排程要跑的備份」誤以為今天的資料已經備份過而漏掉。
function testBackupAuditSheets_(){
  const markerKeys = ['系統紀錄', '揀貨紀錄', '儲位異動紀錄', '調撥驗收紀錄'];
  const savedMarkers = {};
  markerKeys.forEach(function(k){ savedMarkers[k] = getBackupRowMarker_(k); });

  const testSs = SpreadsheetApp.create('TEST_backupAuditSheets_' + new Date().getTime());
  let result;
  try{
    result = backupAuditSheets_(testSs);
  }finally{
    markerKeys.forEach(function(k){ setBackupRowMarker_(k, savedMarkers[k]); });
    try{ DriveApp.getFileById(testSs.getId()).setTrashed(true); }catch(e){}
  }
  return result;
}

// ---------------- 每天的收尾維護 ----------------
// 訂單狀態會變：今天匯入時是「文山」的單，之後可能被改成山物出。
// （中華宅配 2026/12/8 起算本倉的單——中華調到文山再寄——不會被自動結案。）
// 篩選只擋新進來的，已經在我們系統裡的不會被擋掉，所以那些單會一直留在待出貨清單，
// 而那些貨根本不在文山，揀貨員看得到卻永遠找不到。之前就這樣累積了38張、最久的卡了三天。
//
// 所以每天收尾時自動結案一次。刻意排在晚上而不是每次同步就做：
// 訂單狀態白天可能來回變動，給它一整天的時間穩定下來再處理，不要一變就立刻結案。
// 每一筆都會寫進系統紀錄，可以回溯。
function dailyMaintenance_(){
  // 包鎖：archiveShippedOrders_ 會 deleteRow，刪列當下如果有人正在寫同一張表，
  // 列號會在對方讀取與寫入之間位移——那是比一般 lost update 更嚴重的錯誤。
  return withScriptLock_('dailyMaintenance_', function(){
    const closed = batchCloseOtherWarehouseOrders_();
    const archived = archiveShippedOrders_();
    // 調撥那兩張也一起搬。放在同一支排程、同一把鎖裡面，不要另外開一個排程——
    // 多一個排程就多一個每天固定時段佔住全域鎖的東西，那正是現在要解決的問題。
    const tDone = archiveTransferDone_();
    const tLog = archiveTransferLog_();
    const out = {自動結案: closed, 歸檔: archived, 調撥單歸檔: tDone, 驗收紀錄歸檔: tLog};
    Logger.log('每日維護完成：' + JSON.stringify(out));
    return out;
  });
}

// ---------------- 一次性設定用：在「訂單」分頁的「人工結案」欄裝下拉選單 ----------------
// 不是由文山實際掃描出貨的訂單（別的門市/倉庫已經出掉、缺貨取消、整張訂單取消），
// 主管直接在試算表這一欄用下拉選單挑一個原因，APP的待出貨清單就不會再顯示這張訂單，
// 但資料列留著不刪，之後要查「這張到底怎麼結掉的」看這一欄就知道。
// 選單範圍鋪到第1000列，之後新同步進來的訂單也一樣有下拉選單可以選，不用每次重跑。
// 顏色規則統一由 setupOrderSheetColors() 一次設定（兩邊分開設定的話會互相覆蓋掉對方的規則）。
function setupOrderManualCloseDropdown_(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const col = colOf(ORDERS_HEADER, 'manualClose');
  const range = sh.getRange(2, col, 999, 1); // 第2列到第1000列
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(MANUAL_CLOSE_OPTIONS, true)
    .setAllowInvalid(false)
    .setHelpText('不是由文山掃描出貨的訂單，選一個結案原因；選了之後APP待出貨清單就不會再顯示這張訂單。')
    .build();
  range.setDataValidation(rule);
  setupOrderSheetColors(); // 順便把顏色規則一起套上，不用再多跑一個函式
  Logger.log('已在「訂單」分頁第'+col+'欄（人工結案）裝好下拉選單：'+MANUAL_CLOSE_OPTIONS.join('／')+'，範圍第2~1000列。');
}

// ---------------- 「訂單」分頁的顏色規則（狀態整列上色 ＋ 人工結案單欄上色）----------------
// 兩組規則一定要在同一個函式裡一次設定完：Google試算表的條件式格式是「先符合的先套用」，
// 分兩次 setConditionalFormatRules() 後面那次會整組蓋掉前面那次的規則。
// 順序也很重要——人工結案那一欄的規則要排在整列規則前面，否則整列的底色會蓋過去，
// 就看不出那一欄挑的是哪一種結案原因了。
// 顏色跟「核對結果」燈號同一套語意：藍＝等待中、橘＝進行中/要留意、綠＝完成、紅＝取消。
function setupOrderSheetColors(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const colLetter = n => String.fromCharCode(64 + n);
  const numCols = ORDERS_HEADER.length;
  // 範圍不要寫死一個固定數字（寫死1000的話訂單累積超過就默默沒顏色，不會有任何錯誤訊息），
  // 改成依目前實際列數再多留200列緩衝，並且在 mergeOrders() 每次同步完重新套用一次，
  // 這樣不管訂單累積到幾列都不會漏掉，分頁被重建導致規則消失也會自動補回來。
  const lastRow = Math.max(sh.getLastRow(), 2);
  const numRows = Math.max(Math.min(lastRow - 1 + 200, sh.getMaxRows() - 1), 1);

  const closeCol = colOf(ORDERS_HEADER, 'manualClose');
  const closeRange = sh.getRange(2, closeCol, numRows, 1);
  const closeLetter = colLetter(closeCol);
  const statusLetter = colLetter(colOf(ORDERS_HEADER, 'status'));
  const fullRange = sh.getRange(2, 1, numRows, numCols);

  const rules = [];
  // 1. 人工結案欄（單欄，優先）
  const closeColor = {'出貨完成':'#cfe2f3', '缺貨取消':'#fce5cd', '取消訂單':'#f4cccc'};
  MANUAL_CLOSE_OPTIONS.forEach(opt=>{
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied(`=$${closeLetter}2="${opt}"`)
      .setBackground(closeColor[opt])
      .setRanges([closeRange])
      .build());
  });
  // 2. 已經人工結案的訂單整列打灰，一眼看出這張不用出（比狀態本身的顏色優先）
  rules.push(SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied(`=$${closeLetter}2<>""`)
    .setBackground('#e0e0e0')
    .setRanges([fullRange])
    .build());
  // 3. 依狀態整列上色。狀態欄存的是「待出貨 🔵」這種中文+燈號，用 LEFT() 只比對前面的中文字，
  //    取幾個字直接由標籤本身的長度算出來——不要寫死數字，不然哪天狀態改成四個字（例如「待出貨中」）
  //    比對就會不相等、顏色無聲無息消失。用 LEFT 而不是完整比對，是為了讓還沒加燈號的舊資料也吃得到。
  const statusColor = {'待出貨':'#cfe2f3', '掃描中':'#fce5cd', '已出貨':'#d9ead3'};
  Object.keys(statusColor).forEach(label=>{
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied(`=LEFT($${statusLetter}2,${label.length})="${label}"`)
      .setBackground(statusColor[label])
      .setRanges([fullRange])
      .build());
  });
  sh.setConditionalFormatRules(rules);
  Logger.log('已套用「訂單」分頁顏色規則：待出貨(藍)／掃描中(橘)／已出貨(綠)，人工結案整列打灰，'
    +'共'+rules.length+'條規則，範圍第2~'+(numRows+1)+'列。');
}

// ---------------- 一次性修復用：把「訂單」分頁既有的英文狀態值換成繁體中文 ----------------
// 程式本身英文中文都讀得懂（textToStatus兩種都吃），這個只是讓試算表看起來一致，
// 不跑也不會壞。已經是中文的列會跳過，可以放心重複執行。
function migrateOrderStatusToChinese_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if(!sh){ Logger.log('找不到「訂單」分頁'); return; }
  const lastRow = sh.getLastRow();
  if(lastRow < 2){ Logger.log('訂單分頁目前沒有資料列'); return; }
  const col = colOf(ORDERS_HEADER, 'status');
  const range = sh.getRange(2, col, lastRow-1, 1);
  const values = range.getValues();
  let changed = 0;
  // 英文代碼、純中文、中文+燈號 都先用 textToStatus() 轉回代碼，再統一寫成目前的標準寫法，
  // 所以不管跑幾次、之前是哪一種格式，跑完都會變成一致的「中文 + 燈號」。
  const out = values.map(([v])=>{
    const label = STATUS_LABELS[textToStatus(v)];
    if(label && label !== String(v||'').trim()){ changed++; return [label]; }
    return [v];
  });
  if(changed) range.setValues(out);
  Logger.log('已把 '+changed+' 列的狀態統一成「中文＋燈號」寫法（共'+values.length+'列）。');
}

// ---------------- 自動排程：已出貨訂單定期歸檔，避免「訂單」分頁無限長大 ----------------
// 已出貨的訂單原本要一直留著，才能在重新同步時被擋掉（skippedShipped），不然來源資料還在的話
// 會又被當成新訂單加回待出貨清單造成重複出貨——所以歸檔不能單看「已出貨」就搬走，一定要確認
// 這張訂單「已經不在來源資料裡了」，搬走之後才不可能被重新匯入。
// 三道保險，任何一道不過就整個略過不動，寧可晚幾天歸檔也不要誤刪造成重複出貨：
//   1. 來源鏡像分頁讀不到／沒有資料列 → 直接放棄（IMPORTRANGE載入中或壞掉時整份會是空的，
//      這時候每一張都會看起來「不在來源」，照做會把所有已出貨訂單一次全搬走）。
//   2. 訂單編號還出現在來源資料裡 → 留著。
//   3. 出貨完成時間距今未滿保留天數 → 留著（給來源資料一點延遲時間，也保留近期可查詢的資料）。
// 2026-08-17 從7天縮短到3天：即時資料裡累積了六百多筆已出貨訂單，是
// getState() 回傳807KB、每次開APP第一次抓資料要3.75秒的主因之一。
// 3天仍夠現場查最近出的貨，更久的歷史查Drive備份檔（每筆歸檔前都會先備份）。
const SHIPPED_ORDER_RETENTION_DAYS = 3;
const SHIPPED_ORDER_ARCHIVE_FOLDER_ID = '1fC7kFv-6ozYmrY1S_up55R_yslcu2qYE';
// 一次最多搬幾張。觸發器有 6 分鐘上限，超過就被砍，而且是「整批白做」。
const ARCHIVE_MAX_ROWS_PER_RUN = 400;
function archiveShippedOrders_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_ORDERS);
  if(!sh){ Logger.log('找不到「訂單」分頁'); return; }

  // 保險1：來源鏡像分頁一定要讀得到而且有資料，否則不做任何事
  const mirror = ss.getSheetByName(MIRROR_ORDER_SHEET_NAME);
  if(!mirror){ Logger.log('找不到「'+MIRROR_ORDER_SHEET_NAME+'」鏡像分頁，為安全起見略過歸檔'); return; }
  const mirrorValues = mirror.getDataRange().getValues();
  if(mirrorValues.length < 2){
    Logger.log('鏡像分頁目前沒有資料列（可能還在載入或IMPORTRANGE異常），為安全起見略過歸檔');
    return;
  }
  const mirrorHeader = mirrorValues[0];
  const iOrder = mirrorHeader.indexOf('訂單');
  if(iOrder < 0){ Logger.log('鏡像分頁找不到「訂單」欄，為安全起見略過歸檔'); return; }
  const stillInSource = {};
  for(let i = 1; i < mirrorValues.length; i++){
    const no = String(mirrorValues[i][iOrder]||'').trim();
    if(no) stillInSource[no] = true;
  }

  const cutoff = Date.now() - SHIPPED_ORDER_RETENTION_DAYS * 86400 * 1000;
  const rows = readOrderRows();
  const toArchive = rows.filter(r=>{
    if(r.status !== 'shipped') return false;                    // 只搬已出貨的
    if(stillInSource[String(r.orderNo||'').trim()]) return false; // 保險2：來源還有就留著
    const shippedAt = Date.parse(r.updatedAt);                   // 保險3：太新的留著
    if(isNaN(shippedAt) || shippedAt > cutoff) return false;
    return true;
  });
  if(!toArchive.length){ Logger.log('目前沒有符合歸檔條件的已出貨訂單，不動作。'); return {歸檔: 0, 剩餘待歸檔: 0}; }

  // 單次上限：萬一哪天又積出一大堆（或我沒想到的情況讓刪列變慢），也只會「這次少搬一點、
  // 明天接著搬」，不會變成「每天都跑到一半被 6 分鐘上限砍掉、一張都沒搬成、越積越多」。
  // 2026-10-01 現場實測就是卡在這個死循環：443 張符合條件卻一張都沒歸檔。
  // 由上而下排序，先搬最舊的。
  toArchive.sort(function(a, b){ return a._row - b._row; });
  const batch = toArchive.length > ARCHIVE_MAX_ROWS_PER_RUN
    ? toArchive.slice(0, ARCHIVE_MAX_ROWS_PER_RUN) : toArchive;
  const remaining = toArchive.length - batch.length;

  // 先備份再刪，備份失敗就會直接拋錯中斷，不會發生「刪掉了但沒備份成功」
  const tz = ss.getSpreadsheetTimeZone();
  const folder = DriveApp.getFolderById(SHIPPED_ORDER_ARCHIVE_FOLDER_ID);

  // 同名不能覆蓋。原本的做法是「同名就先丟進垃圾桶再建新的」——在「一天只跑一批」的
  // 年代那是對的（當天重跑等於重做同一件事，不該留兩份）。但加了 ARCHIVE_MAX_ROWS_PER_RUN
  // 之後，一天跑好幾批變成正常路徑，而每一批搬的是**不同的**訂單：第二批會把第一批
  // 400 張的備份丟進垃圾桶，可是那 400 張的資料列早就從訂單分頁刪掉了——備份就這樣沒了。
  // 2026-10-01 第一次實跑完 400 張、正要按第二次之前抓到的，差一步就真的弄丟。
  // 改成找一個還沒被用掉的檔名，絕不刪既有檔案。
  const baseName = Utilities.formatDate(new Date(), tz, 'yyyy_MM_dd') + '_已出貨訂單歸檔';
  let fileName = baseName;
  let seq = 1;
  while(folder.getFilesByName(fileName).hasNext()){
    seq++;
    fileName = baseName + '_第' + seq + '批';
  }

  const displayHeader = ORDERS_HEADER.map(h => HEADER_LABELS[h] || h);
  const archiveRows = batch.map(r=>
    ORDERS_HEADER.map(h=> h==='status' ? statusToText(r[h]) : r[h])
  );
  const archiveSs = SpreadsheetApp.create(fileName);
  const archiveSh = archiveSs.getSheets()[0];
  archiveSh.setName(SHEET_ORDERS);
  archiveSh.getRange(1, 1, 1, displayHeader.length).setValues([displayHeader]);
  archiveSh.getRange(2, 1, archiveRows.length, ORDERS_HEADER.length).setValues(archiveRows);
  const archiveFile = DriveApp.getFileById(archiveSs.getId());
  folder.addFile(archiveFile);
  DriveApp.getRootFolder().removeFile(archiveFile);
  SpreadsheetApp.flush();   // 備份內容先確實寫出去，再動原始資料

  // ⚠️ SpreadsheetApp.create() 會把「新建的那份」變成作用中試算表。後面所有靠
  // getActiveSpreadsheet() 取得目標的操作（包含 rebuildOrderDetailSheet_）就會跑到
  // 錯的試算表上去。而且那份備份檔的第一個分頁也叫「訂單」（上面 archiveSh.setName），
  // 名字一模一樣，所以不會拋任何錯——只是安安靜靜地對錯的表動手。
  //
  // 2026-10-13 現場的症狀完全吻合：deleteRows 呼叫 8 次、沒拋錯、沒逾時，
  // 原本那張「訂單」卻一列都沒少；同一批 400 張被備份了 25 次。
  // 而單獨測試刪列（diagnoseDeleteRows，沒有經過 create()）是正常的。
  //
  // 所以建完備份一定要把作用中試算表切回來，並且重新取得分頁 handle 再去刪列。
  SpreadsheetApp.setActiveSpreadsheet(ss);
  const shLive = ss.getSheetByName(SHEET_ORDERS);
  if(!shLive){
    Logger.log('⛔ 建完備份後重新取得「訂單」分頁失敗，為安全起見不刪任何列。備份檔：' + fileName);
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '建完備份後重新取得「訂單」分頁失敗'};
  }

  // 由下往上刪，不然刪掉一列之後下面的列號會往上跑，會刪錯列。
  //
  // 而且要把連號的列合併成一次 deleteRows(start, count)。原本是每一列各呼叫一次
  // deleteRow——443 列就是 443 次 RPC，在這張帶條件式格式與下拉選單的表上單次要
  // 100ms 以上，光刪列就 45 秒起跳，加上前後的 batchCloseOtherWarehouseOrders_ 與
  // rebuildOrderDetailSheet_ 就會撞到觸發器 6 分鐘上限被砍掉。被砍掉等於整批沒搬成，
  // 隔天積更多、更跑不完——2026-10-01 診斷出來的 443 張積壓就是這樣來的。
  // 已出貨的舊訂單在表上本來就大多是連號的，合併之後通常只剩個位數次呼叫。
  // 刪之前先把那幾列的訂單號讀回來對一次。列號是 readOrderRows() 當下拍的快照，
  // 中間若有任何流程動過這張表，列號就會錯位——而「照錯的列號刪」是這個系統最嚴重的
  // 資料錯誤（會把別人的訂單整列刪掉）。對不上就整批放棄，一列都不刪；備份檔已經建好，
  // 下一次重算一次就好，損失只是一個多餘的備份檔。
  // findOrderRow_ 從第一天就有這道「讀回來驗證」，刪列這條更危險的路徑反而沒有，是漏掉。
  const colOrderNo = colOf(ORDERS_HEADER, 'orderNo');
  const minRow = batch[0]._row, maxRow = batch[batch.length - 1]._row;
  const liveNos = shLive.getRange(minRow, colOrderNo, maxRow - minRow + 1, 1).getValues();
  const mismatches = [];
  batch.forEach(function(r){
    const live = String(liveNos[r._row - minRow][0] || '').trim();
    if(live !== String(r.orderNo || '').trim() && mismatches.length < 5){
      mismatches.push({列: r._row, 預期訂單號: String(r.orderNo || ''), 實際讀到: live});
    }
  });
  if(mismatches.length){
    Logger.log('⛔ 列號與訂單號對不上，整批放棄不刪（備份檔已建立，下次重算）：'
      + JSON.stringify(mismatches));
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '列號與訂單號對不上，為避免刪錯列而整批放棄', 對不上的範例: mismatches};
  }

  // 量測點：2026-10-13 現場出現「呼叫了 8 次 deleteRows、沒拋錯、卻一列都沒少」的狀況，
  // 連續 12 輪算出同一批 516 張。不要再憑推論，直接把每一步的 lastRow 記下來。
  // ---- 不刪列，改成「重寫保留的部分」 ----
  // deleteRows 在這條路徑上已經確認無效，而且是試到沒招為止才下的結論：
  //   單獨刪一列、分組刪、逐列刪、換新 handle、刪之前先暖機寫入——全部沒有作用；
  //   試算表 ID、分頁 ID、執行身分都正確；沒有任何保護範圍；沒拋錯、沒逾時；
  //   lastRow 連 1 都沒掉。而同樣的呼叫在 diagnoseMultiRowDelete 裡又每一次都成功。
  // 底層原因我沒有找出來。但不需要找出來也能把事情做對：歸檔要的是「訂單分頁變小」，
  // 不是「非得用 deleteRows 不可」。
  //
  // 改法：把要保留的列整理好，從第 2 列開始一次 setValues 寫回去，尾巴多出來的清空。
  // 列的「內容」往上搬，不動實體列。條件式格式與資料驗證都是以範圍設定的，改值不會
  // 讓它們跑掉；A1 的系統警語也不在改寫範圍內。
  const lastRowBefore = shLive.getLastRow();

  // 先確認這張表自從 readOrderRows() 之後沒有變動過。建備份檔那幾秒內如果有新訂單
  // 被寫進來（lastRow 變大），下面清尾巴就會把那筆新訂單一起清掉——那是真正的資料遺失。
  // 快照對不上就什麼都不做，備份檔留著，下一次重算一次即可。
  const snapshotLastRow = 1 + rows.length;
  if(lastRowBefore !== snapshotLastRow){
    Logger.log('⛔ 訂單分頁在備份期間被改動過（快照 lastRow ' + snapshotLastRow
      + '、現在 ' + lastRowBefore + '），這一批不動，下次重算。備份檔：' + fileName);
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '訂單分頁在建備份期間被改動過，為避免清掉新進訂單而整批放棄',
            快照lastRow: snapshotLastRow, 現在lastRow: lastRowBefore};
  }

  const archiveRowSet = {};
  batch.forEach(function(r){ archiveRowSet[r._row] = true; });
  const keep = rows.filter(function(r){ return !archiveRowSet[r._row]; });
  const keepValues = keep.map(function(r){
    return ORDERS_HEADER.map(function(h){ return h === 'status' ? statusToText(r[h]) : r[h]; });
  });

  if(keepValues.length){
    shLive.getRange(2, 1, keepValues.length, ORDERS_HEADER.length).setValues(keepValues);
  }
  const tailStart = 2 + keepValues.length;
  const tailCount = lastRowBefore - tailStart + 1;
  if(tailCount > 0){
    shLive.getRange(tailStart, 1, tailCount, ORDERS_HEADER.length).clearContent();
  }
  SpreadsheetApp.flush();

  // 寫完一定要讀回來驗證。這條路徑上「呼叫了卻沒有作用」已經發生過太多次，
  // 不能再相信「沒拋錯就是成功」。把保留下來的訂單號整欄讀回來，逐一跟預期比對。
  const lastRowAfterFlush = shLive.getLastRow();
  const expectLastRow = 1 + keepValues.length;
  let 內容對得上 = (lastRowAfterFlush === expectLastRow);
  let 第一個對不上的 = null;
  if(內容對得上 && keepValues.length){
    const backNos = shLive.getRange(2, colOrderNo, keepValues.length, 1).getValues();
    for(let k = 0; k < keep.length; k++){
      const want = String(keep[k].orderNo || '').trim();
      const got = String(backNos[k][0] || '').trim();
      if(want !== got){
        內容對得上 = false;
        第一個對不上的 = {第幾筆: k + 1, 列: k + 2, 預期: want, 實際: got};
        break;
      }
    }
  }

  const deleteCheck = {作法: '重寫保留列（不使用 deleteRows）',
                       寫入前lastRow: lastRowBefore, 寫入後lastRow: lastRowAfterFlush,
                       預期lastRow: expectLastRow,
                       應該要少幾列: batch.length,
                       實際少了幾列: lastRowBefore - lastRowAfterFlush,
                       保留幾列: keepValues.length, 清空尾巴幾列: Math.max(tailCount, 0),
                       這批的列號範圍: minRow + '~' + maxRow,
                       讀回來內容對得上嗎: 內容對得上,
                       第一個對不上的: 第一個對不上的,
                       作用中試算表: SpreadsheetApp.getActiveSpreadsheet().getName(),
                       寫的是哪張試算表: shLive.getParent().getName()};

  if(!內容對得上){
    // 讀回來跟預期不一樣：不管是整個沒寫進去、還是只寫了一部分，都不能當成歸檔成功。
    // 備份檔已經建好，原始資料也還在表上（最壞情況是尾巴多了幾列重複，下次會被重新
    // 算進待歸檔，不會遺失）。回報真話，讓人看得到到底發生什麼。
    Logger.log('⛔ 重寫後讀回來跟預期不符，這一批不算歸檔：' + JSON.stringify(deleteCheck, null, 2));
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '備份檔建好了，但重寫訂單分頁後讀回來跟預期不符',
            刪列實況: deleteCheck};
  }

  if(lastRowBefore - lastRowAfterFlush !== batch.length){
    // 內容逐筆對過了，列數還是對不上的話一樣不當成成功——寧可少算一次歸檔，
    // 也不要像 10/08~10/14 那樣連續一週回報「已歸檔 400 張」其實一列都沒少。
    Logger.log('⛔ 列數跟預期對不上，這一批不算歸檔：' + JSON.stringify(deleteCheck, null, 2));
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '備份檔建好了，但訂單分頁的列數跟預期對不上',
            刪列實況: deleteCheck};
  }
  // 刪列讓後面所有列號整體位移，訂單號→列號索引全部作廢。
  // findOrderRow_ 本來就會驗證訂單號、對不上自己重建，所以這裡漏清也不會寫錯資料；
  // 主動清掉只是省下「每個人下一次操作都各自撞一次過期索引再重建」的成本。
  try{ orderIndexCacheClear_(); }catch(err){ /* 清不掉就讓它自然過期，不影響正確性 */ }

  // flush 已經在刪列之後、量測點之前就做掉了（見上面的 deleteCheck）。
  // 為什麼一定要 flush：Apps Script 會把試算表的寫入緩衝起來批次送出，腳本被執行時間
  // 上限砍掉時「還沒送出的那批」會整個作廢。至少已經刪掉的要是真的刪掉了，
  // 隔天才能接著處理剩下的，不會回到「每天白做一次」。

  // 「訂單明細」只是方便在試算表裡肉眼看的衍生檢視，從訂單分頁就能重算出來。
  // 重建它失敗，絕不該把上面已經完成的歸檔一起拖下水——而在 flush 之前它正是這樣做的：
  // rebuildOrderDetailSheet_ 會整張重讀訂單、展開成一列一品項再整份重寫，訂單越多越慢，
  // 腳本在這裡被 6 分鐘上限砍掉時，前面還在緩衝區裡的刪列操作會整批作廢。
  // 實測 10/08~10/12 連續五天就是這樣：備份每天都建出來，刪列一列都沒生效，越積越慢。
  // 現在 flush 已經在前面，這個 try/catch 是第二道：就算它拋錯，歸檔仍然算數，
  // 下一次同步時 mergeOrders() 本來就會重建這張明細分頁。
  try{
    rebuildOrderDetailSheet_();
  }catch(err){
    Logger.log('歸檔已完成，但「訂單明細」分頁重建失敗（不影響歸檔結果，下次同步會重建）：' + err);
  }
  Logger.log('已歸檔 '+batch.length+' 張已出貨訂單到「'+fileName+'」並從訂單分頁移除'
    +'（條件：已出貨＋來源已無此訂單＋出貨滿'+SHIPPED_ORDER_RETENTION_DAYS+'天）；'
    +'（作法：重寫保留列，不使用 deleteRows）'
    +(remaining ? '；還有 '+remaining+' 張超過單次上限，明天這個時間接著搬。' : '。'));
  return {歸檔: batch.length, 剩餘待歸檔: remaining, 備份檔: fileName,
          刪列實況: deleteCheck};
}

// 試跑用：只計算「如果現在跑歸檔會搬走哪些訂單」，不動任何資料，直接把結果回傳成JSON。
// 正式跑 archiveShippedOrders_() 之前先用這個確認範圍對不對，比較安心。
function previewArchiveShippedOrders_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const mirror = ss.getSheetByName(MIRROR_ORDER_SHEET_NAME);
  if(!mirror) return {ok:false, reason:'找不到鏡像分頁，正式執行會直接略過不動作'};
  const mirrorValues = mirror.getDataRange().getValues();
  if(mirrorValues.length < 2) return {ok:false, reason:'鏡像分頁沒有資料列，正式執行會直接略過不動作'};
  const iOrder = mirrorValues[0].indexOf('訂單');
  if(iOrder < 0) return {ok:false, reason:'鏡像分頁找不到「訂單」欄，正式執行會直接略過不動作'};
  const stillInSource = {};
  for(let i = 1; i < mirrorValues.length; i++){
    const no = String(mirrorValues[i][iOrder]||'').trim();
    if(no) stillInSource[no] = true;
  }
  const cutoff = Date.now() - SHIPPED_ORDER_RETENTION_DAYS * 86400 * 1000;
  const rows = readOrderRows();
  const shipped = rows.filter(r=>r.status === 'shipped');
  const wouldArchive = [], keptInSource = [], keptTooNew = [];
  shipped.forEach(r=>{
    const no = String(r.orderNo||'').trim();
    if(stillInSource[no]){ keptInSource.push(no); return; }
    const shippedAt = Date.parse(r.updatedAt);
    if(isNaN(shippedAt) || shippedAt > cutoff){ keptTooNew.push(no + '（' + (r.updatedAt||'無出貨時間') + '）'); return; }
    wouldArchive.push(no);
  });
  return {
    ok: true,
    保留天數: SHIPPED_ORDER_RETENTION_DAYS,
    訂單總數: rows.length,
    已出貨: shipped.length,
    這次會歸檔: wouldArchive.length,
    會歸檔的訂單: wouldArchive,
    留著_來源還有這張: keptInSource.length,
    留著_出貨未滿保留天數: keptTooNew.length,
    留著的明細_未滿天數: keptTooNew.slice(0, 20)
  };
}

// ---------------- 「儀表板」分頁：即時營運概況 ----------------
// 刻意全部用「公式」而不是用腳本把數字算好寫進去：公式會在來源資料一變動就自動重算，
// 所以不需要另外排觸發器、也不用按重新整理，打開就是當下的狀況（這才叫即時）。
// 腳本只負責「把公式擺上去」，跑一次就好，之後不用再跑。
//
// 兩個關鍵的資料特性，公式都必須跟著配合，不然數字會錯：
//   1. 「狀態」欄存的是「待出貨 🔵」這種中文+燈號，所以比對一律用 "待出貨*" 萬用字元或 LEFT()。
//   2. 「出貨紀錄」是一列一品項，同一張訂單會佔好幾列；但「需求件數(R欄)」只填在該訂單的
//      第一列。所以要算「出貨了幾張訂單」就數 R 欄有值的列，不能直接數總列數（那是品項數）。
//
// 版面配置：會自動長高的區塊（掃描中/包貨人員/需注意紀錄）故意左右並排、都從第14列開始，
// 各自往下長也不會互相撞到；如果改成上下排，其中一個變長就會蓋掉下面那一區。
const SHEET_DASHBOARD = '儀表板';
// ---------------- 儀表板的「今天」（2026-12-24） ----------------
// 試算表的規則：公式裡有 TODAY()／NOW()，整本試算表任何一格被改，它就要重算一次。
// 儀表板有幾十個這種公式，每個都整欄掃訂單表（1,400 多列，逐列拆日期時間）、揀貨紀錄（8,000 多列）、
// 系統紀錄（8,000 多列），KPI 統計還有 120 個。12/24 揀貨送出寫進一格訂單，最後送出（等試算表算完）就要 9 秒，
// 揀貨完成也 9 秒——大家在寫入鎖後面排隊，前端「系統忙線」。
// 改成公式讀這一格（程式寫的日期），公式就只在它引用的資料變動時才重算：
// 揀貨送出只寫已揀品項、開始揀貨時間兩欄，儀表板沒有一個公式引用它們，就完全不用重算。
// 這一格由 5 分鐘排程檢查，換日才改（一天重算一次）。
const DASH_TODAY_CELL = 'AA1';
const DASH_TODAY_MIGRATE_PROP = 'dashTodayAnchorV1';
function dashTodayRef_(){ return "'" + SHEET_DASHBOARD + "'!$AA$1"; }
function dashTodayValue_(){
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const p = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd').split('/');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}
function dashTodayWrite_(sh){
  const r = sh.getRange(DASH_TODAY_CELL);
  r.setValue(dashTodayValue_());
  r.setNumberFormat('yyyy/MM/dd');
  r.setFontColor('#999999');
  r.setNote('今天的日期。儀表板、KPI統計的公式用這一格代替 TODAY()（TODAY() 會讓整本試算表每改一格就重算一次，拖慢揀貨出貨）。'
    + '\n程式每 5 分鐘檢查、換日才改，不要手動改或刪掉。');
}
// 5 分鐘排程：日期不對（換日、被清掉）才寫
function dashTodayTick_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_DASHBOARD);
  if(!sh) return false;
  const v = sh.getRange(DASH_TODAY_CELL).getValue();
  const want = dashTodayValue_();
  const same = Object.prototype.toString.call(v) === '[object Date]' && v.getFullYear() === want.getFullYear()
    && v.getMonth() === want.getMonth() && v.getDate() === want.getDate();
  if(same) return false;
  dashTodayWrite_(sh);
  return true;
}
// 部署後第一次排程：儀表板、KPI統計重建一次，公式換成讀這一格（做過就直接回）
function dashTodayMigrate_(){
  const props = PropertiesService.getScriptProperties();
  if(props.getProperty(DASH_TODAY_MIGRATE_PROP) === '1') return false;
  setupDashboardSheet_();
  try{ setupKpiSheet_(); }catch(err){ try{ appendSysLog_('KPI統計重建失敗', '', '', String(err)); }catch(e){} }
  props.setProperty(DASH_TODAY_MIGRATE_PROP, '1');
  try{ appendSysLog_('儀表板改用「今天」儲存格', '', '', '儀表板、KPI統計的公式不再用 TODAY()，改讀「' + SHEET_DASHBOARD + '」' + DASH_TODAY_CELL); }catch(e){}
  return true;
}
function dashTodayScheduled_(){
  try{ dashTodayMigrate_(); }catch(err){ try{ appendSysLog_('儀表板重建失敗', '', '', String(err)); }catch(e){} }
  try{ dashTodayTick_(); }catch(err){}
}

function setupDashboardSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_DASHBOARD);
  if(!sh) sh = ss.insertSheet(SHEET_DASHBOARD, 0); // 放在最前面，打開試算表第一眼就看到
  sh.clear();
  sh.clearConditionalFormatRules();
  // clear() 不會解除儲存格合併，一定要另外拆掉：不然改版面時（例如某個區塊從 J 欄搬到 G 欄）
  // 舊的合併會留在原地，跟新的合併範圍打架，畫面會亂掉。
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).breakApart();
  dashTodayWrite_(sh);   // 公式裡的「今天」都指向這一格，先寫好

  const O = "'訂單'";   // 來源分頁名稱有中文，公式裡要加單引號
  const G = "'出貨紀錄'";
  const M = "'文山出貨V2'"; // 來源鏡像：算「今天該出多少」要用它（我們的訂單分頁是累計的，不是當日）
  const SY = "'" + SHEET_SYSLOG + "'"; // 系統紀錄：人工修改訂單的紀錄從這裡撈
  // 「今天」不用 TODAY()：含 TODAY()/NOW() 的公式，試算表任何一格被改都會整個重算（見 dashTodayRef_）。
  const TD = dashTodayRef_();

  // ---- 標題 ----
  sh.getRange('A1').setValue('文山出貨　即時儀表板');
  sh.getRange('A1:O1').merge().setFontSize(18).setFontWeight('bold')
    .setBackground('#1c4587').setFontColor('#ffffff').setHorizontalAlignment('center');
  sh.getRange('A1').setNote([SYSTEM_SHEET_WARNING, '',
    '這頁另外全部是公式，手動改任何一格會把公式蓋掉、那一格就不會再自動更新。'].join('\n'));
  sh.getRange('A2').setFormula(
    '="資料即時連動，開啟或來源異動時自動更新　｜　本頁最後計算時間："&TEXT(NOW(),"yyyy/MM/dd HH:mm:ss")'
  );
  sh.getRange('A2:O2').merge().setFontColor('#666666').setHorizontalAlignment('center');

  // APP 連結。用 HYPERLINK() 而不是 setValue 一段網址文字：
  // 網址本身又長又醜，而且貼進儲存格後 Google 不一定會自動轉成可點的連結。
  // 兩個都放：正式網頁版是倉庫裝置在用的，Drive副本是網路連不到 GitHub 時的備援。
  sh.getRange('A3').setFormula(`=HYPERLINK("${APP_WEB_URL}","📱 開啟出貨確認APP（網頁版）")`);
  sh.getRange('A3:E3').merge().setFontSize(12).setFontWeight('bold')
    .setBackground('#e8f0fe').setVerticalAlignment('middle');
  sh.getRange('G3').setFormula(`=HYPERLINK("${APP_DRIVE_URL}","📄 APP備份檔（雲端硬碟）")`);
  sh.getRange('G3:H3').merge().setFontSize(10).setFontColor('#666666').setVerticalAlignment('middle');
  // 同一份試算表內跳分頁：gid 在執行時查，不要寫死——分頁被刪掉重建後 gid 會變，
  // 寫死的話連結會靜靜指到一個不存在的分頁。查不到就整格留白，不要留一個壞連結。
  const amendSheet = ss.getSheetByName(SHEET_AMEND);
  if(amendSheet){
    const amendUrl = ss.getUrl() + '#gid=' + amendSheet.getSheetId();
    sh.getRange('J3').setFormula(`=HYPERLINK("${amendUrl}","✏️ 前往「訂單修改」分頁")`);
    sh.getRange('J3:M3').merge().setFontSize(10).setFontColor('#666666').setVerticalAlignment('middle');
  }
  sh.setRowHeight(3, 26);

  // ---- 區塊標題樣式 ----
  // 一定要用 merge()，不能只 setValue：對多格範圍呼叫 setValue 會把同一段文字
  // 塞進範圍內「每一個」儲存格，標題就會重複顯示好幾次（J13:N13 會變成連續5個一樣的標題）。
  const sectionTitle = (a1, text)=>{
    const range = sh.getRange(a1);
    range.merge();
    range.setValue(text).setFontWeight('bold')
      .setBackground('#cfe2f3').setFontColor('#1c4587');
  };

  // ---- 1. 訂單即時概況（A4:B9）----
  // 四個狀態刻意做成「互斥」的（已出貨也要排除掉人工結案的，不然一張訂單會被算兩次），
  // 這樣四個數字加起來剛好等於訂單總數，看到不一致就知道是資料有問題，而不是統計方式的錯。
  // 這一區只講「現在」——待處理的工作，以及它們卡在誰身上。
  // 累計數字（已出貨／人工結案／訂單總數）另外分一段並標明，不要跟現況混在一起：
  // 它們是「訂單分頁裡累積了多少列」，會一直長到歸檔才減少，跟現場狀況無關。
  // 早先這裡把「今天的」（來自鏡像的文山可出／需調撥）跟「累計的」（山物出貨）並排，
  // 看起來可以互相比較，實際上時間範圍不同，是錯的。現在全部改用同一個來源、同一個時間範圍。
  sectionTitle('A4:B4', '📦 訂單即時概況（現在）');
  const pendingBy = cond => `=COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$M$2:$M,""${cond})`;
  const orderStats = [
    ['待出貨', pendingBy('')],
    ['　└ 文山', pendingBy(`,${O}!$L$2:$L,"文山"`)],
    // 中華宅配＝中華調到文山再寄，也算調撥
    ['　└ 調撥（待調入）', pendingBy(`,${O}!$L$2:$L,"調*"`) + '+' + pendingBy(`,${O}!$L$2:$L,"中華宅配"`).slice(1)],
    ['　└ 缺貨', pendingBy(`,${O}!$L$2:$L,"缺貨"`)],
    // 用相減補齊，確保三個細項加起來一定等於待出貨總數。
    // 細項湊不齊總數（實測差過1張，是訂單狀態空白的）會讓人整個不信任這張表，
    // 而且那一張反而是最該被看到的——狀態空白代表來源資料有問題。
    ['　└ 其他', '=MAX(0,$B$5-$B$6-$B$7-$B$8)'],
    // 揀完了但還沒開始掃描出貨的張數＝現在躺在包貨區等人包的量。
    // 這個數字持續變大就是包貨端塞住了，光看「待出貨」看不出來是揀不動還是包不動。
    // 欄位letter是照 ORDERS_HEADER 的順序數出來的：pickDoneAt 是第19個＝S欄。
    // （寫這行時先數成R欄，那是 itemsOverrideJson——這種錯不會報錯，只會算出一個看起來合理的數字。）
    ['已揀完待包', `=COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$M$2:$M,"",${O}!$S$2:$S,"<>")`],
    ['掃描中', `=COUNTIFS(${O}!$G$2:$G,"掃描中*",${O}!$M$2:$M,"")`],
    // 看門狗：正常應該一直是0。有數字代表有人用舊流程包貨（掃了物流籃但沒走本系統），
    // 每小時的自動結案會把它清掉，所以看到非0多半是剛發生、還沒輪到下一次同步。
    ['已進物流籃未結案', `=COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$M$2:$M,"",${O}!$N$2:$N,"已進*")`],
    ['待人工結案', `=COUNTIFS(${O}!$L$2:$L,"山物出",${O}!$M$2:$M,"")`],
    ['── 累計（未歸檔）──', ''],
    ['已出貨', `=COUNTIFS(${O}!$G$2:$G,"已出貨*",${O}!$M$2:$M,"")`],
    ['人工結案', `=COUNTA(${O}!$M$2:$M)`],
    ['訂單總數', `=COUNTA(${O}!$A$2:$A)`],
    // 累計數字要能自己說明「累計了多久」，不然看到566只會覺得「很多」，
    // 不知道那是三天還是三個月的量，也不知道什麼時候會降下來。
    // 訂單日期存的是「2026/8/5」這種純文字（欄位刻意設成文字格式避免被轉成日期型別），
    // 所以要先 DATEVALUE 轉回日期才能取最小／最大值。
    ['訂單日期範圍',
      `=IFERROR(TEXT(MIN(ARRAYFORMULA(IFERROR(DATEVALUE(${O}!$C$2:$C)))),"M/d")&" ~ "&`
      + `TEXT(MAX(ARRAYFORMULA(IFERROR(DATEVALUE(${O}!$C$2:$C)))),"M/d"),"-")`],
    // 只算「已出貨滿7天」這一個條件。實際歸檔還要求「來源已無此單」，那要比對鏡像、
    // 公式算起來慢又容易跟真正的歸檔邏輯對不起來，所以這裡只講得出口的那一半，
    // 完整規則寫在下面那行說明，不要讓人以為這個數字就是下次會被移走的量。
    ['已出貨滿7天',
      `=SUMPRODUCT((LEFT(${O}!$G$2:$G,3)="已出貨")*(IFERROR(INT(DATEVALUE(LEFT(${O}!$J$2:$J,10))`
      + `+TIMEVALUE(MID(${O}!$J$2:$J,12,8))+8/24)<=${TD}-7,0)))`]
  ];
  orderStats.forEach((r, i)=>{
    sh.getRange(5+i, 1).setValue(r[0]);
    sh.getRange(5+i, 2).setFormula(r[1]);
  });

  // 歸檔規則寫在數字旁邊，不要只留在程式碼註解裡——
  // 看儀表板的人才是需要知道「這些數字什麼時候會降下來」的人。
  // 列號用 orderStats 的長度算出來，不要寫死：先前寫死 A16，後來概況區多了兩列，
  // 這行就蓋掉了「訂單日期範圍」那一格，而且畫面上看起來只是少一列，很難察覺。
  const ruleRow = 5 + orderStats.length;
  // 明確擋一次：說明列一旦長到下半部的起始列（24），就會把區塊標題整個蓋掉，
  // 而且不會有任何錯誤訊息。寧可在這裡直接失敗，也不要產出一張看起來正常的壞儀表板。
  if(ruleRow >= 22) throw new Error('概況區項目太多（'+orderStats.length+'項），說明列會蓋到第22列的各賣場區塊，請先把下面的區塊往下移');
  sh.getRange(ruleRow, 1, 1, 2).merge();
  sh.getRange(ruleRow, 1).setValue([
      '⚠ 上半部（待出貨／掃描中／待人工結案）是「現在」的待處理量，含前幾天累積下來的，不是今天的量。',
      '歸檔規則：每天 19:30；已出貨滿 7 天且來源已無此單才移出'
    ].join('\n'))
    .setFontSize(10).setFontColor('#666666').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(ruleRow, 46);

  // ---- 2. 出貨品質（J4:K9）----
  // 都加上「R欄有值」的條件，才是以「訂單張數」為單位，不是品項列數
  // 出貨紀錄每晚20:00備份後會清空，所以這一區永遠是「今天累積到現在」的量，不是歷史總計。
  // 標題要寫清楚，不然早上看到一片0會以為是壞掉了。
  sectionTitle('G4:H4', '✅ 本日出貨品質');
  const qualityStats = [
    ['完成 🟢', `=COUNTIFS(${G}!$R:$R,">0",${G}!$U:$U,"完成*")`],
    ['錯誤 🔴', `=COUNTIFS(${G}!$R:$R,">0",${G}!$U:$U,"錯誤*")`],
    ['待核對 🔵', `=COUNTIFS(${G}!$R:$R,">0",${G}!$U:$U,"待核對*")`],
    ['人工修正數量', `=COUNTIFS(${G}!$R:$R,">0",${G}!$P:$P,"是*")`],
    ['出貨總張數', `=COUNTIF(${G}!$R:$R,">0")`]
  ];
  qualityStats.forEach((r, i)=>{
    sh.getRange(5+i, 7).setValue(r[0]);
    sh.getRange(5+i, 8).setFormula(r[1]);
  });

  // ---- 2b. 本日揀貨品質（G11:H16）----
  // 跟出貨品質同一欄、擺在它下面：兩個都是「今天做得好不好」，看的人視線不用跳。
  // 揀貨紀錄是累積的（不像出貨紀錄每晚清空），所以每一條都要自己篩今天。
  // 日期比對用 LEFT(...,10) 會踩到「2026/8/13」不補零的問題，改用 TEXT(DATEVALUE(...)) 正規化。
  const PL = "'" + SHEET_PICKLOG + "'";
  const plToday = `(IFERROR(INT(DATEVALUE(LEFT(${PL}!$A:$A,10)))=${TD},0))`;
  const plDone = `(${PL}!$I:$I="揀貨完成")`;
  sectionTitle('G11:H11', '🧺 本日揀貨品質');
  const pickStats = [
    ['完成 🟢', `=SUMPRODUCT(${plToday}*${plDone}*(LEFT(${PL}!$K:$K,2)="完成")*(ISERROR(SEARCH("修正",${PL}!$K:$K))))`],
    ['過程有修正 🟠', `=SUMPRODUCT(${plToday}*${plDone}*(ISNUMBER(SEARCH("修正",${PL}!$K:$K))))`],
    ['待調入 🟠', `=SUMPRODUCT(${plToday}*${plDone}*(LEFT(${PL}!$K:$K,3)="待調入"))`],
    ['漏點完成 🔴', `=SUMPRODUCT(${plToday}*${plDone}*(LEFT(${PL}!$K:$K,4)="漏點完成"))`],
    ['揀貨完成張數', `=SUMPRODUCT(${plToday}*${plDone})`]
  ];
  pickStats.forEach(function(r, i){
    sh.getRange(12 + i, 7).setValue(r[0]);
    sh.getRange(12 + i, 8).setFormula(r[1]);
  });
  sh.getRange('H12:H16').setFontSize(14).setFontWeight('bold').setHorizontalAlignment('center');

  // ---- 2c. 本日需注意的揀貨紀錄（V4起）----
  // 放在最右邊獨立一區：Q~T 是「需注意的出貨紀錄」的續接區、會往下長，
  // 兩個都無上限的區塊不能放同一欄。
  const V = 22; // V欄
  sectionTitle('V4:Y4', '⚠️ 本日需注意的揀貨紀錄');
  sh.getRange(5, V, 1, 4).setValues([['訂單號','揀貨人','揀貨結果','差異明細']])
    .setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange(6, V).setFormula(
    `=IFERROR(FILTER({${PL}!$B:$B,${PL}!$H:$H,${PL}!$K:$K,${PL}!$L:$L},`
    + `${PL}!$I:$I="揀貨完成",` + plToday.slice(1, -1) + `,`
    // 結果欄空白的是這個功能上線前留下的舊紀錄，不是「有問題」——
    // 不排除的話它們會因為「開頭不是完成」而全部被當成需注意，把真正要看的淹掉。
    + `${PL}!$K:$K<>"",`
    + `(LEFT(${PL}!$K:$K,2)<>"完成")+(ISNUMBER(SEARCH("修正",${PL}!$K:$K)))),"目前沒有需要注意的揀貨紀錄")`
  );
  sh.setColumnWidth(21, 24);                       // U：跟左邊的區塊隔開
  sh.setColumnWidth(22, 105); sh.setColumnWidth(23, 85);
  sh.setColumnWidth(24, 150); sh.setColumnWidth(25, 320);

  // ---- 3. 各賣場（第22列起，橫跨A~H）----
  // 位置：擺在上面三個區塊的下面、「目前掃描中」的上面，讓由上往下讀的順序是
  // 「整體概況 → 當日數據／品質 → 各賣場分解 → 現在誰在做什麼」。
  // 欄位配置要注意：A~H 之間夾著兩根24px的間隔欄（C、F，是上面三個區塊之間的視覺留白），
  // 所以六個資料欄放在 A/B/D/E/G/H，那兩根間隔欄剛好變成表格裡的分隔空白。
  // 用 UNIQUE+FILTER 抓出賣場，不寫死名稱，之後多了新品牌會自己出現。
  const SB = 22;                         // 區塊起始列
  const SC = ['A','B','D','E','G','H'];  // 六個資料欄（跳過間隔欄C、F）
  const SROWS = 8;                       // 最多列8個賣場
  const sr = function(i){ return SB + 2 + i; };
  sectionTitle('A'+SB+':H'+SB, '🏪 各賣場');
  sh.getRange('A'+(SB+1)+':H'+(SB+1)).setFontWeight('bold').setBackground('#f3f3f3');
  ['賣場','今日訂單','今日已出','待出貨','　└ 今日','　└ 前期'].forEach(function(t, i){
    sh.getRange(SC[i]+(SB+1)).setValue(t);
  });

  const today = 'TEXT(' + TD + ',"yyyy/M/d")';
  const shippedToday = `(IFERROR(INT(DATEVALUE(LEFT(${O}!$J$2:$J,10))+TIMEVALUE(MID(${O}!$J$2:$J,12,8))+8/24)=${TD},0))`;
  // 賣場欄可能是空的（實際發生過：有訂單同步進來時來源就沒填賣場／日期）。
  // 空白如果直接進清單，那一列會被下面的 IF($A="") 判成「沒有這個賣場」而整列消失，
  // 結果就是各賣場加總比概況區的待出貨少，而且少的那幾張完全看不見。
  // 這裡把空白換成「（未指定）」讓它現形，統計時再換回空字串去比對。
  //
  // 清單的來源條件必須涵蓋這一區會呈現的每一種數字，否則欄位會憑空少算：
  // 只用「有待出貨」抓賣場的話，某個賣場今天出完、待出貨歸零，它就整列消失，
  // 連帶它今天出的那幾張也從表上不見了——合計對不起來但看不出是誰的。（實際發生過。）
  // 所以：現在有待出貨 或 今天有新訂單 或 今天有出貨，三者任一就要列出來。
  // 條件相加後用 >0 轉回布林，FILTER 只接受布林/0-1，相加得到的 2 不能直接餵進去。
  sh.getRange('A'+sr(0)).setFormula(
    `=ARRAY_CONSTRAIN(IFERROR(UNIQUE(FILTER(ARRAYFORMULA(IF(${O}!$B$2:$B="","（未指定）",${O}!$B$2:$B)),`
    + `ARRAYFORMULA(((LEFT(${O}!$G$2:$G,3)="待出貨")*(${O}!$M$2:$M="")`
    + `+(${O}!$C$2:$C=${today})`
    + `+(LEFT(${O}!$G$2:$G,3)="已出貨")*(${O}!$M$2:$M="")*${shippedToday})>0))),"（無）"),${SROWS},1)`
  );
  // 逐列寫，不用 ARRAYFORMULA 包 SUMPRODUCT——後者在陣列展開時不會逐列broadcast，
  // 會整欄算出同一個值，是很容易忽略的錯。
  // 欄位順序照作業流程讀：今天進來多少 → 出了多少 → 還剩多少。
  // 注意「待出貨」是含前幾天累積的，不等於「今日訂單－今日已出」——
  // 這三個數字之間不該硬湊等式，各自回答不同問題。
  const storeCri = function(row){ return `IF($A${row}="（未指定）","",$A${row})`; };
  for(let i = 0; i < SROWS; i++){
    const row = sr(i);
    const guard = `IF($A${row}="",""`;
    // 今日訂單：訂單日期是今天的（日期欄存純文字，直接跟 TEXT(今天那一格) 比字串）
    sh.getRange(SC[1]+row).setFormula(
      `=${guard},COUNTIFS(${O}!$B$2:$B,${storeCri(row)},${O}!$C$2:$C,${today}))`
    );
    // 今日已出：出貨完成時間換算台灣時間是今天的
    sh.getRange(SC[2]+row).setFormula(
      `=${guard},SUMPRODUCT((${O}!$B$2:$B=${storeCri(row)})*(LEFT(${O}!$G$2:$G,3)="已出貨")*(${O}!$M$2:$M="")`
      + `*${shippedToday}))`
    );
    // 待出貨：現在還沒出的（含前幾天累積）
    sh.getRange(SC[3]+row).setFormula(
      `=${guard},COUNTIFS(${O}!$B$2:$B,${storeCri(row)},${O}!$G$2:$G,"待出貨*",${O}!$M$2:$M,""))`
    );
    // 待出貨再拆成「今日進來的」與「前期累積的」，兩個數字相加要等於左邊的待出貨，
    // 對不起來就是資料有問題——這一欄的作用就是讓人一眼查得出來。
    sh.getRange(SC[4]+row).setFormula(
      `=${guard},COUNTIFS(${O}!$B$2:$B,${storeCri(row)},${O}!$G$2:$G,"待出貨*",${O}!$M$2:$M,"",${O}!$C$2:$C,${today}))`
    );
    // 前期刻意用 SUMPRODUCT 而不是 COUNTIFS 的 "<>今天"：
    // COUNTIFS 的不等於條件會把空白日期整個排除掉，日期一旦缺漏，今日+前期就會小於待出貨總數，
    // 反而讓查驗用的欄位自己先失準。SUMPRODUCT 下空白≠今天成立，會被歸進前期（當成舊單），
    // 兩欄相加才保證等於總數。
    sh.getRange(SC[5]+row).setFormula(
      `=${guard},SUMPRODUCT((${O}!$B$2:$B=${storeCri(row)})*(LEFT(${O}!$G$2:$G,3)="待出貨")*(${O}!$M$2:$M="")`
      + `*(${O}!$C$2:$C<>${today})))`
    );
  }
  sh.getRange(SC[4]+sr(0)+':'+SC[5]+sr(SROWS-1)).setFontColor('#666666');

  // 合計列刻意不用 SUM()——那樣只是把上面幾列再抄一次，上面漏掉什麼它就跟著漏掉什麼。
  // 這裡改成各自對整張訂單分頁重算，於是它跟明細的差額就代表「有訂單沒被列進來」
  // （賣場超過8個被截斷，或出現預期外的賣場值），數字自己會把問題講出來。
  // 待出貨的合計也應該等於上面概況區的「待出貨」，兩區對不起來就是有一邊算錯。
  const tot = SB + 2 + SROWS;
  sh.getRange(SC[0]+tot).setValue('合計（全表）');
  sh.getRange(SC[1]+tot).setFormula(`=COUNTIF(${O}!$C$2:$C,${today})`);
  sh.getRange(SC[2]+tot).setFormula(
    `=SUMPRODUCT((LEFT(${O}!$G$2:$G,3)="已出貨")*(${O}!$M$2:$M="")*${shippedToday})`
  );
  sh.getRange(SC[3]+tot).setFormula(`=COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$M$2:$M,"")`);
  sh.getRange(SC[4]+tot).setFormula(`=COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$M$2:$M,"",${O}!$C$2:$C,${today})`);
  sh.getRange(SC[5]+tot).setFormula(
    `=SUMPRODUCT((LEFT(${O}!$G$2:$G,3)="待出貨")*(${O}!$M$2:$M="")*(${O}!$C$2:$C<>${today}))`
  );
  sh.getRange('A'+tot+':H'+tot).setFontWeight('bold')
    .setBorder(true, null, null, null, null, null, '#999999', SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange(SC[4]+tot+':'+SC[5]+tot).setFontColor('#666666');
  const snote = tot + 1;
  sh.getRange('A'+snote+':H'+snote).merge();
  sh.getRange('A'+snote).setValue(
      '「待出貨」含前期累積，不等於「今日訂單－今日已出」；右邊兩欄就是它的今日／前期拆解。')
    .setFontSize(10).setFontColor('#666666').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(snote, 32);

  // ---- 3b. 當日數據（J4:K9）----
  // 「今日已出貨」不能直接拿更新時間的前10碼比對日期：那個欄位存的是UTC的ISO字串
  // （2026-08-10T03:00:00Z），台灣是UTC+8，所以台灣時間早上8點前完成的出貨，
  // UTC日期還停在前一天，直接比字串會少算。這裡先把ISO拆成日期+時間、加8小時換成台灣時間再比。
  // 出貨紀錄每晚清空，所以那幾項直接統計整張表就等於當日數字，不用再另外篩日期。
  sectionTitle('D4:E4', '📅 當日數據');
  const todayStats = [
    ['今日新進訂單', `=COUNTIF(${O}!$C$2:$C,TEXT(${TD},"yyyy/M/d"))`],
    ['今日已出貨（張）',
      `=SUMPRODUCT((LEFT(${O}!$G$2:$G,3)="已出貨")*(${O}!$M$2:$M="")*(IFERROR(INT(DATEVALUE(LEFT(${O}!$J$2:$J,10))`
      + `+TIMEVALUE(MID(${O}!$J$2:$J,12,8))+8/24)=${TD},0)))`],
    ['今日出貨（件）', `=SUM(${G}!$J:$J)`],
    ['今日掃描品項列數', `=MAX(0,COUNTA(${G}!$B:$B)-1)`],   // 整欄含表頭那一格，扣掉
    ['今日已進物流籃',
      `=SUMPRODUCT((LEFT(${O}!$N$2:$N,5)="已進物流籃")*(${O}!$M$2:$M="")*(IFERROR(INT(DATEVALUE(LEFT(${O}!$J$2:$J,10))`
      + `+TIMEVALUE(MID(${O}!$J$2:$J,12,8))+8/24)=${TD},0)))`],
    ['今日未進物流籃', '=MAX(0,$E$6-$E$9)'],
    ['今日換貨待補正', `=COUNTIFS(${G}!$R:$R,">0",${G}!$U:$U,"換貨出貨*")`],
    // 今天該由我們出的訂單數：從鏡像算（來源每晚重置，整份就是當日的量）。
    // 不能再引用上面概況區的格子——那一區已經改成「現在的待處理」，不是「今天應出」。
    ['今日應出（單）',
      `=IF(SUMPRODUCT(--((${M}!$S$2:$S="文山")+(LEFT(${M}!$S$2:$S,1)="調")))=0,0,`
      + `COUNTA(UNIQUE(FILTER(${M}!$E$2:$E,(${M}!$S$2:$S="文山")+(LEFT(${M}!$S$2:$S,1)="調")))))`],
    // 未出再依出貨地拆開，看得出「還沒出的那些卡在誰身上」。
    // 這兩項刻意不叫「今日未出」——公式裡沒有任何日期條件，算的是「現在所有還沒出的」，
    // 含前幾天累積下來的。原本掛著「今日」兩個字擺在當日數據區裡，會被讀成今天的量
    // （實際查過：文山12張裡有6張是5天前的），標籤跟數字對不起來比沒有這個數字更糟。
    ['未出（單）-文山 ⚠含前期', `=COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$L$2:$L,"文山",${O}!$M$2:$M,"")`],
    ['未出（單）-調撥 ⚠含前期', `=COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$L$2:$L,"調*",${O}!$M$2:$M,"")`
      + `+COUNTIFS(${O}!$G$2:$G,"待出貨*",${O}!$L$2:$L,"中華宅配",${O}!$M$2:$M,"")`],
    // 山物出／中華宅配改從鏡像算，不能再從我們的「訂單」分頁算：
    // 訂單匯入是照「文山＋調撥」篩選的，那兩種狀態的訂單根本不會進來，
    // 分頁裡僅存的38張是加篩選以前的舊資料、而且都已經結案，公式永遠回0。
    // 一個永遠是0的數字比沒有更糟——它看起來像「今天對方沒有單」，其實是量不到。
    // 鏡像是來源當日全量（每晚重置），這兩個數字才真的是今天的。
    ['今日山物出（單）',
      `=IF(SUMPRODUCT(--(${M}!$S$2:$S="山物出"))=0,0,`
      + `COUNTA(UNIQUE(FILTER(${M}!$E$2:$E,${M}!$S$2:$S="山物出"))))`],
    ['今日中華宅配（單）',
      `=IF(SUMPRODUCT(--(${M}!$S$2:$S="中華宅配"))=0,0,`
      + `COUNTA(UNIQUE(FILTER(${M}!$E$2:$E,${M}!$S$2:$S="中華宅配"))))`]
  ];
  todayStats.forEach((r, i)=>{
    sh.getRange(5+i, 4).setValue(r[0]);
    sh.getRange(5+i, 5).setFormula(r[1]);
  });
  // 備註列跟著項目數量走，之後增減項目不用回頭改列號（先前寫死列號害說明被蓋掉過一次）
  const todayNoteRow = 5 + todayStats.length;
  sh.getRange(todayNoteRow, 4, 1, 2).merge();
  sh.getRange(todayNoteRow, 4).setValue([
      '除了標「⚠含前期」的兩項，本區都只算今天。',
      '山物出／中華宅配來自來源鏡像（當日全量）；山物出不是本倉出貨，中華宅配是調到文山再寄。'
    ].join('\n'))
    .setFontSize(10).setFontColor('#666666').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(todayNoteRow, 46);

  // ---- 4. 目前掃描中（A13 起，往下長）----
  // 下半部從第24列開始，不是緊貼著上面。上面的概況區是會長的（每加一個指標就多一列，
  // 說明文字又跟在最後一列的下一列），先前就發生過說明文字長到蓋掉別的內容。
  // 留4列緩衝，概況區還能再加4個指標都不會撞到這裡。
  sectionTitle('A36:E36', '🟠 目前掃描中（誰正在處理哪張）');
  sh.getRange('A37:E37').setValues([['訂單號','賣場','認領人','認領時間','已經過(分鐘)']])
    .setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange('A38').setFormula(
    `=IFERROR(FILTER({${O}!$A$2:$A,${O}!$B$2:$B,${O}!$H$2:$H,${O}!$I$2:$I},LEFT(${O}!$G$2:$G,3)="掃描中"),"目前沒有人在掃描")`
  );
  // 認領時間存的是 ISO 字串（2026-08-07T04:58:45.545Z），拆出日期跟時間再組回來，
  // 加 8/24 換成台灣時間，跟 NOW() 相減得到已經過幾分鐘。格式不合就顯示空白不要噴錯。
  // 用分鐘不用小時：時限是30分鐘，顯示「0.3小時」看不出離逾時還有多久。
  sh.getRange('E38').setFormula(
    '=ARRAYFORMULA(IF(D38:D53="","",IFERROR(ROUND((NOW()-(DATEVALUE(LEFT(D38:D53,10))+TIMEVALUE(MID(D38:D53,12,8))+8/24))*1440,0),"")))'
  );

  // ---- 5. 今日包貨人員（G13 起，往下長）----
  sectionTitle('G36:H36', '👤 本日包貨人員出貨張數');
  sh.getRange('G37:H37').setValues([['包貨人員','出貨張數']])
    .setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange('G38').setFormula(
    `=IFERROR(UNIQUE(FILTER(${G}!$L:$L,ISNUMBER(${G}!$R:$R),${G}!$R:$R>0)),"（尚無出貨）")`
  );
  // 這裡的 G26:G41 一定要跟上面 G26 的清單起點對齊。先前把整個下半部往下移4列時
  // 漏改這一行（還停在 G22:G37），結果姓名在26列起、張數卻從28列起，
  // 每個人被配到別人的數字——而且看起來完全正常，不會有任何錯誤訊息。
  sh.getRange('H38').setFormula(
    `=ARRAYFORMULA(IF(G38:G53="","",COUNTIFS(${G}!$L:$L,G38:G53,${G}!$R:$R,">0")))`
  );

  // ---- 6. 需要注意的出貨紀錄（J13 起，往下長）----
  // 直接用核對結果裡的燈號來篩：紅燈(錯誤)或橘燈(有人工介入)的才列出來，
  // 不用再自己組一堆條件，燈號本身就是既有的分類結果。
  // 這一區只有12列的高度可用（第6~17列，第22列就是各賣場區塊，長過頭會直接蓋掉它），
  // 但出貨異常多的那天不只12筆。與其叫人自己去翻「出貨紀錄」分頁，不如往右邊接著排：
  // 第13~24筆放在 Q~T 欄，同樣12列。想看的人往右捲就好，不用切分頁、不用自己再篩一次。
  const flagged = `FILTER({${G}!$B:$B,${G}!$L:$L,${G}!$U:$U,${G}!$W:$W},ISNUMBER(${G}!$R:$R),${G}!$R:$R>0,`
    + `ISNUMBER(SEARCH("🔴",${G}!$U:$U))+ISNUMBER(SEARCH("🟠",${G}!$U:$U)))`;
  const flaggedHeader = [['訂單號','包貨人員','核對結果','差異明細']];
  sectionTitle('J4:O4', '⚠️ 本日需注意的出貨紀錄（紅燈／橘燈）　1~12 筆');
  sh.getRange('J5:M5').setValues(flaggedHeader).setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange('J6').setFormula(
    `=ARRAY_CONSTRAIN(IFERROR(${flagged},"目前沒有需要注意的紀錄"),12,4)`
  );
  // 續接區：第13筆以後全部列出來，不設上限。Q欄以右往下沒有別的區塊，
  // 愛長多長都不會蓋到東西——左邊那一區之所以要限制12列，是因為第22列就是別的區塊。
  // 用 QUERY 的 offset 跳過前12筆：CHOOSEROWS 在筆數不足時會整個回錯誤，
  // offset 少於總筆數時只是回空的，剛好是這裡要的行為（沒有第13筆就什麼都不顯示）。
  sectionTitle('Q4:T4', '　（續）第 13 筆以後');
  sh.getRange('Q5:T5').setValues(flaggedHeader).setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange('Q6').setFormula(`=IFERROR(QUERY(${flagged},"offset 12",0),"")`);
  // 左邊滿12筆時指路到右邊。寫成公式而不是固定文字：沒有溢位時整格是空的，
  // 不會有一行永遠掛在那裡講一件今天沒發生的事。
  sh.getRange('J18').setFormula(
    `=IF(IFERROR(ROWS(${flagged}),0)>12,"↗ 第13筆以後接在右邊（Q欄起），共 "&ROWS(${flagged})&" 筆","")`
  );
  sh.getRange('J18').setFontSize(9).setFontColor('#999999');

  // ---- 6. 本日訂單修改（J40 起）----
  // 人工改過的訂單要能一眼看到是誰、改了什麼、為什麼——這是所有「出貨內容跟原訂單不一樣」
  // 的源頭，客訴回頭查的第一站。資料直接讀系統紀錄，不另外存一份，避免兩邊對不起來。
  // 位置跟左邊的「各賣場」對齊（同樣第22列起）：兩區都是「當天的分解」，
  // 擺在同一條水平線上，一眼掃過去是同一層資訊。
  // 這一區底下（J欄第24列以後）沒有別的區塊，所以也不用限制筆數。
  sectionTitle('J22:O22', '✏️ 本日訂單修改（缺貨／改單／盤差）');
  sh.getRange('J23:L23').setValues([['時間','訂單號','修改內容（含原因）']])
    .setFontWeight('bold').setBackground('#f3f3f3');
  sh.getRange('J24').setFormula(
    `=IFERROR(CHOOSECOLS(FILTER(${SY}!$A$2:$E,${SY}!$B$2:$B="訂單品項人工修改",`
    + `LEFT(${SY}!$A$2:$A,10)=TEXT(${TD},"yyyy/MM/dd")),1,3,5),"（今日尚無訂單修改）")`
  );

  // ---- 版面 ----
  sh.setColumnWidth(1, 130); sh.setColumnWidth(2, 90);
  sh.setColumnWidth(3, 24);
  sh.setColumnWidth(4, 155); sh.setColumnWidth(5, 100); // D欄放當日數據的標籤，字比較長
  sh.setColumnWidth(6, 24);
  sh.setColumnWidth(7, 145); sh.setColumnWidth(8, 100); // G欄放出貨品質標籤
  sh.setColumnWidth(9, 24);
  sh.setColumnWidth(10, 105); sh.setColumnWidth(11, 85); sh.setColumnWidth(14, 75); sh.setColumnWidth(15, 75);
  sh.setColumnWidth(16, 24); // P：續接區前面的間隔欄
  sh.setColumnWidth(17, 105); sh.setColumnWidth(18, 85); sh.setColumnWidth(19, 260); sh.setColumnWidth(20, 340); // Q~T：需注意續接區
  sh.setColumnWidth(12, 260); sh.setColumnWidth(13, 340);
  sh.getRange('B5:B13').setFontSize(14).setFontWeight('bold').setHorizontalAlignment('center');
  sh.getRange('E5:E16').setFontSize(14).setFontWeight('bold').setHorizontalAlignment('center');
  sh.getRange('H5:H9').setFontSize(14).setFontWeight('bold').setHorizontalAlignment('center');
  sh.setFrozenRows(2);

  // 待出貨數字上色：0張是綠的（都出完了），越多越要注意。
  // 錯誤筆數在「本日出貨品質」區的第2列（H6），只要不是0就標紅。
  sh.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberGreaterThan(0).setBackground('#fce5cd').setRanges([sh.getRange('B5')]).build(),
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberEqualTo(0).setBackground('#d9ead3').setRanges([sh.getRange('B5')]).build(),
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberGreaterThan(0).setBackground('#f4cccc').setRanges([sh.getRange('H6')]).build(),
    // 今日未進物流籃只要不是0就標橘：有貨包好了還沒送出去，要有人去處理
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberGreaterThan(0).setBackground('#fce5cd').setRanges([sh.getRange('E11')]).build(),
    // 已進物流籃是好事，0張以上就標綠
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberGreaterThan(0).setBackground('#d9ead3').setRanges([sh.getRange('E9')]).build(),
    // 有換貨待補正就標橘，提醒客服要去處理
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberGreaterThan(0).setBackground('#fce5cd').setRanges([sh.getRange('E11')]).build(),
    // 未出（文山）：還有東西沒出就標橘，全部出完轉綠
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberGreaterThan(0).setBackground('#fce5cd').setRanges([sh.getRange('E13:E16')]).build(),
    SpreadsheetApp.newConditionalFormatRule()
      .whenNumberEqualTo(0).setBackground('#d9ead3').setRanges([sh.getRange('E13:E16')]).build()
  ]);

  Logger.log('「儀表板」分頁已建立（公式驅動，資料異動自動重算，不需要排程）。');
}

// 驗證用：把儀表板算完的實際顯示值原封不動回傳，用來確認公式有沒有算錯／標題有沒有掉。
// （用試算表的CSV匯出檢查會踩到型別推斷的坑：整欄是數字時，同一欄的文字標題會被匯出成空白，
// 看起來像標題不見了，其實只是匯出格式的問題——所以要直接讀儲存格才算數。）
// 1→A、27→AA。debug輸出用，欄號超過26時用 String.fromCharCode(65+j) 會跑出 [ \ ] 之類的符號。
function colLetter_(n){
  let out = '';
  while(n > 0){ const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = (n - 1 - r) / 26; }
  return out;
}
function debugReadDashboard_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_DASHBOARD);
  if(!sh) return {error:'找不到儀表板分頁'};
  const values = sh.getRange(1, 1, 50, 25).getDisplayValues();
  const out = [];
  values.forEach((row, i)=>{
    const cells = [];
    row.forEach((v, j)=>{
      if(String(v).trim()) cells.push(colLetter_(j+1) + (i+1) + '=' + v);
    });
    if(cells.length) out.push(cells.join('  |  '));
  });
  return out;
}

// ---------------- 同步回舊的「文山核對 工作區－訂單」核對表單 ----------------
// 這份是使用者原本在用的舊核對表單，裡面還有出貨核對A/B、國際碼、包貨人員名單等
// 別人在用的工作表，所以這裡的寫入範圍刻意壓到最小，規則如下（不要為了方便就放寬）：
//   1. 只開「訂單」這一個分頁，其他分頁一律不碰。
//   2. 只寫「核對狀態(F欄)」跟右半部的結果區(I~R欄)。左半部 A~E（訂單號/賣場/寄送方式/
//      需求件數/訂單狀態）是他們自己的來源資料，絕對不寫。
//   3. 一律用「訂單號」比對後寫回該列，不用列號對應——對方的排序隨時可能變，
//      用列號會整批寫到錯的訂單上。
//   4. 不新增列、不刪除列、不排序。對方有幾列就處理幾列。
const NATIVE_SHEET_ID = '1vCCJS_iHZDUnoFFjnqiT-ZySwCoKFxx4HXRwqrmtVmU';
const NATIVE_ORDER_TAB = '訂單';

// 我們的出貨紀錄每晚清空，所以只有「今天」出的貨查得到完整核對結果與差異明細。
// 先前出貨的訂單明細已經進了雲端硬碟備份檔，線上查不到 —— 那種情況據實寫成
// 「已出貨（明細已歸檔）」，不要假裝有完整核對結果，也不要留著「待核對」讓人以為還沒處理。
function buildNativeStatusMap_(){
  const map = {};
  // 1) 先鋪底：訂單分頁的狀態（涵蓋所有訂單，包含明細已歸檔的）
  readOrderRows().forEach(r=>{
    const no = String(r.orderNo||'').trim();
    if(!no) return;
    const closed = String(r.manualClose||'').trim();
    if(closed){ map[no] = {status: '人工結案：'+closed}; return; }
    if(r.status === 'shipped') map[no] = {status: '已出貨（明細已歸檔）'};
    else if(r.status === 'scanning') map[no] = {status: '掃描中'};
    // pending 不寫，讓對方維持原本的「待核對」
  });
  // 2) 再用出貨紀錄覆蓋：有當日明細的，換成完整的核對結果
  const logRows = readRows(SHEET_LOG, LOG_HEADER);
  // 同一張單出過兩次（退回重出）以最新那次為準：舊排法最新在最下面（後面蓋前面），
  // 新的在最上面時倒過來讀，一樣是最新那次最後寫進去
  if(logNewestTop_()) logRows.reverse();
  logRows.forEach(r=>{
    if(!(Number(r.requiredCount) > 0)) return; // 只取每張訂單的第一列（需求件數只填在第一列）
    const no = String(r.orderNo||'').trim();
    if(!no) return;
    map[no] = {
      status: String(r.checkResult||'').trim(),
      time: String(r.time||''), store: String(r.store||''),
      shipMethod: String(r.shipMethod||''),
      required: r.requiredCount, scanned: r.scannedCount,
      detail: String(r.differenceDetails||'')
    };
  });
  return map;
}

function syncNativeOrderSheet_(){
  const map = buildNativeStatusMap_();
  const ss = openSheetMemo_(NATIVE_SHEET_ID);
  const sh = ss.getSheetByName(NATIVE_ORDER_TAB);
  if(!sh){ Logger.log('舊核對表單找不到「'+NATIVE_ORDER_TAB+'」分頁，略過'); return {ok:false, reason:'找不到分頁'}; }
  const lastRow = sh.getLastRow();
  if(lastRow < 2){ Logger.log('舊核對表單沒有資料列，略過'); return {ok:false, reason:'沒有資料列'}; }

  const orderNos = sh.getRange(2, 1, lastRow-1, 1).getValues();      // A欄：目前訂單
  const statusCol = sh.getRange(2, 6, lastRow-1, 1).getValues();     // F欄：核對狀態

  // 右半部先把「已經在表上的明細」讀回來，用訂單編號(K欄)當key保留。
  // 這一步是必要的：我們的出貨紀錄每晚清空，隔天再同步時對前幾天的訂單已經拿不出明細了，
  // 如果直接整塊清掉重寫，等於把先前好不容易回填上去的結果洗掉——備份檔裡雖然還有，
  // 但這張表上就消失了。所以改成「有新資料才覆蓋，沒有就保留原樣」。
  const existing = sh.getRange(2, 9, lastRow-1, 10).getValues();
  const detailMap = {}, detailOrder = [];
  existing.forEach(r=>{
    const no = String(r[2]||'').trim(); // I=0, J=1, K=2（訂單編號）
    if(!no) return;
    if(!detailMap[no]) detailOrder.push(no);
    detailMap[no] = r;
  });
  Object.keys(map).forEach(no=>{
    const hit = map[no];
    if(!hit.time) return; // 只有粗略狀態、沒有當日明細的，不要動右半部
    if(!detailMap[no]) detailOrder.push(no);
    // 「序號」「寄送分類」跟第二個「差異明細」不確定原本的用途，寧可留白也不要自己猜著填，
    // 填錯比空白更難發現。
    detailMap[no] = ['', hit.time, no, '', hit.shipMethod, hit.store, hit.required, hit.scanned, hit.detail, ''];
  });

  let updated = 0, kept = 0, noData = 0;
  const newStatus = orderNos.map((row, i)=>{
    const no = String(row[0]||'').trim();
    const current = statusCol[i][0];
    const hit = no ? map[no] : null;
    if(!hit){ if(no) noData++; return [current]; } // 我們沒有這張訂單的資料，原樣保留
    if(hit.time){ updated++; return [hit.status]; } // 有當日完整明細，這是最新最完整的，直接覆蓋
    // 只有粗略狀態（已出貨但明細已歸檔／人工結案／掃描中）：只在對方還沒有結果時才填。
    // 已經回填過完整核對結果的不要降級成粗略描述，那是資訊倒退。
    const cur = String(current||'').trim();
    if(!cur || cur === '待核對'){ updated++; return [hit.status]; }
    kept++;
    return [current];
  });

  sh.getRange(2, 6, newStatus.length, 1).setValues(newStatus);
  // 右半部可寫的列數受限於對方現有的列數——不新增列是這次同步的原則之一，
  // 真的放不下就先寫得下的部分並記錄下來，不要自己去動對方表格的結構。
  const capacity = lastRow - 1;
  const detailRows = detailOrder.slice(0, capacity).map(no=>detailMap[no]);
  const overflow = Math.max(detailOrder.length - capacity, 0);
  sh.getRange(2, 9, capacity, 10).clearContent();
  if(detailRows.length){
    sh.getRange(2, 9, detailRows.length, 10).setValues(detailRows);
  }
  const result = {已回填核對狀態: updated, 保留既有結果不降級: kept,
    我方無資料保留原樣: noData, 明細列數: detailRows.length, 放不下的明細列: overflow};
  Logger.log('舊核對表單同步完成：'+JSON.stringify(result));
  return result;
}

// ---------------- 一次性設定用：安裝上面兩組自動排程的時間觸發器 ----------------
// 在 Apps Script 編輯器裡選這個函式、按「執行」跑一次即可（觸發器的建立需要授權，
// 透過API用HTTP呼叫可能拿不到，這一步比照之前DriveApp授權的做法，用編輯器手動跑一次比較保險）。
// 會先清掉這兩個函式名稱底下所有舊觸發器再重新建立，重複執行不會裝出好幾份一樣的排程。
// 注意：Apps Script的時間觸發器本身不保證精準命中指定的分鐘數（Google官方文件說明會有數十分鐘
// 內的誤差空間），9:00/9:15、14:05/14:15這種只差10-15分鐘的排程實際執行時間可能會前後飄動、
// 甚至順序調換——但因為mergeOrders()本來就是「同步現況」的概念，同一天重複執行/順序調換
// 都不會有副作用（只是把「訂單」分頁同步到源頭當下最新的樣子），不影響最終結果只是可能差幾分鐘。
// 唯讀：列出目前實際裝了哪些時間觸發器。
// 裝完排程一定要回頭確認——發出請求不等於完成，這個系統在這上面吃過虧。
function listAutomationTriggers_(){
  return ScriptApp.getProjectTriggers().map(function(t){
    let when = '';
    try{
      when = t.getTriggerSource() === ScriptApp.TriggerSource.CLOCK ? '時間觸發' : String(t.getTriggerSource());
    }catch(err){ when = '?'; }
    return {handler: t.getHandlerFunction(), type: when, id: t.getUniqueId()};
  }).sort(function(x,y){ return x.handler < y.handler ? -1 : 1; });
}

// 重新安裝所有排程。改了上面任何一個 newTrigger 的時間設定，都要跑這支才會生效——
// 既有的觸發器是當初建立時就固定下來的，改程式不會動到它們。
// 沒有底線結尾：Apps Script 編輯器的函式下拉選單會把 name_ 藏起來（這個坑踩第四次了）。
function reinstallTriggers(){
  installAutomationTriggers_();   // 它自己只寫 Logger、不回傳，所以結果在這裡自己列
  const lines = ['已重新安裝排程　' + BACKEND_VERSION, ''];
  ScriptApp.getProjectTriggers().forEach(function(t){
    lines.push('  ' + t.getHandlerFunction());
  });
  lines.push('');
  lines.push('共 ' + ScriptApp.getProjectTriggers().length + ' 個。');
  lines.push('mirrorTransferScheduled_ 每 30 分鐘；warmLocCaches_ 每 15 分鐘（儲位快取預熱）。');
  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

function installAutomationTriggers_(){
  const handlerNames = ['autoSyncOrders_', 'backupAndClearShippingLog_', 'archiveShippedOrders_',
    'syncNativeOrderSheet_', 'hourlySync_', 'dailyMaintenance_', 'releaseStaleClaims_',
    'syncMissingLocationRowsDaily_', 'mirrorTransferScheduled_', 'importProductImages_',
    'warmLocCaches_', 'legacyPickSyncScheduled_'];
  ScriptApp.getProjectTriggers().forEach(t=>{
    if(handlerNames.indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });

  [[9,0],[9,15],[14,5],[14,15]].forEach(([h,m])=>{
    ScriptApp.newTrigger('autoSyncOrders_').timeBased().atHour(h).nearMinute(m).everyDays(1).create();
  });
  ScriptApp.newTrigger('backupAndClearShippingLog_').timeBased().atHour(20).nearMinute(0).everyDays(1).create();
  // 儲位主檔補列排 07:30：早於 9:00 的訂單同步，當天開工前新品號就已經在主檔裡，
  // 揀貨時才不會又看到一批「未建立」。也避開 19:30／20:30 那兩個會清資料的時段。
  ScriptApp.newTrigger('syncMissingLocationRowsDaily_').timeBased().atHour(7).nearMinute(30).everyDays(1).create();
  // 調撥驗收鏡射：掃描/匯入當下已經會盡力鏡射一次，這個排程是保險——
  // 萬一那次鏡射剛好失敗（外部試算表暫時打不開之類），15分鐘內會自己補上，
  // 不會一直卡在「上次成功鏡射」的舊畫面。
  // 原本寫everyMinutes(20)，但Apps Script的everyMinutes只接受1/5/10/15/30，
  // 20是不合法的值——這行從加進來那天起，只要installAutomationTriggers_被呼叫
  // 就會在這裡直接丟例外中斷，後面的dailyMaintenance_/hourlySync_/releaseStaleClaims_
  // 全部沒有真的被安裝成排程，一直沒被發現（因為呼叫這支函式後不會馬上看到症狀，
  // 是這次要加新排程重新呼叫才順著錯誤訊息抓到）。改成15，跟下面releaseStaleClaims_
  // 同樣的檢查頻率。
  // 從 15 分鐘改成 30 分鐘：掃描/匯入當下本來就會盡力鏡射一次，這支只是保險。
  // 它每跑一次就要佔一次全域鎖、還要開外部試算表寫三片，頻率減半等於現場被擋住的
  // 機會減半。真的漏鏡射時最多晚 30 分鐘補上，那張分頁本來就不是即時的。
  ScriptApp.newTrigger('mirrorTransferScheduled_').timeBased().everyMinutes(30).create();
  // 已出貨訂單歸檔刻意排在 19:30，不能排在 20:30——
  // 「文山出貨 工作區」自己也有一個 20:30 的觸發器（dailyArchiveAndResetAuto），
  // 它會把「文山出貨V2」從模板還原、也就是清空當天的訂單資料。我們的歸檔要讀那份鏡像
  // 來判斷「這張訂單是不是已經從來源消失了」，如果撞在一起跑，鏡像可能已經被清空，
  // 歸檔函式的安全檢查（來源沒有資料列就整個略過）就會被觸發，導致歸檔永遠不會真的執行。
  // 排在來源被清空之前，來源資料還在，判斷才有意義。
  ScriptApp.newTrigger('dailyMaintenance_').timeBased().atHour(19).nearMinute(30).everyDays(1).create();
  // 舊核對表單每小時同步一次。刻意不掛在「完成出貨」的流程裡：開啟外部試算表寫入要1~2秒，
  // 掛上去會直接拖慢人員每掃完一張訂單的反應時間，那是現場最在意的速度。
  ScriptApp.newTrigger('hourlySync_').timeBased().everyHours(1).create();
  // 認領逾時釋放另外排一個15分鐘的觸發器。原本這件事只掛在訂單同步裡（一天4次），
  // 時限3小時的時候還算堪用，改成30分鐘之後就不行了：早上10點卡住的單要等到14:05
  // 才會被釋放，時限寫30分鐘但實際上要4小時，等於數字是假的。
  // 15分鐘檢查一次，最壞情況是認領後45分鐘被釋放，跟設定值差得不多。
  ScriptApp.newTrigger('releaseStaleClaims_').timeBased().everyMinutes(15).create();
  // 儲位快取預熱：15 分鐘跑一次，快取時效 30 分鐘，使用者永遠踩不到冷的那次
  // （冷 2,887ms vs 熱 47ms）。這支不拿全域寫入鎖，只讀表寫快取。
  ScriptApp.newTrigger('warmLocCaches_').timeBased().everyMinutes(15).create();
  // 舊揀貨系統回寫＋「舊系統已揀」快取：5 分鐘一輪（關閉回寫時只讀不寫）。不拿全域寫入鎖。
  ScriptApp.newTrigger('legacyPickSyncScheduled_').timeBased().everyMinutes(5).create();

  // 商品主圖對照：使用者反映蝦皮商品每週都會有新品上架／規格變動，圖片對照原本
  // 完全沒有排程、只能靠人手動叫我重跑，現場才會發現「有些款式上錯顏色」都是
  // 舊圖沒更新到。排在週一清晨6點（早於7:30儲位補列、9:00訂單同步，離峰不影響
  // 現場使用），一週一次跟得上資料變動的頻率；現場如果等不及排程、當下就想修正
  // 掉錯圖，另外在「設定」頁加了「立即從蝦皮重新整理商品圖片」按鈕手動觸發同一支函式。
  ScriptApp.newTrigger('importProductImages_').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(6).nearMinute(0).create();

  Logger.log('已安裝自動排程：訂單同步(9:00/9:15/14:05/14:15) + 出貨紀錄備份(20:00)'
    +' + 每日維護：自動結案＋歸檔(19:30) + 舊核對表單與物流確認同步(每小時)'
    +' + 認領逾時釋放(每15分鐘) + 商品主圖對照(每週一6:00)，共'
    +ScriptApp.getProjectTriggers().length+'個觸發器。');
}

// ---------------- 「訂單明細」分頁：一列一品項，方便直接在試算表裡肉眼看 ----------------
// 每次 mergeOrders() 同步完都會重新整張重建（品項內容只會在同步時變動，
// claim/release/finalize只改狀態不改品項，不需要每次都重建，效能上不用擔心）。
// baseName/spec 是品名/規格拆開後的欄位（來源CSV本來就是分開的兩欄，只是之前組訂單時
// 為了掃描畫面好認又把兩者黏成一欄「品名（規格）」存進name——name繼續保留給掃描畫面用，
// 這裡另外用baseName/spec兩個原始欄位還原成使用者要的表格）。
// 舊資料如果還沒有baseName/spec（這次改版之前同步存的），品名欄位退回用完整的name顯示，
// 規格留空，不會噴錯。
const SHEET_DETAIL = '訂單明細';
const DETAIL_DISPLAY_HEADER = ['訂單', '品名', '規格', '品號', '數量'];
function rebuildOrderDetailSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_DETAIL);
  if(!sh) sh = ss.insertSheet(SHEET_DETAIL);
  const orderRows = readOrderRows();
  const out = [];
  orderRows.forEach(r=>{
    const items = safeParse(r.itemsJson, []);
    items.forEach(it=>{
      out.push([r.orderNo, it.baseName || it.name || '', it.spec || '', it.sku || '', it.qty || 0]);
    });
  });
  sh.clearContents();
  sh.getRange(1, 1, 1, DETAIL_DISPLAY_HEADER.length).setValues([DETAIL_DISPLAY_HEADER]);
  sh.getRange('A1').setNote([SYSTEM_SHEET_WARNING, '',
    '這頁每次同步都會整份重建，手動改的內容留不住。'].join('\n'));
  if(out.length){
    sh.getRange(2, 1, out.length, DETAIL_DISPLAY_HEADER.length).setValues(out);
  }
}

// 保險機制：萬一還有資料列沒跑過 migrateOrdersColumnShift() 就先被claim/release/finalize動到，
// 這裡先就地把那一列的欄位位移修正好，再讓呼叫端繼續原本的邏輯，避免寫壞舊資料
// （判斷方式跟 migrateOrdersColumnShift() 一樣：新版狀態欄一定是這三個值之一）。
const VALID_ORDER_STATUS = {pending:1, scanning:1, shipped:1};
function healOrderRowIfNeeded_(sh, row){
  if(VALID_ORDER_STATUS[row.status]) return row;
  const raw = sh.getRange(row._row, 1, 1, ORDERS_HEADER.length).getValues()[0];
  const orderNo=raw[0], store=raw[1], date=raw[2], itemsJson=raw[3];
  const oldStatus=raw[4], oldClaimedBy=raw[5], oldClaimedAt=raw[6], oldUpdatedAt=raw[7], oldShipMethod=raw[8], oldRoutingStatus=raw[9];
  const items = safeParse(itemsJson, []);
  const {skuSummary, nameSummary} = summarizeItems(items);
  sh.getRange(row._row, colOf(ORDERS_HEADER,'date')).setNumberFormat('@');
  const fixed = {_row: row._row, orderNo, store, date, itemsJson, skuSummary, nameSummary,
    status: textToStatus(oldStatus) || 'pending', claimedBy: oldClaimedBy || '', claimedAt: oldClaimedAt || '',
    updatedAt: oldUpdatedAt || '', shipMethod: oldShipMethod || '', routingStatus: oldRoutingStatus || '',
    // 舊格式（位移過的列）本來就沒有這一欄，補空字串；有值的話這裡也讀不到正確位置，
    // 一律當沒結案處理，主管在試算表看得到就能重選一次，不會誤把訂單擋掉。
    manualClose: '', logisticsConfirmed: '', logisticsTime: '', pickedJson: '', specialNote: '', itemsOverrideJson: '',
    pickDoneAt: '', pickDoneBy: '', createdAt: '', pickStartAt: '', shipStartAt: '', shipDoneAt: ''};
  // 寫回試算表的狀態要轉成中文，回傳給呼叫端的物件維持英文代碼
  sh.getRange(row._row, 1, 1, ORDERS_HEADER.length)
    .setValues([ORDERS_HEADER.map(h=> h==='status' ? statusToText(fixed.status) : fixed[h])]);
  return fixed;
}

// ---------------- 認領逾時自動釋放 ----------------
// 訂單認領之後，只有人員在APP按「中止」才會回到待出貨——如果他直接關掉APP、平板休眠斷線、
// 或掃到一半被叫走沒回來，這張訂單就會永遠停在「掃描中」：它不會出現在待出貨清單裡
// （清單只撈 pending），別人掃它也會被擋掉（claimed_by_other），等於整張訂單沒有人出得掉，
// 而且不會有任何人發現。這裡設一個時限，超過就自動放回待出貨。
//
// 為什麼是30分鐘：一張訂單正常掃完只要幾分鐘。誤釋放的代價很小（人員回來繼續掃，完成時
// finalizeShipment 不檢查認領人照樣能正常記錄，而且有「已出貨就不重複記錄」的防呆擋著）；
// 但卡住不放的代價是整張訂單當天出不掉、還沒人會發現。兩邊風險不對稱，所以取比較短的時限。
// （原本是3小時，實際上一張單卡到3小時當天就快來不及出了，改成30分鐘。）
const STALE_CLAIM_MINUTES = 30;
function isStaleClaim_(claimedAt){
  const t = Date.parse(claimedAt);
  if(isNaN(t)) return true; // 認領時間讀不出來（空白/格式壞掉）也視為逾時，不然會永遠卡著沒人能處理
  return (Date.now() - t) > STALE_CLAIM_MINUTES * 60 * 1000;
}

function appendSysLog_(event, orderNo, claimedBy, detail){
  const sh = getSheet(SHEET_SYSLOG, SYSLOG_HEADER);
  const row = sh.getLastRow() + 1;
  sh.getRange(row, colOf(SYSLOG_HEADER,'logTime')).setNumberFormat('@'); // 免得被自動轉成日期型別
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const rowObj = {
    logTime: Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd HH:mm:ss'),
    event: event, orderNo: orderNo || '', claimedBy: claimedBy || '', detail: detail || ''
  };
  sh.getRange(row, 1, 1, SYSLOG_HEADER.length).setValues([SYSLOG_HEADER.map(h=>rowObj[h])]);
}

// ---------------- 收集現場的連線失敗紀錄 ----------------
// 用來量測「倉庫現場到底多久斷線一次」，作為要不要投入做離線佇列的判斷依據。
// 裝置在斷線當下沒辦法回報（回報本身也要連線），所以是先存在裝置本機，
// 等下一次任何一個請求成功時才一併補送過來——因此這裡收到的時間會晚於實際發生時間，
// 「時間」欄位用的是裝置記錄的失敗當下時間，不是收到的時間。
// 整批一次寫入，不要每筆都各自 getRange 一次（那樣20筆就要來回20次，很慢）。
function logNetFailures(entries){
  if(!entries.length) return {ok:true, 收到:0};
  const rows = entries.map(e=>{
    const rowObj = {
      logTime: String(e.time||''),
      event: '連線失敗',
      orderNo: String(e.orderNo||''),
      claimedBy: String(e.staffId||''),
      detail: '動作：' + String(e.action||'?') + '　訊息：' + String(e.message||'')
    };
    return SYSLOG_HEADER.map(h=>rowObj[h]);
  });
  // 不拿全域鎖：先排隊，排程在鎖裡一次寫。排不進去（很少見）才當場拿鎖寫。
  if(!logQueuePush_('net', rows)) withScriptLock_('logNetFailures', function(){ sysLogWriteRows_(rows); });
  return {ok:true, 收到: rows.length};
}
function sysLogWriteRows_(rows){
  if(!rows.length) return;
  const sh = getSheet(SHEET_SYSLOG, SYSLOG_HEADER);
  const startRow = sh.getLastRow() + 1;
  sh.getRange(startRow, colOf(SYSLOG_HEADER,'logTime'), rows.length, 1).setNumberFormat('@');
  sh.getRange(startRow, 1, rows.length, SYSLOG_HEADER.length).setValues(rows);
}

// ---------------- 揀貨：批次記錄「已揀 / 取消揀」 ----------------
// 刻意做成批次：揀貨是連續動作，一件一件送出的話每件都要等後端 1.2 秒以上，現場根本沒辦法用。
// 前端點下去先本機更新畫面（樂觀），累積幾筆再一起送過來，這裡一次寫完。
// 同一張訂單的多個品項會合併成一次儲存格寫入，不會每個品項各寫一次。
function markPickedBatch(ops){
  if(!ops || !ops.length) return {ok:true, 處理筆數:0};
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  // 原本是 readOrderRows() 整張讀（幾百到上千列 × 24 欄，含 itemsJson 大 JSON），
  // 只為了改這一批動到的一兩張單。揀貨中每隔幾秒就送一批，而且這支在寫入鎖裡跑——
  // 等於揀貨的人一直斷斷續續佔著鎖，包貨那邊的「完成出貨」就得排隊。
  // 改成只讀這一批真的動到的訂單（findOrderRow_：索引找列、讀那一列、核對訂單號，
  // 對不上會自己重建索引，不會寫到別張單上）。
  const _t0 = Date.now();
  const byOrderNo = {};
  ops.forEach(function(op){
    const no = String(op.orderNo||'').trim();
    if(!no || byOrderNo[no] !== undefined) return;
    byOrderNo[no] = findOrderRow_(sh, no);       // 找不到就是 null，下面會算進「找不到訂單」
  });
  const _tFind = Date.now() - _t0;

  const pickedCol = colOf(ORDERS_HEADER, 'pickedJson');
  const touched = {};   // orderNo -> 這張訂單最新的 picked 物件
  const logRows = [];
  let applied = 0, notFound = 0;

  const firstPickTime = {};   // 這一批動作裡，每張單最早的一次「揀貨」時間
  ops.forEach(op=>{
    const orderNo = String(op.orderNo||'').trim();
    const sku = String(op.sku||'').trim();
    const row = byOrderNo[orderNo];
    if(!row || !sku){ notFound++; return; }
    if(op.action !== 'unpick'){
      const t = String(op.time||'');
      if(t && (!firstPickTime[orderNo] || t < firstPickTime[orderNo])) firstPickTime[orderNo] = t;
    }
    if(!touched[orderNo]) touched[orderNo] = safeParse(row.pickedJson, {});
    // 部分揀：一個品項要 3 件、只揀到 2 件時記 n:2（數量不夠的單才查得出少幾件）。
    // n 達到應揀數量就跟以前一樣只記 by/at（＝揀齊）；n=0 等於取消。
    const want = Number(op.qty) || 0;
    const n = (op.n === undefined || op.n === null || op.n === '') ? null : Math.max(0, Math.floor(Number(op.n) || 0));
    const partial = op.action !== 'unpick' && n !== null && want > 0 && n < want;
    if(op.action === 'unpick' || n === 0){
      delete touched[orderNo][sku];
    } else if(partial){
      touched[orderNo][sku] = {by: op.pickerId||'', at: op.time||'', n: n};
    } else {
      touched[orderNo][sku] = {by: op.pickerId||'', at: op.time||''};
    }
    applied++;
    logRows.push({
      logTime: op.time || '', orderNo: orderNo, sku: sku,
      baseName: op.baseName || '', location: op.location || '', qty: partial ? n + '/' + want : (op.qty || ''),
      pickerId: op.pickerId || '', pickerName: op.pickerName || '',
      action: (op.action === 'unpick' || n === 0) ? '取消揀貨' : (partial ? '揀貨（部分）' : '揀貨'),
      kind: op.kind === '調撥' ? '調撥' : '文山'
    });
  });

  const pickStartCol = colOf(ORDERS_HEADER, 'pickStartAt');
  const _tW0 = Date.now();
  Object.keys(touched).forEach(orderNo=>{
    const r = byOrderNo[orderNo];
    sh.getRange(r._row, pickedCol).setValue(JSON.stringify(touched[orderNo]));
    // 第一件被揀的時間。只在還空著時寫：中途取消再重揀不該把開始時間往後推，
    // 那樣算出來的揀貨耗時會比實際短。
    if(!String(r.pickStartAt||'').trim() && Object.keys(touched[orderNo]).some(function(k){ return k !== PICK_HOLD_KEY; })){
      sh.getRange(r._row, pickStartCol).setNumberFormat('@');
      sh.getRange(r._row, pickStartCol).setValue(firstPickTime[orderNo] || nowStamp_());
    }
  });

  const _tWrite = Date.now() - _tW0, _tL0 = Date.now();
  // 揀貨紀錄先排隊，5 分鐘排程一次寫進分頁（見 pickLogAppend_）。12/24 早上這一步每次 4～19 秒。
  if(logRows.length) pickLogAppend_(logRows.map(o=> PICKLOG_HEADER.map(h=> o[h])));
  // 慢的時候「鎖佔用過久」那一筆會帶上這段，下次看得出卡在哪（12/14 有一次佔了 100 秒，看不出是哪一段）
  _lockNote_ = '找單 ' + _tFind + 'ms（' + Object.keys(byOrderNo).length + ' 張）／寫訂單 ' + _tWrite + 'ms／寫揀貨紀錄 '
    + (Date.now() - _tL0) + 'ms（' + logRows.length + ' 筆，其餘是最後送出的時間）';
  // 舊揀貨系統回寫：放鎖之後才做（開外部試算表要半秒以上，不能讓別人等）。
  // 只帶這一批動到的訂單，不整張掃；漏掉的由 5 分鐘一次的排程補。
  if(applied && legacyPickMode_() === 'on'){
    const batch = {};
    Object.keys(touched).forEach(function(no){
      batch[no] = {picked: touched[no], items: safeParse(byOrderNo[no].itemsJson, [])};
    });
    runAfterLock_(function(){ legacyPickSyncOrders_(batch); });
  }
  return {ok:true, 處理筆數: applied, 找不到訂單: notFound};
}

// ---------------- 舊揀貨系統回寫（文山出貨資料 → 出貨訂單資料 的 AA／AB） ----------------
// 舊系統（文山揀貨系統 v10.1，綁在「文山出貨資料」那本）判斷一件揀了沒，只看「出貨訂單資料」
// 的 AA（撿貨人）有沒有名字；按的時候 AA 寫名字、AB 寫當下時間（Date）。V2 的 AA 也是用
// 「訂單＋品號」從那一欄繞回來的，每天的「同步到撿貨系統」靠這一圈保住撿貨人。
// 所以我們只要照它自己的寫法填這兩格，舊系統、V2、同步就都跟有人在舊系統按了一樣。
//
// 使用者同意的例外寫入，規則（每一條都是為了「不影響舊系統」）：
//   1. 只寫 AA、AB 兩格。不碰其他欄、不碰公式、不新增／刪除列。
//   2. 每次都用「訂單號＋品號」重新找列，不記列號（舊系統按同步會整片重寫，列會位移）。
//   3. AA 已經有名字就不蓋（舊系統的人揀的優先）。
//   4. 舊系統沒有數量概念：部分揀、緩揀都不寫，揀齊才寫。
//   5. 取消揀貨時，只有 AA 還是「我們寫進去的那個名字」才清，靠「舊系統回寫紀錄」判斷。
//   6. 預設關閉；後端試算表選單「舊揀貨系統」可以預覽（不寫）、開啟、關閉。
// 反方向（只讀）：同一次讀到的 AA，扣掉我們自己寫的，存進快取給揀貨畫面顯示「舊系統已揀」。
const LEGACY_PICK_SS_ID = '14pIz63eSCutMgmufNdpfWQHPfVbWCc5bxAFhA7YLt88';
const LEGACY_PICK_TAB = '出貨訂單資料';
const LEGACY_COL_ORDER = 5;    // E 訂單
const LEGACY_COL_SKU = 8;      // H 品號
const LEGACY_COL_PICKER = 27;  // AA 撿貨人（AB 撿貨時間緊接在後）
const LEGACY_MODE_PROP = 'legacyPickMode';
const SHEET_LEGACY_LEDGER = '舊系統回寫紀錄';
const LEGACY_LEDGER_HEADER = ['key', 'orderNo', 'sku', 'name', 'at', 'state', 'updatedAt'];
const SHEET_LEGACY_PREVIEW = '舊系統回寫預覽';
const LEGACY_SEEN_CACHE_PREFIX = 'legacySeenV1_';
const LEGACY_SEEN_CACHE_SHARDS = 4;
const LEGACY_SEEN_CACHE_TTL_SEC = 900;
const LEGACY_LEDGER_KEEP_DAYS = 3;

function legacyPickMode_(){
  try{ return PropertiesService.getScriptProperties().getProperty(LEGACY_MODE_PROP) === 'on' ? 'on' : 'off'; }
  catch(err){ return 'off'; }
}
function legacyKey_(orderNo, sku){
  return String(orderNo == null ? '' : orderNo).trim() + '|' + String(sku == null ? '' : sku).trim().toUpperCase();
}

// 我們系統裡「揀齊」的品項 → {key: {name, at}}。部分揀（n < 應揀）、緩揀標記都不算。
function legacyDesiredFromOrders_(orderMap, staffNames){
  const out = {};
  Object.keys(orderMap).forEach(function(no){
    const picked = orderMap[no].picked || {};
    const qtyBySku = {};
    (orderMap[no].items || []).forEach(function(it){
      const s = String(it.sku || '').trim();
      if(s) qtyBySku[s] = (qtyBySku[s] || 0) + (Number(it.qty) || 0);
    });
    Object.keys(picked).forEach(function(sku){
      if(sku === PICK_HOLD_KEY) return;
      const hit = picked[sku] || {};
      const want = qtyBySku[String(sku).trim()] || 0;
      if(hit.n !== undefined && hit.n !== null && want > 0 && Number(hit.n) < want) return;
      const id = String(hit.by || '').trim();
      out[legacyKey_(no, sku)] = {name: staffNames[id] || id || '新系統', at: String(hit.at || '')};
    });
  });
  return out;
}

// 純邏輯：比對舊系統現況、我們要的狀態、回寫紀錄，算出要寫哪些格。不碰任何試算表，方便測試。
//   rows:    [{row, key, aa}]          舊系統的列（scope 內的）
//   desired: {key: {name, at}}         我們系統揀齊的
//   ledger:  {key: {name, at, state}}  我們以前寫過什麼
//   scope:   null＝整張都算；或 {orderNo: true}＝只處理這些訂單（揀貨當下的即時回寫）
function legacyPickPlan_(rows, desired, ledger, scope){
  const writes = [], clears = [], skipped = [], ledgerUpd = {};
  rows.forEach(function(r){
    const orderNo = r.key.split('|')[0];
    if(scope && !scope[orderNo]) return;
    const d = desired[r.key], L = ledger[r.key], aa = String(r.aa == null ? '' : r.aa).trim();
    if(d){
      if(aa === ''){
        writes.push({row: r.row, key: r.key, name: d.name, at: d.at});
        ledgerUpd[r.key] = {name: d.name, at: d.at, state: 'written'};
      } else if(aa !== d.name){
        skipped.push({row: r.row, key: r.key, aa: aa, name: d.name, why: '舊系統已有撿貨人，不覆蓋'});
      }
    } else if(L && L.state === 'written' && aa !== '' && aa === L.name){
      clears.push({row: r.row, key: r.key, name: aa});
      ledgerUpd[r.key] = {name: L.name, at: L.at, state: 'cleared'};
    }
  });
  return {writes: writes, clears: clears, skipped: skipped, ledgerUpd: ledgerUpd};
}

// 舊系統 AA 有名字、而且不是我們寫的 → 揀貨畫面顯示「舊系統已揀：○○」
function legacySeenMap_(rows, ledger){
  const seen = {};
  rows.forEach(function(r){
    const aa = String(r.aa == null ? '' : r.aa).trim();
    if(!aa) return;
    const L = ledger[r.key];
    if(L && L.state === 'written' && L.name === aa) return;
    if(!seen[r.key]) seen[r.key] = aa;
  });
  return seen;
}

function legacyReadLedger_(){
  const sh = getSheet(SHEET_LEGACY_LEDGER, LEGACY_LEDGER_HEADER);
  const map = {};
  const last = sh.getLastRow();
  if(last >= 2){
    // 以前只有前兩欄鎖成文字，時間欄寫進去會被試算表自動轉成日期，讀回來 String() 變成
    // 「Thu Dec 10 2026 …」——排序跟「只留 3 天」的比對都會錯。日期型別一律轉回 yyyy/MM/dd HH:mm:ss。
    const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
    const txt = function(x){
      if(Object.prototype.toString.call(x) === '[object Date]') return isNaN(x.getTime()) ? '' : Utilities.formatDate(x, tz, 'yyyy/MM/dd HH:mm:ss');
      return String(x == null ? '' : x);
    };
    sh.getRange(2, 1, last - 1, LEGACY_LEDGER_HEADER.length).getValues().forEach(function(v, i){
      const k = String(v[0] || '').trim();
      if(k) map[k] = {row: i + 2, name: String(v[3] || ''), at: txt(v[4]), state: String(v[5] || ''), updatedAt: txt(v[6])};
    });
  }
  return {sh: sh, map: map, last: last};
}

// 寫回紀錄。這張是「一個訂單＋品號一列」的對照表，有改到就整張依更新時間重排、新的在最上面
// （只留最近 3 天，通常一兩千列，一次 setValues 寫完，比原本一格一格改還快）。
// upd 是空的就什麼都不寫——除非 force（切換排序那一次要整張重排）。
function legacyWriteLedger_(led, upd, force){
  const keys = Object.keys(upd || {});
  if(!keys.length && !force) return;
  const stamp = nowStamp_();
  keys.forEach(function(k, i){
    const u = upd[k];
    // 列號給負數：同一秒裡剛寫的排在原本那些前面，彼此之間照這次寫入的先後
    led.map[k] = {row: i - keys.length, name: u.name, at: u.at, state: u.state, updatedAt: stamp};
  });
  const out = legacyLedgerSorted_(led.map);
  const oldN = Math.max(led.last - 1, 0);
  if(out.length){
    const rng = led.sh.getRange(2, 1, out.length, LEGACY_LEDGER_HEADER.length);
    rng.setNumberFormat('@');
    rng.setValues(out.map(function(e){ return e.vals; }));
  }
  if(oldN > out.length) led.sh.getRange(2 + out.length, 1, oldN - out.length, LEGACY_LEDGER_HEADER.length).clearContent();
  out.forEach(function(e, i){ led.map[e.key].row = i + 2; });
  led.last = out.length + 1;
}
// 純邏輯：更新時間新到舊；同一時間的照原本的列序（剛寫的排在同一秒的最前面）
function legacyLedgerSorted_(map){
  return Object.keys(map).map(function(k, i){
    const e = map[k], p = k.split('|');
    return {key: k, t: String(e.updatedAt || ''), r: Number(e.row) || 0, i: i,
            vals: [k, p[0], p[1] || '', e.name, e.at, e.state, e.updatedAt]};
  }).sort(function(x, y){
    if(x.t !== y.t) return x.t < y.t ? 1 : -1;
    if(x.r !== y.r) return x.r - y.r;
    return x.i - y.i;
  });
}

// 揀貨時間字串 → Date（跟舊系統一樣寫 Date，它的畫面才會照原本的格式顯示）。
// 前端送的是 toLocaleString('zh-TW')：「2026/12/2 下午3:05:09」；後端自己的是「2026/12/02 15:05:09」。
// 兩種都要認得；認不出來就用現在時間（寫進去的是揀貨當下前後幾秒，差別不大）。
function legacyAtToDate_(at){
  const m = String(at || '').match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})[ T]*(上午|下午|AM|PM)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if(!m) return new Date();
  let h = +m[5];
  const ap = String(m[4] || m[8] || '').toUpperCase();
  if((ap === '下午' || ap === 'PM') && h < 12) h += 12;
  if((ap === '上午' || ap === 'AM') && h === 12) h = 0;
  return new Date(+m[1], +m[2] - 1, +m[3], h, +m[6], +(m[7] || 0));
}

function legacyOpenSheet_(){
  const sh = openSheetMemo_(LEGACY_PICK_SS_ID).getSheetByName(LEGACY_PICK_TAB);
  if(!sh) throw new Error('找不到「文山出貨資料」的「' + LEGACY_PICK_TAB + '」分頁');
  return sh;
}

// 讀舊系統的列。onlyOrders 有給就用 TextFinder 只找那幾張單（揀貨當下用，快）；沒給就整張讀（排程用）。
function legacyReadRows_(sh, onlyOrders){
  const last = sh.getLastRow();
  if(last < 2) return [];
  const rowsWanted = [];
  if(onlyOrders){
    const seenRow = {};
    Object.keys(onlyOrders).forEach(function(no){
      sh.getRange(2, LEGACY_COL_ORDER, last - 1, 1).createTextFinder(no).matchEntireCell(true).findAll()
        .forEach(function(c){ const r = c.getRow(); if(!seenRow[r]){ seenRow[r] = true; rowsWanted.push(r); } });
    });
    return rowsWanted.sort(function(a, b){ return a - b; }).map(function(r){
      const v = sh.getRange(r, LEGACY_COL_ORDER, 1, LEGACY_COL_PICKER - LEGACY_COL_ORDER + 1).getDisplayValues()[0];
      return {row: r, key: legacyKey_(v[0], v[LEGACY_COL_SKU - LEGACY_COL_ORDER]), aa: v[LEGACY_COL_PICKER - LEGACY_COL_ORDER]};
    });
  }
  const ordSku = sh.getRange(2, LEGACY_COL_ORDER, last - 1, LEGACY_COL_SKU - LEGACY_COL_ORDER + 1).getDisplayValues();
  const aaCol = sh.getRange(2, LEGACY_COL_PICKER, last - 1, 1).getDisplayValues();
  const out = [];
  ordSku.forEach(function(v, i){
    if(!String(v[0] || '').trim()) return;
    out.push({row: i + 2, key: legacyKey_(v[0], v[LEGACY_COL_SKU - LEGACY_COL_ORDER]), aa: aaCol[i][0]});
  });
  return out;
}

function legacyStaffNames_(){
  const names = {};
  try{ readRows(SHEET_STAFF, STAFF_HEADER).forEach(function(r){ names[String(r.id).trim()] = String(r.name || '').trim(); }); }catch(err){}
  return names;
}

// 真的寫進舊系統。寫之前再讀一次那幾格：讀到寫之間舊系統剛好有人按了，就讓給它。
function legacyApplyPlan_(sh, plan){
  let wrote = 0, cleared = 0, raced = 0;
  const done = {};
  plan.writes.forEach(function(w){
    const cur = String(sh.getRange(w.row, LEGACY_COL_PICKER).getDisplayValue() || '').trim();
    if(cur !== ''){ raced++; return; }
    sh.getRange(w.row, LEGACY_COL_PICKER, 1, 2).setValues([[w.name, legacyAtToDate_(w.at)]]);
    wrote++; done[w.key] = true;
  });
  // 一格都沒寫成的（全部被舊系統搶先）就不要記成「我們寫的」，以後取消時才不會去清別人的
  plan.writes.forEach(function(w){ if(!done[w.key]) delete plan.ledgerUpd[w.key]; });
  plan.clears.forEach(function(c){
    const cur = String(sh.getRange(c.row, LEGACY_COL_PICKER).getDisplayValue() || '').trim();
    if(cur !== c.name){ raced++; return; }
    sh.getRange(c.row, LEGACY_COL_PICKER, 1, 2).clearContent();
    cleared++;
  });
  return {wrote: wrote, cleared: cleared, raced: raced};
}

// 同一時間只讓一支回寫在跑（揀貨當下的即時回寫和排程可能撞在一起）。
// 用 UserLock 不用 ScriptLock：ScriptLock 是整個系統的寫入鎖，這裡拿它等於回頭擋住現場。
function legacyWithLock_(fn){
  const lock = LockService.getUserLock();
  if(!lock.tryLock(8000)) return {ok:false, error:'另一支舊系統回寫正在跑，這次略過'};
  try{ return fn(); } finally { try{ lock.releaseLock(); }catch(err){} }
}

function legacyPickSyncOrders_(batch){
  return legacyWithLock_(function(){
    if(legacyPickMode_() !== 'on') return {ok:true, skipped:'off'};
    const sh = legacyOpenSheet_();
    const scope = {};
    Object.keys(batch).forEach(function(no){ scope[no] = true; });
    const rows = legacyReadRows_(sh, scope);
    const led = legacyReadLedger_();
    const plan = legacyPickPlan_(rows, legacyDesiredFromOrders_(batch, legacyStaffNames_()), led.map, scope);
    const res = legacyApplyPlan_(sh, plan);
    legacyWriteLedger_(led, plan.ledgerUpd);
    return {ok:true, 寫入: res.wrote, 清除: res.cleared, 讓給舊系統: res.raced, 略過: plan.skipped.length};
  });
}

// 整張比對。dryRun：只算不寫，結果放在「舊系統回寫預覽」分頁。
function legacyPickSyncAll_(dryRun){
  return legacyWithLock_(function(){
    const sh = legacyOpenSheet_();
    const rows = legacyReadRows_(sh, null);
    const led = legacyReadLedger_();
    const mode = legacyPickMode_();
    let res = {wrote:0, cleared:0, raced:0}, plan = {writes:[], clears:[], skipped:[], ledgerUpd:{}};
    if(dryRun || mode === 'on'){
      const orderMap = {};
      readOrderRows().forEach(function(r){
        const picked = safeParse(r.pickedJson, {});
        if(Object.keys(picked).length) orderMap[String(r.orderNo).trim()] = {picked: picked, items: safeParse(r.itemsJson, [])};
      });
      plan = legacyPickPlan_(rows, legacyDesiredFromOrders_(orderMap, legacyStaffNames_()), led.map, null);
    }
    if(dryRun){
      legacyWritePreview_(plan, rows.length);
    } else if(mode === 'on'){
      res = legacyApplyPlan_(sh, plan);
      legacyWriteLedger_(led, plan.ledgerUpd);
    }
    // 反方向：舊系統已揀（扣掉我們寫的）給揀貨畫面看。關閉回寫時也照樣更新，這部分只讀。
    try{ shardedCacheSet_(LEGACY_SEEN_CACHE_PREFIX, LEGACY_SEEN_CACHE_SHARDS, legacySeenMap_(rows, led.map), LEGACY_SEEN_CACHE_TTL_SEC); }catch(err){}
    return {ok:true, 模式: mode, 預覽: !!dryRun, 舊系統列數: rows.length,
      要寫入: plan.writes.length, 要清除: plan.clears.length, 略過: plan.skipped.length,
      已寫入: res.wrote, 已清除: res.cleared, 讓給舊系統: res.raced};
  });
}

function legacyWritePreview_(plan, total){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_LEGACY_PREVIEW);
  if(!sh) sh = ss.insertSheet(SHEET_LEGACY_PREVIEW);
  sh.clearContents();
  const out = [['動作', '訂單', '品號', '舊系統列號', '舊系統 AA 目前', '要寫入的撿貨人', '說明']];
  plan.writes.forEach(function(w){ const p = w.key.split('|'); out.push(['寫入', p[0], p[1], w.row, '', w.name, '新系統已揀齊，舊系統還空著']); });
  plan.clears.forEach(function(c){ const p = c.key.split('|'); out.push(['清除', p[0], p[1], c.row, c.name, '', '新系統已取消，而且這格是我們寫的']); });
  plan.skipped.forEach(function(s){ const p = s.key.split('|'); out.push(['不動', p[0], p[1], s.row, s.aa, s.name, s.why]); });
  sh.getRange(1, 1, out.length, out[0].length).setNumberFormat('@').setValues(out.map(function(r){ return r.map(String); }));
  sh.getRange(1, 9).setValue('預覽時間 ' + nowStamp_() + '　舊系統共 ' + total + ' 列　（只是預覽，沒有寫進舊系統）');
}

// 排程：每 5 分鐘。只在 7:00–21:59 跑（20:30 舊系統會被同步清空重來，晚上沒人揀）。
function legacyPickSyncScheduled_(){
  // 部署後第一次跑到這裡：紀錄分頁切換成「新的在最上面」（做過就直接回，見 logNewestTopMigrate_）
  logNewestTopScheduled_();
  shopeeRemoveOldTabsOnce_();   // 舊的蝦皮貼上分頁刪一次（做過就直接回）
  locRecentFlushScheduled_();   // 「最近儲位異動」佇列寫進文山地圖
  logQueueFlushScheduled_();    // 揀貨紀錄、連線失敗的佇列寫進分頁
  dashTodayScheduled_();        // 儀表板的「今天」：換日才改；部署後第一次把公式換掉
  transferStageEnsureCheckbox_(null);   // 調撥單匯入的「確認匯入」勾選框不見了就補回來
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const h = Number(Utilities.formatDate(new Date(), tz, 'H'));
  if(h < 7 || h > 21) return;
  try{ legacyPickSyncAll_(false); }catch(err){ try{ appendSysLog_('舊系統回寫失敗', '', '', String(err)); }catch(e){} }
  // 回寫紀錄只留最近幾天：每天早上清一次（快取記今天清過了，7 點那一小時不會重複清 12 次）
  if(h === 7){
    try{
      const day = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
      const cache = CacheService.getScriptCache();
      if(!cache.get('legacyPruned_' + day)){
        legacyWithLock_(function(){ legacyPruneLedger_(); return {ok:true}; });
        cache.put('legacyPruned_' + day, '1', 21600);
      }
    }catch(err){}
  }
}

function legacyPruneLedger_(){
  const led = legacyReadLedger_();
  if(led.last < 2) return;
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const cutoff = Utilities.formatDate(new Date(Date.now() - LEGACY_LEDGER_KEEP_DAYS * 86400000), tz, 'yyyy/MM/dd');
  const kept = {};
  Object.keys(led.map).forEach(function(k){
    if(String(led.map[k].updatedAt).slice(0, 10) >= cutoff) kept[k] = led.map[k];
  });
  const keep = legacyLedgerSorted_(kept).map(function(e){ return e.vals; });   // 新的在最上面
  led.sh.getRange(2, 1, led.last - 1, LEGACY_LEDGER_HEADER.length).clearContent();
  if(keep.length){
    led.sh.getRange(2, 1, keep.length, LEGACY_LEDGER_HEADER.length).setNumberFormat('@').setValues(keep);
  }
}

function legacyEnsureTrigger_(){
  const has = ScriptApp.getProjectTriggers().some(function(t){ return t.getHandlerFunction() === 'legacyPickSyncScheduled_'; });
  if(!has) ScriptApp.newTrigger('legacyPickSyncScheduled_').timeBased().everyMinutes(5).create();
}

// getState 用：只讀快取，不在這裡開外部試算表（getState 每 20 秒一次，不能變慢）
function legacySeenCached_(){
  try{ return shardedCacheGet_(LEGACY_SEEN_CACHE_PREFIX, LEGACY_SEEN_CACHE_SHARDS) || {}; }catch(err){ return {}; }
}

// ---- 後端試算表選單「舊揀貨系統」 ----
function menuLegacyPreview(){
  const ui = SpreadsheetApp.getUi();
  try{ legacyEnsureTrigger_(); }catch(err){}
  let r;
  try{ r = legacyPickSyncAll_(true); }catch(err){ ui.alert('預覽失敗：' + err + '\n\n請確認你的帳號可以編輯「文山出貨資料」。'); return; }
  if(!r.ok){ ui.alert(r.error); return; }
  ui.alert('舊系統回寫預覽（沒有寫入）',
    '舊系統共 ' + r.舊系統列數 + ' 列\n會寫入：' + r.要寫入 + ' 格\n會清除：' + r.要清除 + ' 格\n不動（舊系統已有人）：' + r.略過 + ' 格\n\n'
    + '明細在「' + SHEET_LEGACY_PREVIEW + '」分頁。\n目前模式：' + (r.模式 === 'on' ? '開啟' : '關閉'), ui.ButtonSet.OK);
}
function menuLegacyOn(){
  const ui = SpreadsheetApp.getUi();
  const ok = ui.alert('開啟舊系統回寫', '新系統揀齊的商品，會把撿貨人和時間寫進「文山出貨資料 → 出貨訂單資料」的 AA、AB。\n'
    + '舊系統已經有名字的不會覆蓋。確定開啟？', ui.ButtonSet.OK_CANCEL);
  if(ok !== ui.Button.OK) return;
  PropertiesService.getScriptProperties().setProperty(LEGACY_MODE_PROP, 'on');
  try{ legacyEnsureTrigger_(); }catch(err){}
  let msg = '';
  try{ const r = legacyPickSyncAll_(false); msg = r.ok ? '已寫入 ' + r.已寫入 + ' 格，清除 ' + r.已清除 + ' 格。' : r.error; }catch(err){ msg = '第一次同步失敗：' + err; }
  ui.alert('已開啟。\n' + msg + '\n之後揀貨當下會即時回寫，另外每 5 分鐘補一輪。');
}
function menuLegacyOff(){
  PropertiesService.getScriptProperties().setProperty(LEGACY_MODE_PROP, 'off');
  SpreadsheetApp.getUi().alert('已關閉舊系統回寫。已經寫進去的不會被清掉；「舊系統已揀」的顯示照常。');
}

// ---------------- 特殊註記：把客服寫的缺貨／換貨備註帶到包貨人員眼前 ----------------
// 註記是客服在白天陸續寫的，所以要比訂單同步更常更新——掛在每小時的維護排程裡。
// 只更新有註記的訂單；沒註記的不動，避免把先前抓到的註記洗掉（來源那一格可能被清空重寫）。
const NOTE_MIRROR_SHEET = '蝦proV2註記';
function syncSpecialNotes_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(NOTE_MIRROR_SHEET);
  if(!sh){ Logger.log('找不到「'+NOTE_MIRROR_SHEET+'」鏡像分頁，略過特殊註記同步'); return {ok:false}; }
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return {ok:true, 來源筆數:0, 已更新:0};

  const values = sh.getRange(1, 1, lastRow, 2).getValues();
  const notes = {};
  for(let i = 1; i < values.length; i++){
    const no = String(values[i][0]||'').trim();
    const note = String(values[i][1]||'').trim();
    if(no && note) notes[no] = note;
  }
  const sourceCount = Object.keys(notes).length;
  if(!sourceCount) return {ok:true, 來源筆數:0, 已更新:0};

  const ordersSh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const col = colOf(ORDERS_HEADER, 'specialNote');
  let updated = 0;
  rows.forEach(r=>{
    const hit = notes[String(r.orderNo||'').trim()];
    if(hit === undefined) return;
    if(String(r.specialNote||'').trim() === hit) return;   // 沒變就不要白寫
    ordersSh.getRange(r._row, col).setValue(hit);
    updated++;
  });
  const closed = closeCancelledByNote_();
  Logger.log('特殊註記同步：來源'+sourceCount+'筆，更新'+updated+'張訂單。'+JSON.stringify(closed));
  return {ok:true, 來源筆數:sourceCount, 已更新:updated, 依註記自動結案:closed};
}

// 這個功能會讓真實訂單從待出貨清單消失，所以四種情況都要先用測試資料驗過：
// 該結的有沒有結、不該碰的有沒有被碰。實際資料裡目前三張含「取消」的單都已經人工標過了，
// 光跑正式資料只驗得到「略過」那條路，其他三條完全沒被執行到。
function testCancelByNote_(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const stamp = Date.now();
  const cases = [
    {key:'待出貨＋註記取消 → 應結案', status:'pending', note:'客取消', manualClose:'', expect:'取消訂單'},
    {key:'待出貨＋註記沒取消 → 不動', status:'pending', note:'缺 已通知客 換貨', manualClose:'', expect:''},
    {key:'已有人工結案值 → 不覆蓋', status:'pending', note:'客取消', manualClose:'缺貨取消', expect:'缺貨取消'},
    {key:'掃描中 → 不動（不從人手上抽單）', status:'scanning', note:'客取消', manualClose:'', expect:''},
    {key:'已出貨 → 不動（貨都出去了）', status:'shipped', note:'客取消', manualClose:'', expect:''}
  ];
  const firstRow = sh.getLastRow() + 1;
  cases.forEach(function(c, i){
    const orderNo = 'TEST-CANCEL-' + stamp + '-' + i;
    c.orderNo = orderNo;
    const items = [{sku:'TSKU-X', name:'測試品', baseName:'測試品', spec:'', qty:1}];
    const sum = summarizeItems(items);
    const o = {
      orderNo: orderNo, store:'測試', date:'2026/8/12', itemsJson: JSON.stringify(items),
      skuSummary: sum.skuSummary, nameSummary: sum.nameSummary,
      status: statusToText(c.status), claimedBy: c.status === 'scanning' ? 'TEST01' : '',
      claimedAt: c.status === 'scanning' ? new Date().toISOString() : '',
      updatedAt: new Date().toISOString(), shipMethod:'', routingStatus:'文山',
      manualClose: c.manualClose, logisticsConfirmed:'', logisticsTime:'',
      pickedJson:'', specialNote: c.note, itemsOverrideJson:''
    };
    sh.getRange(firstRow + i, 1, 1, ORDERS_HEADER.length)
      .setValues([ORDERS_HEADER.map(function(h){ return o[h]; })]);
  });

  const steps = [];
  try{
    const result = closeCancelledByNote_();
    const after = readOrderRows();
    cases.forEach(function(c){
      const r = after.find(function(x){ return x.orderNo === c.orderNo; });
      const got = r ? String(r.manualClose||'').trim() : '(找不到)';
      steps.push((got === c.expect ? '✅ ' : '❌ ') + c.key + ' → 人工結案=「' + got + '」（期望「' + c.expect + '」）');
    });
    steps.push((result.已結案 === 1 ? '✅ ' : '❌ ') + '回報已結案 ' + result.已結案 + ' 張（期望1）');
    steps.push((result.已出貨需人工處理 === 1 ? '✅ ' : '❌ ') + '回報已出貨需人工處理 ' + result.已出貨需人工處理 + ' 張（期望1）');
    steps.push((result.掃描中略過 === 1 ? '✅ ' : '❌ ') + '回報掃描中略過 ' + result.掃描中略過 + ' 張（期望1）');
  }catch(err){
    steps.push('❌ 例外：' + err);
  }finally{
    // 由後往前刪，才不會刪掉一列之後後面的列號整個往上位移
    for(let i = cases.length - 1; i >= 0; i--) sh.deleteRow(firstRow + i);
    cleanupTestSysLogRows_();
  }
  return {全部通過: steps.every(function(x){ return x.indexOf('✅') === 0; }), 明細: steps};
}

// ---------------- 特殊註記寫「取消」的訂單自動結案 ----------------
// 客服在來源的特殊註記欄寫「客取消」之類的字，代表這張單不用出了。
// 沒有自動處理的話它會一直留在待出貨清單裡，揀貨員照樣去揀、包貨員照樣去包，
// 等於白做一趟；主管得自己一張一張看註記再去下拉選單標結案。
//
// 三個刻意不碰的情況：
//   已經有人工結案值 —— 那是人挑的，程式不覆蓋。
//   掃描中 —— 有人正在處理，從他手上把單抽走會讓他掃到一半突然失效。
//   已出貨 —— 貨都出去了，這時候標「取消訂單」等於在紀錄上說謊。
//              但這種情況要另外提出來：客人取消了而貨已經寄出，是要處理的事，
//              不是可以靜靜跳過的事。
const CANCEL_NOTE_KEYWORD = '取消';
// 試跑：只列出「會被自動結案的是哪幾張、註記寫什麼」，不寫入任何東西。
// 這個動作會讓訂單從待出貨清單消失，跑之前先看一眼清單比較安全。
function previewCancelledByNote_(){
  const rows = readOrderRows();
  const out = {將結案:[], 已出貨需人工處理:[], 掃描中略過:[], 已有結案值略過:[]};
  rows.forEach(function(r){
    const note = String(r.specialNote||'').trim();
    if(note.indexOf(CANCEL_NOTE_KEYWORD) < 0) return;
    const line = r.orderNo + '｜' + note;
    if(String(r.manualClose||'').trim()) out.已有結案值略過.push(line + '（現值：' + r.manualClose + '）');
    else if(r.status === 'shipped') out.已出貨需人工處理.push(line);
    else if(r.status === 'scanning') out.掃描中略過.push(line);
    else out.將結案.push(line);
  });
  return out;
}
function closeCancelledByNote_(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const col = colOf(ORDERS_HEADER, 'manualClose');
  const done = [], shippedConflict = [], scanningSkipped = [];
  rows.forEach(function(r){
    const note = String(r.specialNote||'').trim();
    if(note.indexOf(CANCEL_NOTE_KEYWORD) < 0) return;
    if(String(r.manualClose||'').trim()) return;
    if(r.status === 'shipped'){ shippedConflict.push({orderNo:r.orderNo, note:note}); return; }
    if(r.status === 'scanning'){ scanningSkipped.push({orderNo:r.orderNo, note:note}); return; }
    // 一律標「取消訂單」。註記裡看不出該用「取消訂單」還是「缺貨取消」——
    // 實際資料裡同樣是「客取消」三個字，人工標的結果兩種都有，代表這件事沒辦法從文字推。
    // 標一個一致的值、把原文寫進系統紀錄，主管要改成「缺貨取消」在下拉選單點一下就好。
    sh.getRange(r._row, col).setValue('取消訂單');
    done.push({orderNo:r.orderNo, note:note});
  });

  if(done.length || shippedConflict.length || scanningSkipped.length){
    const logSh = getSheet(SHEET_SYSLOG, SYSLOG_HEADER);
    const now = nowStamp_();
    const entries = [];
    done.forEach(function(x){
      entries.push({logTime:now, event:'依註記自動結案', orderNo:x.orderNo, claimedBy:'',
        detail:'特殊註記含「'+CANCEL_NOTE_KEYWORD+'」→ 自動標記為「取消訂單」。註記原文：'+x.note
             + '　｜　如果實際只是取消其中一項商品、整張單仍要出，請把「人工結案」欄清空還原。'});
    });
    shippedConflict.forEach(function(x){
      entries.push({logTime:now, event:'⚠ 已出貨卻註記取消', orderNo:x.orderNo, claimedBy:'',
        detail:'這張訂單已經出貨，但特殊註記寫著取消，需要人工處理（攔件／退貨）。註記原文：'+x.note});
    });
    scanningSkipped.forEach(function(x){
      entries.push({logTime:now, event:'註記取消但掃描中，未處理', orderNo:x.orderNo, claimedBy:'',
        detail:'掃描中的訂單不自動結案，以免人員掃到一半失效。請人員中止後會在下次同步自動結案。註記原文：'+x.note});
    });
    const start = logSh.getLastRow() + 1;
    logSh.getRange(start, colOf(SYSLOG_HEADER,'logTime'), entries.length, 1).setNumberFormat('@');
    logSh.getRange(start, 1, entries.length, SYSLOG_HEADER.length)
      .setValues(entries.map(function(o){ return SYSLOG_HEADER.map(function(h){ return o[h]; }); }));
  }
  return {已結案: done.length, 已出貨需人工處理: shippedConflict.length, 掃描中略過: scanningSkipped.length,
          訂單號: done.map(function(x){ return x.orderNo; })};
}

// ================= 儲位異動 =================
// 揀貨時發現東西不在標示的位置、上架、移櫃、盤點調整——這些現在都只能靠口頭或事後補登，
// 結果是地圖上的儲位跟現場對不起來，而揀貨路線完全依賴那個儲位。
//
// 這裡做兩件事：
//   1. 在我們自己的後端留一份異動紀錄（誰、什麼時候、從哪搬到哪、為什麼）
//   2. 把新儲位回寫到「文山地圖」的文山倉儲位分頁，讓所有依賴那份資料的地方一起更新
// 兩件事的順序刻意是「先回寫、再記錄」：回寫失敗就不該留下一筆看起來成功的紀錄。
const LOCMAP_SOURCE_ID = '1hZ6fJU7CZyx79NRqSErmJBPkRssegublxK0TgniXbs4';
// 分頁名稱前面有一個半形空格，是來源那邊本來就這樣命名的。用 getSheetByName 必須一模一樣，
// 所以這裡保留原樣，並在找不到時退回「去掉空白後比對」，免得哪天對方改名就整個失效。
const LOCMAP_TAB = ' 文山倉儲位';
const LOCMAP_COL = {sku:1, name:2, location:3, updated:4, note:12};
const SHEET_LOCLOG = '儲位異動紀錄';
// staffId/staffName 在別的分頁已經是「包貨人員」的翻譯，這裡是儲位異動不是包貨，
// 改用不撞名的代碼，跟調撥驗收紀錄的 checkerId/checkerName 同樣理由。
// stockCount 加在最後面：既有的列不用搬，舊紀錄這一欄就是空的
const LOCLOG_HEADER = ['logTime','sku','baseName','fromLocation','toLocation','kind','moverId','moverName','note','writeBack','mode','stockCount'];
// 異動類型。跟原因下拉同樣的理由：自由填寫的話同一件事會有十種寫法，之後統計不出東西。
const LOC_CHANGE_KINDS = ['上架', '移櫃', '揀貨時發現', '盤點調整', '其他'];

function getLocMapSheet_(){
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  let sh = ss.getSheetByName(LOCMAP_TAB);
  if(sh) return sh;
  // 名稱有前後空白很容易被對方順手改掉，找不到就用去空白後的名稱再找一次
  const target = LOCMAP_TAB.trim();
  const all = ss.getSheets();
  for(let i = 0; i < all.length; i++){
    if(all[i].getName().trim() === target) return all[i];
  }
  return null;
}

// 「更新：」欄沿用來源既有的寫法：YYMMDD + 人名第二個字（例：260417佩、260114其）。
// 不自己另創格式——那一欄是人在看的，混兩種寫法會很難讀。
function locUpdateStamp_(staffName){
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const d = Utilities.formatDate(new Date(), tz, 'yyMMdd');
  const n = String(staffName||'').trim();
  return d + (n.length >= 2 ? n.charAt(1) : n);
}

// ---- 多儲位 ----
// 同一件商品放在兩個以上的地方，這在現場本來就有：全表 7,088 列裡已經有 243 列
// 用「、」串兩個儲位（例 C04-1、K08-1），另有兩百多列是「R04-2 牌面」「2樓 F03-1」
// 「pa 5」這種人手寫的變體。這些格式不是我們定的，也沒有人幫我們保證它的規則。
//
// 所以這裡的原則是：**解析只拿來顯示跟「移除其中一個存放點」，回寫一律做字串加減，
// 絕不把整格重新組裝**。重組等於把我們看不懂的寫法（「pa 5」「二樓」）默默改掉，
// 那是在破壞別人維護了很久的資料。
const LOC_SPLIT_RE = /[、,，/／]+/;
// 層後面可以帶「上／中／下」（B05-1下、C06-2上）。以前不認得，「B03-4、B05-1下」只解析出 B03-4，
// B05-1下 被當成註記，既不能單獨移除、揀貨也不會把它當儲位。
const LOC_TOKEN_RE = /^[A-Za-z]{1,2}\s*\d{1,3}(?:\s*-\s*\d{1,2})?[上中下]?$/;

function parseLocList_(cell){
  const raw = String(cell||'').trim();
  if(!raw) return {list: [], extra: '', raw: ''};
  const list = [], extra = [];
  raw.split(LOC_SPLIT_RE).map(function(x){ return x.trim(); })
     .filter(function(x){ return x; })
     .forEach(function(seg){
    if(LOC_TOKEN_RE.test(seg)){ list.push(seg); return; }
    // 一段裡面可能是「儲位＋現場註記」：R04-2 牌面 / 2樓 F03-1
    const parts = seg.split(/\s+/);
    const locs = parts.filter(function(x){ return LOC_TOKEN_RE.test(x); });
    if(locs.length){
      locs.forEach(function(x){ list.push(x); });
      parts.filter(function(x){ return !LOC_TOKEN_RE.test(x); })
           .forEach(function(x){ extra.push(x); });
    } else extra.push(seg);
  });
  // 一個都認不出來（例如整格就是「pa 5」）時，整格當成單一存放點。
  // 認不得不代表它不是儲位，寧可原樣保留也不要把資料丟掉。
  if(!list.length) return {list: [raw], extra: '', raw: raw, opaque: true};
  return {list: list, extra: extra.join(' '), raw: raw};
}

function locEscapeRe_(t){ return String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// 加一個存放點：純粹接在後面，前面原本是什麼樣子完全不動。
function addLocToCell_(raw, add){
  const s = String(raw||'').trim();
  return s ? (s + '、' + add) : add;
}
// 移除一個存放點：連著它旁邊的分隔符一起拿掉，免得留下「、」開頭或「、、」。
// 後面的 (?![0-9A-Za-z-]) 是為了不讓「A01」誤砍到「A01-1」。
function removeLocFromCell_(raw, target){
  const s = String(raw||'');
  const esc = locEscapeRe_(String(target).trim());
  let out = s.replace(new RegExp('\\s*[、,，/／]\\s*' + esc + '(?![0-9A-Za-z-])'), '');
  if(out === s) out = s.replace(new RegExp(esc + '(?![0-9A-Za-z-])\\s*[、,，/／]\\s*'), '');
  if(out === s) out = s.replace(new RegExp(esc + '(?![0-9A-Za-z-])'), '');
  return out.trim().replace(/^[、,，/／]+|[、,，/／]+$/g, '').trim();
}

// 品號→列號索引。整欄只讀一次，批次移動N件才不會變成N次全表掃描。
// 2026-08-17 實測：這張表已經長到 17,087 列（舊註解寫的7,088列是很久以前的數字，
// 表一直在成長），單純掃這一欄就要1.6秒，佔了整支查詢的大部分時間。而且不是
// 只有這裡在付這個成本——lookupLocations/lookupLocation/changeLocation/
// changeLocationBatch每一次呼叫都各自重新掃一次整欄，同一次現場批次掃描作業裡
// 掃N件条碼就整欄重掃N次。所以加上跨次呼叫的快取（CacheService，5分鐘＋讀寫都
// 包try/catch，快取壞掉/過期就直接退回原本「重新掃整欄」的行為，不影響正確性，
// 只是拿不到加速）。
//
// 快取的是「品號→列號」這個索引本身，不是儲位內容——每個品號實際的儲位/備註
// 內容，呼叫端(readLocRow_)每次都還是會用列號現查現讀，不會因為索引被快取就
// 顯示過期的儲位資料。索引唯一可能過期的情況是「表格本身的列被搬動」，這張表
// 只有兩個地方會真的刪列（dedupeLocationRows_ 正式執行、testNewItemCreate_
// 測試清理），兩個都是人手動觸發的維護/測試功能，不是日常操作會經過的路徑，
// 且兩處都已經補上清快取；新增列(appendLocRow_)只會加在後面不影響既有列號，
// 一樣補了清快取讓新品能立刻查到，但就算沒清也不會查到錯的資料，只是要等
// 快取過期才查得到剛新增的那筆（而且这情況本來就有「查不到→視為新品」的
// 既有備援機制接住）。
// 通用的「分片快取」工具——不是只有儲位主檔的品號索引需要這套，任何大到會
// 超過CacheService單一key 100KB上限的索引都能重用（下面 LOC_SYNC_TAB 的
// 品號索引也是同一套）。prefix不同就是完全獨立的快取，不會互相蓋到。
function shardedCacheKeys_(prefix, shardCount){
  const keys = [];
  for(let i = 0; i < shardCount; i++) keys.push(prefix + i);
  return keys;
}
function shardedCacheGet_(prefix, shardCount){
  const cache = CacheService.getScriptCache();
  const keys = shardedCacheKeys_(prefix, shardCount);
  const vals = cache.getAll(keys);
  if(Object.keys(vals).length < keys.length) return null;   // 任何一片沒中都當全部沒中
  const idx = {};
  for(let i = 0; i < keys.length; i++) Object.assign(idx, JSON.parse(vals[keys[i]]));
  return idx;
}
function shardedCacheSet_(prefix, shardCount, idx, ttlSec){
  const cache = CacheService.getScriptCache();
  const keys = shardedCacheKeys_(prefix, shardCount);
  const shards = keys.map(function(){ return {}; });
  Object.keys(idx).forEach(function(k){
    let h = 0;
    for(let i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) >>> 0;
    shards[h % keys.length][k] = idx[k];
  });
  const payload = {};
  keys.forEach(function(k, i){ payload[k] = JSON.stringify(shards[i]); });
  cache.putAll(payload, ttlSec);
}
function shardedCacheClear_(prefix, shardCount){
  CacheService.getScriptCache().removeAll(shardedCacheKeys_(prefix, shardCount));
}

// 11/03 用 diagnoseLocLookup 量到的：儲位主檔 17,044 列，
//   冷（要重建索引）2,887ms，其中重建本身 2,207ms
//   熱（讀快取）      47ms，其中讀快取本身   43ms
// 差 61 倍。原本 TTL 300 秒代表每 5 分鐘就有一個人要等那 2.9 秒——而這整張表
// 一天也改不了幾次。拉到 30 分鐘，冷重建從每小時 12 次降到 2 次。
//
// 不拉到上限 6 小時，是因為索引存的是「列號」：主檔被刪過列之後所有列號整批位移，
// 過期的索引會指到隔壁商品那一列。下面 readLocRow_ 加了驗證會自己修正，
// 但窗口還是越短越好，30 分鐘是在「少等」跟「少踩」之間取的。
const LOCMAP_INDEX_CACHE_TTL_SEC = 1800;
const LOCMAP_INDEX_CACHE_SHARDS = 10;
function locIndexCacheGet_(){ return shardedCacheGet_('locIdxV1_', LOCMAP_INDEX_CACHE_SHARDS); }
function locIndexCacheSet_(idx){ shardedCacheSet_('locIdxV1_', LOCMAP_INDEX_CACHE_SHARDS, idx, LOCMAP_INDEX_CACHE_TTL_SEC); }
function locIndexCacheClear_(){ shardedCacheClear_('locIdxV1_', LOCMAP_INDEX_CACHE_SHARDS); }

// ================= 儲位搜尋索引與快取預熱 =================
//
// 兩件事一起做，因為它們是同一個問題的兩面。
//
// (一) 預熱。diagnoseLocLookup 量到：主檔 17,044 列，快取冷的時候一次查詢要
//      2,887ms（其中重建索引 2,207ms），熱的時候 47ms，差 61 倍。
//      快取時間已經從 5 分鐘拉到 30 分鐘，但只要會過期，就一定有某個倒楣的人
//      要等那 2.9 秒。所以改成排程每 15 分鐘先重建好，使用者永遠踩到熱的。
//      預熱只讀表、只寫快取，不拿全域寫入鎖——現在還有一個「有東西佔著鎖超過
//      25 秒」的未解問題，新功能絕不能往那把鎖上再加東西。
//
// (二) 搜尋索引。模糊查詢要同時比對品號與品名，而 locIndex_ 只有「品號→列號」，
//      沒有品名。但不要把品名塞進 locIndex_：它現在很小（熱讀只要 43ms），
//      單筆查詢是最常走的路，不該為了搜尋把它變肥。
//
//      搜尋索引另外存，而且刻意存成「純文字行」而不是 JSON 物件：
//        品號 \t 品名 \t 儲位 \t 列號 \n
//      理由是搜尋根本不需要先解析。正規式直接掃那一大段文字，只有命中的那幾行
//      才切開——17,044 列大約 1MB，正規式掃過去是幾毫秒，而 JSON.parse 整包
//      要上百毫秒。存進去也比較省：沒有括號、引號、重複的欄位名。
const LOC_SEARCH_PREFIX = 'locSearchV1_';
const LOC_SEARCH_SHARDS = 20;
const LOC_SEARCH_TTL_SEC = 1800;      // 跟 locIndex_ 一樣，預熱頻率比它短就不會過期
const LOC_SEARCH_MAX_HITS = 200;      // 一個 * 不應該把整個倉庫倒到手持機上

function locSearchShardKeys_(){
  const keys = [];
  for(let i = 0; i < LOC_SEARCH_SHARDS; i++) keys.push(LOC_SEARCH_PREFIX + i);
  return keys;
}

function locSearchIndexBuild_(sh){
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return {ok:false, error:'儲位主檔沒有資料列'};
  const n = lastRow - 1;
  // 一次把品號/品名/儲位三欄讀下來。LOCMAP_COL 的 sku=1 name=2 location=3 剛好相鄰，
  // 三欄一次讀比分三次省兩趟 RPC。
  const vals = sh.getRange(2, LOCMAP_COL.sku, n, 3).getValues();
  const shards = [];
  for(let i = 0; i < LOC_SEARCH_SHARDS; i++) shards.push([]);
  let rows = 0;
  for(let i = 0; i < n; i++){
    const sku = String(vals[i][0]||'').trim();
    if(!sku) continue;
    // 欄位裡若真的混進 tab 或換行，會把這一行切壞，先換成空白
    const name = String(vals[i][1]||'').replace(/[\t\r\n]/g, ' ').trim();
    const loc  = String(vals[i][2]||'').replace(/[\t\r\n]/g, ' ').trim();
    shards[rows % LOC_SEARCH_SHARDS].push(sku + '\t' + name + '\t' + loc + '\t' + (i + 2));
    rows++;
  }
  const payload = {};
  locSearchShardKeys_().forEach(function(k, i){ payload[k] = shards[i].join('\n'); });
  CacheService.getScriptCache().putAll(payload, LOC_SEARCH_TTL_SEC);
  return {ok:true, rows: rows, shards: LOC_SEARCH_SHARDS};
}

function locSearchIndexGet_(){
  const vals = CacheService.getScriptCache().getAll(locSearchShardKeys_());
  const keys = locSearchShardKeys_();
  // 任何一片沒中就當全部沒中——缺一片等於搜尋結果會莫名其妙少一批商品，
  // 而「搜尋結果不完整」比「搜尋比較慢」難發現得多。
  for(let i = 0; i < keys.length; i++){ if(vals[keys[i]] === undefined) return null; }
  return keys.map(function(k){ return vals[k]; });
}

// 蝦皮賣場對照表的索引。「同款其他規格」每次都要整欄掃它兩趟找同賣場的商品，
// 那兩趟在使用者按下按鈕之後才開始跑。改成跟儲位搜尋索引一樣由預熱排程先建好，
// 使用者那一下就只剩記憶體比對。
const SHOPEE_IDX_PREFIX = 'shopeeIdxV1_';
const SHOPEE_IDX_SHARDS = 10;
const SHOPEE_IDX_TTL_SEC = 1800;

function shopeeIdxShardKeys_(){
  const keys = [];
  for(let i = 0; i < SHOPEE_IDX_SHARDS; i++) keys.push(SHOPEE_IDX_PREFIX + i);
  return keys;
}

// 回傳 [[品號, 賣場商品ID], ...]
function shopeeIndexBuild_(){
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const shop = ss.getSheetByName(SHOPEE_MAP_TAB);
  if(!shop || shop.getLastRow() < 2) return {ok:false, error:'找不到或沒有資料：' + SHOPEE_MAP_TAB, pairs:[]};
  const n = shop.getLastRow() - 1;
  const ids = shop.getRange(2, SHOPEE_COL.productId, n, 1).getValues();
  const sks = shop.getRange(2, SHOPEE_COL.sku, n, 1).getValues();
  const shards = [];
  for(let i = 0; i < SHOPEE_IDX_SHARDS; i++) shards.push([]);
  const pairs = [];
  let rows = 0;
  for(let i = 0; i < n; i++){
    const k = String(sks[i][0]||'').trim();
    const id = String(ids[i][0]||'').trim();
    if(!k || !id) continue;
    pairs.push([k, id]);
    shards[rows % SHOPEE_IDX_SHARDS].push(k.replace(/[\t\r\n]/g,' ') + '\t' + id.replace(/[\t\r\n]/g,' '));
    rows++;
  }
  const payload = {};
  shopeeIdxShardKeys_().forEach(function(k, i){ payload[k] = shards[i].join('\n'); });
  CacheService.getScriptCache().putAll(payload, SHOPEE_IDX_TTL_SEC);
  return {ok:true, rows: rows, shards: SHOPEE_IDX_SHARDS, pairs: pairs};
}

function shopeeIndexGet_(){
  const keys = shopeeIdxShardKeys_();
  const vals = CacheService.getScriptCache().getAll(keys);
  // 缺一片就當全部沒中：少一批同賣場商品比慢一點難發現得多
  for(let i = 0; i < keys.length; i++){ if(vals[keys[i]] === undefined) return null; }
  const pairs = [];
  keys.forEach(function(k){
    const lines = vals[k] ? vals[k].split('\n') : [];
    for(let j = 0; j < lines.length; j++){
      if(!lines[j]) continue;
      const t = lines[j].indexOf('\t');
      if(t < 0) continue;
      pairs.push([lines[j].slice(0, t), lines[j].slice(t + 1)]);
    }
  });
  return pairs;
}

// 把使用者輸入的樣式轉成正規式。
//   有 * ：當萬用字元，2076262A36* / *頭巾* / *A3601*
//   沒有 *：當「包含」處理，不用每次都自己打星號
// 其餘字元全部跳脫，避免使用者打到 ( [ . 之類把正規式弄壞或掃爆。
function locPatternToRegex_(raw){
  const q = String(raw||'').trim();
  if(!q) return null;
  const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');   // 先全部跳脫
  const body = q.indexOf('*') >= 0 ? esc.replace(/\\\*/g, '.*') : '.*' + esc + '.*';
  try{ return new RegExp('^' + body + '$', 'i'); }catch(err){ return null; }
}

// 模糊查詢：同時比對品號與品名。只讀不寫。
function searchLocations(body){
  const q = String((body && body.q) || '').trim();
  if(q.length < 2) return {ok:false, error:'請至少輸入 2 個字'};
  const re = locPatternToRegex_(q);
  if(!re) return {ok:false, error:'查詢字串看不懂：' + q};
  const limit = Math.max(1, Math.min(Number((body && body.limit) || LOC_SEARCH_MAX_HITS), LOC_SEARCH_MAX_HITS));

  let shards = locSearchIndexGet_();
  let rebuilt = false;
  if(!shards){
    const sh = getLocMapSheet_();
    if(!sh) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};
    const b = locSearchIndexBuild_(sh);
    if(!b.ok) return {ok:false, error: b.error};
    rebuilt = true;
    shards = locSearchIndexGet_();
    if(!shards) return {ok:false, error:'搜尋索引建好之後讀不回來'};
  }

  const hits = [];
  let total = 0;
  for(let i = 0; i < shards.length; i++){
    const lines = shards[i] ? shards[i].split('\n') : [];
    for(let j = 0; j < lines.length; j++){
      const line = lines[j];
      if(!line) continue;
      // 先用整行比對擋掉絕大多數，命中了才切欄位——切字串比正規式貴得多
      const tab1 = line.indexOf('\t');
      const sku = line.slice(0, tab1);
      let hit = re.test(sku);
      if(!hit){
        const rest = line.slice(tab1 + 1);
        const tab2 = rest.indexOf('\t');
        hit = re.test(rest.slice(0, tab2));
      }
      if(!hit) continue;
      total++;
      if(hits.length >= limit) continue;   // 繼續數總數，但不再堆資料
      const parts = line.split('\t');
      hits.push({sku: parts[0], baseName: parts[1], location: parts[2], row: Number(parts[3]) || 0});
    }
  }
  hits.sort(function(a, b){ return a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0; });
  return {ok:true, q: q, 符合幾筆: total, 回傳幾筆: hits.length,
          有沒有被截斷: total > hits.length, items: hits, 這次有沒有重建索引: rebuilt};
}

// 預熱。排程每 15 分鐘跑一次，快取時效是 30 分鐘，所以使用者永遠踩不到冷的。
// 不拿全域寫入鎖：這支只讀表、只寫快取。
function warmLocCaches_(){
  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到儲位主檔'};
  const t0 = Date.now();
  const idx = locIndex_(sh, true);          // 強制重建，不要讀到舊快取就直接回來
  const t1 = Date.now();
  const built = locSearchIndexBuild_(sh);
  const t2 = Date.now();
  // 蝦皮對照表：「同款其他規格」要用它找同賣場商品。建不起來不該讓整個預熱失敗，
  // 那支功能自己有冷備援，只是會慢一點。
  let shopee;
  try{ shopee = shopeeIndexBuild_(); }
  catch(err){ shopee = {ok:false, error:String(err && err.message || err)}; }
  const t3 = Date.now();
  // 查詢售價用的貨號索引。同樣不該讓它拖垮整個預熱。
  let price;
  try{ price = warmPriceCaches_(); }
  catch(err){ price = {ok:false, error:String(err && err.message || err)}; }
  const t4 = Date.now();
  return {ok:true, 品號索引筆數: Object.keys(idx).length, 品號索引耗時ms: t1 - t0,
          搜尋索引: built, 搜尋索引耗時ms: t2 - t1,
          蝦皮索引: {ok: shopee.ok, rows: shopee.rows, error: shopee.error}, 蝦皮索引耗時ms: t3 - t2,
          售價索引: price, 售價索引耗時ms: t4 - t3,
          總耗時ms: t4 - t0};
}

// 「同款其他規格」到底慢在哪一段——量出來再說，不要猜。
function diagnoseSiblings(sku){
  // 從編輯器的下拉選單執行時沒辦法帶參數，所以給一個現場真的有、同款很多（40 個）的品號當預設
  const target = String(sku || '').trim() || '2076262A3601A03';
  const lines = ['同款規格效能診斷　' + BACKEND_VERSION, '品號：' + target, ''];

  CacheService.getScriptCache().removeAll(locSearchShardKeys_().concat(shopeeIdxShardKeys_()));
  let t0 = Date.now();
  const cold = findSiblingSkus({sku: target});
  const coldMs = Date.now() - t0;
  lines.push('快取全清（最糟情況）：' + coldMs + ' ms，找到 ' + ((cold.siblings||[]).length) + ' 個同款');

  const w = warmLocCaches_();
  lines.push('預熱一次：' + w.總耗時ms + ' ms（儲位 ' + w.搜尋索引耗時ms
             + ' ms、蝦皮 ' + w.蝦皮索引耗時ms + ' ms）');

  t0 = Date.now();
  const warm = findSiblingSkus({sku: target});
  const warmMs = Date.now() - t0;
  lines.push('預熱後（使用者實際會踩到的）：' + warmMs + ' ms，找到 '
             + ((warm.siblings||[]).length) + ' 個同款');
  lines.push('');
  lines.push(coldMs > 0 ? ('差 ' + (coldMs / Math.max(warmMs, 1)).toFixed(1) + ' 倍') : '');
  lines.push('兩次找到的數量要一樣，不一樣就是快取漏資料：'
             + ((cold.siblings||[]).length === (warm.siblings||[]).length ? '一樣，OK' : '**不一樣，有問題**'));

  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

// 手動跑一次看數字用（沒有底線結尾，編輯器選單叫得到）
function runWarmLocCachesNow(){
  const out = warmLocCaches_();
  const text = '儲位快取預熱　' + BACKEND_VERSION + '\n' + JSON.stringify(out, null, 2);
  Logger.log(text);
  return text;
}

function locIndex_(sh, forceRebuild){
  if(!forceRebuild){
    try{
      const cached = locIndexCacheGet_();
      if(cached) return cached;
    }catch(err){ /* 快取讀取失敗就當沒快取，往下照原本邏輯重新掃描 */ }
  }

  const lastRow = sh.getLastRow();
  const skus = sh.getRange(2, LOCMAP_COL.sku, lastRow - 1, 1).getValues();
  const idx = {};
  for(let i = 0; i < skus.length; i++){
    const k = String(skus[i][0]||'').trim();
    if(k && idx[k] === undefined) idx[k] = i + 2;
  }
  try{ locIndexCacheSet_(idx); }catch(err){ /* 存快取失敗不影響這次結果，只是這次沒加速到 */ }
  return idx;
}

function readLocRow_(sh, row, sku){
  let v = sh.getRange(row, 1, 1, LOCMAP_COL.note).getValues()[0];
  // 確認這一列真的是要找的那個品號。
  //
  // 索引存的是列號而且是快取的，主檔只要被刪過一列，後面所有列號就整批往上位移，
  // 拿到的會是隔壁商品那一列——而「安靜地回報別人的儲位」在現場就是把貨放到錯的
  // 架上，比查不到嚴重得多。這一列本來就要讀，所以驗證不花額外成本。
  // 對不上就清掉快取重建一次再試；還是對不上就老實說查不到。
  if(String(v[LOCMAP_COL.sku-1]||'').trim() !== sku){
    try{ locIndexCacheClear_(); }catch(err){}
    const row2 = locIndex_(sh)[sku];
    if(!row2) return {ok:false, reason:'not_found', sku: sku};
    v = sh.getRange(row2, 1, 1, LOCMAP_COL.note).getValues()[0];
    if(String(v[LOCMAP_COL.sku-1]||'').trim() !== sku) return {ok:false, reason:'not_found', sku: sku};
    row = row2;
  }
  const cell = String(v[LOCMAP_COL.location-1]||'').trim();
  const parsed = parseLocList_(cell);
  return {ok:true, sku: sku, row: row,
          baseName: String(v[LOCMAP_COL.name-1]||'').trim(),
          location: cell,
          locations: parsed.list,
          locationExtra: parsed.extra,
          updated: String(v[LOCMAP_COL.updated-1]||'').trim(),
          note: String(v[LOCMAP_COL.note-1]||'').trim()};
}

// ================= 調撥驗收 =================
// 訂單缺貨 → 分店/他倉調貨回文山 → ERP開分店調撥單 → 人工把調撥單資料貼上 → 掃描驗收。
// 使用者明講：調回的商品可能跟訂單缺貨的品項對不上，不要自動綁訂單，
// 驗收是獨立的一件事，只管「調撥單上寫要收幾件、實際掃到幾件」。
//
// 舊做法（工作區「調撥驗收」分頁）用兩欄公式做核對：
//   應收合計 =SUMIFS(E:E,B:B,B2)　　實收合計 =COUNTIFS(P:P,B2)
// 也就是「B欄品號」跟「P欄掃描」是兩條各自累加的清單，靠公式比對，不是逐列對應。
// 我們搬過來時保留這個精神（以品號為單位核對，不是以整張調撥單為單位），
// 但用後端記錄取代公式，理由：
//   1. 那個分頁在「文山出貨 模板」裡，每天20:30被還原清空——當天沒驗完，紀錄就沒了。
//      使用者自己都留了一份「舊『調撥驗收』的副本」手動備份，代表這件事已經咬過人。
//   2. 沒有國際碼轉品號，掃到條碼會被判「錯誤!!!」，其實東西是對的。
//   3. ERP貼上的欄位格式會變（舊版E是「轉撥數量」，新版E是「數量」)，不能寫死欄位。
const SHEET_TRANSFER_STAGE = '調撥單匯入';
const SHEET_TRANSFER = '調撥單';
const SHEET_TRANSFERLOG = '調撥驗收紀錄';
const TRANSFER_HEADER = ['batchId','sku','baseName','spec','qty','unit','reason','price',
  'priceTotal','extraNote','scannedQty','status','importedAt','importedBy','doneAt'];
// staffId/staffName/result 這三個代碼在別的分頁已經有「包貨人員」「揀貨結果」的翻譯，
// 借用會顯示錯的語境（這裡是驗收，不是包貨也不是揀貨），改用不撞名的代碼。
const TRANSFERLOG_HEADER = ['logTime','batchId','sku','baseName','checkerId','checkerName','checkResult','note'];
// ERP匯出的欄位標籤不保證每次都一樣（親眼見過同一份調撥單新舊格式的E欄一個是「數量」
// 一個是「轉撥數量」），所以不認欄位「在第幾欄」，改成認「表頭寫什麼字」，
// 貼上的表頭不管長怎樣、順序怎麼排都認得出來。認不出來的欄位（圖片/轉出庫/轉入庫/
// 庫別名稱這類）不會被丟掉，會原樣併進 extraNote，供人事後查對。
const TRANSFER_FIELD_ALIASES = {
  sku: ['品號', '貨號'], baseName: ['品名'], spec: ['規格'],
  qty: ['數量', '轉撥數量'], unit: ['單位'], reason: ['原因'],
  price: ['零售價', '售價'], priceTotal: ['零售合計', '合計']
};
const TRANSFER_STAGE_FIRST_ROW = 6;   // 表頭（貼上的第一列）落在這一列，資料從下一列開始

// 貼上的資料夾在暫存分頁，這裡建立那張分頁：說明、匯入人員、確認匯入勾選框。
function setupTransferStageSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_TRANSFER_STAGE);
  if(!sh) sh = ss.insertSheet(SHEET_TRANSFER_STAGE);
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).breakApart();
  sh.clear();
  sh.clearNotes();
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).clearDataValidations();
  try{ sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).removeCheckboxes(); }catch(e){}

  sh.getRange('A1:L1').merge();
  sh.getRange('A1').setValue('📦 調撥單匯入（貼上ERP調撥單資料）')
    .setFontSize(14).setFontWeight('bold').setBackground('#e8f0fe');

  sh.getRange('A2').setValue('匯入人員').setFontWeight('bold');
  const staffSh = getSheet(SHEET_STAFF, STAFF_HEADER);
  const staffRows = Math.max(staffSh.getLastRow() - 1, 1);
  sh.getRange('B2').setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInRange(staffSh.getRange(2, colOf(STAFF_HEADER, 'name'), staffRows, 1), true)
    .setAllowInvalid(false).setHelpText('請選擇匯入人員').build());
  sh.getRange('D2').setValue('確認匯入').setFontWeight('bold');
  sh.getRange('E2').insertCheckboxes().setValue(false);
  sh.getRange('F2:L2').merge();
  sh.getRange('F2').setValue('← 貼好資料、選好人員後勾這一格；勾完會自動彈回並顯示結果')
    .setFontColor('#666666');

  sh.getRange('A4:L4').merge();
  sh.getRange('A4').setValue([
      '① 把 ERP 匯出的調撥單資料整塊貼在下面第' + TRANSFER_STAGE_FIRST_ROW + '列開始（要含最上面那一列表頭，例如「品號 品名 規格 數量…」）。',
      '② 貼哪個欄位都可以，程式會照表頭文字自動對應，認不得的欄位會原樣保留在備註裡不會遺漏。',
      '③ 上面選好「匯入人員」、勾選「確認匯入」送出。送出後這裡會清空，可以貼下一張調撥單。',
      '驗收（掃描核對）在 APP「調撥」頁進行，不用在這裡操作。'
    ].join('\n'))
    .setFontSize(10).setFontColor('#666666').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(4, 74);

  // 原本這行跟上面①②③的說明擠在同一列，會把說明蓋掉——現在自己獨立一列，
  // 而且直接把「就是這裡」的完整提醒寫成看得到的文字，不要只靠滑鼠移過去才跳出來的附註，
  // 人常常不知道要去點哪一格才有附註可以看。
  sh.getRange('A5:L5').merge();
  sh.getRange('A5').setValue(
      '↓ 從這裡開始貼上（含表頭）：點下面這一格，把 ERP 匯出的調撥單資料整塊貼上（Ctrl+V）。' +
      '要含最上面那一列表頭（品號/品名/規格/數量…），不能只貼資料不貼表頭；貼在第幾欄不用計較，程式是照表頭文字對應，不是照欄位位置。'
    )
    .setFontSize(11).setFontColor('#1c4587').setFontWeight('bold').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(5, 40);

  [70, 110, 110, 260, 90, 90, 90, 130, 90, 90, 90, 90].forEach(function(w, i){ sh.setColumnWidth(i + 1, w); });
  sh.setFrozenRows(5);
  return {ok:true, 分頁: SHEET_TRANSFER_STAGE};
}

// 把暫存分頁貼上的資料轉成正式的調撥單記錄，然後清空暫存分頁。
// 解析、防重複、寫入都在 transferImportRows_（後端選單的拖檔視窗也用同一套）。
function importTransferStage_(sh, staffName){
  if(!staffName) return '❌ 請先選擇匯入人員';
  const lastRow = sh.getLastRow();
  const headerRow = TRANSFER_STAGE_FIRST_ROW;
  if(lastRow < headerRow + 1) return '⚠️ 沒有偵測到貼上的資料，請先貼上ERP調撥單資料再勾選';
  const lastCol = sh.getLastColumn();
  const headers = sh.getRange(headerRow, 1, 1, lastCol).getDisplayValues()[0];
  const values = sh.getRange(headerRow + 1, 1, lastRow - headerRow, lastCol).getValues();
  const allowDup = sh.getRange(TRANSFER_ALLOW_DUP_CELL).getValue() === true;
  const r = transferImportRows_(headers, values, staffName, allowDup, false);
  if(r.blocked) transferEnsureAllowDupBox_(sh);
  if(r.ok){
    // 清空暫存區準備下一批（只清貼上的範圍，說明／勾選框那幾列不動）
    sh.getRange(headerRow, 1, lastRow - headerRow + 1, lastCol).clearContent();
    if(allowDup) sh.getRange(TRANSFER_ALLOW_DUP_CELL).setValue(false);   // 只放行這一次
  }
  return r.msg;
}

// 調撥單的核心：表頭＋資料列 → 解析 → 防重複 →（dryRun 以外）寫進調撥單。
// 回 {ok, msg, n, batchId, blocked, sample}。blocked＝被防重複擋下（勾「允許重複匯入」可以放行）。
function transferImportRows_(headers, values, staffName, allowDup, dryRun){
  if(!staffName) return {ok:false, msg:'❌ 請先選擇匯入人員'};
  headers = (headers || []).map(function(h){ return String(h == null ? '' : h).trim(); });
  const colMap = {};
  Object.keys(TRANSFER_FIELD_ALIASES).forEach(function(field){
    const aliases = TRANSFER_FIELD_ALIASES[field];
    for(let c = 0; c < headers.length; c++){
      if(aliases.indexOf(headers[c]) >= 0){ colMap[field] = c; break; }
    }
  });
  if(colMap.sku === undefined){
    return {ok:false, msg:'❌ 找不到「品號」欄，請確認資料含表頭列（品號/品名/規格/數量…）'};
  }
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const batchId = 'TR' + Utilities.formatDate(new Date(), tz, 'yyyyMMddHHmmss');
  const now = nowStamp_();
  const items = [];
  (values || []).forEach(function(r){
    const sku = String(r[colMap.sku] || '').trim();
    if(!sku) return;   // 空列跳過，貼上範圍常常比實際資料寬
    const extra = [];
    headers.forEach(function(h, c){
      const known = Object.keys(colMap).some(function(f){ return colMap[f] === c; });
      const v = String(r[c] == null ? '' : r[c]).trim();
      if(!known && v) extra.push(h + ':' + v);
    });
    items.push({
      batchId: batchId, sku: sku,
      baseName: colMap.baseName !== undefined ? String(r[colMap.baseName] || '').trim() : '',
      spec: colMap.spec !== undefined ? String(r[colMap.spec] || '').trim() : '',
      qty: colMap.qty !== undefined ? (Number(String(r[colMap.qty]).replace(/,/g, '')) || 0) : 0,
      unit: colMap.unit !== undefined ? String(r[colMap.unit] || '').trim() : '',
      reason: colMap.reason !== undefined ? String(r[colMap.reason] || '').trim() : '',
      price: colMap.price !== undefined ? r[colMap.price] : '',
      priceTotal: colMap.priceTotal !== undefined ? r[colMap.priceTotal] : '',
      extraNote: extra.join('｜'), scannedQty: 0, status: 'open',
      importedAt: now, importedBy: staffName, doneAt: ''
    });
  });
  if(!items.length) return {ok:false, msg:'⚠️ 沒有解析到任何品項，請確認「品號」欄有資料'};
  const totalQty = items.reduce(function(n, it){ return n + (Number(it.qty) || 0); }, 0);
  const sample = items.slice(0, 3).map(function(it){ return it.sku + '×' + it.qty; });

  // 2026/12/8 同一張調撥單被匯入兩次：第二份的列永遠收不滿（掃描都先扣第一份），變成掛單。
  // 跟最近匯入過、還沒全部放棄的某一批一模一樣，就先擋下來。
  // 真的是另一張內容相同的調撥單，勾「允許重複匯入」再送一次。
  if(!allowDup){
    const same = transferFindSameRun_(items);
    if(same){
      return {ok:false, blocked:true, n: items.length, totalQty: totalQty, sample: sample,
        msg: '⚠️ 沒有匯入：這份內容跟 ' + same.batchId + '（' + same.importedAt + '　' + (same.importedBy || '') + ' 匯入，'
          + same.rows.length + ' 項）一模一樣，看起來是重複匯入。'
          + '如果真的是另一張內容相同的調撥單，勾「允許重複匯入」後再送一次。'};
    }
    // 格式不同但其實是同一批貨（12/7：一份依訂單、一份 ERP 調撥單）：一半以上的品項
    // 已經被 24 小時內的匯入涵蓋，就擋下來。
    const ov = transferOverlapOfNew_(items, now);
    if(ov.n && ov.n * 2 >= items.length){
      return {ok:false, blocked:true, n: items.length, totalQty: totalQty, sample: sample,
        msg: '⚠️ 沒有匯入：這份 ' + items.length + ' 項裡有 ' + ov.n + ' 項，24 小時內已經匯入過（' + ov.from.join('、') + '），'
          + '例如 ' + ov.sample.join('、') + '。同一批貨匯兩次，多出來的那份會一直收不滿。'
          + '如果確定是另一批貨，勾「允許重複匯入」後再送一次。'};
    }
  }
  if(dryRun){
    return {ok:true, dryRun:true, n: items.length, totalQty: totalQty, sample: sample,
            msg: '預覽：' + items.length + ' 個品項、共 ' + totalQty + ' 件（例：' + sample.join('、') + '）'};
  }

  const dst = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
  const start = dst.getLastRow() + 1;
  dst.getRange(start, colOf(TRANSFER_HEADER, 'batchId'), items.length, 1).setNumberFormat('@');
  dst.getRange(start, colOf(TRANSFER_HEADER, 'sku'), items.length, 1).setNumberFormat('@');
  dst.getRange(start, colOf(TRANSFER_HEADER, 'importedAt'), items.length, 1).setNumberFormat('@');
  dst.getRange(start, 1, items.length, TRANSFER_HEADER.length)
     .setValues(items.map(function(o){ return TRANSFER_HEADER.map(function(h){ return o[h]; }); }));
  try{ mirrorTransferToWorkspace_(); }catch(err){ /* 鏡射失敗不影響匯入本身已經成功寫進我們後端 */ }
  return {ok:true, n: items.length, totalQty: totalQty, batchId: batchId, sample: sample,
          msg: '✅ 已匯入 ' + items.length + ' 個品項，批次編號 ' + batchId};
}

// 「確認匯入」E2 的勾選框不見了（2026-12-14 截圖：只剩一格空白，沒辦法勾）。
// 匯入本身只清內容、不會拿掉勾選框；會不見多半是有人把資料貼到第 2 列（貼上連驗證一起蓋掉）、
// 或用了「清除格式／資料驗證」。不追是誰弄掉的，改成自己補回來：
// 這一頁只要有人編輯就檢查一次（onEdit），開試算表、每 5 分鐘排程也各檢查一次。
function transferStageEnsureCheckbox_(sh){
  try{
    if(!sh) sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_TRANSFER_STAGE);
    if(!sh) return false;
    const cell = sh.getRange('E2');
    const dv = cell.getDataValidation();
    const isBox = !!dv && dv.getCriteriaType() === SpreadsheetApp.DataValidationCriteria.CHECKBOX;
    if(isBox) return false;
    cell.insertCheckboxes();
    cell.setValue(false);
    return true;
  }catch(e){ return false; }
}

// ---- 調撥單重複匯入：預防＋清理 ----
const TRANSFER_ALLOW_DUP_CELL = 'B3';
const TRANSFER_DUP_WINDOW_DAYS = 14;   // 跟這麼多天內匯入過的比對；更早的同內容當成另一張單
function transferEnsureAllowDupBox_(sh){
  try{
    if(String(sh.getRange('A3').getValue()) !== '允許重複匯入'){
      sh.getRange('A3').setValue('允許重複匯入').setFontWeight('bold').setFontColor('#b45309');
      sh.getRange(TRANSFER_ALLOW_DUP_CELL).insertCheckboxes().setValue(false);
      sh.getRange('C3').setValue('← 只有真的是另一張內容相同的調撥單才勾；匯入後自動取消勾選').setFontColor('#666666');
    }
  }catch(e){}
}
// 一列的「內容」：品號、數量、規格、其他欄位。批次編號、時間、人員、掃描進度不算。
function transferRowKey_(r){
  return [String(r.sku||'').trim(), Number(r.qty)||0, String(r.spec||'').trim(), String(r.extraNote||'').trim()].join('\u0001');
}
function transferRunKey_(rows){ return rows.map(transferRowKey_).sort().join('\u0002'); }
// 把調撥單切成一次一次的匯入。同一秒內被觸發兩次的話，兩次會拿到同一個批次編號，
// 那一批會是「同一串內容接著再來一遍」——拆成兩次看。
function transferRuns_(rows){
  const byBatch = {}, order = [];
  rows.forEach(function(r){
    const b = String(r.batchId||'');
    if(!byBatch[b]){ byBatch[b] = []; order.push(b); }
    byBatch[b].push(r);
  });
  const runs = [];
  const split = function(list){
    const n = list.length;
    if(n >= 2 && n % 2 === 0){
      const a = list.slice(0, n/2), b = list.slice(n/2);
      if(a.map(transferRowKey_).join('\u0002') === b.map(transferRowKey_).join('\u0002')){ split(a); split(b); return; }
    }
    runs.push({batchId: String(list[0].batchId||''), importedAt: cellToText(list[0].importedAt, true),
               importedBy: list[0].importedBy || '', rows: list, key: transferRunKey_(list)});
  };
  order.forEach(function(b){ split(byBatch[b].slice().sort(function(x, y){ return x._row - y._row; })); });
  return runs;
}
function transferRunAlive_(run){ return run.rows.some(function(r){ return String(r.status||'').trim() !== 'cancelled'; }); }
function transferStampMs_(t){
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(String(t||''));
  return m ? new Date(+m[1], +m[2]-1, +m[3], +(m[4]||0), +(m[5]||0), +(m[6]||0)).getTime() : 0;
}
function transferOverlapOfNew_(items, now){
  const rows = readRows(SHEET_TRANSFER, TRANSFER_HEADER);
  const fresh = items.map(function(it, i){ return Object.assign({}, it, {_row: 1e9 + i, status: 'open', importedAt: now, batchId: '（這次）'}); });
  const dups = transferOverlapPlan_(rows.concat(fresh)).filter(function(d){ return d.r._row >= 1e9; });
  const from = {};
  dups.forEach(function(d){ d.claims.forEach(function(c){ from[c.p.run.batchId + ' ' + c.p.run.importedBy] = 1; }); });
  return {n: dups.length, from: Object.keys(from).slice(0, 3),
          sample: dups.slice(0, 3).map(function(d){ return String(d.r.sku) + ' ' + String(d.r.baseName||'').slice(0, 10); })};
}
function transferFindSameRun_(items){
  const key = transferRunKey_(items);
  const since = Date.now() - TRANSFER_DUP_WINDOW_DAYS * 86400000;
  const runs = transferRuns_(readRows(SHEET_TRANSFER, TRANSFER_HEADER));
  for(let i = runs.length - 1; i >= 0; i--){
    const r = runs[i];
    if(r.key !== key || !transferRunAlive_(r)) continue;
    const t = transferStampMs_(r.importedAt);
    if(t && t < since) continue;
    return r;
  }
  return null;
}

// 「訂單:XXXX」：依訂單匯入的那種格式，其他欄位裡會帶訂單號。兩列都有訂單號而且不同＝不同訂單各自要的，不是重複。
function transferOrderOf_(r){ const m = /訂單[:：]\s*([0-9A-Za-z]+)/.exec(String(r.extraNote||'')); return m ? m[1] : ''; }
const TRANSFER_OVERLAP_WINDOW_MS = 24 * 3600000;
// 找出「後來又匯入一次」的列（2026/12/7 實際狀況）：同一批貨被匯了兩次，而且兩次格式不一樣——
// 一次是依訂單的清單（品名是蝦皮標題、其他欄位帶訂單號），一次是 ERP 調撥單（品名是 ERP 的、數量合併）。
// 所以不能要求內容一模一樣，改成以「品號＋數量」比：一列還沒收完的，如果同品號在它之前 24 小時內
// 匯入過、還沒被別列認走的數量夠蓋過它，它就是重複的。
// 回傳 [{row, claims:[{row, qty}]}]，照時間順序處理，先匯入的永遠是「保留」的那一方。
function transferOverlapPlan_(rows){
  const runs = transferRuns_(rows);
  runs.forEach(function(r, i){ r._t = transferStampMs_(r.importedAt); r._i = i; });
  const ordered = runs.slice().sort(function(a, b){ return (a._t - b._t) || (a.rows[0]._row - b.rows[0]._row) || (a._i - b._i); });
  const pool = {};   // sku → [{row, t, qty, claimed, order}]
  const dups = [];
  ordered.forEach(function(run){
    run.rows.forEach(function(r){
      const st = String(r.status||'').trim();
      if(st === 'cancelled') return;
      const sku = String(r.sku||'').trim(), qty = Number(r.qty)||0, order = transferOrderOf_(r);
      const list = pool[sku] = pool[sku] || [];
      if(st === 'open'){
        const usable = list.filter(function(p){
          return p.run !== run && p.t >= run._t - TRANSFER_OVERLAP_WINDOW_MS && p.qty > p.claimed
            && !(order && p.order && order !== p.order);
        });
        const avail = usable.reduce(function(n, p){ return n + p.qty - p.claimed; }, 0);
        if(qty > 0 && avail >= qty){
          let need = qty; const claims = [];
          usable.forEach(function(p){ if(!need) return; const take = Math.min(need, p.qty - p.claimed); p.claimed += take; need -= take; claims.push({p: p, qty: take}); });
          dups.push({r: r, run: run, claims: claims});
          return;
        }
      }
      list.push({r: r, run: run, t: run._t, qty: qty, claimed: 0, order: order});
    });
  });
  return dups;
}

// 清理：重複的那一列放棄；它身上萬一有掃描數，先補進被它重複的那幾列（補滿為止），
// 補不完代表貨真的多來了，那一列留著、不放棄，給人判斷。
// dryRun=true 只回報會做什麼，不寫入。
function transferDedupe_(dryRun){
  const work = function(){
    const sh = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
    const rows = readRows(SHEET_TRANSFER, TRANSFER_HEADER);
    const dups = transferOverlapPlan_(rows);
    const now = nowStamp_();
    const actions = [], logs = [], touched = {}, pairs = {};
    dups.forEach(function(d){
      const r = d.r;
      let s = Number(r.scannedQty)||0;
      d.claims.forEach(function(c){
        const k = c.p.r;
        const room = Math.max(0, (Number(k.qty)||0) - (Number(k.scannedQty)||0));
        const mv = Math.min(room, s);
        if(mv){
          k.scannedQty = (Number(k.scannedQty)||0) + mv; s -= mv;
          if(Number(k.scannedQty) >= (Number(k.qty)||0) && String(k.status) !== 'done'){ k.status = 'done'; k.doneAt = now; }
          touched[k._row] = k;
        }
      });
      const keepDesc = d.claims.map(function(c){ return c.p.run.batchId + ' 第' + c.p.r._row + '列'; }).join('、');
      const keepBatch = d.claims.length ? d.claims[0].p.run.batchId : '';
      const pk = d.run.batchId + ' → ' + keepBatch;
      pairs[pk] = pairs[pk] || {dup: d.run, keep: d.claims.length ? d.claims[0].p.run : null, n: 0};
      pairs[pk].n++;
      const act = {sku: String(r.sku), baseName: r.baseName, 重複: d.run.batchId + ' 第' + r._row + '列',
                   重複的匯入人: d.run.importedBy, 保留: keepDesc, 數量: Number(r.qty)||0, 重複那份已掃: Number(r.scannedQty)||0};
      if(s === 0){
        r.scannedQty = 0; r.status = 'cancelled'; r.doneAt = now; touched[r._row] = r;
        act.處理 = '放棄' + (act.重複那份已掃 ? '（' + act.重複那份已掃 + ' 件掃描併入保留那邊）' : '');
        logs.push([now, d.run.batchId, r.sku, r.baseName, '', '系統', 'cancelled', '重複匯入，已由 ' + keepDesc + ' 涵蓋']);
      }else{
        if(s !== act.重複那份已掃){ r.scannedQty = s; touched[r._row] = r; }
        act.處理 = '貨比保留那邊多（多 ' + s + ' 件），留給人判斷';
      }
      actions.push(act);
    });
    if(!dryRun){
      const cS = colOf(TRANSFER_HEADER, 'scannedQty'), cD = colOf(TRANSFER_HEADER, 'doneAt');
      Object.keys(touched).forEach(function(row){
        const r = touched[row];
        sh.getRange(+row, cS, 1, 2).setValues([[Number(r.scannedQty)||0, r.status]]);
        sh.getRange(+row, cD).setNumberFormat('@').setValue(cellToText(r.doneAt, true) || '');
      });
      if(logs.length){
        const logSh = getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER);
        const start = logSh.getLastRow() + 1;
        logSh.getRange(start, 1, logs.length, 1).setNumberFormat('@');
        logSh.getRange(start, 1, logs.length, TRANSFERLOG_HEADER.length).setValues(logs);
        appendSysLog_('調撥單重複匯入清理', '', '', '放棄 ' + logs.length + ' 列：'
          + actions.slice(0, 30).map(function(a){ return a.sku + '(' + a.重複 + ')'; }).join('、'));
      }
    }
    const dupRuns = Object.keys(pairs).map(function(k){
      const p = pairs[k];
      return p.dup.batchId + '（' + p.dup.importedAt + ' ' + p.dup.importedBy + '）有 ' + p.n + ' 列已由 '
        + (p.keep ? p.keep.batchId + '（' + p.keep.importedAt + ' ' + p.keep.importedBy + '）' : '先前匯入') + ' 涵蓋';
    });
    return {ok:true, dryRun: !!dryRun, 重複的匯入: dupRuns, 會放棄: actions.filter(function(a){ return /^放棄/.test(a.處理); }).length,
            要人判斷: actions.filter(function(a){ return !/^放棄/.test(a.處理); }).length, 明細: actions};
  };
  const res = dryRun ? work() : withScriptLock_('transferDedupe_', work);
  if(!dryRun && res.明細.length) runAfterLock_(function(){ try{ mirrorTransferToWorkspace_(); }catch(e){} });
  return res;
}
function transferDedupeText_(r){
  if(!r.重複的匯入.length) return '沒有找到重複匯入的調撥單。';
  const lines = ['重複匯入（後面匯入的 → 已經被前面的涵蓋）：'].concat(r.重複的匯入.map(function(x){ return '・' + x; }));
  lines.push('', (r.dryRun ? '會' : '已') + '放棄 ' + r.會放棄 + ' 列' + (r.要人判斷 ? '；' + r.要人判斷 + ' 列貨比較多，保留給人判斷' : '') + '。');
  r.明細.slice(0, 30).forEach(function(a){
    lines.push(a.sku + ' ' + String(a.baseName||'').slice(0, 12) + ' ×' + a.數量 + '（' + a.重複 + '）→ ' + a.處理);
  });
  if(r.明細.length > 30) lines.push('…其餘 ' + (r.明細.length - 30) + ' 列略');
  return lines.join('\n');
}
// 整天放棄：某一天匯入、到現在還沒收完的調撥品項全部放棄（12/9：12/7 那批貨不會再來了，
// 待驗收清單裡 54 項要一項一項按放棄太慢也容易漏）。只動 open 的；已完成、已放棄的不碰。
// ymd 接受 2026/12/07、2026/12/7、2026-12-07、12/7（今年）。
function transferParseYmd_(txt){
  const t = String(txt||'').trim().replace(/-/g, '/');
  let m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(t);
  if(m) return {y: +m[1], m: +m[2], d: +m[3]};
  m = /^(\d{1,2})\/(\d{1,2})$/.exec(t);
  if(m) return {y: new Date().getFullYear(), m: +m[1], d: +m[2]};
  return null;
}
function transferCancelByDate_(ymdText, dryRun, who){
  const ymd = transferParseYmd_(ymdText);
  if(!ymd) return {ok:false, error:'日期看不懂：「' + ymdText + '」，請輸入像 2026/12/07 這樣的日期'};
  const label = ymd.y + '/' + ('0' + ymd.m).slice(-2) + '/' + ('0' + ymd.d).slice(-2);
  const work = function(){
    const rows = readRows(SHEET_TRANSFER, TRANSFER_HEADER);
    const hits = rows.filter(function(r){
      if(String(r.status||'').trim() !== 'open') return false;
      const t = transferStampMs_(cellToText(r.importedAt, true));
      if(!t) return false;
      const d = new Date(t);
      return d.getFullYear() === ymd.y && d.getMonth() + 1 === ymd.m && d.getDate() === ymd.d;
    });
    const byBatch = {};
    hits.forEach(function(r){ const k = r.batchId + '（' + (r.importedBy||'') + '）'; byBatch[k] = (byBatch[k]||0) + 1; });
    if(!dryRun && hits.length){
      const sh = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
      const now = nowStamp_();
      const cS = colOf(TRANSFER_HEADER, 'status'), cD = colOf(TRANSFER_HEADER, 'doneAt');
      hits.forEach(function(r){
        sh.getRange(r._row, cS).setValue('cancelled');
        sh.getRange(r._row, cD).setNumberFormat('@').setValue(now);
      });
      const logs = hits.map(function(r){
        return [now, r.batchId, r.sku, r.baseName, '', who || '後端選單', 'cancelled',
                label + ' 匯入的整批放棄（已收 ' + (Number(r.scannedQty)||0) + '／應收 ' + (Number(r.qty)||0) + '）'];
      });
      const logSh = getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER);
      const start = logSh.getLastRow() + 1;
      logSh.getRange(start, 1, logs.length, 1).setNumberFormat('@');
      logSh.getRange(start, 1, logs.length, TRANSFERLOG_HEADER.length).setValues(logs);
      appendSysLog_('調撥單整天放棄', '', '', label + ' 匯入、未收完的 ' + hits.length + ' 列：'
        + Object.keys(byBatch).map(function(k){ return k + ' ' + byBatch[k] + ' 列'; }).join('、'));
    }
    return {ok:true, dryRun: !!dryRun, 日期: label, 列數: hits.length, 依批次: byBatch,
            明細: hits.map(function(r){ return {row: r._row, sku: r.sku, baseName: r.baseName, qty: Number(r.qty)||0, scanned: Number(r.scannedQty)||0, batchId: r.batchId}; })};
  };
  const res = dryRun ? work() : withScriptLock_('transferCancelByDate_', work);
  if(!dryRun && res.ok && res.列數) runAfterLock_(function(){ try{ mirrorTransferToWorkspace_(); }catch(e){} });
  return res;
}
function transferCancelByDateText_(r){
  if(!r.列數) return r.日期 + ' 匯入的調撥品項都已經收完或放棄了，沒有要放棄的。';
  const lines = [r.日期 + ' 匯入、還沒收完的：' + r.列數 + ' 列'];
  Object.keys(r.依批次).forEach(function(k){ lines.push('・' + k + '：' + r.依批次[k] + ' 列'); });
  lines.push('');
  r.明細.slice(0, 25).forEach(function(a){ lines.push(a.sku + ' ' + String(a.baseName||'').slice(0, 14) + '　應收' + a.qty + ' 已掃' + a.scanned); });
  if(r.明細.length > 25) lines.push('…其餘 ' + (r.明細.length - 25) + ' 列略');
  return lines.join('\n');
}
function menuTransferCancelByDate(){
  const ui = SpreadsheetApp.getUi();
  const ask = ui.prompt('整天放棄未收完的調撥品項', '輸入匯入日期（例如 2026/12/07）。\n只會放棄那一天匯入、還沒收完的；已完成的不動。下一步會先列出來給你確認。', ui.ButtonSet.OK_CANCEL);
  if(ask.getSelectedButton() !== ui.Button.OK) return;
  let r;
  try{ r = transferCancelByDate_(ask.getResponseText(), true); }catch(err){ ui.alert('讀取失敗：' + err); return; }
  if(!r.ok){ ui.alert(r.error); return; }
  if(!r.列數){ ui.alert(transferCancelByDateText_(r)); return; }
  if(ui.alert('確定放棄這些？', transferCancelByDateText_(r) + '\n\n放棄後就不會出現在 APP 的待驗收清單。確定？', ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) return;
  try{ r = transferCancelByDate_(ask.getResponseText(), false, '後端選單'); }catch(err){ ui.alert('放棄失敗：' + err); return; }
  ui.alert('完成', '已放棄 ' + r.列數 + ' 列（' + r.日期 + ' 匯入）。\n每一列都寫進了「調撥驗收紀錄」和「系統紀錄」。', ui.ButtonSet.OK);
}

function menuTransferDedupePreview(){
  const ui = SpreadsheetApp.getUi();
  let r;
  try{ r = transferDedupe_(true); }catch(err){ ui.alert('預覽失敗：' + err); return; }
  ui.alert('調撥單重複匯入：預覽（沒有寫入）', transferDedupeText_(r), ui.ButtonSet.OK);
}
function menuTransferDedupeApply(){
  const ui = SpreadsheetApp.getUi();
  let r;
  try{ r = transferDedupe_(true); }catch(err){ ui.alert('讀取失敗：' + err); return; }
  if(!r.明細.length){ ui.alert(transferDedupeText_(r)); return; }
  if(ui.alert('清除重複匯入', transferDedupeText_(r) + '\n\n確定執行？', ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) return;
  try{ r = transferDedupe_(false); }catch(err){ ui.alert('清除失敗：' + err); return; }
  ui.alert('完成', transferDedupeText_(r), ui.ButtonSet.OK);
}

// 目前待驗收清單。以「開放中」的列為主，另外附上今天已完成的，
// 讓剛掃完的人重新整理頁面後還能看到自己剛做完的結果，不會以為沒送出去。
function getTransferPending(){
  const rows = readRows(SHEET_TRANSFER, TRANSFER_HEADER);
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  const map = function(r){
    return {row: r._row, batchId: r.batchId, sku: r.sku, baseName: r.baseName, spec: r.spec,
            qty: Number(r.qty) || 0, scannedQty: Number(r.scannedQty) || 0,
            unit: r.unit, reason: r.reason, extraNote: r.extraNote,
            importedAt: cellToText(r.importedAt, true), importedBy: r.importedBy};
  };
  const open = rows.filter(function(r){ return r.status === 'open'; });
  const recentDone = rows.filter(function(r){
    return r.status === 'done' && String(cellToText(r.doneAt, true) || '').indexOf(today) === 0;
  });
  return {ok:true, items: open.map(map), recentDone: recentDone.map(map).reverse().slice(0, 30)};
}

// 掃描核對，一次可以送一批（跟揀貨掃描同一套樂觀更新＋批次送出的做法，
// 現場連續掃描不能每掃一件就等一次網路）。
// 以「品號」找還缺件數的最早一批（FIFO）去扣，不要求指定調撥單——
// 這就是使用者要的「以單品項核對，不以整單核對」：現場掃到什麼就核對什麼，
// 不用先選是哪一張調撥單。
function scanTransferBatch(ops){
  ops = ops || [];
  if(!ops.length) return {ok:true, results:[]};
  // 分段計時：11/20 15:56 有一次佔鎖 132 秒（平常 1 秒），光看總數不知道卡在哪一段。
  // 只有真的慢（超過門檻）才會跟著鎖紀錄寫出來，平常零成本。
  const _t0 = Date.now();
  const sh = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
  const last = sh.getLastRow();
  const n = Math.max(last - 1, 0);
  const vals = n ? sh.getRange(2, 1, n, TRANSFER_HEADER.length).getValues() : [];
  const _tRead = Date.now() - _t0;
  const col = {};
  TRANSFER_HEADER.forEach(function(h){ col[h] = colOf(TRANSFER_HEADER, h) - 1; });

  function findOpenRow(sku){
    let bestIdx = -1, bestTime = null;
    for(let i = 0; i < vals.length; i++){
      if(String(vals[i][col.sku] || '').trim() !== sku) continue;
      if(vals[i][col.status] !== 'open') continue;
      const qty = Number(vals[i][col.qty]) || 0;
      const scanned = Number(vals[i][col.scannedQty]) || 0;
      if(scanned >= qty) continue;
      const t = String(vals[i][col.importedAt] || '');
      if(bestIdx < 0 || t < bestTime){ bestIdx = i; bestTime = t; }
    }
    return bestIdx;
  }

  // 大部分掃描都只是「已掃+1、還沒收滿」，完全沒動到 doneAt 那一欄。原本不管有沒有動
  // 都要多付「整段setNumberFormat + 整段setValues」兩次範圍寫入，這裡記一下真的有沒有
  // 動過，沒動過就整組跳過。
  const changedRows = {}, logRows = [], results = [];
  let doneAtTouched = false;
  ops.forEach(function(op){
    const sku = String(op.sku || '').trim();
    if(!sku) return;
    const time = op.time || nowStamp_();
    if(op.undo){
      const idx = vals.findIndex(function(r, i){ return i + 2 === Number(op.matchedRow); });
      if(idx < 0){ results.push({ok:false, reason:'undo_not_found', sku: sku}); return; }
      const scanned = Number(vals[idx][col.scannedQty]) || 0;
      if(scanned <= 0){ results.push({ok:false, reason:'nothing_to_undo', sku: sku}); return; }
      vals[idx][col.scannedQty] = scanned - 1;
      vals[idx][col.status] = 'open';
      vals[idx][col.doneAt] = '';
      doneAtTouched = true;
      changedRows[idx] = true;
      logRows.push({logTime: time, batchId: vals[idx][col.batchId], sku: sku,
        baseName: vals[idx][col.baseName], checkerId: op.staffId || '', checkerName: op.staffName || '',
        checkResult: 'undo', note: ''});
      results.push({ok:true, sku: sku, row: idx + 2, scannedQty: scanned - 1,
        qty: vals[idx][col.qty], status: 'open', undo: true});
      return;
    }
    const idx = findOpenRow(sku);
    if(idx < 0){
      logRows.push({logTime: time, batchId: '', sku: sku, baseName: '',
        checkerId: op.staffId || '', checkerName: op.staffName || '', checkResult: 'no_match', note: ''});
      results.push({ok:false, reason:'no_match', sku: sku});
      return;
    }
    const newScanned = (Number(vals[idx][col.scannedQty]) || 0) + 1;
    const qty = Number(vals[idx][col.qty]) || 0;
    const done = newScanned >= qty;
    vals[idx][col.scannedQty] = newScanned;
    vals[idx][col.status] = done ? 'done' : 'open';
    if(done){ vals[idx][col.doneAt] = time; doneAtTouched = true; }
    changedRows[idx] = true;
    logRows.push({logTime: time, batchId: vals[idx][col.batchId], sku: sku,
      baseName: vals[idx][col.baseName], checkerId: op.staffId || '', checkerName: op.staffName || '',
      checkResult: 'matched', note: ''});
    results.push({ok:true, sku: sku, row: idx + 2, batchId: vals[idx][col.batchId],
      baseName: vals[idx][col.baseName], scannedQty: newScanned, qty: qty,
      status: vals[idx][col.status]});
  });

  // 原本每一列改動都分開打4次setValue/setNumberFormat，現場一次掃一批（例如
  // 連續掃10件）就是40次來回，是「掃完後查核偏慢」的主因之一。vals已經是
  // 整張表剛讀出來的權威內容（這個函式全程都在寫入鎖保護下執行，不會有其他
  // 寫入者插進來），所以改動的列不管有沒有全部相鄰，直接用「最小列～最大列」
  // 的範圍一次寫回scannedQty+status（兩欄相鄰，一次setValues）、doneAt（另一次），
  // 沒改動的列寫回去的還是它原本的值，不會被覆蓋錯。範圍異常大（例如同一批
  // 掃描剛好命中表格頭尾兩端）才退回逐列寫，避免真的很分散時反而多寫一堆無謂的儲存格。
  const _tW0 = Date.now();
  const changedIdxs = Object.keys(changedRows).map(Number);
  if(changedIdxs.length){
    const minI = Math.min.apply(null, changedIdxs), maxI = Math.max.apply(null, changedIdxs);
    const span = maxI - minI + 1;
    if(span <= 500){
      const scannedStatusBlock = [], doneAtBlock = [];
      for(let i = minI; i <= maxI; i++){
        scannedStatusBlock.push([vals[i][col.scannedQty], vals[i][col.status]]);
        doneAtBlock.push([vals[i][col.doneAt]]);
      }
      sh.getRange(minI + 2, col.scannedQty + 1, span, 2).setValues(scannedStatusBlock);
      if(doneAtTouched){
        sh.getRange(minI + 2, col.doneAt + 1, span, 1).setNumberFormat('@');
        sh.getRange(minI + 2, col.doneAt + 1, span, 1).setValues(doneAtBlock);
      }
    }else{
      changedIdxs.forEach(function(i){
        const row = i + 2;
        sh.getRange(row, col.scannedQty + 1, 1, 2).setValues([[vals[i][col.scannedQty], vals[i][col.status]]]);
        if(doneAtTouched){
          sh.getRange(row, col.doneAt + 1).setNumberFormat('@');
          sh.getRange(row, col.doneAt + 1).setValue(vals[i][col.doneAt]);
        }
      });
    }
  }

  const _tWrite = Date.now() - _tW0, _tL0 = Date.now();
  if(logRows.length){
    const logSh = getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER);
    const start = logSh.getLastRow() + 1;
    logSh.getRange(start, colOf(TRANSFERLOG_HEADER, 'logTime'), logRows.length, 1).setNumberFormat('@');
    logSh.getRange(start, 1, logRows.length, TRANSFERLOG_HEADER.length)
         .setValues(logRows.map(function(o){ return TRANSFERLOG_HEADER.map(function(h){ return o[h]; }); }));
  }
  _lockNote_ = '讀調撥單 ' + _tRead + 'ms（' + n + ' 列）／寫調撥單 ' + _tWrite + 'ms／寫驗收紀錄 '
    + (Date.now() - _tL0) + 'ms／' + ops.length + ' 筆（其餘是最後送出的時間）';

  // vals 就是這個函式一開始整張讀出來、而且已經套用完這批改動的權威內容，跟鏡射函式
  // 自己再 readRows 一次會得到的東西一模一樣（差別只在物件包裝）。整張表重讀一次是
  // 開檔+整欄讀取，直接把手上這份轉成同樣格式傳過去，鏡射就不用再讀第二次。
  const mirrorRows = vals.map(function(r, i){
    const o = {_row: i + 2};
    TRANSFER_HEADER.forEach(function(h, idx){ o[h] = r[idx]; });
    return o;
  });
  runAfterLock_(function(){ mirrorTransferToWorkspaceDebounced_(mirrorRows); });
  return {ok:true, results: results};
}

// 手動放棄一筆（ERP資料key錯、這批貨其實不會來了之類）。
// 只允許對還是「open」的列動作，已經完成或已經放棄過的不能重複操作。
function closeTransferItem(body){
  const row = Number((body && body.row) || 0);
  const reason = String((body && body.reason) || '').trim();
  const staffId = String((body && body.staffId) || '').trim();
  const staffName = String((body && body.staffName) || '').trim();
  if(!row) return {ok:false, error:'請提供列號'};
  if(!staffName) return {ok:false, error:'請先選擇人員'};
  const sh = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
  if(row < 2 || row > sh.getLastRow()) return {ok:false, error:'找不到這一列'};
  const v = sh.getRange(row, 1, 1, TRANSFER_HEADER.length).getValues()[0];
  const status = v[colOf(TRANSFER_HEADER, 'status') - 1];
  if(status !== 'open') return {ok:false, error:'這筆已經不是待處理狀態了（' + status + '）'};
  const sku = v[colOf(TRANSFER_HEADER, 'sku') - 1];
  const now = nowStamp_();
  sh.getRange(row, colOf(TRANSFER_HEADER, 'status')).setValue('cancelled');
  sh.getRange(row, colOf(TRANSFER_HEADER, 'doneAt')).setNumberFormat('@');
  sh.getRange(row, colOf(TRANSFER_HEADER, 'doneAt')).setValue(now);
  getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER).appendRow([now,
    v[colOf(TRANSFER_HEADER, 'batchId') - 1], sku, v[colOf(TRANSFER_HEADER, 'baseName') - 1],
    staffId, staffName, 'cancelled', reason]);
  runAfterLock_(function(){ mirrorTransferToWorkspaceDebounced_(); });
  return {ok:true, row: row, sku: sku};
}

// ---- 鏡射回「文山出貨 工作區」的「調撥驗收」分頁 ----
// 使用者已同意破例寫入，但只限這一個分頁；除此之外任何分頁都不寫。
// 只寫 B~J（品項清單）跟 P（掃描序列）；A/K/L/M/N/O/Q 完全不碰——
// M應收合計/N實收合計/Q檢驗是那個分頁本來就有的公式，我們沒有新增或修改任何公式，
// 只是把資料放進公式會讀的欄位，讓它們自己算。
const TRANSFER_WORKBOOK_ID = '1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ';
const TRANSFER_MIRROR_TAB = '調撥驗收';
const TRANSFER_MIRROR_FIRST_ROW = 2;
const TRANSFER_MIRROR_MAX_ROWS = 200;   // 該分頁公式鋪到約219列，抓200留一點餘裕

// 這支函式本身很貴：開一份外部試算表＋重新整欄讀「調撥單」「調撥驗收紀錄」
// （scanTransferBatch剛剛才讀過一次「調撥單」，這裡等於又讀一次）＋寫兩塊
// 各200列的儲存格——原本掃描/放棄每呼叫一次就同步跑一次，現場連續掃一批
// 就要付好幾次這個代價，是「掃完後查核偏慢」的另一個主因。這個鏡射本來就已經
// 有20分鐘一次的排程（mirrorTransferScheduled_，見installAutomationTriggers_）
// 當保底，不需要每一下掃描都即時同步——改成短TTL去抖動：一段時間內只有第一次
// 呼叫真的執行，後面幾次直接跳過，讓「文山出貨 工作區」的調撥驗收分頁還是
// 幾秒內就能看到最新掃描結果，但不會每一下都重付一次開外部檔案+大量寫入的代價。
const TRANSFER_MIRROR_DEBOUNCE_KEY = 'transferMirrorDebounceV1';
const TRANSFER_MIRROR_DEBOUNCE_SEC = 8;
function mirrorTransferToWorkspaceDebounced_(rowsOverride){
  const cache = CacheService.getScriptCache();
  let recentlyMirrored = false;
  try{ recentlyMirrored = !!cache.get(TRANSFER_MIRROR_DEBOUNCE_KEY); }catch(err){ /* 讀快取失敗就當沒去抖動過，照樣鏡射 */ }
  if(recentlyMirrored) return {ok:true, skipped:true};
  try{ cache.put(TRANSFER_MIRROR_DEBOUNCE_KEY, '1', TRANSFER_MIRROR_DEBOUNCE_SEC); }catch(err){ /* 存不進去不影響這次鏡射本身 */ }
  return mirrorTransferToWorkspace_(rowsOverride);
}

// rowsOverride：呼叫端剛剛才整張讀過「調撥單」的話直接把那份傳進來，省掉重讀一次。
// 沒傳（排程、手動觸發）就照舊自己讀。
function mirrorTransferToWorkspace_(rowsOverride){
  const ss = openSheetMemo_(TRANSFER_WORKBOOK_ID);
  const sh = ss.getSheetByName(TRANSFER_MIRROR_TAB);
  if(!sh) return {ok:false, error:'找不到「' + TRANSFER_MIRROR_TAB + '」分頁'};

  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  const rows = rowsOverride || readRows(SHEET_TRANSFER, TRANSFER_HEADER);
  // 只鏡射「還在處理」或「今天完成」的——那個分頁本來就每天20:30被清空重來，
  // 鏡射太久以前完成的批次進去，會讓人誤以為是今天發生的事。
  const visible = rows.filter(function(r){
    if(r.status === 'cancelled') return false;
    if(r.status === 'open') return true;
    return String(cellToText(r.doneAt, true) || '').indexOf(today) === 0;
  });
  const visibleIds = {};
  visible.forEach(function(r){ visibleIds[r.batchId] = true; });
  const items = visible.slice(-TRANSFER_MIRROR_MAX_ROWS);

  const itemBlock = [];
  for(let i = 0; i < TRANSFER_MIRROR_MAX_ROWS; i++){
    const r = items[i];
    itemBlock.push(r ? [r.sku, r.baseName, r.spec, r.qty, r.unit, r.reason, r.price, r.priceTotal]
                      : ['', '', '', '', '', '', '', '']);
  }
  // B~I 沒有「圖片」欄（那是舊ERP貼上習慣才有，我們的資料不含圖片檔）。
  // 表頭跟兩欄的文字格式（品號/驗收欄要是純文字，否則「065」這種尺碼會被吃成數字65）
  // 原本每次鏡射都無條件重寫一次，那是三次範圍寫入、而且其中兩次蓋的是200列。
  // 這些東西只有在那個分頁被20:30的模板還原沖掉時才會不見，平常一直都在——
  // 改成先讀一列表頭比對，對得上就整組跳過，對不上（＝真的被還原過）才補寫回去。
  // 自我修復的效果一樣，代價從「每次三次寫入」變成「每次一次讀取」。
  const MIRROR_HEADER = ['品號', '品名', '規格', '數量', '單位', '原因', '零售價', '零售合計'];
  const curHeader = sh.getRange(1, 2, 1, 8).getValues()[0];
  const headerOk = MIRROR_HEADER.every(function(h, i){ return String(curHeader[i]) === h; });
  if(!headerOk){
    sh.getRange(1, 2, 1, 8).setValues([MIRROR_HEADER]);
    sh.getRange(TRANSFER_MIRROR_FIRST_ROW, 2, TRANSFER_MIRROR_MAX_ROWS, 1).setNumberFormat('@');  // B品號
    sh.getRange(TRANSFER_MIRROR_FIRST_ROW, 16, TRANSFER_MIRROR_MAX_ROWS, 1).setNumberFormat('@'); // P驗收
  }
  sh.getRange(TRANSFER_MIRROR_FIRST_ROW, 2, TRANSFER_MIRROR_MAX_ROWS, 8).setValues(itemBlock);

  const logs = readRows(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER)
    .filter(function(r){ return r.checkResult === 'matched' && visibleIds[r.batchId]; })
    .slice(-TRANSFER_MIRROR_MAX_ROWS);
  const pBlock = [];
  for(let i = 0; i < TRANSFER_MIRROR_MAX_ROWS; i++){ pBlock.push([logs[i] ? logs[i].sku : '']); }
  // P欄的文字格式跟著上面的表頭檢查一起補，這裡只寫值
  sh.getRange(TRANSFER_MIRROR_FIRST_ROW, 16, TRANSFER_MIRROR_MAX_ROWS, 1).setValues(pBlock);

  return {ok:true, items: items.length, scans: logs.length};
}

// 暫時性診斷用：使用者反映調撥驗收單筆掃描後還是有~5秒延遲，先量測一次真正
// 的耗時分佈在哪，不要用猜的（同一個原則這份記憶庫已經記過很多次）。只做
// 「一次呼叫」的單筆計時，不在同一次執行內重複呼叫scanTransferBatch本身
// （這個曾經在別的功能上引發過事故，見專案記憶），mirrorTransferToWorkspace_
// 額外單獨呼叫一次是為了量測「如果真的觸發鏡射，代價有多重」，這支函式本身
// 冪等（覆寫整份鏡射內容，不是累加），呼叫兩次不會造成資料重複或損壞。
// 全程只用ZZ-TEST開頭的測試貨號，測完清乾淨。用完可以刪掉，不是常駐功能。
function timeSingleTransferScan_(){
  const dst = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
  const logSh = getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER);
  const beforeRows = dst.getLastRow();
  const beforeLog = logSh.getLastRow();
  const sku = 'ZZ-TEST-TIMING-SINGLE';
  const now = nowStamp_();
  let result = {ok:false};
  try{
    const row = ['TR-TIMING-TEST', sku, '計時測試商品', '', 1, '', '', '', '', '', 0, 'open', now, '計時測試', ''];
    const start = dst.getLastRow() + 1;
    dst.getRange(start, colOf(TRANSFER_HEADER,'sku')).setNumberFormat('@');
    dst.getRange(start, colOf(TRANSFER_HEADER,'importedAt')).setNumberFormat('@');
    dst.getRange(start, 1, 1, TRANSFER_HEADER.length).setValues([row]);

    // 清掉去抖動旗標，模擬「距離上次鏡射已經超過8秒」——這是真實現場的常見情況，
    // 使用者反映的延遲正是在這種情況下感受到的，不是連續快速掃描的那種情境。
    try{ CacheService.getScriptCache().remove(TRANSFER_MIRROR_DEBOUNCE_KEY); }catch(e){}

    const t0 = Date.now();
    const res = scanTransferBatch([{sku: sku, staffId:'T', staffName:'計時測試'}]);
    const totalScanMs = Date.now() - t0;

    const t1 = Date.now();
    const mirrorRes = mirrorTransferToWorkspace_();
    const mirrorAloneMs = Date.now() - t1;

    result = {ok:true,
      scanResultOk: !!(res.ok && res.results[0] && res.results[0].ok),
      totalScanMs: totalScanMs, mirrorAloneMs: mirrorAloneMs, mirrorItemCount: mirrorRes.items};
  }catch(err){
    result = {ok:false, error: String(err)};
  }finally{
    const last = dst.getLastRow();
    for(let r = last; r > beforeRows; r--) dst.deleteRow(r);
    const lastLog = logSh.getLastRow();
    for(let r = lastLog; r > beforeLog; r--) logSh.deleteRow(r);
    try{ mirrorTransferToWorkspace_(); }catch(e){}   // 把鏡射端殘留的測試資料沖乾淨
  }
  return result;
}


// ================= 調撥單／驗收紀錄歸檔 =================
// 這兩張表只進不出：調撥單從上線到現在一列都沒清過，驗收紀錄也是。
// 後果不只是「調撥載入很慢」——mirrorTransferScheduled_ 每半小時會把這兩張整張讀進來，
// 而它讀的時候握著全域寫入鎖，所以表越大，現場「完成出貨」被擋住的時間就越長。
// 11/02 那幾串「等不到寫入鎖」就是這樣來的。
//
// 做法完全照訂單歸檔那一套，因為那套已經在現場跑了一個多月、排程也驗收過：
//   先備份成獨立檔案 → 切回作用中試算表 → 驗快照沒被動過 → 驗列號對得上
//   → 重寫保留列（不用 deleteRows）→ 讀回來逐筆比對 → 對不上就當沒發生
// 每一道都是過去真的被咬過才加的，一道都不省。
const TRANSFER_ARCHIVE_KEEP_DAYS = 3;     // 已驗收的調撥單留 3 天（使用者指定）
const TRANSFERLOG_ARCHIVE_KEEP_DAYS = 10; // 驗收紀錄留 10 天（使用者指定）

// 日期欄可能是 Date 物件，也可能是 'yyyy/MM/dd HH:mm:ss' 或 ISO 字串
// （Sheets 會把看起來像日期的字串自動轉型，這個系統各處都踩過）。
// 解不出來一律回 NaN，呼叫端看到 NaN 就不歸檔——寧可留著也不要誤刪。
function parseRowStamp_(v){
  if(v instanceof Date) return v.getTime();
  const s = String(v == null ? '' : v).trim();
  if(!s) return NaN;
  if(/^\d{4}-\d{2}-\d{2}T/.test(s)){ const t = Date.parse(s); return isNaN(t) ? NaN : t; }
  const m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:[\sT]+(\d{1,2}):(\d{2}))?/.exec(s);
  if(m) return new Date(+m[1], +m[2]-1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0).getTime();
  const t = Date.parse(s);
  return isNaN(t) ? NaN : t;
}

// cfg: {sheetName, header, keyField, dateField, keepDays, label, eligible(row)}
function archiveSheetRows_(cfg){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(cfg.sheetName);
  if(!sh) return {歸檔: 0, 中止原因: '找不到「' + cfg.sheetName + '」分頁'};

  const rows = readRows(cfg.sheetName, cfg.header);
  if(!rows.length) return {歸檔: 0, 剩餘待歸檔: 0, 說明: cfg.sheetName + ' 是空的'};

  // 把「為什麼沒被選中」分開數。
  //
  // 第一版只回「沒有超過 N 天的」，而那句話把三件完全不同的事講成同一件：
  // 真的沒有舊的、狀態不符、以及「日期欄我解不出來所以全部跳過」。
  // 11/10 第一次對真實資料跑出 0 筆，我就分不出是哪一種——這正是這個系統
  // 在歸檔上吃過大虧的那種含糊（deleteRows 當初也是「沒拋錯」就被當成成功）。
  const cutoff = Date.now() - cfg.keepDays * 86400 * 1000;
  const why = {總列數: rows.length, 狀態不符: 0, 日期看不懂: 0, 還太新: 0, 可歸檔: 0};
  const badDateSamples = [], freshSamples = [];
  const toArchive = rows.filter(function(r){
    if(cfg.eligible && !cfg.eligible(r)){ why.狀態不符++; return false; }
    const raw = r[cfg.dateField];
    const t = parseRowStamp_(raw);
    if(isNaN(t)){                   // 日期看不懂就留著，不猜
      why.日期看不懂++;
      if(badDateSamples.length < 3) badDateSamples.push(String(raw == null ? '(空)' : raw));
      return false;
    }
    if(t > cutoff){
      why.還太新++;
      if(freshSamples.length < 3) freshSamples.push(String(raw));
      return false;
    }
    why.可歸檔++;
    return true;
  });
  if(!toArchive.length){
    const out = {歸檔: 0, 剩餘待歸檔: 0, 為什麼沒搬: why,
                 保留天數: cfg.keepDays, 分頁: cfg.sheetName};
    if(why.日期看不懂) out['解不出來的日期長這樣'] = badDateSamples;
    if(why.還太新) out['最近的日期長這樣'] = freshSamples;
    // 這一行才是重點：表到底多大。如果列數本來就很少，那「表太大拖慢鏡射」
    // 這個推論就不成立，要回頭查鎖競爭的別的原因，不要繼續往這邊修。
    out['說明'] = why.總列數 === 0
      ? cfg.sheetName + ' 是空的'
      : cfg.sheetName + ' 共 ' + why.總列數 + ' 列，沒有一列符合歸檔條件（細節看「為什麼沒搬」）';
    return out;
  }

  toArchive.sort(function(a, b){ return a._row - b._row; });
  const batch = toArchive.length > ARCHIVE_MAX_ROWS_PER_RUN
    ? toArchive.slice(0, ARCHIVE_MAX_ROWS_PER_RUN) : toArchive;
  const remaining = toArchive.length - batch.length;

  // 先備份。檔名絕不覆蓋既有檔案——一天跑好幾批是正常路徑，每批搬的是不同的列，
  // 覆蓋等於把前一批的唯一備份丟掉（訂單歸檔那邊差一步就真的弄丟過）。
  const tz = ss.getSpreadsheetTimeZone();
  const folder = DriveApp.getFolderById(SHIPPED_ORDER_ARCHIVE_FOLDER_ID);
  const baseName = Utilities.formatDate(new Date(), tz, 'yyyy_MM_dd') + '_' + cfg.label + '歸檔';
  let fileName = baseName, seq = 1;
  while(folder.getFilesByName(fileName).hasNext()){ seq++; fileName = baseName + '_第' + seq + '批'; }

  const archiveSs = SpreadsheetApp.create(fileName);
  const archiveSh = archiveSs.getSheets()[0];
  archiveSh.setName(cfg.sheetName);
  archiveSh.getRange(1, 1, 1, cfg.header.length).setValues([cfg.header.slice()]);
  archiveSh.getRange(2, 1, batch.length, cfg.header.length)
    .setValues(batch.map(function(r){ return cfg.header.map(function(h){ return r[h]; }); }));
  const archiveFile = DriveApp.getFileById(archiveSs.getId());
  folder.addFile(archiveFile);
  DriveApp.getRootFolder().removeFile(archiveFile);
  SpreadsheetApp.flush();

  // SpreadsheetApp.create() 會把新建的那份變成作用中試算表，後面所有
  // getActiveSpreadsheet() 都會跑到錯的檔案上，而且分頁同名所以不會拋錯。
  // 訂單歸檔那邊就是被這個坑弄到「刪了 8 次一列都沒少」查了兩週。
  SpreadsheetApp.setActiveSpreadsheet(ss);
  const shLive = ss.getSheetByName(cfg.sheetName);
  if(!shLive){
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '建完備份後重新取得分頁失敗'};
  }

  // 建備份那幾秒內如果有人寫進新的一列，清尾巴就會把它一起清掉——那是真正的資料遺失。
  const lastRowBefore = shLive.getLastRow();
  const snapshotLastRow = 1 + rows.length;
  if(lastRowBefore !== snapshotLastRow){
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '分頁在建備份期間被改動過，為避免清掉新資料而整批放棄',
            快照lastRow: snapshotLastRow, 現在lastRow: lastRowBefore};
  }

  // 列號是快照當下拍的。照錯的列號動手是這個系統最嚴重的資料錯誤，所以先逐列驗 key。
  const keyCol = colOf(cfg.header, cfg.keyField);
  const minRow = batch[0]._row, maxRow = batch[batch.length - 1]._row;
  const liveKeys = shLive.getRange(minRow, keyCol, maxRow - minRow + 1, 1).getValues();
  const mismatches = [];
  batch.forEach(function(r){
    const live = String(liveKeys[r._row - minRow][0] || '').trim();
    if(live !== String(r[cfg.keyField] || '').trim() && mismatches.length < 5){
      mismatches.push({列: r._row, 預期: String(r[cfg.keyField] || ''), 實際讀到: live});
    }
  });
  if(mismatches.length){
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '列號與內容對不上，為避免動到別的列而整批放棄', 對不上的範例: mismatches};
  }

  // 重寫保留列，不用 deleteRows（那支在歸檔這條路徑上確認過會靜默失效，根因沒找到，
  // 但歸檔要的是「表變小」，不是「非得用 deleteRows」）。
  const archiveRowSet = {};
  batch.forEach(function(r){ archiveRowSet[r._row] = true; });
  // 整列都空白的直接不保留。測試台抓到的：表中間若夾著空白列（人工刪過內容、
  // 或上一輪清尾巴留下的痕跡），它們會被當成「要保留」而寫回去，於是寫完之後
  // getLastRow() 停在最後一筆有內容的列、跟預期的列數對不上，驗證判失敗——
  // 但那時候資料「已經寫回去了」，函式卻回報歸檔 0，說法跟事實不符。
  // 空白列本來就沒有東西可以失去，順手壓掉，表也順便被整理乾淨。
  const keep = rows.filter(function(r){
    if(archiveRowSet[r._row]) return false;
    return cfg.header.some(function(h){ return String(r[h] == null ? '' : r[h]).trim() !== ''; });
  });
  const keepValues = keep.map(function(r){ return cfg.header.map(function(h){ return r[h]; }); });
  if(keepValues.length){
    shLive.getRange(2, 1, keepValues.length, cfg.header.length).setValues(keepValues);
  }
  const tailStart = 2 + keepValues.length;
  const tailCount = lastRowBefore - tailStart + 1;
  if(tailCount > 0) shLive.getRange(tailStart, 1, tailCount, cfg.header.length).clearContent();
  SpreadsheetApp.flush();

  // 「沒拋錯就是成功」在這條路徑上已經被推翻太多次，一定要讀回來對。
  const lastRowAfter = shLive.getLastRow();
  const expectLastRow = 1 + keepValues.length;
  let 內容對得上 = (lastRowAfter === expectLastRow);
  let 第一個對不上的 = null;
  if(內容對得上 && keepValues.length){
    const backKeys = shLive.getRange(2, keyCol, keepValues.length, 1).getValues();
    for(let k = 0; k < keep.length; k++){
      const want = String(keep[k][cfg.keyField] || '').trim();
      const got = String(backKeys[k][0] || '').trim();
      if(want !== got){
        內容對得上 = false;
        第一個對不上的 = {第幾筆: k + 1, 列: k + 2, 預期: want, 實際: got};
        break;
      }
    }
  }
  if(!內容對得上){
    // 講清楚：這個分支的「寫回」已經做完了，不是什麼都沒發生。
    // 被搬走的列在備份檔裡（上面先建的），所以資料沒有消失，但現場的表已經被改過，
    // 不能回報成「歸檔 0、什麼都沒動」——那會讓人以為可以直接重跑。
    return {歸檔: 0, 剩餘待歸檔: toArchive.length, 備份檔: fileName,
            中止原因: '寫回之後讀回來對不上。注意：重寫已經執行，這張表已被改動，'
                    + '被移走的列在備份檔裡，請人工比對後再決定要不要重跑',
            寫入前lastRow: lastRowBefore, 寫入後lastRow: lastRowAfter,
            預期lastRow: expectLastRow, 第一個對不上的: 第一個對不上的};
  }

  return {歸檔: batch.length, 剩餘待歸檔: remaining, 備份檔: fileName,
          保留幾列: keepValues.length, 為什麼沒搬其他的: why,
          寫入前lastRow: lastRowBefore, 寫入後lastRow: lastRowAfter};
}

function archiveTransferDone_(){
  return archiveSheetRows_({
    sheetName: SHEET_TRANSFER, header: TRANSFER_HEADER,
    keyField: 'sku', dateField: 'doneAt',
    keepDays: TRANSFER_ARCHIVE_KEEP_DAYS, label: '調撥單',
    // 只搬已驗收完成的。open 的是還沒收完的貨，cancelled 的沒有可靠的完成時間，都留著。
    eligible: function(r){ return String(r.status||'').trim() === 'done'; }
  });
}

function archiveTransferLog_(){
  return archiveSheetRows_({
    sheetName: SHEET_TRANSFERLOG, header: TRANSFERLOG_HEADER,
    keyField: 'sku', dateField: 'logTime',
    keepDays: TRANSFERLOG_ARCHIVE_KEEP_DAYS, label: '調撥驗收紀錄'
  });
}

// 手動跑一次（會自己拿鎖，可以直接從編輯器執行）。沒有底線結尾，選單看得到。
function runTransferArchiveNow(){
  const out = withScriptLock_('runTransferArchiveNow', function(){
    return {調撥單: archiveTransferDone_(), 驗收紀錄: archiveTransferLog_()};
  });
  const text = '調撥歸檔　' + BACKEND_VERSION + '\n' + JSON.stringify(out, null, 2);
  Logger.log(text);
  return text;
}

function mirrorTransferScheduled_(){
  // 包鎖的理由沒變：鏡射會整片覆寫工作區的「調撥驗收」分頁，而 scanTransferBatch
  // 也會寫同一片。但「讀調撥單」不需要在鎖裡面做。
  //
  // 這支每 15 分鐘跑一次，而它在鎖裡做的事包含 readRows(調撥單) 整張讀——那張表
  // 從來沒有清理過，已驗收的列全部留著，所以它只會越來越慢。整個系統的寫入
  // （完成出貨、認領訂單、調撥掃描）都在等同一把鎖，等於每 15 分鐘就被這張
  // 越來越大的表擋住一次。11/02 與 10/27 那幾串「等不到寫入鎖」就是這樣來的。
  //
  // 先在鎖外面讀完再進去寫。讀完到寫入之間如果剛好有人掃了一筆，差別只是這一輪
  // 少鏡射那一筆，下一輪補上——那張分頁本來就最多落後一輪，這個代價是零。
  //
  // .219：寫入也不拿鎖了。.218 起掃描那條路的鏡射本來就是放鎖之後才做（runAfterLock_），
  // 這裡再拿鎖已經擋不住它，只剩擋住現場——診斷量到白天一次佔 13–21 秒。
  // 鏡射是整片覆寫成「當下的快照」，兩邊剛好同時寫，結果就是後寫的那份，
  // 最多落後一輪，下一次掃描或半小時後的排程就會蓋成最新的。
  try{
    const rows = readRows(SHEET_TRANSFER, TRANSFER_HEADER);
    runUnlockedStep_('mirrorTransferScheduled_:mirror', function(){
      return mirrorTransferToWorkspace_(rows);
    });
  }
  catch(err){ Logger.log('mirrorTransferToWorkspace_ 失敗：' + err); }
}

// 這個功能碰兩份資料：我們自己的後端（隨便測沒關係），跟破例可寫的工作區
// 「調撥驗收」分頁（別人也在看的正式檔案）。做法：全程只用一個 ZZ 開頭、
// 真實資料不可能撞到的測試品號，測完把後端的測試列刪乾淨，
// 再手動呼叫一次鏡射，把工作區那邊也沖乾淨（讓它變回只反映真實資料的樣子）。
// 唯讀診斷：確認調撥相關分頁目前實際顯示的表頭文字（getSheet 會照 HEADER_LABELS
// 翻譯，沒登記在裡面的欄位代碼會直接顯示英文，這個函式就是用來抓漏。
// 唯讀：確認暫存分頁目前有沒有人已經貼了資料在等匯入——
// setupTransferStageSheet_ 會整片 clear()，重跑前一定要先確認不會沖掉別人正在用的東西。
function peekTransferStage_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_TRANSFER_STAGE);
  if(!sh) return {exists:false};
  const last = sh.getLastRow();
  const from5 = last >= TRANSFER_STAGE_FIRST_ROW
    ? sh.getRange(TRANSFER_STAGE_FIRST_ROW, 1, last - TRANSFER_STAGE_FIRST_ROW + 1, sh.getLastColumn()).getValues()
    : [];
  const hasData = from5.some(function(r){ return r.some(function(v){ return String(v||'').trim(); }); });
  return {exists:true, lastRow:last, 貼上目標列: TRANSFER_STAGE_FIRST_ROW,
          該列起有資料: hasData,
          第5列可見提示文字: sh.getRange('A5').getDisplayValue()};
}

// 唯讀診斷：排程到底還在不在。
// 歸檔沒跑有兩種可能——觸發器根本不存在（被誤刪、或換帳號後沒重建），或是存在但跑到
// 一半被 6 分鐘上限砍掉。前者看這支，後者要看編輯器左側「執行項目」裡的失敗紀錄。
// 兩個原因的修法完全不同，所以不能用猜的。
function diagnoseTriggers_(){
  const want = ['autoSyncOrders_','hourlySync_','dailyMaintenance_','releaseStaleClaims_',
                'backupAndClearShippingLog_','syncMissingLocationRowsDaily_',
                'mirrorTransferScheduled_','importProductImages_'];
  const got = {};
  ScriptApp.getProjectTriggers().forEach(function(t){
    const fn = t.getHandlerFunction();
    got[fn] = (got[fn] || 0) + 1;
  });
  const missing = want.filter(function(fn){ return !got[fn]; });
  return {目前觸發器: got,
          應該要有但不見了: missing,
          觸發器總數: ScriptApp.getProjectTriggers().length,
          歸檔排程還在嗎: !!got['dailyMaintenance_']};
}

// 唯讀診斷：量化「已出貨但一直沒被歸檔」的訂單，分別是被哪一道保險擋下來的。
function diagnoseArchiveBacklog_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const mirror = ss.getSheetByName(MIRROR_ORDER_SHEET_NAME);
  const mirrorValues = mirror ? mirror.getDataRange().getValues() : [];
  const stillInSource = {};
  if(mirrorValues.length >= 2){
    const iOrder = mirrorValues[0].indexOf('訂單');
    if(iOrder >= 0){
      for(let i = 1; i < mirrorValues.length; i++){
        const no = String(mirrorValues[i][iOrder]||'').trim();
        if(no) stillInSource[no] = true;
      }
    }
  }
  const cutoff = Date.now() - SHIPPED_ORDER_RETENTION_DAYS * 86400 * 1000;
  const rows = readOrderRows().filter(function(r){ return r.status === 'shipped'; });
  let blankUpdatedAt = 0, inSource = 0, tooNew = 0, archivable = 0;
  const blankSamples = [];
  rows.forEach(function(r){
    const shippedAt = Date.parse(r.updatedAt);
    if(stillInSource[String(r.orderNo||'').trim()]){ inSource++; return; }
    if(isNaN(shippedAt)){
      blankUpdatedAt++;
      if(blankSamples.length < 5) blankSamples.push({orderNo: r.orderNo, updatedAt: String(r.updatedAt), date: String(r.date)});
      return;
    }
    if(shippedAt > cutoff){ tooNew++; return; }
    archivable++;
  });
  return {已出貨總數: rows.length, 來源仍存在被保留: inSource,
          updatedAt無法解析而永久保留: blankUpdatedAt, 保留天數內算太新_目前設定: {天數: SHIPPED_ORDER_RETENTION_DAYS, 筆數: tooNew},
          本來就該被歸檔卻沒歸檔: archivable, blankSamples: blankSamples,
          鏡像分頁列數: mirrorValues.length};
}

// 唯讀診斷：getState() 剛剛量到反常的20幾秒（正常應該是2~4秒），
// 用時間戳記把每一段拆開看到底卡在哪裡，不要繼續憑猜的。
function timeGetState_(){
  const t = {};
  const mark = function(k){ t[k] = Date.now(); };
  mark('start');

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh0 = ss.getSheetByName(SHEET_ORDERS);
  mark('afterGetSheetByName');

  const lastRow = sh0.getLastRow();
  mark('afterGetLastRow');

  const orderRows = readOrderRows();
  mark('afterReadOrderRows');

  const orders = {};
  orderRows.forEach(r=>{
    const rawItems = safeParse(r.itemsJson, []);
    const items = r.status === 'shipped'
      ? rawItems.map(function(it){ return {sku: it.sku, name: it.name, baseName: it.baseName, spec: it.spec}; })
      : rawItems;
    orders[r.orderNo] = {orderNo: r.orderNo, status: r.status, items: items};
  });
  mark('afterBuildOrders');

  const logRows = readRows(SHEET_LOG, LOG_HEADER);
  mark('afterReadLogRows');

  const staffRows = readRows(SHEET_STAFF, STAFF_HEADER);
  mark('afterReadStaffRows');

  const json = JSON.stringify({ok:true, orders: orders, version: BACKEND_VERSION});
  mark('afterStringify');

  const keys = Object.keys(t);
  const deltas = {};
  for(let i = 1; i < keys.length; i++){ deltas[keys[i]] = (t[keys[i]] - t[keys[i-1]]) + 'ms'; }
  return {lastRow: lastRow, orderRowCount: orderRows.length, jsonBytes: json.length,
          總耗時: (t.afterStringify - t.start) + 'ms', 各段耗時: deltas};
}

// 唯讀：確認歸檔備份檔真的存在，訂單總數與明細分頁都正確更新。
function verifyArchiveResult_(){
  const folder = DriveApp.getFolderById(SHIPPED_ORDER_ARCHIVE_FOLDER_ID);
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const fileName = Utilities.formatDate(new Date(), tz, 'yyyy_MM_dd') + '_已出貨訂單歸檔';
  const files = folder.getFilesByName(fileName);
  let backupRows = -1, backupExists = false;
  if(files.hasNext()){
    backupExists = true;
    const f = files.next();
    const ss2 = SpreadsheetApp.open(f);
    backupRows = ss2.getSheets()[0].getLastRow() - 1;
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ordersSh = ss.getSheetByName(SHEET_ORDERS);
  const detailSh = ss.getSheetByName(SHEET_DETAIL);
  const rows = readOrderRows();
  const byStatus = {};
  rows.forEach(function(r){ byStatus[r.status] = (byStatus[r.status]||0) + 1; });
  return {備份檔案存在: backupExists, 備份筆數: backupRows,
          訂單分頁列數: ordersSh.getLastRow(), 訂單明細分頁列數: detailSh ? detailSh.getLastRow() : '(不存在)',
          目前各狀態筆數: byStatus};
}

function debugLocLogHeaders_(){
  return {儲位異動紀錄: getSheet(SHEET_LOCLOG, LOCLOG_HEADER).getRange(1,1,1,LOCLOG_HEADER.length).getDisplayValues()[0]};
}

function debugTransferStageA4A5_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_TRANSFER_STAGE);
  return {A4: sh.getRange('A4').getDisplayValue(), A5: sh.getRange('A5').getDisplayValue()};
}

function debugTransferHeaders_(){
  const t = getSheet(SHEET_TRANSFER, TRANSFER_HEADER).getRange(1,1,1,TRANSFER_HEADER.length).getDisplayValues()[0];
  const l = getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER).getRange(1,1,1,TRANSFERLOG_HEADER.length).getDisplayValues()[0];
  return {調撥單: t, 調撥驗收紀錄: l};
}

function testTransferFlow_(){
  const steps = [];
  const ck = function(c, m){ steps.push((c ? '✅ ' : '❌ ') + m); };
  const TEST_SKU = 'ZZ-TEST-TRANSFER-8891';
  const dst = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
  const logSh = getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER);
  const beforeRows = dst.getLastRow();
  const beforeLog = logSh.getLastRow();

  try{
    // ---- 模擬「暫存分頁貼上→匯入」整段流程，用真的暫存分頁跑，測完清空 ----
    setupTransferStageSheet_();   // 確保分頁存在且結構正確（說明列/人員下拉/勾選框）
    const stageSh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_TRANSFER_STAGE);
    const headerRow = TRANSFER_STAGE_FIRST_ROW;
    stageSh.getRange(headerRow, 1, 1, 4).setValues([['品號', '品名', '規格', '數量']]);
    stageSh.getRange(headerRow + 1, 1, 2, 4).setValues([
      [TEST_SKU, '測試調撥商品', '測試規格', 3],
      [TEST_SKU + '-B', '測試調撥商品B', '規格B', 1]
    ]);
    const noStaff = importTransferStage_(stageSh, '');
    ck(noStaff.indexOf('❌') === 0, '沒選人員時匯入被擋：' + noStaff);
    stageSh.getRange(headerRow, 1, 1, 4).setValues([['品號', '品名', '規格', '數量']]);
    stageSh.getRange(headerRow + 1, 1, 2, 4).setValues([
      [TEST_SKU, '測試調撥商品', '測試規格', 3],
      [TEST_SKU + '-B', '測試調撥商品B', '規格B', 1]
    ]);
    const msg = importTransferStage_(stageSh, '測試員');
    ck(msg.indexOf('✅') === 0 && msg.indexOf('2 個品項') > 0, '匯入成功：' + msg);
    ck(stageSh.getRange(headerRow, 1).getValue() === '', '匯入後暫存區已清空');

    const pending1 = getTransferPending();
    const mine = pending1.items.filter(function(x){ return x.sku === TEST_SKU || x.sku === TEST_SKU + '-B'; });
    ck(mine.length === 2, '待驗收清單看得到剛匯入的2筆：' + mine.length);
    const mainItem = mine.find(function(x){ return x.sku === TEST_SKU; });
    ck(mainItem && mainItem.qty === 3 && mainItem.scannedQty === 0, '應收3、已掃0：' + JSON.stringify(mainItem));

    // ---- 掃描：3件應收，掃2件應該還是open，第3件掃完變done ----
    const r1 = scanTransferBatch([
      {sku: TEST_SKU, staffId:'T', staffName:'測試員', time: nowStamp_()},
      {sku: TEST_SKU, staffId:'T', staffName:'測試員', time: nowStamp_()}
    ]);
    ck(r1.ok && r1.results.every(function(x){ return x.ok; }) && r1.results[1].scannedQty === 2
       && r1.results[1].status === 'open', '掃2件（應收3）仍是open：' + JSON.stringify(r1.results[1]));

    const r2 = scanTransferBatch([{sku: TEST_SKU, staffId:'T', staffName:'測試員', time: nowStamp_()}]);
    ck(r2.ok && r2.results[0].scannedQty === 3 && r2.results[0].status === 'done',
       '掃第3件變done：' + JSON.stringify(r2.results[0]));

    const r3 = scanTransferBatch([{sku: TEST_SKU, staffId:'T', staffName:'測試員', time: nowStamp_()}]);
    ck(!r3.results[0].ok && r3.results[0].reason === 'no_match', '已收滿的品號再掃被判查無：' + JSON.stringify(r3.results[0]));

    // ---- 掃不存在的品號 ----
    const rMiss = scanTransferBatch([{sku:'ZZ-NOT-A-TRANSFER-ITEM', staffId:'T', staffName:'測試員', time: nowStamp_()}]);
    ck(!rMiss.results[0].ok && rMiss.results[0].reason === 'no_match', '掃完全不在清單裡的品號被判查無');

    // ---- 撤銷 ----
    const matchedRow = r2.results[0].row;
    const undo = scanTransferBatch([{sku: TEST_SKU, undo:true, matchedRow: matchedRow, staffId:'T', staffName:'測試員'}]);
    ck(undo.results[0].ok && undo.results[0].scannedQty === 2 && undo.results[0].status === 'open',
       '撤銷後回到2件、狀態open：' + JSON.stringify(undo.results[0]));

    // ---- 放棄第二筆 ----
    const other = pending1.items.find(function(x){ return x.sku === TEST_SKU + '-B'; });
    const bad = closeTransferItem({row: other.row, reason:'測試', staffId:'T', staffName:'測試員'});
    ck(bad.ok, '手動放棄成功：' + JSON.stringify(bad));
    const closeAgain = closeTransferItem({row: other.row, reason:'測試', staffId:'T', staffName:'測試員'});
    ck(!closeAgain.ok, '已放棄的不能再放棄一次：' + closeAgain.error);

    // ---- 鏡射：確認測試品號真的寫進工作區（證明鏡射函式有在動作），再馬上清乾淨 ----
    const mirrorRes = mirrorTransferToWorkspace_();
    ck(mirrorRes.ok, '鏡射執行成功：' + JSON.stringify(mirrorRes));
    const mss = openSheetMemo_(TRANSFER_WORKBOOK_ID);
    const mirrorSh = mss.getSheetByName(TRANSFER_MIRROR_TAB);
    const mirrorVals = mirrorSh.getRange(2, 2, TRANSFER_MIRROR_MAX_ROWS, 1).getValues();
    const foundInMirror = mirrorVals.some(function(r){ return String(r[0]).trim() === TEST_SKU; });
    ck(foundInMirror, '測試品號有出現在工作區「調撥驗收」分頁裡（證明鏡射真的寫進去了）');

    ck(logSh.getLastRow() - beforeLog === 7, '異動紀錄新增 ' + (logSh.getLastRow() - beforeLog) + ' 列（期望7：3次成功掃描+2次查無+1次撤銷+1次放棄）');
  }catch(err){
    steps.push('❌ 例外：' + err);
  }finally{
    // 清掉後端測試資料
    const last = dst.getLastRow();
    for(let r = last; r > beforeRows; r--) dst.deleteRow(r);
    const lastLog = logSh.getLastRow();
    for(let r = lastLog; r > beforeLog; r--) logSh.deleteRow(r);
    // 再鏡射一次，把工作區那邊也沖回「只剩真實資料」的樣子
    let cleaned = false;
    try{
      const mirrorRes2 = mirrorTransferToWorkspace_();
      const mss2 = openSheetMemo_(TRANSFER_WORKBOOK_ID);
      const mirrorSh2 = mss2.getSheetByName(TRANSFER_MIRROR_TAB);
      const mirrorVals2 = mirrorSh2.getRange(2, 2, TRANSFER_MIRROR_MAX_ROWS, 1).getValues();
      cleaned = !mirrorVals2.some(function(r){ return String(r[0]).indexOf('ZZ-TEST-TRANSFER') === 0; })
        && mirrorRes2.ok;
    }catch(err){}
    steps.push((dst.getLastRow() === beforeRows ? '✅ ' : '❌ ') + '後端測試列已刪除還原');
    steps.push((cleaned ? '✅ ' : '❌ ') + '工作區「調撥驗收」分頁已沖回不含測試資料的狀態');
  }
  return {全部通過: steps.every(function(x){ return x.indexOf('✅') === 0; }), 明細: steps};
}

// 暫時性診斷用：使用者問「12筆資料反應時間大約是多少」，跟testTransferFlow_
// 同一套安全做法——全程只用ZZ-TEST-TIME開頭、真實資料不可能撞到的測試品號，
// 匯入12件（各應收1件）進「調撥單」，模擬現場一次連續掃一批12件（一次
// scanTransferBatch呼叫帶12個op，這才是真實使用情境——現場是連續掃完一批才
// 送出，不是掃一件送一次），只計時這一次呼叫本身，測完把後端測試列跟外部
// 工作區的鏡射都沖乾淨。用完可以刪掉，不是常駐功能。
function timeScanTransferBatch12_(){
  const N = 12;
  const dst = getSheet(SHEET_TRANSFER, TRANSFER_HEADER);
  const logSh = getSheet(SHEET_TRANSFERLOG, TRANSFERLOG_HEADER);
  const beforeRows = dst.getLastRow();
  const beforeLog = logSh.getLastRow();
  const batchId = 'TR-TIME-TEST';
  const now = nowStamp_();
  const skus = [];
  for(let i = 1; i <= N; i++) skus.push('ZZ-TEST-TIME-' + i);

  let result = {ok:false};
  try{
    const rows = skus.map(function(sku){
      return {batchId: batchId, sku: sku, baseName:'計時測試商品', spec:'', qty:1, unit:'', reason:'',
        price:'', priceTotal:'', extraNote:'', scannedQty:0, status:'open',
        importedAt: now, importedBy:'計時測試', doneAt:''};
    });
    const start = dst.getLastRow() + 1;
    dst.getRange(start, colOf(TRANSFER_HEADER,'batchId'), rows.length, 1).setNumberFormat('@');
    dst.getRange(start, colOf(TRANSFER_HEADER,'sku'), rows.length, 1).setNumberFormat('@');
    dst.getRange(start, colOf(TRANSFER_HEADER,'importedAt'), rows.length, 1).setNumberFormat('@');
    dst.getRange(start, 1, rows.length, TRANSFER_HEADER.length)
       .setValues(rows.map(function(o){ return TRANSFER_HEADER.map(function(h){ return o[h]; }); }));

    const ops = skus.map(function(sku){ return {sku: sku, staffId:'T', staffName:'計時測試'}; });
    const t0 = Date.now();
    const res = scanTransferBatch(ops);
    const elapsedMs = Date.now() - t0;

    result = {ok:true, elapsedMs: elapsedMs, itemsScanned: N,
      allMatched: res.ok && res.results.every(function(r){ return r.ok; }),
      allDone: res.ok && res.results.every(function(r){ return r.status === 'done'; })};
  }catch(err){
    result = {ok:false, error: String(err)};
  }finally{
    const last = dst.getLastRow();
    for(let r = last; r > beforeRows; r--) dst.deleteRow(r);
    const lastLog = logSh.getLastRow();
    for(let r = lastLog; r > beforeLog; r--) logSh.deleteRow(r);
    try{ mirrorTransferToWorkspace_(); }catch(err){}
  }
  return result;
}

// ---- 貨架商品查詢 ----
// 「A04-3 上面到底有什麼」現在只能開試算表用眼睛找。盤點、找空位、
// 查「這格說有貨但架上沒有」都需要反過來查：給位置，列出商品。
//
// 比對不用字串前綴，是拆成 區/格位/層 三個數字比。原因是同一格在資料裡
// 有兩種寫法（K09-1 與 K9-1 並存，實測 10 處 121 個品號），
// 字串比對會讓其中一種查不到——而查不到的那些正是最需要被發現的。
// 開頭的 0* 就是把補零與不補零的寫法拉成同一個數字。
const LOC_LOOSE_RE = /^([A-Za-z]{1,2})\s*0*(\d{1,3})(?:\s*-\s*(\d{1,2}))?(.*)$/;

function parseLocToken_(t){
  const m = LOC_LOOSE_RE.exec(String(t||'').trim());
  if(!m) return null;
  return {zone: m[1], slot: parseInt(m[2], 10),
          level: m[3] ? parseInt(m[3], 10) : null, rest: String(m[4]||'').trim()};
}

function locMatches_(entry, q){
  const raw = String(entry||'').trim();
  if(!raw) return false;
  // 文字地點（架上、2樓、待加工…）沒有格位層次，只能整串比對
  if(q.textZone) return raw === q.zone;
  const p = parseLocToken_(raw);
  if(!p) return false;
  if(p.zone.toLowerCase() !== String(q.zone||'').toLowerCase()) return false;
  if(q.slot !== null && q.slot !== undefined && p.slot !== q.slot) return false;
  if(q.level !== null && q.level !== undefined && p.level !== q.level) return false;
  return true;
}

const LOC_QUERY_MAX = 2000;

function listLocationContents(body){
  const zone = String((body && body.zone) || '').trim();
  if(!zone) return {ok:false, error:'請指定區域'};
  const num = function(v){
    if(v === '' || v === null || v === undefined) return null;
    const n = parseInt(v, 10);
    return isNaN(n) ? null : n;
  };
  const q = {zone: zone, slot: num(body && body.slot), level: num(body && body.level),
             textZone: !!(body && body.textZone)};

  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};
  const last = sh.getLastRow();
  // A品號 B品名 C儲位 D更新 E網購庫存倉 F總倉 …… L重要訊息備註
  const vals = sh.getRange(2, 1, last - 1, LOCMAP_COL.note).getValues();

  const items = [];
  const locSet = {};
  let scanned = 0;
  vals.forEach(function(r){
    const sku = String(r[LOCMAP_COL.sku - 1]||'').trim();
    if(!sku) return;
    scanned++;
    const cell = String(r[LOCMAP_COL.location - 1]||'').trim();
    if(!cell) return;
    const parsed = parseLocList_(cell);
    const hit = parsed.list.filter(function(x){ return locMatches_(x, q); });
    if(!hit.length) return;
    hit.forEach(function(h){ locSet[h] = (locSet[h]||0) + 1; });
    if(items.length < LOC_QUERY_MAX){
      items.push({sku: sku,
        baseName: String(r[LOCMAP_COL.name - 1]||'').trim(),
        location: cell,
        matched: hit[0],
        updated: String(r[LOCMAP_COL.updated - 1]||'').trim(),
        stockWs: String(r[5 - 1]||'').trim(),      // E 網購庫存倉
        stockMain: String(r[6 - 1]||'').trim(),    // F 總倉
        note: String(r[LOCMAP_COL.note - 1]||'').trim(),
        alsoAt: parsed.list.filter(function(x){ return hit.indexOf(x) < 0; })});
    }
  });

  // 照儲位排序，同一格的排在一起；同格內照品號，現場才好一格一格對
  items.sort(function(a, b){
    if(a.matched !== b.matched) return locationSortKey_(a.matched) < locationSortKey_(b.matched) ? -1 : 1;
    return a.sku < b.sku ? -1 : 1;
  });

  const locations = Object.keys(locSet).sort(function(a, b){
    return locationSortKey_(a) < locationSortKey_(b) ? -1 : 1;
  }).map(function(k){ return {location: k, count: locSet[k]}; });

  // 「地圖說這裡有、但庫存是0」是盤點最想先看到的一批
  const noStock = items.filter(function(x){ return !x.stockWs && !x.stockMain; }).length;
  return {ok:true, query: q, total: items.length, truncated: items.length >= LOC_QUERY_MAX,
          scanned: scanned, locations: locations, noStock: noStock, items: items};
}

// ---- 同款其他規格 ----
// 現場實況：小樣多尺寸多顏色是整箱一起搬的。一箱三十件逐件掃，光掃就要三十次，
// 而它們的目的地是同一個位置。
// 分群用兩把尺，因為單獨一把都蓋不住：
//   1. 蝦皮商品ID —— 同一個賣場商品底下的規格，是真正的「同一款」（實測最多81個規格）
//   2. 品號去掉尾端尺寸碼 —— 沒上架蝦皮的商品只能靠這個
// 實測兩者併用，57% 的品號掃一次就能帶出同伴，平均一群 10.2 個。
const SHOPEE_MAP_TAB = '蝦皮商品儲位對照';
const SHOPEE_COL = {productId:2, sku:11};
// 2026-08-18 實測抓570筆品名含「鞋」的品號才發現：原本只認XS/S/M/L/XL這種
// 服飾字母尺碼，鞋類常見的數字尺碼完全沒涵蓋到，鞋子彼此永遠配對不到同款。
// 實測到兩種鞋碼寫法都是「字母色碼＋數字尺碼」直接接在品號尾端，沒有分隔符號：
//   3碼＝尺碼×10補零（065＝6.5、080＝8.0、115＝11.5，實測570筆裡220筆這樣寫）
//   2碼＝整數尺碼（35、44，實測81筆這樣寫，肉眼核對過品名裡的35-36/44都對得上）
// (?<!\d) 這個負向後顧是刻意的：只吃「前面不是數字」的2~3碼數字，也就是一段
// 「獨立、頭尾分明」的數字尺碼，不會去咬到更長數字序列的尾巴（例如品號本身
// 是一長串流水號、剛好尾端3碼是某個不相干的編碼，這種不該被誤判成尺碼）。
// 代價：極少數鞋碼是直接接在另一串數字後面、沒有字母色碼隔開的（例如
// "...602115"，115其實是11.5號，但602跟115之間沒有字母），這種因為抓不到
// 「數字尺碼從哪裡開始」的邊界，還是不會被歸到同一款——沒辦法安全處理，
// 寧可漏抓也不要抓錯（抓錯會把兩個不相干的品號誤判成同款，後果更嚴重）。
const SIZE_SUFFIX_RE = /(2XL|3XL|4XL|XXL|XS|S|M|L|XL|(?<!\d)\d{2,3})$/;

// 2026-12-10 用「山物倉地圖／庫存表」A 品號、C 規格 34,966 筆實測，重新整理編碼規則：
// C 欄是廠商貨號、用「-」分段：26-3M126081-GN-F ＝ 年份-型號-色碼-尺寸，品號就是把這幾段接起來
// （前面加 4 碼類別，例如 3076）。型號那段以後的全是規格：色碼 1~3 個英文（GN、BK、A），
// 尺寸是 F／S～6XL／2L、或數字（色號、衣服尺碼、鞋碼，見下面）。
// 舊規則只會去尺寸、不會去色碼，3076213M126081GNF 跟 …BKF、…ORF 永遠配不在一起
// （實測 1076/2076/3076/4076 只有 33% 的品號掃一次帶得出同伴）。
// 新規則：去掉尾端「色碼＋尺寸」，但剩下的一定要以「英文＋至少 3 位數流水號」結尾（型號的樣子），
// 不然像 3076213AB053（型號 3AB053，沒有規格）會被誤切成色碼 AB＋鞋碼 053，跟一堆不相干的東西湊成一群。
// 實測：1076/2076/3076/4076 → 82% 帶得出同伴，品名明顯不同的群 3 個（4,883 個品號）；
// 其他開頭的品牌編碼方式不一，新規則切不到時退回舊規則：45% → 54%。
// 尾端數字只在前面有色碼時才算規格（色號 A02～A42、衣服 50/52、戒指 #06、鞋碼 38、成對 3940、×10 補零 065）：
// 沒有色碼直接接數字的，像 2076212T15025，那是 5 位數流水號本身，不能切。
const SKU_SPEC_TAIL_RE = /^(.*[A-Z]\d{3,})(?:[A-Z]{0,3}?(?:[2-6]XL|XXL|XS|XL|LXL|SM|[2-5]L|S|M|L|F)|[A-Z]{1,3}(?:\d{2}|[2-4]\d[2-4]\d|0\d\d|1[0-3]\d)?)$/;
function skuFamilyKey_(sku){
  const s = String(sku||'').trim().toUpperCase();
  const m = s.match(SKU_SPEC_TAIL_RE);
  if(m && m[1].length < s.length) return m[1];
  if(/^\d076/.test(s)) return s;   // 1076/2076/3076/4076：照上面的編碼規則切不到＝沒有規格段，不要再用舊規則亂切
  return s.replace(SIZE_SUFFIX_RE, '');
}

// 暫時性診斷用：查證testLocationChange_挑選測試列的邏輯到底選中了哪一列、
// 為什麼備註過濾條件沒有把系統備註排除掉。用完可以刪掉，不是常駐功能。
// 暫時性診斷用：查證使用者反映「昨天新增的儲位沒有出現在下拉選單」——
// 讀「儲位異動紀錄」裡跟「紀錄儲位商品」/「清空儲位」這兩個新功能有關的列，
// 看實際寫入的toLocation字串長什麼樣、跟目前getLocationVocab快取(force刷新後)
// 裡的textZones/known有沒有對上。用完可以刪掉，不是常駐功能。
function debugRecentLocAudit_(body_){
  const logSh = getSheet(SHEET_LOCLOG, LOCLOG_HEADER);
  const last = logSh.getLastRow();
  if(last < 2) return {ok:true, rows: [], note:'log是空的'};
  const start = Math.max(2, last - 3000 + 1);
  const vals = logSh.getRange(start, 1, last - start + 1, LOCLOG_HEADER.length).getDisplayValues();
  const noteIdx = LOCLOG_HEADER.indexOf('note');
  const toIdx = LOCLOG_HEADER.indexOf('toLocation');
  const timeIdx = LOCLOG_HEADER.indexOf('logTime');
  const skuIdx = LOCLOG_HEADER.indexOf('sku');
  const moverIdx = LOCLOG_HEADER.indexOf('moverName');
  const dayPrefix = String((body_ && body_.day) || '2026/08/18');
  const rows = vals.filter(function(r){
    return String(r[timeIdx]||'').indexOf(dayPrefix) === 0;
  }).map(function(r){
    return {logTime: r[timeIdx], sku: r[skuIdx], toLocation: r[toIdx], mover: r[moverIdx], note: r[noteIdx]};
  });

  const cache = CacheService.getScriptCache();
  cache.remove(LOC_VOCAB_CACHE_KEY);
  const vocab = getLocationVocab({force:true});

  return {ok:true, matchedRows: rows.length, rows: rows,
          vocabTextZones: vocab.textZones, vocabBuiltAt: vocab.builtAt,
          vocabKnownSample: (vocab.known||[]).slice(0, 30)};
}

// 暫時性診斷用：抓幾筆「貨號對應選項」的真實 賣場ID/商品ID/商品選項ID/價格，
// 拿去測蝦皮公開API（item/get）能不能用這組ID查到即時售價。用完可以刪掉，不是常駐功能。
function debugSampleSpecRows_(){
  const src = openSheetMemo_(SPEC_IMAGE_SOURCE_ID);
  const sh = src.getSheetByName(SPEC_IMAGE_TAB) || src.getSheets()[0];
  const last = sh.getLastRow();
  const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function(x){ return String(x||'').trim(); });
  const cols = ['賣場ID','賣場名稱','商品ID','商品名稱','商品選項ID','商品規格名稱','商品選項貨號','價格'];
  const idx = {}; cols.forEach(function(c){ idx[c] = header.indexOf(c); });
  const vals = sh.getRange(2, 1, last - 1, sh.getLastColumn()).getValues();
  const samples = [];
  const seenShops = {};
  for(let i = 0; i < vals.length && samples.length < 20; i++){
    const row = vals[i];
    const shopId = String(row[idx['賣場ID']]||'').trim();
    if(!shopId || seenShops[shopId] >= 2) continue;
    seenShops[shopId] = (seenShops[shopId]||0) + 1;
    const rec = {};
    cols.forEach(function(c){ rec[c] = row[idx[c]]; });
    samples.push(rec);
  }
  return {ok:true, header: header, samples: samples};
}

// 暫時性診斷用：查證使用者反映「其他賣場也可以查嗎」時測到的現象——
// 同一個貨號字串出現在不同賣場底下（例如 3288ADCLWK01BK 同時是青森戶外跟MCED
// 的商品選項貨號），specSkuIndex_ 是「第一個出現的贏」，這種情況會靜默漏掉
// 其他賣場的資料。查一下這種跨賣場撞號的貨號整張表有多少筆，判斷是不是要處理。
// 用完可以刪掉，不是常駐功能。
function debugCrossShopSkuCollisions_(){
  const src = openSheetMemo_(SPEC_IMAGE_SOURCE_ID);
  const sh = src.getSheetByName(SPEC_IMAGE_TAB) || src.getSheets()[0];
  const last = sh.getLastRow();
  const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function(x){ return String(x||'').trim(); });
  const iSku = header.indexOf('商品選項貨號');
  const iShop = header.indexOf('賣場ID');
  const iShopName = header.indexOf('賣場名稱');
  const vals = sh.getRange(2, 1, last - 1, sh.getLastColumn()).getValues();
  const bySku = {};
  vals.forEach(function(row){
    const sku = String(row[iSku]||'').trim();
    if(!sku) return;
    const shop = String(row[iShop]||'').trim();
    const shopName = String(row[iShopName]||'').trim();
    if(!bySku[sku]) bySku[sku] = {};
    bySku[sku][shop] = shopName;
  });
  const collisions = [];
  Object.keys(bySku).forEach(function(sku){
    const shops = Object.keys(bySku[sku]);
    if(shops.length > 1) collisions.push({sku: sku, shops: shops.map(function(s){ return bySku[sku][s] + '(' + s + ')'; })});
  });
  return {ok:true, totalSkus: Object.keys(bySku).length, collisionCount: collisions.length,
          sample: collisions.slice(0, 20)};
}

// 暫時性診斷用：使用者要求「在價格旁備註ERP」，代表要把ERP主檔（「山物地圖(快取)」，
// 這份程式碼裡本來就把它當ERP資料源，見reason:'not_in_erp'）裡的價格也顯示出來。
// 先看這張表的表頭有哪些欄，確認價格欄叫什麼名字、在第幾欄。用完可以刪掉，不是常駐功能。
function debugErpSourceHeader_(){
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const src = ss.getSheetByName(LOC_SYNC_TAB);
  if(!src) return {ok:false, error:'找不到「' + LOC_SYNC_TAB + '」分頁'};
  const width = src.getLastColumn();
  const header = src.getRange(2, 1, 1, width).getValues()[0].map(function(x){ return String(x||'').trim(); });
  const sample = src.getRange(LOC_SYNC_FIRST_ROW, 1, 3, width).getValues();
  return {ok:true, header: header, sample: sample};
}

// timeShopeePriceInfo_ 已移除：這個診斷函式在正式環境測試時（呼叫兩次
// getShopeePriceInfo_，且剛好遇到 specSkuIndex_/srcSkuIndex_ 快取同時過期）
// 觸發了異常長時間卡住，佔用全域 LockService 鎖，導致正式環境短暫連不上
// （__versioncheck__ 也一起被卡住）。原因還沒完全查清楚（懷疑是短時間內對
// 同一份外部試算表打太多次API觸發了節流），為了不再冒風險已經整個移除，
// 不要重寫一個行為類似（在一次執行內重複呼叫會碰大量試算表讀取的函式）的
// 診斷函式，之後要測效能請只呼叫一次、間隔久一點、且不要連續重試。

function debugTestRowSelection_(){
  const sh = getLocMapSheet_();
  const lastRow = sh.getLastRow();
  const data = sh.getRange(2, 1, lastRow - 1, LOCMAP_COL.note).getValues();
  const candidates = [];
  for(let i = 0; i < data.length && candidates.length < 5; i++){
    const noteVal = String(data[i][LOCMAP_COL.note-1]||'').trim();
    const sku = String(data[i][LOCMAP_COL.sku-1]||'').trim();
    const loc = String(data[i][LOCMAP_COL.location-1]||'').trim();
    if(sku && loc && noteVal){
      candidates.push({row: i+2, sku: sku, noteVal: noteVal,
        startsWithPrefix: noteVal.indexOf(LOC_NOTE_PREFIX) === 0,
        indexOfPrefix: noteVal.indexOf(LOC_NOTE_PREFIX),
        passesFilter: noteVal.indexOf(LOC_NOTE_PREFIX) !== 0});
    }
  }
  return {ok:true, LOC_NOTE_PREFIX: LOC_NOTE_PREFIX, first5CandidatesWithNote: candidates};
}

// 暫時性診斷用：查證使用者反映「鞋類同尺碼沒有一起載入」——抽樣品名含「鞋」的
// 品號，看實際SKU尾端長什麼樣子，SIZE_SUFFIX_RE目前只認XS/S/M/L/XL這種字母尺寸，
// 鞋子常見的數字尺碼（38/39/40...）完全沒涵蓋到。用完可以刪掉，不是常駐功能。
function debugShoeSkuPatterns_(){
  const dst = getLocMapSheet_();
  const last = dst.getLastRow();
  const vals = dst.getRange(2, 1, last - 1, LOCMAP_COL.name).getValues();
  const shoes = [];
  vals.forEach(function(r){
    const sku = String(r[LOCMAP_COL.sku - 1]||'').trim();
    const name = String(r[LOCMAP_COL.name - 1]||'').trim();
    if(!sku || !name) return;
    if(name.indexOf('鞋') < 0) return;
    shoes.push({sku: sku, name: name.slice(0, 40)});
  });
  // 依「去掉最後3碼」概略分堆，方便肉眼看同一款底下的SKU規律
  const byPrefix = {};
  shoes.forEach(function(s){
    const p = s.sku.slice(0, -3);
    (byPrefix[p] = byPrefix[p] || []).push(s.sku);
  });
  const groups = Object.keys(byPrefix).filter(function(p){ return byPrefix[p].length >= 2; })
    .slice(0, 15).map(function(p){ return {prefix: p, skus: byPrefix[p]}; });

  // 統計全部570筆的「尾端連續數字長度」分佈，不要只看抽樣的30筆就下結論——
  // 要知道是不是全部都是3碼、還是也有2碼/4碼的情況，才能決定regex要涵蓋多寬。
  const trailingDigitLenCount = {};
  const trailingDigitValues = {};   // 長度3碼的情況，實際數值分佈長怎樣（驗證是不是size*10）
  shoes.forEach(function(s){
    const m = s.sku.match(/(\d+)$/);
    const len = m ? m[1].length : 0;
    trailingDigitLenCount[len] = (trailingDigitLenCount[len] || 0) + 1;
    if(len === 3){
      const v = parseInt(m[1], 10);
      trailingDigitValues[v] = (trailingDigitValues[v] || 0) + 1;
    }
  });
  const valueList = Object.keys(trailingDigitValues).map(Number).sort(function(a,b){ return a-b; });

  // 長度2碼的樣本另外抓出來肉眼核對是不是真的是尺碼（怕是別的意思的兩碼數字）
  const len2Samples = shoes.filter(function(s){
    const m = s.sku.match(/(\d+)$/);
    return m && m[1].length === 2;
  }).slice(0, 20);

  return {ok:true, totalShoeSkus: shoes.length, sample: shoes.slice(0, 30), multiSkuPrefixGroups: groups,
          trailingDigitLenCount: trailingDigitLenCount,
          len3ValueRange: valueList.length ? {min: valueList[0], max: valueList[valueList.length-1], distinctValues: valueList.length} : null,
          len2Samples: len2Samples};
}

function findSiblingSkus(body){
  const sku = String((body && body.sku) || '').trim();
  if(!sku) return {ok:false, error:'請提供品號'};
  const sib = {};

  // (1) 同一個蝦皮賣場的其他商品
  // 原本每次都整欄掃兩趟對照表。改讀預熱好的索引，冷的時候才自己建。
  let shop = shopeeIndexGet_();
  if(!shop){ const b = shopeeIndexBuild_(); shop = b.pairs || []; }
  let myId = '';
  for(let i = 0; i < shop.length; i++){ if(shop[i][0] === sku){ myId = shop[i][1]; break; } }
  if(myId){
    for(let i = 0; i < shop.length; i++){
      if(shop[i][1] !== myId) continue;
      const k = shop[i][0];
      if(k && k !== sku) sib[k] = '同賣場商品';
    }
  }

  // (2) 品號前綴（去掉尾端尺寸碼）
  // 這裡本來每次都把儲位主檔整張拉下來——17,044 列、約 2.2 秒，
  // 而且是在使用者按下「同款規格」之後才開始跑。現在改用預熱好的搜尋索引：
  // 同一份資料（品號／品名／儲位／列號），已經在記憶體等著了。
  const key = skuFamilyKey_(sku);
  const rows = {};
  const shards = locSearchIndexGet_();
  if(shards){
    for(let i = 0; i < shards.length; i++){
      const lines = shards[i] ? shards[i].split('\n') : [];
      for(let j = 0; j < lines.length; j++){
        const line = lines[j];
        if(!line) continue;
        const t1 = line.indexOf('\t');
        const k = t1 < 0 ? line : line.slice(0, t1);
        if(!k) continue;
        // 只有真的是同款、或是蝦皮那邊撈到的，才需要切欄位拿儲位和列號。
        // 其餘一萬多列連切都不用切——這是它快的原因。
        const isFamily = (k !== sku && skuFamilyKey_(k) === key);
        if(!isFamily && !sib[k]) continue;
        const parts = line.split('\t');
        rows[k] = {row: Number(parts[3]) || 0, location: String(parts[2]||'').trim()};
        if(isFamily && !sib[k]) sib[k] = '同品號前綴';
      }
    }
  }else{
    // 快取冷的備援：照舊整張讀。慢，但不能因為快取沒中就查不到東西。
    const dst = getLocMapSheet_();
    if(dst){
      const last = dst.getLastRow();
      const vals = dst.getRange(2, LOCMAP_COL.sku, last - 1, LOCMAP_COL.location).getValues();
      vals.forEach(function(r, i){
        const k = String(r[0]||'').trim();
        if(!k) return;
        rows[k] = {row: i + 2, location: String(r[LOCMAP_COL.location - 1]||'').trim()};
        if(k !== sku && skuFamilyKey_(k) === key && !sib[k]) sib[k] = '同品號前綴';
      });
    }
  }

  // (3) 庫存表（山物地圖(快取)）裡同型號的。儲位主檔只補「有庫存的品號」、而且每天 7:30 才補，
  // 新進的規格還沒有那一列——只查儲位主檔會漏。2026-12-10 現場：107620FB124 有 11 個規格，
  // 只找到儲位主檔裡有的 B3XL，A2XL／AXL／B2XL／BXL 都在庫存表、卻沒被帶出來。
  // 用的是已經快取好的品號索引（srcSkuIndex_），不另外讀表；沒有儲位主檔那一列的會標成新品（加入後建檔）。
  try{
    const src = openSheetMemo_(LOCMAP_SOURCE_ID).getSheetByName(LOC_SYNC_TAB);
    if(src){
      const sidx = srcSkuIndex_(src);
      const me = String(sku).trim().toUpperCase();
      Object.keys(sidx).forEach(function(k){
        if(sib[k] || k.toUpperCase() === me) return;
        if(skuFamilyKey_(k) === key) sib[k] = '同品號前綴';
      });
    }
  }catch(err){ /* 庫存表讀不到就照儲位主檔的結果 */ }

  const keys = Object.keys(sib);
  if(!keys.length) return {ok:true, sku: sku, siblings: []};
  const info = cacheInfoFor_(keys);
  const list = keys.map(function(k){
    const c = info[k] || {};
    const r = rows[k];
    return {sku: k, why: sib[k], baseName: c.baseName || '', spec: c.spec || '',
            stockWs: c.stockWs || '', stockMain: c.stockMain || '', stockHunter: c.stockHunter || '',
            location: r ? r.location : '', inMap: !!r};
  });
  // 文山有貨的排前面：那些才是這箱裡真的會有的東西
  list.sort(function(a, b){
    const av = (a.stockWs || a.stockMain) ? 0 : 1, bv = (b.stockWs || b.stockMain) ? 0 : 1;
    if(av !== bv) return av - bv;
    return a.sku < b.sku ? -1 : 1;
  });
  return {ok:true, sku: sku, siblings: list};
}

// ---- 儲位選單的字彙 ----
// 儲位改成下拉選單之後，選項不能用寫死的表：倉庫會加架、會清空整排，
// 寫死的表過幾個月就跟現場對不起來，而且沒有人會發現。
// 所以直接掃描「文山倉儲位」現有的儲位字串，統計出有哪些區、每區有幾格、幾層。
//
// 統計出來的實際格式（7,088列）：格位補零到兩位、層不補零 → A04-3。
// 補零與否要跟現場既有寫法一致，不然選單會生出 K09-1、地圖上卻是 K9-1，
// 同一個位置變成兩種寫法，之後誰都對不起來。
const LOC_VOCAB_CACHE_KEY = 'locVocab_v1';
const LOC_VOCAB_TTL = 6 * 3600;   // 秒。倉庫格局不會一天到晚變，六小時夠新了
// 位置補充：實際資料裡「上」463筆、「下」416筆…這些是同一格裡的相對位置，
// 不是另一個區，所以獨立成一個選填欄位。
const LOC_SUFFIXES = ['上', '下', '地上', '右', '左', '牌面', '旁走道'];
// 這幾個在資料裡是接在儲位後面（M45-2待加工），沒有單獨成一格過，
// 但它們確實是獨立的區域，使用者也指名要能選。硬掃資料掃不出來，就明講。
const LOC_EXTRA_TEXT_ZONES = ['待加工', '中華'];

function getLocationVocab(body){
  const force = !!(body && body.force);
  const cache = CacheService.getScriptCache();
  if(!force){
    const hit = cache.get(LOC_VOCAB_CACHE_KEY);
    if(hit){
      try{ return JSON.parse(hit); }catch(err){ /* 快取壞了就重算 */ }
    }
  }
  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};
  const lastRow = sh.getLastRow();
  const cells = sh.getRange(2, LOCMAP_COL.location, lastRow - 1, 1).getValues();

  const shelf = {};   // 小寫區碼 → {spellings:{}, slots:{}, levels:{}, n}
  const text = {};    // 純文字的地點 → 次數
  const known = {};   // 所有出現過的完整儲位字串 → 次數
  const tok = /^([A-Za-z]{1,2})(\d{1,3})(?:-(\d{1,2}))?/;

  cells.forEach(function(row){
    const cell = String(row[0]||'').trim();
    if(!cell) return;
    cell.split(LOC_SPLIT_RE).forEach(function(seg){
      seg = String(seg||'').trim();
      if(!seg) return;
      known[seg] = (known[seg]||0) + 1;
      const parsed = parseLocList_(seg);
      parsed.list.forEach(function(one){
        const m = tok.exec(one.replace(/\s+/g, ''));
        if(!m){ text[one] = (text[one]||0) + 1; return; }
        const key = m[1].toLowerCase();
        const z = shelf[key] || (shelf[key] = {spellings:{}, slots:{}, levels:{}, n:0, pad:0, noPad:0});
        z.spellings[m[1]] = (z.spellings[m[1]]||0) + 1;
        z.slots[parseInt(m[2], 10)] = 1;
        // 格位補零與否要照各區既有的寫法：多數區是 C04-1，但 Pa 區是 Pa2-1。
        // 選單生出跟現場不一樣的寫法，同一個位置就會變成兩種字串。
        if(parseInt(m[2], 10) <= 9){ if(m[2].length >= 2) z.pad++; else z.noPad++; }
        if(m[3]) z.levels[parseInt(m[3], 10)] = 1;
        z.n++;
      });
    });
  });

  const numsOf = function(obj){
    return Object.keys(obj).map(Number).sort(function(a,b){ return a-b; });
  };
  const zones = [];
  Object.keys(shelf).forEach(function(key){
    const z = shelf[key];
    // 同一區大小寫混用（i/I、pa/PA/Pa）時，取出現最多次的寫法當代表。
    // 少數幾筆的異體字多半是打錯的，不要讓它們變成選單上的另一區。
    let spell = '', best = -1;
    Object.keys(z.spellings).forEach(function(sp){
      if(z.spellings[sp] > best){ best = z.spellings[sp]; spell = sp; }
    });
    if(z.n < 3) return;   // 出現不到3次的（fF03-2 這種）當打錯，不列進選單
    const slots = numsOf(z.slots), levels = numsOf(z.levels);
    // A~L 是規則的貨架排，每排 1~12 座。只列「目前有貨的格位」的話，
    // 空著的格子就選不到——而上架到空格正是最需要用這個功能的時候。
    const maxSlot = /^[A-La-l]$/.test(spell) ? Math.max(12, slots[slots.length-1] || 0)
                                             : (slots[slots.length-1] || 1);
    const full = [];
    for(let i = 1; i <= maxSlot; i++) full.push(i);
    const maxLevel = Math.max(4, levels.length ? levels[levels.length-1] : 0);
    const fullLevels = [];
    for(let i = 1; i <= maxLevel; i++) fullLevels.push(i);
    zones.push({code: spell, kind:'shelf', count: z.n, slots: full, levels: fullLevels,
                usedSlots: slots, usedLevels: levels, pad: z.pad >= z.noPad});
  });

  // 純文字的地點（架上、2樓、待加工…）本身就是一個區，沒有格位跟層。
  // 出現太少次的多半是一次性的手寫（「-」「康康位置」），不列進選單但仍可自行輸入。
  const textZones = Object.keys(text).filter(function(t){
      if(text[t] < 3) return false;
      if(/^[-–—.,、。\s]+$/.test(t)) return false;      // 「-」這種是空值的替代寫法，不是地點
      if(LOC_SUFFIXES.indexOf(t) >= 0) return false;    // 「右」「上」是格內位置，不是一個區
      return true;
    })
    .sort(function(a,b){ return text[b] - text[a]; })
    .map(function(t){ return {code: t, kind:'text', count: text[t]}; });
  LOC_EXTRA_TEXT_ZONES.forEach(function(t){
    if(!textZones.some(function(x){ return x.code === t; })){
      textZones.push({code: t, kind:'text', count: text[t] || 0});
    }
  });

  const out = {ok:true, zones: zones, textZones: textZones, suffixes: LOC_SUFFIXES,
               known: Object.keys(known), builtAt: nowStamp_()};
  try{ cache.put(LOC_VOCAB_CACHE_KEY, JSON.stringify(out), LOC_VOCAB_TTL); }catch(err){ /* 太大就不快取 */ }
  return out;
}

// ================= 自動補建缺少的儲位列 =================
// 問題：庫存主檔裡有 24,109 個品號，「 文山倉儲位」只建了 7,088 個。
// 文山架上實際有貨、但儲位主檔沒有那一列的品號有 2,986 個——揀貨時它們顯示「未建立」，
// 揀貨員得自己去找，這是軟體解決不了、只能靠補資料的問題。
//
// 為什麼不用公式做：使用者原本想在「 文山倉儲位」用公式從「山物地圖(快取)」抓回來。
// 那會死結——快取的 P 欄（文山儲位）本身就是 XLOOKUP 自「 文山倉儲位」C 欄的鏡子，
// 從快取抓儲位回填等於把影子複製回本體，Google Sheets 會判定循環參照，兩欄一起爛掉。
// 而且公式會重建整張表：C 欄的人工儲位、D 欄更新、L 欄備註都是靜態手寫值，
// 靠列的位置對應品號，一旦列的組成隨庫存變動，備註就會掛到別的商品身上——
// 這種錯不會報錯，只會靜靜地錯下去。
//
// 所以改成腳本、而且只做一件事：**把缺的品號 append 上去，其他什麼都不碰**。
// 不改既有列、不刪列、不寫 C/D/L，只寫 A（品號）B（品名）。
// 沒有公式就沒有循環，快取的 P 欄完全不受影響。
const LOC_SYNC_TAB = '山物地圖(快取)';
// 快取第1列是人工打的表頭（內容已過期），IMPORTRANGE 放在 A2，
// 所以第2列是庫存表自己的表頭，真正的資料從第3列開始。
const LOC_SYNC_FIRST_ROW = 3;
const LOC_SYNC_COL = {sku:1, name:2};
// 哪幾個倉的庫存代表「東西實際放在文山的貨架上」＝需要一個儲位。
//   I 網購庫存倉 … 文山自己的庫存
//   J 總倉      … 使用者確認：總倉的貨也是放在文山倉、跟網購庫存共用貨架
// 不看 K（商品在途倉）：那是還在路上的貨，還沒上架。等它到了會落進 I 或 J，
// 隔天這支排程自然會補進來——不會漏，只是晚一天。
const LOC_SYNC_STOCK_COLS = [9, 10];   // I 網購庫存倉、J 總倉

// 品號→列號索引，套用跟 locIndex_ 完全一樣的快取模式（見那邊的說明），只是
// 換一張表：這張「山物地圖(快取)」實測有25,539列，比「文山倉儲位」還大，
// cacheInfoFor_ 原本整欄讀A~C、I~J兩段下來要4秒多，佔了「查不到品號、
// 順便查ERP資料建新品」這條路徑的絕大部分時間。
// 這張表是 IMPORTRANGE 從外部來源鏡射進來的（見上面「為什麼不用公式做」那段
// 說明），Code.gs 完全沒有寫入這張表的路徑，列被外部來源搬動的時機不受我們
// 控制、沒有事件可以掛「寫入時清快取」——所以這裡純粹只能靠TTL自然過期界定
// 過期範圍，跟 locIndex_ 那種「找得到寫入點就補清快取」不同。5分鐘的暫時性
// 誤差，換來的是「新品建檔」這個非交易關鍵、單純顯示品名/規格/庫存數字的功能
// 快很多，判斷上可以接受。
const SRC_INDEX_CACHE_TTL_SEC = 300;
const SRC_INDEX_CACHE_SHARDS = 15;
function srcIndexCacheGet_(){ return shardedCacheGet_('srcIdxV1_', SRC_INDEX_CACHE_SHARDS); }
function srcIndexCacheSet_(idx){ shardedCacheSet_('srcIdxV1_', SRC_INDEX_CACHE_SHARDS, idx, SRC_INDEX_CACHE_TTL_SEC); }
function srcSkuIndex_(src){
  try{
    const cached = srcIndexCacheGet_();
    if(cached) return cached;
  }catch(err){ /* 快取讀取失敗就當沒快取，往下照原本邏輯重新掃描 */ }

  const n = src.getLastRow() - LOC_SYNC_FIRST_ROW + 1;
  const idx = {};
  if(n >= 1){
    const skus = src.getRange(LOC_SYNC_FIRST_ROW, LOC_SYNC_COL.sku, n, 1).getValues();
    for(let i = 0; i < skus.length; i++){
      const k = String(skus[i][0]||'').trim();
      if(k && idx[k] === undefined) idx[k] = i + LOC_SYNC_FIRST_ROW;
    }
  }
  try{ srcIndexCacheSet_(idx); }catch(err){ /* 存快取失敗不影響這次結果，只是這次沒加速到 */ }
  return idx;
}
const LOC_SYNC_MIN_SOURCE_ROWS = 1000;   // 來源看起來是空的就整個放棄（IMPORTRANGE 載入中）

function syncMissingLocationRows_(opts){
  opts = opts || {};
  const dryRun = opts.dryRun !== false;   // 預設乾跑；要真的寫必須明確傳 dryRun:false
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const src = ss.getSheetByName(LOC_SYNC_TAB);
  const dst = getLocMapSheet_();
  if(!src) return {ok:false, error:'找不到「' + LOC_SYNC_TAB + '」分頁'};
  if(!dst) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};

  const srcLast = src.getLastRow();
  const nRows = srcLast - LOC_SYNC_FIRST_ROW + 1;
  if(nRows < LOC_SYNC_MIN_SOURCE_ROWS){
    // 來源是 IMPORTRANGE，載入中的時候整片會是空的。這時候「缺哪些品號」算出來會是錯的，
    // 雖然我們只新增不刪除、算錯也不會毀資料，但寧可什麼都不做也不要寫進半套的東西。
    return {ok:false, reason:'source_not_ready',
            error:'來源只有 ' + nRows + ' 列，可能還在載入，這次不執行'};
  }

  const srcWidth = Math.max.apply(null, LOC_SYNC_STOCK_COLS.concat([LOC_SYNC_COL.sku, LOC_SYNC_COL.name]));
  const srcVals = src.getRange(LOC_SYNC_FIRST_ROW, 1, nRows, srcWidth).getValues();
  const dstLast = dst.getLastRow();
  const dstVals = dst.getRange(2, LOCMAP_COL.sku, Math.max(dstLast - 1, 1), 1).getValues();

  const existing = {};
  // 順便找出「最後一列真的有品號的位置」。不能直接用 getLastRow()：
  // E~K 那七條 ARRAYFORMULA 的範圍是 A1:A，會一路輸出空字串到工作表底部，
  // getLastRow() 因此回報 17,088，但實際有品號的只到 7,088 列。
  // 照 getLastRow() 接下去寫，中間會空一萬列。
  let lastSkuRow = 1;
  dstVals.forEach(function(r, i){
    const k = String(r[0]||'').trim();
    if(k){ existing[k] = 1; lastSkuRow = i + 2; }
  });

  const add = [], seen = {};
  srcVals.forEach(function(r){
    const sku = r[LOC_SYNC_COL.sku - 1];
    const key = String(sku||'').trim();
    if(!key || existing[key] || seen[key]) return;
    const onShelf = LOC_SYNC_STOCK_COLS.some(function(c){
      const v = String(r[c - 1]||'').trim();
      return v && v !== '0' && v !== '-' && v.indexOf('#') !== 0;
    });
    if(!onShelf) return;
    seen[key] = 1;
    // 型別照抄來源，不轉字串：快取 P 欄的 XLOOKUP 是拿快取A比對本表A，
    // 兩邊型別不一樣（文字"30411611" vs 數字30411611）就會對不上，P 欄整片查無。
    add.push([sku, r[LOC_SYNC_COL.name - 1]]);
  });

  // 寫入前確認目標區塊是空的。萬一有人在下面幾千列的地方留了東西，
  // 直接覆蓋過去會神不知鬼不覺地毀掉它，寧可退回接在 getLastRow() 後面。
  let startRow = lastSkuRow + 1;
  if(add.length && startRow + add.length - 1 <= dstLast){
    const probe = dst.getRange(startRow, LOCMAP_COL.sku, add.length, 2).getValues();
    const dirty = probe.some(function(r){
      return String(r[0]||'').trim() || String(r[1]||'').trim();
    });
    if(dirty) startRow = dstLast + 1;
  }

  const result = {ok:true, dryRun: dryRun, sourceRows: nRows, existingRows: Object.keys(existing).length,
                  toAdd: add.length, lastSkuRow: lastSkuRow, sheetLastRow: dstLast, firstNewRow: startRow,
                  samples: add.slice(0, 5).map(function(x){ return String(x[0]) + '　' + String(x[1]).slice(0, 30); }),
                  types: add.slice(0, 5).map(function(x){ return typeof x[0]; })};
  if(dryRun || !add.length) return result;

  // 只寫 A:B 兩欄。E~K 是第1列的 ARRAYFORMULA（範圍 A1:A），會自己延伸到新列，
  // 千萬不要碰那七欄，寫值進去會把整條公式打斷。
  //
  // 寫值之前一定要先鎖格式。setValues 會像人打字一樣重新解析內容：
  // 品號「3204E204」會被當成科學記號 3204×10^204 存成數字（實際發生過，
  // 而且 CSV 匯出才看得出來，在試算表上看起來只是變成 3.20E+207）。
  // 但也不能一律鎖成文字：快取 P 欄的 XLOOKUP 是拿快取A比對本表A，
  // 文字"123" 和數字 123 在 Sheets 裡不相等。所以逐格照來源的型別決定格式。
  const skuFmts = add.map(function(x){ return [typeof x[0] === 'string' ? '@' : '0']; });
  dst.getRange(startRow, LOCMAP_COL.sku, add.length, 1).setNumberFormats(skuFmts);
  dst.getRange(startRow, LOCMAP_COL.name, add.length, 1).setNumberFormat('@');
  dst.getRange(startRow, LOCMAP_COL.sku, add.length, 2).setValues(add);

  const logSh = getSheet(SHEET_SYSLOG, SYSLOG_HEADER);
  logSh.appendRow([nowStamp_(), '儲位主檔補列', '', '',
    '新增 ' + add.length + ' 個品號（文山貨架上有貨但儲位主檔沒建），寫在第 '
    + startRow + '~' + (startRow + add.length - 1) + ' 列，只寫品號與品名']);
  result.written = add.length;
  return result;
}

// 修復被 Sheets 自動轉成數字的品號（例如「3204E204」被當成科學記號）。
// 判斷依據不是「長得像不像」，而是：本表存成數字、而快取那邊是字串——
// 那就代表型別在寫入時被改掉了，照快取的原樣救回來。
// 快取那邊本來就是數字的（純數字品號）不動，動了反而會讓 XLOOKUP 對不上。
function repairScientificSkus_(opts){
  opts = opts || {};
  const dryRun = opts.dryRun !== false;
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const src = ss.getSheetByName(LOC_SYNC_TAB);
  const dst = getLocMapSheet_();
  if(!src || !dst) return {ok:false, error:'找不到分頁'};

  const srcVals = src.getRange(LOC_SYNC_FIRST_ROW, LOC_SYNC_COL.sku,
                               src.getLastRow() - LOC_SYNC_FIRST_ROW + 1, 1).getValues();
  const byNumber = {};   // 快取裡是字串的品號 → 它被當數字解析後的值
  srcVals.forEach(function(r){
    const v = r[0];
    if(typeof v !== 'string' || !v) return;
    const n = Number(v);
    if(isFinite(n) && String(n) !== v) byNumber[String(n)] = v;
  });

  const last = dst.getLastRow();
  const cells = dst.getRange(2, LOCMAP_COL.sku, last - 1, 1).getValues();
  const fixes = [];
  cells.forEach(function(r, i){
    const v = r[0];
    if(typeof v !== 'number') return;
    const hit = byNumber[String(v)];
    if(hit) fixes.push({row: i + 2, was: String(v), now: hit});
  });

  if(!dryRun){
    fixes.forEach(function(f){
      const cell = dst.getRange(f.row, LOCMAP_COL.sku);
      cell.setNumberFormat('@');
      cell.setValue(f.now);
    });
    if(fixes.length){
      getSheet(SHEET_SYSLOG, SYSLOG_HEADER).appendRow([nowStamp_(), '品號型別修復', '', '',
        '修正 ' + fixes.length + ' 筆被自動轉成數字的品號：'
        + fixes.map(function(f){ return f.now; }).join('、')]);
    }
  }
  return {ok:true, dryRun: dryRun, found: fixes.length, fixes: fixes.slice(0, 20)};
}

// 刪掉重複的品號列。會有重複是因為品號被存成數字之後，下一次比對「這個品號建過了嗎」
// 就對不上，同一個品號又被補了一次。
// 安全規則：只刪「儲位/更新/備註三欄都空白」的那一列——只要有人在上面填過任何東西，
// 就不是我們補進來的空列，不准碰。由後往前刪避免列號位移。
function dedupeLocationRows_(opts){
  opts = opts || {};
  const dryRun = opts.dryRun !== false;
  const dst = getLocMapSheet_();
  if(!dst) return {ok:false, error:'找不到分頁'};
  const last = dst.getLastRow();
  const vals = dst.getRange(2, 1, last - 1, LOCMAP_COL.note).getValues();

  const firstSeen = {}, dups = [];
  vals.forEach(function(r, i){
    const key = String(r[LOCMAP_COL.sku - 1]||'').trim();
    if(!key) return;
    const row = i + 2;
    if(firstSeen[key] === undefined){ firstSeen[key] = row; return; }
    const blank = !String(r[LOCMAP_COL.location-1]||'').trim()
               && !String(r[LOCMAP_COL.updated-1]||'').trim()
               && !String(r[LOCMAP_COL.note-1]||'').trim();
    dups.push({row: row, sku: key, keptRow: firstSeen[key], safeToDelete: blank});
  });

  const deletable = dups.filter(function(d){ return d.safeToDelete; });
  if(!dryRun && deletable.length){
    deletable.slice().sort(function(a,b){ return b.row - a.row; })
      .forEach(function(d){ dst.deleteRow(d.row); });
    // 刪列會讓後面所有列往上位移，快取的品號→列號索引整批作廢，一定要清掉
    // 讓下次查詢重新掃描，不然會拿舊索引對到搬位後的錯誤列號。
    try{ locIndexCacheClear_(); }catch(err){}
    getSheet(SHEET_SYSLOG, SYSLOG_HEADER).appendRow([nowStamp_(), '儲位主檔去重', '', '',
      '刪除 ' + deletable.length + ' 列重複且空白的品號：'
      + deletable.map(function(d){ return d.sku; }).join('、')]);
  }
  return {ok:true, dryRun: dryRun, duplicates: dups.length,
          deleted: dryRun ? 0 : deletable.length,
          skippedBecauseNotBlank: dups.length - deletable.length,
          detail: dups.slice(0, 20)};
}

// 新品建檔會在正式主檔多一列，一樣不能拿真資料亂試：
// 挑一個「ERP 有、儲位主檔沒有」的真實品號跑完整流程，驗完把那一列刪掉。
function testNewItemCreate_(){
  const steps = [];
  const ck = function(c, m){ steps.push((c ? '\u2705 ' : '\u274c ') + m); };
  const sh = getLocMapSheet_();
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const src = ss.getSheetByName(LOC_SYNC_TAB);
  if(!sh || !src) return {全部通過:false, 明細:['\u274c 找不到分頁']};

  // 找一個 ERP 有、但儲位主檔沒有的真實品號
  const idx = locIndex_(sh);
  const n = src.getLastRow() - LOC_SYNC_FIRST_ROW + 1;
  const head = src.getRange(LOC_SYNC_FIRST_ROW, 1, n, 2).getValues();
  let sku = '', name = '';
  for(let i = 0; i < n; i++){
    const k = String(head[i][0]||'').trim();
    if(k && !idx[k] && String(head[i][1]||'').trim()){ sku = k; name = String(head[i][1]).trim(); break; }
  }
  if(!sku) return {全部通過:false, 明細:['\u274c 找不到適合的測試品號（ERP有、主檔沒有）']};

  const logSh = getSheet(SHEET_LOCLOG, LOCLOG_HEADER);
  const logBefore = logSh.getLastRow();
  let newRow = 0;
  try{
    // 沒開 createIfMissing 時要被擋下來
    const blocked = changeLocation({sku: sku, toLocation:'ZZ55-5', kind:'上架',
      staffId:'TEST', staffName:'測試員'});
    ck(!blocked.ok && blocked.reason === 'not_found', '沒開建檔時，查無品號會被擋：' + (blocked.error||''));

    // ERP 也沒有的品號，就算開了建檔也要擋
    const bogus = changeLocation({sku:'__NO_SUCH_SKU__', toLocation:'ZZ55-5', kind:'上架',
      createIfMissing:true, staffId:'TEST', staffName:'測試員'});
    ck(!bogus.ok && bogus.reason === 'not_in_erp', 'ERP也查無的品號不准建檔：' + (bogus.error||''));

    // 正式建檔
    const res = changeLocation({sku: sku, toLocation:'ZZ55-5', kind:'上架', createIfMissing:true,
      staffId:'TEST', staffName:'測試員', note:'自動測試'});
    ck(res.ok && res.created === true, '新品建檔成功：' + JSON.stringify(res).slice(0, 120));
    newRow = res.row;

    const v = sh.getRange(newRow, 1, 1, LOCMAP_COL.note).getValues()[0];
    ck(String(v[LOCMAP_COL.sku-1]) === sku, '品號寫入正確：' + v[LOCMAP_COL.sku-1]);
    ck(typeof v[LOCMAP_COL.sku-1] === 'string', '品號存成文字、沒有被轉成數字（型別=' + (typeof v[LOCMAP_COL.sku-1]) + '）');
    ck(String(v[LOCMAP_COL.name-1]).trim() === name, '品名自動從 ERP 帶入：' + String(v[LOCMAP_COL.name-1]).slice(0, 26));
    ck(String(v[LOCMAP_COL.location-1]).trim() === 'ZZ55-5', '儲位寫入正確：' + v[LOCMAP_COL.location-1]);
    ck(/^\d{6}/.test(String(v[LOCMAP_COL.updated-1]).trim()), '更新欄有寫：' + v[LOCMAP_COL.updated-1]);
    ck(String(v[LOCMAP_COL.note-1]).indexOf(LOC_NOTE_PREFIX) === 0, '備註有記錄異動');

    // 建完之後再查一次，應該查得到了
    const look = lookupLocation({sku: sku});
    ck(look.ok && look.location === 'ZZ55-5', '建檔後查得到：' + look.location);

    // 再建一次不會重複建列
    const again = changeLocation({sku: sku, toLocation:'ZZ66-6', kind:'移櫃', createIfMissing:true,
      staffId:'TEST', staffName:'測試員'});
    ck(again.ok && again.created === false && again.row === newRow,
       '同一個品號再操作不會重複建列（列號 ' + again.row + '）');

    ck(logSh.getLastRow() - logBefore === 2, '異動紀錄新增 ' + (logSh.getLastRow() - logBefore) + ' 列（期望2）');
  }catch(err){
    steps.push('\u274c 例外：' + err);
  }finally{
    if(newRow){ sh.deleteRow(newRow); try{ locIndexCacheClear_(); }catch(err){} }
    const last = logSh.getLastRow();
    if(last > logBefore){ for(let r = last; r > logBefore; r--) logSh.deleteRow(r); }
    ck(!locIndex_(sh)[sku], '測試列已刪除（' + sku + ' 不在主檔裡了）');
    ck(logSh.getLastRow() === logBefore, '測試寫的異動紀錄已刪乾淨');
  }
  return {全部通過: steps.every(function(x){ return x.indexOf('\u2705') === 0; }), 明細: steps};
}

// 排程用：每天跑一次，真的寫入
function syncMissingLocationRowsDaily_(){
  // 包鎖：會對「文山地圖」新增列，而 changeLocationBatch 也會寫同一份
  return withScriptLock_('syncMissingLocationRowsDaily_', function(){
    // 也要拿文山地圖專用鎖：改儲位現在不拿全域鎖了，兩邊不能同時改文山地圖（順序：全域 → 文山地圖）
    return locWithLock_('syncMissingLocationRowsDaily_', function(){
      const r = syncMissingLocationRows_({dryRun: false});
      Logger.log('儲位主檔補列：' + JSON.stringify(r));
      try{ r.預先建檔品名 = locPreNameFill_(); }catch(err){ r.預先建檔品名 = {ok:false, error: String(err)}; }
      return r;
    }, 120000);
  });
}
// 給API手動觸發的乾跑版本
function previewMissingLocationRows_(){
  return syncMissingLocationRows_({dryRun: true});
}

// 唯讀：解析任何一份試算表的結構。要接手別人維護的表單之前，
// 得先知道哪幾欄是人填的、哪幾欄是公式算的、有沒有下拉/勾選框——
// 這些決定了功能能不能原樣搬過來。
function analyzeSheetStructure_(opts){
  opts = opts || {};
  const ss = openSheetMemo_(opts.id);
  const out = {name: ss.getName(), sheets: []};
  ss.getSheets().forEach(function(sh){
    out.sheets.push({name: sh.getName(), gid: sh.getSheetId(),
                     rows: sh.getLastRow(), cols: sh.getLastColumn(),
                     hidden: sh.isSheetHidden()});
  });
  if(opts.gid === undefined || opts.gid === null) return out;

  let target = null;
  ss.getSheets().forEach(function(sh){ if(String(sh.getSheetId()) === String(opts.gid)) target = sh; });
  if(!target) return Object.assign(out, {error: '找不到 gid ' + opts.gid});

  const rows = target.getLastRow(), cols = target.getLastColumn();
  const d = {name: target.getName(), gid: target.getSheetId(), rows: rows, cols: cols,
             headers: [], topFormulas: [], colFormulas: [], validations: [], samples: [],
             frozen: {rows: target.getFrozenRows(), cols: target.getFrozenColumns()},
             merges: target.getRange(1, 1, Math.min(rows||1, 20), Math.min(cols||1, 30))
                           .getMergedRanges().map(function(r){ return r.getA1Notation(); })};
  if(rows && cols){
    const readCols = Math.min(cols, 30);
    d.headers = target.getRange(1, 1, 1, readCols).getDisplayValues()[0];
    const fr = target.getRange(1, 1, Math.min(rows, 4), readCols).getFormulas();
    fr.forEach(function(line, r){
      line.forEach(function(f, c){ if(f) d.topFormulas.push('R' + (r+1) + 'C' + (c+1) + ': ' + f.slice(0, 220)); });
    });
    const probe = Math.min(rows - 1, 40);
    if(probe > 0){
      const body = target.getRange(2, 1, probe, readCols).getFormulas();
      for(let c = 0; c < readCols; c++){
        let n = 0, sample = '';
        for(let r = 0; r < probe; r++){ if(body[r][c]){ n++; if(!sample) sample = body[r][c].slice(0, 150); } }
        if(n) d.colFormulas.push({col: c + 1, header: d.headers[c], hits: n, of: probe, sample: sample});
      }
      d.samples = target.getRange(2, 1, Math.min(probe, 3), readCols).getDisplayValues();
      // 資料驗證（下拉選單／勾選框）——檢核表單最關鍵的部分往往就在這裡
      const dv = target.getRange(2, 1, probe, readCols).getDataValidations();
      for(let c = 0; c < readCols; c++){
        for(let r = 0; r < probe; r++){
          const v = dv[r][c];
          if(!v) continue;
          let desc = String(v.getCriteriaType());
          try{
            const args = v.getCriteriaValues();
            desc += ' → ' + JSON.stringify(args).slice(0, 120);
          }catch(err){}
          d.validations.push({col: c + 1, header: d.headers[c], row: r + 2, rule: desc});
          break;
        }
      }
    }
  }
  out.detail = d;
  return out;
}

// 唯讀：把「文山地圖」整份的結構攤開來看（分頁、欄位、哪些欄是公式拉來的）。
// 要改一份別人也在用的試算表的結構之前，得先知道現在有什麼、誰在餵它、誰在吃它。
function analyzeLocMapWorkbook_(){
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const out = {name: ss.getName(), url: ss.getUrl(), sheets: []};
  ss.getSheets().forEach(function(sh){
    const rows = sh.getLastRow(), cols = sh.getLastColumn();
    const info = {name: sh.getName(), gid: sh.getSheetId(), rows: rows, cols: cols,
                  hidden: sh.isSheetHidden(), headers: [], formulaCols: [], samples: [], notes: []};
    if(rows > 0 && cols > 0){
      const readCols = Math.min(cols, 40);
      info.headers = sh.getRange(1, 1, 1, readCols).getDisplayValues()[0];
      // 抓前幾列的公式：IMPORTRANGE 這類是整欄一條，通常就在第1~2列
      const fr = sh.getRange(1, 1, Math.min(rows, 3), readCols).getFormulas();
      fr.forEach(function(line, r){
        line.forEach(function(f, c){
          if(f) info.notes.push('R' + (r+1) + 'C' + (c+1) + ': ' + f.slice(0, 260));
        });
      });
      // 逐欄看資料列是不是公式（判斷這一欄是人填的還是算出來的）
      const probeRows = Math.min(rows - 1, 60);
      if(probeRows > 0){
        const body = sh.getRange(2, 1, probeRows, readCols).getFormulas();
        for(let c = 0; c < readCols; c++){
          let n = 0, sample = '';
          for(let r = 0; r < probeRows; r++){
            if(body[r][c]){ n++; if(!sample) sample = body[r][c].slice(0, 160); }
          }
          if(n) info.formulaCols.push({col: c + 1, header: info.headers[c], hits: n, of: probeRows, sample: sample});
        }
        info.samples = sh.getRange(2, 1, Math.min(probeRows, 3), readCols).getDisplayValues();
      }
    }
    out.sheets.push(info);
  });
  return out;
}
// 從「山物地圖(快取)」查一批品號的品名／規格／文山庫存。
// 新品要建檔時，品名不該叫人重打一次——ERP 已經有了，打字只會製造不一致。
// 2026-08-17：原本整欄讀A~C、I~J兩段（25,539列），單次呼叫要4秒多，改成
// 先查（有快取的）品號→列號索引，再針對真正要找的那幾個品號各自現查現讀
// 那一列的A~J（見 srcSkuIndex_ 上面的說明，這張表是IMPORTRANGE鏡射進來的，
// 只能靠索引快取TTL界定過期範圍，庫存數字本身每次都是即時讀，不會顯示
// 過期的庫存量）。
// 一次讀回一批不連續的列：排序、併成連續段、一段只打一次 getRange。
// 回傳 {列號: 那一列的值陣列}。
//
// 不能無腦讀「最小列～最大列」：萬一一個在第 5 列、一個在第 20000 列，
// 那一次就把兩萬列拉下來，比一列一列讀還慘。相隔超過 gap 列就斷開成另一段。
// 查同款規格、查售價都是同一種形狀的問題（已知列號、要讀好幾列），共用這一支。
const ROW_CLUSTER_GAP = 200;
function readRowsClustered_(sh, rowNums, firstCol, width, gap){
  const out = {};
  const seen = {};
  const rows = [];
  (rowNums || []).forEach(function(r){
    const n = Number(r);
    if(!n || n < 1 || seen[n]) return;
    seen[n] = 1; rows.push(n);
  });
  if(!rows.length) return out;
  rows.sort(function(a, b){ return a - b; });
  const G = gap == null ? ROW_CLUSTER_GAP : gap;
  const runs = [];
  let cur = {from: rows[0], to: rows[0]};
  for(let i = 1; i < rows.length; i++){
    if(rows[i] - cur.to <= G) cur.to = rows[i];
    else { runs.push(cur); cur = {from: rows[i], to: rows[i]}; }
  }
  runs.push(cur);
  runs.forEach(function(run){
    const vals = sh.getRange(run.from, firstCol, run.to - run.from + 1, width).getValues();
    for(let i = 0; i < vals.length; i++){
      if(seen[run.from + i]) out[run.from + i] = vals[i];   // 只留有要的列，中間順便讀到的不佔記憶體
    }
  });
  return out;
}

function cacheInfoFor_(skus){
  const want = {};
  (skus||[]).forEach(function(x){ const k = String(x||'').trim(); if(k) want[k] = 1; });
  const out = {};
  if(!Object.keys(want).length) return out;
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const src = ss.getSheetByName(LOC_SYNC_TAB);
  if(!src) return out;
  const idx = srcSkuIndex_(src);

  // 原本是一個品號一次 getRange。40 個同款規格就是 40 趟往返，
  // 而「同款其他規格」一按下去就是 40 個——那是它要轉很久的主因之一。
  // 改成先把列號收齊，交給 readRowsClustered_ 併成連續段，一段讀一次。
  const rows = [];
  Object.keys(want).forEach(function(k){ const r = idx[k]; if(r) rows.push({row: r, sku: k}); });
  if(!rows.length) return out;
  const byRow = readRowsClustered_(src, rows.map(function(x){ return x.row; }), 1, 10);   // A~J
  rows.forEach(function(it){
    const v = byRow[it.row];
    if(!v) return;
    out[it.sku] = {sku: v[0], baseName: String(v[1]||'').trim(), spec: String(v[2]||'').trim(),
                   stockWs: String(v[8]||'').trim(), stockMain: String(v[9]||'').trim(),
                   // F 山物獵人網購倉：不算文山貨架上的（有可能調撥回來），只給畫面看
                   stockHunter: String(v[5]||'').trim()};
  });
  return out;
}

// 查一個品號現在登記在哪。給APP在送出前顯示「原儲位」用——
// 讓人看到「從哪搬到哪」再按確定，比直接填一個新位置安全得多。
function lookupLocation(body){
  const sku = String((body && body.sku) || '').trim();
  if(!sku) return {ok:false, error:'missing sku'};
  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};
  const row = locIndex_(sh)[sku];
  if(!row) return {ok:false, reason:'not_found', sku: sku};
  return readLocRow_(sh, row, sku);
}

// 把 timeLookupLocations_ 包成「叫得動」的入口。
//
// 它三個月前就寫好了，就是為了回答「儲位查詢到底慢在哪一段」，但名字是底線結尾的
// ——Apps Script 編輯器的函式下拉選單會把 name_ 藏起來，所以沒人叫得動。
// 這個坑我在這個專案裡已經踩過兩次。
//
// 為什麼要先量再改：我本來打算直接把 locIndex_ 的快取 TTL 從 300 秒拉長。但那只對
// 「每 5 分鐘第一個倒楣的人」有效；如果慢的是每一次查詢，瓶頸就不在重建索引，而是
// 快取讀回來每次都要重組一個兩萬筆的物件、或者根本是 Apps Script 的請求開銷。
// 改錯地方等於沒改。這題我已經猜錯三次（排程撞車、配額、鎖競爭），這次先看數字。
//
// 跑兩次：第一次可能是冷的、第二次一定是熱的，兩者的差別就是重建索引的成本。
function diagnoseLocLookup(skuCsv){
  const skus = String(skuCsv || '').split(/[,\s、]+/).filter(function(x){ return x; });
  const body = skus.length ? {skus: skus} : {};
  const cold = timeLookupLocations_(body);
  const warm = timeLookupLocations_(body);
  const fmt = function(label, r){
    if(!r || !r.ok) return label + '：失敗 ' + (r && r.error);
    const parts = Object.keys(r.deltas).map(function(k){ return '      ' + k + '：' + r.deltas[k]; });
    return [label + '：共 ' + r.totalMs + 'ms'].concat(parts).join('\n');
  };
  const text = [
    '儲位查詢計時　' + BACKEND_VERSION,
    '查的品號：' + (skus.length ? skus.join('、') : '（預設範例一筆）'),
    '儲位主檔列數：' + (cold.locMapLastRow || '?'),
    '',
    fmt('第一次（快取可能是冷的）', cold),
    '',
    fmt('第二次（快取一定是熱的）', warm),
    '',
    '怎麼讀：',
    '  兩次的 afterGetLocMapSheet→afterLocIndex 差很多',
    '    → 慢在重建索引，把快取 TTL 拉長會有效',
    '  兩次都差不多、而且 afterLocIndex 那段就不小',
    '    → 慢在「把快取讀回來重組成物件」，拉 TTL 沒用，要改成不整包載入',
    '  兩次加起來都很快（各幾百 ms）',
    '    → 後端不是瓶頸。現場感受到的慢是 Apps Script 的請求開銷，',
    '      跟 getState 同一個問題，要走架構那條路'
  ].join('\n');
  Logger.log(text);
  return text;
}

// 暫時性診斷用：跟 lookupLocations 完全一樣的邏輯，但每一步都打時間戳記，
// 用來查證使用者反映「查詢比較久」實際慢在哪一段。用完可以刪掉，不是常駐功能。
function timeLookupLocations_(body){
  const t = {};
  const mark = function(k){ t[k] = Date.now(); };
  mark('start');

  const skus = (body && body.skus) || ['3065ST487LU'];
  const sh = getLocMapSheet_();
  mark('afterGetLocMapSheet');
  if(!sh) return {ok:false, error:'找不到分頁'};

  const idx = locIndex_(sh);
  mark('afterLocIndex');

  const found = [], missing = [];
  skus.forEach(function(raw){
    const sku = String(raw||'').trim();
    if(!sku) return;
    if(idx[sku]){
      const r = readLocRow_(sh, idx[sku], sku);
      // 驗證沒過（索引過期）就當成沒查到，讓它走後面「補列／視為新品」那條既有的路
      if(r.ok) found.push(r); else missing.push(sku);
    }
    else missing.push(sku);
  });
  mark('afterReadRows');

  const newItems = [];
  if(missing.length){
    const info = cacheInfoFor_(missing);
    mark('afterCacheInfoFor');
    missing.forEach(function(sku){
      if(info[sku]) newItems.push(Object.assign({isNew:true, location:'', locations:[], note:''}, info[sku]));
    });
  }

  const keys = Object.keys(t);
  const deltas = {};
  for(let i = 1; i < keys.length; i++){
    deltas[keys[i-1] + '→' + keys[i]] = (t[keys[i]] - t[keys[i-1]]) + 'ms';
  }
  return {ok:true, totalMs: Date.now() - t.start, deltas: deltas,
          skuCount: skus.length, foundCount: found.length, missingCount: missing.length,
          locMapLastRow: sh.getLastRow()};
}

// 一次查多個品號（批次移動用）：整欄只讀一次
function lookupLocations(body){
  const skus = (body && body.skus) || [];
  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};
  const idx = locIndex_(sh);
  const found = [], missing = [];
  skus.forEach(function(raw){
    const sku = String(raw||'').trim();
    if(!sku) return;
    if(idx[sku]){
      const r = readLocRow_(sh, idx[sku], sku);
      // 驗證沒過（索引過期）就當成沒查到，讓它走後面「補列／視為新品」那條既有的路
      if(r.ok) found.push(r); else missing.push(sku);
    }
    else missing.push(sku);
  });
  // 儲位主檔沒有，不代表這個品號不存在——新品入倉時 ERP 已經有資料了，
  // 只是每天 07:30 那支補列排程還沒跑到。這時候讓現場等到明天是不合理的：
  // 貨就在手上，位置也已經放好了。所以把快取裡的品名帶回去，讓APP可以當場建檔。
  const newItems = [];
  if(missing.length){
    const info = cacheInfoFor_(missing);
    missing.forEach(function(sku){
      if(info[sku]) newItems.push(Object.assign({isNew:true, location:'', locations:[], note:''}, info[sku]));
    });
  }
  return {ok:true, found: found, missing: missing, newItems: newItems};
}

// 我們寫進「重要訊息 備註」的那一段長這樣，之後要靠這個前綴認出「這是系統寫的」。
const LOC_NOTE_PREFIX = '儲位異動：';
function buildLocNote_(from, to, staffName, qty){
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  return LOC_NOTE_PREFIX + (from || '（原本沒有儲位）') + ' → ' + to
    + '（' + Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd') + ' ' + (staffName || '') + '）'
    + (qty !== null && qty !== undefined && qty !== '' ? '數量 ' + qty : '');
}
// 再次移位時，只覆蓋我們自己寫的那一段，人原本寫的備註留著。
// 整格覆蓋的話會把「有做記號，詢問康哥」「含兩組無收納袋」這種現場資訊洗掉——
// 那些是人留給人的訊息，系統沒有資格清掉它。
// manual：現場在「人工備註」打的字。它是人寫給人看的，所以跟原本人寫的備註一樣保留（不加系統前綴），
// 下次系統再改儲位也不會被蓋掉；同一句已經在了就不重複加。
function mergeLocNote_(existing, mine, manual){
  const old = String(existing||'').trim();
  const man = String(manual||'').replace(/｜/g, '／').trim();
  const parts = old ? old.split('｜').map(function(x){ return x.trim(); })
                   .filter(function(x){ return x && x.indexOf(LOC_NOTE_PREFIX) !== 0 && x !== man; }) : [];
  return [mine].concat(man ? [man] : [], parts).join('｜');
}

// 這個功能會寫進「文山地圖」——那是別人也在用的正式檔案，不能拿真資料亂試。
// 做法：挑真實的列，把儲位/更新/備註三格先抄下來，跑完整流程，檢查每一格是否如預期，
// 最後不管成功失敗都原樣寫回去，連我們自己寫的異動紀錄列也刪掉。
function testLocationChange_(){
  const steps = [];
  const ck = function(cond, msg){ steps.push((cond ? '\u2705 ' : '\u274c ') + msg); };

  // ---- 純函式先測，這些不碰任何資料 ----
  const a = parseLocList_('C04-1、K08-1');
  ck(a.list.length === 2 && a.list[0] === 'C04-1' && a.list[1] === 'K08-1', '解析兩個存放點：' + JSON.stringify(a.list));
  const b = parseLocList_('R04-2 牌面');
  ck(b.list.length === 1 && b.list[0] === 'R04-2' && b.extra === '牌面', '儲位+現場註記分開：' + JSON.stringify([b.list, b.extra]));
  const c = parseLocList_('pa 5');
  ck(c.list.length === 1 && c.list[0] === 'pa 5', '「pa 5」這種字母+數字的舊寫法照樣認得出來：' + JSON.stringify(c.list));
  const c2 = parseLocList_('待加工');
  ck(c2.list.length === 1 && c2.list[0] === '待加工' && c2.opaque,
     '完全看不懂的寫法整格保留、不把資料丟掉：' + JSON.stringify(c2.list));
  const d = parseLocList_('');
  ck(d.list.length === 0, '空白＝沒有存放點');
  const e = parseLocList_('C04-1、K08-1、B02-3');
  ck(e.list.length === 3, '三個存放點也解析得出來');

  ck(addLocToCell_('C04-1', 'B02-3') === 'C04-1、B02-3', '新增：接在後面');
  ck(addLocToCell_('', 'B02-3') === 'B02-3', '原本空白時新增不會多一個頓號');
  ck(addLocToCell_('R04-2 牌面', 'B02-3') === 'R04-2 牌面、B02-3', '新增時不動原本看不懂的部分');
  ck(removeLocFromCell_('C04-1、K08-1', 'K08-1') === 'C04-1', '移除後面那個');
  ck(removeLocFromCell_('C04-1、K08-1', 'C04-1') === 'K08-1', '移除前面那個，不留開頭頓號');
  ck(removeLocFromCell_('A01、A01-1', 'A01') === 'A01-1', '移除 A01 不會誤砍 A01-1');
  ck(removeLocFromCell_('R04-2 牌面、B02-3', 'B02-3') === 'R04-2 牌面', '移除時保留現場註記');

  // ---- 以下要動真實資料 ----
  const sh = getLocMapSheet_();
  if(!sh) return {全部通過:false, 明細: steps.concat(['\u274c 找不到文山倉儲位分頁'])};
  const lastRow = sh.getLastRow();
  const data = sh.getRange(2, 1, lastRow - 1, LOCMAP_COL.note).getValues();

  // 主測試列：要有儲位、而且備註欄有「人」寫過字——備註保留是最需要驗的行為。
  // 2026-08-18 抓到的真實bug：原本只檢查備註欄「非空白」，這張表是正式在用的
  // 共用資料，隨時有人真的在做儲位異動，系統寫的備註（開頭是LOC_NOTE_PREFIX
  // 「儲位異動：」）本來就非空白——選到那種列，這支測試會把系統自己寫的備註
  // 誤判成「人工備註」，然後斷言它「被保留」，而mergeLocNote_其實正確地把
  // 舊的系統備註蓋掉了（這是設計如此，只保留人寫的部分），於是測試就假警報。
  // 改成明確排除開頭是LOC_NOTE_PREFIX的列，才是測試自己講的「人寫過字」。
  let idx = -1;
  for(let i = 0; i < data.length; i++){
    const noteVal = String(data[i][LOCMAP_COL.note-1]||'').trim();
    if(String(data[i][LOCMAP_COL.sku-1]||'').trim()
       && String(data[i][LOCMAP_COL.location-1]||'').trim()
       && noteVal && noteVal.indexOf(LOC_NOTE_PREFIX) !== 0){ idx = i; break; }
  }
  if(idx < 0) return {全部通過:false, 明細: steps.concat(['\u274c 找不到適合的測試列'])};

  // 批次測試列：另外抓3列有儲位的
  const batchIdx = [];
  for(let i = 0; i < data.length && batchIdx.length < 3; i++){
    if(i === idx) continue;
    if(String(data[i][LOCMAP_COL.sku-1]||'').trim()
       && String(data[i][LOCMAP_COL.location-1]||'').trim()) batchIdx.push(i);
  }

  const snap = function(i){
    return {row: i + 2, sku: String(data[i][LOCMAP_COL.sku-1]).trim(),
            location: data[i][LOCMAP_COL.location-1],
            updated: data[i][LOCMAP_COL.updated-1],
            note: data[i][LOCMAP_COL.note-1]};
  };
  const main = snap(idx);
  const batch = batchIdx.map(snap);
  const restore = [main].concat(batch);

  const logSh = getSheet(SHEET_LOCLOG, LOCLOG_HEADER);
  const logRowsBefore = logSh.getLastRow();
  const staff = {staffId:'TEST', staffName:'測試員'};

  try{
    const look = lookupLocation({sku: main.sku});
    ck(look.ok && look.location === String(main.location).trim(),
       '查詢現有儲位：' + main.sku + ' → ' + look.location);
    ck(Array.isArray(look.locations) && look.locations.length >= 1, '回傳解析後的存放點清單：' + JSON.stringify(look.locations));

    // --- replace ---
    const r1 = changeLocation(Object.assign({sku: main.sku, toLocation:'ZZ99-9', kind:'移櫃', mode:'replace', note:'自動測試'}, staff));
    ck(r1.ok, '移動（replace）：' + JSON.stringify(r1).slice(0, 110));
    let after = sh.getRange(main.row, 1, 1, LOCMAP_COL.note).getValues()[0];
    ck(String(after[LOCMAP_COL.location-1]).trim() === 'ZZ99-9', '儲位已回寫：' + after[LOCMAP_COL.location-1]);
    ck(/^\d{6}/.test(String(after[LOCMAP_COL.updated-1]).trim()), '更新欄格式：' + after[LOCMAP_COL.updated-1]);
    ck(String(after[LOCMAP_COL.note-1]).indexOf(LOC_NOTE_PREFIX) === 0, '備註開頭是異動紀錄');
    ck(String(after[LOCMAP_COL.note-1]).indexOf(String(main.note).trim()) >= 0,
       '原本的人工備註有保留：「' + String(main.note).trim() + '」');

    // --- add：多儲位的核心 ---
    const r2 = changeLocation(Object.assign({sku: main.sku, toLocation:'ZZ88-8', kind:'上架', mode:'add'}, staff));
    ck(r2.ok && r2.to === 'ZZ99-9、ZZ88-8', '新增存放點（add）保留原本：' + r2.to);
    const look2 = lookupLocation({sku: main.sku});
    ck(look2.locations.length === 2, '查詢回報兩個存放點：' + JSON.stringify(look2.locations));

    const dupAdd = changeLocation(Object.assign({sku: main.sku, toLocation:'ZZ88-8', kind:'上架', mode:'add'}, staff));
    ck(!dupAdd.ok && dupAdd.reason === 'exists', '重複新增同一個存放點被擋：' + (dupAdd.error||''));

    // --- remove ---
    const r3 = changeLocation(Object.assign({sku: main.sku, toLocation:'ZZ99-9', kind:'盤點調整', mode:'remove'}, staff));
    ck(r3.ok && r3.to === 'ZZ88-8', '移除存放點（remove）：' + r3.to);

    const rmLast = changeLocation(Object.assign({sku: main.sku, toLocation:'ZZ88-8', kind:'盤點調整', mode:'remove'}, staff));
    ck(!rmLast.ok && rmLast.reason === 'last_one', '移除最後一個存放點被擋：' + (rmLast.error||''));

    const rmMissing = changeLocation(Object.assign({sku: main.sku, toLocation:'QQ11-1', kind:'盤點調整', mode:'remove'}, staff));
    ck(!rmMissing.ok && rmMissing.reason === 'not_there', '移除不存在的存放點被擋');

    // 備註不會愈疊愈長：我們的段落永遠只有一段
    const noteNow = String(sh.getRange(main.row, LOCMAP_COL.note).getValue());
    ck(noteNow.split(LOC_NOTE_PREFIX).length - 1 === 1, '改了四次，系統備註仍只有一段');
    ck(noteNow.indexOf(String(main.note).trim()) >= 0, '人工備註四次之後仍在');

    // --- 各種擋下 ---
    const same = changeLocation(Object.assign({sku: main.sku, toLocation:'ZZ88-8', kind:'移櫃'}, staff));
    ck(!same.ok && same.reason === 'same', '搬到同一個位置被擋');
    ck(!changeLocation(Object.assign({sku: main.sku, toLocation:'A01-1', kind:'亂填'}, staff)).ok, '異動類型不在清單內被擋');
    ck(!changeLocation(Object.assign({sku: main.sku, toLocation:'A01-1', kind:'移櫃', mode:'亂填'}, staff)).ok, '模式不在清單內被擋');
    const nf = changeLocation(Object.assign({sku:'__NO_SUCH_SKU__', toLocation:'A01-1', kind:'移櫃'}, staff));
    ck(!nf.ok && nf.reason === 'not_found', '不存在的品號被擋');

    // --- 批次 ---
    const bSkus = batch.map(function(x){ return x.sku; });
    const bres = changeLocationBatch(Object.assign({skus: bSkus.concat(['__NO_SUCH_SKU__']),
      toLocation:'ZZ77-7', kind:'移櫃', mode:'replace', note:'批次測試'}, staff));
    ck(bres.ok && bres.okCount === bSkus.length && bres.failCount === 1,
       '批次移動：成功' + bres.okCount + '／失敗' + bres.failCount + '（期望' + bSkus.length + '／1）');
    const allMoved = batch.every(function(x){
      return String(sh.getRange(x.row, LOCMAP_COL.location).getValue()).trim() === 'ZZ77-7';
    });
    ck(allMoved, '批次的每一列都真的改到了');
    ck(bres.results.filter(function(r){ return !r.ok; })[0].reason === 'not_found',
       '批次中查無品號的那件單獨回報失敗，不影響其他件');

    const bAdd = changeLocationBatch(Object.assign({skus: bSkus, toLocation:'ZZ66-6', kind:'上架', mode:'add'}, staff));
    ck(bAdd.ok && bAdd.okCount === bSkus.length, '批次新增存放點：' + bAdd.okCount);
    ck(String(sh.getRange(batch[0].row, LOCMAP_COL.location).getValue()).trim() === 'ZZ77-7、ZZ66-6',
       '批次新增後是兩個存放點：' + sh.getRange(batch[0].row, LOCMAP_COL.location).getValue());

    // 異動紀錄列數：主測試成功6筆(replace/add/remove + 這三個是1+1+1) + 批次(3+3)
    const added = logSh.getLastRow() - logRowsBefore;
    ck(added === 9, '異動紀錄新增 ' + added + ' 列（期望9：單筆3＋批次3＋批次3）');
    const lastLog = logSh.getRange(logSh.getLastRow(), 1, 1, LOCLOG_HEADER.length).getValues()[0];
    ck(String(lastLog[LOCLOG_HEADER.indexOf('mode')]) === 'add', '紀錄有寫入模式欄：' + lastLog[LOCLOG_HEADER.indexOf('mode')]);
  }catch(err){
    steps.push('\u274c 例外：' + err);
  }finally{
    // 一定要還原，這是別人的正式檔案
    restore.forEach(function(x){
      sh.getRange(x.row, LOCMAP_COL.location).setValue(x.location);
      sh.getRange(x.row, LOCMAP_COL.updated).setValue(x.updated);
      sh.getRange(x.row, LOCMAP_COL.note).setValue(x.note);
    });
    const last = logSh.getLastRow();
    if(last > logRowsBefore){
      for(let r = last; r > logRowsBefore; r--) logSh.deleteRow(r);
    }
    const restored = restore.every(function(x){
      const v = sh.getRange(x.row, 1, 1, LOCMAP_COL.note).getValues()[0];
      return String(v[LOCMAP_COL.location-1]) === String(x.location)
          && String(v[LOCMAP_COL.note-1]) === String(x.note);
    });
    ck(restored, '全部 ' + restore.length + ' 個測試列已還原');
    ck(logSh.getLastRow() === logRowsBefore, '測試寫的異動紀錄已刪乾淨');
  }
  return {全部通過: steps.every(function(x){ return x.indexOf('\u2705') === 0; }), 明細: steps};
}


// 三種模式，差別在於對「原本的儲位」怎麼處理：
//   replace 搬走了，原本的位置不再有貨（預設）
//   add     多開一個存放點，原本的位置還是有貨（同商品多色多尺寸分兩區放很常見）
//   remove  某個存放點清空了，其他的留著
const LOC_MODES = ['replace', 'add', 'remove'];

// 算出「這一格最後要變成什麼字串」。寫回去之前先算完，
// 才能在還沒動到任何資料的情況下把不合理的操作擋掉。
function planLocChange_(hit, mode, target){
  const cur = hit.location;
  const list = hit.locations || [];
  const has = list.some(function(x){ return x === target; });
  if(mode === 'add'){
    if(has) return {error:'「' + target + '」已經在存放點裡了（目前：' + cur + '）', reason:'exists'};
    return {next: addLocToCell_(cur, target)};
  }
  if(mode === 'remove'){
    if(!has) return {error:'「' + target + '」不在目前的存放點裡（目前：' + (cur||'空白') + '）', reason:'not_there'};
    if(list.length <= 1) return {error:'這是唯一的存放點，移除後會變成沒有儲位。要搬走請改用「移動」', reason:'last_one'};
    return {next: removeLocFromCell_(cur, target)};
  }
  if(cur === target) return {error:'新儲位跟現在一樣（' + target + '），沒有變更', reason:'same'};
  return {next: target};
}

// ---- 最新改的排最上面（2026/12/10 使用者要求，兩種都要）----
// (一) 文山地圖新增「最近儲位異動」分頁：每改一次就在表頭下面插一列，最新的在最上面，同一天也照時間先後。
//      原本的「 文山倉儲位」完全不用動就看得到，給「只想看最近改了什麼」的人用。
// (二) 「 文山倉儲位」本身：改完把那一列搬到第 2 列（表頭下面）。
//      風險跟處理：
//      - 搬列會讓上面的列號全部 +1。我們自己的「品號→列號」索引快取當場跟著修正（locIndexShiftAfterBlockMoves_），
//        不然下一個查儲位的人要多等 2～3 秒重建；就算沒修到，讀列時也一定先核對品號（readLocRow_）。
//      - 搬之前先讀過、核對品號、算好要改成什麼（算不出來的不搬）；搬完再讀一次 A 欄核對，對得上才整段寫，
//        對不上就退回照品號逐件找列寫（寧可慢，不寫錯）。見 locChangeCore_。
//      - 搬列在寫入鎖裡做，兩個人同時改不會互相打架；但有人正在那一頁手動打字時列被搬走，
//        他那一格可能落到別的商品——這點系統擋不了，現場要知道。
//      - 別的檔案如果是照「第幾列」抓這一頁（不是照品號），會錯位。文山地圖裡看得到的都是照品號查。
//      兩件事都包 try/catch：失敗只記系統紀錄，不影響儲位本身已經改好。
const LOCMAP_RECENT_TAB = '最近儲位異動';
const LOCMAP_RECENT_HEADER = ['時間', '品號', '品名', '原儲位', '新儲位', '更新', '重要訊息 備註', '人員', '庫存數量', '類型'];
const LOCMAP_RECENT_MAX = 3000;   // 只留最近 3000 筆，更早的在後端「儲位異動紀錄」都查得到
function locRecentSheet_(){
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  let sh = ss.getSheetByName(LOCMAP_RECENT_TAB);
  if(!sh){
    sh = ss.insertSheet(LOCMAP_RECENT_TAB);
    sh.getRange(1, 1, 1, LOCMAP_RECENT_HEADER.length).setValues([LOCMAP_RECENT_HEADER]).setFontWeight('bold');
    try{ sh.setFrozenRows(1); }catch(e){}
  }
  return sh;
}
// 「最近儲位異動」改成背景寫（2026-12-16）：實測一次要 5～15 秒（文山地圖很大，插列就要重算），
// 原本在改儲位當下做，現場要多等、寫入鎖也多佔這麼久。改成先排進佇列（CacheService），
// 每 5 分鐘的排程一次寫完（locRecentFlush_）。文山倉儲位本身的儲位、後端的儲位異動紀錄照樣當下寫好。
const LOC_RECENT_QUEUE_KEY = 'locRecentQueueV1';
function locRecentRows_(results, opt){
  const ok = results.filter(function(r){ return r && r.ok && !r.unchanged; });
  const now = nowStamp_();
  const qty = (opt.qty === null || opt.qty === undefined) ? '' : opt.qty;
  return ok.map(function(r){
    return [now, String(r.sku), r.baseName || '', r.from || '', r.to || '', r.updatedStamp || '', r.noteAfter || '',
            opt.staffName || '', qty, opt.kind || ''];
  });
}
function locRecentEnqueue_(results, opt){
  const rows = locRecentRows_(results, opt);
  if(!rows.length) return 0;
  const cache = CacheService.getScriptCache();
  let q = [];
  try{ q = JSON.parse(cache.get(LOC_RECENT_QUEUE_KEY) || '[]'); }catch(e){ q = []; }
  q = q.concat(rows);
  const text = JSON.stringify(q);
  // 快取一格上限 100KB：快滿了就當場寫掉（一般一天也到不了）
  if(text.length > 90000){ locRecentWriteRows_(q); cache.remove(LOC_RECENT_QUEUE_KEY); return rows.length; }
  cache.put(LOC_RECENT_QUEUE_KEY, text, 21600);
  return rows.length;
}
// 佇列裡的一次寫進文山地圖（排程呼叫，拿文山地圖專用鎖）
function locRecentFlush_(){
  return locWithLock_('locRecentFlush_', function(){
    const cache = CacheService.getScriptCache();
    let q = [];
    try{ q = JSON.parse(cache.get(LOC_RECENT_QUEUE_KEY) || '[]'); }catch(e){ q = []; }
    if(!q.length) return 0;
    const n = locRecentWriteRows_(q);
    cache.remove(LOC_RECENT_QUEUE_KEY);
    return n;
  }, 30000);
}
// rows 照時間先後（舊→新）。寫的時候時間新的在最上面；同一個時間（同一批改的）照原本順序，第一件在上
function locRecentWriteRows_(rowsOldToNew){
  if(!rowsOldToNew.length) return 0;
  const rows = rowsOldToNew.map(function(r, i){ return {r: r, i: i}; })
    .sort(function(a, b){ const ta = String(a.r[0]), tb = String(b.r[0]); return ta < tb ? 1 : ta > tb ? -1 : a.i - b.i; })
    .map(function(x){ return x.r; });
  const sh = locRecentSheet_();
  sh.insertRowsAfter(1, rows.length);
  sh.getRange(2, 1, rows.length, LOCMAP_RECENT_HEADER.length).clearFormat();   // 插在表頭下面會沿用表頭的粗體
  sh.getRange(2, 1, rows.length, 2).setNumberFormat('@');   // 時間、品號鎖成文字（品號不能變科學記號）
  sh.getRange(2, 1, rows.length, LOCMAP_RECENT_HEADER.length).setValues(rows);
  const last = sh.getLastRow();
  if(last > LOCMAP_RECENT_MAX + 1) sh.deleteRows(LOCMAP_RECENT_MAX + 2, last - LOCMAP_RECENT_MAX - 1);
  return rows.length;
}
function locRecentFlushScheduled_(){
  try{ locRecentFlush_(); }catch(err){ /* 鎖拿不到或寫失敗：留在佇列，下一輪再寫 */ }
}

function locLogRows_(results, opt){
  const rows = [];
  results.forEach(function(r){
    if(!r.ok) return;
    const o = {
      logTime: nowStamp_(), sku: r.sku, baseName: r.baseName,
      fromLocation: r.from, toLocation: r.to, kind: opt.kind,
      moverId: opt.staffId, moverName: opt.staffName, note: opt.note,
      writeBack: r.writeBack, mode: r.mode,
      stockCount: (opt.qty === null || opt.qty === undefined) ? '' : opt.qty
    };
    rows.push(LOCLOG_HEADER.map(function(h){ return o[h]; }));
  });
  if(!rows.length) return 0;
  const logSh = getSheet(SHEET_LOCLOG, LOCLOG_HEADER);
  const start = logSh.getLastRow() + 1;
  logSh.getRange(start, colOf(LOCLOG_HEADER,'logTime'), rows.length, 1).setNumberFormat('@');
  logSh.getRange(start, 1, rows.length, LOCLOG_HEADER.length).setValues(rows);
  return rows.length;
}

function validateLocBody_(body){
  const kind = String((body && body.kind) || '').trim();
  const staffName = String((body && body.staffName) || '').trim();
  const mode = String((body && body.mode) || 'replace').trim();
  const target = String((body && body.toLocation) || '').trim();
  if(!target) return {error:'請提供儲位'};
  if(LOC_MODES.indexOf(mode) < 0) return {error:'模式必須是：' + LOC_MODES.join('／')};
  if(LOC_CHANGE_KINDS.indexOf(kind) < 0) return {error:'異動類型必須是：' + LOC_CHANGE_KINDS.join('／')};
  if(!staffName) return {error:'請先選擇人員'};
  // 庫存數量（選填）：這個位置實際有幾件。只收 0 以上的整數，空的就是沒填。
  let qty = null;
  const qRaw = body ? body.qty : null;
  if(qRaw !== undefined && qRaw !== null && String(qRaw).trim() !== ''){
    if(!/^\d{1,6}$/.test(String(qRaw).trim())) return {error:'庫存數量要是 0 以上的整數'};
    qty = parseInt(String(qRaw).trim(), 10);
  }
  return {ok:true, kind: kind, staffName: staffName, mode: mode, target: target,
          staffId: String((body && body.staffId) || '').trim(),
          note: String((body && body.note) || '').trim(), qty: qty};
}

// 新品建檔：在主檔尾巴補一列，然後照一般流程指派儲位。
// 型別處理跟補列排程同一套——setValues 會重新解析內容，
// 品號「3204E204」不鎖成文字就會被存成科學記號。
// ---- 預先上架：主檔還沒有的新品號（2026-12-10）----
// 新品號要隔天才會進山物地圖（庫存表），但貨今天就到、今天就要放上架。原本主檔查不到就一律擋下，
// 現場只能先放著、隔天再來掃一次。改成 APP 明確按「當新品建檔」才准建：品名後面掛「（預先建檔）」，
// 每天補列時庫存表有了這個品號，就把品名換成正式的（locPreNameFill_）。
// 一直沒被換掉的＝品號打錯或 ERP 沒建，看品名就知道。
const LOC_PRE_NAME_MARK = '（預先建檔）';
function locPreSkuError_(sku){
  const s = String(sku || '').trim();
  if(/^\d+$/.test(s)) return '「' + s + '」是商品條碼（全數字），不是品號；請改輸入品號';
  if(s.length < 6 || s.length > 40) return '品號長度不對（' + s + '）';
  if(!/^[0-9A-Za-z._-]+$/.test(s)) return '品號只能有英文、數字（' + s + '）';
  if(!/\d/.test(s) || !/[A-Za-z]/.test(s)) return '品號要同時有英文和數字（' + s + '）';
  return '';
}
// body.preItems = {品號: 品名}：APP 按了「當新品建檔」的那幾件。沒列在裡面的照舊：庫存主檔查不到就不建
function locPreName_(body, sku){
  const m = body && body.preItems;
  if(!m || typeof m !== 'object' || !Object.prototype.hasOwnProperty.call(m, sku)) return null;
  return String(m[sku] == null ? '' : m[sku]).replace(LOC_PRE_NAME_MARK, '').trim().slice(0, 120);
}
// 每天補列之後：「（預先建檔）」的列，庫存表有了就換成正式品名
function locPreNameFill_(){
  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到儲位主檔'};
  const last = sh.getLastRow();
  if(last < 2) return {ok:true, filled: 0, waiting: 0};
  const vals = sh.getRange(2, LOCMAP_COL.sku, last - 1, 2).getValues();
  const pend = [];
  vals.forEach(function(v, i){
    const sku = String(v[0] || '').trim(), name = String(v[1] || '');
    if(sku && name.indexOf(LOC_PRE_NAME_MARK) >= 0) pend.push({row: i + 2, sku: sku});
  });
  if(!pend.length) return {ok:true, filled: 0, waiting: 0};
  const info = cacheInfoFor_(pend.map(function(p){ return p.sku; }));
  let filled = 0;
  const done = [];
  pend.forEach(function(p){
    const c = info[p.sku];
    if(!c || !c.baseName) return;
    // 寫之前再確認那一列還是同一個品號（中間有人搬過列就跳過，明天再補）
    if(String(sh.getRange(p.row, LOCMAP_COL.sku).getValue() || '').trim() !== p.sku) return;
    sh.getRange(p.row, LOCMAP_COL.name).setValue(c.baseName);
    filled++; done.push(p.sku);
  });
  if(filled){ try{ appendSysLog_('預先建檔品名補上', '', '', filled + ' 筆：' + done.slice(0, 30).join('、')); }catch(e){} }
  return {ok:true, filled: filled, waiting: pend.length - filled};
}

// 一次建好幾列（2026-12-16）：原本每件新品各自整欄重讀一次 A 欄（一萬七千列），6 件新品光建檔就 31～38 秒。
// items: [{sku, name}] → {sku: 列號}。接在最後一個有品號的列後面，一次寫完。
function appendLocRows_(sh, items){
  const out = {};
  if(!items.length) return out;
  const last = sh.getLastRow();
  const col = sh.getRange(2, LOCMAP_COL.sku, Math.max(last - 1, 1), 2).getValues();
  let lastSkuRow = 1;
  col.forEach(function(r, i){ if(String(r[0]||'').trim() || String(r[1]||'').trim()) lastSkuRow = i + 2; });
  const start = lastSkuRow + 1;
  const n = items.length;
  sh.getRange(start, LOCMAP_COL.sku, n, 1).setNumberFormat('@');
  sh.getRange(start, LOCMAP_COL.name, n, 1).setNumberFormat('@');
  sh.getRange(start, LOCMAP_COL.sku, n, 2).setValues(items.map(function(it){ return [it.sku, it.name || '']; }));
  items.forEach(function(it, i){ out[it.sku] = start + i; });
  try{ locIndexCacheClear_(); }catch(err){}
  return out;
}

function appendLocRow_(sh, sku, baseName){
  let lastSkuRow = 1;
  const last = sh.getLastRow();
  const col = sh.getRange(2, LOCMAP_COL.sku, Math.max(last - 1, 1), 1).getValues();
  col.forEach(function(r, i){ if(String(r[0]||'').trim()) lastSkuRow = i + 2; });
  const row = lastSkuRow + 1;
  const probe = sh.getRange(row, LOCMAP_COL.sku, 1, 2).getValues()[0];
  const target = (String(probe[0]||'').trim() || String(probe[1]||'').trim()) ? last + 1 : row;
  sh.getRange(target, LOCMAP_COL.sku).setNumberFormat(typeof sku === 'string' ? '@' : '0');
  sh.getRange(target, LOCMAP_COL.name).setNumberFormat('@');
  sh.getRange(target, LOCMAP_COL.sku, 1, 2).setValues([[sku, baseName || '']]);
  try{ locIndexCacheClear_(); }catch(err){ /* 清快取失敗頂多晚5分鐘才查得到新品，不影響正確性 */ }
  return target;
}

function changeLocation(body){
  const sku = String((body && body.sku) || '').trim();
  if(!sku) return {ok:false, error:'請提供品號'};
  const opt = validateLocBody_(body);
  if(opt.error) return {ok:false, error: opt.error};
  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};
  // 單件跟批次走同一條（locChangeCore_）：讀一次、搬一次、寫兩次
  const core = locChangeCore_(sh, [sku], opt, body);
  const res = core.results[0] || {ok:false, sku: sku, reason:'not_found', error:'文山地圖裡找不到品號 ' + sku};
  if(!res.ok){
    if(res.reason === 'not_in_erp') res.error = '庫存主檔裡也沒有品號 ' + sku + '，不建檔。請確認條碼是否掃錯';
    else if(res.reason === 'not_found' && !res.error) res.error = '文山地圖裡找不到品號 ' + sku;
    return res;
  }
  res.after = core.after;
  res.timing = core.timing;
  return Object.assign({updated: locUpdateStamp_(opt.staffName)}, res);
}

// 批次移動：同商品多顏色多尺寸整批搬到同一個位置時，一件一件送要等 N × 2秒。
// 這裡整欄只讀一次、紀錄一次寫入，整批當一次呼叫處理。
// 刻意不做成「一件失敗就全部回滾」——回滾要重寫已經改掉的格子，中途再出錯會更難收拾。
// 改成逐件回報成敗，讓現場看得到哪幾件沒成功、可以只重做那幾件。
function changeLocationBatch(body){
  const skus = ((body && body.skus) || []).map(function(x){ return String(x||'').trim(); })
                                          .filter(function(x){ return x; });
  if(!skus.length) return {ok:false, error:'請提供至少一個品號'};
  const opt = validateLocBody_(body);
  if(opt.error) return {ok:false, error: opt.error};
  const sh = getLocMapSheet_();
  if(!sh) return {ok:false, error:'找不到「' + LOCMAP_TAB.trim() + '」分頁'};
  const core = locChangeCore_(sh, skus, opt, body);
  const results = core.results;
  const okCount = results.filter(function(r){ return r.ok; }).length;
  return {ok: okCount > 0, total: skus.length, okCount: okCount, after: core.after, timing: core.timing,
          failCount: skus.length - okCount, logged: core.logged,
          updated: locUpdateStamp_(opt.staffName), results: results};
}

// ---- 改儲位的核心：單件、批次都走這裡（2026-12-10 重寫求快）----
// 原本每一件：讀一列 → 儲位、更新、備註分三次寫 → 再讀一次核對 → 一次搬列（moveRows）。
// 文山地圖一萬七千多列，搬列是最慢的一步；同款 20 件就是 20 次搬列＋一百多次讀寫，現場量到一批 50 秒，
// 那段時間整個系統的寫入鎖都被它佔著。改成：
//   1. 要改的列「分段一次讀」（readRowsClustered_，A～L），順便核對品號、先把每件要改成什麼算好；算不出來的（例如要移除的儲位它根本沒有）不搬不寫。
//   2. 相鄰的列算一段，一段只搬一次（同款通常排在一起，20 件多半 1～3 次）。已經在最上面、順序也對就不搬。
//   3. 搬完它們剛好是第 2～N+1 列：讀一次 A 欄核對品號，儲位＋更新（C:D）一次寫、備註（L）一次寫。E～K 完全不碰。
// 第一件在最上面的規則改成「照文山地圖原本的順序」：同一段一次搬，段內順序不會被打散。
function locChangeCore_(sh, skus, opt, body){
  const t0 = Date.now(), timing = {};
  const mark = function(k){ timing[k] = Date.now() - t0; };
  let idx = locIndex_(sh);
  const create = !!(body && body.createIfMissing) && opt.mode !== 'remove';
  const results = {};      // sku -> result
  const created = {};
  const uniq = [];
  skus.forEach(function(k){ if(uniq.indexOf(k) < 0) uniq.push(k); });

  // 0) 沒有的先建列（附加在最後面，不會讓既有列號位移）
  const missing = uniq.filter(function(k){ return !idx[k]; });
  if(missing.length && create){
    const info = cacheInfoFor_(missing);
    const toCreate = [];
    missing.forEach(function(sku){
      const c = info[sku];
      const preName = c ? null : locPreName_(body, sku);
      if(!c && preName === null){ results[sku] = {ok:false, sku: sku, reason:'not_in_erp', error:'庫存主檔裡也沒有這個品號，不建檔'}; return; }
      if(!c){
        const bad = locPreSkuError_(sku);
        if(bad){ results[sku] = {ok:false, sku: sku, reason:'bad_pre_sku', error: bad}; return; }
        toCreate.push({sku: sku, name: preName + LOC_PRE_NAME_MARK});
      } else {
        toCreate.push({sku: sku, name: (uniq.length === 1 && body.baseName) || c.baseName || ''});
      }
    });
    const rows = appendLocRows_(sh, toCreate);   // 幾件新品都一次建
    toCreate.forEach(function(it){ idx[it.sku] = rows[it.sku]; created[it.sku] = true; });
  }
  mark('建檔');

  // 1) 分段一次讀 A～L，核對品號、先算好每一件要改成什麼
  const readPlan = function(){
    const want = uniq.filter(function(k){ return !results[k] && idx[k]; });
    const byRow = readRowsClustered_(sh, want.map(function(k){ return idx[k]; }), 1, LOCMAP_COL.note);
    const bad = [];
    want.forEach(function(k){
      const v = byRow[idx[k]];
      if(!v || String(v[LOCMAP_COL.sku - 1] || '').trim() !== k) bad.push(k);
    });
    return {byRow: byRow, bad: bad, want: want};
  };
  let rp = readPlan();
  if(rp.bad.length){
    // 列號快取過期（有人在地圖上插刪過列）：重建一次再讀
    try{ locIndexCacheClear_(); }catch(e){}
    idx = locIndex_(sh);
    rp = readPlan();
  }
  mark('讀取');
  const todo = [];   // {sku, row, hit, next, stamp, note}
  const stamp = locUpdateStamp_(opt.staffName);
  uniq.forEach(function(sku){
    if(results[sku]) return;
    if(!idx[sku] || rp.bad.indexOf(sku) >= 0){ results[sku] = {ok:false, sku: sku, reason:'not_found', error:'文山地圖裡找不到這個品號'}; return; }
    const v = rp.byRow[idx[sku]];
    const cell = String(v[LOCMAP_COL.location - 1] || '').trim();
    const parsed = parseLocList_(cell);
    const hit = {ok:true, sku: sku, row: idx[sku], baseName: String(v[LOCMAP_COL.name - 1] || '').trim(),
                 location: cell, locations: parsed.list, locationExtra: parsed.extra,
                 updated: String(v[LOCMAP_COL.updated - 1] || '').trim(), note: String(v[LOCMAP_COL.note - 1] || '').trim()};
    const plan = planLocChange_(hit, opt.mode, opt.target);
    // 本來就在那裡（移動到同一格、新增一個已經有的存放點）：不寫、不搬、不記，算成功（「原本就在」）。
    // 同款整批調的時候常常有幾件早就放在新位置，以前會被算成「沒改到」留在清單裡，現場還要一件一件移掉。
    if(plan.reason === 'same' || plan.reason === 'exists'){
      results[sku] = {ok:true, unchanged:true, sku: sku, baseName: hit.baseName, from: hit.location, to: hit.location,
                      target: opt.target, mode: opt.mode, row: hit.row, writeBack: '原本就在 ' + opt.target + '，沒有變更'};
      return;
    }
    if(plan.error){ results[sku] = {ok:false, sku: sku, reason: plan.reason, error: plan.error}; return; }
    todo.push({sku: sku, row: hit.row, hit: hit, next: plan.next,
               note: mergeLocNote_(hit.note, buildLocNote_(hit.location, plan.next, opt.staffName, opt.qty), opt.note)});
  });

  // 2) 相鄰的列一段一次搬到最上面
  let moved = 0, skippedMove = false;
  if(todo.length){
    todo.sort(function(a, b){ return a.row - b.row; });
    const already = todo.every(function(t, i){ return t.row === 2 + i; });
    if(already) skippedMove = true;
    else {
      const runs = [];
      todo.forEach(function(t){
        const last = runs[runs.length - 1];
        if(last && t.row === last.to + 1){ last.to = t.row; last.items.push(t); }
        else runs.push({from: t.row, to: t.row, items: [t]});
      });
      const moves = [];
      for(let i = runs.length - 1; i >= 0; i--){
        const r = runs[i];
        const len = r.to - r.from + 1;
        if(r.from !== 2) sh.moveRows(sh.getRange(r.from + ':' + r.to), 2);
        moves.push({from: r.from, len: len, skus: r.items.map(function(t){ return t.sku; })});
        // 上面還沒搬的段往下推 len 列
        for(let j = 0; j < i; j++){ runs[j].from += len; runs[j].to += len; }
        moved++;
      }
      locIndexShiftAfterBlockMoves_(moves);
    }
    todo.forEach(function(t, i){ t.row = 2 + i; });
  }
  mark('搬列');

  // 3) 搬完是第 2～N+1 列：核對品號後一次寫
  if(todo.length){
    const n = todo.length;
    const skuCol = sh.getRange(2, LOCMAP_COL.sku, n, 1).getValues();
    const okAll = todo.every(function(t, i){ return String(skuCol[i][0] || '').trim() === t.sku; });
    if(!okAll){
      // 搬完對不上（極少見：搬的同時有人在地圖上插刪列）→ 退回逐件、照品號找列寫，不冒險整段寫
      try{ locIndexCacheClear_(); }catch(e){}
      idx = locIndex_(sh);
      todo.forEach(function(t){
        const r = idx[t.sku];
        const chk = r ? String(sh.getRange(r, LOCMAP_COL.sku).getValue() || '').trim() : '';
        if(!r || chk !== t.sku){ t.fail = '找不到這一列（地圖剛被改過），沒有寫'; return; }
        sh.getRange(r, LOCMAP_COL.location, 1, 2).setValues([[t.next, stamp]]);
        sh.getRange(r, LOCMAP_COL.note).setValue(t.note);
        t.row = r;
      });
    } else {
      sh.getRange(2, LOCMAP_COL.location, n, 2).setValues(todo.map(function(t){ return [t.next, stamp]; }));
      sh.getRange(2, LOCMAP_COL.note, n, 1).setValues(todo.map(function(t){ return [t.note]; }));
    }
  }
  mark('寫入');

  todo.forEach(function(t){
    results[t.sku] = t.fail ? {ok:false, sku: t.sku, error: t.fail} : {ok:true, sku: t.sku, baseName: t.hit.baseName,
      from: t.hit.location || '（原本沒有儲位）', to: t.next, target: opt.target, mode: opt.mode, row: t.row,
      writeBack: '已回寫第' + t.row + '列', updatedStamp: stamp, noteAfter: t.note, created: !!created[t.sku]};
  });
  // 回傳照送進來的順序
  const list = skus.map(function(k){ return results[k] || {ok:false, sku: k, reason:'not_found', error:'文山地圖裡找不到這個品號'}; });
  const changed = list.filter(function(r){ return r.ok && !r.unchanged; });   // 沒變的不記紀錄
  const logged = locLogRows_(changed, opt);
  let after = {};
  try{ after.recent = locRecentEnqueue_(changed, opt); }
  catch(err){ after.recentError = String(err); try{ appendSysLog_('最近儲位異動寫入失敗', '', '', String(err)); }catch(e){} }
  after.top = {moved: moved, alreadyOnTop: skippedMove};
  mark('紀錄');
  timing.件數 = todo.length; timing.搬列次數 = moved; timing.原本就在 = list.filter(function(r){ return r.unchanged; }).length;
  if(timing['紀錄'] > 8000){ try{ appendSysLog_('改儲位耗時', '', '', JSON.stringify(timing)); }catch(e){} }
  return {results: list, after: after, logged: logged, timing: timing};
}
// 一段一段搬到第 2 列之後，就地修正「品號→列號」快取。moves 照實際搬的順序（由下往上）：
// 每一段從 from 搬到第 2 列 ⇒ 原本 2～from-1 的列號 +len，這一段變成 2～2+len-1
function locIndexShiftAfterBlockMoves_(moves){
  if(!moves.length) return;
  let idx = null;
  try{ idx = locIndexCacheGet_(); }catch(e){}
  if(!idx) return;
  moves.forEach(function(m){
    if(m.from !== 2){
      Object.keys(idx).forEach(function(k){ const v = idx[k]; if(v >= 2 && v < m.from) idx[k] = v + m.len; });
    }
    m.skus.forEach(function(k, i){ idx[k] = 2 + i; });
  });
  try{ locIndexCacheSet_(idx); }catch(e){ try{ locIndexCacheClear_(); }catch(e2){} }
}

// ================= 商品主圖對照 =================
// 用途：無條碼商品沒辦法用掃描確認，只能靠人眼比對，光看品名很容易拿錯
// （同款不同色、同色不同尺寸的品名幾乎一樣）。揀貨和出貨確認畫面帶一張圖，
// 現場可以直接對照實體商品。
//
// 來源是賣場後台匯出的「商品規格_價格_主圖」四賣場合併檔（Google雲端硬碟）。
// 只取兩欄：貨號 → 圖片ID。刻意不存完整網址：21552列每列都存一次
// 「https://s-cf-tw.shopeesz.com/file/」等於白白多傳 700KB 給每一台裝置，
// 網址前綴在APP端補回去就好。
const PRODUCT_IMAGE_SOURCE_ID = '1vkMgsfaesSQ2Arn9DwwO1KS5bnKdPZW8';
// 第二份來源：規格層級的圖（賣場後台的「貨號對應選項」）。
// 前一份的「商品圖片1」是商品層級的，同款不同色共用同一張，只能確認款式不能確認顏色。
// 這一份的「選項圖片」是每個規格自己的圖——實測3293個多規格商品裡有2901個的圖會隨規格變，
// 深灰/淺灰兩條毛巾拿到的是兩張不同的照片。這是揀貨現場真正需要的東西。
// 兩份合併成一張對照表：規格圖優先，沒有的退回商品圖。
const SPEC_IMAGE_SOURCE_ID = '1DeqU2CnmM1XL-J3IudjDzc8OmMuv7Bqz';
const SPEC_IMAGE_TAB = '貨號對應選項';
const PRODUCT_IMAGE_PREFIX = 'https://s-cf-tw.shopeesz.com/file/';
const SHEET_PRODUCT_IMAGE = '商品主圖';

// ---- 查詢售價（讀「貨號對應選項」既有的價格欄，不是即時抓蝦皮）----
// 蝦皮公開API實測會被風控擋下（error 90309999），官方Open Platform Partner API
// 申請門檻高，改成退而求其次：這張表本來就是mass_update匯出流程順便帶進來的，
// 已經有「價格」欄，直接讀出來就好，用檔案最後修改時間標示「這是什麼時候的價格」，
// 不假裝是即時的。
// 這張表是多賣場共用倉的品號主檔，同一個貨號實測有36%（14778/41328）會同時
// 出現在不只一個賣場底下（同一批貨掛在青森戶外／MCED／XLAND／秀山莊／ODM
// 裡的好幾個賣場上架賣）——第一版用「第一個出現的贏」建索引，會靜默漏掉其他
// 賣場的價格，使用者問「其他賣場也可以查嗎」時實測抓到這個問題。索引改成
// 「一個貨號對應一串列號」，回傳時把同一個貨號在所有賣場的價格都列出來。
// 時效從 5 分鐘拉到 30 分鐘，由預熱排程每 15 分鐘重建，使用者不會踩到冷的。
// 拉長的前提是「讀回來一定驗證」：查售價那邊每一列都核對貨號對不對得上，
// 對不上就當場重建再查一次（見 priceLookupPass_）；會寫入這張表的那一支
// 則一律強制重建、不吃快取。少了這兩道，時效拉長就等於把別人的價格顯示出來。
const SPEC_SKU_INDEX_CACHE_TTL_SEC = 1800;
const SPEC_SKU_INDEX_CACHE_SHARDS = 15;
function specSkuIndexCacheGet_(){ return shardedCacheGet_('specSkuIdxV2_', SPEC_SKU_INDEX_CACHE_SHARDS); }
function specSkuIndexCacheSet_(idx){ shardedCacheSet_('specSkuIdxV2_', SPEC_SKU_INDEX_CACHE_SHARDS, idx, SPEC_SKU_INDEX_CACHE_TTL_SEC); }
function specSkuIndexCacheClear_(){ shardedCacheClear_('specSkuIdxV2_', SPEC_SKU_INDEX_CACHE_SHARDS); }

function specSkuIndex_(sh, skuCol, forceRebuild){
  if(!forceRebuild){
    try{
      const cached = specSkuIndexCacheGet_();
      if(cached) return cached;
    }catch(err){ /* 快取讀失敗就當沒快取，往下重新掃描 */ }
  }
  const last = sh.getLastRow();
  const idx = {};
  if(last >= 2){
    const skus = sh.getRange(2, skuCol, last - 1, 1).getValues();
    for(let i = 0; i < skus.length; i++){
      const k = String(skus[i][0]||'').trim();
      if(!k) continue;
      (idx[k] = idx[k] || []).push(i + 2);
    }
  }
  try{ specSkuIndexCacheSet_(idx); }catch(err){ /* 存快取失敗不影響這次結果 */ }
  return idx;
}

// 「資料最後更新於」的時間戳每次都要另外打一次Drive API才查得到（~400ms），
// 但這個值變動很少（只有重新匯出mass_update時才會變），加短TTL快取，跟其他
// 資料源同一套做法。
// 補充（第二次嘗試）：第一次拿掉了「整包查詢結果依品號快取」這個優化，因為
// 拿正式環境測試時遇到長時間卡住；後來用「執行項目」頁面直接看到當下同時有
// 好幾個doPost在跑、連doGet都要6秒多，判斷是那次測試方式本身的問題（同一次
// 執行內連續呼叫兩次getShopeePriceInfo_，等於卡lock的時間直接翻倍）加上短時間
// 內對同兩份外部試算表打太多次API造成的暫時性變慢，不是這個快取邏輯本身的
// bug（重新檢查過，沒有無限迴圈或明顯錯誤）。這次重新加回來，但測試方式改成
// 一次只送一個請求、間隔久一點，不再一次執行內重複呼叫。
const PRICE_RESULT_CACHE_TTL_SEC = 300;
function priceResultCacheKey_(sku){ return 'priceInfoV1_' + sku; }
function priceResultCacheGetMany_(skus){
  const cache = CacheService.getScriptCache();
  const keys = skus.map(priceResultCacheKey_);
  const vals = cache.getAll(keys);
  const out = {};
  skus.forEach(function(sku){
    const raw = vals[priceResultCacheKey_(sku)];
    if(raw === undefined) return;
    try{ out[sku] = JSON.parse(raw); }catch(err){ /* 壞掉的快取值當沒中，往下重新查 */ }
  });
  return out;
}
function priceResultCacheSetMany_(map){
  const keys = Object.keys(map);
  if(!keys.length) return;
  const cache = CacheService.getScriptCache();
  const payload = {};
  keys.forEach(function(sku){ payload[priceResultCacheKey_(sku)] = JSON.stringify(map[sku]); });
  try{ cache.putAll(payload, PRICE_RESULT_CACHE_TTL_SEC); }catch(err){ /* 存不進去就算了，不影響這次查詢結果 */ }
}

const SPEC_UPDATED_AT_CACHE_KEY = 'specUpdatedAtV1';
const SPEC_UPDATED_AT_CACHE_TTL_SEC = 1800;   // 由預熱排程每 15 分鐘刷新，查詢的人不用付那 400ms
function getSpecUpdatedAtCached_(forceRefresh){
  const cache = CacheService.getScriptCache();
  if(!forceRefresh){
    try{
      const hit = cache.get(SPEC_UPDATED_AT_CACHE_KEY);
      if(hit) return hit;
    }catch(err){ /* 讀快取失敗就當沒快取 */ }
  }
  let updatedAt = '';
  try{
    const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
    updatedAt = Utilities.formatDate(DriveApp.getFileById(SPEC_IMAGE_SOURCE_ID).getLastUpdated(), tz, 'yyyy/MM/dd HH:mm');
    if(updatedAt) cache.put(SPEC_UPDATED_AT_CACHE_KEY, updatedAt, SPEC_UPDATED_AT_CACHE_TTL_SEC);
  }catch(err){ /* 拿不到最後修改時間就不顯示，不影響查價本身 */ }
  return updatedAt;
}

// 表頭（哪一欄是貨號、哪一欄是價格）。原本每次查價都去讀一次第 1 列，
// 那是一趟對外部試算表的往返，而表頭幾個月才變一次。
const SPEC_HEADER_CACHE_KEY = 'specHeaderV1';
const SPEC_HEADER_CACHE_TTL_SEC = 1800;
function specHeader_(sh, forceRebuild){
  const cache = CacheService.getScriptCache();
  if(!forceRebuild){
    try{
      const hit = cache.get(SPEC_HEADER_CACHE_KEY);
      if(hit){ const arr = JSON.parse(hit); if(Array.isArray(arr) && arr.length) return arr; }
    }catch(err){ /* 壞掉的快取當沒中 */ }
  }
  const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]
                   .map(function(x){ return String(x||'').trim(); });
  try{ cache.put(SPEC_HEADER_CACHE_KEY, JSON.stringify(header), SPEC_HEADER_CACHE_TTL_SEC); }catch(err){}
  return header;
}

const PRICE_COLS = ['賣場ID','賣場名稱','商品ID','商品名稱','商品選項ID','商品規格名稱','選項名稱','第二階規格','商品選項貨號','價格'];

// 查一輪。回傳 {results, stale}；stale=true 代表索引或表頭跟實際的表對不上
// （來源被重新匯出、列位移了），呼叫端要用 forceRebuild 再查一輪。
//
// 每一列讀回來都核對「這一列的貨號真的是我要查的貨號」。少了這個核對，
// 過期的列號會把「別的商品的價格」當成這個商品的顯示出來——而且畫面上完全看不出來。
function priceLookupPass_(sh, skus, forceRebuild){
  const header = specHeader_(sh, forceRebuild);
  const idx = {}; PRICE_COLS.forEach(function(c){ idx[c] = header.indexOf(c); });
  if(idx['商品選項貨號'] < 0 || idx['價格'] < 0){
    // 快取的表頭對不上就先重讀一次，真的沒有才報錯
    if(!forceRebuild) return {stale: true, results: {}};
    return {error: '來源表欄位跟預期不符（缺 商品選項貨號／價格）'};
  }
  const skuIndex = specSkuIndex_(sh, idx['商品選項貨號'] + 1, forceRebuild);

  // 只讀用得到的那一段欄位，而且所有貨號的所有列一次收齊再讀。
  // 原本是「每個貨號的每一列各打一次 getRange、每次讀整列所有欄」。
  const used = PRICE_COLS.map(function(c){ return idx[c]; }).filter(function(i){ return i >= 0; });
  const fromCol = Math.min.apply(null, used) + 1;
  const width = Math.max.apply(null, used) + 1 - fromCol + 1;
  const need = [];
  skus.forEach(function(sku){ (skuIndex[sku] || []).forEach(function(r){ need.push(r); }); });
  const byRow = readRowsClustered_(sh, need, fromCol, width);

  const results = {};
  let stale = false;
  skus.forEach(function(sku){
    const rows = skuIndex[sku];
    if(!rows || !rows.length){ results[sku] = {ok:false, sku: sku, reason:'not_found'}; return; }
    const matches = [];
    rows.forEach(function(row){
      const vals = byRow[row];
      const get = function(c){ return (vals && idx[c] >= 0) ? String(vals[idx[c] + 1 - fromCol]||'').trim() : ''; };
      if(!vals || get('商品選項貨號') !== sku){ stale = true; return; }   // 列號過期：這一列不能用
      // 表頭是快取的（省一趟往返）。萬一來源表的欄位被調動、價格欄搬家而貨號欄沒動，
      // 上面的貨號核對會過，讀到的卻是別的欄。價格讀出來不是數字就當表頭過期，
      // 重讀表頭再查一輪。擋不到的只剩「價格欄跟另一個純數字欄對調」，
      // 那要等預熱排程下一次重讀表頭（最多 15 分鐘）才會修正。
      const p = get('價格');
      if(p && !/^[\d,.\s]+$/.test(p)){ stale = true; return; }
      matches.push({shopId: get('賣場ID'), shopName: get('賣場名稱'),
        itemId: get('商品ID'), itemName: get('商品名稱'),
        modelId: get('商品選項ID'),
        specName: get('商品規格名稱'),   // 蝦皮原始的「顏色,容量」逗號組合字串，本身就是完整的規格描述
        optionName: get('選項名稱'), price: get('價格')});
    });
    results[sku] = matches.length ? {ok:true, sku: sku, matches: matches}
                                  : {ok:false, sku: sku, reason:'not_found'};
  });
  return {results: results, stale: stale};
}

function getShopeePriceInfo_(body){
  const skus = ((body && body.skus) || []).map(function(x){ return String(x||'').trim(); })
                                          .filter(function(x){ return x; });
  if(!skus.length) return {ok:false, error:'請提供至少一個貨號'};

  const results = {};
  const cachedResults = priceResultCacheGetMany_(skus);
  const missing = skus.filter(function(sku){
    if(cachedResults[sku] === undefined) return true;
    results[sku] = cachedResults[sku];
    return false;
  });

  if(missing.length){
    const toCache = {};
    const src = openSheetMemo_(SPEC_IMAGE_SOURCE_ID);
    const sh = src.getSheetByName(SPEC_IMAGE_TAB) || src.getSheets()[0];
    if(!sh) return {ok:false, error:'找不到「' + SPEC_IMAGE_TAB + '」分頁'};

    let pass = priceLookupPass_(sh, missing, false);
    // 對不上就重建索引與表頭再查一次。第二輪還對不上的列直接不採用——
    // 寧可說「查不到」，也不能把不確定是誰的價格顯示出來。
    if(pass.stale) pass = priceLookupPass_(sh, missing, true);
    if(pass.error) return {ok:false, error: pass.error};
    missing.forEach(function(sku){ results[sku] = pass.results[sku]; });

    // 使用者要求「在價格旁備註ERP」——「山物地圖(快取)」除了庫存，還有自己的
    // 「定價」「特惠價」兩欄（程式裡本來就把這張表當ERP資料源，見changeLocationBatch
    // 的 reason:'not_in_erp'）。這是跟蝦皮賣場實際掛的售價完全獨立的另一份價格，
    // 兩者放在一起才看得出賣場價格是不是忘了跟著ERP調整。不論這個貨號有沒有查到
    // 蝦皮賣場資料都附上，貨號還沒上架蝦皮但ERP已經有定價的情況也看得到。
    try{
      const erpSs = openSheetMemo_(LOCMAP_SOURCE_ID);
      const erpSrc = erpSs.getSheetByName(LOC_SYNC_TAB);
      if(erpSrc){
        const erpIdx = srcSkuIndex_(erpSrc);
        const erpRows = [];
        missing.forEach(function(sku){ if(results[sku] && erpIdx[sku]) erpRows.push(erpIdx[sku]); });
        const erpByRow = readRowsClustered_(erpSrc, erpRows, 1, 14);   // 所有貨號一次讀，不是一個一趟
        missing.forEach(function(sku){
          if(!results[sku]) return;
          const v = erpByRow[erpIdx[sku]];
          // 同樣要核對：這一列的品號不是我要的，就不附 ERP 價格
          if(!v || String(v[0]||'').trim() !== sku) return;
          results[sku].erp = {listPrice: String(v[12]||'').trim(), specialPrice: String(v[13]||'').trim()};
        });
      }
    }catch(err){ /* ERP價格查不到就跳過，不影響蝦皮賣場售價這邊的結果 */ }

    missing.forEach(function(sku){ if(results[sku]) toCache[sku] = results[sku]; });
    priceResultCacheSetMany_(toCache);
  }

  return {ok:true, results: results, updatedAt: getSpecUpdatedAtCached_()};
}

// 預熱查價要用的三樣東西：貨號索引、表頭、來源檔的最後更新時間。
// 由 warmLocCaches_ 每 15 分鐘呼叫。不拿鎖：只讀表、只寫快取。
function warmPriceCaches_(){
  const t0 = Date.now();
  const src = openSheetMemo_(SPEC_IMAGE_SOURCE_ID);
  const sh = src.getSheetByName(SPEC_IMAGE_TAB) || src.getSheets()[0];
  if(!sh) return {ok:false, error:'找不到「' + SPEC_IMAGE_TAB + '」分頁'};
  const header = specHeader_(sh, true);
  const skuCol = header.indexOf('商品選項貨號');
  if(skuCol < 0) return {ok:false, error:'來源表沒有「商品選項貨號」欄'};
  const idx = specSkuIndex_(sh, skuCol + 1, true);
  const updatedAt = getSpecUpdatedAtCached_(true);
  return {ok:true, 貨號數: Object.keys(idx).length, 資料更新於: updatedAt, 耗時ms: Date.now() - t0};
}

// 查售價到底快了多少——量出來再說。從編輯器下拉選單執行時不能帶參數，所以有預設品號。
function diagnosePriceQuery(sku){
  const target = String(sku || '').trim() || '2076262A3601A03';
  const lines = ['查詢售價效能診斷　' + BACKEND_VERSION, '貨號：' + target, ''];
  const cache = CacheService.getScriptCache();
  const clearAll = function(){
    try{ specSkuIndexCacheClear_(); }catch(e){}
    try{ cache.removeAll([SPEC_HEADER_CACHE_KEY, SPEC_UPDATED_AT_CACHE_KEY, priceResultCacheKey_(target)]); }catch(e){}
  };
  const summarize = function(r){
    const x = r && r.results && r.results[target];
    if(!x) return '（沒有結果）';
    return (x.ok ? x.matches.length + ' 個賣場：' + x.matches.map(function(m){ return m.shopName + ' $' + m.price; }).join('、') : '查無賣場售價')
         + (x.erp ? '｜ERP 定價 ' + x.erp.listPrice + ' 特惠 ' + x.erp.specialPrice : '');
  };

  clearAll();
  let t = Date.now();
  const cold = getShopeePriceInfo_({skus:[target]});
  lines.push('1. 所有快取全清（最糟情況）：' + (Date.now() - t) + ' ms');
  lines.push('   ' + summarize(cold));

  clearAll();
  const w = warmPriceCaches_();
  lines.push('2. 預熱一次：' + (w.耗時ms || 0) + ' ms（' + (w.貨號數 || 0) + ' 個貨號；這一步是排程在背景做的）');

  t = Date.now();
  const warm = getShopeePriceInfo_({skus:[target]});
  lines.push('3. 預熱後第一次查（現場第一次掃某個貨號）：' + (Date.now() - t) + ' ms');
  lines.push('   ' + summarize(warm));

  t = Date.now();
  const hit = getShopeePriceInfo_({skus:[target]});
  lines.push('4. 5 分鐘內再查同一個貨號：' + (Date.now() - t) + ' ms');
  lines.push('');
  lines.push('三次查到的內容要一樣，不一樣就是快取出了問題：'
    + ((summarize(cold) === summarize(warm) && summarize(warm) === summarize(hit)) ? '一樣，OK' : '**不一樣，有問題**'));
  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

// 來源是一份原生的 Google 試算表（實測 openById 開得起來），所以直接用 SpreadsheetApp 讀，
// 不要走 CSV。第一版是抓 export?format=csv 回來自己逐字元解析，6MB 的字串在 Apps Script 裡
// 跑不完——請求直接超時、分頁也沒建出來。直接讀儲存格快得多，而且只讀需要的那幾欄。
const PRODUCT_IMAGE_TAB = '商品規格對照';
function importProductImages_(){
  // 包鎖：會改寫「商品主圖」分頁，而設定頁的 refreshProductImages 也會呼叫同一支。
  return withScriptLock_('importProductImages_', importProductImagesLocked_);
}

function importProductImagesLocked_(){
  const src = openSheetMemo_(PRODUCT_IMAGE_SOURCE_ID);
  const sh0 = src.getSheetByName(PRODUCT_IMAGE_TAB) || src.getSheets()[0];
  const lastRow = sh0.getLastRow();
  if(lastRow < 2) return {ok:false, error:'來源分頁沒有資料列'};
  const header = sh0.getRange(1, 1, 1, sh0.getLastColumn()).getValues()[0]
                    .map(function(x){ return String(x||'').trim(); });
  const iOpt = header.indexOf('商品選項貨號');
  const iMain = header.indexOf('主商品貨號');
  const iImg = header.indexOf('主商品圖片');
  // 優先用「商品圖片1」——那才是賣場頁面的第一張圖，也就是實際的商品照。
  // 「主商品圖片」是行銷用的封面（滿版標語、免運貼紙、模特兒情境照），
  // 拿來對照實體商品反而看不清楚東西長什麼樣。實測21474列裡兩欄有21458列不同。
  const iImg1 = header.indexOf('商品圖片1');
  if((iImg < 0 && iImg1 < 0) || (iOpt < 0 && iMain < 0)){
    return {ok:false, error:'來源欄位不符（需要 商品圖片1/主商品圖片 與 商品選項貨號/主商品貨號）'};
  }
  // 只讀用得到的欄位範圍，不要整張 getDataRange()——那會把兩萬多列×十幾欄全部拉進記憶體
  const cols = [iOpt, iMain, iImg, iImg1].filter(function(x){ return x >= 0; });
  const from = Math.min.apply(null, cols) + 1;
  const to = Math.max.apply(null, cols) + 1;
  const values = sh0.getRange(2, from, lastRow - 1, to - from + 1).getValues();
  const col = function(row, idx){ return idx < 0 ? '' : row[idx + 1 - from]; };

  const map = {};
  let skipped = 0, foreign = 0, usedFallback = 0;
  values.forEach(function(row){
    // 商品圖片1 為主，空白時才退回主商品圖片（實測有16列沒有圖片1）。
    // 退回也比沒有圖好：行銷封面至少還看得出是哪一款商品。
    let img = String(col(row, iImg1)||'').trim();
    if(!img){ img = String(col(row, iImg)||'').trim(); if(img) usedFallback++; }
    if(!img){ skipped++; return; }
    if(img.indexOf(PRODUCT_IMAGE_PREFIX) !== 0){ foreign++; return; } // 網域不同就跳過，不然APP拼出來的網址是壞的
    const id = img.slice(PRODUCT_IMAGE_PREFIX.length);
    // 選項貨號優先：那是訂單上實際會出現的貨號。主商品貨號只在選項貨號沒對到時當備援，
    // 而且不覆蓋既有的，免得同一個主貨號的其中一個選項把別的選項蓋掉。
    [col(row, iOpt), col(row, iMain)].forEach(function(v){
      const sku = String(v||'').trim();
      if(sku && !map[sku]) map[sku] = id;
    });
  });

  // ---- 第二份來源：規格層級的圖 ----
  const specMap = {};
  let specSkipped = 0, specForeign = 0;
  try{
    const src2 = openSheetMemo_(SPEC_IMAGE_SOURCE_ID);
    const sh2 = src2.getSheetByName(SPEC_IMAGE_TAB) || src2.getSheets()[0];
    const last2 = sh2.getLastRow();
    if(last2 >= 2){
      const head2 = sh2.getRange(1, 1, 1, sh2.getLastColumn()).getValues()[0]
                       .map(function(x){ return String(x||'').trim(); });
      const jSku = head2.indexOf('商品選項貨號');
      const jImg = head2.indexOf('選項圖片');
      if(jSku >= 0 && jImg >= 0){
        const cols2 = [jSku, jImg];
        const from2 = Math.min.apply(null, cols2) + 1;
        const to2 = Math.max.apply(null, cols2) + 1;
        const v2 = sh2.getRange(2, from2, last2 - 1, to2 - from2 + 1).getValues();
        v2.forEach(function(row){
          const sku = String(row[jSku + 1 - from2]||'').trim();
          const img = String(row[jImg + 1 - from2]||'').trim();
          if(!sku) return;
          if(!img){ specSkipped++; return; }
          if(img.indexOf(PRODUCT_IMAGE_PREFIX) !== 0){ specForeign++; return; }
          if(!specMap[sku]) specMap[sku] = img.slice(PRODUCT_IMAGE_PREFIX.length);
        });
      }
    }
  }catch(err){
    // 第二份讀不到就只寫商品圖，不要整個匯入失敗——有商品圖總比完全沒有圖好
    Logger.log('規格圖來源讀取失敗，只匯入商品圖：' + err);
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_PRODUCT_IMAGE);
  if(!sh) sh = ss.insertSheet(SHEET_PRODUCT_IMAGE);
  sh.clear();
  // 兩份的貨號取聯集：有些貨號只在其中一份出現
  const allSkus = {};
  Object.keys(map).forEach(function(k){ allSkus[k] = 1; });
  Object.keys(specMap).forEach(function(k){ allSkus[k] = 1; });
  const out = Object.keys(allSkus).map(function(k){ return [k, map[k] || '', specMap[k] || '']; });
  sh.getRange(1, 1, 1, 3).setValues([['貨號','圖片ID','規格圖ID']]).setFontWeight('bold');
  sh.getRange('A1').setNote([SYSTEM_SHEET_WARNING, '',
    '這頁每次匯入都會整份重建，手動改的內容留不住。'].join('\n'));
  if(out.length){
    // 貨號欄設成文字格式：有些貨號是純數字，被當數字會掉前導零、長的還會變科學記號
    sh.getRange(2, 1, out.length, 1).setNumberFormat('@');
    sh.getRange(2, 1, out.length, 3).setValues(out);
  }
  sh.setColumnWidth(1, 180); sh.setColumnWidth(2, 320); sh.setColumnWidth(3, 320);
  sh.setFrozenRows(1);
  const bothCount = out.filter(function(r){ return r[1] && r[2]; }).length;
  return {ok:true, 貨號數: out.length,
          有商品圖: Object.keys(map).length, 有規格圖: Object.keys(specMap).length, 兩者都有: bothCount,
          只有規格圖: Object.keys(specMap).length - bothCount,
          只有商品圖: Object.keys(map).length - bothCount,
          商品圖用商品圖片1: Object.keys(map).length - usedFallback, 商品圖退回主商品圖片: usedFallback,
          商品圖無圖略過: skipped, 網域不符略過: foreign + specForeign,
          分頁: SHEET_PRODUCT_IMAGE, gid: sh.getSheetId()};
}

// 檢查對照表對「實際會用到的貨號」涵蓋到什麼程度。
// 涵蓋率低的話這個功能等於沒用，而且是那種不會報錯、只是圖片一直不出現的沉默失效，
// 所以要能隨時量得出來。
function checkProductImageCoverage_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_PRODUCT_IMAGE);
  if(!sh) return {error:'還沒建立「' + SHEET_PRODUCT_IMAGE + '」分頁'};
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return {error:'對照表是空的'};
  const map = {}, specMap = {};
  sh.getRange(2, 1, lastRow - 1, 3).getValues().forEach(function(r){
    const k = String(r[0]||'').trim(); if(!k) return;
    const img = String(r[1]||'').trim(), spec = String(r[2]||'').trim();
    if(img || spec) map[k] = img || spec;   // 有任何一種圖就算有圖
    if(spec) specMap[k] = spec;
  });
  const rows = readOrderRows();
  const skuQty = {};
  rows.forEach(function(r){
    safeParse(r.itemsJson, []).forEach(function(it){
      const sku = String(it.sku||'').trim(); if(!sku) return;
      skuQty[sku] = (skuQty[sku]||0) + (Number(it.qty)||0);
    });
  });
  const all = Object.keys(skuQty);
  const hit = all.filter(function(s){ return map[s]; });
  const missQty = all.filter(function(s){ return !map[s]; })
                     .reduce(function(n,s){ return n + skuQty[s]; }, 0);
  const hitQty = hit.reduce(function(n,s){ return n + skuQty[s]; }, 0);
  const specHit = all.filter(function(s){ return specMap[s]; });
  return {
    對照表貨號數: Object.keys(map).length,
    訂單涉及貨號數: all.length,
    有圖貨號數: hit.length,
    有規格圖貨號數: specHit.length,
    規格圖涵蓋率: all.length ? Math.round(specHit.length / all.length * 100) + '%' : '-',
    貨號涵蓋率: all.length ? Math.round(hit.length / all.length * 100) + '%' : '-',
    件數涵蓋率: (hitQty + missQty) ? Math.round(hitQty / (hitQty + missQty) * 100) + '%' : '-',
    無圖貨號樣本: all.filter(function(s){ return !map[s]; }).slice(0, 10)
  };
}

// ================= 訂單品項人工修改（缺貨／客人改單／盤差） =================
// 現場遇到「這件沒貨了」「客人臨時改成別款」「盤點數量對不上」時，訂單內容跟實際要出的東西
// 就對不起來了，包貨人員掃到最後永遠湊不齊，只能靠人工介入硬過。
// 這一區讓主管在試算表上直接把訂單改對，APP下次更新就會拿到改過的內容。
//
// 設計上最關鍵的一點：改的是「指令」，不是「結果」。
// 訂單每次同步都會從來源整列重寫（一天4次＋隨時手動），如果直接改品項欄，
// 下一次同步就整個蓋回去，改了等於沒改，而且不會有任何錯誤訊息，最難查。
// 所以修改內容存成一串操作（哪個貨號 → 換成什麼／改幾件／不出），
// 放在訂單自己的 itemsOverrideJson 欄，同步時重新套一次。
const SHEET_AMEND = '訂單修改';
const AMEND_FIRST_ROW = 6;   // 第6列開始是品項工作區
const AMEND_MAX_ROWS = 30;   // 一張訂單最多處理30個品項，夠用且不會無限往下長
// 原因用下拉選單而不是自由填寫：這些字會被寫進出貨紀錄的「差異明細」，
// 之後要靠它統計「到底是缺貨多還是客人改單多」。自由填寫的話同一件事會有十種寫法，統計不出東西。
// 選單擋不住的細節（哪個客人、換成什麼顏色）寫在旁邊的「備註」欄，兩欄分工。
const AMEND_REASONS = ['缺貨不出', '缺貨改出替代品', '客人改單', '盤差調整', '商品瑕疵更換', '贈品／加購', '其他'];
// 欄位位置集中在這裡。先前欄位挪動時是散在四五個函式裡各改各的偏移量，
// 漏改一處就是「讀到隔壁欄」——不會報錯，只會把備註當成數量之類的默默出錯。
const AC = {check:1, sku:2, img1:3, name:4, qty:5, toSku:6, img2:7, toQty:8, reason:9, memo:10};
const AMEND_LAST_COL = 10;
function acLetter_(n){ return String.fromCharCode(64 + n); }

function nowStamp_(){
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  return Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd HH:mm:ss');
}

// 把訂單上存的修改指令組成一句給人看的話，用在出貨紀錄的「差異明細」。
// 舊資料的指令沒有 desc 欄（那時還沒有原因下拉），退回用貨號拼一句，不要整段變空白。
function amendSummary_(overrideJson){
  const ops = safeParse(String(overrideJson||''), []);
  if(!ops.length) return '';
  const parts = ops.map(function(op){
    if(op.desc) return op.desc;
    const from = String(op.sku||''), to = String(op.toSku||'');
    if(!from) return '加出 ' + to;
    if(op.qty === 0) return '不出 ' + from;
    return to ? (from + ' 改出 ' + to) : (from + ' 數量改為 ' + op.qty);
  });
  return '出貨前經人工修改：' + parts.join('；');
}

// 把一串修改指令套用到品項清單上。純函式，不碰試算表，方便單獨驗證。
// op 格式：{sku:'原貨號', toSku:'新貨號'|'', qty:數字|null, name:'新品名'}
//   qty=0        → 這個品項不出（缺貨、客人取消）
//   toSku 有值   → 換成別的貨號（客人改單、以同款替代）
//   sku 空白     → 新增一個原本訂單上沒有的品項（客人加購）
function applyItemOps_(items, ops){
  if(!ops || !ops.length) return items;
  const out = (items||[]).map(function(it){ return Object.assign({}, it); });
  ops.forEach(function(op){
    const from = String(op.sku||'').trim();
    const toSku = String(op.toSku||'').trim();
    const qty = (op.qty === null || op.qty === undefined || op.qty === '') ? null : Number(op.qty);
    if(!from){
      // 新增品項。沒指定數量就當1件，指定0件則是自相矛盾（新增又不出），直接忽略。
      if(!toSku || qty === 0) return;
      out.push({sku: toSku, name: op.name || toSku, baseName: op.name || toSku, spec: '',
                qty: qty === null ? 1 : qty, location: '', stockWs: '', stockMain: '',
                allocWs: 0, allocSp: 0, allocZh: 0, allocOm: 0, shortQty: 0, amended: true});
      return;
    }
    const idx = out.findIndex(function(it){ return String(it.sku||'').trim() === from; });
    if(idx < 0) return; // 來源已經沒有這個貨號了（客服自己改過），這條指令就跳過，不要憑空補一個回去
    if(qty === 0){ out.splice(idx, 1); return; }
    if(toSku && toSku !== from){
      out[idx].sku = toSku;
      out[idx].name = op.name || toSku;
      out[idx].baseName = op.name || toSku;
      out[idx].spec = '';
      // 換了貨號之後，原本那件的儲位／庫存／各店分配數就全部不適用了，一律清掉。
      // 留著會讓揀貨畫面指向錯的儲位，比沒有資訊更糟。
      out[idx].location = ''; out[idx].stockWs = ''; out[idx].stockMain = '';
      out[idx].allocWs = 0; out[idx].allocSp = 0; out[idx].allocZh = 0; out[idx].allocOm = 0;
      out[idx].shortQty = 0;
    }
    if(qty !== null && !isNaN(qty) && qty > 0) out[idx].qty = qty;
    out[idx].amended = true;
  });
  return out;
}

// 貨號→品名對照，從既有的「條碼轉品號」鏡像分頁拿（B欄品號、D欄品名）。
// 換貨號時順手把品名帶出來，包貨人員畫面上才不是一串看不懂的編號。
function skuNameMap_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('條碼轉品號');
  const map = {};
  if(!sh) return map;
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return map;
  const values = sh.getRange(2, 2, lastRow - 1, 3).getValues(); // B:品號 C:條碼 D:品名
  values.forEach(function(r){
    const sku = String(r[0]||'').trim();
    if(sku && !map[sku]) map[sku] = String(r[2]||'').trim();
  });
  // 跟 barcodeToSkuMap_ 同一個理由。兩支都要接，只改一支的話，
  // 換貨號跟掃描兩邊會對同一個品號顯示不一樣的品名。
  try{
    const patch = namePatchMap_();
    Object.keys(patch).forEach(function(k){
      if(!map[k] && patch[k].name) map[k] = patch[k].name;
    });
  }catch(err){ /* 同上 */ }
  return map;
}

// applyItemOps_ 是這個功能唯一會改到訂單內容的地方，出錯的話是包貨人員拿到錯的清單，
// 所以先用假資料把每一種情況跑過一遍再上線，不要拿真訂單試。
function testApplyItemOps_(){
  const base = [
    {sku:'A1', name:'甲', qty:2, location:'A-01-1'},
    {sku:'B2', name:'乙', qty:1, location:'B-02-3'},
    {sku:'C3', name:'丙', qty:5, location:'C-03-2'}
  ];
  const cases = [
    ['改數量', [{sku:'A1', qty:1}], function(r){ return r.length===3 && r[0].qty===1; }],
    ['整件不出', [{sku:'B2', qty:0}], function(r){ return r.length===2 && !r.some(function(x){return x.sku==='B2';}); }],
    ['換貨號並清掉儲位', [{sku:'C3', toSku:'D4', name:'丁', qty:2}], function(r){
      const d = r.find(function(x){ return x.sku==='D4'; });
      return !!d && d.qty===2 && d.name==='丁' && d.location===''; }],
    ['換貨號不改數量', [{sku:'A1', toSku:'E5', name:'戊'}], function(r){
      const e5 = r.find(function(x){ return x.sku==='E5'; }); return !!e5 && e5.qty===2; }],
    ['新增品項', [{sku:'', toSku:'F6', name:'己', qty:3}], function(r){
      return r.length===4 && r[3].sku==='F6' && r[3].qty===3; }],
    ['來源已無此貨號就跳過', [{sku:'ZZ', qty:9}], function(r){
      return r.length===3 && !r.some(function(x){ return x.sku==='ZZ'; }); }],
    ['多個指令一起套', [{sku:'A1', qty:1},{sku:'B2', qty:0},{sku:'', toSku:'G7', qty:1}], function(r){
      return r.length===3 && r[0].qty===1 && !r.some(function(x){return x.sku==='B2';})
        && r.some(function(x){ return x.sku==='G7'; }); }],
    ['沒有指令時原樣返回', [], function(r){ return r.length===3 && r[2].qty===5; }]
  ];
  const results = cases.map(function(c){
    let pass = false, err = '';
    try{ pass = c[2](applyItemOps_(base, c[1])); }catch(e){ err = String(e); }
    return (pass ? '✅ ' : '❌ ') + c[0] + (err ? ' ('+err+')' : '');
  });
  // 原始陣列不能被改到——套用是每次同步都要重跑的，改到來源就會一次比一次錯
  const untouched = base[0].qty === 2 && base.length === 3 && base[2].location === 'C-03-2';
  results.push((untouched ? '✅ ' : '❌ ') + '不會改到傳進來的原始陣列');
  return {全部通過: results.every(function(r){ return r.indexOf('✅')===0; }), 明細: results};
}

// 端對端驗證：自己建一張測試訂單，走完「帶出品項 → 填修改 → 套用」，
// 再模擬一次同步，確認修改沒有被同步蓋掉（這是整個設計最關鍵、也最容易錯的一點）。
// 跑完把測試訂單刪掉、工作區清空。用測試資料驗證才不用拿真訂單冒險。
function testAmendFlow_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ordersSh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const sh = ss.getSheetByName(SHEET_AMEND);
  if(!sh) return {error:'請先執行 setupAmendSheet_'};
  const orderNo = 'TEST-AMEND-' + Date.now();
  const srcItems = [
    {sku:'TSKU-A', name:'測試甲', baseName:'測試甲', spec:'', qty:2, location:'A-01-1'},
    {sku:'TSKU-B', name:'測試乙', baseName:'測試乙', spec:'', qty:1, location:'B-02-3'},
    {sku:'TSKU-C', name:'測試丙', baseName:'測試丙', spec:'', qty:5, location:'C-03-2'}
  ];
  const rowObj = {
    orderNo: orderNo, store: '測試', date: '2026/8/11',
    itemsJson: JSON.stringify(srcItems),
    skuSummary: summarizeItems(srcItems).skuSummary, nameSummary: summarizeItems(srcItems).nameSummary,
    status: statusToText('pending'), claimedBy: '', claimedAt: '',
    updatedAt: new Date().toISOString(), shipMethod: '', routingStatus: '文山',
    manualClose: '', logisticsConfirmed: '', logisticsTime: '', pickedJson: '', specialNote: '',
    itemsOverrideJson: ''
  };
  const testRow = ordersSh.getLastRow() + 1;
  ordersSh.getRange(testRow, 1, 1, ORDERS_HEADER.length).setValues([ORDERS_HEADER.map(function(h){ return rowObj[h]; })]);

  const steps = [];
  try{
    sh.getRange('B2').setValue(orderNo);
    const loadMsg = loadOrderIntoAmendSheet_(sh, orderNo);
    const loaded = sh.getRange(AMEND_FIRST_ROW, 1, 3, AMEND_LAST_COL).getValues();
    steps.push((loaded[0][AC.sku-1]==='TSKU-A' && loaded[2][AC.qty-1]===5 ? '✅ ' : '❌ ') + '帶出原始品項：' + loadMsg);
    steps.push((loaded.every(function(r){ return r[AC.check-1] === false; }) ? '✅ ' : '❌ ')
      + '帶出時勾選框預設都是未勾');

    // 填了內容卻沒勾 → 要擋下來。默默照做等於勾選沒有意義，默默略過則是人以為改好了其實沒改。
    sh.getRange(AMEND_FIRST_ROW, AC.toQty).setValue(0);
    const noCheck = applyAmendSheet_(sh, orderNo);
    steps.push((noCheck.indexOf('❌')===0 && noCheck.indexOf('沒勾')>0 ? '✅ ' : '❌ ')
      + '填了卻沒勾被擋下：' + noCheck);

    // 勾了卻沒填 → 也要擋
    sh.getRange(AMEND_FIRST_ROW, AC.toQty).setValue('');
    sh.getRange(AMEND_FIRST_ROW, AC.check).setValue(true);
    const noInput = applyAmendSheet_(sh, orderNo);
    steps.push((noInput.indexOf('❌')===0 && noInput.indexOf('沒填')>0 ? '✅ ' : '❌ ')
      + '勾了卻沒填被擋下：' + noInput);

    // 沒選原因就要被擋下來——原因是要寫進出貨紀錄的，漏了等於這筆修改事後查不出所以然
    sh.getRange(AMEND_FIRST_ROW, AC.toQty).setValue(0);
    const noReason = applyAmendSheet_(sh, orderNo);
    steps.push((noReason.indexOf('❌')===0 && noReason.indexOf('原因')>0 ? '✅ ' : '❌ ')
      + '沒選原因被擋下：' + noReason);

    // 第1列：整件不出；第3列：換成別的貨號並改數量
    sh.getRange(AMEND_FIRST_ROW, AC.reason).setValue('缺貨不出');
    sh.getRange(AMEND_FIRST_ROW + 2, AC.check).setValue(true);
    sh.getRange(AMEND_FIRST_ROW + 2, AC.toSku).setValue('TSKU-Z');
    sh.getRange(AMEND_FIRST_ROW + 2, AC.toQty).setValue(3);
    sh.getRange(AMEND_FIRST_ROW + 2, AC.reason).setValue('客人改單');
    sh.getRange(AMEND_FIRST_ROW + 2, AC.memo).setValue('客人來電改成綠色');
    // 第2列（TSKU-B）不勾也不填，套用後必須原封不動——這是這次要驗的重點
    const applyMsg = applyAmendSheet_(sh, orderNo);
    steps.push((applyMsg.indexOf('✅')===0 ? '✅ ' : '❌ ') + '套用：' + applyMsg);

    const after = readOrderRows().find(function(r){ return r.orderNo === orderNo; });
    const items = safeParse(after.itemsJson, []);
    const hasA = items.some(function(i){ return i.sku==='TSKU-A'; });
    const z = items.find(function(i){ return i.sku==='TSKU-Z'; });
    steps.push((!hasA ? '✅ ' : '❌ ') + '「不出」的品項已移除');
    steps.push((z && z.qty===3 && z.location==='' ? '✅ ' : '❌ ') + '換貨號生效且儲位已清空');
    steps.push((items.length===2 ? '✅ ' : '❌ ') + '剩餘品項數＝2（實際 '+items.length+'）');
    const untouched = items.find(function(i){ return i.sku === 'TSKU-B'; });
    steps.push((untouched && untouched.qty === 1 && !untouched.amended ? '✅ ' : '❌ ')
      + '沒勾選的 TSKU-B 完全沒被動到（數量仍為1、無修改標記）');

    // 最關鍵的一步：模擬同步。來源會送回「原始的」三個品項，
    // 套上存起來的指令之後應該還是改過的結果，不是退回原始內容。
    const ops = safeParse(String(after.itemsOverrideJson||''), []);
    const resynced = applyItemOps_(srcItems, ops);
    const okResync = resynced.length===2
      && !resynced.some(function(i){ return i.sku==='TSKU-A'; })
      && resynced.some(function(i){ return i.sku==='TSKU-Z' && i.qty===3; });
    steps.push((okResync ? '✅ ' : '❌ ') + '同步後修改仍在（不會被來源蓋回去）');

    // APP 拿到的是不是改過的內容——直接呼叫 APP 實際會呼叫的那支函式，不用推論。
    const state = getState();
    const appOrder = state.orders[orderNo];
    const appOk = appOrder && appOrder.items.length===2
      && !appOrder.items.some(function(i){ return i.sku==='TSKU-A'; })
      && appOrder.items.some(function(i){ return i.sku==='TSKU-Z' && i.qty===3; });
    steps.push((appOk ? '✅ ' : '❌ ') + 'getState（APP的資料來源）回傳的就是改過的品項');

    // 出貨時會寫進「差異明細」的那段字：原因跟備註都要在裡面，而且要自己讀得懂
    const summary = amendSummary_(after.itemsOverrideJson);
    const sumOk = summary.indexOf('出貨前經人工修改')===0
      && summary.indexOf('缺貨不出')>0 && summary.indexOf('客人改單')>0
      && summary.indexOf('客人來電改成綠色')>0;
    steps.push((sumOk ? '✅ ' : '❌ ') + '差異明細用字：' + summary);
  }catch(err){
    steps.push('❌ 例外：' + err);
  }finally{
    ordersSh.deleteRow(testRow);
    clearAmendGrid_(sh);
    sh.getRange('B2').clearContent();
    sh.getRange('D2:D3').clearContent();
    sh.getRange('B3').setValue(false);
    cleanupTestSysLogRows_();
  }
  return {全部通過: steps.every(function(s){ return s.indexOf('✅')===0; }), 明細: steps};
}

// 測 onEdit 這條路徑本身。傳進去的是真的 Range 物件，所以 onEdit 裡面的
// getSheet()/getA1Notation()/getValue() 都是真的在跑，跟真人編輯的差別只剩「誰觸發」。
// Google 到底會不會在真人編輯時呼叫 onEdit，這裡測不出來——那是平台行為，只能實際敲一次。
// 但如果 onEdit 內部有寫錯（欄位判斷、例外、勾選框沒彈回來），這個測試會抓到。
function testOnEditWiring_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ordersSh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const sh = ss.getSheetByName(SHEET_AMEND);
  if(!sh) return {error:'請先執行 setupAmendSheet_'};
  const orderNo = 'TEST-ONEDIT-' + Date.now();
  const srcItems = [
    {sku:'TSKU-A', name:'測試甲', baseName:'測試甲', spec:'', qty:2, location:'A-01-1'},
    {sku:'TSKU-B', name:'測試乙', baseName:'測試乙', spec:'', qty:4, location:'B-02-3'}
  ];
  const sum = summarizeItems(srcItems);
  const rowObj = {
    orderNo: orderNo, store: '測試', date: '2026/8/11', itemsJson: JSON.stringify(srcItems),
    skuSummary: sum.skuSummary, nameSummary: sum.nameSummary,
    status: statusToText('pending'), claimedBy: '', claimedAt: '', updatedAt: new Date().toISOString(),
    shipMethod: '', routingStatus: '文山', manualClose: '', logisticsConfirmed: '', logisticsTime: '',
    pickedJson: '', specialNote: '', itemsOverrideJson: ''
  };
  const testRow = ordersSh.getLastRow() + 1;
  ordersSh.getRange(testRow, 1, 1, ORDERS_HEADER.length).setValues([ORDERS_HEADER.map(function(h){ return rowObj[h]; })]);

  const steps = [];
  try{
    // 1) 模擬「在B2貼上訂單號」
    sh.getRange('B2').setValue(orderNo);
    onEdit({range: sh.getRange('B2')});
    const loaded = sh.getRange(AMEND_FIRST_ROW, 1, 2, AMEND_LAST_COL).getValues();
    const d2 = String(sh.getRange('D2').getValue()||'');
    steps.push((loaded[0][AC.sku-1]==='TSKU-A' && loaded[1][AC.qty-1]===4 ? '✅ ' : '❌ ')
      + 'B2 貼訂單號 → 自動帶出品項（狀態訊息：'+d2+'）');

    // 2) 模擬「填好修改內容後勾選套用」
    sh.getRange(AMEND_FIRST_ROW, AC.check).setValue(true);
    sh.getRange(AMEND_FIRST_ROW, AC.toQty).setValue(1);        // 甲 2→1 件
    sh.getRange(AMEND_FIRST_ROW, AC.reason).setValue('盤差調整');
    sh.getRange(AMEND_FIRST_ROW + 1, AC.check).setValue(true);
    sh.getRange(AMEND_FIRST_ROW + 1, AC.toSku).setValue('TSKU-Y'); // 乙 換成 Y
    sh.getRange(AMEND_FIRST_ROW + 1, AC.reason).setValue('商品瑕疵更換');
    sh.getRange('B3').setValue(true);
    onEdit({range: sh.getRange('B3')});
    const d3 = String(sh.getRange('D3').getValue()||'');
    const checkbox = sh.getRange('B3').getValue();
    steps.push((d3.indexOf('✅')===0 ? '✅ ' : '❌ ') + '勾選套用 → '+d3);
    steps.push((checkbox === false ? '✅ ' : '❌ ') + '勾選框已自動彈回未勾選');

    const after = readOrderRows().find(function(r){ return r.orderNo === orderNo; });
    const items = safeParse(after.itemsJson, []);
    const a = items.find(function(i){ return i.sku==='TSKU-A'; });
    const y = items.find(function(i){ return i.sku==='TSKU-Y'; });
    steps.push((a && a.qty===1 ? '✅ ' : '❌ ') + '數量已改為1');
    steps.push((y && y.qty===4 && y.location==='' ? '✅ ' : '❌ ') + '貨號已換且沿用原數量4、儲位已清空');

    // 3) 套用後工作區應該已經重新帶出改後內容、輸入欄清空（避免手滑重複套用）
    const regrid = sh.getRange(AMEND_FIRST_ROW, 1, 2, AMEND_LAST_COL).getValues();
    const inputsCleared = [0,1].every(function(i){
      return [AC.toSku, AC.toQty, AC.reason, AC.memo].every(function(c){
        return !String(regrid[i][c-1]||'').trim();
      }) && regrid[i][AC.check-1] === false;
    });
    steps.push((inputsCleared ? '✅ ' : '❌ ') + '套用後輸入欄與勾選都已清空，不會被重複套用');

    // 4) 已出貨的訂單要擋下來
    ordersSh.getRange(testRow, colOf(ORDERS_HEADER,'status')).setValue(statusToText('shipped'));
    const blocked = applyAmendSheet_(sh, orderNo);
    steps.push((blocked.indexOf('❌')===0 ? '✅ ' : '❌ ') + '已出貨的訂單被擋下：'+blocked);
  }catch(err){
    steps.push('❌ 例外：' + err);
  }finally{
    ordersSh.deleteRow(testRow);
    clearAmendGrid_(sh);
    sh.getRange('B2').clearContent();
    sh.getRange('D2:D3').clearContent();
    sh.getRange('B3').setValue(false);
    cleanupTestSysLogRows_();
  }
  return {全部通過: steps.every(function(s){ return s.indexOf('✅')===0; }), 明細: steps};
}

// 測試用的訂單會在系統紀錄留下修改紀錄，不清掉的話儀表板的「本日訂單修改」
// 會列出一堆 TEST- 開頭的假資料，看的人分不出哪些是真的。
// 由後往前刪，才不會刪掉一列之後後面的列號整個往上位移。
function cleanupTestSysLogRows_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SYSLOG);
  if(!sh) return 0;
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return 0;
  const col = colOf(SYSLOG_HEADER, 'orderNo');
  const values = sh.getRange(2, col, lastRow - 1, 1).getValues();
  let removed = 0;
  for(let i = values.length - 1; i >= 0; i--){
    if(String(values[i][0]||'').indexOf('TEST-') === 0){ sh.deleteRow(i + 2); removed++; }
  }
  return removed;
}

// 「需注意」改成往右續接之後，第13~24筆用 QUERY 的 offset 取。
// 這種公式最容易在邊界出事：沒有資料時 QUERY 會不會噴 #VALUE、剛好12筆時續接區
// 是不是真的空的、超過24筆時提示會不會出現——用真的資料在暫存分頁上跑一遍，
// 不要等某天出貨爆量才在正式儀表板上發現。跑完把暫存分頁刪掉。
function testFlaggedSpill_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const name = '__spill_test';
  const old = ss.getSheetByName(name);
  if(old) ss.deleteSheet(old);
  const sh = ss.insertSheet(name);
  const steps = [];
  try{
    const src = `FILTER($A$2:$D,$A$2:$A<>"")`;
    sh.getRange('F1').setFormula(`=ARRAY_CONSTRAIN(IFERROR(${src},"目前沒有需要注意的紀錄"),12,4)`);
    sh.getRange('L1').setFormula(`=ARRAY_CONSTRAIN(IFERROR(QUERY(${src},"offset 12",0),""),12,4)`);
    sh.getRange('R1').setFormula(
      `=IF(IFERROR(ROWS(${src}),0)>24,"⚠ 還有 "&(ROWS(${src})-24)&" 筆未顯示","")`
    );
    // 期望值：[第一區筆數, 續接區筆數, 提示文字有沒有出現]
    const cases = [[0,1,0,false], [5,5,0,false], [12,12,0,false],
                   [13,12,1,false], [24,12,12,false], [30,12,12,true]];
    cases.forEach(function(c){
      const n = c[0];
      sh.getRange('A2:D100').clearContent();
      if(n > 0){
        const rows = [];
        for(let i = 1; i <= n; i++) rows.push(['單'+i, '人'+i, '結果'+i, '差異'+i]);
        sh.getRange(2, 1, n, 4).setValues(rows);
      }
      SpreadsheetApp.flush();
      const left  = sh.getRange('F1:F12').getDisplayValues().filter(function(r){ return String(r[0]).trim(); }).length;
      const right = sh.getRange('L1:L12').getDisplayValues().filter(function(r){ return String(r[0]).trim(); }).length;
      const hint  = String(sh.getRange('R1').getDisplayValue()||'').trim();
      const hintShown = hint.length > 0;
      const ok = left === c[1] && right === c[2] && hintShown === c[3];
      steps.push((ok ? '✅ ' : '❌ ') + n + ' 筆 → 左區' + left + '（期望' + c[1] + '）'
        + '／右區' + right + '（期望' + c[2] + '）'
        + '／提示' + (hintShown ? ('「' + hint + '」') : '無') + (c[3] ? '（期望有）' : '（期望無）'));
      // 任何一格出現錯誤值都要抓出來——公式回 #VALUE 但筆數剛好對得上是有可能的
      const cells = sh.getRange('F1:R12').getDisplayValues();
      const bad = [];
      cells.forEach(function(r){ r.forEach(function(v){
        if(/^#(REF|N\/A|ERROR|VALUE|NAME|DIV)/.test(String(v))) bad.push(String(v));
      }); });
      if(bad.length) steps.push('❌ ' + n + ' 筆時出現錯誤值：' + bad.slice(0,3).join(','));
    });
  }catch(err){
    steps.push('❌ 例外：' + err);
  }finally{
    const t = ss.getSheetByName(name);
    if(t) ss.deleteSheet(t);
  }
  return {全部通過: steps.every(function(x){ return x.indexOf('✅') === 0; }), 明細: steps};
}

function setupAmendSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_AMEND);
  if(!sh) sh = ss.insertSheet(SHEET_AMEND);
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).breakApart();
  sh.clear();
  sh.clearNotes();
  // clear() 不會清掉資料驗證。欄位一旦挪動位置，舊的下拉選單會留在原本那一欄，
  // 然後擋下寫進去的新內容——實際踩到的錯：原因欄從F移到H之後，
  // 舊的驗證還留在F，寫圖片公式進F直接噴「請從清單選一個原因」，整個重建中途失敗。
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).clearDataValidations();
  try{ sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).removeCheckboxes(); }catch(e){}

  sh.getRange('A1:J1').merge();
  sh.getRange('A1').setValue('✏️ 訂單品項人工修改（缺貨不出／客人改單／盤差）')
    .setFontSize(14).setFontWeight('bold').setBackground('#fff2cc');

  sh.getRange('A2').setValue('訂單號').setFontWeight('bold');
  sh.getRange('B2').setNumberFormat('@'); // 訂單號有純數字開頭的，設文字格式才不會被吃掉前導零
  sh.getRange('C2').setValue('← 貼上訂單號後，下面會自動帶出原始品項').setFontColor('#666666');
  sh.getRange('A3').setValue('套用').setFontWeight('bold');
  sh.getRange('B3').insertCheckboxes().setValue(false);
  sh.getRange('C3').setValue('← 勾好要改的品項並填完內容之後，勾這一格送出；勾完會自動彈回並顯示結果')
    .setFontColor('#666666');
  sh.getRange('A4:J4').merge();
  sh.getRange('A4').setValue([
      '① 先勾選「要改」的那幾列，沒勾的維持原樣不會被動到。',
      '② 填法：只改數量 → 只填「改成數量」；換商品 → 填「改成貨號」（要改數量再填數量）；',
      '　 整件不出 → 「改成數量」填 0；客人加購 → 在空白列勾選並填「改成貨號」和「改成數量」。',
      '已出貨的訂單不能改；正在掃描中的訂單會擋下來，請先請人員中止再改。'
    ].join('\n'))
    .setFontSize(10).setFontColor('#666666').setWrap(true).setVerticalAlignment('middle');
  sh.setRowHeight(4, 64);

  // 圖片欄擺在對應貨號的右邊：換貨號時看著圖挑，不是憑貨號字串猜。
  // 今天四筆修改全部都是「缺貨改出替代品」，正是最需要看圖的情境。
  const header = ['要改','原貨號','圖','原品名','原數量','改成貨號','圖','改成數量','原因（下拉）','備註'];
  sh.getRange(5, 1, 1, header.length).setValues([header])
    .setFontWeight('bold').setBackground('#f3f3f3');
  // 每一列一個勾選框。一張訂單常常只有一兩項要改，其餘完全不該被碰——
  // 沒有這個勾選的話，判斷「這列要不要改」只能靠「右邊有沒有填東西」，
  // 手滑在不該動的列打了一個字就會被當成要修改。
  sh.getRange(AMEND_FIRST_ROW, AC.check, AMEND_MAX_ROWS, 1).insertCheckboxes();
  // 原因欄裝下拉選單。setAllowInvalid(false) 是刻意的：允許亂填就等於沒有選單，
  // 之後在儀表板上按原因分類統計會又回到各寫各的。
  sh.getRange(AMEND_FIRST_ROW, AC.reason, AMEND_MAX_ROWS, 1).setDataValidation(
    SpreadsheetApp.newDataValidation()
      .requireValueInList(AMEND_REASONS, true)
      .setAllowInvalid(false)
      .setHelpText('請從清單選一個原因；細節寫在右邊的「備註」欄')
      .build()
  );
  // 圖片用公式即時查對照表，不要在載入品項時把網址寫死進儲存格：
  // 寫死的話「改成貨號」改了圖不會跟著換，看著舊圖做決定比沒有圖更危險。
  // 對照表查不到就留白（IFERROR），不要顯示破圖。
  // 用陣列拼再 join，不要一路 '+' 串：這條公式裡同時有雙引號（Excel字串）跟單引號（分頁名），
  // 混在一起的跳脫很容易寫錯，而且錯了是公式壞掉、不是程式報錯。
  const Q = '"';
  const imgFormula = function(row, skuCol){
    const cell = '$' + skuCol + row;
    return [
      '=IF(', cell, '=', Q, Q, ',', Q, Q, ',',
      'IFERROR(IMAGE(', Q, PRODUCT_IMAGE_PREFIX, Q, '&',
      'VLOOKUP(', cell, ",'", SHEET_PRODUCT_IMAGE, "'!$A:$B,2,FALSE)&", Q, '_tn', Q,
      ',1),', Q, Q, '))'
    ].join('');
  };
  for(let r = AMEND_FIRST_ROW; r < AMEND_FIRST_ROW + AMEND_MAX_ROWS; r++){
    sh.getRange(r, AC.img1).setFormula(imgFormula(r, acLetter_(AC.sku)));
    sh.getRange(r, AC.img2).setFormula(imgFormula(r, acLetter_(AC.toSku)));
    sh.setRowHeight(r, 60);   // 縮圖要看得清楚，列高不能是預設的21px
  }
  sh.getRange(AMEND_FIRST_ROW, AC.qty, AMEND_MAX_ROWS, 1).setNumberFormat('0');
  sh.getRange(AMEND_FIRST_ROW, AC.toQty, AMEND_MAX_ROWS, 1).setNumberFormat('0');
  // 貨號欄一律文字格式：有些貨號是純數字，被當成數字會掉前導零、也會變科學記號
  sh.getRange(AMEND_FIRST_ROW, AC.sku, AMEND_MAX_ROWS, 1).setNumberFormat('@');
  sh.getRange(AMEND_FIRST_ROW, AC.toSku, AMEND_MAX_ROWS, 1).setNumberFormat('@');
  // 要填的四欄給底色，一眼看得出哪裡是輸入區（圖片欄是公式算的，不上底色）
  sh.getRange(AMEND_FIRST_ROW, AC.toSku, AMEND_MAX_ROWS, 1).setBackground('#fff9e6');
  sh.getRange(AMEND_FIRST_ROW, AC.toQty, AMEND_MAX_ROWS, 3).setBackground('#fff9e6');
  sh.getRange(AMEND_FIRST_ROW, AC.check, AMEND_MAX_ROWS, 1)
    .setBackground('#e8f0fe').setHorizontalAlignment('center');

  [55, 140, 70, 300, 70, 160, 70, 80, 200, 220].forEach(function(w, i){ sh.setColumnWidth(i+1, w); });
  sh.setFrozenRows(5);
  return {ok:true, 分頁: SHEET_AMEND};
}

// 把某張訂單目前的品項帶進工作區。回傳訊息字串，直接寫在狀態欄給人看。
function loadOrderIntoAmendSheet_(sh, orderNo){
  clearAmendGrid_(sh);
  if(!orderNo) return '';
  const rows = readOrderRows();
  const row = rows.find(function(r){ return String(r.orderNo||'').trim() === orderNo; });
  if(!row) return '❌ 找不到這張訂單（可能已歸檔或訂單號有誤）';
  if(row.status === 'shipped') return '❌ 這張訂單已經出貨，不能再改品項';
  const items = safeParse(row.itemsJson, []);
  if(!items.length) return '⚠️ 這張訂單沒有品項資料';
  // B欄跟F欄是圖片公式，不能被覆蓋掉——所以分段寫入，跳過那兩欄
  const out = items.slice(0, AMEND_MAX_ROWS);
  out.forEach(function(it, i){
    const row = AMEND_FIRST_ROW + i;
    sh.getRange(row, AC.check).setValue(false);
    sh.getRange(row, AC.sku).setValue(it.sku || '');
    sh.getRange(row, AC.name, 1, 2).setValues([[it.baseName || it.name || '', it.qty || 0]]);
    sh.getRange(row, AC.toSku).setValue('');
    sh.getRange(row, AC.toQty, 1, 3).setValues([['', '', '']]);
  });
  const warn = row.status === 'scanning'
    ? '⚠️ 這張訂單正在被「'+(row.claimedBy||'?')+'」掃描中，改之前請先請他中止'
    : '';
  const prev = String(row.itemsOverrideJson||'').trim();
  const prevNote = prev && prev !== '[]' ? '（這張先前已經改過 '+safeParse(prev,[]).length+' 項，下面顯示的是改過之後的內容）' : '';
  return ('✅ 已帶出 '+out.length+' 個品項　'+warn+prevNote).trim();
}

// 清工作區但保留B、F兩欄的圖片公式。用 clearContent() 掃過整片會把公式也清掉，
// 圖就再也不會出現了——而且畫面上只是「沒有圖」，不會有任何錯誤訊息。
function clearAmendGrid_(sh){
  sh.getRange(AMEND_FIRST_ROW, AC.check, AMEND_MAX_ROWS, 1).setValue(false);
  sh.getRange(AMEND_FIRST_ROW, AC.sku, AMEND_MAX_ROWS, 1).clearContent();
  sh.getRange(AMEND_FIRST_ROW, AC.name, AMEND_MAX_ROWS, 3).clearContent();  // 品名/數量/改成貨號
  sh.getRange(AMEND_FIRST_ROW, AC.toQty, AMEND_MAX_ROWS, 3).clearContent(); // 數量/原因/備註
}

// 讀工作區、組出修改指令、寫回訂單。回傳給使用者看的結果訊息。
function applyAmendSheet_(sh, orderNo){
  if(!orderNo) return '❌ 請先填訂單號';
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ordersSh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const row = rows.find(function(r){ return String(r.orderNo||'').trim() === orderNo; });
  if(!row) return '❌ 找不到這張訂單';
  if(row.status === 'shipped') return '❌ 這張訂單已經出貨，不能再改品項';
  if(row.status === 'scanning'){
    return '❌ 這張訂單正在被「'+(row.claimedBy||'?')+'」掃描中。'
      + '現在改的話他手機上那份不會跟著變，掃到最後會對不起來——請先請他中止再改。';
  }
  const grid = sh.getRange(AMEND_FIRST_ROW, 1, AMEND_MAX_ROWS, AMEND_LAST_COL).getValues();
  const nameMap = skuNameMap_();
  const ops = [], notes = [], missingReason = [], checkedButEmpty = [], filledButUnchecked = [];
  grid.forEach(function(r){
    const checked = r[AC.check - 1] === true;
    const from = String(r[AC.sku - 1]||'').trim();
    const toSku = String(r[AC.toSku - 1]||'').trim();
    const rawQty = r[AC.toQty - 1];
    const qtyRaw = String(rawQty === 0 ? '0' : (rawQty||'')).trim();
    const reason = String(r[AC.reason - 1]||'').trim();
    const memo = String(r[AC.memo - 1]||'').trim();
    const hasInput = !!toSku || qtyRaw !== '';
    // 勾了卻沒填、填了卻沒勾，兩種都當成錯誤停下來問，不要自己猜。
    // 靜靜略過的話，人以為改好了、實際上沒改，等到出貨才發現——那時貨都揀完了。
    if(checked && !hasInput){ checkedButEmpty.push(from || '（空白列）'); return; }
    if(!checked && hasInput){ filledButUnchecked.push(from || toSku); return; }
    if(!checked) return;                            // 沒勾就是不動這一列
    const qty = qtyRaw === '' ? null : Number(qtyRaw);
    if(qtyRaw !== '' && (isNaN(qty) || qty < 0)){
      notes.push('「'+(from||toSku)+'」的數量填了「'+qtyRaw+'」，不是有效數字，這一列略過');
      return;
    }
    if(!from && !toSku) return;
    if(!reason){ missingReason.push(from || toSku); return; }
    // 這一句會原封不動寫進出貨紀錄的「差異明細」，所以要自己讀得懂、不依賴上下文。
    const what = !from ? ('加出 '+toSku+' × '+(qty===null?1:qty))
      : qty === 0 ? ('不出 '+from)
      : toSku ? (from+' 改出 '+toSku+(qty===null?'':' × '+qty))
      : (from+' 數量改為 '+qty);
    const desc = what + '（' + reason + (memo ? '：'+memo : '') + '）';
    ops.push({sku: from, toSku: toSku, qty: qty, name: toSku ? (nameMap[toSku] || '') : '',
              reason: reason, memo: memo, desc: desc, at: nowStamp_()});
    notes.push(desc);
  });
  if(checkedButEmpty.length){
    return '❌ 這幾列勾了「要改」卻沒填內容：' + checkedButEmpty.join('、')
      + '。請填「改成貨號」或「改成數量」，或把勾勾取消。';
  }
  if(filledButUnchecked.length){
    return '❌ 這幾列填了內容卻沒勾「要改」：' + filledButUnchecked.join('、')
      + '。沒勾的列一律不會被修改——確定要改的話請勾起來，不改的話請把內容清掉。';
  }
  if(missingReason.length){
    return '❌ 這幾列還沒選「原因」：' + missingReason.join('、')
      + '。原因會寫進出貨紀錄的差異明細，沒有原因的修改事後查不出所以然，所以一律要選。';
  }
  if(!ops.length) return '⚠️ 沒有勾選任何要修改的品項';

  // 工作區顯示的是「目前的品項」＝ 已經套過舊指令的結果，所以這次的指令要接在舊的後面，
  // 不能取代舊的：舊指令描述的是「原始來源 → 目前」，取代掉的話同步時會退回原始內容。
  const prevOps = safeParse(String(row.itemsOverrideJson||''), []);
  const allOps = prevOps.concat(ops);
  const baseItems = safeParse(row.itemsJson, []);
  const newItems = applyItemOps_(baseItems, ops);
  if(!newItems.length) return '❌ 改完之後這張訂單一件商品都不剩，這種情況請改用「人工結案」把整張訂單結掉';

  const summary = summarizeItems(newItems);
  const rowObj = Object.assign({}, row, {
    itemsJson: JSON.stringify(newItems),
    skuSummary: summary.skuSummary,
    nameSummary: summary.nameSummary,
    status: statusToText(row.status),
    updatedAt: new Date().toISOString(),
    itemsOverrideJson: JSON.stringify(allOps)
  });
  ordersSh.getRange(row._row, 1, 1, ORDERS_HEADER.length)
    .setValues([ORDERS_HEADER.map(function(h){ return rowObj[h]; })]);
  appendSysLog_('訂單品項人工修改', orderNo, '', notes.join('；'));
  rebuildOrderDetailSheet_();

  // 套用完重新帶出一次，讓人直接看到改完的結果，也把輸入欄清空避免重複套用
  loadOrderIntoAmendSheet_(sh, orderNo);
  return '✅ 已套用 '+ops.length+' 項修改：'+notes.join('；')+'　（APP下次更新就會拿到）';
}

// 簡單觸發器：主管在分頁上打字就會跑，不用去按選單。
// 只認「訂單修改」這一個分頁的B2（訂單號）和B3（套用勾選框），其他編輯一律立刻返回——
// 這個函式在整份試算表的每一次編輯都會被呼叫，慢一點就會拖累所有人打字。
// 選單是 onEdit 的備援。onEdit 是簡單觸發器，權限受限、也可能被「保護範圍」之類的設定擋掉；
// 選單項目則是以操作者本人的身分執行，權限完整。兩條路呼叫的是同一組函式。
function onOpen(){
  SpreadsheetApp.getUi()
    .createMenu('出貨系統')
    .addItem('帶出訂單品項（讀 B2 的訂單號）', 'menuLoadAmendOrder')
    .addItem('套用訂單修改', 'menuApplyAmend')
    .addSeparator()
    .addItem('🖨️ 列印條碼板（開啟列印頁）', 'menuOpenLabelPrint')
    .addItem('📂 拖檔案匯入（調撥單、蝦皮資料）', 'menuFileImportDialog')
    .addSeparator()
    .addSubMenu(SpreadsheetApp.getUi().createMenu('舊揀貨系統回寫')
      .addItem('預覽（不寫入）', 'menuLegacyPreview')
      .addItem('開啟回寫', 'menuLegacyOn')
      .addItem('關閉回寫', 'menuLegacyOff'))
    .addSubMenu(SpreadsheetApp.getUi().createMenu('調撥單重複匯入')
      .addItem('預覽（不寫入）', 'menuTransferDedupePreview')
      .addItem('清除重複（併入最早那次）', 'menuTransferDedupeApply')
      .addSeparator()
      .addItem('整天放棄未收完的（輸入日期）', 'menuTransferCancelByDate'))
    .addSeparator()
    .addItem('紀錄依時間重排（新的在最上面）', 'menuLogNewestTop')
    .addToUi();
  try{ labelQueueEnsureLink_(); }catch(e){}
  try{ priceWatchEnsureVisible_(); }catch(e){}
  transferStageEnsureCheckbox_(null);
}
// 條碼板：試算表本身畫不出條碼，所以「從後端列印」＝在這裡一鍵打開前端的列印頁，
// 網址帶 ?print=labels，前端會自動讀「條碼板待印」這張清單並直接開預覽（版面跟 APP 裡印的一模一樣）。
const LABEL_PRINT_URL = APP_WEB_URL + '?print=labels';
function menuOpenLabelPrint(){
  const url = LABEL_PRINT_URL;
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:sans-serif;font-size:14px;line-height:1.6;">' +
    '<p>正在開啟條碼板列印頁…（會自動帶入「條碼板待印」的清單並開預覽）</p>' +
    '<p>沒有自動開啟的話（瀏覽器擋了彈出視窗），請按：</p>' +
    '<p><a href="' + url + '" target="_blank" style="font-size:18px;font-weight:700;">🖨️ 開啟條碼板列印頁</a></p></div>' +
    '<script>var w = window.open(' + JSON.stringify(url) + ', "_blank"); if(w){ setTimeout(function(){ google.script.host.close(); }, 800); }</script>'
  ).setWidth(420).setHeight(200);
  SpreadsheetApp.getUi().showModalDialog(html, '列印條碼板');
}
// 「條碼板待印」分頁右上角放一個連結（E1），在試算表裡直接點就能開列印頁。
// 清單只寫 A～C 欄，E 欄不會被清掉；內容一樣就不寫。
function labelQueueEnsureLink_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LABEL_QUEUE);
  if(!sh) return;
  const f = '=HYPERLINK("' + LABEL_PRINT_URL + '","🖨️ 按這裡開啟列印頁（自動帶入這張清單）")';
  const cell = sh.getRange('E1');
  if(String(cell.getFormula()) === f) return;
  cell.setFormula(f).setFontWeight('bold').setFontColor('#1155cc');
  sh.setColumnWidth(5, 330);
}
function menuLoadAmendOrder(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_AMEND);
  if(!sh) return;
  const orderNo = String(sh.getRange('B2').getValue()||'').trim();
  sh.getRange('D2').setValue(loadOrderIntoAmendSheet_(sh, orderNo));
}
function menuApplyAmend(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_AMEND);
  if(!sh) return;
  const orderNo = String(sh.getRange('B2').getValue()||'').trim();
  let msg;
  try{ msg = applyAmendSheet_(sh, orderNo); }
  catch(err){ msg = '❌ 套用失敗：' + err; }
  sh.getRange('D3').setValue(msg);
  SpreadsheetApp.getUi().alert(msg);
}

function onEdit(e){
  try{
    if(!e || !e.range) return;
    const sh = e.range.getSheet();
    if(sh.getName() === SHEET_TRANSFER_STAGE){
      transferStageEnsureCheckbox_(sh);   // 貼資料蓋掉勾選框的話當場補回來
      if(e.range.getA1Notation() !== 'E2') return;
      if(e.range.getValue() !== true) return;
      // 包鎖：勾選框連點（勾→取消→再勾）會觸發兩次 onEdit，兩次同時讀到還沒清掉的暫存區，
      // 就變成同一張調撥單匯入兩次（2026/12/8 實際發生）。拿到鎖之後再看一次勾選框：
      // 前一次已經做完並把它彈回 false 的話，這一次什麼都不做（也不要蓋掉前一次的結果訊息）。
      let msg = null;
      try{
        msg = withScriptLock_('importTransferStage_', function(){
          if(sh.getRange('E2').getValue() !== true) return null;
          const staffName = String(sh.getRange('B2').getValue() || '').trim();
          let m;
          try{ m = importTransferStage_(sh, staffName); }
          catch(err){ m = '❌ 匯入失敗：' + err; }
          sh.getRange('E2').setValue(false);
          sh.getRange('F2').setValue(m);
          return m;
        }, 25000);
      }catch(err){
        sh.getRange('E2').setValue(false);
        sh.getRange('F2').setValue('❌ ' + (err && err.message || err) + '。請再勾一次。');
      }
      return;
    }
    if(sh.getName() !== SHEET_AMEND) return;
    const a1 = e.range.getA1Notation();
    if(a1 === 'B2'){
      const orderNo = String(e.range.getValue()||'').trim();
      sh.getRange('D2').setValue(loadOrderIntoAmendSheet_(sh, orderNo));
      return;
    }
    if(a1 === 'B3'){
      if(e.range.getValue() !== true) return;
      const orderNo = String(sh.getRange('B2').getValue()||'').trim();
      let msg;
      try{ msg = applyAmendSheet_(sh, orderNo); }
      catch(err){ msg = '❌ 套用失敗：' + err; }
      sh.getRange('B3').setValue(false); // 勾選框只是按鈕，用完馬上彈回來，避免以為還沒套
      sh.getRange('D3').setValue(msg);
    }
  }catch(err){
    // 觸發器裡不能讓例外靜靜消失，寫進系統紀錄才查得到
    try{ appendSysLog_('onEdit 例外', '', '', String(err)); }catch(e2){}
  }
}

// ---------------- 揀貨完成：這張單的貨已經揀齊、放到包貨區 ----------------
// 為什麼需要這一步：逐件點掉只知道「每一件幾點被揀」，不知道「這張什麼時候可以包」。
// 沒有這個時間點就沒辦法回答「揀完到包完隔多久」「現在有幾張躺在包貨區等人包」，
// 而那正是現場塞車時最想知道的兩件事。
// 狀態刻意不動：訂單狀態的權威在掃描出貨那條路徑，揀貨完成只是多一個時間戳，
// 兩邊各記各的才不會互相蓋掉。
// 揀貨結果的分類。順序＝嚴重程度，先命中的優先——跟出貨那邊的 classifyVerifyStatus_ 一樣的思路。
//   漏點完成：按了完成但還有文山品項沒點，貨到底有沒有進盒子沒人知道，最嚴重
//   調撥未到齊：文山的部分做完了，但還在等別的門店，屬於正常狀態但不能直接包
//   有取消：過程中點錯又改，通常沒事，但重複發生代表流程或標示有問題
function classifyPickResult_(d){
  if(d.unpicked > 0) return '漏點完成 🔴';
  if(d.transferPending > 0) return '待調入 🟠';
  if(d.cancelCount > 0 || d.scanMiss > 0) return '完成（過程有修正） 🟠';
  return '完成 🟢';
}
function buildPickDifference_(d){
  const parts = [];
  if(d.unpicked > 0) parts.push('未點到 ' + d.unpicked + ' 件（文山）');
  if(d.transferPending > 0) parts.push('調撥未到 ' + d.transferPending + ' 件');
  if(d.cancelCount > 0) parts.push('取消揀貨 ' + d.cancelCount + ' 次');
  if(d.scanMiss > 0) parts.push('掃到不屬於此單 ' + d.scanMiss + ' 次');
  return parts.length ? parts.join('；') : '無差異';
}

// 這張單在揀貨紀錄裡出現過幾次「取消揀貨」「掃描不符」。
// 從紀錄算而不是靠前端傳：人員可能中途重整頁面、換裝置，前端記的次數會歸零，
// 而紀錄不會。
// 數這張單在揀貨紀錄裡被「取消揀貨」幾次、「掃描不符」幾次。
//
// 11/17 實測（diagnosePickTransfer，揀貨紀錄 52 列）：整張讀 113 ms，TextFinder 375 ms。
// TextFinder 有約 300 ms 的固定成本，表小的時候反而比直接讀慢。我原本的前提是
// 「這張表從不清、會越來越大」，但實際量到只有 52 列——前提錯了。
// 所以：表不大就直接讀（只讀訂單號到動作那一段欄位，一趟），超過門檻才改用 TextFinder。
// 門檻 5000 列是保守估：讀 2 欄 × 5000 列大約還在幾百毫秒內，跟 TextFinder 打平。
const PICKLOG_TEXTFINDER_MIN_ROWS = 5000;
function countPickEvents_(orderNo){
  const want = String(orderNo||'').trim();
  if(!want) return {cancelCount: 0, scanMiss: 0};
  const r = countPickEventsInSheet_(want);
  // 還在佇列、沒寫進分頁的也要算（揀貨紀錄 5 分鐘才寫一次）
  try{
    const oi = PICKLOG_HEADER.indexOf('orderNo'), ai = PICKLOG_HEADER.indexOf('action');
    logQueueRead_('pick').rows.forEach(function(v){
      if(String(v[oi] == null ? '' : v[oi]).trim() !== want) return;
      const a = String(v[ai] || '');
      if(a === '取消揀貨') r.cancelCount++;
      else if(a === '掃描不符') r.scanMiss++;
    });
  }catch(err){}
  return r;
}
function countPickEventsInSheet_(want){
  let cancel = 0, miss = 0;
  const sh = getSheet(SHEET_PICKLOG, PICKLOG_HEADER);
  const last = sh.getLastRow();
  if(last < 2) return {cancelCount: 0, scanMiss: 0};
  const oCol = colOf(PICKLOG_HEADER, 'orderNo');
  const aCol = colOf(PICKLOG_HEADER, 'action');
  const tally = function(a){
    a = String(a||'');
    if(a === '取消揀貨') cancel++;
    else if(a === '掃描不符') miss++;
  };
  let rows = null;
  if(last - 1 >= PICKLOG_TEXTFINDER_MIN_ROWS) try{
    rows = sh.getRange(2, oCol, last - 1, 1).createTextFinder(want)
             .matchEntireCell(true).matchCase(true).findAll()
             .map(function(r){ return r.getRow(); });
  }catch(err){ rows = null; }
  if(rows){
    if(!rows.length) return {cancelCount: 0, scanMiss: 0};
    // 動作欄跟訂單號欄一起讀回來核對：TextFinder 比的是顯示文字，
    // 萬一格式造成誤判，核對不過的列不算。
    const lo = Math.min(oCol, aCol), width = Math.abs(aCol - oCol) + 1;
    const byRow = readRowsClustered_(sh, rows, lo, width);
    rows.forEach(function(r){
      const v = byRow[r];
      if(!v || String(v[oCol - lo]||'').trim() !== want) return;
      tally(v[aCol - lo]);
    });
    return {cancelCount: cancel, scanMiss: miss};
  }
  // 直接讀：訂單號到動作那一段欄位一次讀回來（一趟），不是整張 12 欄。
  const lo = Math.min(oCol, aCol), width = Math.abs(aCol - oCol) + 1;
  const vals = sh.getRange(2, lo, last - 1, width).getValues();
  for(let i = 0; i < vals.length; i++){
    if(String(vals[i][oCol - lo]||'').trim() === want) tally(vals[i][aCol - lo]);
  }
  return {cancelCount: cancel, scanMiss: miss};
}

function markPickDone(body){
  const orderNo = String((body && body.orderNo) || '').trim();
  if(!orderNo) return {ok:false, error:'missing orderNo'};
  const _t0 = Date.now();
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const row = findOrderRow_(sh, orderNo);   // 只讀這一列，不整張讀
  const _tFind = Date.now() - _t0;
  if(!row) return {ok:false, reason:'not_found'};
  if(row.status === 'shipped') return {ok:false, reason:'already_shipped'};

  const undo = !!(body && body.undo);
  const atCol = colOf(ORDERS_HEADER, 'pickDoneAt');
  const byCol = colOf(ORDERS_HEADER, 'pickDoneBy');
  const time = undo ? '' : (String((body && body.time) || '') || nowStamp_());
  const who = undo ? '' : String((body && body.pickerName) || (body && body.pickerId) || '');
  sh.getRange(row._row, atCol).setNumberFormat('@');
  sh.getRange(row._row, atCol, 1, 2).setValues([[time, who]]);
  // 緩揀的單調出來核驗完、按了完成：緩揀自動解除
  let holdCleared = false;
  if(!undo){
    const picked = safeParse(row.pickedJson, {});
    if(picked[PICK_HOLD_KEY]){
      delete picked[PICK_HOLD_KEY];
      sh.getRange(row._row, colOf(ORDERS_HEADER, 'pickedJson')).setValue(JSON.stringify(picked));
      holdCleared = true;
    }
  }

  // 揀貨紀錄留一筆，跟逐件的紀錄放同一張表，事後看得出整張單的完整過程
  const _tC0 = Date.now(), _tWrite = _tC0 - _t0 - _tFind;
  const counts = countPickEvents_(orderNo);
  const _tCount = Date.now() - _tC0;
  const detail = {
    unpicked: Number((body && body.unpicked) || 0),
    transferPending: Number((body && body.transferPending) || 0),
    cancelCount: counts.cancelCount,
    scanMiss: counts.scanMiss
  };
  const o = {
    logTime: undo ? nowStamp_() : time, orderNo: orderNo, sku: '', baseName: '（整張訂單）',
    location: '', qty: '', pickerId: String((body && body.pickerId) || ''),
    pickerName: String((body && body.pickerName) || ''),
    action: undo ? '取消揀貨完成' : '揀貨完成',
    kind: '整單',
    result: undo ? '' : classifyPickResult_(detail),
    differenceDetails: undo ? '' : buildPickDifference_(detail)
  };
  pickLogAppend_([PICKLOG_HEADER.map(function(h){ return o[h]; })]);
  // 慢的時候「鎖佔用過久」那一筆會帶上這段（12/24 揀貨完成每次 8～10 秒，看不出是哪一段）
  _lockNote_ = '找單 ' + _tFind + 'ms／寫訂單 ' + _tWrite + 'ms／數取消掃錯次數 ' + _tCount + 'ms（其餘是最後送出的時間）';
  return {ok:true, orderNo: orderNo, pickDoneAt: time, pickDoneBy: who, holdCleared: holdCleared,
          揀貨結果: o.result, 差異明細: o.differenceDetails};
}

// ---------------- 緩揀 ----------------
// 揀到一半找不到商品、或要等調撥到貨的單，先「緩揀」放著：批次抓單會跳過它，
// 等貨找到／調撥到了再從「緩揀中」清單調出來，逐件核驗後按揀貨完成（完成時自動解除緩揀）。
// 存在這張單的已揀品項 JSON 裡（特殊 key），不加新欄位：訂單表有十幾個地方整列寫入，
// 加欄位要每一處都改；而已揀品項本來就是「同步時保留、不會被洗掉」的欄位。
const PICK_HOLD_KEY = '__hold';
function setPickHold(body){
  const orderNo = String((body && body.orderNo) || '').trim();
  if(!orderNo) return {ok:false, error:'missing orderNo'};
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const row = findOrderRow_(sh, orderNo);
  if(!row) return {ok:false, reason:'not_found'};
  if(row.status === 'shipped') return {ok:false, reason:'already_shipped'};
  const hold = !!(body && body.hold);
  const reason = String((body && body.reason) || '').trim().slice(0, 200);
  const by = String((body && body.pickerName) || (body && body.pickerId) || '');
  const time = String((body && body.time) || '') || nowStamp_();
  const picked = safeParse(row.pickedJson, {});
  if(hold) picked[PICK_HOLD_KEY] = {at: time, by: by, reason: reason};
  else delete picked[PICK_HOLD_KEY];
  sh.getRange(row._row, colOf(ORDERS_HEADER, 'pickedJson')).setValue(JSON.stringify(picked));

  const o = {
    logTime: time, orderNo: orderNo, sku: '', baseName: '（整張訂單）', location: '', qty: '',
    pickerId: String((body && body.pickerId) || ''), pickerName: String((body && body.pickerName) || ''),
    action: hold ? '緩揀' : '取消緩揀', kind: '整單', result: '',
    differenceDetails: hold ? reason : ''
  };
  pickLogAppend_([PICKLOG_HEADER.map(function(h){ return o[h]; })]);
  return {ok:true, orderNo: orderNo, pickHold: hold ? picked[PICK_HOLD_KEY] : null};
}

// 掃到不屬於這張單的條碼也要留下來。原本只在畫面上閃一下就沒了，
// 於是「這個人今天掃錯幾次」「哪個商品最常被掃錯」完全查不到，
// 而那正是判斷「是不是兩款商品長太像」的線索。
function logPickScanMiss(body){
  const code = String((body && body.code) || '').trim();
  if(!code) return {ok:false, error:'missing code'};
  const o = {
    logTime: String((body && body.time) || '') || nowStamp_(),
    orderNo: String((body && body.orderNo) || ''), sku: code,
    baseName: '（掃到不屬於此' + (body && body.mode === 'batch' ? '批次' : '訂單') + '的條碼）',
    location: '', qty: '', pickerId: String((body && body.pickerId) || ''),
    pickerName: String((body && body.pickerName) || ''),
    action: '掃描不符', kind: '', result: '', differenceDetails: ''
  };
  pickLogAppend_([PICKLOG_HEADER.map(function(h){ return o[h]; })]);
  return {ok:true};
}

// ---------------- 已進物流籃卻還掛在待出貨的訂單，自動結案 ----------------
// 為什麼會有這種訂單：物流籃掃描（來源的統計V2）是舊系統的包貨完成確認。
// 有人用舊流程包完、把訂單號掃進物流籃，貨就跟著出去了，但我們這套系統從頭到尾沒被碰過，
// 狀態就一直停在「待出貨」。實際查過的例子：2608101FY04R1R 在來源的包貨時間是 11:40:23，
// 跟我們記到的物流籃時間一模一樣，但出貨紀錄裡完全沒有這張單。
//
// 不處理的後果比誤判嚴重：那張單會一直留在待出貨清單和揀貨清單裡，
// 揀貨員看到就會再揀一次、再包一次 —— 重複出貨的成本遠高於漏出貨。
// 而且物流籃是實體流程的最後一步，掃進去就代表貨已經離開了，證據夠強。
//
// 只動「待出貨」的：掃描中代表現在有人正在處理（他等一下自己會完成），不能抽掉。
function closeBasketConfirmedPending_(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const col = colOf(ORDERS_HEADER, 'manualClose');
  const hits = rows.filter(function(r){
    return r.status === 'pending'
      && !String(r.manualClose||'').trim()
      && String(r.logisticsConfirmed||'').indexOf('已進') === 0;
  });
  if(!hits.length) return {已結案: 0};

  hits.forEach(function(r){ sh.getRange(r._row, col).setValue('出貨完成'); });
  const logSh = getSheet(SHEET_SYSLOG, SYSLOG_HEADER);
  const start = logSh.getLastRow() + 1;
  const now = nowStamp_();
  logSh.getRange(start, colOf(SYSLOG_HEADER,'logTime'), hits.length, 1).setNumberFormat('@');
  const logRows = hits.map(function(r){
    const o = {
      logTime: now, event: '已進物流籃自動結案', orderNo: r.orderNo, claimedBy: '',
      detail: '訂單已掃進物流籃（' + String(r.logisticsTime||'') + '）＝已包貨出貨，'
        + '但本系統沒有出貨紀錄，代表是用舊流程包的。自動標記為「出貨完成」以免留在待出貨清單裡被重複揀貨。'
        + '如果是誤掃物流籃，把「人工結案」欄清空即可還原。'
    };
    return SYSLOG_HEADER.map(function(h){ return o[h]; });
  });
  logSh.getRange(start, 1, logRows.length, SYSLOG_HEADER.length).setValues(logRows);
  Logger.log('已進物流籃自動結案 ' + hits.length + ' 張');
  return {已結案: hits.length, 訂單號: hits.map(function(r){ return r.orderNo; })};
}

// ---------------- 依訂單日期批次結案（清舊帳用） ----------------
// 用途：待出貨清單裡積了幾天前的老訂單，實際上早就在系統外處理掉了（別的管道出貨、
// 客服取消、調撥後直接寄出沒回頭掃描…），主管要一次把某個日期以前的清掉。
//
// 跟 batchCloseOtherWarehouseOrders_ 一樣，這個動作是「代替人宣告結果」而不是驗證結果，
// 所以每一筆都寫進系統紀錄，事後查得到是哪一次批次、用什麼條件、標了什麼原因。
// 反悔的話把「人工結案」欄清空即可，訂單會自己回到待出貨清單（同步不會覆蓋這一欄）。
//
// 參數 arg：{before:'2026/8/10', reason:'出貨完成', dryRun:true}
//   before  必填，只結案「訂單日期 < 這一天」的（不含當天）
//   reason  必填，必須是「人工結案」下拉選單裡的值，不然試算表驗證會擋掉
//   dryRun  true 時只回傳會被動到哪些訂單，不寫入
// 日期欄存的是「2026/8/6」這種純文字，先轉成 yyyymmdd 數字再比，避免字串比大小
// 把「2026/8/9」排在「2026/8/10」後面（字串比對是逐字元比，'9' > '1'）。
function ymdKey_(s){
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(String(s||'').trim());
  if(!m) return null; // 日期空白或格式不明的一律回 null，由呼叫端決定要不要碰——不猜
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
}
function batchCloseOrdersBefore_(arg){
  const opt = arg || {};
  const cutoff = ymdKey_(opt.before);
  const reason = String(opt.reason||'').trim();
  if(!cutoff) return {ok:false, error:'before 必須是 yyyy/M/d 格式的日期'};
  if(MANUAL_CLOSE_OPTIONS.indexOf(reason) < 0){
    return {ok:false, error:'reason 必須是下拉選單裡的值：' + MANUAL_CLOSE_OPTIONS.join('／')};
  }
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const col = colOf(ORDERS_HEADER, 'manualClose');
  // 只動「待出貨」——掃描中代表現在有人正在處理，結掉會把人家做到一半的工作抽掉；
  // 已出貨的本來就不在清單上。日期空白的也跳過：不知道是哪一天的，不能替它決定。
  const skippedNoDate = [];
  const hits = rows.filter(function(r){
    if(r.status !== 'pending') return false;
    if(String(r.manualClose||'').trim()) return false;
    const k = ymdKey_(r.date);
    if(k === null){ skippedNoDate.push(r.orderNo); return false; }
    return k < cutoff;
  });
  const detailOf = function(r){
    return [r.orderNo, r.date, (r.store||'(未指定)'), (r.routingStatus||'-')].join(' | ');
  };
  if(!hits.length){
    return {ok:true, 已結案:0, 說明:'沒有訂單日期早於 '+opt.before+' 的待出貨訂單', 日期空白未處理:skippedNoDate};
  }
  if(opt.dryRun){
    return {ok:true, dryRun:true, 將結案:hits.length, 原因:reason,
            清單:hits.map(detailOf), 日期空白未處理:skippedNoDate};
  }

  hits.forEach(function(r){ sh.getRange(r._row, col).setValue(reason); });

  const logSh = getSheet(SHEET_SYSLOG, SYSLOG_HEADER);
  const start = logSh.getLastRow() + 1;
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const now = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd HH:mm:ss');
  logSh.getRange(start, colOf(SYSLOG_HEADER,'logTime'), hits.length, 1).setNumberFormat('@');
  const logRows = hits.map(function(r){
    const o = {
      logTime: now, event: '批次人工結案（依日期）', orderNo: r.orderNo, claimedBy: '',
      detail: '訂單日期 ' + r.date + '（出貨地「' + String(r.routingStatus||'') + '」）早於 '
        + opt.before + '，依指示批次標記為「' + reason + '」以清出待出貨清單。'
        + '此標記未經逐筆確認，如發現實際情況不符請以此紀錄回溯；把「人工結案」欄清空即可還原。'
    };
    return SYSLOG_HEADER.map(function(h){ return o[h]; });
  });
  logSh.getRange(start, 1, logRows.length, SYSLOG_HEADER.length).setValues(logRows);

  const byStatus = {};
  hits.forEach(function(r){
    const st = String(r.routingStatus||'').trim() || '(空白)';
    byStatus[st] = (byStatus[st]||0) + 1;
  });
  return {ok:true, 已結案:hits.length, 原因:reason, 依出貨地:byStatus,
          清單:hits.map(detailOf), 日期空白未處理:skippedNoDate};
}

// ---------------- 一次性處理：把積在待出貨清單裡的山物出／中華宅配訂單批次結案 ----------------
// 背景：訂單狀態篩選（文山＋調撥）是後來才加的，篩選只擋新進來的，不會回頭清舊的。
// 所以在那之前匯入的山物出／中華宅配訂單一直留在待出貨清單裡——那些貨不在文山，
// 揀貨員看得到卻永遠找不到，而且會一直累積。
//
// 這個動作等於代替人宣告「這些都已經由對方出掉了」，本身沒有辦法驗證，
// 所以每一筆都寫進「系統紀錄」：之後如果發現哪一張其實沒出，查得到是這次批次標記的、什麼時候做的。
// 只動 山物出／中華宅配 且尚未結案的，文山跟調撥的訂單完全不碰。
// 2026/12/8：中華宅配拿掉了。中華宅配是中華調貨到文山、文山寄出，是本倉要出的單；
// 留著的話每天晚上會把還沒出的中華宅配單直接標「出貨完成」，貨就沒人寄了。
function batchCloseOtherWarehouseOrders_(){
  const targetStatus = {'山物出':1};
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const col = colOf(ORDERS_HEADER, 'manualClose');
  const hits = rows.filter(function(r){
    const st = String(r.routingStatus||'').trim();
    return targetStatus[st] && !String(r.manualClose||'').trim();
  });
  if(!hits.length) return {已結案:0, 說明:'沒有符合條件的訂單'};

  hits.forEach(function(r){ sh.getRange(r._row, col).setValue('出貨完成'); });

  // 整批寫一次系統紀錄，不要每筆各寫一次（38筆各來回一次會很慢）
  const logSh = getSheet(SHEET_SYSLOG, SYSLOG_HEADER);
  const start = logSh.getLastRow() + 1;
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const now = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd HH:mm:ss');
  logSh.getRange(start, colOf(SYSLOG_HEADER,'logTime'), hits.length, 1).setNumberFormat('@');
  const logRows = hits.map(function(r){
    const o = {
      logTime: now, event: '批次人工結案', orderNo: r.orderNo, claimedBy: '',
      detail: '出貨地「' + String(r.routingStatus||'') + '」的訂單積在待出貨清單裡，'
        + '批次標記為「出貨完成」以清出清單。此標記未經逐筆確認，如發現實際未出貨請以此紀錄回溯。'
    };
    return SYSLOG_HEADER.map(function(h){ return o[h]; });
  });
  logSh.getRange(start, 1, logRows.length, SYSLOG_HEADER.length).setValues(logRows);

  const byStatus = {};
  hits.forEach(function(r){
    const st = String(r.routingStatus||'').trim();
    byStatus[st] = (byStatus[st]||0) + 1;
  });
  Logger.log('批次結案 ' + hits.length + ' 張：' + JSON.stringify(byStatus));
  return {已結案: hits.length, 依出貨地: byStatus, 訂單號: hits.map(function(r){ return r.orderNo; })};
}

// ---------------- 揀貨路線：把儲位換算成「走動順序」 ----------------
// 依據倉庫地圖（儲位主檔的「儲位類品(地圖)」分頁）：排的實體排列是
//   L K J I H G F E D C B A   ← 由左到右，不是字母順序，所以不能直接用字串排序
// 每一排有 1~12 座，儲位寫成「M55-3」＝ M排 55座 3層。
//
// 走蛇行（boustrophedon）：第一排由小座號往大走，下一排由大往小走，
// 這樣走完一排就直接接著走下一排，不用再走回起點——這是揀貨路線最基本也最有效的優化。
//
// 實測 7122 個有儲位的品項：非標準格式（「鐵門前」「架上」「前排展示」）只佔 639 項（9%），
// 一律排在最後——它們多半是散裝／展示區，順路最後帶走，而且沒有座標可以排。
//
// 揀貨走動順序（使用者實地確認）：
//   M 前方展售區 → A~L 貨架區（蛇行）→ P/Q/R/T/U → S(二樓)／未建立／描述性位置
// A~L 是貨架編號、實體由右至左排列；走的方向是 A 走到 L。
// 每一排走完接著走下一排時方向相反（蛇行），不用回到起點。
const AISLE_ORDER = ['M','A','B','C','D','E','F','G','H','I','J','K','L'];
// 貨架區走完之後才去的區域，順序照使用者給的
const SECONDARY_AISLE_ORDER = ['P','Q','R','T','U'];
// S 在二樓，跟「未建立」「鐵門前」「架上」這類一起排最後——上樓是另外一趟，順路帶不到

function parseLocation_(loc){
  const s = String(loc||'').trim();
  if(!s) return null;
  // 一個品項可能寫多個儲位（「B09-1、B10-2」），取第一個當作路線依據
  const first = s.split(/[、,，\s]/)[0];
  // 層號是選填的：實際資料裡有「L13牌面」「E10~12」這種寫法，那些一樣是貨架上的位置，
  // 只是沒寫到第幾層。要求一定有層號的話它們會被判成「無法解析」而排到整份清單最後面，
  // 揀貨員走到L區時看不到「L13牌面」，走完整趟才發現還有一件要回頭拿。
  // 沒寫層號的給 99，排在該貨架最後，走到那一格時順手看牌面。
  const m = first.match(/^([A-Za-z])\s*(\d{1,3})(?:\s*[-~～]\s*(\d{1,2}))?/);
  if(!m) return null;
  const aisle = m[1].toUpperCase();
  return {
    aisle: aisle,
    aisleIndex: AISLE_ORDER.indexOf(aisle), // -1 = 不在地圖上
    bay: parseInt(m[2], 10),
    level: m[3] ? parseInt(m[3], 10) : 99
  };
}

// 註：實際揀貨畫面的排序是在 index.html 由前端做的（同一套規則的另一份實作）。
// 這一份目前沒有呼叫端，留著是因為它同時也是「走動順序」這件事的規格書；
// 兩邊的解析規則要一起改，不然哪天後端要用就會跟現場走的路線對不起來。
// 回傳可直接排序的字串鍵。分四層，順序就是人員實際的作業順序：
//   0 = 文山倉走得到的儲位（地圖上的排走蛇行，最後接後半段的M總倉）
//   1 = 位置未確認的排（P/Q/R/S/T/U，依字母集中，至少同一區一次收完）
//   2 = 已確認不在文山倉的地點（目前無，確認後填進 OFFSITE_LOCATIONS）——拿不到，要走調撥
//   3 = 未建立／描述性位置（鐵門前、架上…）——要自己找
function locationSortKey_(loc){
  const pad = n => String(n).padStart(3, '0');
  const p = parseLocation_(loc);
  if(!p) return '2|ZZZ|999|999|' + String(loc||'');
  const i0 = AISLE_ORDER.indexOf(p.aisle);
  if(i0 >= 0){
    // 蛇行：奇數順位的排反向走，座號用 (999 - bay) 讓它由大往小排
    const bay = (i0 % 2 === 1) ? (999 - p.bay) : p.bay;
    return '0|' + pad(i0) + '|' + pad(bay) + '|' + pad(p.level) + '|' + String(loc||'');
  }
  const i1 = SECONDARY_AISLE_ORDER.indexOf(p.aisle);
  if(i1 >= 0) return '1|' + pad(i1) + '|' + pad(p.bay) + '|' + pad(p.level) + '|' + String(loc||'');
  return '2|' + p.aisle + '|' + pad(p.bay) + '|' + pad(p.level) + '|' + String(loc||'');
}

// ---------------- 物流籃確認：讀「統計V2」人員掃上籃的紀錄，回填到我們的訂單分頁 ----------------
// 人員包裝完成後，會在來源試算表的「統計V2」分頁掃訂單號，確認這張已經放進物流籃。
// 那個分頁的結構：第8列是表頭（掃描／時間／賣場／查重／運送方式），第9列開始才是掃描紀錄，
// 上面第1~7列是依賣場×寄送方式的統計摘要，讀的時候要跳過。
// 我們只讀不寫——那份是所有資料的源頭（文山出貨V2/統計/各賣場分頁都從它來），寫入風險太高。
const LOGISTICS_SOURCE_ID = '1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ';
const LOGISTICS_TAB = '統計V2';
const LOGISTICS_FIRST_DATA_ROW = 9;
function readLogisticsScans_(){
  const ss = openSheetMemo_(LOGISTICS_SOURCE_ID);
  const sh = ss.getSheetByName(LOGISTICS_TAB);
  if(!sh) return null; // 讀不到就回傳null，讓呼叫端知道要整個略過，不要當成「大家都沒掃」
  const lastRow = sh.getLastRow();
  if(lastRow < LOGISTICS_FIRST_DATA_ROW) return {};
  const rows = sh.getRange(LOGISTICS_FIRST_DATA_ROW, 1, lastRow - LOGISTICS_FIRST_DATA_ROW + 1, 2)
                 .getDisplayValues(); // 用顯示值，時間欄才會是「上午 11:28:40」這種可讀格式
  const map = {};
  rows.forEach(r=>{
    const no = String(r[0]||'').trim();
    if(!no) return;
    map[no] = String(r[1]||'').trim();
  });
  return map;
}

// 出貨完成時間存的是UTC的ISO字串，要換算成台灣時間再比對日期，
// 不然台灣時間早上8點前完成的出貨，UTC日期還停在前一天，會被誤判成「不是今天出的」。
function isShippedToday_(updatedAt){
  const t = Date.parse(updatedAt);
  if(isNaN(t)) return false;
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  return Utilities.formatDate(new Date(t), tz, 'yyyy-MM-dd')
      === Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
}

// scansIn：呼叫端已經在鎖外讀好物流籃來源就傳進來（null＝讀不到，照樣略過）；
// 沒傳（undefined，例如手動執行，或鎖外那一步出錯）就自己讀。
function syncLogisticsConfirm_(scansIn){
  const scans = scansIn !== undefined ? scansIn : readLogisticsScans_();
  if(scans === null){
    Logger.log('讀不到「'+LOGISTICS_TAB+'」分頁，為安全起見略過物流確認同步');
    return {ok:false, reason:'找不到來源分頁'};
  }
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  if(!rows.length) return {ok:true, 已確認:0};

  const confirmCol = colOf(ORDERS_HEADER,'logisticsConfirmed');
  const timeCol = colOf(ORDERS_HEADER,'logisticsTime');
  const confirmVals = [], timeVals = [];
  let confirmed = 0, waiting = 0, kept = 0;
  rows.forEach(r=>{
    const no = String(r.orderNo||'').trim();
    const hit = scans[no];
    if(hit !== undefined){
      confirmVals.push(['已進物流籃 🟢']);
      timeVals.push([hit]);
      confirmed++;
      return;
    }
    // 來源分頁可能每天清空重來（統計摘要看起來是當日的量）。已經確認過的不要因為
    // 來源清掉了就退回「未進物流籃」——那會讓昨天明明出掉的貨看起來像漏掉的。
    if(String(r.logisticsConfirmed||'').indexOf('已進') === 0){
      confirmVals.push([r.logisticsConfirmed]);
      timeVals.push([r.logisticsTime]);
      kept++;
      return;
    }
    // 只有「今天出貨、卻還沒被掃進物流籃」才提醒。這個「今天」的限制是必要的：
    // 來源的統計V2只留當日的掃描紀錄（筆數大約就是當天的出貨量，不是累積的），
    // 所以前幾天出的貨在這裡一定查不到——但那不代表當時沒掃，只是紀錄已經被清掉了。
    // 不加這個限制的話，會把一大批其實正常出掉的舊訂單標成「未進物流籃」，變成假警報，
    // 真正需要處理的今日漏籃反而被淹沒在裡面。
    if(r.status === 'shipped' && !String(r.manualClose||'').trim() && isShippedToday_(r.updatedAt)){
      confirmVals.push(['未進物流籃 🟠']);
      timeVals.push(['']);
      waiting++;
    } else {
      confirmVals.push(['']);
      timeVals.push(['']);
    }
  });

  sh.getRange(2, confirmCol, confirmVals.length, 1).setValues(confirmVals);
  sh.getRange(2, timeCol, timeVals.length, 1).setNumberFormat('@').setValues(timeVals);
  const result = {已進物流籃: confirmed, 已出貨但未進物流籃: waiting, 沿用先前確認: kept, 來源掃描筆數: Object.keys(scans).length};
  Logger.log('物流確認同步完成：'+JSON.stringify(result));
  return result;
}

// 每小時跑的維護工作合併在這裡，一個觸發器做完兩件事，不用裝兩個。
function hourlySync_(){
  // 包鎖：closeBasketConfirmedPending_ 會寫「訂單」分頁的 manualClose 欄，
  // 跟使用者的 finalizeShipment / claimOrder 撞同一列。見 withScriptLock_ 的說明。
  //
  // 四件事各拿各的鎖，不再一把鎖從頭佔到尾。
  // 量出來的數字（14 天）：141 次佔鎖超過 8 秒、平均 15.6 秒、最久 58.5 秒——
  // 現場「完成出貨」最多等 25 秒，所以這支一慢起來就是直接把人擋到失敗。
  // 這四件事彼此不需要是同一個不可分割的動作（每一件都是自己重讀訂單表再寫），
  // 只需要「各自在寫的時候沒有別人插進來」。拆開之後最長的一次佔用從「四件的總和」
  // 變成「最慢那一件」，而且每件做完都會讓出鎖，排隊中的出貨可以插進來。
  // 順序維持不變：要先更新完物流籃狀態，才知道哪些訂單該結案。
  // 掛在每小時而不是每天19:30，是因為留在清單裡的每一分鐘都可能被人重複揀一次。
  //
  // .219：診斷（.217，11/17–11/20）顯示拆鎖之後白天每小時還剩 native 佔 10–20 秒。
  // native 只讀我們的表、寫的是舊核對表單（現場的動作不會寫那張），不需要擋住任何人，
  // 改成不拿鎖。物流籃那一步則是先在鎖外把外部來源讀進來，鎖裡只剩算＋寫回訂單表。
  let logiScans;
  runLockedSteps_('hourlySync', [
    ['native',    syncNativeOrderSheet_, {noLock:true}],
    ['logisticsRead', function(){ logiScans = readLogisticsScans_(); return {ok: logiScans !== null}; }, {noLock:true}],
    ['logistics', function(){ return syncLogisticsConfirm_(logiScans); }],
    ['closeBasket', closeBasketConfirmedPending_],
    ['notes',     syncSpecialNotes_],
    // 價格異動：讀 ERP 庫存表、寫我們自己的兩張表（別人不會寫），不需要鎖
    ['priceWatch', function(){ return checkPriceChanges_({}); }, {noLock:true}]
  ]);
}

// 排程專用：把一串工作拆成「一件拿一次鎖」，件與件之間讓出鎖。
//
// 排程等鎖可以等久一點（60 秒）：它不像人會站在那邊乾等，而現場的動作每個只佔一兩秒，
// 排程一定排得進去。其中一件拿不到鎖或出錯，記一筆就繼續做下一件——
// 不要因為第一件失敗，後面三件這個小時就全部沒做。
// 回傳每一件的結果，給診斷用。
const BG_STEP_LOCK_WAIT_MS = 60000;
const BG_STEP_YIELD_MS = 1000;
// 第三個元素寫 {noLock:true} 的步驟不拿鎖直接跑：只讀我們的表、寫的是別人的表
// （或只是先把外部資料讀進來），跟現場的寫入沒有搶同一格的問題，不需要擋住任何人。
function runLockedSteps_(prefix, steps){
  const out = [];
  for(let i = 0; i < steps.length; i++){
    const name = steps[i][0], fn = steps[i][1], opt = steps[i][2] || {};
    const t0 = Date.now();
    try{
      const r = opt.noLock ? runUnlockedStep_(prefix + ':' + name, fn)
                           : withScriptLock_(prefix + ':' + name, fn, BG_STEP_LOCK_WAIT_MS);
      out.push({step: name, ok: true, ms: Date.now() - t0, result: r});
    }catch(err){
      out.push({step: name, ok: false, ms: Date.now() - t0, error: String(err && err.message || err)});
      try{ appendSysLog_('排程步驟失敗', '', '', prefix + ':' + name + '　' + String(err && err.message || err)); }
      catch(e2){ /* 記不進去就算了 */ }
    }
    // 讓出鎖之後停一下再搶下一把。不停的話，同一支排程會立刻把鎖搶回去，
    // 排隊中的「完成出貨」根本沒有機會插進來，拆鎖就白拆了。
    // 這一步或下一步不拿鎖，就沒有「搶回去」的問題，不用停。
    const next = steps[i + 1];
    if(next && !opt.noLock && !(next[2] && next[2].noLock)) Utilities.sleep(BG_STEP_YIELD_MS);
  }
  return out;
}

// 不拿鎖的排程步驟。同一個步驟兩支排程剛好同時跑（例如 hourlySync_ 跟 09:15 的
// autoSyncOrders_ 撞在一起）就讓後到的那支跳過——兩支算出來的是同一份東西，
// 做兩次只是白花時間。旗標放快取、5 分鐘自動失效，萬一執行中途被砍也不會永遠卡住。
const BG_UNLOCKED_GUARD_SEC = 300;
function runUnlockedStep_(label, fn){
  const cache = CacheService.getScriptCache();
  const key = 'bgStepRunning:' + label.split(':').pop();
  try{ if(cache.get(key)) return {skipped:true, reason:'另一支排程正在做同一件事'}; }catch(err){}
  try{ cache.put(key, '1', BG_UNLOCKED_GUARD_SEC); }catch(err){}
  try{
    const r = fn();
    try{ SpreadsheetApp.flush(); }catch(err){}
    return r;
  }finally{
    try{ cache.remove(key); }catch(err){}
  }
}

// 唯讀診斷用：看某個分頁的資料列是靜態值還是公式（公式才看得出資料是從哪裡串過來的）。
// arg 格式：'試算表ID|分頁名稱'
function inspectSheetFormulas_(arg){
  const parts = String(arg||'').split('|');
  const ss = openSheetMemo_(parts[0]);
  const sh = ss.getSheetByName(parts[1]);
  if(!sh) return {error:'找不到分頁 '+parts[1]};
  const lastCol = Math.min(sh.getLastColumn(), 40);
  const out = {};
  // 第2列（第一筆資料）跟第3列各看一次，有些表第2列是說明列
  [2,3].forEach(r=>{
    if(sh.getLastRow() < r) return;
    const f = sh.getRange(r, 1, 1, lastCol).getFormulas()[0];
    f.forEach((v, i)=>{
      if(!v) return;
      const key = '第'+r+'列 第'+(i+1)+'欄';
      if(!out[key]) out[key] = String(v).slice(0, 200);
    });
  });
  return Object.keys(out).length ? out : {結論:'這個分頁的資料列是靜態值，沒有公式（由腳本或人工寫入）'};
}

// 唯讀診斷用：列出某個雲端硬碟資料夾裡的檔案；arg = 資料夾ID
function listFolder_(folderId){
  const folder = DriveApp.getFolderById(folderId);
  const files = folder.getFiles();
  const out = [];
  while(files.hasNext() && out.length < 30){
    const f = files.next();
    out.push({名稱: f.getName(), id: f.getId(), 類型: f.getMimeType().split('.').pop()});
  }
  return {資料夾: folder.getName(), 檔案: out};
}

// 唯讀診斷用：找出「含有指定分頁名稱」的試算表（用來反查綁定式腳本掛在哪份表上）。
// arg = 分頁名稱。只掃使用者雲端硬碟裡的試算表，找到就停。
function findSheetOwner_(tabName){
  const files = DriveApp.getFilesByType(MimeType.GOOGLE_SHEETS);
  const hits = [], checked = [];
  let n = 0;
  while(files.hasNext() && n < 60 && hits.length < 3){
    const f = files.next(); n++;
    checked.push(f.getName());
    try{
      const ss = openSheetMemo_(f.getId());
      if(ss.getSheetByName(tabName)) hits.push({名稱: f.getName(), id: f.getId()});
    }catch(e){}
  }
  return {找到: hits, 已檢查數量: n, 檢查過的檔名: checked.slice(0, 30)};
}

// 唯讀診斷用：在雲端硬碟裡找 Apps Script 專案（clasp 的授權範圍只看得到它自己建立的檔案，
// 列不出既有專案；我們這邊有完整 drive 權限所以找得到）。用完可以刪掉。
function findScriptProjects_(keyword){
  const files = DriveApp.getFilesByType('application/vnd.google-apps.script');
  const out = [];
  while(files.hasNext() && out.length < 50){
    const f = files.next();
    const name = f.getName();
    if(keyword && name.indexOf(keyword) < 0) continue;
    out.push({名稱: name, id: f.getId(), 最後修改: Utilities.formatDate(f.getLastUpdated(),
      SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy/MM/dd HH:mm')});
  }
  return out;
}

// 唯讀診斷用：評估「特殊註記」值不值得接進來——看多少訂單真的有註記、內容長什麼樣。
function inspectSpecialNotes_(){
  const ss = openSheetMemo_('1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ');
  const sh = ss.getSheetByName('蝦proV2');
  if(!sh) return {error:'找不到蝦proV2'};
  const lastRow = sh.getLastRow();
  const v = sh.getRange(1, 1, Math.min(lastRow, 400), 16).getValues();
  const iOrder = 5, iStatus = 6, iNote = 10; // F=訂單編號, G=狀態, K=特殊註記
  let withOrder = 0, withNote = 0;
  const samples = [], byStatus = {};
  for(let i = 1; i < v.length; i++){
    const no = String(v[i][iOrder]||'').trim();
    if(!no) continue;
    withOrder++;
    const note = String(v[i][iNote]||'').trim();
    if(!note) continue;
    withNote++;
    const st = String(v[i][iStatus]||'').trim() || '(空白)';
    byStatus[st] = (byStatus[st]||0) + 1;
    if(samples.length < 12) samples.push({訂單: no, 狀態: st, 註記: note.slice(0, 60)});
  }
  return {有訂單編號的列: withOrder, 有特殊註記的列: withNote,
          比例: withOrder ? (withNote/withOrder*100).toFixed(1)+'%' : '-',
          有註記者的訂單狀態分布: byStatus, 範例: samples};
}

// 唯讀診斷用：看「蝦proV2」的過刷欄實際存了什麼值（已過刷 vs 未過刷分別長怎樣）。
function inspectScanTab_(){
  const ss = openSheetMemo_('1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ');
  const sh = ss.getSheetByName('蝦proV2');
  if(!sh) return {error:'找不到蝦proV2'};
  const lastRow = sh.getLastRow();
  const values = sh.getRange(1, 1, Math.min(lastRow, 400), 16).getValues();
  const header = values[0];
  const iOrder = 5, iStatus = 6, iScan = 13; // F=訂單編號(5), G=狀態(6), N=文山過刷(13)
  const dist = {};
  const samples = [];
  let withOrder = 0;
  for(let i = 1; i < values.length; i++){
    const no = String(values[i][iOrder]||'').trim();
    if(!no) continue;
    withOrder++;
    const raw = values[i][iScan];
    const key = raw === '' || raw === null ? '(空白)' : JSON.stringify(String(raw)).slice(0, 40);
    dist[key] = (dist[key]||0) + 1;
    if(samples.length < 8 && String(raw||'').trim() && String(raw).trim() !== '-'){
      samples.push({列: i+1, 訂單: no, 狀態: String(values[i][iStatus]||''), 過刷值: String(raw)});
    }
  }
  return {
    N欄表頭: String(header[iScan]||''),
    有訂單編號的列數: withOrder,
    過刷欄值分布: dist,
    已過刷範例: samples
  };
}

// 唯讀診斷用：列出來源試算表有哪些分頁、各自的表頭跟資料量，用來確認要接哪一個分頁。
// 只讀不寫。確認完之後這個函式可以刪掉。
function inspectSourceSpreadsheet_(ssId){
  const ss = openSheetMemo_(ssId || '1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ');
  return ss.getSheets().map(sh=>{
    const lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
    let header = [];
    if(lastRow >= 1 && lastCol >= 1){
      header = sh.getRange(1, 1, 1, Math.min(lastCol, 20)).getValues()[0].filter(String);
    }
    // A1的公式最能看出這個分頁的資料是自己來的、還是IMPORTRANGE別份試算表過來的
    let a1 = '';
    try{ a1 = String(sh.getRange('A1').getFormula()||''); }catch(e){}
    return {分頁: sh.getName(), gid: sh.getSheetId(), 列數: lastRow, 欄數: lastCol, 表頭: header, A1公式: a1.slice(0, 220)};
  });
}

// 把所有逾時的認領一次放回待出貨。每次同步（自動排程4次＋手動按同步）都會跑一次。
// 手動立即釋放「單一」訂單的認領狀態，不受 STALE_CLAIM_MINUTES 時限限制——
// releaseStaleClaims_ 只處理「久放沒人管」的逾時認領，這支是給「剛剛才誤觸發認領、
// 現在就要馬上放回去」這種情境用（例如測試/誤操作意外呼叫了 claimOrder）。
// 2026-08-17：測試相機掃描訂單號功能時，不小心對正式後端的真實訂單
// 2608126M46EH1T 呼叫到 claimOrder，用這支函式立刻放回去，避免真的包貨人員
// 看到這張訂單顯示「處理中」而困惑。
function releaseOrderClaimNow_(orderNo){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const r = rows.find(function(x){ return x.orderNo === orderNo; });
  if(!r) return {ok:false, error:'找不到訂單 ' + orderNo};
  if(r.status !== 'scanning') return {ok:false, error:'訂單目前狀態是「' + r.status + '」，不是 scanning，不需要釋放'};
  sh.getRange(r._row, colOf(ORDERS_HEADER,'status'), 1, 3).setValues([[statusToText('pending'), '', '']]);
  appendSysLog_('手動立即釋放認領', orderNo, r.claimedBy, '非逾時、人工立即釋放（原認領時間 ' + r.claimedAt + '）');
  return {ok:true, orderNo: orderNo, wasClaimedAt: r.claimedAt, wasClaimedBy: r.claimedBy};
}

function releaseStaleClaims_(){
  // 包鎖：會改寫「訂單」分頁的狀態／認領欄。
  // 注意它也被 mergeOrders 內部呼叫——那時鎖已經在手上，靠 withScriptLock_ 的
  // 可重入守衛直接跑完，不會自己卡死自己。
  //
  // 先看再鎖。量出來的數字（diagnoseLockHolds，14 天）：這支每 15 分鐘跑一次，
  // 其中 322 次佔鎖超過 8 秒、平均 11 秒——而它絕大多數時候「什麼都沒釋放」。
  // 那 11 秒花在整張讀訂單表（24 欄，其中 itemsJson 是大 JSON），只為了確認沒事可做。
  // 改成先不拿鎖、只讀狀態那三欄看有沒有逾時的認領；沒有就直接結束，連鎖都不碰。
  // 真的有才進鎖，進鎖後照原本的邏輯整張重讀再判斷一次（預檢只是門票，不是依據，
  // 所以預檢跟進鎖之間就算有人動了資料也不會寫錯）。
  if(_scriptLockHeld_) return releaseStaleClaimsLocked_();   // mergeOrders 在鎖裡呼叫的，照舊
  if(!hasStaleClaimCandidate_()) return 0;
  return withScriptLock_('releaseStaleClaims_', releaseStaleClaimsLocked_);
}

// 不拿鎖的預檢：只讀 status / claimedBy / claimedAt 三欄（相鄰），不碰 itemsJson。
// 判斷條件必須跟 releaseStaleClaimsLocked_ 一模一樣——寧可多報（進鎖後會再確認），
// 絕對不能漏報（漏報等於逾時的認領永遠沒人釋放）。讀失敗一律當「有」，交給鎖內處理。
function hasStaleClaimCandidate_(){
  try{
    const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
    const last = sh.getLastRow();
    if(last < 2) return false;
    const sCol = colOf(ORDERS_HEADER, 'status');
    if(colOf(ORDERS_HEADER, 'claimedAt') !== sCol + 2) return true;   // 欄位順序被改過就不走捷徑
    const vals = sh.getRange(2, sCol, last - 1, 3).getValues();
    for(let i = 0; i < vals.length; i++){
      if(textToStatus(vals[i][0]) !== 'scanning') continue;
      if(isStaleClaim_(vals[i][2])) return true;
    }
    return false;
  }catch(err){
    return true;
  }
}

function releaseStaleClaimsLocked_(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  let released = 0;
  rows.forEach(r=>{
    if(r.status !== 'scanning') return;
    if(!isStaleClaim_(r.claimedAt)) return;
    const mins = Math.round((Date.now() - Date.parse(r.claimedAt)) / 60000);
    sh.getRange(r._row, colOf(ORDERS_HEADER,'status'), 1, 3).setValues([[statusToText('pending'), '', '']]);
    appendSysLog_('認領逾時自動釋放', r.orderNo, r.claimedBy,
      '認領後 '+(isNaN(Date.parse(r.claimedAt)) ? '（認領時間異常）' : mins+' 分鐘')
      +'未完成出貨，已自動放回待出貨清單（時限'+STALE_CLAIM_MINUTES+'分鐘）');
    released++;
  });
  if(released) Logger.log('認領逾時自動釋放：'+released+' 張訂單已放回待出貨清單。');
  return released;
}

// 驗證用：自己建一張「遠早於時限就被認領、之後就沒動作」的測試訂單，跑一次自動釋放看結果對不對，
// 跑完把測試訂單刪掉。用測試資料驗證才不用去動真實訂單，也不用把時限改成0（那樣在正式環境很危險，
// 真的有人員正在掃描的話會被立刻釋放掉）。確認功能正常之後這個函式可以刪掉。
function testStaleClaimRelease_(){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const orderNo = 'TEST-STALE-' + Date.now();
  // 用時限的4倍當測試時間點，時限之後再調整也不用回頭改這裡
  const staleAt = new Date(Date.now() - STALE_CLAIM_MINUTES * 4 * 60 * 1000).toISOString();
  const rowObj = {
    orderNo: orderNo, store: '測試', date: '2026/8/7',
    itemsJson: JSON.stringify([{sku:'TEST-SKU', name:'測試品項', baseName:'測試品項', spec:'', qty:1}]),
    skuSummary: 'TEST-SKU', nameSummary: '測試品項',
    status: statusToText('scanning'), claimedBy: 'TEST01', claimedAt: staleAt,
    updatedAt: staleAt, shipMethod: '', routingStatus: '文山', manualClose: ''
  };
  const testRow = sh.getLastRow() + 1;
  sh.getRange(testRow, 1, 1, ORDERS_HEADER.length).setValues([ORDERS_HEADER.map(h=>rowObj[h])]);

  const before = readOrderRows().find(r=>r.orderNo === orderNo);
  const released = releaseStaleClaims_();
  const after = readOrderRows().find(r=>r.orderNo === orderNo);

  const result = {
    測試訂單: orderNo,
    認領時間: staleAt,
    時限分鐘: STALE_CLAIM_MINUTES,
    釋放前狀態: before ? before.status : '(找不到)',
    釋放前認領人: before ? before.claimedBy : '',
    這次釋放張數: released,
    釋放後狀態: after ? after.status : '(找不到)',
    釋放後認領人: after ? (after.claimedBy || '(已清空)') : '',
    判定: (before && before.status === 'scanning' && after && after.status === 'pending' && !after.claimedBy)
      ? '通過：逾時認領已正確放回待出貨並清掉認領人' : '不符預期，請檢查'
  };
  // 不管上面結果如何都要把測試訂單刪掉，不要留在正式的待出貨清單裡
  const cleanupRow = readOrderRows().find(r=>r.orderNo === orderNo);
  if(cleanupRow) sh.deleteRow(cleanupRow._row);
  result.測試訂單已刪除 = !readOrderRows().some(r=>r.orderNo === orderNo);
  return result;
}

// ---------------- 認領訂單（避免兩人同時掃同一張） ----------------
function claimOrder(orderNo, staffId, staffName){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  let row = findOrderRow_(sh, orderNo);   // 只讀這一列，不整張讀
  if(!row) return {ok:false, reason:'not_found'};
  row = healOrderRowIfNeeded_(sh, row);
  if(row.status === 'shipped') return {ok:false, reason:'already_shipped'};
  // 已經人工結案的訂單（別的門市/倉庫出掉、缺貨取消、整張取消）不給認領，
  // 就算人員手上的清單還沒更新、直接掃到這張訂單的條碼也會被擋下來。
  const manualClose = String(row.manualClose||'').trim();
  if(manualClose) return {ok:false, reason:'manually_closed', manualClose: manualClose};
  if(row.status === 'scanning' && row.claimedBy && row.claimedBy !== staffId){
    // 認領超過時限就讓後面這個人直接接手，不用等排程同步才釋放——現場遇到「掃不動、說被某某人
    // 認領了」的當下就能自己解決，這是最需要即時處理的時機點。
    if(!isStaleClaim_(row.claimedAt)){
      return {ok:false, reason:'claimed_by_other', claimedBy: row.claimedBy};
    }
    appendSysLog_('認領逾時被接手', orderNo, row.claimedBy,
      '原認領人未完成出貨（超過'+STALE_CLAIM_MINUTES+'分鐘），改由「'+(staffId||'?')+'」接手掃描');
  }
  const now = new Date().toISOString();
  // 同一人重新叫出同一張還在掃描中的訂單（例如中途切到別的畫面又回來），
  // 開始時間要延續原本第一次認領的時間，不要每次重新叫出來就往後跳
  const claimedAt = (row.status === 'scanning' && row.claimedBy === staffId && row.claimedAt) ? row.claimedAt : now;
  sh.getRange(row._row, colOf(ORDERS_HEADER,'status'), 1, 4).setValues([[statusToText('scanning'), staffId||'', claimedAt, now]]);
  return {ok:true, order: {orderNo: row.orderNo, store: row.store, date: cellToText(row.date), items: safeParse(row.itemsJson, []), shipMethod: row.shipMethod||'', routingStatus: row.routingStatus||'', claimedAt}};
}

function releaseOrder(orderNo){
  const sh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  let row = findOrderRow_(sh, orderNo);   // 只讀這一列，不整張讀
  if(!row) return {ok:false, reason:'not_found'};
  row = healOrderRowIfNeeded_(sh, row);
  if(row.status === 'shipped') return {ok:true}; // 已出貨就不用管了
  sh.getRange(row._row, colOf(ORDERS_HEADER,'status'), 1, 3).setValues([[statusToText('pending'), '', '']]);
  return {ok:true};
}

// ---------------- 紀錄分頁「新的在最上面」（2026-12-10 使用者要求） ----------------
// 揀貨紀錄、出貨紀錄原本一律往下接，最新的在最底下，要一直捲到最後才看得到剛剛那筆。
// 改成新資料插在表頭下面（第 2 列），舊的往下推。
// 只改寫入是不夠的，切換前要先做好三件事，不然會壞得很安靜：
//   1. 儀表板公式原本寫 '揀貨紀錄'!$A$2:$A —— 在第 2 列插入時試算表會自動把它改成 $A$3:$A，
//      剛寫進去的那筆就永遠算不到。改成整欄 $A:$A（表頭那一列本來就不會符合條件）。
//   2. 出貨紀錄的顏色規則改從第 1 列框起（見 setupLogSheetColors）。
//   3. 既有資料依時間排成新到舊（出貨紀錄同一次出貨的幾列品項維持原本先後，整組一起搬）。
// 1、2 在舊的「往下接」也一樣能用，所以先做；3 跟開關在同一把鎖裡一起做，
// 開關打開之前一律照舊往下接，不會出現一半新的在上、一半新的在下。
// 舊系統回寫紀錄是「一個訂單＋品號一列」的對照表，不是流水帳：每次寫完整張依更新時間重排（見 legacyWriteLedger_）。
// 價格異動紀錄本來就是一天一個區塊、最新的一天在最上面（見 writePriceLogDay_）。
const LOG_NEWEST_TOP_PROP = 'logNewestTopV1';
// V1 部署出去的那一版切換是「倒過來」，遇到被手動排序過的揀貨紀錄會亂掉；V2 改成依時間排序。
// 排程看 V2：沒做過就（再）排一次——不管 V1 有沒有跑過、跑成什麼樣子，排完都對。
const LOG_NEWEST_TOP_SORT_PROP = 'logNewestTopSortV2';
let _logNewestTop_ = null;
function logNewestTop_(){
  if(_logNewestTop_ === null){
    try{ _logNewestTop_ = PropertiesService.getScriptProperties().getProperty(LOG_NEWEST_TOP_PROP) === '1'; }
    catch(err){ _logNewestTop_ = false; }
  }
  return _logNewestTop_;
}

// 寫一批紀錄列。rows 照事件本身的先後（同一次出貨的品項 1、2、3），整批一起放到最上面。
// textCols：要先鎖成純文字的欄（1 起算），日期字串才不會被自動轉成日期。
// 呼叫端都在寫入鎖裡（doPost 的動作都要鎖），不會兩個人同時插在第 2 列互相蓋掉。
function logWriteRows_(sh, rows, textCols){
  if(!rows || !rows.length) return 0;
  const n = rows.length, w = rows[0].length;
  let start;
  if(logNewestTop_()){
    start = 2;
    sh.insertRowsBefore(2, n);
    // 插在表頭正下方的列會沿用表頭的格式（粗體、底色），清成一般格式。條件式格式規則不受影響。
    sh.getRange(2, 1, n, w).clearFormat();
  } else {
    start = sh.getLastRow() + 1;
  }
  (textCols || []).forEach(function(c){ sh.getRange(start, c, n, 1).setNumberFormat('@'); });
  sh.getRange(start, 1, n, w).setValues(rows);
  return start;
}

// ---------------- 紀錄先排隊、排程一次寫（2026-12-24） ----------------
// 12/24 早上 10:01～10:26：每一次「揀貨送出」「揀貨完成」都在全域鎖裡佔 8～33 秒，
// 分段計時顯示大部分花在「寫揀貨紀錄」：1～12 筆要 4～19 秒（12/17～12/21 同樣的事約 1 秒）。
// 揀貨紀錄 8,300 多列、每次插在第 2 列要整張往下推，儀表板「本日揀貨品質」又是整欄公式，
// 寫一次就要重算一次。大家在鎖後面排隊 15～24 秒 → 前端「系統忙線」。
// 揀貨紀錄是事後查帳用的，現場畫面不讀它（已揀狀態在訂單表），晚幾分鐘出現沒關係。
// 所以：請求只把列丟進佇列，5 分鐘一次的排程一次寫完（一次插入，不是每批插一次）。
// 佇列放 Script Properties（不會被清掉；快取可能被系統提早清掉，查帳用的紀錄不能掉）。
// 每批用一個不重複的 key，不用讀-改-寫，所以不用鎖。一格上限 9KB，大批次切開。
const LOGQ_PREFIX = 'logq_';
let _logqSeq_ = 0;
let _logqRun_ = '';   // 這次執行固定一個：同一毫秒排進去的幾批，靠後面的序號維持先後
function logQueuePush_(kind, rows){
  if(!rows || !rows.length) return true;
  try{
    const chunks = [];
    let cur = [], size = 2;
    rows.forEach(function(r){
      const s = JSON.stringify(r).length + 1;
      if(cur.length && size + s > 8000){ chunks.push(cur); cur = []; size = 2; }
      cur.push(r); size += s;
    });
    if(cur.length) chunks.push(cur);
    const stamp = String(Date.now());
    if(!_logqRun_) _logqRun_ = Math.random().toString(36).slice(2, 8);
    const rnd = _logqRun_;
    const obj = {};
    chunks.forEach(function(c){
      obj[LOGQ_PREFIX + kind + '_' + stamp + '_' + rnd + '_' + ('00000' + (++_logqSeq_)).slice(-5)] = JSON.stringify(c);
    });
    PropertiesService.getScriptProperties().setProperties(obj);
    return true;
  }catch(err){ return false; }
}
// 照排進去的先後（key 開頭是毫秒時間）讀回來
function logQueueRead_(kind, all){
  all = all || PropertiesService.getScriptProperties().getProperties();
  const pre = LOGQ_PREFIX + kind + '_';
  const keys = Object.keys(all).filter(function(k){ return k.indexOf(pre) === 0; }).sort();
  const rows = [];
  keys.forEach(function(k){ try{ Array.prototype.push.apply(rows, JSON.parse(all[k])); }catch(e){} });
  return {keys: keys, rows: rows};
}
// 揀貨紀錄：vals 照事件先後（舊→新），每列照 PICKLOG_HEADER。排不進佇列才當場寫（呼叫端都在寫入鎖裡）。
function pickLogAppend_(vals){
  if(!vals || !vals.length) return;
  if(logQueuePush_('pick', vals)) return;
  pickLogWriteRows_(vals);
}
function pickLogWriteRows_(vals){
  const clean = vals.map(function(v){
    return PICKLOG_HEADER.map(function(h, i){ return (v[i] === undefined || v[i] === null) ? '' : v[i]; });
  });
  // 新的在最上面時，依「發生時間」排成新到舊再寫（2026-12-24 封存後檢查：同一分鐘裡有前後差 1～3 秒的列順序反了——
  // 各台揀貨是攢幾件才送，佇列是照「送到的先後」，不是照揀的時間）。同一秒的照送到先後，認不出時間的排在這批最後。
  // 數量欄也要先鎖成文字：部分揀寫的是「2/3」，不鎖的話試算表會把它當成 2 月 3 日轉成日期，
  // 日期格式再被下面的列沿用，連數量 1 都顯示成日期（12/24 檢查：5,640 列的數量是日期格式）。
  const top = logNewestTop_();
  logWriteRows_(getSheet(SHEET_PICKLOG, PICKLOG_HEADER), top ? logSortRows_(clean, colOf(PICKLOG_HEADER, 'logTime') - 1, null) : clean,
                [colOf(PICKLOG_HEADER, 'logTime'), colOf(PICKLOG_HEADER, 'qty')]);
}
// 佇列寫進分頁。先把拿到的 key 刪掉（別的執行就不會重複寫），寫失敗再放回佇列。
// 揀貨紀錄只有這裡會寫（請求都改排隊），不用跟揀貨出貨搶全域鎖；系統紀錄別的地方也在寫，要在鎖裡。
function logQueueFlush_(){
  const cache = CacheService.getScriptCache();
  if(cache.get('logqFlushBusyV1')) return {busy: true};
  cache.put('logqFlushBusyV1', '1', 300);
  const out = {pick: 0, net: 0};
  try{
    const props = PropertiesService.getScriptProperties();
    const all = props.getProperties();
    const take = function(kind){
      const q = logQueueRead_(kind, all);
      q.keys.forEach(function(k){ try{ props.deleteProperty(k); }catch(e){} });
      return q.rows;
    };
    const pick = take('pick');
    if(pick.length){
      try{ pickLogWriteRows_(pick); out.pick = pick.length; }
      catch(err){ logQueuePush_('pick', pick); throw err; }
    }
    const net = take('net');
    if(net.length){
      try{ withScriptLock_('logQueueFlush_', function(){ sysLogWriteRows_(net); }, 20000); out.net = net.length; }
      catch(err){ logQueuePush_('net', net); throw err; }
    }
  } finally {
    cache.remove('logqFlushBusyV1');
  }
  return out;
}
function logQueueFlushScheduled_(){
  try{ logQueueFlush_(); }catch(err){ /* 寫失敗：已放回佇列，下一輪再寫 */ }
}

// ---------------- 揀貨紀錄只留最近幾天，舊的搬到封存分頁（2026-12-24 使用者要求） ----------------
// 揀貨紀錄從來不清，12/24 已經 8,300 多列、每天多 300～1,000 列；表越大，插入、儀表板整欄公式越慢。
// 每晚備份完（backupAndClearShippingLogLocked_，在全域鎖裡）把超過 PICKLOG_KEEP_DAYS 天的搬到「揀貨紀錄封存」。
// 會讀揀貨紀錄的地方都只看近期：揀貨完成數取消次數（揀貨中的單）、本日統計、儀表板本日揀貨品質。
// 揀貨中的單超過 7 天還沒完成很少見；真的遇到，只是「過程有修正」少算封存那幾筆，不影響出貨。
// 封存分頁一樣新的在最上面；一晚插一次，晚上沒人在等。
// 跟佇列寫入共用「寫入中」標記：搬的時候要整張改寫，同時有人插列會錯位。
const PICKLOG_KEEP_DAYS = 7;
const SHEET_PICKLOG_ARCHIVE = '揀貨紀錄封存';
const PICKLOG_ARCHIVE_BACKUP_PROP = 'pickLogArchiveBackedUpV1';
// 讀回來的數量欄：被誤轉成日期的轉回來。1900 年以前＝原本是數字（1 → 1899/12/31）；
// 其他＝原本是「已揀/應揀」被當成月/日（2/3 → 2 月 3 日）。
function pickLogFixQty_(v){
  if(Object.prototype.toString.call(v) !== '[object Date]' || isNaN(v.getTime())) return v;
  if(v.getFullYear() < 1901) return Math.round((v.getTime() - new Date(1899, 11, 30).getTime()) / 86400000);
  return (v.getMonth() + 1) + '/' + v.getDate();
}
function pickLogArchive_(backupSs, now){
  const cache = CacheService.getScriptCache();
  if(cache.get('logqFlushBusyV1')) return {busy: true};
  cache.put('logqFlushBusyV1', '1', 600);
  try{
    const sh = getSheet(SHEET_PICKLOG, PICKLOG_HEADER);
    const last = sh.getLastRow();
    const w = PICKLOG_HEADER.length;
    const tCol = colOf(PICKLOG_HEADER, 'logTime') - 1, qCol = colOf(PICKLOG_HEADER, 'qty');
    const d0 = now || new Date();
    const cutoff = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() - PICKLOG_KEEP_DAYS);
    const keep = [], old = [];
    if(last >= 2){
      sh.getRange(2, 1, last - 1, w).getValues().forEach(function(v){
        if(!v.some(function(x){ return String(x == null ? '' : x).trim() !== ''; })) return;   // 空白列丟掉
        v[qCol - 1] = pickLogFixQty_(v[qCol - 1]);
        v[tCol] = cellToText(v[tCol], true);   // 早期沒鎖文字的時間讀回來是日期，轉回文字再寫（欄位會鎖成文字）
        const d = parseTwDateTime_(v[tCol]);
        (d && d < cutoff ? old : keep).push(v);   // 認不出時間的留著，不亂搬
      });
    }
    const out = {moved: old.length, kept: keep.length};
    if(old.length){
      // 先寫封存、再改原表：中途失敗頂多封存多一份，原表不會少
      const ar = getSheet(SHEET_PICKLOG_ARCHIVE, PICKLOG_HEADER);
      const rows = logSortRows_(old, tCol, null);   // 新到舊
      if(logNewestTop_()){
        ar.insertRowsBefore(2, rows.length);
        ar.getRange(2, 1, rows.length, w).clearFormat();
        ar.getRange(2, tCol + 1, rows.length, 1).setNumberFormat('@');
        ar.getRange(2, qCol, rows.length, 1).setNumberFormat('@');
        ar.getRange(2, 1, rows.length, w).setValues(rows);
      } else {
        const s = ar.getLastRow() + 1;
        ar.getRange(s, tCol + 1, rows.length, 1).setNumberFormat('@');
        ar.getRange(s, qCol, rows.length, 1).setNumberFormat('@');
        ar.getRange(s, 1, rows.length, w).setValues(rows.slice().reverse());
      }
    }
    // 原表改寫成只剩近期的，多出來的列整列刪掉——只清內容的話格子還在，插入照樣慢。
    // 新的在最上面時順便依時間重排一次（佇列寫入是一批一批排的，批次交界可能差幾秒）
    if(logNewestTop_() && keep.length){
      const sorted = logSortRows_(keep, tCol, null);
      keep.length = 0; Array.prototype.push.apply(keep, sorted);
    }
    if(keep.length){
      sh.getRange(2, tCol + 1, keep.length, 1).setNumberFormat('@');
      sh.getRange(2, qCol, keep.length, 1).setNumberFormat('@');   // 順便把數量欄的日期格式修掉
      sh.getRange(2, 1, keep.length, w).setValues(keep);
    }
    const lastUsed = 1 + keep.length;
    let maxRows = sh.getMaxRows();
    if(maxRows > lastUsed + 1){
      sh.deleteRows(lastUsed + 2, maxRows - lastUsed - 1);   // 留一列空白（凍結列以外不能全刪光）
      maxRows = lastUsed + 1;
    }
    if(maxRows > lastUsed) sh.getRange(lastUsed + 1, 1, maxRows - lastUsed, w).clearContent();
    // 第一次搬：封存分頁整份放進今晚的備份檔一次（12/10～12/24 那段，每晚的累加式備份抓錯列，見 backupAuditSheets_）
    if(backupSs && old.length && PropertiesService.getScriptProperties().getProperty(PICKLOG_ARCHIVE_BACKUP_PROP) !== '1'){
      backupFullSheetInto_(backupSs, SHEET_PICKLOG_ARCHIVE, PICKLOG_HEADER);
      PropertiesService.getScriptProperties().setProperty(PICKLOG_ARCHIVE_BACKUP_PROP, '1');
      out.archiveBackedUp = true;
    }
    return out;
  } finally {
    cache.remove('logqFlushBusyV1');
  }
}

// 依時間排成新到舊（2026-12-10 改：原本是單純倒過來，但實際的揀貨紀錄早就被人手動排序過一次——
// 第 2～2400 列是新到舊、之後今天的又照舊往下接，倒過來反而亂掉）。排序跟原本順序無關、重跑也一樣，
// 所以這支可以放心多跑幾次。
//   timeCol：時間欄（0 起算）；keyFn 有給：相鄰而且 key 一樣的列整組一起搬（同一次出貨的品項），組內順序不動。
//   同一秒的：原本在下面的放上面（往下接的寫法裡，下面的是後來寫的）。認不出時間的放最後、照原本順序。
//   整列空白的拿掉（排在最後＝清掉）。
function logSortRows_(values, timeCol, keyFn){
  const runs = [];
  values.forEach(function(v, i){
    if(!v.some(function(x){ return String(x == null ? '' : x).trim() !== ''; })) return;
    const k = keyFn ? keyFn(v) : null;
    const last = runs[runs.length - 1];
    if(keyFn && last && last.k === k && last.end === i - 1){ last.rows.push(v); last.end = i; return; }
    const d = parseTwDateTime_(cellToText(v[timeCol], true));
    runs.push({k: k, rows: [v], i: i, end: i, t: d ? d.getTime() : null});
  });
  runs.sort(function(a, b){
    if(a.t === null || b.t === null){
      if(a.t === null && b.t === null) return a.i - b.i;
      return a.t === null ? 1 : -1;
    }
    return (b.t - a.t) || (b.i - a.i);
  });
  const out = [];
  runs.forEach(function(r){ Array.prototype.push.apply(out, r.rows); });
  return out;
}
function logSortSheet_(sh, timeCol, keyFn){
  const last = sh.getLastRow();
  if(last < 2) return 0;
  const w = sh.getLastColumn();
  const rng = sh.getRange(2, 1, last - 1, w);
  const vals = rng.getValues();
  const out = logSortRows_(vals, timeCol, keyFn);
  if(out.length) sh.getRange(2, 1, out.length, w).setValues(out);
  if(out.length < vals.length) sh.getRange(2 + out.length, 1, vals.length - out.length, w).clearContent();   // 空白列被排到最後
  return out.length;
}

// 切換成「新的在最上面」。只做一次（做過就直接回）。
// 排程（每 15 分鐘的 releaseStaleClaims_）會自己呼叫；選單「出貨系統 → 紀錄改成新的在最上面」可以馬上做。
function logNewestTopMigrate_(force){
  const props = PropertiesService.getScriptProperties();
  if(!force && props.getProperty(LOG_NEWEST_TOP_SORT_PROP) === '1'){ _logNewestTop_ = true; return {ok:true, already:true}; }
  // 1、2：不碰紀錄資料，不用拿鎖（儀表板重建要好幾秒，不能讓包貨的人等）
  setupDashboardSheet_();
  setupLogSheetColors();
  // 3 ＋ 開關：一起在鎖裡
  return withScriptLock_('logNewestTopMigrate_', function(){
    if(!force && props.getProperty(LOG_NEWEST_TOP_SORT_PROP) === '1'){ _logNewestTop_ = true; return {ok:true, already:true}; }
    const oc = colOf(LOG_HEADER, 'orderNo') - 1, tc = colOf(LOG_HEADER, 'time') - 1;
    const nShip = logSortSheet_(getSheet(SHEET_LOG, LOG_HEADER), tc, function(v){ return String(v[oc]) + '||' + String(v[tc]); });
    const nPick = logSortSheet_(getSheet(SHEET_PICKLOG, PICKLOG_HEADER), colOf(PICKLOG_HEADER, 'logTime') - 1, null);
    let nLedger = 0;
    try{ const led = legacyReadLedger_(); legacyWriteLedger_(led, {}, true); nLedger = Object.keys(led.map).length; }catch(err){}
    props.setProperty(LOG_NEWEST_TOP_PROP, '1');
    props.setProperty(LOG_NEWEST_TOP_SORT_PROP, '1');
    _logNewestTop_ = true;
    const res = {ok:true, 出貨紀錄: nShip, 揀貨紀錄: nPick, 舊系統回寫紀錄: nLedger};
    try{ appendSysLog_('紀錄改成新的在最上面', '', '', JSON.stringify(res)); }catch(e){}
    return res;
  }, 60000);
}
function logNewestTopScheduled_(){
  try{
    if(PropertiesService.getScriptProperties().getProperty(LOG_NEWEST_TOP_SORT_PROP) === '1') return;
    logNewestTopMigrate_();
  }catch(err){ try{ appendSysLog_('紀錄改成新的在最上面失敗', '', '', String(err)); }catch(e){} }
}
function menuLogNewestTop(){
  const ui = SpreadsheetApp.getUi();
  try{
    // 選單一律重排（排序重跑結果一樣，有人手動排過、插過列也能用它整理回來）
    const r = logNewestTopMigrate_(true);
    ui.alert('完成：出貨紀錄 ' + r.出貨紀錄 + ' 列、揀貨紀錄 ' + r.揀貨紀錄 + ' 列已依時間排成新的在最上面，之後新資料都會放在第 2 列。\n儀表板公式與出貨紀錄顏色規則也一起更新了。');
  }catch(err){ ui.alert('失敗：' + err); }
}

// ---------------- 完成出貨：標記已出貨＋寫入紀錄 ----------------
// 出貨紀錄裡是否已經有這一筆（同訂單號＋同完成時間）。只讀訂單號、完成時間兩欄。
function isLoggedShipment_(entry){
  try{
    const sh = getSheet(SHEET_LOG, LOG_HEADER);
    const last = sh.getLastRow();
    if(last < 2) return false;
    const oc = colOf(LOG_HEADER, 'orderNo'), tc = colOf(LOG_HEADER, 'time');
    const lo = Math.min(oc, tc), w = Math.abs(tc - oc) + 1;
    const vals = sh.getRange(2, lo, last - 1, w).getValues();
    const no = String(entry.orderNo||'').trim(), t = String(entry.time||'').trim();
    for(let i = 0; i < vals.length; i++){
      if(String(vals[i][oc - lo]||'').trim() === no && String(vals[i][tc - lo]||'').trim() === t) return true;
    }
  }catch(err){ /* 查不到就照原本的行為寫 */ }
  return false;
}

function finalizeShipment(entry){
  if(!entry || !entry.orderNo) return {ok:false, error:'missing orderNo'};
  // 分段計時。量出來「完成出貨」自己偶爾會佔鎖到 138 秒（14 天 5 次、平均 52.7 秒），
  // 它一卡住，其他包貨的人全部等不到鎖。但它只做三件事：找列、寫訂單那一列、寫出貨紀錄——
  // 哪一段會花兩分鐘，從程式看不出來，只能等它下次發生時把三段時間留下來。
  const _t0 = Date.now();
  let _tFind = 0, _tOrder = 0;
  const ordersSh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  // 只讀需要的那一列（見 findOrderRow_）。原本是 readOrderRows() 整張讀，
  // 這是「完成出貨」按下去之後人員實際在等的那幾秒裡最大的一塊。
  let row = findOrderRow_(ordersSh, entry.orderNo);
  _tFind = Date.now() - _t0;
  if(row){
    row = healOrderRowIfNeeded_(ordersSh, row);
    // 防呆：這張訂單已經出貨過了就不要再記錄第二次（例如兩台裝置都認領到同一張訂單、
    // 或使用者不小心點了兩次完成出貨）。找不到這張訂單（row為null，理論上不該發生）維持原行為照樣記錄。
    if(row.status === 'shipped'){
      // 「完成出貨：先過、後送」之後，前端會在背景自動重送。第一次其實已經寫進去、
      // 只是回應在路上丟了（逾時、斷線），重送就會走到這裡——那不是別人出的，
      // 是同一次出貨。用「出貨完成時間」核對：那是按下完成出貨的那台裝置產生的、
      // 精確到秒，上面寫進訂單的 shipDoneAt 就是它。對得上就當成功，不要報衝突。
      if(entry.time && String(row.shipDoneAt||'').trim() === String(entry.time).trim()){
        return {ok:true, duplicate:true};
      }
      // 真的是別人（或別台裝置）出的。把對方的完成時間帶回去，前端的警示才講得清楚。
      return {ok:false, reason:'already_shipped', shippedAt: String(row.shipDoneAt||'')};
    }
    // 這張訂單如果在「訂單修改」分頁被人工調整過，把調整內容一起寫進出貨紀錄的差異明細。
    // 不寫的話，事後看紀錄只會看到「完成 🟢、無差異」，完全看不出實際出的東西跟原訂單不一樣，
    // 客訴回頭查的時候會查不到為什麼少一件。APP端不知道有這回事，所以只能在這裡補。
    entry.amendSummary = amendSummary_(row.itemsOverrideJson);
    const now = new Date().toISOString();
    ordersSh.getRange(row._row, colOf(ORDERS_HEADER,'status'), 1, 4).setValues([[statusToText('shipped'), '', '', now]]);
    // 出貨的起訖時間也寫回訂單。出貨紀錄每晚20:00清空，只留在那裡的話
    // 隔天就再也算不出「這張掃了多久」，而那是要進 KPI 的。
    const ssCol = colOf(ORDERS_HEADER, 'shipStartAt');
    ordersSh.getRange(row._row, ssCol, 1, 2).setNumberFormat('@');
    ordersSh.getRange(row._row, ssCol, 1, 2)
      .setValues([[String(entry.startTime||''), String(entry.time||'')]]);
    // 這裡 flush 不會多花時間：下面 appendLogRow 一開始就要讀「出貨紀錄」的最後一列，
    // 那個讀取本來就會逼著前面的寫入先送出去。明講出來只是為了讓「寫訂單」這段的時間量得準。
    _tOrder = Date.now();
    SpreadsheetApp.flush();
    _tOrder = Date.now() - _tOrder;
  }
  const _tLog0 = Date.now();
  // 找不到這張訂單時（理論上不該發生）原本也照樣寫出貨紀錄，那一條路沒有「已出貨」
  // 這道防線，背景重送會把同一筆寫兩次。先看出貨紀錄裡有沒有同一張單、同一個完成時間的。
  // 出貨紀錄每晚清空，所以這裡讀的量很小。
  if(!row && isLoggedShipment_(entry)) return {ok:true, duplicate:true};
  appendLogRow(entry);
  _lockNote_ = '找列 ' + _tFind + 'ms／寫訂單 ' + _tOrder + 'ms／寫出貨紀錄 ' + (Date.now() - _tLog0)
             + 'ms（其餘是最後送出的時間）';
  return {ok:true};
}

// 對照原生系統「訂單」追蹤表的「核對狀態」欄位概念（待核對／完成／錯誤：商品不符／錯誤：少N件），
// 用我們自己資料算出對應狀態，現在直接併入「核對結果」欄位本身顯示（不再另外開一欄）。
// 跟原生系統不同的是：我們的掃描流程本來就要求數量對齊才能完成出貨，所以「掃描件數」低於
// 「需求件數」正常情況下不會發生在本系統掃描完成的紀錄裡——只有「指定出貨Excel匯入」那種
// 沒有真的逐項掃描驗證過的外部匯入紀錄，才會出現需求/掃描件數是0（沒有這個資訊可比對），
// 這種情況歸類成「待核對」，不誤標成「完成」。
function classifyVerifyStatus_(entry){
  if(entry.hadIssue && String(entry.differenceDetails||'').indexOf('商品不符') >= 0) return '錯誤：商品不符';
  const required = Number(entry.requiredCount) || 0;
  const scanned = Number(entry.scannedCount) || 0;
  // 缺貨/盤差時人員會把出不了的品項標成「缺貨不出」。這種短少是「知道而且刻意」的，
  // 跟掃漏、掃錯那種疏失完全不同，不能一律歸成「錯誤：少N件」——
  // 那會讓真正需要追查的漏掃案件淹沒在一堆正常的缺貨出貨裡。
  const shortShip = Number(entry.shortShipCount) || 0;
  // 有換貨的話，貨其實有出（只是出了別的商品），所以不該講成「少N件」。
  // 而且這張單還沒真的結束——客服要到蝦皮把訂單內容補正，訂單/發票/庫存才會一致。
  // 排在缺貨判斷之前：換貨一定伴隨缺貨標記，但它比單純缺貨更需要後續處理。
  if((Number(entry.substituteCount) || 0) > 0) return '換貨出貨（待客服補正）';
  if(required > 0 && scanned < required){
    const missing = required - scanned;
    if(shortShip >= missing) return '缺貨出貨：少'+missing+'件';
    // 短少的量超過標記的缺貨量，代表除了缺貨之外還漏了東西，那部分仍然是錯誤
    if(shortShip > 0) return '錯誤：少'+(missing-shortShip)+'件（另缺貨'+shortShip+'件）';
    return '錯誤：少'+missing+'件';
  }
  if(required > 0 && scanned >= required) return '完成';
  return '待核對';
}

// 掃描件數如果等於（或超過）需求件數，代表這張訂單真的全部確認完成，數字後面加個綠色打勾方便一眼看出來。
// 沒有需求件數可比對（例如外部匯入）或還沒補滿就只顯示數字，不會誤加打勾。
function formatScannedCount_(required, scanned){
  const req = Number(required) || 0;
  const sc = Number(scanned) || 0;
  if(req > 0 && sc >= req) return `${sc} ✅`;
  return sc;
}

// 跟 setupLogSheetColors() 整列上色用的是同一套判斷邏輯，這裡額外把對應的燈號emoji
// 直接寫進「核對結果」文字後面，這樣即使沒開啟顏色格式（例如匯出CSV、手機小螢幕看不清楚背景色）
// 也能一眼看出這筆是哪一種狀態。verifyStatus可以省略不傳，函式會自己算一次。
function classifyLogEmoji_(entry, verifyStatus){
  const vs = verifyStatus !== undefined ? verifyStatus : classifyVerifyStatus_(entry);
  // 缺貨出貨／換貨出貨都是已知情況，給橘燈（要留意但不是做錯）；真正的漏掃才給紅燈
  if(String(vs).indexOf('缺貨出貨') === 0 || String(vs).indexOf('換貨出貨') === 0) return '🟠';
  if(entry.hadIssue || String(vs).indexOf('錯誤') === 0) return '🔴';
  if(entry.hadManualEdit || entry.hadNoBarcodeConfirm) return '🟠';
  if(vs === '待核對' || entry.importedExternal) return '🔵';
  return '🟢';
}

// 「商品不符」代表掃到不屬於這張訂單的條碼（拿錯商品）。光看這個事件不知道後續有沒有補救，
// 所以這裡再判斷一次「最後到底有沒有把正確的商品掃進去」，方便事後判斷這張訂單實際出貨對不對。
// 判斷依據是完成出貨時的需求件數／掃描件數：全部掃滿代表訂單裡每個品項都真的被掃到過，
// 那個掃錯的條碼只是多掃的、後來有拿對商品重新掃。
// 但「掃滿」也可能是靠人工修正數量或無條碼手動核對湊出來的，那種情況不能說是「掃入正確商品」，
// 要分開講清楚，不然這個註記反而會讓人誤判成已經確認過實體商品了。
function buildMismatchResolution_(entry){
  const required = Number(entry.requiredCount) || 0;
  const scanned = Number(entry.scannedCount) || 0;
  if(required <= 0) return '（無數量資訊可判斷）';
  if(scanned < required) return '（後續未補齊，短少'+(required-scanned)+'件）';
  if(entry.hadManualEdit || entry.hadNoBarcodeConfirm){
    return '（數量已補齊，但含人工介入，非全部實際掃到條碼）';
  }
  return '（後續已掃入正確商品，數量已補齊）';
}
function hasMismatch_(entry){
  return String(entry.differenceDetails||'').indexOf('商品不符') >= 0;
}

// 把「核對狀態」文字＋人工介入註記＋燈號emoji組成最終的「核對結果」欄位內容。
function buildCheckResult_(entry, verifyStatus){
  let text = verifyStatus;
  if(entry.hadManualEdit) text += '（人工修正數量）';
  if(entry.hadNoBarcodeConfirm) text += '（含無條碼手動核對）';
  // 商品不符的後續處理結果直接寫在核對結果欄，不用再去翻差異明細那一長串文字才知道有沒有補救。
  // 燈號維持紅燈不變：確實發生過拿錯商品，這件事本身就該被看見，補救成功也不該當作沒發生過。
  if(hasMismatch_(entry)) text += buildMismatchResolution_(entry);
  // 掃描超量（同一個品項掃超過應出數量）也會把 hadIssue 設成true、跟著亮紅燈，
  // 但件數最後是對的，核對狀態會判成「完成」——只寫「完成」配紅燈看起來自相矛盾，
  // 會讓人以為是系統出錯。這裡把紅燈的原因補進文字裡，文字跟燈號才對得起來。
  else if(entry.hadIssue && String(verifyStatus).indexOf('錯誤') !== 0) text += '（曾掃描超量）';
  return text + ' ' + classifyLogEmoji_(entry, verifyStatus);
}

// entry.items 有幾個品項就寫幾列，訂單層級欄位（運單編號/包貨人員/完成時間等）每列都重複填入。
// 先組成「欄位名稱→值」的物件，再用 LOG_HEADER.map() 依目前欄位順序取值——
// 這樣以後要調整 LOG_HEADER 欄位順序，這裡完全不用跟著改，不會又發生手動排列的陣列跟欄位順序對不起來的問題。
function appendLogRow(entry){
  const logSh = getSheet(SHEET_LOG, LOG_HEADER);
  const items = (entry.items && entry.items.length) ? entry.items : [{}]; // 萬一沒有品項資料，至少留一列基本記錄，不整筆遺失
  // 核對結果是整張訂單層級的判斷（核對狀態＋人工介入註記＋燈號），每個品項列都一樣，
  // 只需要算一次，不用放進.map()裡每個品項都重算一次。
  // 各品項標記的缺貨量加總，用來判斷「短少是不是已知的缺貨」
  entry.shortShipCount = items.reduce(function(sum, it){ return sum + (Number(it.shortShipQty)||0); }, 0);
  entry.substituteCount = items.reduce(function(sum, it){
    return sum + ((it.substitutes && it.substitutes.length) ? it.substitutes.length : 0);
  }, 0);
  const verifyStatus = classifyVerifyStatus_(entry);
  const checkResultText = buildCheckResult_(entry, verifyStatus);
  // entry.differenceDetails是「跟特定品項無關」的訂單層級事件（目前只有：掃到不屬於這張訂單的條碼），
  // 只會出現在第一列；每個品項「自己」的差異（無條碼手動核對/數量超過/人工修正）由it.itemDifferenceDetails
  // 帶過來，放在那個品項自己的列，不會像以前那樣把整張訂單所有品項的事件混在同一段文字裡重複顯示。
  let orderLevelText = (entry.differenceDetails && entry.differenceDetails !== '無差異') ? entry.differenceDetails : '';
  // 掃到不屬於這張訂單的條碼時，後面接著寫清楚「後來到底有沒有拿對商品掃進去」，
  // 這樣事後看差異明細就能直接判斷這張訂單實際出的貨對不對，不用再自己去比對件數。
  if(orderLevelText && hasMismatch_(entry)) orderLevelText += buildMismatchResolution_(entry);
  // 人工修改的說明擺在最前面：看差異明細的人要先知道「這張訂單本來就跟原始訂單不一樣」，
  // 才不會把包貨人員掃出來的結果誤判成他掃錯。
  if(entry.amendSummary) orderLevelText = [entry.amendSummary, orderLevelText].filter(Boolean).join('；');
  const rows = items.map((it, idx)=>{
    const rowObj = {
      orderNo: entry.orderNo, orderDate: String(entry.orderDate||''), waybill: entry.waybill||'',
      baseName: it.baseName || it.name || '', spec: it.spec || '', sku: it.sku || '', qty: it.qty || 0, scanned: it.scanned || 0,
      staffId: entry.staffId||'', staffName: entry.staffName||'', time: String(entry.time||''),
      hadIssue: boolToText(entry.hadIssue), hadManualEdit: boolToText(entry.hadManualEdit), importedExternal: boolToText(entry.importedExternal),
      store: entry.store||'', shipMethod: entry.shipMethod||'', note: entry.note||'',
      // 需求件數／掃描件數是整張訂單的加總，不是這一列品項自己的數量——只填在該訂單第一列，
      // 後面幾列品項留空，不要每一列都重複顯示同一組總數字，容易誤會成是那個品項自己的數量。
      requiredCount: idx===0 ? (entry.requiredCount||0) : '',
      scannedCount: idx===0 ? formatScannedCount_(entry.requiredCount, entry.scannedCount) : '',
      routingStatus: entry.routingStatus||'',
      checkResult: checkResultText,
      differenceDetails: idx===0
        ? ([orderLevelText, it.itemDifferenceDetails].filter(Boolean).join('；') || '無差異')
        : (it.itemDifferenceDetails || ''),
      startTime: String(entry.startTime||''),
      // 這一欄是「這個品項自己」有沒有被無條碼手動核對過（不是整張訂單層級），
      // 跟核對結果用的entry.hadNoBarcodeConfirm（訂單裡只要有任一品項用過就算）分開判斷。
      hadNoBarcodeConfirm: boolToText((it.noBarcodeCount||0) > 0)
    };
    return LOG_HEADER.map(h=>rowObj[h]);
  });
  // orderDate跟time跟startTime都長得像日期/時間字串，強制設純文字格式再寫，
  // 避免 Google試算表自動轉成日期型別（讀回來會變UTC ISO字串，顯示會跑掉）。
  // 同一次出貨的品項照原本順序整組放（新的在最上面時整組插在第 2 列）。
  logWriteRows_(logSh, rows, [colOf(LOG_HEADER,'orderDate'), colOf(LOG_HEADER,'time'), colOf(LOG_HEADER,'startTime')]);
}

// ---------------- 一次性修復用：把既有出貨紀錄裡重複顯示的需求件數／掃描件數清乾淨 ----------------
// 這兩欄改成「只顯示在該訂單第一列」之前寫入的資料，每個品項列都重複著同一組總數字。
// 這裡依「訂單號+完成時間」分組（跟getState()用的分組邏輯一樣），同一組裡除了第一列，
// 其餘列的需求件數／掃描件數清空。用colOf()動態抓欄位，不管欄位順序後來又怎麼調都不受影響。
function fixRequiredScannedCountDisplay_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const requiredCol = colOf(LOG_HEADER,'requiredCount');
  const scannedCol = colOf(LOG_HEADER,'scannedCount');
  const seenKeys = {};
  let cleared = 0;
  rows.forEach(r=>{
    const key = r.orderNo + '||' + r.time;
    if(seenKeys[key]){
      sh.getRange(r._row, requiredCol).setValue('');
      sh.getRange(r._row, scannedCol).setValue('');
      cleared++;
    } else {
      seenKeys[key] = true;
    }
  });
  Logger.log('已清空 '+cleared+' 列非該訂單第一列的需求件數／掃描件數重複值。');
}

// ---------------- 一次性修復用：既有「商品不符」紀錄補上後續處理結果註記 ----------------
// buildMismatchResolution_() 是這次才加的，之前寫入的紀錄只寫了「掃到不屬於此訂單的條碼」，
// 沒說後來有沒有補救。這裡依同一組判斷邏輯把註記補上去。
// 需求件數／掃描件數只存在每組訂單的第一列，其餘品項列要沿用同一組的值才判斷得出來。
// 已經補過的（文字裡已經有「後續」或「無數量資訊」）會跳過，可以重複執行。
function fixMismatchResolutionNote_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const checkResultCol = colOf(LOG_HEADER,'checkResult');
  const differenceCol = colOf(LOG_HEADER,'differenceDetails');

  const groupInfo = {};
  rows.forEach(r=>{
    const key = r.orderNo + '||' + r.time;
    if(!groupInfo[key] && r.requiredCount !== '' && r.requiredCount !== undefined){
      groupInfo[key] = {requiredCount: r.requiredCount, scannedCount: r.scannedCount};
    }
  });

  let fixed = 0;
  rows.forEach(r=>{
    const diff = String(r.differenceDetails||'');
    if(diff.indexOf('商品不符') < 0) return;
    if(diff.indexOf('後續') >= 0 || diff.indexOf('無數量資訊') >= 0) return; // 補過了
    const key = r.orderNo + '||' + r.time;
    const g = groupInfo[key] || {requiredCount: 0, scannedCount: 0};
    const entryLike = {
      differenceDetails: diff,
      hadManualEdit: textToBool(r.hadManualEdit), hadNoBarcodeConfirm: textToBool(r.hadNoBarcodeConfirm),
      hadIssue: textToBool(r.hadIssue), importedExternal: textToBool(r.importedExternal),
      // 掃描件數欄位可能長成「20 ✅」，取開頭的數字部分來比較
      requiredCount: parseInt(g.requiredCount, 10) || 0,
      scannedCount: parseInt(String(g.scannedCount).replace(/[^\d]/g, ''), 10) || 0
    };
    const note = buildMismatchResolution_(entryLike);
    sh.getRange(r._row, differenceCol).setValue(diff + note);
    const verifyStatus = classifyVerifyStatus_(entryLike);
    sh.getRange(r._row, checkResultCol).setValue(buildCheckResult_(entryLike, verifyStatus));
    fixed++;
  });
  Logger.log('已為 '+fixed+' 列「商品不符」紀錄補上後續處理結果註記。');
  return {已補註記列數: fixed};
}

// ---------------- 一次性修復用：既有「完成」卻亮紅燈的紀錄補上原因 ----------------
// 掃描超量會把 hadIssue 設成true（跟著亮紅燈），但件數最後是對的、核對狀態判成「完成」，
// 於是變成「完成 🔴」這種文字跟燈號自相矛盾的顯示。這裡把原因補進文字裡。
// 已經補過的（含「曾掃描超量」）或本來就是錯誤開頭的都會跳過，可以重複執行。
function fixOverScanNote_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const checkResultCol = colOf(LOG_HEADER,'checkResult');
  let fixed = 0;
  rows.forEach(r=>{
    if(!textToBool(r.hadIssue)) return;
    const cur = String(r.checkResult||'');
    if(!cur || cur.indexOf('錯誤') === 0) return;      // 真的錯誤，本來就該紅燈，不用補
    if(cur.indexOf('曾掃描超量') >= 0) return;          // 補過了
    if(cur.indexOf('商品不符') >= 0) return;            // 商品不符另有註記邏輯
    const idx = cur.lastIndexOf(' ');                   // 燈號前面插入註記，燈號留在最後
    const body = idx > 0 ? cur.slice(0, idx) : cur;
    const emoji = idx > 0 ? cur.slice(idx) : '';
    sh.getRange(r._row, checkResultCol).setValue(body + '（曾掃描超量）' + emoji);
    fixed++;
  });
  Logger.log('已為 '+fixed+' 列「完成卻亮紅燈」的紀錄補上掃描超量原因。');
  return {已補註記列數: fixed};
}

// ---------------- 一次性修復用：把既有出貨紀錄的掃描件數補上綠色打勾 ----------------
// formatScannedCount_()是這次才加的，之前寫入的既有列還只是純數字，沒有打勾。
// 用是否已經含有✅字元判斷「補過了沒」，補過的列會跳過，可以放心重複執行。
function fixScannedCountCheckmark_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const scannedCol = colOf(LOG_HEADER,'scannedCount');
  let fixed = 0;
  rows.forEach(r=>{
    if(r.requiredCount === '' || r.requiredCount === undefined) return; // 不是該訂單第一列，維持空白
    const current = String(r.scannedCount||'');
    if(current.indexOf('✅') >= 0) return; // 已經補過了，跳過
    const newVal = formatScannedCount_(r.requiredCount, r.scannedCount);
    if(String(newVal) !== current){
      sh.getRange(r._row, scannedCol).setValue(newVal);
      fixed++;
    }
  });
  Logger.log('已補上掃描件數的綠色打勾：'+fixed+' 列');
}

// ---------------- 一次性修復用：把獨立的「核對狀態」欄位併回「核對結果」欄位，並刪掉舊欄位 ----------------
// 用標題文字（而不是寫死欄號）找出舊「核對狀態」欄實際在哪一欄，因為LOG_HEADER已經拿掉這個欄位了、
// colOf()查不到。需求件數/掃描件數只存在每組訂單的第一列，其餘品項列要沿用同一組的值才能正確判斷，
// 不能直接拿自己那一列的（會是空白，誤判成「待核對」）。
function mergeVerifyStatusIntoCheckResult_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const lastCol = sh.getLastColumn();
  const headerRow = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  const oldVerifyStatusColIdx = headerRow.indexOf('核對狀態'); // 0-indexed，-1代表這次沒找到（可能已經處理過了）

  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const checkResultCol = colOf(LOG_HEADER,'checkResult');
  const groupInfo = {};
  rows.forEach(r=>{
    const key = r.orderNo + '||' + r.time;
    if(!groupInfo[key] && r.requiredCount !== '' && r.requiredCount !== undefined){
      groupInfo[key] = {requiredCount: r.requiredCount, scannedCount: r.scannedCount};
    }
  });
  rows.forEach(r=>{
    const key = r.orderNo + '||' + r.time;
    const g = groupInfo[key] || {requiredCount: 0, scannedCount: 0};
    const entryLike = {
      hadIssue: textToBool(r.hadIssue), hadManualEdit: textToBool(r.hadManualEdit),
      hadNoBarcodeConfirm: textToBool(r.hadNoBarcodeConfirm), importedExternal: textToBool(r.importedExternal),
      differenceDetails: r.differenceDetails, requiredCount: g.requiredCount, scannedCount: g.scannedCount
    };
    const verifyStatus = classifyVerifyStatus_(entryLike);
    sh.getRange(r._row, checkResultCol).setValue(buildCheckResult_(entryLike, verifyStatus));
  });

  if(oldVerifyStatusColIdx >= 0){
    sh.deleteColumn(oldVerifyStatusColIdx + 1);
    Logger.log('已刪除舊的獨立「核對狀態」欄位（原第'+(oldVerifyStatusColIdx+1)+'欄）。');
  }
  Logger.log('已重新計算 '+rows.length+' 列的核對結果（併入核對狀態資訊）。');
}

// ---------------- 一次性修復用：把差異明細改成依貨號分別記錄，並刪掉舊的「無條碼手動核對明細」欄位 ----------------
// 舊版每一列的差異明細都是整張訂單的事件全部串成一長串文字、每個品項的列都重複顯示同一份，
// 不容易看出「這個貨號」實際發生了什麼事。這裡把舊差異明細文字拆開，依內容裡出現的貨號分別歸類：
//   - 找得到對應貨號的片段（數量超過／人工修正／無條碔手動核對，這幾種原本的文字就有帶貨號）
//     → 簡化成「貨號／規格／處理方式」格式（不帶品名），只放在那個貨號自己的列。
//   - 找不到對應貨號的片段（目前只有「商品不符」，因為掃到的是根本不屬於這張訂單的條碼）
//     → 算訂單層級事件，維持原樣只放在該次出貨的第一列。
// 用標題文字找出舊「無條碼手動核對明細」欄實際在哪一欄，因為LOG_HEADER已經拿掉這個欄位、colOf()查不到。
function mergeNoBarcodeDetailIntoDifferenceDetails_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const lastCol = sh.getLastColumn();
  const headerRow = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  const oldNoBarcodeDetailColIdx = headerRow.indexOf('無條碼手動核對明細'); // 0-indexed，-1代表已經處理過或本來就沒有

  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const differenceDetailsCol = colOf(LOG_HEADER,'differenceDetails');

  const groups = {};
  const groupOrder = [];
  rows.forEach(r=>{
    const key = r.orderNo + '||' + r.time;
    if(!groups[key]){ groups[key] = []; groupOrder.push(key); }
    groups[key].push(r);
  });

  // 把舊格式的一句話簡化成「處理方式」短句，不帶品名；無法辨識的格式就整句原樣保留，不憑空遺失資訊
  const methodLabel = f=>{
    if(/^數量超過：/.test(f)) return '數量超過應出數量';
    let m = f.match(/^無條碼手動核對：.*第\s*(\d+)\/(\d+)\s*件/);
    if(m) return `無條碼手動核對第${m[1]}件`;
    m = f.match(/^人工修正：.*已掃數量從\s*(\d+)\s*改為\s*(\d+)/);
    if(m) return `人工修正數量（${m[1]}→${m[2]}）`;
    return f;
  };

  let updated = 0;
  groupOrder.forEach(key=>{
    const groupRows = groups[key];
    const fullText = groupRows[0].differenceDetails || '';
    const fragments = (fullText && fullText !== '無差異') ? fullText.split('；') : [];
    const orderLevelFragments = [];
    const perSkuMethods = {}; // sku -> [處理方式,...]

    fragments.forEach(f=>{
      const owner = groupRows.find(r=> r.sku && f.indexOf(r.sku) >= 0);
      if(owner){
        if(!perSkuMethods[owner.sku]) perSkuMethods[owner.sku] = [];
        perSkuMethods[owner.sku].push(methodLabel(f));
      } else {
        orderLevelFragments.push(f); // 比對不到任何品號，算訂單層級（例如商品不符）
      }
    });

    groupRows.forEach((r, idx)=>{
      const methods = perSkuMethods[r.sku] || [];
      let rowText = methods.length ? `${r.sku}／${r.spec || '-'}／${methods.join('、')}` : '';
      if(idx === 0){
        rowText = [orderLevelFragments.join('；'), rowText].filter(Boolean).join('；') || '無差異';
      }
      sh.getRange(r._row, differenceDetailsCol).setValue(rowText);
      updated++;
    });
  });

  if(oldNoBarcodeDetailColIdx >= 0){
    sh.deleteColumn(oldNoBarcodeDetailColIdx + 1);
    Logger.log('已刪除舊的獨立「無條碼手動核對明細」欄位（原第'+(oldNoBarcodeDetailColIdx+1)+'欄）。');
  }
  Logger.log('已重新整理 '+updated+' 列的差異明細（改成依貨號分別記錄）。');
}

// ---------------- 一次性修復用：還原特定一批在部署交接期間寫入、備註／曾無條碼手動核對欄位錯位的資料列 ----------------
// 背景：這次session中間有個時間點LOG_HEADER還在調整，剛好在那個交接窗口寫入的出貨紀錄
// （目前已知只有一張訂單、8列品項）備註欄跟曾無條碔手動核對欄的內容整組錯開了一格——
// 備註欄目前存的其實是「是/否+燈號」（本來應該是曾無條碼手動核對的值），曾無條碼手動核對欄
// 存的是舊「無條碼手動核對明細」欄的殘留值（本來已經併入差異明細，這裡多的是孤兒資料）。
// 判斷依據：備註欄本來一定是空字串（掃描流程從來不會寫入備註，只有外部匯入Excel才會用到這欄），
// 只要備註欄目前看起來像「是 ...」或「否 ...」就代表是這個錯位，其餘正常資料列不會被誤判。
function fixNoteHadNoBarcodeConfirmShift_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const noteCol = colOf(LOG_HEADER,'note');
  const hadNoBarcodeConfirmCol = colOf(LOG_HEADER,'hadNoBarcodeConfirm');
  let fixed = 0;
  rows.forEach(r=>{
    const noteVal = String(r.note||'');
    if(/^(是|否)[\s　]/.test(noteVal)){
      sh.getRange(r._row, hadNoBarcodeConfirmCol).setValue(noteVal);
      sh.getRange(r._row, noteCol).setValue('');
      fixed++;
    }
  });
  Logger.log('已修正 '+fixed+' 列的備註／曾無條碼手動核對欄位錯位。');
}

// ---------------- 一次性修復用：把既有出貨紀錄的核對結果補上燈號emoji ----------------
// classifyLogEmoji_() 是這次才加的，之前寫入的既有列「核對結果」欄還只是純文字，沒有燈號。
// 用是否已經含有🔴🟠🔵🟢其中一個字元判斷「補過了沒」，補過的列會跳過，可以放心重複執行。
function fixCheckResultEmoji_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const checkResultCol = colOf(LOG_HEADER,'checkResult');
  let fixed = 0;
  rows.forEach(r=>{
    const current = String(r.checkResult||'');
    if(/[🔴🟠🔵🟢]/.test(current)) return; // 已經補過燈號了，跳過
    const emoji = classifyLogEmoji_({
      hadIssue: textToBool(r.hadIssue), hadManualEdit: textToBool(r.hadManualEdit),
      hadNoBarcodeConfirm: textToBool(r.hadNoBarcodeConfirm), importedExternal: textToBool(r.importedExternal)
    });
    sh.getRange(r._row, checkResultCol).setValue((current||'完成') + ' ' + emoji);
    fixed++;
  });
  Logger.log('已補上燈號的核對結果：'+fixed+' 列');
}

// ---------------- 一次性修復用：把既有出貨紀錄的是/否欄位補上燈號emoji ----------------
// boolToText()是這次才改成回傳「是 🟠」/「否 🟢」，之前寫入的既有列這幾欄還是純文字「是」/「否」。
// 判斷「補過了沒」用是否已經含有🟠或🟢字元，補過的列會跳過，可以放心重複執行。
function fixBooleanColumnEmoji_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  const rows = readRows(SHEET_LOG, LOG_HEADER);
  const boolFields = ['hadIssue', 'hadManualEdit', 'importedExternal', 'hadNoBarcodeConfirm'];
  const cols = {};
  boolFields.forEach(f=> cols[f] = colOf(LOG_HEADER, f));
  let fixed = 0;
  rows.forEach(r=>{
    boolFields.forEach(f=>{
      const current = String(r[f]||'');
      if(/[🟠🟢]/.test(current)) return; // 已經補過燈號了，跳過
      if(current !== '是' && current !== '否') return; // 不是預期的是非文字就不動它
      sh.getRange(r._row, cols[f]).setValue(boolToText(current === '是'));
      fixed++;
    });
  });
  Logger.log('已補上燈號的是/否欄位：'+fixed+' 格');
}

// ---------------- 批次匯入已出貨紀錄（指定出貨Excel那個功能用） ----------------
function importShippedBatch(entries){
  const ordersSh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();
  const byOrderNo = {};
  rows.forEach(r=> byOrderNo[r.orderNo] = r);

  let imported=0, skippedNotFound=0, skippedAlreadyShipped=0;
  const now = new Date().toISOString();
  entries.forEach(entry=>{
    let row = byOrderNo[entry.orderNo];
    if(!row){ skippedNotFound++; return; }
    row = healOrderRowIfNeeded_(ordersSh, row);
    if(row.status === 'shipped'){ skippedAlreadyShipped++; return; }
    ordersSh.getRange(row._row, colOf(ORDERS_HEADER,'status'), 1, 4).setValues([[statusToText('shipped'), '', '', now]]);
    appendLogRow(entry);
    imported++;
  });
  return {ok:true, imported, skippedNotFound, skippedAlreadyShipped};
}

// ---------------- 人員名單（整份覆蓋，簡單起見） ----------------
function setStaffList(staffList){
  const sh = getSheet(SHEET_STAFF, STAFF_HEADER);
  const lastRow = sh.getLastRow();
  if(lastRow > 1) sh.getRange(2, 1, lastRow-1, STAFF_HEADER.length).clearContent();
  staffList.forEach(s=> sh.appendRow([s.id, s.name]));
  return {ok:true};
}

// ---------------- 一次性清理用：清掉開發過程中留下的測試訂單 ----------------
// 凡是訂單號開頭是「TEST-」的都當作測試假訂單清掉（不用每次新增測試資料都要回來改這個清單），
// 從「訂單」「出貨紀錄」兩個分頁刪掉對應列，「訂單明細」跟著重建一次自然就乾淨了。
function deleteTestOrders_(){
  const isTestOrder = orderNo => String(orderNo||'').indexOf('TEST-') === 0;
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const ordersSh = ss.getSheetByName(SHEET_ORDERS);
  let deletedOrderRows = 0;
  if(ordersSh){
    const rows = readOrderRows();
    const rowNums = rows.filter(r=>isTestOrder(r.orderNo)).map(r=>r._row).sort((a,b)=>b-a);
    rowNums.forEach(rowNum=>{ ordersSh.deleteRow(rowNum); deletedOrderRows++; });
  }

  const logSh = ss.getSheetByName(SHEET_LOG);
  let deletedLogRows = 0;
  if(logSh){
    const rows = readRows(SHEET_LOG, LOG_HEADER);
    const rowNums = rows.filter(r=>isTestOrder(r.orderNo)).map(r=>r._row).sort((a,b)=>b-a);
    rowNums.forEach(rowNum=>{ logSh.deleteRow(rowNum); deletedLogRows++; });
  }

  rebuildOrderDetailSheet_(); // 訂單明細是從訂單分頁重建的，訂單裡的測試列刪掉後這裡要跟著刷新
  Logger.log('已刪除「TEST-」開頭的測試訂單：訂單分頁 '+deletedOrderRows+' 列、出貨紀錄分頁 '+deletedLogRows+' 列。');
}

// ---------------- 一次性清理用：改成中文分頁名稱後留下的空舊分頁 ----------------
// 在 Apps Script 編輯器裡（不是部署網址）直接選這個函式、按「執行」跑一次即可，
// 執行前已經人工核對過 Orders/Log/Staff/工作表1 都只剩表頭或完全空白，資料都在
// 訂單/出貨紀錄/人員 這三個中文分頁裡，刪除這幾個不會遺失任何資料。
function deleteLegacyEmptySheets(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const namesToDelete = ['Orders', 'Log', 'Staff', '工作表1'];
  const deleted = [];
  namesToDelete.forEach(name=>{
    const sh = ss.getSheetByName(name);
    if(sh){ ss.deleteSheet(sh); deleted.push(name); }
  });
  Logger.log('已刪除分頁：' + deleted.join('、'));
}

// ---------------- 一次性設定用：出貨紀錄分頁的顏色標示 ----------------
// 在 Apps Script 編輯器裡選這個函式、按「執行」跑一次即可（不用重新部署）。
// 設定的是「條件式格式」，套一次之後，之後每一筆新的出貨紀錄會自動套用顏色，
// 不用每次寫入資料時都重新設定一次。
// 整列上色，四選一、互斥（每列一定會落在其中一種，不會沒有顏色）：
// 錯誤(紅燈)：曾觸發警示(是)，或「核對結果」顯示錯誤（少件/商品不符，目前只有外部匯入的紀錄才可能出現）。
// 警示(橘燈)：沒有錯誤，但曾手動修改數量或曾無條碼手動核對——過程有人工介入，值得留意但不算出錯。
// 完成(藍燈)：沒有錯誤也沒有警示，但是外部匯入的紀錄——不是這個系統掃描出來的，來源不同特別標示。
// 正確(綠燈)：以上皆非，全程正常掃描完成，沒有任何人工介入——最單純、最理想的狀態。
function setupLogSheetColors(){
  const sh = getSheet(SHEET_LOG, LOG_HEADER);
  const numCols = LOG_HEADER.length;
  // 範圍從第 1 列（表頭）框起、公式用 ROW()>1 把表頭排除。新紀錄是插在第 2 列（新的在最上面），
  // 插在框「裡面」範圍才會跟著長；框從第 2 列開始的話，插在它上面整個框會往下移，新那列就沒顏色。
  // 底至少框到 999 列，資料比較多時再多留 200 列。
  const numRows = Math.max(2, Math.min(Math.max(999, sh.getLastRow() + 200), sh.getMaxRows()));
  const fullRange = sh.getRange(1, 1, numRows, numCols);

  // 欄位位置用 colOf() 動態換算成字母，不要寫死——之前 skuSummary/nameSummary 插入LOG_HEADER
  // 就讓這三欄從 H/I/J 位移到 J/K/L，寫死字母的話顏色規則會套錯欄位
  const colLetter = n => String.fromCharCode(64 + n); // 1->A, 2->B, ...
  const hadIssueCol = colLetter(colOf(LOG_HEADER,'hadIssue'));
  const hadManualEditCol = colLetter(colOf(LOG_HEADER,'hadManualEdit'));
  const importedExternalCol = colLetter(colOf(LOG_HEADER,'importedExternal'));
  const hadNoBarcodeConfirmCol = colLetter(colOf(LOG_HEADER,'hadNoBarcodeConfirm'));
  const checkResultCol = colLetter(colOf(LOG_HEADER,'checkResult'));
  // boolToText()現在存的是「是 🟠」/「否 🟢」（文字+燈號），不是單純「是」/「否」了，
  // 用LEFT(...,1)="是"只比對開頭那個字，新舊資料（含不含燈號）都吃得下，不用另外判斷。
  const isYes = col => `LEFT($${col}1,1)="是"`;
  const isNo = col => `LEFT($${col}1,1)<>"是"`;
  // 「核對結果」欄位現在把核對狀態（完成/待核對/錯誤：xxx）併進去了，
  // 整列判斷是否出錯除了看曾觸發警示，也要看核對結果開頭是不是「錯誤」。
  const isError = `AND(ROW()>1,OR(${isYes(hadIssueCol)},LEFT($${checkResultCol}1,2)="錯誤"))`;
  const isNotError = `AND(ROW()>1,${isNo(hadIssueCol)},LEFT($${checkResultCol}1,2)<>"錯誤")`;
  const rules = [
    // 紅燈：錯誤
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied(`=${isError}`)
      .setBackground('#f4cccc')
      .setRanges([fullRange])
      .build(),
    // 橘燈：警示（人工修正數量 或 無條碼手動核對，但沒有真的出錯）
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied(`=AND(${isNotError},OR(${isYes(hadManualEditCol)},${isYes(hadNoBarcodeConfirmCol)}))`)
      .setBackground('#fce5cd')
      .setRanges([fullRange])
      .build(),
    // 藍燈：完成（外部匯入的紀錄，且沒有錯誤也沒有警示）
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied(`=AND(${isNotError},${isNo(hadManualEditCol)},${isNo(hadNoBarcodeConfirmCol)},${isYes(importedExternalCol)})`)
      .setBackground('#cfe2f3')
      .setRanges([fullRange])
      .build(),
    // 綠燈：正確（以上皆非，全程正常掃描完成）
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied(`=AND(${isNotError},${isNo(hadManualEditCol)},${isNo(hadNoBarcodeConfirmCol)},${isNo(importedExternalCol)})`)
      .setBackground('#d9ead3')
      .setRanges([fullRange])
      .build()
  ];

  sh.setConditionalFormatRules(rules);
  Logger.log('已設定出貨紀錄分頁的顏色規則');
}

// ---------------- 一次性緊急修復用：還原插入貨號/品名欄位造成的舊資料列位移 ----------------
// 背景：ORDERS_HEADER／LOG_HEADER 中間插入 skuSummary/nameSummary 兩欄後，
// getSheet() 只會強制對齊「標題列」，部署前既有的「資料列」欄位內容還留在舊的欄位位置，
// 用新標題去讀就會整組錯位（例如舊的寄送方式被讀成claimedAt、舊的完成時間被讀成貨號…）。
// 這兩個函式在 Apps Script 編輯器裡選取後按「執行」各跑一次即可（不用重新部署），
// 會把還沒搬過的舊資料列平移回正確欄位，並補上貨號/品名兩欄。
// 判斷「這列是否還沒搬過」的方式：
//   訂單：新版「狀態」欄只會是 pending/scanning/shipped 三選一，不是的話代表還是舊版資料列。
//   出貨紀錄：新版「核對結果」欄一定有值（完成/完成（人工修正數量）），是空的代表還是舊版資料列。
// 已經是新版寫入的列會被自動略過，重複執行也不會壞資料，可以放心跑。
function migrateOrdersColumnShift(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ORDERS);
  if(!sh) { Logger.log('找不到「訂單」分頁'); return; }
  const lastRow = sh.getLastRow();
  if(lastRow < 2){ Logger.log('沒有資料列'); return; }
  const numCols = Math.max(sh.getLastColumn(), ORDERS_HEADER.length);
  const values = sh.getRange(2, 1, lastRow-1, numCols).getValues();
  const dateCol = colOf(ORDERS_HEADER,'date');
  let migrated = 0;
  values.forEach((row, i)=>{
    // 第7欄已經是合法狀態值（不管是舊的英文代碼還是現在的中文），代表這列已經是新版，跳過
    if(STATUS_LABELS[textToStatus(row[6])]) return;
    const orderNo=row[0], store=row[1], date=row[2], itemsJson=row[3];
    const oldStatus=row[4], oldClaimedBy=row[5], oldClaimedAt=row[6], oldUpdatedAt=row[7], oldShipMethod=row[8], oldRoutingStatus=row[9];
    const items = safeParse(itemsJson, []);
    const {skuSummary, nameSummary} = summarizeItems(items);
    const targetRow = i + 2;
    sh.getRange(targetRow, dateCol).setNumberFormat('@');
    // 依 ORDERS_HEADER 目前的欄位數量組出整列，之後再加欄位這裡不用跟著改
    // （寫死12個值的話，現在多了「人工結案」欄就會直接噴「欄數不符」的錯）
    const rowObj = {
      orderNo, store, date, itemsJson, skuSummary, nameSummary,
      status: statusToText(textToStatus(oldStatus) || 'pending'),
      claimedBy: oldClaimedBy || '', claimedAt: oldClaimedAt || '', updatedAt: oldUpdatedAt || '',
      shipMethod: oldShipMethod || '', routingStatus: oldRoutingStatus || '', manualClose: '',
      logisticsConfirmed: '', logisticsTime: '', pickedJson: '', specialNote: ''
    };
    sh.getRange(targetRow, 1, 1, ORDERS_HEADER.length).setValues([ORDERS_HEADER.map(h=>rowObj[h])]);
    migrated++;
  });
  Logger.log('訂單分頁：已還原 '+migrated+' 列舊資料的欄位位移');
}

// （migrateLogColumnShift() 這個舊的一次性修復函式已經完成階段性任務並移除——
// 出貨紀錄後來又整個改成一列一品項格式，下面 migrateLogToPerItemFormat_() 是取代它的新版本。）

// ---------------- 一次性重建用：出貨紀錄改成「一列一品項」格式，順便併入出貨紀錄明細分頁 ----------------
// 在 Apps Script 編輯器裡選這個函式、按「執行」跑一次即可（不用重新部署）：
//   1. 讀出「出貨紀錄」現有的每一列（訂單層級一列，itemsJson整包塞在一欄），
//   2. 依 items 展開成新格式重新寫入（一個品項一列，訂單層級欄位每列重複），
//   3. 刪除「出貨紀錄明細」分頁——這個分頁的功能已經併入「出貨紀錄」本身，不用再開兩個分頁對照。
// 執行完後記得重新跑一次 setupLogSheetColors()：分頁被整個重建，舊的顏色規則會失效需要重新套用。
// 防止 migrateLogToPerItemFormat_() 重複執行用的標記格：故意放在遠超過 LOG_HEADER
// 欄位範圍之外的欄位（getSheet()每次讀取都會強制重寫表頭列，但只會動到 1~LOG_HEADER.length
// 這個範圍內的欄位，不會碰到這裡），才不會被「隨便呼叫一次API結果表頭列被重寫」誤判成已經轉換過。
const LOG_MIGRATION_MARKER_COL = 30; // AD欄
const LOG_MIGRATION_MARKER_VALUE = 'migrated-per-item-v1';
function migrateLogToPerItemFormat_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const OLD_LOG_HEADER = ['orderNo','orderDate','waybill','itemsJson','skuSummary','nameSummary','staffId','staffName','time','hadIssue','hadManualEdit','importedExternal','store','shipMethod','note','requiredCount','scannedCount','routingStatus','checkResult','differenceDetails','startTime'];
  const oldSh = ss.getSheetByName(SHEET_LOG);
  if(oldSh && oldSh.getRange(1, LOG_MIGRATION_MARKER_COL).getValue() === LOG_MIGRATION_MARKER_VALUE){
    Logger.log('偵測到已轉換標記，出貨紀錄已經是一列一品項格式，不重複執行。');
    return;
  }
  const oldEntries = [];
  if(oldSh){
    const lastRow = oldSh.getLastRow();
    if(lastRow >= 2){
      const numCols = Math.max(oldSh.getLastColumn(), OLD_LOG_HEADER.length);
      const values = oldSh.getRange(2, 1, lastRow-1, numCols).getValues();
      values.forEach(row=>{
        const obj = {};
        OLD_LOG_HEADER.forEach((h, idx)=> obj[h] = row[idx]);
        oldEntries.push(obj);
      });
    }
    ss.deleteSheet(oldSh);
  }
  getSheet(SHEET_LOG, LOG_HEADER); // 用新表頭重新建立空白分頁
  oldEntries.forEach(r=>{
    appendLogRow({
      orderNo: r.orderNo, orderDate: cellToText(r.orderDate), waybill: r.waybill,
      items: safeParse(r.itemsJson, []), staffId: r.staffId, staffName: r.staffName,
      time: cellToText(r.time, true),
      hadIssue: textToBool(r.hadIssue), hadManualEdit: textToBool(r.hadManualEdit), importedExternal: textToBool(r.importedExternal),
      store: r.store, shipMethod: r.shipMethod, note: r.note,
      requiredCount: r.requiredCount, scannedCount: r.scannedCount, routingStatus: r.routingStatus,
      checkResult: r.checkResult, differenceDetails: r.differenceDetails, startTime: cellToText(r.startTime, true)
    });
  });
  const detailSh = ss.getSheetByName('出貨紀錄明細');
  if(detailSh) ss.deleteSheet(detailSh);
  ss.getSheetByName(SHEET_LOG).getRange(1, LOG_MIGRATION_MARKER_COL).setValue(LOG_MIGRATION_MARKER_VALUE);
  Logger.log('出貨紀錄已轉成一列一品項格式，共轉換 '+oldEntries.length+' 筆出貨紀錄；出貨紀錄明細分頁已刪除（功能已併入出貨紀錄）。記得重新執行一次 setupLogSheetColors() 套用顏色規則。');
}

// ---------------- 一次性重建用：出貨紀錄欄位重新排序 ----------------
// 只是調整欄位顯示順序，資料內容不變。用「欄位名稱→值」讀出每一列（跟順序無關），
// 再依新的 LOG_HEADER 順序重寫，所以不管欄位怎麼調都不會對錯欄位。
// 標記格用不同的欄位（AE，跟前面那個位移用的AD分開），避免兩個判斷互相干擾。
const LOG_REORDER_MARKER_COL = 31; // AE欄
const LOG_REORDER_MARKER_VALUE = 'reordered-v1';
function migrateLogColumnReorder_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  // 這裡列的是「重新排序」這個動作執行前，LOG_HEADER當時的順序（一列一品項格式剛上線時的順序），
  // 用來正確讀出還沒重新排序過的舊資料列；跟目前（重新排序後）的 LOG_HEADER 分開，不要搞混。
  const PRE_REORDER_LOG_HEADER = ['orderNo','orderDate','waybill','baseName','spec','sku','qty','scanned','staffId','staffName','time','hadIssue','hadManualEdit','importedExternal','store','shipMethod','note','requiredCount','scannedCount','routingStatus','checkResult','differenceDetails','startTime'];
  const sh = ss.getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  if(sh.getRange(1, LOG_REORDER_MARKER_COL).getValue() === LOG_REORDER_MARKER_VALUE){
    Logger.log('偵測到已重新排序標記，不重複執行。');
    return;
  }
  const lastRow = sh.getLastRow();
  const oldEntries = [];
  if(lastRow >= 2){
    const numCols = Math.max(sh.getLastColumn(), PRE_REORDER_LOG_HEADER.length);
    const values = sh.getRange(2, 1, lastRow-1, numCols).getValues();
    values.forEach(row=>{
      const obj = {};
      PRE_REORDER_LOG_HEADER.forEach((h, idx)=> obj[h] = row[idx]);
      oldEntries.push(obj);
    });
  }
  ss.deleteSheet(sh);
  const newSh = getSheet(SHEET_LOG, LOG_HEADER);
  if(oldEntries.length){
    newSh.getRange(2, colOf(LOG_HEADER,'orderDate'), oldEntries.length, 1).setNumberFormat('@');
    newSh.getRange(2, colOf(LOG_HEADER,'time'), oldEntries.length, 1).setNumberFormat('@');
    newSh.getRange(2, colOf(LOG_HEADER,'startTime'), oldEntries.length, 1).setNumberFormat('@');
    const rows = oldEntries.map(r=> LOG_HEADER.map(h=> r[h]));
    newSh.getRange(2, 1, rows.length, LOG_HEADER.length).setValues(rows);
  }
  newSh.getRange(1, LOG_REORDER_MARKER_COL).setValue(LOG_REORDER_MARKER_VALUE);
  Logger.log('出貨紀錄欄位順序調整完成，共 '+oldEntries.length+' 列。記得重新執行一次 setupLogSheetColors() 套用顏色規則（分頁被重建，舊規則會失效）。');
}

// ---------------- 一次性重建用：把「曾無條碼手動核對」欄位移到「差異明細」前面 ----------------
// 跟 migrateLogColumnReorder_() 同樣做法：讀出「重新排序前」的舊欄位順序，依欄位名稱轉成物件，
// 再用目前（已經改好順序的）LOG_HEADER重新寫回，不管欄位怎麼調都不會對錯欄位。
// 標記格用第32欄（AF），跟前面兩次重建用的AD/AE分開，避免互相干擾判斷。
const LOG_REORDER2_MARKER_COL = 32; // AF欄
const LOG_REORDER2_MARKER_VALUE = 'reordered-v2';
function migrateLogColumnReorder2_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  // 這次重新排序前，LOG_HEADER當時的順序（hadNoBarcodeConfirm還在最後面、note在它前面）
  const PRE_REORDER2_LOG_HEADER = ['store','orderNo','orderDate','waybill','shipMethod','sku','baseName','spec','qty','scanned','staffId','staffName','startTime','time','hadIssue','hadManualEdit','importedExternal','requiredCount','scannedCount','routingStatus','checkResult','differenceDetails','note','hadNoBarcodeConfirm'];
  const sh = ss.getSheetByName(SHEET_LOG);
  if(!sh){ Logger.log('找不到「出貨紀錄」分頁'); return; }
  if(sh.getRange(1, LOG_REORDER2_MARKER_COL).getValue() === LOG_REORDER2_MARKER_VALUE){
    Logger.log('偵測到已重新排序標記，不重複執行。');
    return;
  }
  const lastRow = sh.getLastRow();
  const oldEntries = [];
  if(lastRow >= 2){
    const numCols = Math.max(sh.getLastColumn(), PRE_REORDER2_LOG_HEADER.length);
    const values = sh.getRange(2, 1, lastRow-1, numCols).getValues();
    values.forEach(row=>{
      const obj = {};
      PRE_REORDER2_LOG_HEADER.forEach((h, idx)=> obj[h] = row[idx]);
      oldEntries.push(obj);
    });
  }
  ss.deleteSheet(sh);
  const newSh = getSheet(SHEET_LOG, LOG_HEADER);
  if(oldEntries.length){
    newSh.getRange(2, colOf(LOG_HEADER,'orderDate'), oldEntries.length, 1).setNumberFormat('@');
    newSh.getRange(2, colOf(LOG_HEADER,'time'), oldEntries.length, 1).setNumberFormat('@');
    newSh.getRange(2, colOf(LOG_HEADER,'startTime'), oldEntries.length, 1).setNumberFormat('@');
    const rows = oldEntries.map(r=> LOG_HEADER.map(h=> r[h]));
    newSh.getRange(2, 1, rows.length, LOG_HEADER.length).setValues(rows);
  }
  newSh.getRange(1, LOG_REORDER2_MARKER_COL).setValue(LOG_REORDER2_MARKER_VALUE);
  Logger.log('出貨紀錄欄位順序調整完成（曾無條碼手動核對移到差異明細前面），共 '+oldEntries.length+' 列。記得重新執行一次 setupLogSheetColors() 套用顏色規則（分頁被重建，舊規則會失效）。');
}

// ---------------- 一次性設定用：把「文山出貨V2」跟「國際碼」鏡像進這份後端試算表 ----------------
// 在 Apps Script 編輯器裡選這個函式、按「執行」跑一次即可（不用重新部署）。
// 直接複製原本兩個分頁自己的 IMPORTRANGE 公式，指向「真正的」原始資料來源
// （而不是再從「文山核對 工作區」轉一手——那兩個分頁本身也是IMPORTRANGE鏡像過去的，
// 直接接到源頭比較不會有雙層IMPORTRANGE刷新不穩定的問題）。
// 兩邊來源都只被「讀取」，不會寫入/修改任何東西，符合使用者「不可去動文山核對工作區」的交代。
// 跑完之後：
//   1. 打開這份後端試算表裡新出現的「文山出貨V2」「條碼轉品號」兩個分頁，
//      如果 A1 儲存格顯示「#REF! 這個公式參照到未經授權的外部資料範圍」，
//      點裡面的「允許存取」按鈕，做一次性授權（這一步一定要用瀏覽器手動點，Apps Script沒辦法代勞）。
//   2. 授權完成後，資料會自動載入，之後來源那邊資料有變動，這兩個分頁也會自動跟著更新
//      （IMPORTRANGE是活的連結，不是複製一次就結束）。
function setupImportedMirrorSheets(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // 文山出貨V2：跟「文山核對 工作區」裡那個分頁自己的公式一模一樣，直接接到同一個源頭
  let orderSh = ss.getSheetByName('文山出貨V2');
  if(!orderSh) orderSh = ss.insertSheet('文山出貨V2');
  orderSh.getRange('A1').setFormula(
    // 欄位：1日期 2賣場 3下單時間 4寄送方式 5訂單 6品名 7規格 8品號 9數量
    //       12文山儲位 13總倉 14文山（揀貨要用：儲位決定走動路線，庫存讓人員判斷缺不缺）
    //       18缺貨量 19文山分配 20山物分配 21中華分配 22OM分配
    //       28包貨時間（來源是統計V2的過刷紀錄；沒過刷會是「-」，用來算「未核單數」）
    //         （這五欄決定「這件在文山揀得到嗎」——分配到別的門店的要走調撥，
    //           揀貨員在文山怎麼找都找不到，一定要標示出來，不然就是白找）
    //       31訂單狀態
    // 多抓欄位不影響既有邏輯——autoSyncOrders_ 是用表頭名稱找欄位（header.indexOf），
    // 不是用寫死的欄號，所以欄位順序變動不會讓它讀錯。
    '=CHOOSECOLS(IMPORTRANGE("1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ","\'文山出貨V2\'!A:AE"),1,2,3,4,5,6,7,8,9,12,13,14,18,19,20,21,22,28,31)'
  );

  // 蝦proV2 的「特殊註記」：客服處理缺貨／盤差時寫的備註，例如
  //   「客取消 3076213KA4007A 缺1 直幫換 3076213KA4007C 已通知」
  // 包貨人員掃到缺貨時最需要這一行——沒有它就得停下來去問客服聯絡了沒、要換什麼。
  // 只取 F欄(訂單編號) 跟 K欄(特殊註記) 兩欄，其他欄位跟我們無關。
  let noteSh = ss.getSheetByName('蝦proV2註記');
  if(!noteSh) noteSh = ss.insertSheet('蝦proV2註記');
  noteSh.getRange('A1').setFormula(
    '=CHOOSECOLS(IMPORTRANGE("1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ","\'蝦proV2\'!A:P"),6,11)'
  );

  // 條碼轉品號：「國際碼」分頁本身也是IMPORTRANGE鏡像，直接接到它指向的真正來源
  let barcodeSh = ss.getSheetByName('條碼轉品號');
  if(!barcodeSh) barcodeSh = ss.insertSheet('條碼轉品號');
  barcodeSh.getRange('A1').setFormula(
    '=IMPORTRANGE("1rVAAGPeTc3p4m0xpKLnByteYELW1imuhLPhJhTmbI_8","\'國際碼對照表\'!A:E")'
  );

  Logger.log('已建立「文山出貨V2」「條碼轉品號」鏡像分頁，請打開這兩個分頁手動完成一次性授權（如果有跳出提示的話）。');
}

// ================= ODM(174330525)商品資料匯入 =================
// 2026-08-18：使用者提供蝦皮賣場174330525(ODM，賣Flower Mountain/Snow Peak/KEEN等
// 戶外品牌)的批量匯出檔(sales_info+media_info)，整理成跟「商品儲位對照」試算表
// 一樣的13欄格式後，要附加到那份表（跟這個Code.gs所在的「文山出貨確認系統-後端」
// 是完全不同的試算表，這裡只是借用同一個已經部署好的Apps Script執行身份來寫入）。
// 這不是本專案的核心功能，純粹是重用已有的部署管道，不用另外幫使用者設定一次
// 新的Apps Script專案。
const ODM_TARGET_SHEET_ID = '1DeqU2CnmM1XL-J3IudjDzc8OmMuv7Bqz';
const ODM_EXPECTED_HEADER = ['賣場ID','賣場名稱','商品ID','商品名稱','商品選項ID','商品規格名稱','選項序號','選項名稱','選項圖片','第二階規格','商品選項貨號','價格','對應方式'];
// 這幾欄是純數字但一定要當文字存，不然Google Sheets會自動轉成科學記號
// （之前在「文山地圖」那邊真的踩過這個坑，SKU 3204E204 被存成 3.204e+207）。
const ODM_TEXT_COLS = [1, 3, 5, 11];   // 賣場ID/商品ID/商品選項ID/商品選項貨號（1-indexed）

function odmCheckTarget_(){
  const ss = openSheetMemo_(ODM_TARGET_SHEET_ID);
  const sh = ss.getSheets()[0];
  const header = sh.getRange(1, 1, 1, ODM_EXPECTED_HEADER.length).getValues()[0];
  const headerOk = JSON.stringify(header) === JSON.stringify(ODM_EXPECTED_HEADER);
  return {ok:true, sheetName: sh.getName(), lastRow: sh.getLastRow(), headerOk: headerOk, header: header};
}

// rows: 二維陣列，每列13欄，順序照 ODM_EXPECTED_HEADER。分批呼叫（前端一次送幾千列），
// 每次呼叫都附加在當下的最後一列之後，不會覆蓋既有資料。
function odmAppendRows_(rows){
  if(!Array.isArray(rows) || !rows.length) return {ok:false, error:'沒有資料'};
  const ss = openSheetMemo_(ODM_TARGET_SHEET_ID);
  const sh = ss.getSheets()[0];
  const header = sh.getRange(1, 1, 1, ODM_EXPECTED_HEADER.length).getValues()[0];
  if(JSON.stringify(header) !== JSON.stringify(ODM_EXPECTED_HEADER)){
    return {ok:false, error:'目標表頭跟預期不符，中止寫入（怕欄位對錯位置）：' + JSON.stringify(header)};
  }
  const startRow = sh.getLastRow() + 1;
  const nCols = ODM_EXPECTED_HEADER.length;
  ODM_TEXT_COLS.forEach(function(c){
    sh.getRange(startRow, c, rows.length, 1).setNumberFormat('@');
  });
  sh.getRange(startRow, 1, rows.length, nCols).setValues(rows);
  return {ok:true, wroteRows: rows.length, startRow: startRow, newLastRow: sh.getLastRow()};
}

// ================= 蝦皮資料更新 =================
// 歷史：原本是「控制面板＋兩個貼上分頁」（選賣場→把 sales_info／media_info 整塊貼進分頁→勾選匯入）。
// 2026-12-10 改成直接拖 xlsx 檔（APP 的「訂單資料」頁、後端試算表選單「蝦皮資料更新（拖檔案）」），
// 自動認賣場與檔案種類。舊流程的程式拿掉，四個舊分頁（含使用者手動複製的那一份）由排程刪一次
// （使用者同意：「舊的手動貼上分頁可以刪掉」）。
const SHOPEE_OLD_TABS = ['蝦皮資料更新', '蝦皮資料更新-銷售資料', '蝦皮資料更新-圖片資料', '「蝦皮資料更新-圖片資料」的副本'];
const SHOPEE_OLD_TABS_PROP = 'shopeeOldTabsRemovedV1';
function shopeeRemoveOldTabs_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const removed = [];
  SHOPEE_OLD_TABS.forEach(function(n){
    const sh = ss.getSheetByName(n);
    if(sh && ss.getSheets().length > 1){ ss.deleteSheet(sh); removed.push(n); }
  });
  PropertiesService.getScriptProperties().setProperty(SHOPEE_OLD_TABS_PROP, '1');
  if(removed.length){ try{ appendSysLog_('刪除舊的蝦皮貼上分頁', '', '', removed.join('、')); }catch(e){} }
  return {ok:true, removed: removed};
}
function shopeeRemoveOldTabsOnce_(){
  try{
    if(PropertiesService.getScriptProperties().getProperty(SHOPEE_OLD_TABS_PROP) === '1') return;
    shopeeRemoveOldTabs_();
  }catch(err){ try{ appendSysLog_('刪除舊的蝦皮貼上分頁失敗', '', '', String(err)); }catch(e){} }
}

// ---- 後端試算表選單：拖檔案匯入（調撥單＋蝦皮資料）----
// Google 試算表不能跑 VB／VBA，只有 Apps Script；這個視窗就是它的「圖形介面」。
// 拖進來的檔案在瀏覽器裡用 SheetJS 讀（.xlsx／.xls／.csv／.zip），只把儲存格文字送回後端，後端自己判斷是哪一種：
//   - 蝦皮「批次更新」匯出檔（第 2 列有 sales_info／media_info）→ shopeeApplyFile_／shopeeImportLocked_（跟 APP 同一套）
//   - 其他有「品號」表頭的 → ERP 調撥單 → transferImportRows_（跟「調撥單匯入」分頁貼上同一套解析與防重複）
// 「調撥單匯入」分頁貼上照舊可以用（2026-12-14 使用者：兩種都保留）。
// google.script.run 叫不到底線結尾的函式，所以入口（fileDialog*）都沒有底線。
function menuFileImportDialog(){
  const html = HtmlService.createHtmlOutput(fileDialogHtml_()).setWidth(780).setHeight(660);
  SpreadsheetApp.getUi().showModalDialog(html, '拖檔案匯入（調撥單、蝦皮資料）');
}
function menuShopeeImportDialog(){ return menuFileImportDialog(); }   // 舊選單名稱，已開著的試算表按下去也還能用

function fileDialogStaff(){
  return readRows(SHEET_STAFF, STAFF_HEADER).map(function(r){ return String(r.name || '').trim(); }).filter(function(x){ return x; });
}
// 調撥單：表頭不一定在第 1 列（ERP 匯出常有標題列），前 20 列裡找有「品號／貨號」的那一列
function fileTransferSplit_(values){
  const aliases = TRANSFER_FIELD_ALIASES.sku;
  for(let r = 0; r < Math.min((values || []).length, 20); r++){
    const row = values[r] || [];
    if(row.some(function(c){ return aliases.indexOf(String(c == null ? '' : c).trim()) >= 0; })){
      return {headers: row, rows: values.slice(r + 1)};
    }
  }
  return null;
}
function fileDialogRun_(body, dryRun){
  const values = body && body.values;
  const fname = String((body && body.name) || '').slice(0, 80);
  if(!Array.isArray(values) || values.length < 2) return {ok:false, name: fname, error:'檔案是空的'};
  if(shopeeDetect_(values)){
    const r = dryRun ? shopeeApplyFile_(body, true) : shopeeImportLocked_(body);
    if(r) r.kind = 'shopee';
    return r;
  }
  const t = fileTransferSplit_(values);
  if(!t) return {ok:false, name: fname, error:'認不得這個檔案：不是蝦皮「批次更新」匯出檔，前幾列也找不到「品號」表頭（調撥單要含表頭列）'};
  const staff = String((body && body.staffName) || '').trim();
  const run = function(){ return transferImportRows_(t.headers, t.rows, staff || (dryRun ? '（預覽）' : ''), !!(body && body.allowDup), dryRun); };
  // 寫入跟 APP 的調撥驗收（掃描）寫同一張調撥單 → 要拿寫入鎖；預覽只讀不用
  const r = dryRun ? run() : withScriptLock_('fileDialogTransfer', run, 25000);
  const out = {ok: r.ok, kind:'transfer', name: fname, typeName:'調撥單', msg: r.msg, n: r.n || 0, totalQty: r.totalQty || 0,
               sample: r.sample || [], blocked: !!r.blocked, batchId: r.batchId || '', dryRun: !!dryRun};
  if(!r.ok && !r.blocked) out.error = r.msg;
  if(!dryRun && r.ok){ try{ appendSysLog_('拖檔案匯入調撥單', '', staff, fname + '　' + r.msg); }catch(e){} }
  return out;
}
function fileDialogPreview(body){ return fileDialogRun_(body, true); }
function fileDialogImport(body){ return fileDialogRun_(body, false); }

function fileDialogHtml_(){
  // 完整版 SheetJS 才讀得了舊版 .xls；載不到退回 GitHub Pages 上 APP 用的那一份（讀 .xlsx／.csv／.zip 夠用）
  const libs = ['https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js', APP_WEB_URL + 'xlsx.mini.min.js'];
  return '<!doctype html><html><head><meta charset="utf-8"><style>'
    + 'body{font-family:system-ui,"Noto Sans TC",sans-serif;font-size:14px;margin:0;padding:4px 6px;color:#202124}'
    + '#drop{border:2px dashed #9aa0a6;border-radius:10px;padding:24px;text-align:center;font-size:16px;font-weight:700;cursor:pointer;background:#f8f9fa}'
    + '#drop.over{border-color:#1a73e8;background:#e8f0fe}'
    + '.bar{display:flex;gap:10px;align-items:center;margin:8px 0;flex-wrap:wrap}.bar select{font-size:15px;padding:6px 8px;border-radius:8px;border:1px solid #dadce0}'
    + '.sum{position:sticky;top:0;z-index:2;border:2px solid;border-radius:10px;padding:10px 12px;margin:10px 0 4px;line-height:1.6}'
    + '.f{border-bottom:1px solid #e0e0e0;padding:8px 2px}.f>b{font-size:14px}.err{color:#c5221f}.hint{color:#5f6368}.ok{color:#188038}.warn{color:#b06000;font-weight:700}'
    + '.tag{display:inline-block;font-size:12px;padding:1px 7px;border-radius:9px;background:#e8f0fe;color:#1a73e8;margin-right:6px}.tag.tr{background:#fef7e0;color:#b06000}'
    + '.row{display:flex;gap:10px;margin-top:12px}button{flex:1;font-size:15px;padding:10px;border-radius:8px;border:1px solid #dadce0;background:#fff;cursor:pointer}'
    + 'button.main{background:#1a73e8;color:#fff;border-color:#1a73e8}button:disabled{opacity:.45;cursor:default}'
    + '</style></head><body>'
    + '<p class="hint" style="margin:4px 0 8px;">可以拖 <b>ERP 調撥單</b>（.xlsx／.xls／.csv，要含「品號」表頭）、蝦皮「批次更新」匯出的 <b>銷售資訊</b>、<b>媒體資訊</b>（.xlsx 或打包的 .zip）。'
    + '會自己認是哪一種；先預覽，按「確認匯入」才寫入。「調撥單匯入」分頁貼上的方式照舊可以用。</p>'
    + '<div class="bar"><b>匯入人員</b><select id="staff"><option value="">（調撥單要選）</option></select><span class="hint">蝦皮資料不用選</span></div>'
    + '<div id="drop">📂 把檔案拖到這裡，或點這裡選檔<input type="file" id="pick" accept=".xlsx,.xls,.csv,.zip" multiple style="display:none"></div>'
    + '<div id="sum"></div><div id="list"></div>'
    + '<div class="row"><button class="main" id="apply" disabled>確認匯入</button><button id="clear">清除</button><button id="close">關閉</button></div>'
    + '<script>var LIBS=' + JSON.stringify(libs) + ';</script>'
    + '<script>(' + fileDialogClient_.toString() + ')();</script></body></html>';
}

// 視窗裡跑的程式（瀏覽器端）。整個函式原封不動送進 HTML（toString），伺服器端不會執行它。
function fileDialogClient_(){
  var files = [], busy = false, prog = null, done = null;
  var $ = function(id){ return document.getElementById(id); };
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
  function fmt(n){ return Number(n || 0).toLocaleString('zh-TW'); }
  function staff(){ return $('staff').value; }
  function loadLib(i){
    return new Promise(function(ok, no){
      if(window.XLSX) return ok();
      if(i >= LIBS.length) return no(new Error('讀檔的程式載不進來（網路？）'));
      var s = document.createElement('script'); s.src = LIBS[i];
      s.onload = function(){ ok(); }; s.onerror = function(){ loadLib(i + 1).then(ok, no); };
      document.head.appendChild(s);
    });
  }
  function run(fn, body){
    return new Promise(function(ok, no){ google.script.run.withSuccessHandler(ok).withFailureHandler(no)[fn](body); });
  }
  // 種類排序：調撥單 → 蝦皮銷售 → 蝦皮媒體 → 認不得的；同類照檔名數字
  function ord(f){
    var p = f.result || f.preview;
    if(!p) return 3;
    if(p.kind === 'transfer') return 0;
    return p.type === 'media_info' ? 2 : 1;
  }
  function sortFiles(list){ return list.sort(function(a, b){ return (ord(a) - ord(b)) || String(a.name).localeCompare(String(b.name), 'zh-TW', {numeric: true}); }); }
  function isReady(f){ return f.preview && f.preview.ok && !f.result && !f.error; }
  function fileBody(f){
    if(f.error) return '<span class="err">✕ ' + esc(f.error) + '</span>';
    if(f.st) return '<span class="hint">' + esc(f.st) + '</span>';
    var p = f.result || f.preview;
    if(!p) return '';
    if(p.kind === 'transfer'){
      var h = '<span class="tag tr">調撥單</span>';
      if(f.result) return h + '<span class="ok">✅ 已匯入：' + fmt(p.n) + ' 個品項、共 ' + fmt(p.totalQty) + ' 件，批次編號 ' + esc(p.batchId) + '</span>';
      if(p.blocked){
        return h + '<span class="warn">' + esc(p.msg) + '</span><br><label class="hint"><input type="checkbox" data-dup="' + esc(f.id) + '"'
          + (f.allowDup ? ' checked' : '') + '> 允許重複匯入（真的是另一張內容相同的調撥單才勾）</label>';
      }
      return h + '預覽：' + fmt(p.n) + ' 個品項、共 ' + fmt(p.totalQty) + ' 件' + (p.sample && p.sample.length ? '<div class="hint">例：' + p.sample.map(esc).join('、') + '</div>' : '')
        + (staff() ? '' : '<div class="warn">要先在上面選「匯入人員」</div>');
    }
    var b = '<span class="tag">蝦皮</span><b>' + esc(p.shop) + '</b>　' + esc(p.typeName) + '　' + fmt(p.rows) + (p.type === 'media_info' ? ' 個商品' : ' 列') + '<br>'
      + (f.result ? '<span class="ok">✅ 已更新：</span>' : '預覽：');
    if(p.type === 'media_info'){
      b += '圖片 ' + fmt(p.imageUpdated) + ' 張' + (p.coverFilled ? '（其中 ' + fmt(p.coverFilled) + ' 列用主商品圖補）' : '')
        + (!p.imageUpdated ? '<span class="hint">（圖都一樣；或這個賣場的銷售資訊還沒匯入）</span>' : '');
    } else {
      b += '更新 ' + fmt(p.updated) + '、新增 ' + fmt(p.added) + '、沒變 ' + fmt(p.unchanged) + '、<span class="warn">價格有變 ' + fmt(p.priceChanged) + '</span>'
        + (p.noSku ? '、沒貨號略過 ' + fmt(p.noSku) : '');
    }
    if(!f.result && p.priceSamples && p.priceSamples.length) b += '<div class="hint">例：' + p.priceSamples.slice(0, 4).map(esc).join('　') + '</div>';
    return b;
  }
  function sumHtml(){
    if(prog) return '<div class="sum" style="background:#e8f0fe;border-color:#1a73e8">⏳ 寫入中　第 ' + prog.i + '／' + prog.n + ' 個檔：<b>' + esc(prog.name) + '</b><br><span class="hint">請不要關掉這個視窗；蝦皮大檔一個約 1 分鐘</span></div>';
    if(!done) return '';
    var s = done, parts = [];
    if(s.tr) parts.push('調撥單 ' + s.tr + ' 個檔：' + fmt(s.trItems) + ' 個品項、共 ' + fmt(s.trQty) + ' 件');
    if(s.sales) parts.push('蝦皮銷售資訊 ' + s.sales + ' 個檔：更新 ' + fmt(s.updated) + '、新增 ' + fmt(s.added) + '、價格有變 ' + fmt(s.price));
    if(s.media) parts.push('蝦皮媒體資訊 ' + s.media + ' 個檔：圖片 ' + fmt(s.img) + ' 張' + (s.cover ? '（其中 ' + fmt(s.cover) + ' 列用主商品圖補）' : ''));
    var head = s.bad
      ? '<div class="sum" style="background:#fce8e6;border-color:#c5221f"><b style="color:#c5221f">⚠ 有 ' + s.bad + ' 個檔沒成功</b>（其他 ' + s.ok + ' 個已寫好），看下面紅字'
      : '<div class="sum" style="background:#e6f4ea;border-color:#188038"><b style="color:#188038;font-size:16px">✅ 全部匯入完成（' + s.ok + ' 個檔）</b>';
    return head + (parts.length ? '<br>' + parts.join('<br>') : '') + '<br><span class="hint">完成時間 ' + esc(s.at) + '</span></div>';
  }
  function render(){
    sortFiles(files);
    $('sum').innerHTML = sumHtml();
    $('list').innerHTML = files.map(function(f){ return '<div class="f"><b>' + esc(f.name) + '</b><br>' + fileBody(f) + '</div>'; }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('[data-dup]'), function(cb){
      cb.addEventListener('change', function(){
        var f = files.filter(function(x){ return x.id === cb.getAttribute('data-dup'); })[0];
        if(!f) return;
        f.allowDup = cb.checked;
        if(cb.checked) preview(f);
      });
    });
    var ready = files.filter(isReady);
    var needStaff = ready.some(function(f){ return f.preview.kind === 'transfer'; }) && !staff();
    var btn = $('apply');
    btn.disabled = busy || !ready.length || needStaff || files.some(function(f){ return f.st; });
    btn.textContent = busy ? '寫入中…' : (ready.length ? (needStaff ? '先選匯入人員' : '確認匯入（' + ready.length + ' 個檔）')
      : (done && !done.bad ? '已全部匯入完成' : '確認匯入'));
  }
  // CSV：ERP 常匯出 Big5。先當 UTF-8 解，解不了（不是合法 UTF-8）就當 Big5
  function csvText(buf){
    try{ return new TextDecoder('utf-8', {fatal: true}).decode(buf); }
    catch(e){ return new TextDecoder('big5').decode(buf); }
  }
  function toRows(wb){
    var ws = wb.Sheets[wb.SheetNames[0]];
    var rows = XLSX.utils.sheet_to_json(ws, {header: 1, raw: false, defval: ''});
    return rows.map(function(r){ var n = r.length; while(n > 0 && String(r[n - 1]) === '') n--; return r.slice(0, n).map(function(v){ return String(v); }); });
  }
  function readOne(name, buf){
    if(/\.csv$/i.test(name)) return toRows(XLSX.read(csvText(buf), {type: 'string'}));
    return toRows(XLSX.read(buf, {type: 'array'}));
  }
  function unzip(buf){
    var c = XLSX.CFB.read(new Uint8Array(buf), {type: 'array'}), out = [];
    c.FileIndex.forEach(function(f, i){
      var full = String(c.FullPaths[i] || ''), base = full.split('/').pop();
      if(f.type !== 2 || !f.content || !/\.(xlsx?|csv)$/i.test(base) || /(^|\/)(__MACOSX|\.)/.test(full.replace(/^Root Entry\//, ''))) return;
      out.push({name: base, zipBytes: f.content});
    });
    return out.sort(function(a, b){ return a.name.localeCompare(b.name, 'zh-TW', {numeric: true}); });
  }
  var seq = 0;
  async function preview(f){
    f.st = '預覽中…'; f.preview = null; f.error = null; render();
    try{
      var r = await run('fileDialogPreview', {name: f.name, values: f.values, staffName: staff(), allowDup: !!f.allowDup});
      if(r && (r.ok || r.blocked)) f.preview = r; else f.error = (r && r.error) || '預覽失敗';
    }catch(e){ f.error = '預覽失敗：' + (e && e.message || e); }
    f.st = ''; render();
  }
  async function add(list){
    list = Array.prototype.slice.call(list || []);
    if(!list.length) return;
    try{ await loadLib(0); }catch(e){ alert(e.message); return; }
    var items = [];
    for(var j = 0; j < list.length; j++){
      var z = list[j];
      if(/\.zip$/i.test(z.name)){
        try{
          var inner = unzip(await z.arrayBuffer());
          if(!inner.length) files.push({id: 'f' + (++seq), name: z.name, error: '壓縮檔裡沒有 .xlsx／.xls／.csv 檔'});
          inner.forEach(function(x){ items.push({name: z.name + ' › ' + x.name, bytes: x.zipBytes}); });
        }catch(e){ files.push({id: 'f' + (++seq), name: z.name, error: '解不開這個壓縮檔：' + (e && e.message || e)}); }
      } else items.push({name: z.name, file: z});
    }
    render();
    for(var i = 0; i < items.length; i++){
      var it = items[i], f = {id: 'f' + (++seq), name: it.name, st: '讀取中…'};
      files.push(f); render();
      if(!/\.(xlsx?|csv)$/i.test(it.name)){ f.st = ''; f.error = '只收 .xlsx／.xls／.csv／.zip 檔'; render(); continue; }
      try{ f.values = readOne(it.name, it.bytes ? it.bytes : await it.file.arrayBuffer()); }
      catch(e){ f.st = ''; f.error = '讀不了這個檔：' + (e && e.message || e) + (/\.xls$/i.test(it.name) ? '（舊版 .xls 要能連到 cdnjs 才讀得了，或在 Excel 另存成 .xlsx）' : ''); render(); continue; }
      await preview(f);
    }
  }
  async function apply(){
    var ready = sortFiles(files.filter(isReady));
    if(!ready.length) return;
    var trN = ready.filter(function(f){ return f.preview.kind === 'transfer'; }).length;
    if(!confirm('確定匯入 ' + ready.length + ' 個檔？' + (trN ? '\n調撥單 ' + trN + ' 個（匯入人員：' + staff() + '）' : '')
      + (ready.length - trN ? '\n蝦皮資料 ' + (ready.length - trN) + ' 個（寫進「貨號對應選項」）' : ''))) return;
    busy = true; done = null;
    var s = {ok: 0, bad: 0, tr: 0, trItems: 0, trQty: 0, sales: 0, media: 0, updated: 0, added: 0, price: 0, img: 0, cover: 0, at: ''};
    for(var i = 0; i < ready.length; i++){
      var f = ready[i];
      prog = {i: i + 1, n: ready.length, name: f.name};
      f.st = '匯入中…'; render();
      try{
        var r = await run('fileDialogImport', {name: f.name, values: f.values, staffName: staff(), allowDup: !!f.allowDup});
        if(r && r.ok){ f.result = r; f.values = null; }
        else if(r && r.blocked){ f.preview = r; }
        else f.error = (r && (r.error || r.msg)) || '匯入失敗';
      }catch(e){ f.error = '匯入失敗：' + (e && e.message || e) + '（可以再按一次確認，已經寫進去的不會重複）'; }
      f.st = '';
      if(f.result){
        s.ok++;
        if(f.result.kind === 'transfer'){ s.tr++; s.trItems += f.result.n || 0; s.trQty += f.result.totalQty || 0; }
        else if(f.result.type === 'media_info'){ s.media++; s.img += f.result.imageUpdated || 0; s.cover += f.result.coverFilled || 0; }
        else { s.sales++; s.updated += f.result.updated || 0; s.added += f.result.added || 0; s.price += f.result.priceChanged || 0; }
      } else s.bad++;
      render();
    }
    s.at = new Date().toLocaleString('zh-TW', {hour12: false});
    prog = null; done = s; busy = false; render();
    $('sum').scrollIntoView({block: 'start'});
  }
  var drop = $('drop'), pick = $('pick');
  drop.addEventListener('click', function(){ pick.click(); });
  pick.addEventListener('change', function(){ add(pick.files); pick.value = ''; });
  ['dragenter', 'dragover'].forEach(function(ev){ drop.addEventListener(ev, function(e){ e.preventDefault(); drop.classList.add('over'); }); });
  ['dragleave', 'drop'].forEach(function(ev){ drop.addEventListener(ev, function(e){ e.preventDefault(); drop.classList.remove('over'); }); });
  drop.addEventListener('drop', function(e){ add(e.dataTransfer && e.dataTransfer.files); });
  $('staff').addEventListener('change', function(){ try{ localStorage.setItem('fileDialogStaff', staff()); }catch(e){} render(); });
  $('apply').addEventListener('click', apply);
  $('clear').addEventListener('click', function(){ if(busy) return; files = []; done = null; render(); });
  $('close').addEventListener('click', function(){
    if(busy && !confirm('還在寫入中，關掉視窗不會中斷後端，但看不到結果。確定要關？')) return;
    google.script.host.close();
  });
  // 人員名單（記住上次選的人）
  run('fileDialogStaff', null).then(function(list){
    var sel = $('staff'), last = '';
    try{ last = localStorage.getItem('fileDialogStaff') || ''; }catch(e){}
    (list || []).forEach(function(n){ var o = document.createElement('option'); o.value = n; o.textContent = n; sel.appendChild(o); });
    if(last && (list || []).indexOf(last) >= 0) sel.value = last;
    render();
  }, function(){});
  render();
}

// 賣場清單跟[[reference_shopee_shop_ids]]記的一致，這裡另外存一份給下拉選單用
// （下拉選單要顯示中文名稱給人選，實際比對用ID）。
const SHOPEE_SHOPS = [
  {id:'875898924', name:'秀山莊'}, {id:'1451255398', name:'XLAND'},
  {id:'198785670', name:'青森戶外'}, {id:'820820755', name:'MCED'}, {id:'174330525', name:'ODM'},
  // ODM V2（2026-12-10 使用者）：ODM 的第二個賣場，庫存跟商品資料都跟 ODM 共用
  // （ODM士林倉、三相之力、山物獵人網購倉、門外漢門市倉）。資料照樣存自己的賣場ID——
  // 商品連結 shopee.tw/product/{賣場ID}/{商品ID} 要用它自己的，查售價也會分開列出 ODM／ODM V2 兩個價格。
  {id:'1192278230', name:'ODM V2', sameStockAs:'ODM'}
];





// ================= 蝦皮資料更新：APP 拖檔案進來（2026/12/10）=================
// 原本要把匯出檔整塊貼到兩個分頁、手選賣場、再勾選；五個檔就要做五次。
// 而且舊的寫法是一格一格寫，2 萬列會超過 Apps Script 6 分鐘上限。
// 這裡改成：APP 端讀 xlsx（SheetJS），把整份內容送上來；後端自己認檔案種類跟賣場，
// 目標表整片讀一次、在記憶體裡比對、再整段寫回。
//
// 認賣場：蝦皮匯出檔第 2 列是「sales_info／media_info, 雜湊, 0, 賣場ID, 篩選條件」，
// 第 4 欄就是賣場ID（秀山莊 875898924），對 SHOPEE_SHOPS 就知道是哪個賣場，不用人選。
const SHOPEE_FILE_TYPES = {sales_info: '銷售資訊', media_info: '媒體資訊'};
function shopeeDetect_(values){
  for(let r = 0; r < Math.min(values.length, 6); r++){
    const a = String((values[r] || [])[0] || '').trim();
    if(/^[a-z_]+_info$/.test(a)){
      const shopId = String(values[r][3] || '').trim();
      const shop = SHOPEE_SHOPS.find(function(x){ return x.id === shopId; });
      return {type: a, typeName: SHOPEE_FILE_TYPES[a] || a, shopId: shopId, shopName: shop ? shop.name : ''};
    }
  }
  return null;
}
function shopeeHeaderIdx_(values, required, maxScan){
  for(let r = 0; r < Math.min(values.length, maxScan || 15); r++){
    const set = {};
    (values[r] || []).forEach(function(c){ set[String(c || '').trim()] = true; });
    if(required.every(function(l){ return set[l]; })) return r;
  }
  return -1;
}
// sales_info：規則跟舊的貼上分頁流程一樣（選項貨號優先、規格逗號切兩階、選項序號＝第一次出現的順序）
function parseShopeeSalesValues_(values){
  const required = ['商品ID', '商品選項ID', '商品規格名稱', '價格'];
  const h = shopeeHeaderIdx_(values, required);
  if(h < 0) return {ok:false, error:'找不到表頭列（需要：' + required.join('／') + '）'};
  const headers = values[h].map(function(x){ return String(x || '').trim(); });
  const idx = {};
  ['商品ID','商品名稱','商品選項ID','商品規格名稱','主商品貨號','商品選項貨號','價格'].forEach(function(k){ idx[k] = headers.indexOf(k); });
  if(idx['商品選項貨號'] < 0 && idx['主商品貨號'] < 0) return {ok:false, error:'找不到「商品選項貨號」也找不到「主商品貨號」'};
  const get = function(row, k){ return idx[k] >= 0 ? row[idx[k]] : ''; };
  const seqCounter = {}, nextSeq = {}, records = [];
  let noSku = 0, total = 0;
  for(let i = h + 1; i < values.length; i++){
    const row = values[i] || [];
    const productId = String(get(row, '商品ID') || '').trim();
    if(!/^\d+$/.test(productId)) continue;   // 表頭下面的「必填／說明」列、空列
    total++;
    const sku = String(get(row, '商品選項貨號') || '').trim() || String(get(row, '主商品貨號') || '').trim();
    if(!sku){ noSku++; continue; }
    const specRaw = String(get(row, '商品規格名稱') || '').trim();
    const segs = specRaw ? specRaw.split(',').map(function(x){ return x.trim(); }) : [];
    let optionName = '', secondTier = '', matchType = '無規格(單一SKU)';
    if(segs.length === 1){ optionName = segs[0]; matchType = '完全相符'; }
    else if(segs.length >= 2){ optionName = segs[0]; secondTier = segs.slice(1).join(','); matchType = '第一階相符'; }
    if(!seqCounter[productId]) seqCounter[productId] = {};
    if(!nextSeq[productId]) nextSeq[productId] = 1;
    if(optionName && !seqCounter[productId][optionName]) seqCounter[productId][optionName] = nextSeq[productId]++;
    const seq = optionName ? seqCounter[productId][optionName] : nextSeq[productId];
    const priceTxt = String(get(row, '價格') || '').replace(/,/g, '').trim();
    records.push({sku: sku, itemId: productId, itemName: String(get(row, '商品名稱') || '').trim(),
      modelId: String(get(row, '商品選項ID') || '').trim(), specName: specRaw, seq: seq, optionName: optionName,
      secondTier: secondTier, price: (priceTxt !== '' && !isNaN(Number(priceTxt))) ? Number(priceTxt) : priceTxt, matchType: matchType});
  }
  return {ok:true, records: records, noSku: noSku, totalRows: total};
}
// media_info：option_N_for_variation_1（選項名稱）／option_image_N_for_variation_1（圖）成對。
// 這些英文欄名在第 1 列（中文表頭在第 3 列），所以掃前幾列找。
// 蝦皮實際匯出的欄名帶 et_title_ 前綴（et_title_option_1_for_variation_1），兩種都認——
// 2026-12-10 用使用者的真實檔案（秀山莊 3,168 個商品）才發現只認沒前綴的，一張圖都讀不到。
// 另外收主商品圖片（ps_item_cover_image／主商品圖片）：沒有選項圖的列（單一規格商品、或那個選項沒放圖）用它補。
function parseShopeeMediaValues_(values){
  const scan = Math.min(values.length, 8);
  let pidCol = -1, coverCol = -1, dataFrom = -1;
  const pairCols = [];
  for(let r = 0; r < scan; r++){
    const hs = (values[r] || []).map(function(x){ return String(x || '').trim(); });
    if(pidCol < 0){ const c = hs.indexOf('商品ID'); if(c >= 0){ pidCol = c; dataFrom = r + 1; } }
    if(pidCol < 0){ const c = hs.indexOf('et_title_product_id'); if(c >= 0) pidCol = c; }
    if(coverCol < 0){
      const c = hs.indexOf('ps_item_cover_image') >= 0 ? hs.indexOf('ps_item_cover_image') : hs.indexOf('主商品圖片');
      if(c >= 0) coverCol = c;
    }
    if(!pairCols.length){
      hs.forEach(function(hh, c){
        const m = /^(et_title_)?option_(\d+)_for_variation_1$/.exec(hh);
        if(!m) return;
        let imgCol = hs.indexOf((m[1] || '') + 'option_image_' + m[2] + '_for_variation_1');
        if(imgCol < 0) imgCol = hs.indexOf('option_image_' + m[2] + '_for_variation_1');
        if(imgCol >= 0) pairCols.push({nameCol: c, imgCol: imgCol});
      });
    }
  }
  if(pidCol < 0 || (!pairCols.length && coverCol < 0)) return {ok:true, byProduct: {}, cover: {}, products: 0};
  const byProduct = {}, cover = {};
  for(let i = Math.max(dataFrom, 1); i < values.length; i++){
    const row = values[i] || [];
    const pid = String(row[pidCol] || '').trim();
    if(!/^\d+$/.test(pid)) continue;
    const map = byProduct[pid] || (byProduct[pid] = {});
    pairCols.forEach(function(p){
      const name = String(row[p.nameCol] || '').trim(), img = String(row[p.imgCol] || '').trim();
      if(name && img && !map[name]) map[name] = img;
    });
    if(coverCol >= 0){ const cv = String(row[coverCol] || '').trim(); if(/^https?:\/\//.test(cv) && !cover[pid]) cover[pid] = cv; }
  }
  return {ok:true, byProduct: byProduct, cover: cover, products: Object.keys(byProduct).length};
}
// 蝦皮匯入不拿全域寫入鎖（2026-12-10）：它只寫另一份檔案（貨號對應選項），跟訂單、揀貨、儲位無關，
// 但一個檔實測要寫 35～52 秒。拿全域鎖的那幾分鐘，揀貨、完成出貨全部排隊（系統紀錄：等 11～24 秒），
// APP 這邊 40 秒等不到回應就顯示「更新失敗」——其實後端都寫完了。
// 只擋「兩個匯入同時跑」（原本用文件鎖，2026-12-16 讓給改儲位，改用「進行中」標記）。
function shopeeImportLocked_(body){
  // 文件鎖讓給改儲位（2026-12-16）。蝦皮匯入很少、通常一個人在做，用「進行中」標記擋兩個匯入同時寫就夠了。
  const cache = CacheService.getScriptCache();
  const KEY = 'shopeeImportBusyV1';
  if(cache.get(KEY)) return {ok:false, error:'另一個蝦皮檔還在寫入，等它寫完再按一次確認（已經寫進去的不會重複）'};
  cache.put(KEY, String(Date.now()), 600);
  try{ return shopeeApplyFile_(body, false); }
  finally{ try{ cache.remove(KEY); }catch(e){} }
}

// 一個檔案一次呼叫。dryRun＝只算會怎麼變，不寫入（APP 先預覽給人看）。
function shopeeApplyFile_(body, dryRun){
  const values = body && body.values;
  const fname = String((body && body.name) || '').slice(0, 80);
  if(!Array.isArray(values) || values.length < 2) return {ok:false, name: fname, error:'檔案是空的'};
  const det = shopeeDetect_(values);
  if(!det) return {ok:false, name: fname, error:'認不得這個檔案：前幾列沒有 sales_info／media_info，不像蝦皮「批次更新」匯出檔'};
  if(!det.shopName) return {ok:false, name: fname, error:'不認得的賣場代碼 ' + det.shopId + '（系統裡的賣場：' + SHOPEE_SHOPS.map(function(x){ return x.name + ' ' + x.id; }).join('、') + '）'};
  if(det.type !== 'sales_info' && det.type !== 'media_info'){
    return {ok:false, name: fname, shop: det.shopName, error:'「' + det.type + '」這種檔案用不到，只收「銷售資訊」與「媒體資訊」'};
  }
  const parsed = det.type === 'sales_info' ? parseShopeeSalesValues_(values) : parseShopeeMediaValues_(values);
  if(!parsed.ok) return {ok:false, name: fname, shop: det.shopName, error: parsed.error};

  const target = openSheetMemo_(SPEC_IMAGE_SOURCE_ID);
  const sh = target.getSheetByName(SPEC_IMAGE_TAB) || target.getSheets()[0];
  const H = ODM_EXPECTED_HEADER, n = H.length;
  const header = sh.getRange(1, 1, 1, n).getValues()[0].map(function(x){ return String(x || '').trim(); });
  if(JSON.stringify(header) !== JSON.stringify(H)) return {ok:false, name: fname, error:'目標「' + SPEC_IMAGE_TAB + '」表頭跟預期不符，中止（怕欄位對錯）'};
  const c = {}; H.forEach(function(h, i){ c[h] = i; });
  const last = sh.getLastRow();
  const data = last >= 2 ? sh.getRange(2, 1, last - 1, n).getValues() : [];
  const shopId = det.shopId, shopName = det.shopName;
  const S = function(v){ return String(v == null ? '' : v).trim(); };
  const bySku = {};
  data.forEach(function(row, i){ if(S(row[c['賣場ID']]) === shopId){ const k = S(row[c['商品選項貨號']]); if(k && bySku[k] === undefined) bySku[k] = i; } });

  const changed = {}, appends = [];
  let updated = 0, added = 0, unchanged = 0, priceChanged = 0, imageUpdated = 0, coverFilled = 0;
  const priceSamples = [];
  if(det.type === 'sales_info'){
    const appendIdx = {};
    parsed.records.forEach(function(rec){
      const want = {'賣場ID': shopId, '賣場名稱': shopName, '商品ID': rec.itemId, '商品名稱': rec.itemName, '商品選項ID': rec.modelId,
        '商品規格名稱': rec.specName, '選項序號': rec.seq, '選項名稱': rec.optionName, '第二階規格': rec.secondTier,
        '商品選項貨號': rec.sku, '價格': rec.price, '對應方式': rec.matchType};
      let row = null, isNew = false;
      if(bySku[rec.sku] !== undefined) row = data[bySku[rec.sku]];
      else if(appendIdx[rec.sku] !== undefined) row = appends[appendIdx[rec.sku]];
      else { row = new Array(n).fill(''); isNew = true; }
      let diff = false;
      Object.keys(want).forEach(function(k){
        const cur = row[c[k]], nv = want[k];
        const same = k === '價格' ? (S(cur) !== '' && S(nv) !== '' && Number(cur) === Number(nv)) || S(cur) === S(nv) : S(cur) === S(nv);
        if(!same){
          if(k === '價格' && !isNew && S(cur) !== ''){
            priceChanged++;
            if(priceSamples.length < 15) priceSamples.push(rec.sku + '：' + S(cur) + ' → ' + S(nv));
          }
          row[c[k]] = nv; diff = true;
        }
      });
      if(isNew){ appendIdx[rec.sku] = appends.length; appends.push(row); added++; }
      else if(bySku[rec.sku] !== undefined){ if(diff){ changed[bySku[rec.sku]] = true; updated++; } else unchanged++; }
    });
  }else{
    const cover = parsed.cover || {};
    data.forEach(function(row, i){
      if(S(row[c['賣場ID']]) !== shopId) return;
      const pid = S(row[c['商品ID']]);
      const m = parsed.byProduct[pid] || {};
      const img = m[S(row[c['選項名稱']])];
      if(img && img !== S(row[c['選項圖片']])){ row[c['選項圖片']] = img; changed[i] = true; imageUpdated++; }
      else if(!img && !S(row[c['選項圖片']]) && cover[pid]){
        // 這個選項沒有自己的圖、格子也是空的：放主商品圖，APP 才不會顯示「無圖」。已經有圖的不蓋。
        row[c['選項圖片']] = cover[pid]; changed[i] = true; imageUpdated++; coverFilled++;
      }
    });
  }

  const changedIdx = Object.keys(changed).map(Number);
  if(!dryRun){
    if(changedIdx.length){
      const lo = Math.min.apply(null, changedIdx), hi = Math.max.apply(null, changedIdx);
      ODM_TEXT_COLS.forEach(function(col){ sh.getRange(lo + 2, col, hi - lo + 1, 1).setNumberFormat('@'); });
      sh.getRange(lo + 2, 1, hi - lo + 1, n).setValues(data.slice(lo, hi + 1));
    }
    if(appends.length){
      const start = sh.getLastRow() + 1;
      ODM_TEXT_COLS.forEach(function(col){ sh.getRange(start, col, appends.length, 1).setNumberFormat('@'); });
      sh.getRange(start, 1, appends.length, n).setValues(appends);
    }
    if(changedIdx.length || appends.length){
      try{ specSkuIndexCacheClear_(); }catch(e){}
      try{
        const keys = det.type === 'sales_info' ? parsed.records.map(function(r){ return priceResultCacheKey_(r.sku); }) : [];
        for(let i = 0; i < keys.length; i += 500) CacheService.getScriptCache().removeAll(keys.slice(i, i + 500));
      }catch(e){}
    }
    try{
      appendSysLog_('蝦皮資料更新', '', '', shopName + '　' + det.typeName + '　' + fname + '　更新 ' + updated + '、新增 ' + added
        + '、價格有變 ' + priceChanged + '、圖片 ' + imageUpdated + (coverFilled ? '（其中 ' + coverFilled + ' 列用主商品圖補）' : ''));
    }catch(e){}
  }
  return {ok:true, dryRun: !!dryRun, name: fname, shop: shopName, shopId: shopId, type: det.type, typeName: det.typeName,
    rows: det.type === 'sales_info' ? parsed.totalRows : parsed.products, noSku: parsed.noSku || 0,
    updated: updated, added: added, unchanged: unchanged, priceChanged: priceChanged, priceSamples: priceSamples, imageUpdated: imageUpdated, coverFilled: coverFilled, products: parsed.products};
}



// ================= 門市商品盤點 =================
// 需求：兩家門市（中華門市倉、門外漢門市倉）現場清點，掃到哪算哪，盤完跟庫存表對帳
// 產出差異表。刻意「不回寫」任何既有庫存欄位——盤點只負責呈現事實，要不要調整庫存
// 是人的決定，而且「文山核對 工作區」使用者交代過唯讀。
//
// 門市庫存的來源：「山物倉地圖 / 庫存表」，欄位佈局
//   A品號 B品名 C規格 D ODM士林倉 E三相之力 F山物獵人網購倉
//   G中華門市倉 H門外漢門市倉 I網購庫存倉 J總倉 K商品在途倉 L總計
// 不直接開那份外部試算表（實測開一次 350~570ms），改讀既有的鏡像分頁
// LOC_SYNC_TAB「山物地圖(快取)」——它是同一套欄位佈局，現有的
// LOC_SYNC_STOCK_COLS=[9,10]（I、J）正好可以互相驗證對照沒算錯。
// 上游「國際碼對照表」還沒收進去的品號，品名補在這張。詳見 namePatchMap_。
const SHEET_NAME_PATCH = '品名補充';

// ---------------- 條碼補充（現場教一次就記住） ----------------
// 從山物倉、ODM 門市調回來的商品，很多國際碼不在「國際碼對照表」裡（11/19 查過：
// 那幾個掃不到的碼只出現在廠商的訂貨檔裡，ERP 庫存匯出檔與調撥單也都沒有國際碼欄位）。
// 系統裡沒有任何一份資料能自動補齊，所以改成：驗收時認不得，讓驗收人從待驗收清單
// 點出是哪一件——那一刻有調撥單當依據，候選只有幾十件，人一看就知道——然後記在這張表。
// 之後出貨、揀貨、盤點、儲位、查價都認得。
//
// 這張表跟「品名補充」同一個原則：上游優先。國際碼對照表裡已經有的條碼不會被這裡蓋掉，
// 等上游補齊了，這裡那一筆就自動不起作用。記錯了直接刪那一列即可。
const SHEET_BARCODE_PATCH = '條碼補充';
const BARCODE_PATCH_HEADER = ['條碼', '品號', '品名', '綁定人', '綁定時間', '來源', '備註'];

// 同一個國際碼常有好幾種寫法：UPC-A 12 碼、前面補 0 的 EAN-13、GTIN-14，
// 以及掃描槍或試算表把開頭的 0 吃掉後的 11 碼（11/02 實際掃到過 43619147155）。
// 全部展開成同一組，任何一種寫法都對得到。不是純數字的照原樣。
function barcodeVariants_(code){
  const c = String(code||'').trim();
  if(!c) return [];
  if(!/^\d+$/.test(c)) return [c];
  const core = c.replace(/^0+/, '');
  if(!core) return [c];
  const out = {}; out[c] = 1; out[core] = 1;
  [12, 13, 14].forEach(function(n){ if(core.length < n) out[('00000000000000' + core).slice(-n)] = 1; });
  return Object.keys(out);
}

function barcodePatchRows_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_BARCODE_PATCH);
  if(!sh) return [];
  const last = sh.getLastRow();
  if(last < 2) return [];
  return sh.getRange(2, 1, last - 1, 3).getValues().map(function(r){
    return {code: String(r[0]||'').trim(), sku: String(r[1]||'').trim(), name: String(r[2]||'').trim()};
  }).filter(function(x){ return x.code && x.sku; });
}

// 給前端：條碼補充表的全部內容（不拿鎖）。前端合併進自己的條碼對照。
function getBarcodePatch(){
  return {ok:true, items: barcodePatchRows_().map(function(x){ return {code: x.code, sku: x.sku}; })};
}

// 現場綁定一個條碼到品號。
// 擋三種情況：條碼看起來不像條碼、上游已經把它對到別的品號（不能蓋）、補充表裡已經
// 對到別的品號（要人先去表裡確認哪個對，不能悄悄改掉）。
function bindBarcode(body){
  const code = String((body && body.code) || '').trim();
  const sku = String((body && body.sku) || '').trim();
  const who = String((body && body.staffName) || (body && body.staffId) || '').trim();
  if(!code || !sku) return {ok:false, error:'缺少條碼或品號'};
  if(/\s/.test(code) || code.length > 40 || /:\/\//.test(code)) return {ok:false, error:'這看起來不是商品條碼：' + code};
  const vars = barcodeVariants_(code);
  // 上游（國際碼對照表）
  const up = barcodeToSkuMap_({skipPatch: true});
  for(let i = 0; i < vars.length; i++){
    const hit = up[vars[i]];
    // 包含「掃到的其實是另一件商品的品號」：那也不能拿來當這件的條碼
    if(hit && hit.sku && hit.sku !== sku){
      return {ok:false, reason:'conflict', existing: hit.sku, error:'這個條碼在國際碼對照表裡已經是 ' + hit.sku};
    }
    if(hit && hit.sku === sku) return {ok:true, duplicate:true};
  }
  const rows = barcodePatchRows_();
  for(let i = 0; i < rows.length; i++){
    if(vars.indexOf(rows[i].code) < 0) continue;
    if(rows[i].sku === sku) return {ok:true, duplicate:true};
    return {ok:false, reason:'conflict', existing: rows[i].sku,
            error:'「條碼補充」表裡這個條碼已經記成 ' + rows[i].sku + '，請先到表裡確認哪一個才對'};
  }
  const sh = getSheet(SHEET_BARCODE_PATCH, BARCODE_PATCH_HEADER);
  const start = sh.getLastRow() + 1;
  sh.getRange(start, 1, 1, 2).setNumberFormat('@');     // 條碼、品號一律文字，開頭的 0 才不會被吃掉
  sh.getRange(start, 1, 1, BARCODE_PATCH_HEADER.length).setValues([[
    code, sku, String((body && body.name) || '').trim(), who, nowStamp_(),
    String((body && body.source) || '').trim(), String((body && body.note) || '').trim()]]);
  return {ok:true, code: code, sku: sku};
}
const NAME_PATCH_HEADER = ['品號','品名','規格','備註'];

const SHEET_COUNT_SESSION = '盤點場次';
const SHEET_COUNT_DETAIL  = '盤點明細';
const COUNT_SESSION_HEADER = ['sessionId','countStore','counterId','counterName','startedAt','endedAt',
  'countStatus','countScannedQty','countItemCount','countDiffCount','firstDetailRow','note'];
// otherStock 刻意加在「最後面」而不是插在 countResult 後面。
// 插在中間的話，既有資料列的欄位會整排錯位——表頭往後移了，但舊列沒有動，
// 於是舊列的「首次掃描」會出現在「其他據點庫存」底下。加在尾端，舊列只是這一欄空白。
const COUNT_DETAIL_HEADER = ['sessionId','countStore','sku','baseName','spec','countScanned',
  'countExpected','countDiff','countResult','firstScanAt','lastScanAt','otherStock'];
// 庫存表的欄位名稱跟實際門市名稱不是一對一，對照由使用者提供：
//   D ODM士林倉      → ODM-士林門市
//   E 三相之力        → ODM-台中門市
//   F 山物獵人網購倉  → ODM-網路倉庫        （倉庫，不是門市）
//   G 中華門市倉      → 秀山莊-中華門市
//   H 門外漢門市倉    → ODM-台南門市
//   I 網購庫存倉      → 秀山莊通路-網路倉庫  （倉庫，不是門市）
//   J 總倉            → 秀山莊通路-網路倉庫  （倉庫，不是門市）
//   P 台南總倉        → 使用者未指定對照，先不列入
//
// 欄名跟門市名對不起來是常態（「三相之力」是台中、「門外漢」是台南），所以這張對照
// 表一定要寫死在程式裡、而且 from 要留著原始欄名——之後有人看到「三相之力」不會
// 知道那是台中門市，沒有這行註解就只能去問人。
//
// cols 是陣列而不是單一欄號：目前每家門市剛好各對一欄，但來源表把同一家店分成兩欄
// 記錄是隨時可能發生的事（第一版對照表就曾經把 E 和 H 都指向台中），留著加總能力
// 不用付任何代價，真的發生時改這一行就好。
// 兩個「網路倉庫」不列進盤點選單：那是倉庫不是門市，這個功能是門市盤點。
// 直接讀使用者指定的來源，不走鏡像。
// 原本為了省「開外部試算表 350~570ms」而讀既有的鏡像分頁「山物地圖(快取)」，
// 但 2026-10-15 實測那個鏡像是空的（getLastRow() < 3），對帳會整個算不出來。
// 盤點一次只在「結束盤點」時讀一次庫存，半秒換不到這個風險。
// 山物倉地圖／庫存表：第1列表頭、第2列起資料，欄位佈局跟上面那張對照表一致。
const STORE_STOCK_SOURCE_ID = '1rVAAGPeTc3p4m0xpKLnByteYELW1imuhLPhJhTmbI_8';
const STORE_STOCK_TAB = '庫存表';
const STORE_STOCK_FIRST_ROW = 2;
// 鏡像還留著當備援：來源那份是別人的試算表（owner ec@outdoorman.co），
// 哪天被收回權限或改名時，至少還有一條路可以走，而不是整個功能停擺。
const STORE_STOCK_FALLBACK = {id: LOCMAP_SOURCE_ID, tab: LOC_SYNC_TAB, firstRow: LOC_SYNC_FIRST_ROW};

// 「這個品號在哪裡有貨」要看完整的 8 個庫存欄位，不是只有門市那 4 欄。
// I 網購庫存倉 與 J 總倉 的對照名稱相同（都是秀山莊通路-網路倉庫），所以顯示時
// 一律附上原始欄名，否則同一個名字出現兩次會看不懂是哪一欄。
// K 商品在途倉、P 台南總倉 使用者沒給對照，用原欄名並註明。
const LOCATION_DEFS = [
  {col: 4,  raw: 'ODM士林倉',      name: 'ODM-士林門市'},
  {col: 5,  raw: '三相之力',        name: 'ODM-台中門市'},
  {col: 6,  raw: '山物獵人網購倉',  name: 'ODM-網路倉庫'},
  {col: 7,  raw: '中華門市倉',      name: '秀山莊-中華門市'},
  {col: 8,  raw: '門外漢門市倉',    name: 'ODM-台南門市'},
  {col: 9,  raw: '網購庫存倉',      name: '秀山莊通路-網路倉庫'},
  {col: 10, raw: '總倉',            name: '秀山莊通路-網路倉庫'},
  {col: 11, raw: '商品在途倉',      name: '商品在途倉'},
  {col: 16, raw: '台南總倉',        name: '台南總倉'}
];
const STOCK_READ_COLS = 16;   // 讀到 P 欄，才涵蓋得到台南總倉

// 品號正規化：去掉空白與連字號、轉大寫。
// 「庫存表查無此品號」有一部分其實是格式差異造成的假陰性（大小寫、多一個空白），
// 那種情況下硬說「查無」等於把人引到錯的方向。先精準比對，比不到才用正規化再試一次，
// 並在結果裡註明是靠正規化對上的——不要讓人以為兩邊的品號長得一模一樣。
function normSku_(v){
  return String(v == null ? '' : v).replace(/[\s\-_]/g, '').toUpperCase();
}

// erpCsv：ERP 每日自動匯出的店別庫存檔，詳見 erpStockSnapshot_。
const STORE_DEFS = [
  {name: 'ODM-士林門市',    cols: [4], from: ['D ODM士林倉'],     erpCsv: 'odm_shilin.csv'},
  {name: 'ODM-台中門市',    cols: [5], from: ['E 三相之力'],       erpCsv: 'odm_taichung.csv'},
  {name: '秀山莊-中華門市', cols: [7], from: ['G 中華門市倉'],   erpCsv: 'xsz_zhonghua.csv'},
  {name: 'ODM-台南門市',    cols: [8], from: ['H 門外漢門市倉'], erpCsv: 'odm_tainan.csv'}
];

// ERP 每天自動把各店庫存匯成 CSV（sku,endQty）丟到這個資料夾。
//
// 為什麼需要它：山物倉地圖的庫存表約一週才更新一次。新進貨盤下去，
// 庫存表根本還沒收到那些品號，整批會變「庫存表查無此品號」、一筆差異都算不出來。
// 盤點的意義是當下抓出問題，等一週就沒用了。
//
// 誰新就信誰：兩邊的最後更新時間拿來比，用較新的那一份當帳上數量，
// 並把用了哪個來源、兩邊各是什麼時間，寫進場次的備註。
// 不預設哪一邊永遠對，是因為兩邊都壞過：庫存表慢更，而自動匯出也可能某天默默停掉
//（這套系統就有一個排程默默壞了 12 天沒人發現的前科）。
const ERP_STOCK_FOLDER_ID = '1bBMl_LcW3cm3SvYUg1fj_E7VtdaMcLoo';
// 匯出是每天跑的，所以超過兩天就代表排程停了，不是「舊一點」。
// 原本設 7 天太鬆：10/19 第一次用真資料跑，四個檔全停在 10/13、已經 6 天，
// 卻因為沒足 7 天而一聲不響——這就是「排程默默停掉」本人。
const ERP_STOCK_STALE_DAYS = 2;

// 讀一家店的 ERP 匯出檔。讀不到一律回報失敗，絕不拋錯——
// 對帳寧可退回只用庫存表，也不能因為一個輔助來源讓整個「結束盤點」挂掉。
function erpStockSnapshot_(store){
  const def = storeDef_(store);
  if(!def || !def.erpCsv) return {ok:false, error:'這家店沒有對應的 ERP 匯出檔'};
  try{
    const it = DriveApp.getFolderById(ERP_STOCK_FOLDER_ID).getFilesByName(def.erpCsv);
    if(!it.hasNext()) return {ok:false, error:'資料夾裡找不到 ' + def.erpCsv};
    const file = it.next();
    const rows = Utilities.parseCsv(file.getBlob().getDataAsString());
    const bySku = {};
    let n = 0;
    for(let i = 0; i < rows.length; i++){
      const sku = String((rows[i]||[])[0]||'').trim();
      if(!sku || sku.toLowerCase() === 'sku') continue;      // 跳過表頭
      if(bySku[sku] !== undefined) continue;                  // 重複只取第一筆
      bySku[sku] = countNum_((rows[i]||[])[1]);
      n++;
    }
    if(!n) return {ok:false, error:def.erpCsv + ' 裡沒有資料列'};
    return {ok:true, bySku: bySku, rows: n, fileName: def.erpCsv,
            updatedAt: file.getLastUpdated()};
  }catch(err){
    return {ok:false, error:String(err)};
  }
}

function fileUpdatedAt_(id){
  try{ return DriveApp.getFileById(id).getLastUpdated(); }catch(err){ return null; }
}
function daysAgo_(d){
  if(!d) return null;
  return Math.floor((Date.now() - d.getTime()) / 86400000);
}
const STORE_LIST = STORE_DEFS.map(function(d){ return d.name; });
function storeDef_(name){
  const want = String(name||'').trim();
  return STORE_DEFS.filter(function(d){ return d.name === want; })[0] || null;
}
// 「庫存表說有、但現場沒掃到」要不要列進差異表，預設「不要」。
//
// 本來預設是要的——理由是「不列出來等於盤了一半」。那個理由建立在「一次盤完整家店」
// 的假設上，而 2026-10-15 實測把假設打掉了：中華門市有 23,489 個品項有庫存，
// 士林 2,129、台中 3,886、台南 7,726。兩萬多個品項不可能一次盤完，所以在
// 「掃到哪算哪」這個模式下，沒掃到的絕大多數是「不在這次範圍內」，不是盤虧。
// 預設列出來的話，第一次盤完就會拿到一張兩萬多列、幾乎全是假盤虧的表——
// 那比不列還糟，因為真正的差異會被埋在裡面。
//
// 所以改成由呼叫端明確指定 includeUnscanned。真的要做全店盤點時才勾。
const COUNT_UNSCANNED_MAX = 25000;

// 條碼→品號。掃槍掃到的多半是國際碼，不是品號。
// 「條碼轉品號」分頁：B品號 C條碼 D品名（既有分頁，skuNameMap_ 也用它）。
// 兩邊都收進同一張表：掃國際碼或直接掃品號都要認得。
// 「品名補充」分頁：A品號 B品名 C規格 D備註。
//
// 為什麼另開一張而不直接往「條碼轉品號」貼：那張是 IMPORTRANGE 鏡像
//（A1 一條公式接到山物倉地圖的「國際碼對照表」），整張都是公式吐出來的陣列。
// 手貼資料進去輕則被拒絕，重則等來源變長、陣列展開撞到手貼的那幾列，
// 整張變 #REF!——而出貨掃描換貨號、揀貨、調撥驗收、盤點都轉這張表查品名，
// 一壞就是全系統同時查不到。
//
// 用途：上游主檔還沒收進去、但現場已經在掃的新貨。中華門市那一排
// Nalgene 水壶就是：ERP 有、貨在架上，但倉地圖還沒同步到。
function namePatchMap_(){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME_PATCH);
  const map = {};
  if(!sh) return map;                 // 還沒建這張表就當沒有，不是錯誤
  const last = sh.getLastRow();
  if(last < 2) return map;
  const vals = sh.getRange(2, 1, last - 1, 3).getValues();
  vals.forEach(function(r){
    const sku = String(r[0]||'').trim();
    if(!sku || map[sku]) return;
    map[sku] = {name: String(r[1]||'').trim(), spec: String(r[2]||'').trim()};
  });
  return map;
}

function barcodeToSkuMap_(opts){
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('條碼轉品號');
  const map = {};
  if(!sh) return map;
  const lastRow = sh.getLastRow();
  if(lastRow < 2) return map;
  const values = sh.getRange(2, 2, lastRow - 1, 3).getValues();
  values.forEach(function(r){
    const sku  = String(r[0]||'').trim();
    const code = String(r[1]||'').trim();
    const name = String(r[2]||'').trim();
    // 條碼的各種寫法（11／12／13／14 碼）都收，掃到哪一種都對得到
    barcodeVariants_(code).forEach(function(v){ if(!map[v]) map[v] = {sku: sku, name: name}; });
    if(sku  && !map[sku])  map[sku]  = {sku: sku, name: name};
  });
  // 現場綁定的條碼（條碼補充表）。上游優先：已經有的不蓋。
  if(!(opts && opts.skipPatch)){
    try{
      barcodePatchRows_().forEach(function(x){
        barcodeVariants_(x.code).forEach(function(v){ if(!map[v]) map[v] = {sku: x.sku, name: x.name}; });
      });
    }catch(err){ /* 補充表讀不到不能拖垮主流程 */ }
  }
  // 補充表只補鏡像沒有的。上游永遠優先——等「國際碼對照表」補齊了，
  // 這裡的補充就自動退場，不會變成兩個版本的品名在打架。
  try{
    const patch = namePatchMap_();
    Object.keys(patch).forEach(function(k){
      if(!map[k] && patch[k].name) map[k] = {sku: k, name: patch[k].name};
    });
  }catch(err){ /* 補充表讀不到不能拖垮主流程 */ }
  return map;
}

// 庫存表的「品號 → 列號」索引，掃描當下要拿品名用。
//
// 為什麼需要這個：條碼轉品號那張表只收「有建條碼對照的商品」。門市庫存裡有三萬多個
// 品號，絕大多數不在那張表上——手持機掃的如果是標籤上的品號本身（不是國際條碼），
// codeMap 就整個查不到，畫面上三十幾項全部顯示「查不到品名」。現場等於盲掃，
// 掃錯一整排貨架也看不出來。品名其實一直都在庫存表 B 欄，只是以前要等結束對帳才讀。
//
// 為什麼存「列號」不存「品名」：三萬八千筆品名序列化大約 2MB，塞 CacheService 太肥；
// 只存列號大約 850KB，分 20 片每片 42KB，安穩落在單片 100KB 上限內。
// 代價是每個沒命中的品號要多讀一列，但一批掃描通常只有幾個新品號。
const STOCK_SKU_INDEX_SHARDS = 20;
const STOCK_SKU_INDEX_TTL_SEC = 1800;
const STOCK_SKU_INDEX_PREFIX = 'stockIdxV1_';
const STOCK_NAME_LOOKUP_MAX = 50;   // 單一批次最多查幾個新品號，避免極端情況拖垮掃描

function stockSkuIndex_(open, forceRebuild){
  if(!forceRebuild){
    try{
      const cached = shardedCacheGet_(STOCK_SKU_INDEX_PREFIX, STOCK_SKU_INDEX_SHARDS);
      if(cached) return cached;
    }catch(err){ /* 快取讀不到就重建，不是錯誤 */ }
  }
  const n = open.lastRow - open.firstRow + 1;
  const col = open.sh.getRange(open.firstRow, 1, n, 1).getValues();
  const idx = {};
  for(let i = 0; i < col.length; i++){
    const k = String(col[i][0]||'').trim();
    if(k && idx[k] === undefined) idx[k] = open.firstRow + i;
  }
  try{ shardedCacheSet_(STOCK_SKU_INDEX_PREFIX, STOCK_SKU_INDEX_SHARDS, idx, STOCK_SKU_INDEX_TTL_SEC); }
  catch(err){ /* 存不進去只是這次沒加速到 */ }
  return idx;
}

// 從庫存表撈這幾個品號的品名與規格。查不到的就不回傳，呼叫端自己決定怎麼顯示。
//
// 索引是快取的，庫存表如果在這 30 分鐘內插刪過列，列號會對到別人身上。所以讀回來
// 一定要驗 A 欄是不是我們要的品號；對不上就重建索引再試一次。驗這一下很便宜，
// 而「安靜地顯示別人的品名」是現場最不該發生的事——人會照著錯的品名去改貨架。
function stockNamesForSkus_(skus){
  const out = {};
  if(!skus || !skus.length) return out;
  let open;
  try{ open = openStoreStockSheet_(); }catch(err){ return out; }
  if(!open || !open.ok) return out;

  const want = skus.slice(0, STOCK_NAME_LOOKUP_MAX);
  let idx;
  try{ idx = stockSkuIndex_(open, false); }catch(err){ return out; }
  let rebuilt = false;

  for(let i = 0; i < want.length; i++){
    const sku = want[i];
    let row = idx[sku];
    if(!row) continue;
    let v;
    try{ v = open.sh.getRange(row, 1, 1, 3).getValues()[0]; }catch(err){ continue; }
    if(String(v[0]||'').trim() !== sku){
      if(rebuilt) continue;                     // 重建過還是對不上就放棄這一個
      rebuilt = true;
      try{ idx = stockSkuIndex_(open, true); }catch(err){ return out; }
      row = idx[sku];
      if(!row) continue;
      try{ v = open.sh.getRange(row, 1, 1, 3).getValues()[0]; }catch(err){ continue; }
      if(String(v[0]||'').trim() !== sku) continue;
    }
    out[sku] = {baseName: String(v[1]||'').trim(), spec: String(v[2]||'').trim()};
  }
  return out;
}

function countNum_(v){
  const s = String(v == null ? '' : v).trim().replace(/,/g, '');
  if(s === '') return 0;
  const n = Number(s);
  return isNaN(n) ? 0 : n;
}

// 把整張庫存快取的「某一家門市」讀成一份快照。
// 一次 getRange 把 A~J 讀下來，不要每個品號各讀一列——盤完一次要查上百個品號，
// 逐列讀就是上百次 RPC。而且「沒掃到但庫存說有」那段本來就得整欄看過。
// 回傳第一個「真的有資料」的來源。只找得到分頁不算數——鏡像那張分頁一直都在，
// 只是裡面是空的，而「分頁存在但沒資料」正是會讓對帳安靜地算出一堆假差異的情況。
function openStoreStockSheet_(){
  const tried = [];
  const candidates = [
    {id: STORE_STOCK_SOURCE_ID, tab: STORE_STOCK_TAB, firstRow: STORE_STOCK_FIRST_ROW, label: '山物倉地圖／庫存表'},
    {id: STORE_STOCK_FALLBACK.id, tab: STORE_STOCK_FALLBACK.tab, firstRow: STORE_STOCK_FALLBACK.firstRow, label: '鏡像備援'}
  ];
  for(let i = 0; i < candidates.length; i++){
    const c = candidates[i];
    try{
      const sh = openSheetMemo_(c.id).getSheetByName(c.tab);
      if(!sh){ tried.push(c.label + '：找不到「' + c.tab + '」分頁'); continue; }
      const last = sh.getLastRow();
      if(last - c.firstRow + 1 < 1){ tried.push(c.label + '：分頁在但沒有資料列'); continue; }
      return {ok:true, sh: sh, firstRow: c.firstRow, label: c.label, lastRow: last,
              id: c.id, tried: tried};
    }catch(err){ tried.push(c.label + '：' + err); }
  }
  return {ok:false, error: tried.join('；'), tried: tried};
}

function storeStockSnapshot_(store, opts){
  const skipErp = !!(opts && opts.skipErp);   // 診斷要拿沒疊過的原賌來比
  const def = storeDef_(store);
  if(!def) return {ok:false, error:'不認得的門市：' + store};
  const open = openStoreStockSheet_();
  if(!open.ok) return {ok:false, error: open.error};
  const src = open.sh;
  const n = open.lastRow - open.firstRow + 1;
  const vals = src.getRange(open.firstRow, 1, n, STOCK_READ_COLS).getValues();
  const bySku = {}, withStock = [], normIndex = {};
  vals.forEach(function(r){
    const sku = String(r[0]||'').trim();
    if(!sku || bySku[sku]) return;
    let expected = 0;
    def.cols.forEach(function(c){ expected += countNum_(r[c - 1]); });
    // 這個品號在「其他」據點各有多少（只留有數量的）。給「我這家店對不起來，那它在哪」用。
    // 正在盤的這家店自己要排除——欄位叫「其他據點庫存」，而且這家店的數量「庫存表數量」
    // 那一欄已經有了，再列一次只是讓人多讀一遍還讀到矛盾的字。
    // 只顯示對照後的名稱，不顯示原始欄名——現場看的是「哪一間店有貨」，
    // 「山物獵人網購倉」這種內部欄名對他們沒有意義，只是把字擠長。
    //
    // 但不能只是把括弧刪掉：I 網購庫存倉與 J 總倉的對照名稱是同一個
    //（秀山莊通路-網路倉庫），兩欄都有貨時會變成同一個名字出現兩次。
    // 同名的合併相加，那也比較接近人看這張表的方式——他們想知道「那個倉有幾件」，
    // 不是「那個倉在庫存表裡拆成幾欄記」。
    const byName = {}, nameOrder = [];
    LOCATION_DEFS.forEach(function(L){
      if(def.cols.indexOf(L.col) >= 0) return;
      const q = countNum_(r[L.col - 1]);
      if(q <= 0) return;
      if(byName[L.name] === undefined){ byName[L.name] = 0; nameOrder.push(L.name); }
      byName[L.name] += q;
    });
    const locs = nameOrder.map(function(n){ return n + ' ' + byName[n]; });
    bySku[sku] = {baseName: String(r[1]||'').trim(), spec: String(r[2]||'').trim(),
                  expected: expected, locs: locs};
    const nk = normSku_(sku);
    if(nk && !normIndex[nk]) normIndex[nk] = sku;
    if(expected > 0) withStock.push(sku);
  });
  // ---- ERP 匯出檔疊上來：誰新就信誰 ----
  // 庫存表約一週更新一次，ERP 每天匯。所以常態是 ERP 較新，
  // 但不寫死——自動匯出也可能某天默默停掉，那時庫存表反而是新的。
  //
  // CSV 只有 sku 跟數量，所以它只能覆寫「帳上數量」；
  // 品名、規格、其他據點庫存還是只能從庫存表來。
  const stockUpdatedAt = fileUpdatedAt_(open.id);
  if(skipErp){
    return {ok:true, bySku: bySku, withStock: withStock, normIndex: normIndex,
            rowsScanned: vals.length, store: store, cols: def.cols, source: open.label,
            expectedSource: open.label, sourceNote: '（診斷模式：沒疊 ERP）',
            updatedAt: stockUpdatedAt};
  }
  const erp = erpStockSnapshot_(store);
  let expectedSource = open.label;
  // 注意：stockUpdatedAt 是「整份試算表」的最後修改時間，不是「庫存表這個分頁」的。
  // 山物倉地圖裡還有國際碼對照表等其他分頁，別人改那些也會把這個時間頂上去，
  // 讓庫存表看起來比實際新。Drive API 給不到分頁級的時間，所以這裡老實標註，
  // 不要讓看報表的人以為這個時間就是庫存數字的時間。
  const sourceBits = ['庫存表（' + open.label + '）'
    + (stockUpdatedAt ? ' 整份試算表更新於 ' + stampOf_(stockUpdatedAt)
         + '（檔案層級時間，不一定是庫存表分頁自己改的）'
         : ' 更新時間不明')];

  if(erp.ok){
    sourceBits.push('ERP 匯出檔（' + erp.fileName + '）更新於 ' + stampOf_(erp.updatedAt)
      + '，' + erp.rows + ' 筆');
    const erpNewer = !stockUpdatedAt || (erp.updatedAt && erp.updatedAt.getTime() > stockUpdatedAt.getTime());
    let over = 0, added = 0;
    Object.keys(erp.bySku).forEach(function(sku){
      const cur = bySku[sku];
      if(cur){
        // 庫存表有這個品號：只有 ERP 較新才蓋過去
        if(!erpNewer) return;
        if(cur.expected === erp.bySku[sku]) return;
        cur.expected = erp.bySku[sku];
        cur.fromErp = true;
        over++;
      } else {
        // 庫存表根本沒這個品號（新進貨）——這種不管誰新都要補，
        // 不補的話那一批永遠是「查無此品號」、一筆差異都算不出來。
        // locs 留空：CSV 只有這一家店的數字，其他據點我們真的不知道。
        bySku[sku] = {baseName: '', spec: '', expected: erp.bySku[sku], locs: [], fromErp: true};
        const nk = normSku_(sku);
        if(nk && !normIndex[nk]) normIndex[nk] = sku;
        added++;
      }
      if(erp.bySku[sku] > 0 && withStock.indexOf(sku) < 0) withStock.push(sku);
    });
    expectedSource = erpNewer ? 'ERP 匯出檔（' + erp.fileName + '）' : open.label;
    sourceBits.push(erpNewer
      ? '→ 這次以 ERP 為準，覆寫 ' + over + ' 筆、補上庫存表沒有的 ' + added + ' 筆'
      : '→ 這次以庫存表為準（它比較新），只從 ERP 補上庫存表沒有的 ' + added + ' 筆');
    // 匯出檔太舊要嗊，不管這次有沒有採用它。它是每天跑的，舊了就代表
    // 排程停了——那本身就是要修的事，不是「這次用不到就算了」。
    const erpAge = daysAgo_(erp.updatedAt);
    if(erpAge !== null && erpAge > ERP_STOCK_STALE_DAYS){
      sourceBits.push('⚠ ERP 匯出檔已經 ' + erpAge + ' 天沒更新（應該每天跑），請查自動匯出是不是停了');
    }
    const useAge = daysAgo_(erpNewer ? erp.updatedAt : stockUpdatedAt);
    if(useAge !== null && useAge > ERP_STOCK_STALE_DAYS){
      sourceBits.push('⚠ 這次採用的來源已經 ' + useAge + ' 天沒更新，差異數字請先當參考');
    }
  } else {
    sourceBits.push('ERP 匯出檔沒用到：' + erp.error);
  }

  return {ok:true, bySku: bySku, withStock: withStock, normIndex: normIndex,
          rowsScanned: vals.length, store: store, cols: def.cols, source: open.label,
          expectedSource: expectedSource, sourceNote: sourceBits.join('；')};
}

// 把 Date 寫成人讀得懂的當地時間。直接丟 Date 進儲存格會被 Sheets 轉型，
// 讀回來 JSON 化就成了 UTC 的 ISO（跟 nowStamp_ 踩過的是同一個坑）。
function stampOf_(d){
  if(!d) return '時間不明';
  try{
    const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
    return Utilities.formatDate(d, tz, 'yyyy/MM/dd HH:mm');
  }catch(err){ return String(d); }
}

function countSessionCol_(){
  const c = {};
  COUNT_SESSION_HEADER.forEach(function(h){ c[h] = colOf(COUNT_SESSION_HEADER, h) - 1; });
  return c;
}
function countDetailCol_(){
  const c = {};
  COUNT_DETAIL_HEADER.forEach(function(h){ c[h] = colOf(COUNT_DETAIL_HEADER, h) - 1; });
  return c;
}

// 場次分頁很小（一天幾筆），整張讀沒問題，不需要像訂單那樣建索引。
function findCountSession_(sessionId){
  const sh = getSheet(SHEET_COUNT_SESSION, COUNT_SESSION_HEADER);
  const last = sh.getLastRow();
  if(last < 2) return null;
  const vals = sh.getRange(2, 1, last - 1, COUNT_SESSION_HEADER.length).getValues();
  const c = countSessionCol_();
  for(let i = 0; i < vals.length; i++){
    if(String(vals[i][c.sessionId]||'').trim() === sessionId){
      return {sh: sh, row: i + 2, vals: vals[i], c: c};
    }
  }
  return null;
}

// 明細只讀「這個場次可能落在的範圍」：場次開始時記下 firstDetailRow，從那裡讀到最後一列。
// 多家門市同時盤的話中間會夾到別場的列，用 sessionId 濾掉即可——仍然遠小於整張掃。
function readCountDetail_(sessionId, firstDetailRow){
  const sh = getSheet(SHEET_COUNT_DETAIL, COUNT_DETAIL_HEADER);
  const last = sh.getLastRow();
  const start = Math.max(Number(firstDetailRow) || 2, 2);
  const out = {sh: sh, rows: [], c: countDetailCol_(), lastRow: last};
  if(last < start) return out;
  const vals = sh.getRange(start, 1, last - start + 1, COUNT_DETAIL_HEADER.length).getValues();
  vals.forEach(function(v, i){
    if(String(v[out.c.sessionId]||'').trim() === sessionId) out.rows.push({_row: start + i, v: v});
  });
  return out;
}

function startCountSession(body){
  const store = String((body && body.store) || '').trim();
  if(STORE_LIST.indexOf(store) < 0){
    return {ok:false, error:'請選擇門市（' + STORE_LIST.join('、') + '）'};
  }
  const counterId = String((body && body.counterId) || '').trim();
  const counterName = String((body && body.counterName) || '').trim();
  if(!counterId && !counterName) return {ok:false, error:'請先選擇盤點人'};

  const sh = getSheet(SHEET_COUNT_SESSION, COUNT_SESSION_HEADER);
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  // 場次編號後面一定要有隨機碼。只用「門市＋到秒的時間戳」的話，同一家店在同一秒內
  // 開兩個場次就會拿到同一個編號——有人連按兩下「開始盤點」就會發生。而 findCountSession_
  // 是靠編號找的，撞號的後果是兩次盤點的資料混進同一場，比開不起來嚴重得多。
  // 測試台用固定時間戳跑的時候當場撞出來了。
  const rnd = Math.floor(Math.random() * 46656).toString(36).toUpperCase();   // 3 碼 36 進位
  const sessionId = store + '-' + Utilities.formatDate(new Date(), tz, 'yyyyMMdd-HHmmss')
                  + '-' + ('000' + rnd).slice(-3);
  if(findCountSession_(sessionId)){
    return {ok:false, error:'場次編號撞號了，請再按一次'};   // 機率極低，但撞了就不要硬開
  }
  const o = {sessionId: sessionId, countStore: store, counterId: counterId, counterName: counterName,
             startedAt: nowStamp_(), endedAt: '', countStatus: '盤點中',
             countScannedQty: 0, countItemCount: 0, countDiffCount: '', firstDetailRow: '', note: ''};
  const row = sh.getLastRow() + 1;
  // 時間欄位先設成純文字格式。不設的話 Sheets 會把 'yyyy/MM/dd HH:mm:ss' 自動轉成
  // 日期型別，讀回來變成 Date 物件、JSON 化之後是 UTC 的 ISO 字串——現場畫面上就會
  // 看到「2026-10-15T05:32:43.000Z」這種跟當地時間差八小時的東西。
  sh.getRange(row, colOf(COUNT_SESSION_HEADER, 'startedAt'), 1, 2).setNumberFormat('@');
  sh.getRange(row, 1, 1, COUNT_SESSION_HEADER.length)
    .setValues([COUNT_SESSION_HEADER.map(function(h){ return o[h]; })]);
  return {ok:true, sessionId: sessionId, store: store, startedAt: o.startedAt};
}

// 批次收掃描。前端是樂觀渲染＋背景送出，所以這裡一次會收到好幾筆。
function countScanBatch(body){
  const sessionId = String((body && body.sessionId) || '').trim();
  const ops = (body && body.ops) || [];
  if(!sessionId) return {ok:false, error:'缺少 sessionId'};
  if(!ops.length) return {ok:true, results:[]};

  const s = findCountSession_(sessionId);
  if(!s) return {ok:false, error:'找不到盤點場次 ' + sessionId};
  if(String(s.vals[s.c.countStatus]||'').trim() !== '盤點中'){
    return {ok:false, error:'這個場次已經結束了，不能再掃'};
  }
  const store = String(s.vals[s.c.countStore]||'').trim();

  const codeMap = barcodeToSkuMap_();
  const det = readCountDetail_(sessionId, s.vals[s.c.firstDetailRow]);
  const dc = det.c;
  const bySku = {};
  det.rows.forEach(function(r){ bySku[String(r.v[dc.sku]||'').trim()] = r; });

  const results = [], appended = [];
  const touched = {};
  ops.forEach(function(op){
    const code = String((op && op.code) || '').trim();
    if(!code) return;
    const qty = countNum_(op && op.qty) || 1;
    const at = String((op && op.at) || '') || nowStamp_();
    const hit = codeMap[code];
    const sku = hit ? hit.sku : code;        // 查不到就原樣當品號記著，盤完對帳時會標出來
    const name = hit ? hit.name : '';

    const exist = bySku[sku];
    if(exist){
      exist.v[dc.countScanned] = countNum_(exist.v[dc.countScanned]) + qty;
      exist.v[dc.lastScanAt] = at;
      if(!String(exist.v[dc.baseName]||'').trim() && name) exist.v[dc.baseName] = name;
      // 只有「本來就在表上」的列才需要回寫。同一批次裡重複掃同一個碼時，exist 會是
      // 這批剛建的暫存列（_row 還是 null，等一下才一起 append），把它混進 touched
      // 會讓 touched[null] 變成 NaN 列號。測試台抓到的第一個 bug 就是這個。
      if(exist._row) touched[exist._row] = exist;
      results.push({code: code, sku: sku, name: String(exist.v[dc.baseName]||''),
                    total: countNum_(exist.v[dc.countScanned]), known: !!hit, _ref: exist});
    } else {
      const o = {sessionId: sessionId, countStore: store, sku: sku, baseName: name, spec: '',
                 countScanned: qty, countExpected: '', countDiff: '', countResult: '',
                 otherStock: '', firstScanAt: at, lastScanAt: at};
      const rowVals = COUNT_DETAIL_HEADER.map(function(h){ return o[h]; });
      const stub = {_row: null, v: rowVals};
      bySku[sku] = stub;
      appended.push(stub);
      results.push({code: code, sku: sku, name: name, total: qty, known: !!hit, _ref: stub});
    }
  });

  // 條碼轉品號查不到品名的，再去庫存表補一次。
  // 以前只查條碼轉品號，門市那三萬多個沒建條碼對照的品號就一律「查不到品名」，
  // 現場是盲掃的。品名一直都在庫存表 B 欄，只是以前要等結束對帳才讀得到。
  // 放在迴圈後面一次處理：同一批掃到好幾個新品號時，不要每個都各跑一次開表。
  const needName = [];
  results.forEach(function(r){
    if(String(r.name||'').trim()) return;
    if(needName.indexOf(r.sku) < 0) needName.push(r.sku);
  });
  if(needName.length){
    // 這一段純粹是為了「畫面上看得懂掃到什麼」。查不到、或整個庫存表開不起來，
    // 都不可以讓掃描失敗——現場數過的東西比品名重要得多。
    let found = {};
    try{ found = stockNamesForSkus_(needName); }catch(err){ found = {}; }
    results.forEach(function(r){
      const f = found[r.sku];
      if(!f || !f.baseName) return;
      r.name = f.baseName;
      if(r._ref){
        if(!String(r._ref.v[dc.baseName]||'').trim()) r._ref.v[dc.baseName] = f.baseName;
        if(!String(r._ref.v[dc.spec]||'').trim() && f.spec) r._ref.v[dc.spec] = f.spec;
        if(r._ref._row) touched[r._ref._row] = r._ref;
      }
    });
  }
  results.forEach(function(r){ delete r._ref; });   // 內部用的參照不要送回前端

  // 已存在的列：用 min..max 一次讀寫，不要每列各寫一次
  const touchedRows = Object.keys(touched).map(Number).sort(function(a,b){ return a-b; });
  if(touchedRows.length){
    const minR = touchedRows[0], maxR = touchedRows[touchedRows.length - 1];
    const span = det.sh.getRange(minR, 1, maxR - minR + 1, COUNT_DETAIL_HEADER.length).getValues();
    touchedRows.forEach(function(r){ span[r - minR] = touched[r].v; });
    det.sh.getRange(minR, 1, span.length, COUNT_DETAIL_HEADER.length).setValues(span);
  }
  let firstDetailRow = Number(s.vals[s.c.firstDetailRow]) || 0;
  if(appended.length){
    const start = det.sh.getLastRow() + 1;
    det.sh.getRange(start, 1, appended.length, COUNT_DETAIL_HEADER.length)
          .setValues(appended.map(function(a){ return a.v; }));
    appended.forEach(function(a, i){ a._row = start + i; });
    if(!firstDetailRow) firstDetailRow = start;
  }

  // 場次上的累計數字（純粹給人看進度，不是對帳依據）
  let totalQty = 0, itemCount = 0;
  Object.keys(bySku).forEach(function(k){
    totalQty += countNum_(bySku[k].v[dc.countScanned]); itemCount++;
  });
  s.vals[s.c.countScannedQty] = totalQty;
  s.vals[s.c.countItemCount] = itemCount;
  s.vals[s.c.firstDetailRow] = firstDetailRow || '';
  s.sh.getRange(s.row, 1, 1, COUNT_SESSION_HEADER.length).setValues([s.vals]);

  return {ok:true, results: results, scannedQty: totalQty, itemCount: itemCount};
}

// 手動改數量：整箱的東西不會一件一件掃，現場一定要能直接填。
function setCountQty(body){
  const sessionId = String((body && body.sessionId) || '').trim();
  const sku = String((body && body.sku) || '').trim();
  if(!sessionId || !sku) return {ok:false, error:'缺少 sessionId 或 sku'};
  const qty = countNum_(body && body.qty);
  if(qty < 0) return {ok:false, error:'數量不能是負數'};

  const s = findCountSession_(sessionId);
  if(!s) return {ok:false, error:'找不到盤點場次 ' + sessionId};
  if(String(s.vals[s.c.countStatus]||'').trim() !== '盤點中'){
    return {ok:false, error:'這個場次已經結束了，不能再改'};
  }
  const det = readCountDetail_(sessionId, s.vals[s.c.firstDetailRow]);
  const dc = det.c;
  const hit = det.rows.filter(function(r){ return String(r.v[dc.sku]||'').trim() === sku; })[0];
  if(!hit) return {ok:false, error:'這個場次裡沒有品號 ' + sku};
  hit.v[dc.countScanned] = qty;
  hit.v[dc.lastScanAt] = nowStamp_();
  det.sh.getRange(hit._row, 1, 1, COUNT_DETAIL_HEADER.length).setValues([hit.v]);

  let totalQty = 0;
  det.rows.forEach(function(r){ totalQty += countNum_(r.v[dc.countScanned]); });
  s.vals[s.c.countScannedQty] = totalQty;
  s.sh.getRange(s.row, 1, 1, COUNT_SESSION_HEADER.length).setValues([s.vals]);
  return {ok:true, sku: sku, qty: qty, scannedQty: totalQty};
}

// 逐列對帳。抽出來是為了「結束盤點」與「重算既有場次」走同一套邏輯——
// 兩邊各寫一份的話，之後改了一邊忘了另一邊，重算出來的結果會跟當初結束時不一樣，
// 而那種不一致沒有人看得出來。
// 只動傳進來的那一列，不產生新列（「未盤到」那批由呼叫端自己補）。
function reconcileDetailRow_(r, dc, snap, codeMap){
    const sku = String(r.v[dc.sku]||'').trim();
    let info = snap.bySku[sku];
    let matchedBy = '';
    if(!info){
      // 精準比不到，用正規化（去空白與連字號、轉大寫）再試一次。
      // 「查無此品號」有一部分是格式差異造成的假陰性，那種情況硬說查無會把人引到錯的方向。
      const alt = snap.normIndex[normSku_(sku)];
      if(alt && snap.bySku[alt]){ info = snap.bySku[alt]; matchedBy = alt; }
    }
    const scanned = countNum_(r.v[dc.countScanned]);
    if(!info){
      // 庫存表沒有這個品號。品名改從「條碼轉品號」補，至少讓人看得懂掃到什麼。
      //
      // 這裡只能講「庫存表裡沒有」這個事實，不能推論成「所以沒有庫存」。
      // 原本寫的是「→ 各據點都沒有庫存紀錄」，實際踩到的反例：中華門市盤的
      // 一排 Nalgene 水壶是真的在貨架上、ERP 也有，只是庫存表還沒同步到。
      // 按那句話去做的人會以為是帳務錯誤或掃錯條碼，找錯方向。
      const hit = codeMap[sku];
      if(hit && hit.name && !String(r.v[dc.baseName]||'').trim()) r.v[dc.baseName] = hit.name;
      r.v[dc.countExpected] = '';
      r.v[dc.countDiff] = '';
      r.v[dc.countResult] = '庫存表查無此品號';
      r.v[dc.otherStock] = hit
        ? '條碼轉品號查得到（' + (hit.name || '無品名') + '），但庫存表沒有這一列。'
          + '可能是新進貨、庫存表還沒同步 → 請改查 ERP，不要當成沒庫存'
        : '條碼轉品號與庫存表都沒有這個品號。'
          + '可能是掃錯條碼、尚未建檔、或庫存表還沒同步 → 請改查 ERP';
      return {sku: sku, unknown: true};
    } else {
      if(!String(r.v[dc.baseName]||'').trim()) r.v[dc.baseName] = info.baseName;
      if(!String(r.v[dc.spec]||'').trim()) r.v[dc.spec] = info.spec;
      r.v[dc.countExpected] = info.expected;
      const d = scanned - info.expected;
      r.v[dc.countDiff] = d;
      r.v[dc.countResult] = d === 0 ? '相符' : (d > 0 ? '盤盈' : '盤虧');
      // 只要對不起來就告訴人「那它在哪」——盤盈（現場有、帳上沒有或比較少）跟盤虧
      // （現場比帳上少，少的那些可能根本在別店）問的是同一件事。相符的不填，
      // 不然每一列都掛一長串，真正要看的反而被淹掉。
      // 靠正規化才對上的也填，因為那一列要註明庫存表登記的品號是什麼。
      //
      // 「未盤到」那批不走這裡（它們是結束時另外補上的列）：那可能有好幾千筆，
      // 每筆都掛一長串會把分頁撐爆，而且帳上本來就有貨，問「別處有沒有」意義不大。
      if(d !== 0 || matchedBy){
        // ERP 補上來的品號，CSV 只有這一家店的數字——其他據點我們是「不知道」，
      // 不是「沒有」。兩者差很多：寫「都沒有」會讓人以為已經查過別家了。
      const where = info.fromErp && !info.locs.length
        ? '帳上數量來自 ERP 匯出檔，庫存表還沒收到這個品號 → 其他據點庫存不明，請改查 ERP'
        : (info.locs.length ? info.locs.join('、') : '其他據點都沒有庫存');
        r.v[dc.otherStock] = (matchedBy ? '庫存表登記的品號是「' + matchedBy + '」（靠正規化對上）／' : '') + where;
      }
      return {sku: sku, altSku: matchedBy, rescued: !!matchedBy, same: d === 0};
    }
}

// 重算一個「已完成」場次的對帳結果，只更新既有的列、不產生任何新列。
// 用途有兩個：一是新增「其他據點庫存」這類欄位之後，把先前結束的場次補齊，
// 不必為了看新欄位去重掃一次真的貨；二是庫存表事後更新了，想用新數字重對一次。
// 不碰「掃描件數」——那是現場數出來的事實，重算只動「庫存表那一側」的欄位。
function recheckCountSession(body){
  const sessionId = String((body && body.sessionId) || '').trim();
  if(!sessionId) return {ok:false, error:'缺少 sessionId'};
  const s = findCountSession_(sessionId);
  if(!s) return {ok:false, error:'找不到盤點場次 ' + sessionId};
  const store = String(s.vals[s.c.countStore]||'').trim();
  const snap = storeStockSnapshot_(store);
  if(!snap.ok) return {ok:false, error:'讀不到門市庫存：' + snap.error};
  const det = readCountDetail_(sessionId, s.vals[s.c.firstDetailRow]);
  const dc = det.c;
  if(!det.rows.length) return {ok:true, sessionId: sessionId, 重算: 0, 說明:'這個場次沒有明細列'};
  const codeMap = barcodeToSkuMap_();

  let diffCount = 0, okCount = 0, unknownCount = 0, rescuedCount = 0, skipped = 0;
  det.rows.forEach(function(r){
    // 「未盤到」是結束時依當時的庫存表補出來的列，不是現場掃出來的。
    // 重算時只更新它的庫存表數量與差異，不重新判定——否則它會被算成盤虧，
    // 跟「現場真的少了」混在一起就分不出來了。
    if(String(r.v[dc.countResult]||'').trim() === '未盤到'){
      const info = snap.bySku[String(r.v[dc.sku]||'').trim()];
      if(info){ r.v[dc.countExpected] = info.expected; r.v[dc.countDiff] = -info.expected; }
      skipped++;
      return;
    }
    const res = reconcileDetailRow_(r, dc, snap, codeMap);
    if(res.rescued) rescuedCount++;
    if(res.unknown) unknownCount++; else if(res.same) okCount++; else diffCount++;
  });

  const rowsAsc = det.rows.slice().sort(function(a,b){ return a._row - b._row; });
  const minR = rowsAsc[0]._row, maxR = rowsAsc[rowsAsc.length - 1]._row;
  const span = det.sh.getRange(minR, 1, maxR - minR + 1, COUNT_DETAIL_HEADER.length).getValues();
  rowsAsc.forEach(function(r){ span[r._row - minR] = r.v; });
  det.sh.getRange(minR, 1, span.length, COUNT_DETAIL_HEADER.length).setValues(span);
  s.vals[s.c.countDiffCount] = diffCount + skipped;
  s.sh.getRange(s.row, 1, 1, COUNT_SESSION_HEADER.length).setValues([s.vals]);
  SpreadsheetApp.flush();

  return {ok:true, sessionId: sessionId, store: store, 重算幾列: det.rows.length,
          相符: okCount, 有差異: diffCount, 庫存表查無此品號: unknownCount,
          未盤到只更新數字: skipped, 靠正規化才對上的品號: rescuedCount};
}

// 把所有「已完成」的場次重算一遍。名字不帶底線，編輯器選單選得到。
// 同一家門市只讀一次庫存快照——每場各讀一次的話，38,374 列會被讀好幾遍。
function recheckAllCountSessions(){
  const sh = getSheet(SHEET_COUNT_SESSION, COUNT_SESSION_HEADER);
  const last = sh.getLastRow();
  if(last < 2) return '還沒有任何盤點場次。';
  const c = countSessionCol_();
  const vals = sh.getRange(2, 1, last - 1, COUNT_SESSION_HEADER.length).getValues();
  const out = [];
  vals.forEach(function(v){
    if(String(v[c.countStatus]||'').trim() !== '已完成') return;
    const r = recheckCountSession({sessionId: String(v[c.sessionId]||'').trim()});
    out.push(r);
  });
  const text = out.length
    ? '重算了 ' + out.length + ' 個已完成的場次：\n' + JSON.stringify(out, null, 2)
    : '沒有「已完成」的場次需要重算（進行中的場次要先結束才會對帳）。';
  Logger.log(text);
  return text;
}

// 結束盤點：這時候才去跟庫存表對帳。
// 刻意不在掃描當下對帳——掃描要快，而且現場邊掃邊進貨的話，用同一個時間點的
// 庫存快照比較才講得通。
function finishCountSession(body){
  const sessionId = String((body && body.sessionId) || '').trim();
  const includeUnscanned = !!(body && body.includeUnscanned);
  if(!sessionId) return {ok:false, error:'缺少 sessionId'};
  const s = findCountSession_(sessionId);
  if(!s) return {ok:false, error:'找不到盤點場次 ' + sessionId};
  if(String(s.vals[s.c.countStatus]||'').trim() !== '盤點中'){
    return {ok:false, error:'這個場次已經結束過了'};
  }
  const store = String(s.vals[s.c.countStore]||'').trim();
  const snap = storeStockSnapshot_(store);
  if(!snap.ok) return {ok:false, error:'讀不到門市庫存：' + snap.error};

  const det = readCountDetail_(sessionId, s.vals[s.c.firstDetailRow]);
  const dc = det.c;
  const scannedSku = {};
  let diffCount = 0, okCount = 0, unknownCount = 0, rescuedCount = 0;
  // 查無此品號時用來補品名（B品號 C條碼 D品名）
  const codeMap = barcodeToSkuMap_();

  det.rows.forEach(function(r){
    const res = reconcileDetailRow_(r, dc, snap, codeMap);
    scannedSku[res.sku] = 1;
    if(res.altSku) scannedSku[res.altSku] = 1;
    if(res.rescued) rescuedCount++;
    if(res.unknown) unknownCount++;
    else if(res.same) okCount++;
    else diffCount++;
  });


  // 庫存表說有、現場沒掃到。只有全店盤點時才有意義（見 COUNT_UNSCANNED_MAX 上面的說明）。
  const missing = [];
  let unscannedTotal = 0;
  snap.withStock.forEach(function(sku){
    if(scannedSku[sku]) return;
    unscannedTotal++;
    if(!includeUnscanned) return;
    if(missing.length >= COUNT_UNSCANNED_MAX) return;
    const info = snap.bySku[sku];
    const o = {sessionId: sessionId, countStore: store, sku: sku,
               baseName: info.baseName, spec: info.spec,
               countScanned: 0, countExpected: info.expected, countDiff: -info.expected,
               countResult: '未盤到', otherStock: '', firstScanAt: '', lastScanAt: ''};
    missing.push(COUNT_DETAIL_HEADER.map(function(h){ return o[h]; }));
  });
  const missingTruncated = includeUnscanned ? (unscannedTotal - missing.length) : 0;
  diffCount += missing.length;

  if(det.rows.length){
    const rowsAsc = det.rows.slice().sort(function(a,b){ return a._row - b._row; });
    const minR = rowsAsc[0]._row, maxR = rowsAsc[rowsAsc.length - 1]._row;
    const span = det.sh.getRange(minR, 1, maxR - minR + 1, COUNT_DETAIL_HEADER.length).getValues();
    rowsAsc.forEach(function(r){ span[r._row - minR] = r.v; });
    det.sh.getRange(minR, 1, span.length, COUNT_DETAIL_HEADER.length).setValues(span);
  }
  if(missing.length){
    det.sh.getRange(det.sh.getLastRow() + 1, 1, missing.length, COUNT_DETAIL_HEADER.length)
          .setValues(missing);
  }

  s.vals[s.c.endedAt] = nowStamp_();
  s.vals[s.c.countStatus] = '已完成';
  s.vals[s.c.countDiffCount] = diffCount;
  const notes = [];
  if(missingTruncated > 0){
    notes.push('未盤到的品項超過上限 ' + COUNT_UNSCANNED_MAX + ' 筆，還有 ' + missingTruncated + ' 筆沒列出來');
  }
  if(!includeUnscanned && unscannedTotal > 0){
    notes.push('庫存表還有 ' + unscannedTotal + ' 個品項沒被掃到，本次未列入（非全店盤點）');
  }
  // 哪個來源當的帳上數量要記下來。差異表是給沒參與盤點的人看的，
  // 不說清楚的話，兩個來源數字不一樣時沒人追得回來當時是跟誰對的。
  if(snap.sourceNote) notes.push('帳上數量來源：' + snap.sourceNote);
  if(notes.length) s.vals[s.c.note] = notes.join('；');
  s.sh.getRange(s.row, 1, 1, COUNT_SESSION_HEADER.length).setValues([s.vals]);
  SpreadsheetApp.flush();

  return {ok:true, sessionId: sessionId, store: store,
          帳上數量來源: snap.expectedSource || '', 來源說明: snap.sourceNote || '',
          掃到的品項: det.rows.length, 相符: okCount, 有差異: diffCount - missing.length,
          未盤到: missing.length, 庫存表查無此品號: unknownCount,
          未列出的未盤到: Math.max(missingTruncated, 0),
          有列出未盤到嗎: includeUnscanned,
          庫存表中沒被掃到的品項總數: unscannedTotal,
          靠正規化才對上的品號: rescuedCount};
}

// 作廢一個還沒結束的場次。
// 現場會誤按「開始盤點」開出空場次（截圖裡就有三個 0 件 0 項的），那些不該被當成
// 「已完成」——已完成代表「盤過、也對過帳」，把誤開的混進去會讓之後看紀錄的人
// 分不出哪些是真的盤過。所以另立「已作廢」狀態。
// 已經掃了東西的場次也可以作廢（例如盤到一半決定重來），明細列留著不刪：
// 那是現場真的數過的紀錄，刪掉就查不回來了，狀態講清楚就好。
function cancelCountSession(body){
  const sessionId = String((body && body.sessionId) || '').trim();
  if(!sessionId) return {ok:false, error:'缺少 sessionId'};
  const s = findCountSession_(sessionId);
  if(!s) return {ok:false, error:'找不到盤點場次 ' + sessionId};
  const cur = String(s.vals[s.c.countStatus]||'').trim();
  if(cur === '已完成') return {ok:false, error:'已完成的場次不能作廢（它已經對過帳了）'};
  if(cur === '已作廢') return {ok:true, sessionId: sessionId, 已經是作廢狀態: true};
  s.vals[s.c.countStatus] = '已作廢';
  s.vals[s.c.endedAt] = nowStamp_();
  const note = String(s.vals[s.c.note]||'').trim();
  s.vals[s.c.note] = (note ? note + '；' : '') + '人工作廢，未對帳';
  s.sh.getRange(s.row, colOf(COUNT_SESSION_HEADER, 'startedAt'), 1, 2).setNumberFormat('@');
  s.sh.getRange(s.row, 1, 1, COUNT_SESSION_HEADER.length).setValues([s.vals]);
  SpreadsheetApp.flush();
  return {ok:true, sessionId: sessionId, 狀態: '已作廢'};
}

// 讀一個場次現在的狀態。手持機當掉／換人接手時用這支把畫面接回來。
function getCountSession(body){
  const sessionId = String((body && body.sessionId) || '').trim();
  if(!sessionId) return {ok:false, error:'缺少 sessionId'};
  const s = findCountSession_(sessionId);
  if(!s) return {ok:false, error:'找不到盤點場次 ' + sessionId};
  const det = readCountDetail_(sessionId, s.vals[s.c.firstDetailRow]);
  const dc = det.c;
  const items = det.rows.map(function(r){
    return {sku: String(r.v[dc.sku]||''), baseName: String(r.v[dc.baseName]||''),
            spec: String(r.v[dc.spec]||''), scanned: countNum_(r.v[dc.countScanned]),
            expected: r.v[dc.countExpected], diff: r.v[dc.countDiff],
            result: String(r.v[dc.countResult]||''), lastScanAt: String(r.v[dc.lastScanAt]||'')};
  });
  // 掃描當下還沒補到品名的（例如這個修正上線前就已經在掃的場次），這裡補給畫面看。
  // 只改回應、不回寫試算表：getCountSession 列在 NO_LOCK_ACTIONS 裡，是不拿鎖的讀取動作，
  // 在這裡寫明細會跟同時在掃的人搶同幾列，掃描的數字可能被這支蓋掉。
  // 試算表上的品名由結束對帳時的 reconcileDetailRow_ 補，那時候是有鎖的。
  const blank = [];
  items.forEach(function(x){
    if(String(x.baseName||'').trim() || !x.sku) return;
    if(blank.indexOf(x.sku) < 0) blank.push(x.sku);
  });
  if(blank.length){
    let found = {};
    try{ found = stockNamesForSkus_(blank); }catch(err){ found = {}; }
    items.forEach(function(x){
      const f = found[x.sku];
      if(f && f.baseName && !String(x.baseName||'').trim()) x.baseName = f.baseName;
    });
  }
  const o = {};
  COUNT_SESSION_HEADER.forEach(function(h){ o[h] = s.vals[s.c[h]]; });
  return {ok:true, session: o, items: items};
}

// 最近的場次清單。預設只給最近 30 筆，不要把整張搬到手持機上。
function listCountSessions(body){
  const limit = Math.max(1, Math.min(Number((body && body.limit) || 30), 200));
  const sh = getSheet(SHEET_COUNT_SESSION, COUNT_SESSION_HEADER);
  const last = sh.getLastRow();
  if(last < 2) return {ok:true, sessions: [], stores: STORE_LIST};
  const start = Math.max(2, last - limit + 1);
  const vals = sh.getRange(start, 1, last - start + 1, COUNT_SESSION_HEADER.length).getValues();
  const c = countSessionCol_();
  const sessions = vals.map(function(v){
    const o = {};
    COUNT_SESSION_HEADER.forEach(function(h){ o[h] = v[c[h]]; });
    return o;
  }).reverse();
  return {ok:true, sessions: sessions, stores: STORE_LIST};
}

// 盤點差異表：在試算表裡直接用下拉選單挑場次，底下自動帶出那一場的明細。
//
// 為什麼用公式而不是腳本產生：挑一個場次就要去執行一次函式，現場不會想這樣用，
// 而且跑完的結果是死的，重新挑又要再跑一次。公式選完就變，也不需要任何權限。
// 代價是這一整頁都是公式、手動改一格就會把公式蓋掉——所以 A1 掛了警語。
//
// 下拉選單綁的是「盤點場次」A欄的整欄範圍，新場次一開就自動出現在選單裡，
// 不用回頭重建這張表。
const SHEET_COUNT_DIFF = '盤點差異表';
function setupCountDiffSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_COUNT_DIFF);
  if(!sh) sh = ss.insertSheet(SHEET_COUNT_DIFF);
  sh.clear();            // 整頁都是公式，重建就整張重寫
  sh.clearConditionalFormatRules();

  const q = "'" + SHEET_COUNT_DETAIL + "'!";
  const qs = "'" + SHEET_COUNT_SESSION + "'!";
  // 盤點明細：A場次 B門市 C品號 D品名 E規格 F實盤 G庫存表 H差異 I核對結果
  // 盤點場次：A場次 B門市 C工號 D姓名 E開始 F結束 G狀態 H件數 I品項 J差異項
  const look = function(col){
    return '=IF($B$1="","",IFERROR(INDEX(' + qs + col + ':' + col + ',MATCH($B$1,' + qs + 'A:A,0)),""))';
  };
  const cnt = function(result){
    return '=IF($B$1="","",COUNTIFS(' + q + 'A:A,$B$1,' + q + 'I:I,"' + result + '"))';
  };

  sh.getRange('A1').setValue('場次編號');
  sh.getRange('A2').setValue('只看有差異');
  sh.getRange('A3').setValue('門市');
  sh.getRange('A4').setValue('盤點人');
  sh.getRange('A5').setValue('狀態／時間');
  sh.getRange('B3').setFormula(look('B'));
  sh.getRange('B4').setFormula(look('D'));
  sh.getRange('B5').setFormula('=IF($B$1="","",IFERROR(INDEX(' + qs + 'G:G,MATCH($B$1,' + qs
    + 'A:A,0))&"　"&INDEX(' + qs + 'E:E,MATCH($B$1,' + qs + 'A:A,0)),""))');

  sh.getRange('D1').setValue('相符');          sh.getRange('E1').setFormula(cnt('相符'));
  sh.getRange('D2').setValue('盤盈');          sh.getRange('E2').setFormula(cnt('盤盈'));
  sh.getRange('D3').setValue('盤虧');          sh.getRange('E3').setFormula(cnt('盤虧'));
  sh.getRange('D4').setValue('未盤到');        sh.getRange('E4').setFormula(cnt('未盤到'));
  sh.getRange('D5').setValue('庫存表查無此品號'); sh.getRange('E5').setFormula(cnt('庫存表查無此品號'));

  const head = ['品號','品名','規格','實盤數','庫存表數量','差異','核對結果','其他據點庫存'];
  sh.getRange(7, 1, 1, head.length).setValues([head]);

  // order by H asc：差異最負的（盤虧最嚴重）排最前面，那是最該先看的
  sh.getRange('A8').setFormula(
    '=IF($B$1="","← 請先在 B1 選一個場次編號",' +
    'IFERROR(QUERY(' + q + '$A$2:$L,' +
    '"select C,D,E,F,G,H,I,L where A = \'"&$B$1&"\'"&' +
    'IF($B$2="是"," and I <> \'相符\'","")&" order by H asc",0),' +
    '"（這個場次沒有符合條件的資料）"))');

  // 下拉選單：場次編號綁整欄，新場次自動出現；「只看有差異」是是/否
  sh.getRange('B1').setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInRange(ss.getSheetByName(SHEET_COUNT_SESSION).getRange('A2:A'), true)
    .setAllowInvalid(false).build());
  sh.getRange('B2').setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList(['是','否'], true).setAllowInvalid(false).build());
  if(!sh.getRange('B2').getValue()) sh.getRange('B2').setValue('是');

  sh.getRange('A1:A5').setFontWeight('bold');
  sh.getRange('D1:D5').setFontWeight('bold');
  sh.getRange(7, 1, 1, head.length).setFontWeight('bold');
  sh.setFrozenRows(7);
  sh.setColumnWidth(1, 180); sh.setColumnWidth(2, 320); sh.setColumnWidth(3, 160);
  sh.setColumnWidth(8, 420);   // 其他據點庫存會是一長串，不給寬度就看不到
  sh.getRange('A1').setNote([SYSTEM_SHEET_WARNING, '',
    '這頁除了 B1／B2 兩個下拉選單以外全部是公式，手動改任何一格都會把公式蓋掉、',
    '那一格就不會再自動更新。要還原的話重跑一次 setupCount 就會整頁重建。',
    '',
    '用法：B1 選場次編號 → 底下自動列出那一場的明細。',
    'B2 選「是」只看有差異的（相符的不列），選「否」看全部。'].join('\n'));
  return {分頁: SHEET_COUNT_DIFF, 用法: 'B1 選場次編號，B2 選要不要只看有差異的'};
}

// 一次性設定：建好分頁並附上系統警語。
function setupCountSheets_(){
  getSheet(SHEET_COUNT_SESSION, COUNT_SESSION_HEADER);
  getSheet(SHEET_COUNT_DETAIL, COUNT_DETAIL_HEADER);
  const diff = setupCountDiffSheet_();
  return {已建立: [SHEET_COUNT_SESSION, SHEET_COUNT_DETAIL, SHEET_COUNT_DIFF],
          門市: STORE_LIST, 差異表用法: diff.用法};
}

// 門市盤點的唯一上線入口。名字不帶底線，所以編輯器的函式下拉選單選得到——
// setupCountSheets_ 和 diagnoseStoreStock 分成兩支、其中一支還是底線結尾，
// 等於要現場自己記住順序又選不到其中一支。這種事我已經犯過兩次了，合併成一支。
//
// 做兩件事：建好兩張分頁，然後立刻把門市欄位對照印出來讓人核對。
// 欄位核對不是可選步驟——欄位錯不會拋任何錯，只會默默算出一整張假的差異表，
// 所以把它綁在同一支裡，不給人跳過的機會。
// Google 偶爾會丟「Service Spreadsheets timed out」——跟程式無關，就是當下試算表忙
// （IMPORTRANGE 在重算之類）。2026-10-15 第一次跑 setupCount 就撞到，卡在建分頁那一步。
// 這類逾時重試通常就過了，所以在會踩到它的地方包一層重試，不要讓現場為了 Google
// 的一次抽風重按一遍、還不知道該不該重按。
// 只重試逾時／暫時性錯誤：其他錯誤（欄位不存在、權限不足）重試一百次也不會變對，
// 直接往上拋比較誠實。
function isTransientSheetError_(err){
  const m = String((err && err.message) || err || '');
  return /timed out|internal error|try again|暫時|逾時|service error|Service Spreadsheets/i.test(m);
}
function withSheetRetry_(label, fn, tries){
  const max = tries || 3;
  let lastErr = null;
  for(let i = 1; i <= max; i++){
    try{ return fn(); }
    catch(err){
      lastErr = err;
      if(!isTransientSheetError_(err) || i === max) throw err;
      Logger.log('（' + label + ' 第 ' + i + ' 次遇到暫時性錯誤，等一下重試）' + err);
      Utilities.sleep(2000 * i);
    }
  }
  throw lastErr;
}

// 建「品名補充」分頁。只建表頭，資料自己貼——品名會變，不適合寫死在程式裡。
// 沒有底線結尾：Apps Script 編輯器的函式下拉選單會把 name_ 藏起來（這個坑踩過兩次）。
// 上線前先用真資料驗一次：四家店的 ERP 匯出檔讀不讀得到、多舊、
// 跟庫存表對起來差多少。不跑這支就直接信它，等於拿現場盤點當測試。
// 只讀不寫。
// 「系統會經常離線」——不要猜，資料一直都在。
// 裝置斷線時會把失敗存在本機，下一次有請求成功就補送到「系統紀錄」（event=連線失敗）。
// 這支把那些列按「哪個動作」、「哪一小時」、「什麼錯誤訊息」數出來。
//
// 要看的是分布，不是總數：
//   集中在某個時段 → 跟排程（同步、歸檔）撞在一起，是伺服器端塞車
//   均勻撒在全天   → 比較像現場網路本身
//   集中在某一個動作 → 那支本身有問題，不是全面性的
// 只讀不寫。
// 誰佔著鎖、佔多久。資料來自 withScriptLock_ 寫進「系統紀錄」的「鎖佔用過久」列。
//
// 現場「完成出貨」等不到鎖時，看到的只是結果，看不到是誰佔著。這支把它反過來問：
// 哪一支函式佔最久、最久幾秒、發生在哪個小時。只讀不寫。
// 揀貨、調撥的後端到底花多少時間——只讀，不寫任何東西，現場上班時跑也安全。
// 從編輯器下拉選單執行（不用帶參數）。
function diagnosePickTransfer(){
  const lines = ['揀貨／調撥效能診斷　' + BACKEND_VERSION, ''];
  const t = function(fn){ const a = Date.now(); const r = fn(); return {ms: Date.now() - a, r: r}; };

  const osh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const plsh = getSheet(SHEET_PICKLOG, PICKLOG_HEADER);
  lines.push('訂單表 ' + Math.max(osh.getLastRow() - 1, 0) + ' 列；揀貨紀錄 ' + Math.max(plsh.getLastRow() - 1, 0)
             + ' 列（這張是累積的，從來不清）');
  lines.push('');

  // 樣本要「還在訂單表裡」的單——現場揀貨時訂單一定在表裡。
  // 第一版是從揀貨紀錄挑最近一張，結果那張已經歸檔，量到的是「找不到→重建索引再找」
  // 那條最慢、現場根本不會走的路（11/17 那次 1416 ms 就是這樣來的）。
  // 優先挑揀貨紀錄裡有、而且還在訂單表裡的；都沒有就挑訂單表最後一張。
  const oLast = osh.getLastRow();
  if(oLast < 2){ lines.push('訂單表是空的，沒有樣本可以量。'); Logger.log(lines.join('\n')); return lines.join('\n'); }
  const orderNos = osh.getRange(2, colOf(ORDERS_HEADER, 'orderNo'), oLast - 1, 1).getValues()
                      .map(function(r){ return String(r[0]||'').trim(); });
  const inOrders = {}; orderNos.forEach(function(n){ if(n) inOrders[n] = 1; });
  let sample = '';
  const last = plsh.getLastRow();
  if(last >= 2){
    // 取最近 500 筆：新的在最上面時在頂端，舊排法在底部
    const top = logNewestTop_();
    const from = top ? 2 : Math.max(2, last - 500);
    const tail = plsh.getRange(from, colOf(PICKLOG_HEADER, 'orderNo'), top ? Math.min(501, last - 1) : last - from + 1, 1).getValues();
    if(top) tail.reverse();
    for(let i = tail.length - 1; i >= 0 && !sample; i--){
      const n = String(tail[i][0]||'').trim();
      if(n && inOrders[n]) sample = n;
    }
  }
  if(!sample){ for(let i = orderNos.length - 1; i >= 0 && !sample; i--) sample = orderNos[i]; }
  lines.push('樣本訂單：' + sample + '（確認還在訂單表裡）');
  lines.push('');

  lines.push('【點件送出（markPickedBatch）每一批都要做的讀取】');
  const oldOrders = t(function(){ return readOrderRows().length; });
  lines.push('   改之前：整張讀訂單表　　　　　　　' + oldOrders.ms + ' ms');
  try{ orderIndexCacheClear_(); }catch(e){}
  const coldOrder = t(function(){ return findOrderRow_(osh, sample) ? 1 : 0; });
  lines.push('   改之後（索引剛過期，要重建）　　' + coldOrder.ms + ' ms' + (coldOrder.r ? '' : '　**找不到這張單，有問題**'));
  const warmOrder = t(function(){ return findOrderRow_(osh, sample) ? 1 : 0; });
  lines.push('   改之後（索引熱的，揀貨中的常態）' + warmOrder.ms + ' ms' + (warmOrder.r ? '' : '　**找不到這張單，有問題**'));
  lines.push('   （揀貨時每隔幾秒送一批，索引 5 分鐘內都是熱的，所以常態是最後一行）');
  lines.push('');

  lines.push('【揀貨完成（markPickDone）數取消／掃錯次數】');
  const oldCount = t(function(){
    let c = 0, m = 0;
    readRows(SHEET_PICKLOG, PICKLOG_HEADER).forEach(function(r){
      if(String(r.orderNo||'').trim() !== sample) return;
      const a = String(r.action||''); if(a === '取消揀貨') c++; else if(a === '掃描不符') m++;
    });
    return c + '/' + m;
  });
  const newCount = t(function(){ const x = countPickEvents_(sample); return x.cancelCount + '/' + x.scanMiss; });
  lines.push('   改之前：整張讀揀貨紀錄（12 欄）　' + oldCount.ms + ' ms（取消/掃錯 = ' + oldCount.r + '）');
  lines.push('   改之後：' + (Math.max(plsh.getLastRow() - 1, 0) >= PICKLOG_TEXTFINDER_MIN_ROWS ? 'TextFinder 只找這張單　' : '只讀訂單號～動作那幾欄') + '　' + newCount.ms + ' ms（取消/掃錯 = ' + newCount.r + '）');
  lines.push('   兩種算法結果' + (oldCount.r === newCount.r ? '一樣，OK' : '**不一樣，有問題**'));
  lines.push('');

  lines.push('【調撥：載入待驗收清單（getTransferPending）】');
  const tp = t(function(){ const r = getTransferPending(); return (r.items||[]).length + ' 筆待驗收、今天完成 ' + (r.recentDone||[]).length + ' 筆'; });
  lines.push('   ' + tp.ms + ' ms（' + tp.r + '）');
  lines.push('');
  lines.push('註：這裡量的是後端自己花的時間。現場按下去到看到結果，還要加上 Apps Script');
  lines.push('每次來回的固定成本（約 1–3 秒），那一段靠前端「先顯示、後確認」來藏。');
  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

const LOCK_WORK_HOUR_FROM = 9;
const LOCK_WORK_HOUR_TO = 19;
function diagnoseLockHolds(days){
  const back = Math.max(1, Number(days) || 14);
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SYSLOG);
  if(!sh) return '找不到「' + SHEET_SYSLOG + '」分頁。';
  const last = sh.getLastRow();
  if(last < 2) return '「' + SHEET_SYSLOG + '」是空的。';
  const vals = sh.getRange(2, 1, last - 1, SYSLOG_HEADER.length).getValues();
  const iT = colOf(SYSLOG_HEADER,'logTime') - 1;
  const iE = colOf(SYSLOG_HEADER,'event') - 1;
  const iD = colOf(SYSLOG_HEADER,'detail') - 1;
  const cutoff = Date.now() - back * 86400000;

  const byLabel = {}, byHour = {}, raw = [];
  const byLabelWork = {}, killers = [], byDayWork = {};
  vals.forEach(function(r){
    if(String(r[iE]||'').trim() !== '鎖佔用過久') return;
    const t = parseRowStamp_(r[iT]);
    if(!isNaN(t) && t < cutoff) return;
    const det = String(r[iD]||'');
    const m = /^(\S+)\s*　?佔用 (\d+)ms\s*　?等待 (\d+)ms/.exec(det)
           || /^(\S+).*?佔用 (\d+)ms.*?等待 (\d+)ms/.exec(det);
    if(!m) return;
    const label = m[1], held = Number(m[2]), waited = Number(m[3]);
    if(!byLabel[label]) byLabel[label] = {次數:0, 最久佔用ms:0, 總佔用ms:0, 最久等待ms:0};
    const b = byLabel[label];
    b.次數++; b.總佔用ms += held;
    if(held > b.最久佔用ms) b.最久佔用ms = held;
    if(waited > b.最久等待ms) b.最久等待ms = waited;
    const hm = /\s(\d{1,2}):(\d{2})/.exec(String(r[iT]||''));
    if(hm){ const k = ('0'+hm[1]).slice(-2) + ':00'; byHour[k] = (byHour[k]||0) + 1; }
    raw.push(String(r[iT]||'') + '  ' + det);
    // 工作時段另外算。半夜的排程佔再久也沒有人在等，混在一起排名會把真正
    // 擋到現場的那幾支淹沒（第一次跑出來的排行榜就是這樣：三百多筆都是半夜的）。
    const hr = hm ? Number(hm[1]) : -1;
    if(hr >= LOCK_WORK_HOUR_FROM && hr < LOCK_WORK_HOUR_TO){
      if(!byLabelWork[label]) byLabelWork[label] = {次數:0, 最久佔用ms:0, 總佔用ms:0};
      const w = byLabelWork[label];
      w.次數++; w.總佔用ms += held;
      if(held > w.最久佔用ms) w.最久佔用ms = held;
      const dm = /(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/.exec(String(r[iT]||''));
      if(dm){
        const dk = dm[1] + '/' + ('0'+dm[2]).slice(-2) + '/' + ('0'+dm[3]).slice(-2);
        if(!byDayWork[dk]) byDayWork[dk] = {n:0, total:0, max:0, maxLabel:'', over20:0};
        const d = byDayWork[dk];
        d.n++; d.total += held;
        if(held > d.max){ d.max = held; d.maxLabel = label; }
        if(held >= 20000) d.over20++;
      }
      // 現場最多等 25 秒，所以「工作時段、佔用超過 20 秒」的每一筆都可能直接造成出貨失敗
      if(held >= 20000) killers.push(String(r[iT]||'') + '  ' + det);
    }
  });

  const labels = Object.keys(byLabel);
  if(!labels.length){
    return '最近 ' + back + ' 天沒有「鎖佔用過久」紀錄（門檻 ' + LOCK_SLOW_MS + 'ms）。\n'
         + '代表沒有任何一次佔用或等待超過這個時間——如果現場還是在抱怨等不到鎖，\n'
         + '那就不是「有東西佔著不放」，要往別的方向查。';
  }
  labels.sort(function(a,b){ return byLabel[b].最久佔用ms - byLabel[a].最久佔用ms; });
  const lines = ['鎖佔用診斷　' + BACKEND_VERSION + '　最近 ' + back + ' 天　門檻 ' + LOCK_SLOW_MS + 'ms', ''];
  lines.push('【誰佔最久】排在最上面的就是要先處理的');
  labels.forEach(function(k){
    const b = byLabel[k];
    lines.push('      ' + k + '：' + b.次數 + ' 次，最久佔用 ' + (b.最久佔用ms/1000).toFixed(1) + ' 秒'
      + '，平均 ' + (b.總佔用ms / b.次數 / 1000).toFixed(1) + ' 秒'
      + '，最久等待 ' + (b.最久等待ms/1000).toFixed(1) + ' 秒');
  });
  lines.push('');
  lines.push('【工作時段 ' + LOCK_WORK_HOUR_FROM + ':00–' + LOCK_WORK_HOUR_TO + ':00 誰佔最久】這一段才是現場真的會撞到的');
  const wl = Object.keys(byLabelWork).sort(function(a,b){ return byLabelWork[b].總佔用ms - byLabelWork[a].總佔用ms; });
  if(!wl.length) lines.push('      （工作時段沒有任何一筆超過門檻）');
  wl.forEach(function(k){
    const w = byLabelWork[k];
    lines.push('      ' + k + '：' + w.次數 + ' 次，合計 ' + (w.總佔用ms/1000).toFixed(0) + ' 秒'
      + '，最久 ' + (w.最久佔用ms/1000).toFixed(1) + ' 秒');
  });
  lines.push('');
  // 14 天的總排行會把「改版之前」的舊數字一起算進去，看不出改了之後有沒有變好。
  // 逐日列出來，部署那天前後一比就知道。
  lines.push('【工作時段逐日】每天 ' + LOCK_WORK_HOUR_FROM + ':00–' + LOCK_WORK_HOUR_TO + ':00 超過門檻的筆數／合計／最久那一筆');
  const dayKeys = Object.keys(byDayWork).sort();
  if(!dayKeys.length) lines.push('      （沒有）');
  dayKeys.forEach(function(k){
    const d = byDayWork[k];
    lines.push('      ' + k + '：' + d.n + ' 筆，合計 ' + (d.total/1000).toFixed(0) + ' 秒，'
      + '超過20秒 ' + d.over20 + ' 筆，最久 ' + (d.max/1000).toFixed(1) + ' 秒（' + d.maxLabel + '）');
  });
  lines.push('');
  lines.push('【工作時段、佔用超過 20 秒】每一筆都可能讓「完成出貨」直接失敗（最多列 40 筆）');
  if(!killers.length) lines.push('      （沒有）');
  killers.slice(-40).forEach(function(x){ lines.push('      ' + x); });
  lines.push('');
  lines.push('【哪一小時】');
  Object.keys(byHour).sort().forEach(function(k){ lines.push('      ' + k + '：' + byHour[k]); });
  lines.push('');
  lines.push('【最近 20 筆逐筆】');
  raw.slice(-20).forEach(function(x){ lines.push('      ' + x); });
  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

function diagnoseNetFailures(days){
  const back = Math.max(1, Number(days) || 14);
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SYSLOG);
  if(!sh) return '找不到「' + SHEET_SYSLOG + '」分頁。';
  const last = sh.getLastRow();
  if(last < 2) return '「' + SHEET_SYSLOG + '」是空的。';
  const vals = sh.getRange(2, 1, last - 1, SYSLOG_HEADER.length).getValues();
  const iT = colOf(SYSLOG_HEADER,'logTime') - 1;
  const iE = colOf(SYSLOG_HEADER,'event') - 1;
  const iW = colOf(SYSLOG_HEADER,'claimedBy') - 1;
  const iD = colOf(SYSLOG_HEADER,'detail') - 1;

  const cutoff = new Date(Date.now() - back * 86400000);
  const byAction = {}, byHour = {}, byMsg = {}, byDay = {}, byWho = {};
  const raw = [];
  let total = 0, undated = 0;
  vals.forEach(function(r){
    if(String(r[iE]||'').trim() !== '連線失敗') return;
    const raw_t = String(r[iT]||'').trim();
    // 裝置寫的是 toLocaleString('zh-TW')，像「2026/10/22 下午10:05:31」
    const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s*(上午|下午)?\s*(\d{1,2}):(\d{2})/.exec(raw_t);
    if(m){
      let hh = Number(m[5]);
      if(m[4] === '下午' && hh < 12) hh += 12;
      if(m[4] === '上午' && hh === 12) hh = 0;
      const d = new Date(Number(m[1]), Number(m[2])-1, Number(m[3]), hh, Number(m[6]));
      if(d < cutoff) return;
      const day = m[1] + '/' + ('0'+m[2]).slice(-2) + '/' + ('0'+m[3]).slice(-2);
      byDay[day] = (byDay[day]||0) + 1;
      const hk = ('0'+hh).slice(-2) + ':00';
      byHour[hk] = (byHour[hk]||0) + 1;
    } else {
      undated++;
    }
    total++;
    const det = String(r[iD]||'');
    const am = /動作：([^\s　]*)/.exec(det);
    const act = am ? am[1] : '?';
    byAction[act] = (byAction[act]||0) + 1;
    const mm = /訊息：(.*)$/.exec(det);
    // 錯誤訊息裡的訂單號、數字會讓每一筆都變成不同的字串，收成同一種才數得出來。
    //
    // 但 HTTP 狀態碼不能跟訂單號一起收掉——第一版就是這樣寫的，
    // 結果 10/22 跑出來是「HTTP #：79」，把最關鍵的資訊碾掉了：
    // 429 是配額被擋（要減請求）、500/503 是後端自己出錯（要查程式）、
    // 401/403 是授權（要重新部署）——三條路完全不同。
    let msg = mm ? mm[1] : '?';
    const httpM = /^\s*HTTP\s+(\d{3})\s*$/.exec(msg);
    msg = httpM ? ('HTTP ' + httpM[1]) : msg.replace(/\d+/g, '#').slice(0, 60);
    byMsg[msg] = (byMsg[msg]||0) + 1;
    const who = String(r[iW]||'').trim() || '(未註明)';
    byWho[who] = (byWho[who]||0) + 1;
    raw.push({t: raw_t, who: who, act: act, msg: msg});
  });

  if(!total) return '最近 ' + back + ' 天沒有「連線失敗」紀錄。'
    + '\n注意：這不等於沒斷線——裝置要等到下一次請求成功才補送得出來，'
    + '一直連不上的裝置就一直沒補送。';

  const top = function(obj, n){
    return Object.keys(obj).sort(function(a,b){ return obj[b]-obj[a]; }).slice(0, n)
      .map(function(k){ return '      ' + k + '：' + obj[k]; }).join('\n');
  };
  const lines = ['連線失敗診斷　' + BACKEND_VERSION + '　最近 ' + back + ' 天', ''];
  lines.push('總共 ' + total + ' 筆' + (undated ? '（其中 ' + undated + ' 筆時間格式認不出來）' : ''));
  lines.push('※ 這不是全貌：裝置本機最多只留 200 筆，滿了丟最舊的，而且要等下一次連得上才補送。');
  lines.push('   所以越舊的日子越可能被低估，「最近幾天變多」要搭配當時的作業量一起看。');
  lines.push('');
  lines.push('【哪個動作】集中在一支 = 那支的問題；平均分散 = 現場網路或平台');
  lines.push(top(byAction, 10));
  lines.push('');
  lines.push('【哪一小時】集中在固定時段 = 跟排程撞車（19:30 歸檔、20:00 備份、整點同步）');
  lines.push(top(byHour, 24));
  lines.push('');
  lines.push('【錯誤訊息】數字已經收成 #');
  lines.push(top(byMsg, 10));
  lines.push('');
  lines.push('【哪台／誰】集中在一台 = 那台機器或那個角落的訊號');
  lines.push(top(byWho, 10));
  lines.push('');
  lines.push('【每日】');
  lines.push(top(byDay, 14));
  lines.push('');
  // 分組的數字看不出「是不是擠在幾分鐘內一次爆發」。
  // 一次部署的空窗、一次 AP 重啟，都會讓所有裝置在同一分鐘內全部失敗，
  // 那跟「整天零星地掉」是完全不同的毛病。所以透出逐筆時間。
  lines.push('【最近 40 筆逐筆】時間挙在幾分鐘內 = 單一事件（部署、AP 重啟）；散在全天 = 持續性問題');
  raw.slice(-40).forEach(function(e){
    lines.push('      ' + e.t + '  ' + e.who + '  ' + e.act + '  ' + e.msg);
  });
  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

function diagnoseErpStock(){
  const lines = ['ERP 匯出檔診斷　' + BACKEND_VERSION, ''];
  STORE_DEFS.forEach(function(d){
    lines.push('【' + d.name + '】' + (d.erpCsv || '（沒設定匯出檔）'));
    const e = erpStockSnapshot_(d.name);
    if(!e.ok){ lines.push('   ✗ ' + e.error); lines.push(''); return; }
    const age = daysAgo_(e.updatedAt);
    lines.push('   ✓ ' + e.rows + ' 筆，更新於 ' + stampOf_(e.updatedAt)
      + '（' + (age === null ? '?' : age) + ' 天前）'
      + (age !== null && age > ERP_STOCK_STALE_DAYS ? '  ⚠ 太舊了，自動匯出是不是停了？' : ''));
    // 跟庫存表對一下，看兩邊差得多不多。差太多代表欄位對錯了，
    // 而不是真的有那麼多貨變動——這種錯沒驗就會變成整表假差異。
    // 要跟「沒疊過 ERP 的原賌庫存表」比。
    // 前一版這裡拿的是 storeStockSnapshot_() 的結果，而那個已經把 ERP 疊進去了，
    // 所以「只有 ERP 有」永遠會是 0——不是真的沒有，是比對的對象被污染了。
    // 10/19 那次就印出四家店全是 0，而同一行的來源說明卻說補上了兩千多筆，
    // 兩個數字自己打架。診斷程式講錯話比沒有診斷更糟。
    const raw = storeStockSnapshot_(d.name, {skipErp: true});
    const snap = storeStockSnapshot_(d.name);
    if(raw.ok && snap.ok){
      let both = 0, same = 0, diff = 0, onlyErp = 0;
      Object.keys(e.bySku).forEach(function(sku){
        const info = raw.bySku[sku];
        if(!info){ onlyErp++; return; }
        both++;
        if(info.expected === e.bySku[sku]) same++; else diff++;
      });
      let onlyStock = 0;
      Object.keys(raw.bySku).forEach(function(sku){
        if(e.bySku[sku] === undefined) onlyStock++;
      });
      const pct = both ? Math.round(diff * 1000 / both) / 10 : 0;
      lines.push('   兩邊都有：' + both + '（數字相同 ' + same + '、不同 ' + diff
        + ' = ' + pct + '%）');
      lines.push('   只有 ERP 有（庫存表還沒收到的新貨）：' + onlyErp
        + '；只有庫存表有：' + onlyStock);
      lines.push('   來源判定：' + snap.expectedSource);
      lines.push('   ' + snap.sourceNote);
    } else {
      lines.push('   庫存表讀不到：' + (raw.error || snap.error));
    }
    lines.push('');
  });
  const text = lines.join('\n');
  Logger.log(text);
  return text;
}

function setupNamePatch(){
  const sh = getSheet(SHEET_NAME_PATCH, NAME_PATCH_HEADER);
  sh.getRange(1, 1, 1, NAME_PATCH_HEADER.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  const n = Math.max(0, sh.getLastRow() - 1);
  const text = '「' + SHEET_NAME_PATCH + '」分頁已就緒，目前 ' + n + ' 筆。\n'
    + 'A欄品號、B欄品名、C欄規格（可空）、D欄備註（可空），從第 2 列開始貼。\n'
    + '這張只補「條碼轉品號」鏡像沒有的品號；上游補齊了會自動以上游為準，\n'
    + '所以貼進去的不用回頭清，放著也不會跟上游打架。';
  Logger.log(text);
  return text;
}

function setupCount(){
  const made = withSheetRetry_('建立盤點分頁', setupCountSheets_);
  const check = withSheetRetry_('讀門市庫存', diagnoseStoreStock);
  const text = '【已建立分頁】' + JSON.stringify(made, null, 2)
             + '\n\n【門市欄位核對】' + check
             + '\n\n請逐家核對「實際讀到的欄位」跟「預期應該是」是不是同一組名稱。'
             + '\n對不上就先別拿去盤——欄位錯不會報錯，只會產出一整張假的差異表。';
  Logger.log(text);
  return text;
}

// 唯讀診斷：確認門市庫存欄對到的是不是真的那一欄。
// 欄位對錯整個盤點就沒有意義，而且錯了不會拋錯、只會默默算出一堆假差異——
// 所以上線前一定要用真資料看一眼。
function diagnoseStoreStock(){
  const out = {門市欄位對照: STORE_DEFS.map(function(d){
                 return d.name + ' ← ' + d.from.join(' ＋ ');
               })};
  try{
    const open = openStoreStockSheet_();
    out.試過的來源 = open.tried.length ? open.tried : ['（第一個來源就成功）'];
    if(!open.ok){
      out.結論 = '兩個來源都讀不到資料：' + open.error;
      Logger.log(JSON.stringify(out,null,2)); return JSON.stringify(out,null,2);
    }
    const src = open.sh;
    out.實際使用的來源 = open.label + '（資料從第 ' + open.firstRow + ' 列起，共到第 ' + open.lastRow + ' 列）';
    out.來源表頭第2列 = src.getRange(open.firstRow - 1, 1, 1, 12).getValues()[0];
    out.資料第一列 = src.getRange(open.firstRow, 1, 1, 12).getValues()[0];
    // 整張讀一次就好。原本每家門市各呼叫一次 storeStockSnapshot_，四家就是把 38,374 列
    // 讀四遍——實測整支跑了 30 秒，絕大部分花在這裡。
    const n = open.lastRow - open.firstRow + 1;
    const vals = src.getRange(open.firstRow, 1, n, 10).getValues();
    const counts = {};
    STORE_DEFS.forEach(function(d){ counts[d.name] = 0; });
    const seen = {};
    vals.forEach(function(r){
      const sku = String(r[0]||'').trim();
      if(!sku || seen[sku]) return;
      seen[sku] = 1;
      STORE_DEFS.forEach(function(d){
        let q = 0;
        d.cols.forEach(function(c){ q += countNum_(r[c - 1]); });
        if(q > 0) counts[d.name]++;
      });
    });
    out.品號數 = Object.keys(seen).length;
    STORE_DEFS.forEach(function(d){
      out['【' + d.name + '】'] = {
        實際讀到的欄位: d.cols.map(function(c){
          return '第' + c + '欄=「' + String(out.來源表頭第2列[c - 1] || '') + '」';
        }),
        預期應該是: d.from,
        有庫存的品項數: counts[d.name]
      };
    });
    out.結論 = '核對每一家門市「實際讀到的欄位」跟「預期應該是」是不是同一組名稱。'
             + '對不上就是欄位位移了——欄位錯不會拋錯，只會默默算出一整張假的差異表。';
  }catch(err){ out.結論 = '拋錯：' + err; }
  Logger.log(JSON.stringify(out, null, 2));
  return JSON.stringify(out, null, 2);
}


// ================= 商品價格異動紀錄 =================
// 來源：「山物地圖(快取)」分頁（LOCMAP_SOURCE_ID，用 IMPORTRANGE 從 ERP 庫存表拉進來）。
// A2 是來源自己的表頭，第一格寫的是更新日期（例「1124更」），資料每更新一次它就會變。
// 第 3 列起：A 貨號、B 品名、C 規格、D~K 各倉庫存、L 總計、M 定價、N 特惠價。
//
// 做法：後端留一份「上次看到的價格」快照，跟來源比，定價或特惠價不一樣的就記一筆，
// 然後把快照換成這次的。只讀來源，來源那邊一格都不寫。
//
// 什麼時候比：山物地圖（價格、庫存）一天只更新一次，更新時 A2 的日期就會變。
// 所以每小時排程只讀 A2 一格（幾乎零成本），跟上次比對成功時記下的不一樣才整張比，
// 等於一天整張比一次。上一次比到一半被擋下（來源還在載入）不會記下 A2，下一小時會再試。
const SHEET_PRICE_LOG = '價格異動紀錄';
// 這張是給人複製貼上、轉交同事去改網站價格用的，不是給程式讀的資料表，所以版面照人看的方式排：
//   第 1 列：固定說明（凍結）
//   第 2 列起：一天一個區塊，**最新的一天在最上面**。每個區塊＝
//     日期標題列（日期、筆數、來源版本）＋欄位名稱列＋資料列＋一列空白
//   整個區塊選起來複製，貼過去就有日期也有欄位名稱。
// 以天為單位：同一個貨號同一天只有一列。原始＝當天第一次變動前的價格，現行＝當天最後看到的價格；
// 當天又改回原價就拿掉那一列。定價有變的排前面、整列紅底；只改特惠價的黃底。
const PRICE_LOG_COLS = ['日期','貨號','品名','規格','變動項目','原始定價','原始特惠價','現行定價','現行特惠價'];
const PRICE_LOG_TOP_NOTE = '價格異動紀錄｜最新的一天在最上面｜每天一個區塊，整塊選起來複製就有日期與欄位名稱'
  + '｜🟥 紅底＝定價有變　🟨 黃底＝只改特惠價';
// 淡色：整列只是一層底色，真正要人注意的格子再深一階、字用紅色粗體
const PRICE_COLOR = {title:'#dbe7f5', titleFont:'#1c4587', header:'#f3f3f3',
  listRow:'#fdeeee', listCell:'#f8d7d7', listFont:'#c0392b', specialRow:'#fffaeb', specialCell:'#fff0c2'};
const SHEET_PRICE_SNAP = '價格快照';
const PRICE_SNAP_HEADER = ['priceSku','listPrice','specialPrice'];
const PRICE_WATCH_PROP_HEADER = 'priceWatchSrcHeader';
const PRICE_WATCH_PROP_FULLAT = 'priceWatchFullAt';
// 預設欄位（找不到表頭字樣時才用）：M 定價、N 特惠價
const PRICE_SRC_DEFAULT_COL = {sku:1, name:2, spec:3, list:13, special:14};

// 價格正規化成可以比的字串：數字一律去掉千分位、轉成數字再轉回字串（1280、"1,280"、1280.0 都是 "1280"）；
// 空白就是空字串；其他看不懂的（#N/A、Loading...）回 null＝這一列這次不判斷。
function normPrice_(v){
  if(v === null || v === undefined) return '';
  if(typeof v === 'number') return isFinite(v) ? String(Math.round(v * 100) / 100) : null;
  const t = String(v).replace(/[,，\s$＄元]/g, '');
  if(t === '') return '';
  const n = Number(t);
  return isFinite(n) ? String(Math.round(n * 100) / 100) : null;
}

function priceSrcColumns_(headerRow){
  const col = Object.assign({}, PRICE_SRC_DEFAULT_COL);
  headerRow.forEach(function(h, i){
    const t = String(h||'').trim();
    if(t === '品名') col.name = i + 1;
    else if(t === '規格') col.spec = i + 1;
    else if(t === '定價') col.list = i + 1;
    else if(t === '特惠價') col.special = i + 1;
  });
  return col;
}

// 「價格異動紀錄」分頁：原本等到第一次有變動才建立，現場看不到就以為功能沒在跑。
// 改成一開始就建立，第一列寫「最後檢查」的結果，沒有變動也看得出系統每天有在比。
function ensurePriceLogSheet_(){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_PRICE_LOG);
  if(!sh){
    sh = ss.insertSheet(SHEET_PRICE_LOG);
    sh.getRange(1, 1).setValue(PRICE_LOG_TOP_NOTE + '　｜　還沒檢查過（來源每天更新一次，更新後一小時內會比對）');
    try{ sh.getRange(1, 1).setNote(SYSTEM_SHEET_WARNING); }catch(err){}
    try{ sh.setFrozenRows(1); }catch(err){}
  }
  return sh;
}
function priceLogSetStatus_(text){
  try{
    const sh = ensurePriceLogSheet_();
    const v = PRICE_LOG_TOP_NOTE + '　｜　' + text;
    if(String(sh.getRange(1, 1).getValue()) === v) return;
    sh.getRange(1, 1).setValue(v);
  }catch(err){ /* 狀態列寫不進去不影響比對 */ }
}
// 「價格快照」是比對用的基準（每個貨號上一次的定價／特惠價）。以前藏起來，現場找不到反而困惑，
// 改成看得到，但編輯時會跳警告（只是提醒，不擋）。
function priceSnapShow_(sh){
  try{
    if(sh.isSheetHidden()) sh.showSheet();
    if(!sh.getProtections(SpreadsheetApp.ProtectionType.SHEET).length){
      sh.protect().setDescription('系統比對價格用的基準，請勿修改').setWarningOnly(true);
    }
  }catch(err){ /* 顯示／保護失敗不影響功能 */ }
}
// 開試算表時：兩張表都看得到（部署後第一次開就會出現，不用等來源更新）
function priceWatchEnsureVisible_(){
  ensurePriceLogSheet_();
  const snap = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_PRICE_SNAP);
  if(snap) priceSnapShow_(snap);
}

// opts.force：不管 A2 有沒有變都整張比（手動執行用）
function checkPriceChanges_(opts){
  opts = opts || {};
  const props = PropertiesService.getScriptProperties();
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const src = ss.getSheetByName(LOC_SYNC_TAB);
  if(!src) return {ok:false, error:'找不到「' + LOC_SYNC_TAB + '」分頁'};

  const lastCol = Math.max(src.getLastColumn(), PRICE_SRC_DEFAULT_COL.special);
  const header = src.getRange(LOC_SYNC_FIRST_ROW - 1, 1, 1, lastCol).getValues()[0];
  // 第 2 列不一定是表頭：2026-12 現場那一列已經是第一筆資料（01203WT21109ADTANL）。是資料就一起比，不要漏掉那一筆。
  const headerIsData = String(header[0] || '').trim() !== '' && String(header[0] || '').trim() !== '品號' && !/定價|特惠價/.test(header.join('|'));
  const col = priceSrcColumns_(headerIsData ? [] : header);
  const firstRow = headerIsData ? LOC_SYNC_FIRST_ROW - 1 : LOC_SYNC_FIRST_ROW;
  const n = src.getLastRow() - firstRow + 1;
  if(n < LOC_SYNC_MIN_SOURCE_ROWS){
    // IMPORTRANGE 還在載入時整張是空的。這時候比下去等於宣告「所有商品價格都被清掉了」。
    priceLogSetStatus_('最後檢查：' + nowStamp_() + '　來源還在載入（只有 ' + Math.max(n, 0) + ' 列），這次沒比，下一小時再試');
    return {ok:false, error:'來源只有 ' + Math.max(n, 0) + ' 列，看起來還在載入，這次不比'};
  }
  const width = Math.max(col.sku, col.name, col.spec, col.list, col.special);
  const vals = src.getRange(firstRow, 1, n, width).getValues();

  // 來源這次的價格
  const cur = {}, order = [];
  let unreadable = 0;
  vals.forEach(function(r){
    const sku = String(r[col.sku - 1]||'').trim();
    if(!sku || cur[sku]) return;            // 同一個貨號出現兩次只看第一列
    const lp = normPrice_(r[col.list - 1]), sp = normPrice_(r[col.special - 1]);
    if(lp === null || sp === null){ unreadable++; return; }
    cur[sku] = {list: lp, special: sp, name: String(r[col.name - 1]||'').trim(), spec: String(r[col.spec - 1]||'').trim()};
    order.push(sku);
  });

  // 「來源有沒有更新」改看價格本身的指紋（2026-12-10）。原本看第 2 列 A 欄當版本，
  // 但那一格後來變成第一筆品號、永遠不變——系統一直以為來源沒更新，11/27 之後一次都沒比過。
  // 現在把每個貨號的定價／特惠價串起來算一個指紋：價格（或貨號清單）有任何變動指紋就不同，才整張比；一樣就跳過。
  const version = priceFingerprint_(order, cur);
  const prevVersion = props.getProperty(PRICE_WATCH_PROP_HEADER) || '';
  if(!opts.force && version === prevVersion){
    // 第 1 列也要說清楚，不然看起來像功能沒在跑。只在文字不一樣時才寫（每小時一格，不會一直寫）。
    const fullAt = Number(props.getProperty(PRICE_WATCH_PROP_FULLAT) || 0);
    const lastTxt = fullAt ? Utilities.formatDate(new Date(fullAt), SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy/MM/dd HH:mm') : '';
    priceLogSetStatus_('最後檢查：' + nowStamp_() + '　' + order.length + ' 個貨號的價格跟上次比對時一樣' + (lastTxt ? '（上次比對 ' + lastTxt + '）' : '')
      + '；每小時檢查一次，有變就記下來');
    return {ok:true, skipped:true, reason:'價格沒有變', 來源版本: version};
  }

  // 上次的快照
  const snapSh = getSheet(SHEET_PRICE_SNAP, PRICE_SNAP_HEADER);
  const snapRows = snapSh.getLastRow() > 1
    ? snapSh.getRange(2, 1, snapSh.getLastRow() - 1, 3).getValues() : [];
  const prev = {};
  snapRows.forEach(function(r){
    const sku = String(r[0]||'').trim();
    if(sku) prev[sku] = {list: normPrice_(r[1]) || '', special: normPrice_(r[2]) || ''};
  });
  const firstRun = snapRows.length === 0;

  const changes = [];
  let blanked = 0, compared = 0, added = 0;
  if(!firstRun){
    order.forEach(function(sku){
      const p = prev[sku], c = cur[sku];
      if(!p){ added++; return; }            // 新上架的貨號：沒有「原始價格」可比，只進快照
      compared++;
      if(p.list === c.list && p.special === c.special) return;
      if(c.list === '' && c.special === '' && (p.list !== '' || p.special !== '')) blanked++;
      changes.push([sku, c, p]);
    });
    // 一大片「有價格→全空白」幾乎一定是來源讀到一半（IMPORTRANGE 重算中），不是真的有人把價格清掉。
    // 寧可這輪不記，下一輪再比，也不要寫進幾千筆假的異動。
    if(blanked > 50 && blanked > compared * 0.2){
      priceLogSetStatus_('最後檢查：' + nowStamp_() + '　來源 ' + version + ' 有 ' + blanked + ' 個價格同時變空白，判斷還沒載入完，這次沒記，下一小時再試');
      return {ok:false, error:'有 ' + blanked + ' 個貨號的價格同時變空白，判斷來源還沒載入完，這次不記', 來源版本: version};
    }
  }

  const now = nowStamp_();
  let dayAdded = 0, dayUpdated = 0, dayReverted = 0;
  if(changes.length){
    const r = writePriceLogDay_(changes, version, now);
    dayAdded = r.added; dayUpdated = r.updated; dayReverted = r.reverted;
  }

  // 快照換成這次的（第一次執行就是建立基準）。看不懂的列沿用舊值，不要因為一次讀不到就把它弄丟。
  if(firstRun || changes.length || added){
    const rows = order.map(function(sku){ return [sku, cur[sku].list, cur[sku].special]; });
    Object.keys(prev).forEach(function(sku){
      if(!cur[sku]) rows.push([sku, prev[sku].list, prev[sku].special]);
    });
    if(snapSh.getLastRow() > 1) snapSh.getRange(2, 1, snapSh.getLastRow() - 1, 3).clearContent();
    if(rows.length){
      snapSh.getRange(2, 1, rows.length, 3).setNumberFormat('@');
      snapSh.getRange(2, 1, rows.length, 3).setValues(rows);
    }
  }
  priceSnapShow_(snapSh);
  priceLogSetStatus_('最後檢查：' + now + '　' +
    (firstRun ? '第一次執行，已建立 ' + order.length + ' 個貨號的價格基準，下次來源更新起開始記錄'
              : '比對 ' + compared + ' 個貨號，' + (changes.length ? '價格異動 ' + changes.length + ' 筆（見下方）' : '價格都沒有變動') +
                (added ? '；新上架 ' + added + ' 個（沒有原價可比，只記進快照）' : '')));
  props.setProperty(PRICE_WATCH_PROP_HEADER, version);
  props.setProperty(PRICE_WATCH_PROP_FULLAT, String(Date.now()));

  return {ok:true, 來源版本: version, 比對貨號: compared, 價格異動: changes.length,
          今天新增: dayAdded, 今天再次變動: dayUpdated, 今天改回原價移除: dayReverted, 新貨號: added,
          建立基準: firstRun ? order.length : 0, 讀不懂略過: unreadable};
}

// 價格指紋：貨號＋定價＋特惠價全部串起來取雜湊。Apps Script 有內建 MD5 就用（快），沒有（離線測試）用簡單的字串雜湊。
function priceFingerprint_(order, cur){
  const text = order.map(function(k){ return k + '|' + cur[k].list + '|' + cur[k].special; }).join('\n');
  let hex = '';
  try{
    if(typeof Utilities !== 'undefined' && Utilities.computeDigest){
      hex = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, text, Utilities.Charset.UTF_8)
        .map(function(b){ return ((b + 256) % 256).toString(16).padStart(2, '0'); }).join('');
    }
  }catch(err){ hex = ''; }
  if(!hex){
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for(let i = 0; i < text.length; i++){ const c = text.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 + c, 2654435761) >>> 0; }
    hex = h1.toString(16) + h2.toString(16);
  }
  return '指紋' + hex.slice(0, 10) + '／' + order.length + '筆';
}

// 手動執行：不管來源有沒有更新都整張比一次（沒有底線結尾，編輯器選單看得到）。
function checkPriceChangesNow(){
  const r = checkPriceChanges_({force:true});
  const text = '價格異動檢查　' + BACKEND_VERSION + '\n' + JSON.stringify(r, null, 2)
    + (r.建立基準 ? '\n\n第一次執行：已建立價格基準，從下一次來源更新開始記錄異動。' : '');
  Logger.log(text);
  return text;
}


// 把這一輪的價格變動併進「今天」的區塊（今天的區塊一定在最上面），整塊重寫。
// changes：[[貨號, 現在{list,special,name,spec}, 上次快照{list,special}], ...]
function writePriceLogDay_(changes, version, now){
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ensurePriceLogSheet_();
  const W = PRICE_LOG_COLS.length;
  const today = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy/MM/dd');

  // 讀出今天已經有的區塊（第 2 列的標題是今天才算）
  const existing = {}, existingOrder = [];
  let oldBlockRows = 0;
  const last = sh.getLastRow();
  if(last >= 2 && String(sh.getRange(2, 1).getValue() || '').indexOf(today) === 0){
    const n = Math.min(last - 1, 5000);
    const vals = sh.getRange(2, 1, n, W).getValues();
    let i = 2;   // vals[0] 標題、vals[1] 欄位名稱，資料從 vals[2] 起，空白列結束
    for(; i < vals.length; i++){
      const sku = String(vals[i][1] || '').trim();
      if(!sku) break;
      existing[sku] = vals[i].map(function(v){ return String(v); });
      existingOrder.push(sku);
    }
    oldBlockRows = Math.min(i + 1, vals.length);   // 含結尾那一列空白
  }

  let added = 0, updated = 0, reverted = 0;
  changes.forEach(function(x){
    const sku = x[0], c = x[1], p = x[2];
    const ex = existing[sku];
    if(!ex){
      existing[sku] = [today, sku, c.name, c.spec, '', p.list, p.special, c.list, c.special];
      existingOrder.push(sku); added++;
      return;
    }
    // 今天已經變過：原始價格留著（那才是今天開始時的價格），只更新現行價格
    if(ex[5] === c.list && ex[6] === c.special){ delete existing[sku]; reverted++; return; }
    ex[2] = c.name; ex[3] = c.spec; ex[7] = c.list; ex[8] = c.special; updated++;
  });

  const rows = existingOrder.filter(function(sku){ return existing[sku]; }).map(function(sku){
    const r = existing[sku];
    const listChanged = r[5] !== r[7], specialChanged = r[6] !== r[8];
    r[4] = listChanged && specialChanged ? '定價＋特惠價' : (listChanged ? '定價' : '特惠價');
    return r;
  });
  // 定價有變的排前面（最要緊、最常要改網站的），同一類照貨號排
  rows.sort(function(a, b){
    const ka = a[4] === '特惠價' ? 1 : 0, kb = b[4] === '特惠價' ? 1 : 0;
    return ka - kb || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  });

  if(oldBlockRows) sh.deleteRows(2, oldBlockRows);
  if(!rows.length) return {added: added, updated: updated, reverted: reverted};

  const nList = rows.filter(function(r){ return r[4] !== '特惠價'; }).length;
  const title = today + '　價格異動 ' + rows.length + ' 筆（定價有變 ' + nList + '、只改特惠價 ' + (rows.length - nList) + '）'
    + '　來源：' + version + '　最後更新：' + now;
  const block = [[title].concat(new Array(W - 1).fill(''))].concat([PRICE_LOG_COLS.slice()], rows,
    [new Array(W).fill('')]);
  const H = block.length;
  sh.insertRowsBefore(2, H);
  const rng = sh.getRange(2, 1, H, W);
  rng.clearFormat();
  rng.setNumberFormat('@');           // 貨號開頭的 0 不能被吃掉；空白價格也要看得出是空白
  rng.setValues(block);

  // 顏色：整塊一次設，不要一格一格打
  const bg = [], fc = [], fw = [];
  block.forEach(function(r, i){
    const rowBg = [], rowFc = [], rowFw = [];
    for(let j = 0; j < W; j++){
      let b = null, f = '#000000', w = 'normal';
      if(i === 0){ b = PRICE_COLOR.title; f = PRICE_COLOR.titleFont; w = 'bold'; }
      else if(i === 1){ b = PRICE_COLOR.header; w = 'bold'; }
      else if(i < H - 1){
        const kind = r[4];
        if(kind === '特惠價'){
          b = PRICE_COLOR.specialRow;
          if(j === 6 || j === 8){ b = PRICE_COLOR.specialCell; w = 'bold'; }
        }else{
          b = PRICE_COLOR.listRow;
          if(j === 4 || j === 5 || j === 7){ b = PRICE_COLOR.listCell; f = PRICE_COLOR.listFont; w = 'bold'; }
          if(kind === '定價＋特惠價' && (j === 6 || j === 8)){ b = PRICE_COLOR.specialCell; w = 'bold'; }
        }
      }
      rowBg.push(b); rowFc.push(f); rowFw.push(w);
    }
    bg.push(rowBg); fc.push(rowFc); fw.push(rowFw);
  });
  rng.setBackgrounds(bg);
  rng.setFontColors(fc);
  rng.setFontWeights(fw);
  try{ sh.getRange(2, 1, 1, W).merge(); }catch(err){}
  return {added: added, updated: updated, reverted: reverted};
}


// ================= 商品條碼板 =================
// 列印商品條碼板要的文字資料：主品名、規格、定價、特惠價。全部來自 ERP 庫存表「山物地圖(快取)」
// （A 貨號、B 品名、C 規格、M 定價、N 特惠價），跟「查詢售價」旁邊的 ERP 價格、價格異動紀錄是同一份。
// 圖片（商品主圖／規格圖）和條碼（條碼轉品號＋條碼補充）前端本來就有，不用再傳一次。
// 只讀不寫。
const LABEL_INFO_MAX = 500;
function getLabelInfo(body){
  const skus = [];
  const seen = {};
  ((body && body.skus) || []).forEach(function(x){
    const k = String(x || '').trim();
    if(k && !seen[k]){ seen[k] = 1; skus.push(k); }
  });
  if(!skus.length) return {ok:false, error:'請提供至少一個貨號'};
  if(skus.length > LABEL_INFO_MAX) return {ok:false, error:'一次最多 ' + LABEL_INFO_MAX + ' 個貨號'};
  const ss = openSheetMemo_(LOCMAP_SOURCE_ID);
  const src = ss.getSheetByName(LOC_SYNC_TAB);
  if(!src) return {ok:false, error:'找不到「' + LOC_SYNC_TAB + '」分頁'};
  const header = src.getRange(LOC_SYNC_FIRST_ROW - 1, 1, 1, Math.max(src.getLastColumn(), PRICE_SRC_DEFAULT_COL.special)).getValues()[0];
  const col = priceSrcColumns_(header);
  const width = Math.max(col.sku, col.name, col.spec, col.list, col.special);

  function readWith(idx, list){
    const out = {}, stale = [];
    const rows = [];
    list.forEach(function(k){ if(idx[k]) rows.push(idx[k]); });
    const byRow = rows.length ? readRowsClustered_(src, rows, 1, width) : {};
    list.forEach(function(k){
      const r = idx[k];
      if(!r) return;
      const v = byRow[r];
      // 索引是快取的，來源列會隨庫存表重排。讀到的那一列不是這個貨號就不能用。
      if(!v || String(v[col.sku - 1] || '').trim() !== k){ stale.push(k); return; }
      out[k] = {sku: k, baseName: String(v[col.name - 1] || '').trim(), spec: String(v[col.spec - 1] || '').trim(),
                listPrice: normPrice_(v[col.list - 1]) || '', specialPrice: normPrice_(v[col.special - 1]) || ''};
    });
    return {out: out, stale: stale};
  }

  let idx = srcSkuIndex_(src);
  let pass = readWith(idx, skus);
  if(pass.stale.length){
    // 列號過期：整欄重讀一次貨號、重建索引，再查那幾個
    const n = src.getLastRow() - LOC_SYNC_FIRST_ROW + 1;
    const fresh = {};
    if(n >= 1){
      const col1 = src.getRange(LOC_SYNC_FIRST_ROW, col.sku, n, 1).getValues();
      for(let i = 0; i < col1.length; i++){
        const k = String(col1[i][0] || '').trim();
        if(k && fresh[k] === undefined) fresh[k] = i + LOC_SYNC_FIRST_ROW;
      }
    }
    try{ srcIndexCacheSet_(fresh); }catch(err){}
    const again = readWith(fresh, pass.stale);
    Object.keys(again.out).forEach(function(k){ pass.out[k] = again.out[k]; });
  }
  // 儲位（文山倉儲位主檔 C 欄）：條碼板要印「這件放哪」。只讀 A~C、一次讀齊；
  // 索引過期對不上的就留空，不為了一格儲位去重建整份索引。
  const locs = {}, locNames = {};
  try{
    const lsh = getLocMapSheet_();
    if(lsh){
      const lidx = locIndex_(lsh);
      const lrows = [];
      skus.forEach(function(k){ if(lidx[k]) lrows.push(lidx[k]); });
      const lby = lrows.length ? readRowsClustered_(lsh, lrows, 1, LOCMAP_COL.location) : {};
      skus.forEach(function(k){
        const v = lby[lidx[k]];
        if(v && String(v[LOCMAP_COL.sku - 1] || '').trim() === k){
          locs[k] = String(v[LOCMAP_COL.location - 1] || '').trim();
          locNames[k] = String(v[LOCMAP_COL.name - 1] || '').trim();
        }
      });
    }
  }catch(err){ /* 儲位讀不到不影響品名價格 */ }
  const results = {};
  skus.forEach(function(k){
    // ERP 庫存表查不到、但儲位表有品名的（實際發生：條碼板第一張印出來沒有品名）：
    // 品名先用儲位表的，價格空著，並標 fromLocMap 讓畫面提醒「ERP 查無價格」。
    if(!pass.out[k] && locNames[k]) results[k] = {sku: k, baseName: locNames[k], spec: '', listPrice: '', specialPrice: '', fromLocMap: true};
    else results[k] = pass.out[k] || {sku: k, notFound: true};
    results[k].location = locs[k] || '';
  });
  return {ok:true, results: results};
}


// ================= 條碼板共用待印清單 =================
// 現場用手機／盤點機掃商品加入，辦公室用電腦列印——清單不能只存在掃的那一台。
// 存在後端一張小表，所有裝置看同一份；電腦印完再移除。
// 只有加入／移除兩種動作，而且都是「集合」操作（加已經有的不重複、移除沒有的不報錯），
// 所以斷線時前端先排隊，連上再一起送，順序重送也不會壞。
const SHEET_LABEL_QUEUE = '條碼板待印';
const LABEL_QUEUE_HEADER = ['labelSku', 'addedBy', 'addedAt'];
const LABEL_QUEUE_MAX = 2000;
function labelQueueRead_(){
  const seen = {}, out = [];
  readRows(SHEET_LABEL_QUEUE, LABEL_QUEUE_HEADER).forEach(function(r){
    const sku = String(r.labelSku || '').trim();
    if(!sku || seen[sku]) return;
    seen[sku] = 1;
    out.push({sku: sku, by: String(r.addedBy || ''), at: String(r.addedAt || '')});
  });
  return out;
}
function getLabelQueue(){
  return {ok:true, items: labelQueueRead_()};
}
// body.ops：[{op:'add'|'remove', skus:[...]}, ...] 依序套用；body.by：加入人姓名
function labelQueueOps(body){
  const ops = (body && body.ops) || [];
  const by = String((body && body.by) || '').trim();
  const list = labelQueueRead_();
  const idx = {};
  list.forEach(function(x, i){ idx[x.sku] = i; });
  const now = nowStamp_();
  let added = 0, removed = 0;
  ops.forEach(function(o){
    const skus = ((o && o.skus) || []).map(function(k){ return String(k || '').trim(); }).filter(Boolean);
    if(o.op === 'add'){
      skus.forEach(function(k){
        if(idx[k] !== undefined || list.length >= LABEL_QUEUE_MAX) return;
        idx[k] = list.length; list.push({sku: k, by: by, at: now}); added++;
      });
    }else if(o.op === 'remove'){
      const rm = {};
      skus.forEach(function(k){ if(idx[k] !== undefined){ rm[k] = 1; removed++; } });
      if(Object.keys(rm).length){
        const keep = list.filter(function(x){ return !rm[x.sku]; });
        list.length = 0; Array.prototype.push.apply(list, keep);
        Object.keys(idx).forEach(function(k){ delete idx[k]; });
        list.forEach(function(x, i){ idx[x.sku] = i; });
      }
    }
  });
  if(added || removed){
    const sh = getSheet(SHEET_LABEL_QUEUE, LABEL_QUEUE_HEADER);
    try{ labelQueueEnsureLink_(); }catch(e){}
    const last = sh.getLastRow();
    if(last > 1) sh.getRange(2, 1, last - 1, LABEL_QUEUE_HEADER.length).clearContent();
    if(list.length){
      sh.getRange(2, 1, list.length, LABEL_QUEUE_HEADER.length).setNumberFormat('@');
      sh.getRange(2, 1, list.length, LABEL_QUEUE_HEADER.length)
        .setValues(list.map(function(x){ return [x.sku, x.by, x.at]; }));
    }
  }
  return {ok:true, items: list, added: added, removed: removed};
}
