// 價格異動紀錄的離線測試台
//
// 用法：cp Code.gs /tmp/CodeRun.js && node tests/price_watch_harness.js /tmp/CodeRun.js
//
// 真的執行 Code.gs 的 checkPriceChanges_，來源分頁、後端分頁都是假的。
// 要驗的是：第一次只建基準不亂記、真的改價才記、來源沒載入完不能記一大片假異動、
// 新貨號不算異動、來源一格都不寫。
const fs = require('fs'), vm = require('vm');

function makeSheet(name, rows){
  const sh = {
    _name:name, _rows: rows.map(r=>r.slice()), _hidden:false, _writes:0,
    getName(){ return this._name; },
    getLastRow(){ let last=0; this._rows.forEach((r,i)=>{ if(r.some(v=>String(v==null?'':v)!=='')) last=i+1; }); return last; },
    getLastColumn(){ return Math.max.apply(null, this._rows.map(r=>r.length).concat([1])); },
    getRange(r,c,nr,nc){
      nr=nr==null?1:nr; nc=nc==null?1:nc;
      const api = {
        getValues(){ const o=[]; for(let i=0;i<nr;i++){ const row=sh._rows[r-1+i]||[]; const t=[];
          for(let j=0;j<nc;j++) t.push(row[c-1+j]===undefined?'':row[c-1+j]); o.push(t);} return o; },
        setValues(v){ sh._writes++;
          for(let i=0;i<v.length;i++){ while(sh._rows.length < r+i) sh._rows.push([]);
            const row = sh._rows[r-1+i]; for(let j=0;j<v[i].length;j++) row[c-1+j]=v[i][j]; } return api; },
        clearContent(){ sh._writes++; for(let i=0;i<nr;i++){ const row=sh._rows[r-1+i]; if(row) for(let j=0;j<nc;j++) row[c-1+j]=''; } return api; },
        setNumberFormat(){ return api; }, setNote(){ return api; },
        getValue(){ return api.getValues()[0][0]; },
        setValue(v){ return api.setValues([[v]]); },
        clearFormat(){ return api; }, merge(){ return api; },
        // 顏色、粗體記在列上（列被插入／刪除時跟著搬）
        setBackgrounds(v){ v.forEach((row, i) => { const R = sh._rows[r-1+i]; R._bg = row.slice(); }); return api; },
        setFontColors(v){ v.forEach((row, i) => { sh._rows[r-1+i]._fc = row.slice(); }); return api; },
        setFontWeights(v){ v.forEach((row, i) => { sh._rows[r-1+i]._fw = row.slice(); }); return api; },
      };
      return api;
    },
    appendRow(v){ this._rows.push(v.slice()); },
    deleteRow(r){ this._writes++; this._rows.splice(r - 1, 1); },
    deleteRows(r, n){ this._writes++; this._rows.splice(r - 1, n); },
    insertRowsBefore(r, n){ const add = []; for(let i = 0; i < n; i++) add.push([]); this._rows.splice(r - 1, 0, ...add); },
    setFrozenRows(n){ this._frozen = n; },
    isSheetHidden(){ return this._hidden; }, hideSheet(){ this._hidden = true; }, showSheet(){ this._hidden = false; },
    getProtections(){ return this._prot || []; },
    protect(){ const p = {warn: false, desc: '', setDescription(d){ this.desc = d; return this; }, setWarningOnly(w){ this.warn = w; return this; }};
      this._prot = [p]; return p; },
  };
  return sh;
}

const PROPS = {};
const DAY = {d: '2026/11/24'};
const SHEETS = {};
const BACKEND = {
  getSheetByName: n => SHEETS[n] || null, getSheets: () => Object.values(SHEETS),
  insertSheet: n => (SHEETS[n] = makeSheet(n, [])),
  getSpreadsheetTimeZone: () => 'Asia/Taipei',
};
let SRC;   // 「山物地圖(快取)」
// 「 文山倉儲位」：A 品號、B 品名、C 儲位（條碼板要印儲位）
const LOCSH = makeSheet(' 文山倉儲位', [['品號','品名','儲位'], ['0100002','防風頭巾','C01-2、K08-1'], ['0100003','x','A04-3'], ['ONLYLOC','冰絲魔術頭巾 天空','C06-2上']]);
const SOURCE = { getSheetByName: n => (n === '山物地圖(快取)' ? SRC : (n === ' 文山倉儲位' ? LOCSH : null)), getSheets: () => [SRC, LOCSH] };
const sandbox = {
  console, Logger:{ log(){} },
  Utilities:{ formatDate: (d, tz, fmt) => (fmt === 'yyyy/MM/dd' ? DAY.d : DAY.d + ' 10:00:00'), sleep(){} },
  CacheService:{ getScriptCache: () => ({ get:()=>null, put(){}, remove(){}, getAll:()=>({}), putAll(){} }) },
  PropertiesService:{ getScriptProperties: () => ({
    getProperty: k => (PROPS[k] === undefined ? null : PROPS[k]), setProperty: (k,v) => { PROPS[k] = String(v); } }) },
  LockService:{ getScriptLock: () => ({ tryLock: () => true, releaseLock(){} }) },
  ScriptApp:{}, UrlFetchApp:{}, ContentService:{}, HtmlService:{}, MimeType:{}, DriveApp:{},
  Session:{ getEffectiveUser: () => ({ getEmail: () => 't@e.com' }) },
  SpreadsheetApp:{ getActiveSpreadsheet: () => BACKEND, openById: () => SOURCE, flush(){}, ProtectionType:{SHEET:'SHEET'} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const src = fs.readFileSync(process.argv[2],'utf8')
  + "\n;globalThis.__x = {getLabelInfo, getLabelQueue, labelQueueOps, SHEET_LABEL_QUEUE, checkPriceChanges_, normPrice_, SHEET_PRICE_LOG, SHEET_PRICE_SNAP, PRICE_LOG_COLS, PRICE_COLOR, HEADER_LABELS,"
  + " PRICE_WATCH_PROP_FULLAT};\n";
vm.runInContext(src, sandbox, { filename:'Code.gs' });
const X = sandbox.__x;

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra===undefined?'':JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

const HDR = ['1124更','品名','規格','ODM士林倉','三相之力','山物獵人網購倉','中華門市倉','門外漢門市倉','網購庫存倉','總倉','商品在途倉','總計','定價','特惠價'];
function srcRow(sku, list, special, name){ return [sku, name || ('商品'+sku), '規格'+sku, 0,0,0,0,0,1,0,0,1, list, special]; }
function buildSource(version, rows){
  SRC = makeSheet('山物地圖(快取)', [['人工表頭（過期）'], [version].concat(HDR.slice(1))].concat(rows));
}
// 1200 列（來源少於 1000 列會被當成還在載入）
function baseRows(){
  const rows = [];
  for(let i = 0; i < 1200; i++) rows.push(srcRow('0' + (100000 + i), 1000 + i, i % 3 === 0 ? '' : 900 + i));
  return rows;
}
// 價格異動紀錄是給人看的版面：第 1 列說明，之後一天一塊（標題列、欄位名稱列、資料列、空白列）
const TITLE_RE = /^\d{4}\/\d\d\/\d\d　價格異動/;
function blocks(){
  const sh = SHEETS[X.SHEET_PRICE_LOG]; if(!sh) return [];
  const out = []; let cur = null, stage = 0;
  sh._rows.slice(1).forEach(R => {
    const t = String(R[0] || '');
    if(TITLE_RE.test(t)){ cur = {title: t, header: null, rows: []}; out.push(cur); stage = 1; return; }
    if(!cur) return;
    if(stage === 1){ cur.header = R.slice(0, 9); stage = 2; return; }
    if(stage === 2){ if(!R.some(v => v !== '' && v !== undefined)){ stage = 0; return; } cur.rows.push(R); }
  });
  return out;
}
function logRows(){ return [].concat.apply([], blocks().map(b => b.rows)); }

console.log('\n【價格正規化】');
ck('數字與千分位字串視為同一個', X.normPrice_(1280) === '1280' && X.normPrice_('1,280') === '1280' && X.normPrice_(1280.0) === '1280');
ck('空白是空字串', X.normPrice_('') === '' && X.normPrice_(null) === '');
ck('看不懂的回 null（這輪不判斷）', X.normPrice_('#N/A') === null && X.normPrice_('Loading...') === null);

console.log('\n【第一次執行】只建基準，不記異動');
buildSource('1124更', baseRows());
let r = X.checkPriceChanges_({});
ck('回報建立基準 1200 筆', r.ok && r.建立基準 === 1200, r);
ck('沒有任何異動紀錄', logRows().length === 0, logRows().length);
ck('快照分頁有 1200 列、看得到、編輯會跳警告（不擋）', SHEETS[X.SHEET_PRICE_SNAP]._rows.length === 1201 && !SHEETS[X.SHEET_PRICE_SNAP]._hidden &&
  SHEETS[X.SHEET_PRICE_SNAP]._prot && SHEETS[X.SHEET_PRICE_SNAP]._prot[0].warn === true);
ck('異動紀錄分頁一開始就建立，第一列寫已建立基準', SHEETS[X.SHEET_PRICE_LOG] && /最後檢查：.*已建立 1200 個貨號的價格基準/.test(String(SHEETS[X.SHEET_PRICE_LOG]._rows[0][0])),
  SHEETS[X.SHEET_PRICE_LOG] && SHEETS[X.SHEET_PRICE_LOG]._rows[0]);
ck('快照的貨號保留開頭的 0', SHEETS[X.SHEET_PRICE_SNAP]._rows[1][0] === '0100000', SHEETS[X.SHEET_PRICE_SNAP]._rows[1]);
ck('來源一格都沒寫', SRC._writes === 0);

console.log('\n【價格沒變】指紋一樣 → 直接跳過');
r = X.checkPriceChanges_({});
ck('跳過', r.skipped === true, r);

console.log('\n【改價】');
const rows2 = baseRows();
rows2[5][12] = 1999;                 // 0100005 定價 1005 → 1999
rows2[7][13] = '';                   // 0100007 特惠價 907 → 空白（取消特惠）
rows2[9][12] = '1,009';              // 0100009 定價寫法不同但數字一樣 → 不算異動
rows2[3][13] = 555;                  // 0100003 特惠價 空白 → 555（新增特惠）
rows2.push(srcRow('NEW001', 300, 250));   // 新貨號
buildSource('1125更', rows2);
r = X.checkPriceChanges_({});
ck('偵測到 3 筆異動、1 個新貨號', r.ok && r.價格異動 === 3 && r.新貨號 === 1, r);
ck('第一列狀態：異動 3 筆、新上架 1 個', /最後檢查：.*價格異動 3 筆.*新上架 1 個/.test(String(SHEETS[X.SHEET_PRICE_LOG]._rows[0][0])), SHEETS[X.SHEET_PRICE_LOG]._rows[0][0]);
const L = logRows();
const H = ['priceDate','priceSku','baseName','spec','kind','oldListPrice','oldSpecialPrice','newListPrice','newSpecialPrice'];
const row = sku => L.find(x => x[H.indexOf('priceSku')] === sku);
const r5 = row('0100005');
ck('定價改了：原始 1005 → 現行 1999，特惠價兩邊都是 905', r5 && r5[H.indexOf('oldListPrice')] === '1005' && r5[H.indexOf('newListPrice')] === '1999'
   && r5[H.indexOf('oldSpecialPrice')] === '905' && r5[H.indexOf('newSpecialPrice')] === '905', r5);
ck('有日期、品名、規格', r5 && r5[H.indexOf('priceDate')] === '2026/11/24' && r5[H.indexOf('baseName')] === '商品0100005' && r5[H.indexOf('spec')] === '規格0100005', r5);
let B = blocks();
ck('一個區塊：標題列有日期、筆數、價格指紋', B.length === 1 && B[0].title.indexOf('2026/11/24　價格異動 3 筆（定價有變 1、只改特惠價 2）') === 0 && B[0].title.indexOf('來源：指紋') > 0, B[0] && B[0].title);
ck('區塊第二列是欄位名稱', B[0].header.join(',') === '日期,貨號,品名,規格,變動項目,原始定價,原始特惠價,現行定價,現行特惠價', B[0].header);
ck('定價有變的排最前面', B[0].rows[0][1] === '0100005' && B[0].rows[0][4] === '定價', B[0].rows.map(x => x[1] + x[4]));
ck('定價有變：整列紅底，原始／現行定價格子深紅粗體', r5._bg[0] === X.PRICE_COLOR.listRow && r5._bg[5] === X.PRICE_COLOR.listCell && r5._bg[7] === X.PRICE_COLOR.listCell
   && r5._fc[7] === X.PRICE_COLOR.listFont && r5._fw[7] === 'bold', {bg: r5._bg, fc: r5._fc});
ck('只改特惠價：整列黃底，特惠價格子較深', row('0100003')._bg[0] === X.PRICE_COLOR.specialRow && row('0100003')._bg[8] === X.PRICE_COLOR.specialCell, row('0100003')._bg);
ck('第 1 列是固定說明、凍結', SHEETS[X.SHEET_PRICE_LOG]._rows[0][0].indexOf('最新的一天在最上面') >= 0 && SHEETS[X.SHEET_PRICE_LOG]._frozen === 1);
const r6 = row('0100007');
ck('取消特惠：原始特惠 907 → 現行空白', r6 && r6[H.indexOf('oldSpecialPrice')] === '907' && r6[H.indexOf('newSpecialPrice')] === '', r6);
const r3 = row('0100003');
ck('新增特惠：原始空白 → 555', r3 && r3[H.indexOf('oldSpecialPrice')] === '' && r3[H.indexOf('newSpecialPrice')] === '555', r3);
ck('千分位寫法不同不算異動', !row('0100009'));
ck('新貨號不算異動', !row('NEW001'));

console.log('\n【同樣的資料再比一次】不能重複記');
r = X.checkPriceChanges_({force:true});
ck('0 筆異動', r.ok && r.價格異動 === 0, r);
ck('紀錄還是 3 筆', logRows().length === 3, logRows().length);

console.log('\n【看價格本身，不看 A2】2026-12-10：A2 變成第一筆品號、永遠不變，系統以為來源沒更新，兩週一次都沒比');
const rows3 = rows2.map(x=>x.slice()); rows3[8][12] = 2222;
buildSource('1125更', rows3);   // A2 沒變、但有一個價格變了
r = X.checkPriceChanges_({});
ck('A2 一樣、價格變了：照樣整張比，抓到 1 筆', r.ok && !r.skipped && r.價格異動 === 1, r);
r = X.checkPriceChanges_({});
ck('價格都沒再變：跳過', r.skipped === true, r);
ck('跳過時第一列寫「價格跟上次比對時一樣」', /價格跟上次比對時一樣/.test(String(SHEETS[X.SHEET_PRICE_LOG]._rows[0][0])), SHEETS[X.SHEET_PRICE_LOG]._rows[0][0]);
buildSource('1126更', rows3);   // A2 換了、價格沒變
r = X.checkPriceChanges_({});
ck('A2 換了但價格沒變：一樣跳過（不白跑）', r.skipped === true, r);

console.log('\n【現場的樣子：第 2 列已經是第一筆資料（沒有表頭）】那一筆也要比到');
const rowsNoHdr = rows3.map(x => x.slice()); rowsNoHdr[0][12] = 3333;   // 改的正好是第一筆
SRC = makeSheet('山物地圖(快取)', [['人工表頭（過期）']].concat(rowsNoHdr));
r = X.checkPriceChanges_({});
ck('第 2 列那一筆（第一筆品號）的改價也抓得到', r.ok && !r.skipped && r.價格異動 === 1 && logRows().some(x => x[1] === rowsNoHdr[0][0]), r);
buildSource('1126更', rowsNoHdr);   // 回到有表頭的樣子，後面的測試照舊
X.checkPriceChanges_({force: true});

console.log('\n【來源還沒載入完】');
const nBefore = logRows().length;
buildSource('1127更', baseRows().slice(0, 10));
r = X.checkPriceChanges_({});
ck('只有 10 列：不比、不記', r.ok === false && logRows().length === nBefore, {r, n: logRows().length});
r = X.checkPriceChanges_({});
ck('上一輪被擋下沒記指紋：下一小時會再試，不會被當成「沒變」跳過', r.skipped !== true, r);
const blankRows = baseRows().map(x => { const y = x.slice(); y[12] = ''; y[13] = ''; return y; });
buildSource('1127更', blankRows);
r = X.checkPriceChanges_({});
ck('一大片價格同時變空白：判斷是讀到一半，不記', r.ok === false && logRows().length === nBefore, {r, n: logRows().length});
const loading = baseRows().map(x => { const y = x.slice(); y[12] = 'Loading...'; return y; });
buildSource('1127更', loading);
r = X.checkPriceChanges_({});
ck('格子是 Loading...：那些列這輪不判斷', r.ok && r.價格異動 === 0 && r.讀不懂略過 === 1200, r);
ck('讀不懂的列快照沒被弄丟', SHEETS[X.SHEET_PRICE_SNAP]._rows.filter(x=>x[0]).length >= 1201, SHEETS[X.SHEET_PRICE_SNAP]._rows.length);

console.log('\n【以天為單位】同一天同一個貨號只有一列');
buildSource('1128更', rows3);            // 先恢復正常來源
PROPS[X.PRICE_WATCH_PROP_FULLAT] = '0';
X.checkPriceChanges_({});
const before = logRows().length;
const rows4 = rows3.map(x=>x.slice()); rows4[5][12] = 2500;      // 0100005 今天第二次改：1999 → 2500
buildSource('1128更B', rows4);
r = X.checkPriceChanges_({});
let L2 = logRows();
const same = L2.filter(x => x[H.indexOf('priceSku')] === '0100005');
ck('同一天第二次改價：還是只有一列', same.length === 1 && L2.length === before, {n: same.length, before, now: L2.length});
ck('原始定價留著當天開始的 1005、現行更新成 2500', same[0] && same[0][H.indexOf('oldListPrice')] === '1005' && same[0][H.indexOf('newListPrice')] === '2500', same[0]);
ck('回報「今天再次變動 1」', r.今天再次變動 === 1 && r.今天新增 === 0, r);
const rows5 = rows4.map(x=>x.slice()); rows5[5][12] = 1005;      // 又改回原價
buildSource('1128更C', rows5);
r = X.checkPriceChanges_({});
L2 = logRows();
ck('當天改回原價：那一列拿掉', !L2.some(x => x[H.indexOf('priceSku')] === '0100005') && r.今天改回原價移除 === 1, r);
ck('其他貨號的列沒被動到', L2.length === before - 1 && L2.some(x => x[H.indexOf('priceSku')] === '0100007'), L2.map(x=>x[H.indexOf('priceSku')]));
DAY.d = '2026/11/25';
const rows6 = rows5.map(x=>x.slice()); rows6[5][12] = 1100;
buildSource('1129更', rows6);
r = X.checkPriceChanges_({});
L2 = logRows();
const nextDay = L2.filter(x => x[H.indexOf('priceSku')] === '0100005');
ck('隔天再改：新的一天新的一列', nextDay.length === 1 && nextDay[0][H.indexOf('priceDate')] === '2026/11/25' && r.今天新增 === 1, {nextDay, r});
B = blocks();
ck('最新的一天在最上面', B.length === 2 && B[0].title.indexOf('2026/11/25') === 0 && B[1].title.indexOf('2026/11/24') === 0, B.map(b => b.title.slice(0, 10)));
ck('前一天的區塊原封不動（顏色也還在）', B[1].rows.length === before - 1 && B[1].rows.every(x => x._bg && x._bg.length === 9), B[1].rows.length);

console.log('\n【商品條碼板】getLabelInfo 讀品名、規格、定價、特惠價');
const rowsL = baseRows(); rowsL[2][1] = '防風頭巾'; rowsL[2][13] = 399;
buildSource('1130更', rowsL);
r = X.getLabelInfo({skus: ['0100002', '0100003', 'NOPE', '0100002']});
ck('查得到的有品名、規格、定價、特惠價', r.ok && r.results['0100002'].baseName === '防風頭巾' && r.results['0100002'].spec === '規格0100002'
   && r.results['0100002'].listPrice === '1002' && r.results['0100002'].specialPrice === '399', r.results['0100002']);
ck('沒有特惠價的是空字串', r.results['0100003'].specialPrice === '', r.results['0100003']);
ck('帶出儲位（儲位主檔 C 欄原樣）', r.results['0100002'].location === 'C01-2、K08-1' && r.results['0100003'].location === 'A04-3', [r.results['0100002'].location, r.results['0100003'].location]);
ck('查不到的儲位是空字串', r.results.NOPE.location === '', r.results.NOPE);
ck('查不到的標 notFound', r.results.NOPE && r.results.NOPE.notFound === true, r.results.NOPE);
ck('重複的貨號只回一次', Object.keys(r.results).length === 3, Object.keys(r.results));
const realIdx = sandbox.srcSkuIndex_;
sandbox.srcSkuIndex_ = () => ({'0100002': 3 + 7, '0100003': 3 + 3});   // 0100002 的列號過期（指到別的貨號）
r = X.getLabelInfo({skus: ['0100002', '0100003']});
ck('索引過期：重讀一次還是拿到正確那一列', r.results['0100002'].baseName === '防風頭巾' && r.results['0100003'].listPrice === '1003', r.results);
sandbox.srcSkuIndex_ = realIdx;
ck('沒給貨號：回錯誤', X.getLabelInfo({skus: []}).ok === false);
r = X.getLabelInfo({skus: ['ONLYLOC']});
ck('ERP 查無、儲位表有：品名用儲位表的、標 fromLocMap、價格空', r.results.ONLYLOC.baseName === '冰絲魔術頭巾 天空' && r.results.ONLYLOC.fromLocMap === true &&
  !r.results.ONLYLOC.notFound && r.results.ONLYLOC.listPrice === '' && r.results.ONLYLOC.location === 'C06-2上', r.results.ONLYLOC);
ck('查詢不寫來源', SRC._writes === 0);

console.log('\n【條碼板共用待印清單】');
ck('一開始是空的', X.getLabelQueue().items.length === 0);
r = X.labelQueueOps({by: '郭', ops: [{op: 'add', skus: ['0100002', '0100003']}]});
ck('加兩個', r.ok && r.items.map(x => x.sku).join(',') === '0100002,0100003' && r.items[0].by === '郭', r.items);
r = X.labelQueueOps({by: '蔡', ops: [{op: 'add', skus: ['0100003', '0100004']}]});
ck('重複的不重複加、加入人保留原本的', r.items.map(x => x.sku).join(',') === '0100002,0100003,0100004' && r.items[1].by === '郭' && r.items[2].by === '蔡' && r.added === 1, r);
r = X.labelQueueOps({by: '蔡', ops: [{op: 'remove', skus: ['0100002', 'NOPE']}, {op: 'add', skus: ['0100005']}]});
ck('一次送多個動作照順序套用；移除沒有的不報錯', r.items.map(x => x.sku).join(',') === '0100003,0100004,0100005' && r.removed === 1, r);
ck('別台裝置讀到同一份（存在後端表）', X.getLabelQueue().items.map(x => x.sku).join(',') === '0100003,0100004,0100005');
ck('貨號開頭的 0 保留', SHEETS[X.SHEET_LABEL_QUEUE]._rows[1][0] === '0100003', SHEETS[X.SHEET_LABEL_QUEUE]._rows[1]);
r = X.labelQueueOps({ops: [{op: 'remove', skus: ['0100003', '0100004', '0100005']}]});
ck('全部移除後是空的，表上沒有殘留', r.items.length === 0 && X.getLabelQueue().items.length === 0, r);
ck('沒有變動就不寫表', (() => { const before = SHEETS[X.SHEET_LABEL_QUEUE]._writes; X.labelQueueOps({ops: []}); return SHEETS[X.SHEET_LABEL_QUEUE]._writes === before; })());

console.log(fail ? '\n有 '+fail+' 項失敗' : '\n全部通過：第一次只建基準、改價才記、寫法不同不算、新貨號不算、沒載入完不亂記、來源不寫');
process.exit(fail?1:0);
