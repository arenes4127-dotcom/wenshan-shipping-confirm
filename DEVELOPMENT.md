# 文山出貨確認系統 — 開發文件

秀山莊文山倉的出貨／揀貨／調撥驗收／儲位管理系統。

> 這份文件是在「本機開發資料夾整個遺失」之後，從原始碼逆向整理出來的完整架構備存。
> 目的是：**任何人（或任何 AI）從零接手，只讀這一份就能重建出完整的心智模型**。
>
> 版本基準：`Code.gs` @ `BACKEND_VERSION = 2026-08-26.158`／7,831 行，`index.html`／5,571 行。

---

## 目錄

1. [系統全貌](#1-系統全貌)
2. [資料模型](#2-資料模型)
3. [後端 API](#3-後端-api)
4. [前端結構](#4-前端結構)
5. [核心業務流程](#5-核心業務流程)
6. [自動排程](#6-自動排程)
7. [快取策略](#7-快取策略)
8. [效能與延遲](#8-效能與延遲)（← 目前最大的待改善項）
9. [部署](#9-部署)
10. [踩過的坑](#10-踩過的坑)

---

## 1. 系統全貌

三層，各自跑在不同地方。理解這個分層是理解一切的前提。

```
┌─────────────────────────────────────────────────────────┐
│  前端  index.html（單檔 5,571 行，含全部 CSS/JS）        │
│  部署：GitHub Pages（純靜態）                            │
│  https://arenes4127-dotcom.github.io/wenshan-shipping-confirm/ │
└───────────────────────┬─────────────────────────────────┘
                        │  fetch POST（text/plain 避開 CORS preflight）
                        ▼
┌─────────────────────────────────────────────────────────┐
│  後端  Code.gs（7,831 行）                               │
│  部署：Google Apps Script Web App                        │
│  scriptId    1KIDgqKPeVzveXky1f_6yXBjVsMvFWNMAPrhbxR67AOntEQaIZ9fmPuDD │
│  deployment  AKfycbxdzii_g-Dv59KDLIiWa2B7adWyv_JuLoBQBfP42INKYv7L6kOFtN7vseYFwHsa1RJG │
└───────────────────────┬─────────────────────────────────┘
                        │  SpreadsheetApp
                        ▼
┌─────────────────────────────────────────────────────────┐
│  資料  Google 試算表（19 個分頁）                        │
│  文山出貨確認系統-後端  1ogk_YvgJvFhjlnlF0QFiy1LaNMd89Qoe49slswk7Ubs │
└─────────────────────────────────────────────────────────┘
```

### 為什麼前端不走 HtmlService

`index.html` 是**純靜態網頁**，不是 Apps Script 的 HTML 樣板。它用 `fetch` 打後端的 `/exec`。

這個選擇的後果，每一條都要記住：

- `.claspignore` 用**白名單**把 `index.html` 擋在 Apps Script 之外（只放行 `Code.gs` + `appsscript.json`）
- 前後端**部署管道完全不同**：前端 push 到 `master` 由 GitHub Pages 自動發布；後端要跑 `deploy.sh`
- 兩邊可能不同步。所以後端有 `BACKEND_VERSION`，前端「設定 → 測試連線」會顯示它
- 跨網域，所以請求用 `Content-Type: text/plain` 避開 CORS preflight，後端自己 `JSON.parse`

### 外部相依

| 名稱 | ID | 用途 | 可否寫入 |
|---|---|---|---|
| 文山出貨確認系統-後端 | `1ogk_Yvg...` | 本系統的主資料庫，Apps Script 綁在這上面 | ✅ 完全擁有 |
| 文山核對 工作區 | `1vCCJS_iHZDUnoFFjnqiT-ZySwCoKFxx4HXRwqrmtVmU` | 使用者原生業務表（文山出貨V2／國際碼） | ❌ **唯讀，使用者交代不可修改** |
| 文山出貨 工作區 | `1wMrjppENakDhT354VJ6-W7txoG9FSwYR2OjMzPRl2KQ` | 「調撥驗收」鏡射目標 | ⚠️ 破例可寫，僅限該分頁 |
| 文山出貨資料（舊揀貨系統） | `14pIz63eSCutMgmufNdpfWQHPfVbWCc5bxAFhA7YLt88` | 「出貨訂單資料」撿貨人回寫；「舊系統已揀」讀取 | ⚠️ 破例可寫，僅限該分頁 AA（撿貨人）、AB（撿貨時間）兩欄；預設關閉，後端選單「舊揀貨系統回寫」開關 |
| 規格選項_圖片_貨號對應_四賣場總表 | `1DeqU2CnmM1XL-J3IudjDzc8OmMuv7Bqz` | ODM／蝦皮商品規格、價格、圖片來源 | ✅ |
| 文山核對 資料夾 | `1quwo_65K5YQMZtuLD-vkheg-g97kYond` | 上述檔案所在；也放 `index.html` 離線備援副本 | ✅ |

### 前端資產

| 檔案 | 用途 |
|---|---|
| `zbar-wasm.min.js` + `zbar.wasm` | 相機掃描的條碼解碼引擎（ZBar 編譯成 WebAssembly） |
| `barcode-detector-polyfill.min.js` | 舊瀏覽器的 `BarcodeDetector` 介面補丁 |

兩者都 **vendor 進 repo 同網域**，不走外部 CDN——倉庫網路只放行自己網域。
載入路徑帶 `?v=ZBAR_ASSET_VERSION` 做 cache-busting，改檔案內容時要記得同步改那個常數。

---

## 2. 資料模型

### 分頁總覽

| 分頁 | 常數 | 欄數 | 性質 |
|---|---|---|---|
| 訂單 | `SHEET_ORDERS` | 24 | 主檔，持續更新 |
| 訂單明細 | `SHEET_DETAIL` | 5 | 每次同步重建 |
| 出貨紀錄 | `SHEET_LOG` | 24 | 累加，**每天 20:00 備份後清空** |
| 揀貨紀錄 | `SHEET_PICKLOG` | 12 | 累加 |
| 調撥單匯入 | `SHEET_TRANSFER_STAGE` | — | 人工貼上的暫存區 |
| 調撥單 | `SHEET_TRANSFER` | 15 | 主檔 |
| 調撥驗收紀錄 | `SHEET_TRANSFERLOG` | 8 | 累加 |
| 儲位異動紀錄 | `SHEET_LOCLOG` | 12 | 累加（第 12 欄「庫存數量」2026-12 加，舊列空白） |
| 舊系統回寫紀錄 | `SHEET_LEGACY_LEDGER` | 7 | 我們寫進舊揀貨系統 AA 的紀錄，只留 3 天 |
| 舊系統回寫預覽 | `SHEET_LEGACY_PREVIEW` | — | 選單「預覽」時重建，只給人看 |
| 每日統計 | `SHEET_DAILY_STATS` | 49 | 每天 20:00 寫一列 |
| KPI統計 | `SHEET_KPI` | — | 從每日統計彙總 |
| 儀表板 | `SHEET_DASHBOARD` | — | 純公式 |
| 訂單修改 | `SHEET_AMEND` | — | 人工修改**指令** |
| 人員 | `SHEET_STAFF` | 2 | APP 存檔時整份覆蓋 |
| 系統紀錄 | `SHEET_SYSLOG` | 5 | 稽核 |
| 商品主圖 | `SHEET_PRODUCT_IMAGE` | 3 | 貨號→圖片ID |
| 蝦皮資料更新 ×3 | `SHEET_SHOPEE_STAGE*` | — | 每週例行暫存 |
| 文山出貨V2 / 條碼轉品號 / 特殊註記 | — | — | IMPORTRANGE 鏡像（唯讀） |

13 張由系統自動讀寫的分頁，A1 都掛了「請勿手動更動」的附註（`systemSheetNotesMap_()`）。

### 訂單（`ORDERS_HEADER`，24 欄）

```
orderNo  store  date  itemsJson  skuSummary  nameSummary  status
claimedBy  claimedAt  updatedAt  shipMethod  routingStatus  manualClose
logisticsConfirmed  logisticsTime  pickedJson  specialNote  itemsOverrideJson
pickDoneAt  pickDoneBy
createdAt  pickStartAt  shipStartAt  shipDoneAt          ← 時間軸五欄
```

三個設計決策值得記住：

**`itemsOverrideJson` 存的是「指令」不是「結果」。**
訂單每天同步 4 次以上，每次都從來源整列重寫。直接改品項的話，下一次同步就被蓋回去。
存成「缺貨不出 / 改數量 / 換貨號 / 加品項」這種指令，來源之後又變動（客服改了數量）也還套得上。

**時間軸固定在訂單自己身上。**
進單→揀貨→出貨→進籃這幾段時間，散在揀貨紀錄／出貨紀錄裡也算得出來，但出貨紀錄每晚清空、
揀貨紀錄要掃全表，KPI 每天重算很吃力，而且過了那天就再也回不去。

**狀態欄三種格式都要讀得懂。**
`textToStatus()` 同時吃舊的英文代碼（`pending`）、純中文（`待出貨`）、中文+燈號（`待出貨 🔵`）。
這樣改顯示格式不用強制跑資料轉換。

### 出貨紀錄（`LOG_HEADER`，24 欄）

**一列一品項**。同一次出貨有 N 個品項就連續寫 N 列，訂單層級欄位（運單編號／包貨人員／完成時間）每列重複。

這是從「itemsJson 整包塞一欄」改過來的，原本另開的「出貨紀錄明細」分頁因此不需要了。

⚠️ 這張表**每天 20:00 備份到 Drive 後整個清空**。任何需要跨日查詢的東西都不能只依賴它。

### 調撥單（`TRANSFER_HEADER`，15 欄）

```
batchId  sku  baseName  spec  qty  unit  reason  price  priceTotal
extraNote  scannedQty  status  importedAt  importedBy  doneAt
```

`status` ∈ `open` / `done` / `cancelled`。
驗收核對用**品號**而非整單：現場掃到什麼就核對什麼，以 FIFO（同品號取最早匯入且未收滿的那批）扣件。

---

## 3. 後端 API

單一入口 `doPost(e)`，用 `body.action` 分派，共 **25 個 action**。

### 分派與鎖

```js
const NO_LOCK_ACTIONS = {
  lookupLocation:1, lookupLocations:1, getLocationVocab:1, findSiblingSkus:1,
  listLocationContents:1, getShopeePriceInfo:1, getTransferPending:1, __versioncheck__:1
};

function doPost(e){
  const body = JSON.parse(e.postData.contents);
  const needsLock = !NO_LOCK_ACTIONS[body.action];
  const lock = needsLock ? LockService.getScriptLock() : null;
  if(lock) lock.waitLock(10000);
  ...
}
```

只讀的動作跳過鎖。這是為了避免「一個慢查詢卡住所有人」——查詢售價效能事故就是這樣來的。

> ⚠️ **鎖只在 `doPost` 這一層取得。** 排程觸發器（`autoSyncOrders_`、`hourlySync_` 等）
> 直接呼叫業務函式，**完全不經過這把鎖**。詳見 [§8 效能與延遲](#8-效能與延遲)。

### Action 清單

| Action | 鎖 | 說明 |
|---|:-:|---|
| `mergeOrders` | 🔒 | 從鏡像同步訂單進來 |
| `claimOrder` / `releaseOrder` | 🔒 | 認領／釋放訂單（避免兩人掃同一張） |
| `finalizeShipment` | 🔒 | **完成出貨**——寫訂單狀態＋出貨紀錄 |
| `importShippedBatch` | 🔒 | 匯入已出貨試算表 |
| `markPickedBatch` / `markPickDone` | 🔒 | 揀貨打勾（批次）／揀貨完成 |
| `logPickScanMiss` | 🔒 | 揀貨掃到不在單上的東西 |
| `changeLocation` / `changeLocationBatch` | 🔒 | 儲位異動（會回寫「文山地圖」） |
| `setStaffList` | 🔒 | 人員名單（整份覆蓋） |
| `scanTransferBatch` / `closeTransferItem` | 🔒 | 調撥驗收掃描／放棄 |
| `uploadFileToDrive` / `logNetFailures` / `runOneTimeSetup` | 🔒 | 工具 |
| `refreshProductImages` | 🔒 | 手動重抓商品圖 |
| `lookupLocation(s)` / `getLocationVocab` / `findSiblingSkus` / `listLocationContents` | — | 儲位查詢 |
| `getShopeePriceInfo` | — | 查詢售價 |
| `getTransferPending` | — | 待驗收清單 |
| `__versioncheck__` | — | 部署驗證專用 |

`doGet(e)` → `getState()`：回傳 `{orders, log, staff, version}`。前端**每 20 秒**背景輪詢這一支。

### 一次性函式白名單

Apps Script 編輯器的「選取函式」下拉偶爾會卡住／漏列。`ONE_TIME_SETUP_FUNCTIONS` 開了一個白名單，
讓維護／診斷函式能用 `runOneTimeSetup` 這個 action 直接觸發：

```powershell
Invoke-RestMethod -Uri $execUrl -Method Post -ContentType "application/json" `
  -Body '{"action":"runOneTimeSetup","name":"timeSingleTransferScan_"}'
```

只有白名單內的名字可以被呼叫，不能任意呼叫檔案裡其他函式。

---

## 4. 前端結構

### 八個畫面

| view | 內容 |
|---|---|
| `home` | 儀表板、同步按鈕 |
| `scan` | **出貨流程**：掃訂單號 → 逐件掃條碼 → 掃運單編號完成 |
| `orders` | 待出貨清單、訂單資料匯入 |
| `pick` | 揀貨（單張／批次兩種模式） |
| `transfer` | 調撥驗收 |
| `loc` | 儲位查詢／異動／紀錄儲位商品／查詢售價／同款規格 |
| `log` | 出貨紀錄 |
| `settings` | 後端網址、測試連線、人員管理 |

### 狀態

```js
let orders   = loadJSON(LS.orders, {});   // 訂單全集（後端鏡像）
let log      = loadJSON(LS.log, []);      // 出貨紀錄
let staff    = loadJSON(LS.staff, [...]); // 人員
let settings = {...};                     // 後端網址等
let barcodeMap = {};                      // 條碼 → 貨號
let current  = null;                      // 正在掃描的那張訂單
```

全部鏡射到 `localStorage`。**離線可用**是設計目標：網路斷了還能繼續掃，回線後補送。

### 掃描輸入：`wireScanInput()`

全系統有 **9 個掃描點**，統一走這一支：

```js
wireScanInput(inputOrder,        scanOrder);           // 出貨：訂單號
wireScanInput(inputBarcode,      scanShipmentBarcode); // 出貨：商品條碼
wireScanInput(inputFinalWaybill, finalizeShipment);    // 出貨：運單編號
wireScanInput(pickOrderInput,    scanPickOrder);       // 揀貨：訂單號
wireScanInput(pickBarcodeInput,  handlePickScan);      // 揀貨：商品
wireScanInput(transferScanInput, transferScan);        // 調撥驗收
wireScanInput(locSkuInput,       locScan);             // 儲位
wireScanInput(priceSkuInput,     priceScan);           // 查詢售價
wireScanInput(auditScanInput,    auditScan);           // 紀錄儲位商品
```

**多行模式（運單號）：** `wireScanInput(inputFinalWaybill, finalizeShipment, {multiline: true, idleMs: 400})`。
四大超商運單 QR 好幾行，掃描器每行送一次 Enter。一般模式收到第一個 Enter 就送出，剩下的行會打進
「訂單號」框、每行都被當成訂單去後端補抓（每次數秒）——現場「掃超商 QR 確認出貨卡很久」就是這個。
多行模式收到 Enter 先等 0.4 秒，整串收完（多行以空白接起）才送出。測試：`tests/waybill_qr_ui.js`。

**自動送出：** 沒有 Enter 的藍牙掃描器靠「4 個字在 135ms 內進來、或一次進來 4 個字以上」判定是掃描器，
停 `SCAN_IDLE_MS`（150ms）沒有新字就自動送出；人手打字不會觸發，要按「確認」。
設定頁「掃描器模式」開著時掃描框 `inputmode="none"`，手機不跳鍵盤（⌨ 鈕臨時叫出）。

**為什麼要這一層：** Point Mobile PM85 盤點機的 Wedge 設定送不出真正的 Enter 鍵，
而是把「`\`」「`n`」兩個**字面字元**打進輸入框。瀏覽器收不到 `keydown` 的 Enter，畫面就沒反應。

`wireScanInput` 同時監聽兩種：`keydown` 的真 Enter（一般 USB／藍牙掃描器）＋
`input` 事件裡尾端出現字面 `\n`。兩條路徑觸發完全相同的 handler。

每個掃描點旁邊還有 📷 相機按鈕，解碼出來的字串餵進**同一支** handler——
不管條碼是掃描器打進來的還是相機解出來的，判斷邏輯必須一模一樣，不能有兩套將來各自改壞。

---

## 5. 核心業務流程

### 出貨（view-scan）

```
掃訂單號
  ├─ 本機立刻進入掃描畫面、okBeep、setPill        ← 0ms
  └─ 背景 claimOrder（不擋畫面）
       └─ 失敗才 rollbackClaim（已被認領／已出貨／已人工結案）

逐件掃商品條碼
  └─ 純本機比對 current.items，完全不打後端        ← 0ms

掃運單編號 → finalizeShipment
  └─ ⚠️ 同步等後端（見 §8）
       後端：寫訂單狀態 + shipStartAt/shipDoneAt + appendLogRow
```

**運單 QR 殘留防護**：完成出貨後 1.5 秒內，訂單號框收到「本機查不到」的東西當成上一個 QR 的尾巴丟掉
（查得到的訂單照常處理）；訂單號框收到不像訂單號的內容（`looksLikeOrderNo_`：有空白／符號、太長）不去後端補抓。

**認領機制**：`claimedBy` / `claimedAt`。`releaseStaleClaims_` 每 15 分鐘釋放逾時認領
（設定 30 分鐘，實際最壞 45 分鐘）。

### 揀貨（view-pick）

兩種模式：
- **single**（預設）：一次揀一張、揀完直接包
- **batch**：一趟收多張訂單的貨，回分揀台再依訂單分裝

打勾走 `pickQueue` → 2.5 秒去抖動 → `markPickedBatch` 批次送出。**樂觀更新**：點下去畫面立刻反應。

**部分揀／緩揀**：數量多的品項可以只揀一部分（`{by, at, n}`）；找不到貨、等調撥時按「緩揀」
（存在 `pickedJson.__hold`，不改表結構）。全部揀齊自動標記完成。

**舊揀貨系統回寫**（2026-12，預設關閉）：新系統揀齊的品項，把撿貨人／時間寫進
「文山出貨資料 → 出貨訂單資料」的 AA／AB（舊系統 v10 判斷「揀了沒」只看 AA）。
只寫這兩格、每次用「訂單＋品號」重找列、舊系統已有名字不蓋、部分揀／緩揀不寫、取消只清自己寫的
（`舊系統回寫紀錄`）。揀貨當下放鎖後即時寫＋每 5 分鐘補一輪；開關在後端試算表選單「舊揀貨系統回寫」。
反方向只讀：舊系統 AA 有人（扣掉我們寫的）→ 揀貨卡標「⚠ 舊系統已揀：○○」（快取，不拖慢 getState）。
測試：`tests/legacy_pick_harness.js`、`tests/legacy_pick_ui.js`。

`kind` 欄位（文山／調撥）要在前端判斷再送：後端只看得到品項快照，
分不出這件是「在文山貨架上揀到」還是「等別的門店送來才確認調入」，而那兩件事的效率要分開看。

### 分配欄位

「文山出貨V2」已經依各倉庫庫存判定好每一件由誰出：

| 欄位 | 意義 |
|---|---|
| `文山分配 > 0` | 這幾件文山自己揀得到 |
| `山物/中華/OM分配 > 0` | 要從那個門店調撥過來，**揀貨員在文山怎麼找都找不到** |

四個欄位都是 0 的舊訂單一律當「文山全揀」處理。
文山一件都揀不到的品項不放進走動路線，免得人員照著儲位去找空架。

**匯入哪些訂單狀態**（`isHandledRoutingStatus_`／前端 `HANDLED_STATUS_MODES['文山+調撥']`，兩邊要一致）：
文山、缺貨、調*、**中華宅配**、空白。只擋山物出跟其他狀態（1、2、3…）。
中華宅配是 2026/12/8 起加進來的：實際流程是中華把貨調到文山、由文山寄（例：2612079J10NKM9 新竹物流），
靠中華分配欄自動顯示成「調中華」。每日收尾的 `batchCloseOtherWarehouseOrders_` 也只自動結案山物出。
測試：`tests/routing_status_harness.js`。

揀貨頁掃訂單號（含打後幾碼）本機查不到時，會先跟後端補抓一次再找（比照出貨掃描的 `scanOrder`），
找不到才報錯；已出貨／人工結案的單直接說明原因、不打後端。測試：`tests/pick_miss_refresh_ui.js`。

### 調撥驗收（view-transfer）

```
訂單缺貨 → 分店/他倉調貨回文山 → ERP 開調撥單
  → 人工貼進「調撥單匯入」暫存分頁 → 勾選匯入
  → 現場掃描驗收（FIFO 扣件）
  → 鏡射回「文山出貨 工作區」的調撥驗收分頁
```

掃描走 `transferQueue` → 1.2 秒去抖動 → `scanTransferBatch` 批次送出（樂觀更新，2026-08 改）。

**重複匯入**（實際發生在 12/7：蔡佩璇 16:43 匯入依訂單的清單〔其他欄位帶「訂單:」〕，黃巧彤 16:49／16:54 又匯入同一批貨的
ERP 調撥單〔品名不同、數量合併〕。掃描先扣前一份，後一份 26 列永遠收不滿＝掛單）：
- 判斷（`transferOverlapPlan_`）：照匯入時間處理，一列還沒收完的，如果同品號在它之前 24 小時內匯入過、還沒被別列認走的數量
  蓋得過它，就是重複。兩列都帶「訂單:」而且訂單不同＝各自要的，不算。同一次匯入裡的列彼此不算。
- 預防：`onEdit` 的匯入包在 `withScriptLock_` 裡，拿到鎖再看一次 E2 勾選框（連點觸發兩次只會做一次）；
  `importTransferStage_` 擋兩種：跟 14 天內某次匯入內容一模一樣；或一半以上品項已被 24 小時內的匯入涵蓋。暫存區不清，
  真的是另一批貨就勾 B3「允許重複匯入」（擋下時自動出現）再送，只放行一次。
- 清理：後端選單「調撥單重複匯入」→ 預覽／清除（`transferDedupe_`）。重複那列身上的掃描數先補進被它重複的那幾列，
  補完就放棄（寫驗收紀錄＋系統紀錄）；補不完代表貨真的多來，留著給人判斷。用 12/9 的真資料預覽：正好挑出那 26 列。
- 整天放棄：同一個選單「整天放棄未收完的（輸入日期）」（`transferCancelByDate_`）。輸入匯入日期，先列出那天匯入、還沒收完的，
  確認後全部 cancelled（已掃數量保留、每列寫驗收紀錄＋系統紀錄）；已完成、已放棄、別天的不動。12/9 用來清 12/7 那批不會再來的貨。
- APP 調撥頁也有：清單最上面，以前每一天匯入、還沒收完的各一條「這天的全部放棄」（`transferCloseDay`，今天的不列）。
  確認框列出每一項，逐列呼叫既有的 `closeTransferItem`（原因「M/D 匯入整天放棄」），不用後端改版；失敗的留著、再按一次補。
  測試：`tests/transfer_close_day_ui.js`。
- 測試：`tests/transfer_dedupe_harness.js`。

### 儲位（view-loc）

`add` / `remove` / `move` 三種模式，`last_one` 安全鎖避免商品變成沒有儲位。

**多儲位順序**（`orderLocList_`，前端）：M 展售排第一 → 其餘層數最低的＝揀貨儲位 → 其他（備庫，層數由低到高）
→ 認不得的寫法最後；同一層「下」<「上」。揀貨卡標題、揀貨路線（`parseLocation` 取排第一的）、條碼板都照這個順序。
儲位格式認得層後面帶「上／中／下」（`B05-1下`，前後端 `LOC_TOKEN_RE` 同一條）。

**最新改的排最上面**（2026/12/10，使用者兩種都要）：
- 文山地圖新增分頁「最近儲位異動」（`locRecentLog_`）：每次改儲位在表頭下插一列，最新在最上（同一天也照時間），只留 3000 筆。
- 「 文山倉儲位」本身：儲位全部寫完後，把改過的列搬到第 2 列（`locMoveRowsToTop_`，Apps Script `moveRows`；批次第一件在最上）。
  搬前再核對一次品號、對不上不搬；搬完就地修正「品號→列號」索引快取（`locIndexShiftAfterMoves_`），不用重建。
  已知限制：有人正在那頁手動打字時列被搬走，他那格可能落到別的商品；別的檔案若照「第幾列」抓這一頁會錯位（文山地圖內看得到的都照品號查）。
- 兩件事失敗都只寫系統紀錄，不影響儲位本身。測試：`tests/loc_change_harness.js`。

**庫存數量＋人工備註**（2026-12）：單件改儲位可填「庫存數量」（0 以上整數）。回寫文山倉儲位 L 欄「重要訊息 備註」：
系統那段（`儲位異動：A → B（日期 人）數量 N`）每次換成最新；人工備註當成人寫的備註保留（不加前綴、不重複、
下次改儲位不蓋掉）。儲位異動紀錄多一欄「庫存數量」。測試：`tests/loc_change_harness.js`、`tests/loc_order_ui.js`。

從揀貨卡片按「改儲位」是**簡易模式**（`locFromPick` → `locQuick`，`#view-loc.loc-quick`）：只留「要做什麼／新儲位／確認」，
類型固定「揀貨時發現」、人員用目前操作人員，工具按鈕、已變更清單收起來；庫存數量、人工備註保留（12/9 現場要求）。上方「← 返回揀貨」、表單下方
「取消，不變更」，改完自動回揀貨並把本機訂單上的儲位改成新的。儲位頁原本累積的清單先收著，離開時放回。
儲位頁本身照舊完整，也多了「取消，不變更」。
改儲位表單有「掃儲位 QR」（`locTargetScan_`，兩種模式都有；簡易模式游標直接放在這格）：掃貨架標籤（LOC:…）原樣帶進新儲位
（含「上／下」）；移除模式帶進要移除的位置；手打儲位只帶進選單、帶不進就擋（掃到商品條碼不會變成儲位名）。
測試：`tests/loc_quick_ui.js`。

⚠️ M3架下這類**文字層級後綴**：地圖上很多位置的「層」不是數字，是「架上／架下」。
後端 `parseLocToken_` 的 level 是純數字 regex，**不能自己組字串**，一律先用查詢結果反推真正存在的位置。


### 條碼板（儲位頁 →「列印商品條碼板」）

清單存在本機（`lblItems`），也可以從後端「條碼板待印」分頁帶入（後端選單「列印條碼板」開 `?print=labels`）。
樣式（`#lblSize`，畫面上是縮圖選單 `LBL_STYLE_THUMBS`）：

| 代碼 | 樣式 | 紙張 |
|---|---|---|
| L／S／X | 大卡／小卡／迷你卡 | A4 10／21／30 格 |
| T／T2 | 條碼表／條碼表（精簡，兩欄） | A4 |
| H／HL | 熱感商品卡／**大字版** | 10×10 |
| BX／BXL | 整理箱一規格一張／**大字版**（款號拉高 1.4 倍） | 10×10 |
| BG／BGL | 整理箱同款多色／**大字版**（字級算到塞滿） | 10×10 |
| HB／HB1 | 分類袋（10×10 印兩個／10×5 捲紙） | 10×10、10×5 |

- 熱感紙尺寸都在 `LBL_PAGE_MM`：`@page`、PDF 頁面、**預覽頁寬**都從這裡取。新增樣式只要加進這張表，
  不要另外在 CSS 列一份（曾經漏列，預覽變 A4 寬、標籤只佔半頁）。
- 整理箱／分類袋（`LBL_BOX_SIZES`）固定黑白、不印價格，價格／條碼內容／碼的種類選項會藏起來。
- 規格欄「26-2A3601A-05 落日」由 `lblSpecParse_` 拆成年份／款號／變體／顏色；整理箱 QR 是 `STY:款號`，
  儲位頁、條碼板掃到會模糊查同款。
- 同款多色（`lblBoxGroups_`，BG／BGL 共用）：查無規格的貨號用同批貨號開頭推回同款、同貨號只留一筆、
  照變體排序、儲位合併只印一次。「每張幾個規格」（`#lblPer`）可固定每張 4～30 個。
- 條碼表分組（`lblGroupKey_`）：品名結尾是規格欄裡的顏色就拿掉當組名（四個字以上的顏色也行）；格子文字不截斷，放不下換行。
- 驗證：轉 PDF 後用 ZXing（條碼）／jsQR（QR）逐頁解碼，熱感紙頁寬要用 100mm 換算。測試：`tests/label_ui.js`、`tests/qr_ui.js`。

---

### 蝦皮資料更新：APP 拖檔案（2026/12/10）

「訂單資料」頁最上面的拖檔區：蝦皮賣家中心「批次更新」匯出的**銷售資訊**（sales_info）、**媒體資訊**（media_info），可一次拖多個。
- 讀檔在瀏覽器：`xlsx.mini.min.js`（SheetJS 0.18.5，跟 qrcode.js 一樣放在同資料夾、用到才載入）。整份表格送後端。
- **自動認賣場**：匯出檔第 2 列是「sales_info／media_info, 雜湊, 0, **賣場ID**, …」，對 `SHOPEE_SHOPS`（秀山莊 875898924…）就知道賣場，不用人選；不認得的賣場代碼直接擋下。
- 後端 `shopeeApplyFile_(body, dryRun)`：`shopeeImportPreview`（不拿鎖、不寫）→ 人確認 → `shopeeImport`。目標「貨號對應選項」整片讀一次、
  記憶體比對（同賣場＋同貨號＝更新，沒有就新增，別的賣場同貨號不動），改過的列整段寫回（舊的暫存分頁流程一格一格寫，2 萬列會超過 6 分鐘）。
- 媒體資訊：`option_N_for_variation_1`／`option_image_N_for_variation_1` 英文欄名在第 1 列，舊的 `parseShopeeMediaInfo_` 只看中文表頭列找不到，等於沒讀過圖；新的掃前幾列。
- 商品連結不用匯：`shopee.tw/product/{賣場ID}/{商品ID}` 由 APP 組。舊的試算表暫存分頁流程保留不動。
- 測試：`tests/shopee_import_harness.js`、`tests/shopee_import_ui.js`。用使用者的 5 個秀山莊銷售資訊檔實測：每檔約 0.8MB、比對寫回 <0.1 秒（記憶體）。
- **媒體資訊真實檔的欄名帶 `et_title_` 前綴**（`et_title_option_1_for_variation_1`）。原本只認沒前綴的（測試檔是自己做的），真實檔一張圖都讀不到；
  舊的暫存分頁流程 `parseShopeeMediaInfo_` 也一樣，改成共用 `parseShopeeMediaValues_`。用秀山莊真實媒體檔（3,168 商品、4.2MB）實測：
  先匯 5 個銷售資訊檔，再匯媒體檔，21,564 列全部有圖（選項圖 20,256、沒有選項圖的用主商品圖補 1,308，已經有圖的不蓋），0.2 秒。
- **正式第一次匯入（12/10 15:01～15:06）**：6 個檔後端全部寫成功（系統紀錄有 6 筆），但每個檔佔全域鎖 35～52 秒，
  APP 的寫入逾時是 40 秒 → 畫面顯示「signal is aborted」更新失敗；那幾分鐘揀貨、出貨等鎖 11～24 秒。改法：
  - `shopeeImport` 列進 `NO_LOCK_ACTIONS`，改用文件鎖（`shopeeImportLocked_`，`getDocumentLock` 跟 script lock 是不同的兩把），只擋兩個匯入同時跑。
  - APP 這個動作等 6 分鐘（`apiPost(..., {timeoutMs})`），逾時講清楚「後端可能還在寫，等一下再拖一次預覽看是不是沒變」。
  - 多個檔一起按：銷售資訊先、媒體資訊最後（現場先跑了媒體檔，後面銷售檔新增的 2,563 列沒圖）。
- **後端試算表選單「🛒 蝦皮資料更新（拖檔案）」**（`menuShopeeImportDialog`）：HtmlService 視窗，跟 APP 同一套後端。
  SheetJS 從 GitHub Pages 載專案裡那一份（`APP_WEB_URL + 'xlsx.mini.min.js'`），載不到退 cdnjs。
  google.script.run 叫不到底線結尾的函式，入口是 `shopeeDialogPreview`／`shopeeDialogImport`。視窗的 JS 是純字串陣列（不用 template literal）。
  測試：`tests/file_dialog_ui.js`（2026/12/14 起視窗改成「拖檔案匯入」，見下面）。
- **舊的貼上流程拿掉**：控制面板＋兩個貼上分頁＋onEdit 勾選、`importShopeeUpdateStage_` 等全刪。
  四個舊分頁（含使用者手動複製的「「蝦皮資料更新-圖片資料」的副本」）由 5 分鐘排程刪一次（`shopeeRemoveOldTabsOnce_`，開關 `shopeeOldTabsRemovedV1`）。
- **直接拖 .zip**（蝦皮檔案大時把銷售資訊拆成 1.xlsx～N.xlsx 打包下載）：APP 與後端視窗都用 SheetJS 內建的 `XLSX.CFB` 解開
  （xlsx 本來就是 zip，不用另外載解壓縮程式），裡面每個 xlsx 各算一個檔、照檔名數字排，`__MACOSX`、隱藏檔、非 xlsx 略過。
  坑：解出來的內容一開始放在 `{bytes}`，結果新版 Chrome 的 File 自己就有 `bytes()` 方法，「是不是 zip 解出來的」判斷永遠成立，
  一般 xlsx 全部讀壞 → 改名 `zipBytes`。用使用者的真實 zip 實測：解出 5 個檔大小跟原檔一模一樣，比對結果跟分開拖相同。
- **整體狀態列**（使用者：「看不出來有沒有更新完成」——每個檔都打勾，但看不出整批跑完沒有、按鈕變淡是還在跑還是做完）：
  APP `#shopeeSummary`／視窗 `#sum`，寫入中「⏳ 第 3／9 個檔」，完成「✅ 全部更新完成（N 個檔）」＋銷售、媒體各自的總數＋完成時間，
  有失敗改紅色；按鈕完成後寫「已全部更新完成」。清單照實際寫入順序排（銷售→媒體→認不得的，同類照檔名數字）。
- 賣場多一個 **ODM V2（1192278230）**：ODM 的第二個賣場，庫存與商品資料跟 ODM 共用（ODM士林倉、三相之力、山物獵人網購倉、門外漢門市倉）。
  資料照樣存它自己的賣場ID（商品連結要用自己的、查售價分開列），`SHOPEE_SHOPS` 記 `sameStockAs:'ODM'`。

### 同款規格的品號規則（2026/12/10）

用「山物倉地圖／庫存表」A 品號、C 規格 34,966 筆整理：C 欄是廠商貨號、用「-」分段，`26-3M126081-GN-F`＝年份-型號-色碼-尺寸，
品號是把各段接起來再加 4 碼類別（3076…）。型號以後全是規格。`skuFamilyKey_` 改成去掉尾端「色碼＋尺寸」：
- 剩下的一定要以「英文＋至少 3 位數」結尾（型號的樣子）：`3076213AB053` 不會被切成 AB＋053。
- 數字尾巴只有前面有色碼時才算規格（色號 A02～A42、衣服 50/52、戒指 06、鞋碼 38、成對 3940）：`2076212T15025` 的 25 是流水號。
- 1076/2076/3076/4076 切不到就不切；其他品牌切不到才退回舊規則（只去尺寸）。
- 實測「掃一個帶得出同伴」：xx76 33.4% → 82.9%；其他 45.3% → 54.2%。剩下混在一起的多是同系列配件（`307620A314` 跟 `…314B`），清單可以取消勾選。
- 測試：`tests/loc_search_harness.js`（現場回報的 3076213M126081GNF 案例）。
- APP 備援（`skuFamilyKeyFe_`，規則跟後端一模一樣，34,967 個品號逐一比對 0 差異）：後端回來的清單裡沒有「同品號前綴」的，
  就用「用品號或品名找商品」同一支 `searchLocations` 查「型號*」，只留型號完全相同的。有文山儲位的預設勾。
  為的是後端還沒部署新規則時（2026-12-10 截圖：2076252I75002A 找不到 B、C，手動搜尋卻有）也不會比手動搜尋差。
  測試：`tests/sibling_fallback_ui.js`。
- 掃到「查無資料」的規格（沒庫存、庫存表沒列、主檔沒建，例如 107620FB124AM）：那一列也有「同款規格」，
  而且掃到當下就在背景用它的型號找同款，找到就寫「同款有 N 個其他規格」。後端 `findSiblingSkus` 本來就只用品號推型號，不需要品號存在。
- `findSiblingSkus` 第三個來源：庫存表（山物地圖(快取)，用已快取的 `srcSkuIndex_`）裡同型號的。儲位主檔只補有庫存的、每天 7:30 才補，
  新進規格還沒有那一列就找不到（107620FB124 有 11 個規格只帶出 B3XL）。沒有儲位主檔那一列的標成新品，加入後建檔。
- 同款預設**全部勾**（使用者：同款不同規格放在一起，沒庫存的也一起調儲位）；「只顯示文山有貨的」預設不勾。
  庫存顯示：文山＝網購庫存倉＋總倉；山物獵人網購倉另外標橘字（不算文山貨架，可能調撥回來），`cacheInfoFor_` 多回 `stockHunter`（F 欄）。
- 資料來源限制：庫存表只列有庫存的品號（34,966 列裡總計 0 的只有 19 列），從沒進過貨的規格（AM、C 黑色）我們手上沒有任何來源，
  只能靠現場掃到時「當新品建檔」。

### 新品號預先上架（2026/12/10）

新品號隔天才進山物地圖（庫存表），貨今天就要上架。APP 查無資料的列多一顆「當新品建檔」：
- 品號檢查（前後端同一套 `locPreSkuError_`／`locPreSkuErrorFe_`）：全數字＝商品條碼不准；要同時有英文和數字。
- 品名用同款的品名拿掉最後一段規格當建議，可留空。那一列同時顯示「同款放在 C07-1」，照著放。
- 送出帶 `preItems: {品號: 品名}`；後端只有列在裡面的才准在庫存主檔查不到時建檔，品名掛「（預先建檔）」。
- 每天 7:30 補列之後 `locPreNameFill_`：庫存表有了就換成正式品名（寫之前核對那一列的品號）；一直沒換掉的＝品號打錯或 ERP 沒建。
- 測試：`tests/loc_change_harness.js`、`tests/sibling_fallback_ui.js`。

### 拖檔案匯入：調撥單＋蝦皮資料（2026/12/14）

後端選單「📂 拖檔案匯入（調撥單、蝦皮資料）」（`menuFileImportDialog`，舊的 `menuShopeeImportDialog` 轉過來）取代原本只收蝦皮的視窗。
- 後端自己判斷種類（`fileDialogRun_`）：第 2 列有 sales_info／media_info＝蝦皮（照舊 `shopeeApplyFile_`／`shopeeImportLocked_`）；
  否則前 20 列找「品號／貨號」表頭＝ERP 調撥單（ERP 匯出常有標題列）。
- 調撥單解析、防重複、寫入抽成 `transferImportRows_`，「調撥單匯入」分頁貼上（`importTransferStage_`）也改用它——**兩種都保留、行為一樣**
  （14 天內一模一樣擋、24 小時內重疊一半以上擋，勾「允許重複匯入」放行）。拖檔寫入拿寫入鎖（跟 APP 調撥驗收寫同一張表），預覽不拿。
- 視窗：匯入人員下拉（`fileDialogStaff`，記住上次選的），有調撥單沒選人員按鈕不能按；清單順序 調撥單→蝦皮銷售→蝦皮媒體。
- 檔案：.xlsx／.xls／.csv／.zip。完整版 SheetJS 從 cdnjs 載（舊版 .xls 要它），載不到退 GitHub Pages 的 mini（讀不了 .xls 會講清楚）。
  CSV 先當 UTF-8 解、不合法就當 Big5（台灣 ERP 常見）。
- 視窗程式改寫成一般函式 `fileDialogClient_`，用 `toString()` 整段送進 HTML（原本是一長串字串拼，難維護）。
- 測試：`tests/file_dialog_ui.js`（取代 shopee_dialog_ui.js：混拖、Big5 CSV、重複被擋再放行、zip）、`tests/transfer_dedupe_harness.js`（拖檔寫入）。
  Playwright 的 setInputFiles 選不進中文檔名的檔，測試檔名一律英文。

### 調撥單匯入：「確認匯入」勾選框不見了（2026/12/14）

E2 的勾選框只在建分頁時放過一次。匯入只清內容不會拿掉它；會不見多半是有人把資料貼到第 2 列（貼上連資料驗證一起蓋掉）
或用了「清除格式／資料驗證」。改成自己補回來（`transferStageEnsureCheckbox_`）：這一頁任何一次編輯（onEdit）、開試算表、
每 5 分鐘排程各檢查一次，不是勾選框就插回去、值設成沒勾。測試：`tests/transfer_stage_checkbox_harness.js`。

### 改儲位求快：同款整批從按下到完成（2026/12/10）

系統紀錄量到 `changeLocationBatch` 一批佔鎖 50 秒（14:28 那批 19 秒），APP 的寫入逾時 40 秒 → 有時候畫面說失敗、其實改好了。
原因是每一件各自：讀一列、儲位／更新／備註分三次寫、再讀一次、一次 moveRows（一萬七千列的表，搬列最慢）。
- 單件、批次改走同一個 `locChangeCore_`：分段一次讀 A～L（核對品號＋先算好要改成什麼，算不出來的不搬不寫）→
  **相鄰的列一段只搬一次**（同款通常連在一起）→ 搬完剛好是第 2～N+1 列，讀一次 A 欄核對，C:D 一次寫、L 一次寫（E～K 不碰）。
  已經在最上面就不搬。對不上就退回逐件照品號找列寫。快取列號用 `locIndexShiftAfterBlockMoves_` 整段修正。
- 同款 20 件：搬 1 次、寫 2 次、讀 ≤3 次（原本 20 次搬列＋一百多次讀寫）。最上面的順序改成「文山地圖原本的順序」（一段一次搬，不打散）。
- **原本就在新位置的**（移動到同一格、新增已有的存放點）：不寫、不搬、不記，回 `unchanged:true` 算成功。以前算「沒改到」留在清單裡。
- 回應帶 `timing`（各段毫秒、件數、搬列次數），超過 8 秒寫系統紀錄「改儲位耗時」，部署後可以看實際速度。
- APP：掃進來就在背景先查同款（照型號存 2 分鐘，改過儲位就作廢），按「同款規格」直接出清單（測試 9ms）。
- 測試：`tests/loc_change_harness.js`（速度、分散三段、原本就在）、`tests/sibling_fallback_ui.js`（背景預先查）。

### 價格異動：11/27 之後一次都沒比（2026/12/10 修）

「來源有沒有更新」原本看山物地圖(快取)第 2 列 A 欄當版本字樣，但那一格後來變成第一筆品號（01203WT21109ADTANL），
永遠不變 → 每小時都判斷「來源沒更新」直接跳過，價格異動紀錄兩週空白、看起來像功能沒在跑。
- 改成**價格指紋**（`priceFingerprint_`）：每個貨號的定價＋特惠價串起來取 MD5（離線測試用字串雜湊）。價格或貨號清單有變才整張比，一樣就跳過、第 1 列寫「價格跟上次比對時一樣」。
- 第 2 列是資料（不是表頭）時一起比，不漏第一筆；欄位用預設 M 定價、N 特惠價。
- 用現場資料估第一次比對：11/27 快照 vs 今天的庫存表 → 異動約 11 筆（定價 2、只改特惠價 9）、新上架約 621 個（只進快照）。
- 測試：`tests/price_watch_harness.js`。

### 紀錄分頁新的在最上面（2026/12/10）

揀貨紀錄、出貨紀錄改成新資料插在第 2 列（`logWriteRows_`）。切換一次做完（`logNewestTopMigrate_`，開關 `logNewestTopV1`）：
1. 先重建儀表板：公式從 `'揀貨紀錄'!$A$2:$A` 改整欄 `$A:$A`。**在第 2 列插入時試算表會把 `$A$2:$A` 自動改成 `$A$3:$A`，最新那筆永遠算不到**，
   而且不會有任何錯誤訊息。整欄會含表頭：`COUNTA` 要減 1，`FILTER(…,R:R>0)` 要加 `ISNUMBER`（試算表裡文字 > 0 是 TRUE）。
2. 出貨紀錄顏色規則改從第 1 列框起＋`ROW()>1`：插在框「裡面」範圍才會長；插在框第一列的上面，整個框會往下移。
3. 鎖裡把既有資料**依時間排成新到舊**（出貨紀錄相鄰同「訂單號＋完成時間」整組搬，品項順序不變；空白列清掉），然後打開開關。開關沒開前一律照舊往下接。
   第一版是「單純倒過來」，部署後下載現場資料才發現揀貨紀錄早就被人手動排序過一段（第 2～2400 列新到舊、之後今天的又往下接），
   倒過來會亂。改成排序（`logSortRows_`）：跟原本順序無關、重跑結果一樣；開關改看 `logNewestTopSortV2`，V1 倒錯了也會被排回來。
   選單「紀錄依時間重排」隨時可以再整理一次。`parseTwDateTime_` 順便認得英文 AM／PM（8 月有 223 筆是這種寫法）。
   用現場資料（揀貨 2,976 列、出貨 150 列）實測：排完 0 處時間倒退、0 筆認不出、同一次出貨 0 組被拆開，20ms。
- 觸發：每 5 分鐘的 `legacyPickSyncScheduled_` 開頭呼叫（做過就直接回），或選單「出貨系統 → 紀錄改成新的在最上面」。
- 讀的地方：`getState` 不再倒序；`buildNativeStatusMap_`、KPI 的「揀貨完成」以最新那次為準要先倒回時間先後再走；診斷取樣改讀頂端。
- 每晚清出貨紀錄改刪列（插入列寫的，只清內容的話空白列每天累積）。
- 舊系統回寫紀錄是對照表：有改就整張依更新時間重排（一次 setValues）。以前時間欄沒鎖文字、被轉成日期，`String()` 出來是「Thu Dec 10…」，
  「只留 3 天」的比對因此失效；讀的時候日期型別一律轉回字串，之後整列寫成文字。
- 價格異動紀錄本來就是一天一區塊、最新一天在最上面，不用改。「最近儲位異動」插入列順便清掉沿用的表頭粗體。
- 測試：`tests/log_order_harness.js`。

### 介面全面檢查（2026/12/10）

手機寬度（412px、觸控）逐頁量：橫向溢出、按鈕大小、沒綁動作的按鈕、彈出視窗有沒有出口；再用「只往游標所在的框打字＋Enter」
模擬掃描槍走完出貨、揀貨、調撥、儲位、盤點。結果與處理：

| 發現 | 處理 | 測試 |
|---|---|---|
| 進揀貨頁游標不在訂單號框，第一下掃描掃到空氣（其他頁都會自動放） | `gotoView('pick')` 依狀態放進訂單號框或商品框 | `scanner_flow_ui.js` |
| 揀貨頁沒有「待揀」清單，沒有紙本出貨單就只能打單號；首頁「未完成揀貨」點進去是空的 | 加「📋 待揀 N」（`pickTodoOrders_`，舊的在前、標已揀幾項／調撥未到），首頁直接打開它 | `pick_todo_ui.js` |
| 所有彈出視窗都不認手機返回鍵／Esc，Android 按返回會直接離開網頁 | 視窗打開時塞一筆瀏覽紀錄，返回鍵＝按它自己的取消／關閉鈕；產生 PDF 中不能關 | `back_button_ui.js` |
| 「請確認操作人員」沒有取消，只能選人 | 加「取消這個動作」 | `back_button_ui.js` |
| 出貨核對表最小寬 720px，手機上應出／已掃、修改／找不到條碼／缺貨不出在畫面外 | 600px 以下改成一件一張卡 | `scanner_flow_ui.js` |
| 小按鈕 31～33px 高（調撥列、揀貨重新整理） | 觸控裝置 `.btn.sm` 至少 40px | — |
| 盤點「也列出庫存表有…」勾選框跟文字分成兩行 | 改成同一行、22px | — |

沒有發現沒綁動作的按鈕、頁面橫向溢出（訂單資料／出貨紀錄的寬表格在自己的框裡捲動）或頁面錯誤。

**小手機版面（第二輪，360×640／375×667）**：以揀貨人員一手拿手機的角度看「第一個畫面看得到什麼」。

| 發現 | 處理 | 測試 |
|---|---|---|
| 揀貨開一張單後，第一個畫面全是控制項，一件商品都看不到（頁首連線狀態折成 4 行約 93px、人員／模式列、狀態列、兩個掃描框、完成鈕） | 揀貨中（`#view-pick.pk-focus`）收起人員／模式／狀態那張卡（換一張就回來；訂單號框保留，現場反映過不能拿掉）；完成／緩揀改成貼底一條 `#pickDoneBar`（一行字、拇指位置）；摘要一行 | `pick_phone_ui.js` |
| 商品卡右邊擠著數量調整與改儲位，貨號折三行、品名六行，一張卡快一個畫面高 | 數量調整、庫存、改儲位移到卡片下面一整列 `.pk-tools`；單張模式不重複賣場；窄螢幕貨號字級 16.5px | `pick_phone_ui.js` |
| 頁首在小手機折行 | ≤430px 藏標題、連線狀態單行省略、人員只留名字 | `pick_phone_ui.js` |
| 揀貨中人員選單收起後沒地方換人 | 頁首人員名字可以點：跳出選人（任何頁面都能用） | `operator_ui.js` |
| 出貨頁商品掃描框（含 📷）在清單下面，兩件以上要往下滑；核對完成時運單框在畫面外 | ≤600px 掃描框、核對完成框移到清單上面 | `scanner_flow_ui.js` |
| 第二、第三個儲位只有一行小字「另存於…」，走動中看不到 | 跟第一個一樣大的框、換顏色（藍＝揀貨儲位、琥珀＝第二、紫＝第三，`.loc-badge.l2/.l3`；四種主題都有色）；儲位頁的小標籤同樣配色 | `loc_order_ui.js` |
| 同款不同規格擺在一起分不出來（雪手套 A／C／D：最後一碼被擠到第二行、顏色只在品名最後） | `skuEmphHtml_`／`nameEmphHtml_`：跟畫面上最像的那一件比，品號不同的尾段黃底、品名不同的尾段（從詞的開頭）綠字底線；不像的不標。用在儲位、揀貨、調撥、出貨、同款規格清單；小手機儲位頁「移除／同款規格」移到下面並排，品號一行 | `spec_diff_ui.js` |
| 多儲位在小手機折成兩排 | 一律一排：兩個 `.n2`、三個 `.n3` 整排一起縮小字級（三個一樣大），320px 也放得下；真的太長（文字儲位）就整排橫向滑動不換行 | `loc_row_ui.js` |

## 6. 自動排程

`installAutomationTriggers_()` 安裝：

| 時間 | 函式 | 做什麼 |
|---|---|---|
| 07:30 每日 | `syncMissingLocationRowsDaily_` | 儲位主檔補新品號列 |
| 09:00 / 09:15 / 14:05 / 14:15 | `autoSyncOrders_` | 從鏡像同步訂單 |
| 每小時 | `hourlySync_` | 同步回舊的「文山核對 工作區－訂單」核對表 |
| 每 15 分 | `releaseStaleClaims_` | 釋放逾時認領 |
| 每 30 分 | `mirrorTransferScheduled_` | 調撥驗收鏡射保底 |
| 每 15 分 | `warmLocCaches_` | 儲位快取預熱 |
| 每 5 分（7:00–21:59） | `legacyPickSyncScheduled_` | 舊揀貨系統回寫＋「舊系統已揀」快取（回寫關閉時只讀）；7 點清 3 天前的回寫紀錄 |
| 19:30 每日 | `dailyMaintenance_` | 歸檔已出貨訂單（**要在 20:30 來源被清空前跑**） |
| 20:00 每日 | `backupAndClearShippingLog_` | 備份出貨紀錄＋稽核表後清空 |
| 週一 06:00 | `importProductImages_` | 重抓蝦皮商品圖 |

> ⚠️ `everyMinutes()` **只接受 1/5/10/15/30**。曾經寫 `everyMinutes(20)`，
> 那個非法值讓四支排程**從加進來那天起就沒有真的被安裝過**，很久之後才發現。

### 每日備份涵蓋範圍

| 類型 | 分頁 | 策略 |
|---|---|---|
| 全量快照 | 人員／調撥單／訂單 | 既有列內容會被持續修改，每天整份複製 |
| 累加式 | 系統紀錄／揀貨紀錄／儲位異動紀錄／調撥驗收紀錄 | 一列寫入後不再修改，用 Script Properties 記上次備份到第幾列 |

---

## 7. 快取策略

三層，解決的是不同問題：

### `_ssMemo_`：同一次執行內的 openById 記憶

```js
const _ssMemo_ = {};
function openSheetMemo_(id){
  if(!_ssMemo_[id]) _ssMemo_[id] = SpreadsheetApp.openById(id);
  return _ssMemo_[id];
}
```

`SpreadsheetApp.openById` 實測 **350–570ms**。同一次執行裡重複開同一份就是白付第二次。

⚠️ 這**不是**跨請求快取。Apps Script 每次 `doGet`/`doPost` 都是全新的全域作用域。

### `_headerOk_`：同一次執行內的表頭檢查

`getSheet()` 原本每次呼叫都無條件重寫表頭（自我修復用），但那是**真正的寫入**。
改成：同一次執行只檢查一次 ＋ 先讀回比對、不同才寫。

### `CacheService`：跨請求快取

| 用途 | TTL | 效果（專案自己量到的） |
|---|---|---|
| `locIndex_` 儲位索引 | 5 分鐘 | 1.6 秒 → **46–114ms** |
| `cacheInfoFor_` 品號→列號 | — | 4 秒多 → **70–90ms** |
| `specSkuIndex_` 規格索引 | — | 解決 60k+ 列整欄重掃逾時 |
| 調撥鏡射去抖動 | 8 秒 | 連續掃描只付一次鏡射代價 |
| `getLocationVocab` | 6 小時 | — |

超過單一 key 100KB 上限的索引用 `shardedCacheKeys_` 分片。

> **這三個數字是本專案最重要的效能經驗**：把「整欄重掃」換成「索引 + 只讀需要的那一列」，
> 一律是 **20–50 倍**的差距。§8 的建議完全建立在這個已驗證的模式上。

---

## 8. 效能與延遲

> 現場回報：「前端掃描確認後再同步到後端，再到前端完成，反應速度有些會超過 10 秒。」
> 這一節是針對那個問題的完整分析。

### 8.1 先確認：哪些地方人其實不用等

這些已經是樂觀更新／背景送出，**不是**問題來源：

| 操作 | 狀態 |
|---|---|
| 出貨逐件掃商品條碼 | ✅ 純本機比對，0 網路 |
| 掃訂單號 | ✅ `claimOrder` 背景跑，不擋畫面 |
| 揀貨打勾 | ✅ `pickQueue` 2.5 秒去抖動批次送 |
| 調撥驗收掃描 | ✅ `transferQueue` 1.2 秒去抖動批次送（2026-08 改） |
| 揀貨掃到不在單上的 | ✅ `logPickScanMiss` 不 await |

### 8.2 人真正在等的地方

| 操作 | 前端 | 後端做什麼 |
|---|---|---|
| **完成出貨** `finalizeShipment` | `await`，按鈕 disabled | 搶鎖 → `readOrderRows()` **整張訂單表** → 3 次寫入 → `appendLogRow` |
| 揀貨完成 `markPickDone` | `await` | 搶鎖 → 讀訂單 → 寫 |
| 儲位確認變更 | `await` | 搶鎖 → 讀寫「文山地圖」外部試算表 |
| 同步訂單 `mergeOrders` | `await` | 搶鎖 → 讀整張 → **逐列 setValues** → 重建明細 → 重套顏色 |
| 調撥撤銷／放棄 | `await`（先 flush 佇列） | 搶鎖 |

### 8.3 「超過 10 秒」的成因

延遲是三段疊加：

```
總延遲 = Apps Script 固定開銷 + 鎖等待 + 實際工作
         (~1–2s，無法消除)    (0–10s)   (1–3s)
```

**① 鎖等待（0–10 秒）— 這是「超過 10 秒」最可能的來源**

`lock.waitLock(10000)` 這個數字跟現場回報的「超過 10 秒」吻合得太準。

全系統**共用一把 script lock**。任何一個寫入動作執行期間，其他所有寫入動作都排隊。
在倉庫尖峰（多台裝置同時出貨／揀貨／驗收）時：

- A 按完成出貨（佔用 3 秒）
- B 同時按完成出貨 → 等 3 秒才開始，自己再跑 3 秒 = **6 秒**
- C 再排在後面 = **9 秒**
- 第四個人 → `waitLock` 逾時，直接失敗

**② `readOrderRows()` 整張讀（1–3 秒）**

```js
function finalizeShipment(entry){
  const ordersSh = getSheet(SHEET_ORDERS, ORDERS_HEADER);
  const rows = readOrderRows();                      // ← 整張表，522+ 列 × 24 欄
  let row = rows.find(r => r.orderNo === entry.orderNo);   // 只為了找 1 列
  ...
}
```

為了找一列，讀了全部。而且 `itemsJson` 那欄是大 JSON，資料量很可觀。
`claimOrder`、`markPickDone`、`mergeOrders` 都是同一個模式。

這**正是** `cacheInfoFor_`（4 秒 → 70–90ms）和 `locIndex_`（1.6 秒 → 46–114ms）
已經解決過兩次的同一類問題，只是還沒套用到訂單表。

**③ `mergeOrders` 逐列寫入**

```js
rows.forEach(...)
  sh.getRange(targetRow, 1, 1, ORDERS_HEADER.length).setValues([...]);  // 一列一次
```

一天 128 張新訂單 = 128 次獨立 RPC，再加 `rebuildOrderDetailSheet_()` 和
`setupOrderSheetColors()`。**這支函式佔著鎖的時間最長**，它一跑，全倉庫的寫入都卡住。

**④ 排程完全繞過鎖（正確性風險，不只是慢）**

鎖是在 `doPost` 取得的（`Code.gs:142`，全檔唯一一處 `getScriptLock`），
排程觸發器直接呼叫業務函式，**完全不經過它**。已確認兩支排程會寫「訂單」分頁：

| 排程 | 頻率 | 對訂單表做什麼 |
|---|---|---|
| `autoSyncOrders_` → `mergeOrders()` | 每日 4 次 | `readOrderRows()` 後**逐列重寫整張表** |
| `hourlySync_` → `closeBasketConfirmedPending_()` | 每小時 | `readOrderRows()` 後寫 `manualClose` 欄 |

所以這個情境是真的會發生：

```
09:00  autoSyncOrders_   讀整張 → 逐列寫回      ← 沒有鎖
09:00  某人按完成出貨     寫同一列 status/時間    ← 有鎖，但鎖不住排程
```

兩邊同時讀-改-寫同一張表，**後寫的會蓋掉先寫的**——出貨完成的狀態可能被同步洗回「待出貨」。
這不只是延遲問題，是 lost update。

> 註：`Code.gs:2207` 附近有註解說明排程時間會飄移、順序可能調換，
> 並主張 `mergeOrders()` 是「同步現況」所以重複執行無妨。那個論證處理的是
> **排程彼此之間**的冪等性，**沒有**涵蓋排程與使用者寫入之間的競爭。

**⑤ 每 20 秒的全量輪詢**

```js
setInterval(() => {
  if(current) return;              // 掃描中會跳過，這個保護是對的
  refreshFromBackend(true);        // doGet → getState()
}, 20000);
```

`getState()` 曾實測 **365KB / 2.94 秒**（已從 807KB/3.75s 優化過）。
每台裝置每 20 秒抓一次全量。它不搶鎖，所以不會擋住寫入，
但會吃掉 Apps Script 的執行配額與倉庫 WiFi 頻寬，跟掃描的請求互相競爭。

### 8.4 建議：分三層，由便宜到根本

#### 第一層：把人從等待中移開（成本最低，效果最直接）

**這是 2026-08 對調撥驗收做過、已驗證有效的同一招。** 連續掃 10 件的量測結果：

| | 請求數 | 試算表讀 | 試算表寫 |
|---|---|---|---|
| 改前 | 10 | 40 | 175 |
| 改後 | **1** | **5** | **5** |

套用到剩下的阻塞點：

- **揀貨完成 `markPickDone`**：直接比照 `pickQueue`，本機先標記完成、背景送出
- **儲位確認變更**：本機先更新清單、背景送出＋對帳
- **同步訂單 `mergeOrders`**：改成觸發後立刻回應「已排入」，實際同步交給排程或非同步跑

⚠️ **`finalizeShipment` 建議「不要」改成樂觀更新。** 那一步的 `already_shipped` 檢查是
防止重複出貨的最後一道關卡，讓人員以為出完了、其實衝突了，風險比多等兩秒高。
它應該走第二層——把它變快，而不是把它變非同步。

#### 第二層：後端手術（讓 `finalizeShipment` 從 3 秒降到 0.5 秒以內）

1. **訂單號 → 列號索引**
   比照 `locIndex_`／`cacheInfoFor_`，用 `CacheService` 存 `orderNo → row`，
   只讀需要的那一列。依專案自己的兩次前例，預期 **20–50 倍**改善。
   `finalizeShipment` / `claimOrder` / `markPickDone` 全部受益。

2. **縮小鎖的臨界區**
   目前整個 action 從頭到尾被鎖住，包括讀取和衍生運算。
   應該只鎖「讀-改-寫同一列」那幾行。

3. **`mergeOrders` 改批次寫入**
   逐列 `setValues` → 整塊一次寫（`scanTransferBatch` 已經是這個做法，可以照抄）。
   `rebuildOrderDetailSheet_()` 和 `setupOrderSheetColors()` 移出請求路徑，交給排程。

4. **排程也要拿鎖**
   把 `LockService` 從 `doPost` 下沉到業務函式，或讓排程函式自己包一層。
   這是**正確性**修復，不只是效能。

5. **輪詢改成增量**
   `getState()` 加 `since` 參數，只回傳有變動的訂單。365KB → 幾 KB。

#### 第三層：架構層（真正的「完全改善」）

前兩層能把體感壓到 1 秒內，但 Apps Script 有**無法消除的 1–2 秒固定開銷**
（冷啟動、302 重導、Sheets RPC）。要做到真正的即時，只有換資料層：

| 方案 | 延遲 | 遷移成本 | 備註 |
|---|---|---|---|
| 維持 Apps Script + 前兩層優化 | 體感 ~0（背景 1–3s） | 低 | **建議先做到這裡** |
| Firebase Realtime DB / Firestore | 50–200ms，且**推播不用輪詢** | 中 | 前端改動大，試算表退化成報表匯出目標 |
| Supabase / Cloud SQL + 薄 API | 50–150ms | 高 | 要自己管後端 |

**判斷標準：** 第一、二層做完後，如果體感還是不夠快，才值得考慮第三層。
以目前每天 60–70 張訂單的量體，前兩層應該就夠了——
**問題不在資料量，在同步等待與鎖競爭。**

### 8.5 量測工具

`timeSingleTransferScan_()`（在 `ONE_TIME_SETUP_FUNCTIONS` 白名單裡）可以量單次掃描的後端耗時：

```powershell
Invoke-RestMethod -Uri $execUrl -Method Post -ContentType "application/json" `
  -Body '{"action":"runOneTimeSetup","name":"timeSingleTransferScan_"}'
```

2026-08-26 實測：`totalScanMs: 2449`、`mirrorAloneMs: 748`（最壞情況，含強制鏡射）。

改任何效能之前，**先量一次當基準**。這個專案有過「單憑一次 client 端量測就下結論」而誤判的紀錄。

### 8.6 2026-12 「系統忙線待確認」調查與鎖分流（後端 .253）

**現象：** 12/14–12/16 前端常跳「系統忙線待確認」。
從 syslog 統計「鎖佔用過久（≥8 秒）」每天次數：11/23–12/13 平常 2–7 次，12/14 45 次、12/15 13 次、12/16 14 次；
同期「等不到寫入鎖」6／3／12 次、連線失敗 18／22／44 次。

**成因（兩個疊在一起）：**
1. **Google 偶發卡頓**：單次讀表 147 秒、`markPickedBatch` 拿鎖 100 秒、`hourlySync:logistics` 256 秒。
   卡住的那一筆拿著全域鎖，後面所有寫入排隊 15–24 秒，前端等到逾時就顯示忙線。這部分程式改不掉，只能縮小被卡住的範圍。
2. **改儲位佔全域鎖 12–52 秒（共 16 次）**。依「改儲位耗時」拆：寫文山地圖 3–5 秒、
   寫「最近儲位異動」5–15 秒、新品建檔 5～6 筆 31–38 秒（`appendLocRow_` 每建一筆就整欄重讀一次）。
   改儲位只寫文山地圖，跟揀貨／出貨寫的試算表無關，卻跟它們搶同一把鎖。

**改法：**
- `changeLocation`／`changeLocationBatch` 移進 `NO_LOCK_ACTIONS`，改用 `locWithLock_`（文件鎖，文山地圖專用）。
  拿鎖順序固定「全域 → 文件」（每日 `syncMissingLocationRowsDaily_` 在全域鎖裡再拿文件鎖），不會互卡。
  等不到時丟「系統忙碌中，請稍候再試」，前端照舊自動重試。
- 「最近儲位異動」改成**先排隊**（CacheService `locRecentQueueV1`，6 小時），由 5 分鐘排程 `legacyPickSyncScheduled_` 呼叫 `locRecentFlush_` 一次寫入；
  佇列超過 90KB 才當下寫。代價：最近儲位異動分頁最多晚 5 分鐘出現。沒改到的列（`unchanged`）不記。
- 新品建檔改 `appendLocRows_`：A:B 只讀一次、所有新列一次寫入。
- 蝦皮匯入原本用文件鎖當「同時只能一個匯入」的互斥，讓給改儲位後改用 CacheService 旗標 `shopeeImportBusyV1`（TTL 600 秒）。
- `markPickedBatch` 在 `_lockNote_` 記「找單／寫訂單／寫揀貨紀錄」各花幾毫秒，下次再卡就看得出卡在哪一段。

**沒處理、留意：** `backupAndClearShippingLog_` 20:12 拿鎖 301 秒（下班後，暫不影響）；
S03 有 66 次 Failed to fetch，多半是卡頓時 `markPickedBatch` 連續重試，也可能是該裝置網路。

### 8.7 2026-12-24 揀貨尖峰又忙線：揀貨紀錄改排隊（後端 .254、前端 .51）

**現象：** 12/24 10:01–10:26 揀貨尖峰，「鎖佔用過久」一天 73 次（.253 之後平常 2–16 次）。
靠 .253 加的分段計時直接看到：每次 `markPickedBatch` 佔鎖 8–30 秒，其中**寫揀貨紀錄 1–12 筆要 4–19 秒**
（12/17–12/21 同樣的事約 1 秒），剩下的大多是最後 flush；`markPickDone` 也 8–33 秒。後面的人等 15–24 秒 → 忙線。
同時前端截圖：同一支手機一分鐘內 6 次背景刷新**同時在跑**、每次 10–35 秒。

**成因：** 揀貨紀錄 8,300 多列、從不清，每次插在第 2 列（新的在最上面）要整張往下推；
儀表板「本日揀貨品質」5 個 SUMPRODUCT 是整欄＋`TODAY()`，寫一次重算一次。表越大越慢，尖峰時一批一批疊上去。
前端每切一次首頁／訂單資料／揀貨就發一次 getState（整張讀訂單表），不管上一次回來沒有。

**改法：**
- 揀貨紀錄（揀貨送出、揀貨完成、緩揀、掃錯）改成 `pickLogAppend_` → `logQueuePush_('pick')`：
  請求只把列放進 **Script Properties** 佇列（不用 CacheService：查帳紀錄不能被系統提早清掉），
  每批一個不重複的 key（毫秒時間＋本次執行代碼＋序號），不用讀-改-寫、不用鎖；一格超過 8KB 自動切。
- 5 分鐘排程 `logQueueFlushScheduled_` 一次寫進分頁（一次插入）。揀貨紀錄只剩它在寫，**不拿全域鎖**；
  先刪 key 再寫，寫失敗放回佇列；CacheService `logqFlushBusyV1` 防兩個排程同時寫。
- `countPickEvents_`（揀貨完成數取消／掃錯次數）會把佇列裡的也算進去；`computeDailyKpi_`、`backupAuditSheets_` 開頭先 flush。
- `logNetFailures` 進 `NO_LOCK_ACTIONS`、改排隊；排程在全域鎖裡一次寫進系統紀錄（系統紀錄別處也在寫）。
- 佇列寫不進去（Properties 出錯／滿了）就照舊當場寫，紀錄不會掉。
- 前端 `refreshFromBackend(silent, lean, share)`：同一時間只有一個在路上。
  `share=true`（背景輪詢、切分頁、開啟時）路上有就搭同一班；其他呼叫（寫完拉權威資料、本機查無補抓、按重新整理）
  只搭「呼叫之後才發出」的那班，路上那個是之前發的就等它回來再發新的——不然會拿到不含剛寫入內容的舊資料。
  路上是 lean、這次要完整的也要等。切分頁 10 秒內剛刷新過就不重抓。`silent=false`（設定頁存檔）照舊自己發。
  測試：`tests/refresh_coalesce_harness.js`（直接讀 index.html）。
- 代價：揀貨紀錄分頁、儀表板「本日揀貨品質」最多晚 5 分鐘。現場畫面不受影響（已揀狀態在訂單表，照常當場寫）。

**測試：** `tests/pick_log_queue_harness.js`。舊的測試台沒有 `setProperties`，會走「排不進佇列 → 當場寫」那條退路，結果照舊。

**還可以再做（這次沒做）：** getState 讓多台裝置共用幾秒的快取。

### 8.8 揀貨紀錄只留最近 7 天，舊的搬到「揀貨紀錄封存」（後端 .255）

- `pickLogArchive_(backupSs)`：每晚 `backupAndClearShippingLogLocked_` 備份完之後呼叫（在全域鎖裡），
  超過 `PICKLOG_KEEP_DAYS`（7）天的搬到「揀貨紀錄封存」（新的在最上面，一晚插一次），原表改寫成只剩近期的、多出來的列整列刪掉。
  認不出時間的列留著不搬；空白列丟掉。跟佇列寫入共用 `logqFlushBusyV1`（搬的時候整張改寫，同時插列會錯位），正在寫就明晚再搬。
  結果寫進系統紀錄「揀貨紀錄封存」（搬幾列、留幾列）。
- 會讀揀貨紀錄的都只看近期：揀貨完成數取消次數、本日 KPI、儀表板本日揀貨品質。揀貨中的單超過 7 天才完成時，
  「過程有修正」會少算已封存的那幾筆（不影響出貨）。
- **備份順便修好：** 揀貨紀錄 12/10 起新的插在最上面，但每晚的累加式備份是「從上次的列號往下抄」，抄到的是被推下去的舊列、新的沒抄到。
  改成整份抄（`backupFullSheetInto_`）：原表只剩 7 天，每一列會被連續 7 晚的備份檔各收一次。
  第一次搬的那晚，封存分頁整份放進當晚備份檔一次（`pickLogArchiveBackedUpV1`），補上 12/10 之後那段。
- **數量欄被轉成日期：** 部分揀寫「2/3」，沒鎖文字時被試算表當成 2 月 3 日，日期格式再被下面的列沿用，連 1 都顯示成日期
  （12/24 實測 5,640 列）。佇列寫入時數量欄先鎖 `@` 再寫；搬的時候讀回來的日期轉回原值（`pickLogFixQty_`：1900 年以前＝數字，其他＝月/日）。
- 12/24 實際資料試算：第一晚約搬 5,000～5,500 列、留 2,000～2,400 列。
  **實際第一晚（12/24 20:08）：搬 5,123 列、留 2,656 列，封存分頁整份放進當晚備份檔；兩邊數量欄都不再是日期。**
- 封存後檢查發現揀貨紀錄同一分鐘裡有前後差 1～3 秒的列順序反了：各台攢幾件才送，佇列照送到的先後排。
  （.258）佇列寫入改成依揀的時間排新到舊（`logSortRows_`），每晚搬的時候留下來的也重排一次。
- 測試：`tests/pick_log_archive_harness.js`。

### 8.9 儀表板／KPI 公式不用 TODAY()（後端 .256）

**證據：** .254 部署後（12/24 10:52 起）「寫揀貨紀錄」降到 56～75ms，但揀貨送出還是佔鎖約 10 秒，
其中約 9 秒是「其餘（最後送出）」——`SpreadsheetApp.flush()` 要等試算表把受影響的公式算完。揀貨完成也 8～10 秒。

**成因：** 試算表的規則：公式裡有 `TODAY()`／`NOW()`（volatile），整本試算表**任何一格**被改，它都要重算。
儀表板 48 個、KPI統計 100 個公式含 `TODAY()`，其中幾十個整欄掃訂單表（逐列 DATEVALUE＋TIMEVALUE 拆時間）、
揀貨紀錄（8,000 多列）、系統紀錄（8,000 多列）。揀貨送出只寫一格「已揀品項」，也要全部重算一次。
（12/24 掃過整本試算表：其他分頁沒有 TODAY/NOW/INDIRECT/OFFSET/RAND。）

**改法：**
- 公式裡的「今天」改讀 `'儀表板'!$AA$1`（`dashTodayRef_()`），由程式寫入當天日期（台北時區）。
  公式變成只在**它引用的資料**變動時才重算：揀貨送出只寫訂單表 P（已揀品項）、V（開始揀貨時間），
  儀表板沒有公式引用這兩欄 → 不用重算。
- 5 分鐘排程 `dashTodayScheduled_`：`dashTodayTick_` 日期不對（換日、被清掉）才寫（一天重算一次）；
  `dashTodayMigrate_` 部署後第一次把儀表板、KPI統計各重建一次（`dashTodayAnchorV1`），系統紀錄留一筆「儀表板改用「今天」儲存格」。
- 剩下的 `NOW()` 只在兩格便宜的：儀表板 A2「本頁最後計算時間」、E38「掃描中已經過幾分鐘」（16 列）。
- 揀貨完成也加分段計時（找單／寫訂單／數取消掃錯次數／其餘），慢的時候寫進「鎖佔用過久」。
- 測試：`tests/dash_today_harness.js`（真的跑 setupDashboardSheet_／setupKpiSheet_，檢查每一個產生的公式）。

### 8.10 訂單資料多台共用（後端 .257、前端 .55）

- 每台裝置每 20 秒背景刷新、切分頁也刷新，每次後端都整張讀訂單表。12/24 早上截圖一次 10～35 秒。
- 前端 `refreshFromBackend(silent, lean, share)` 的 `share=true`（背景輪詢、切分頁、開啟時）一路帶到 `getUrlFresh_` → `?lean=1&shared=1`。
  寫完拉權威資料、本機查無補抓、按重新整理不帶，照舊每次讀表。
- 後端 `doGet` 看到 lean＋shared 走 `getStateShared_`：`STATE_SHARE_TTL_MS`（10 秒）內有別台剛讀好的就直接回那份 JSON，不讀表。
  存法：JSON → gzip → base64，切 95KB 一片（快取一格上限 100KB），最多 8 片；每份用自己的編號當 key，
  先放片段、最後放說明（`stateShareMetaV1`：時間、編號、片數、長度、後端版本），讀的人不會拿到兩份拼起來的。
  片段缺、解不開、長度對不上、版本不同 → 當沒中、照舊讀表；太大 → 不共用。
- 12/24 試算：1,450 筆、兩成待出貨，JSON 約 141KB → 壓縮後 1 片約 13KB。
- 晚 10 秒不會蓋掉自己剛做的事：前端本來就有本機覆蓋（剛點的揀貨、還沒送到的出貨），而且原本回應要好幾秒，拿到的也是「幾秒前」的。
- 前後端誰先上線都可以：舊後端不認得 shared 就照舊讀表；舊前端不帶 shared 也照舊。
- 測試：`tests/state_share_harness.js`（zlib 模擬 gzip）、`tests/refresh_coalesce_harness.js`（share 有帶下去、網址正確）。

---

## 9. 部署

### 前端

push 到 `master`，GitHub Pages 自動發布（約 40–70 秒）。
改完記得把 `index.html` 也丟一份到 Drive「文山核對」資料夾——網路連不到 GitHub 時的備援入口。

### 後端

```bash
sh deploy.sh "說明"                                    # Git Bash
powershell -ExecutionPolicy Bypass -File .\deploy.ps1 "說明"   # PowerShell
powershell -ExecutionPolicy Bypass -File .\一鍵部署.ps1        # 含所有前置檢查
```

四個步驟，一個都不能省：

1. `node --check` 擋語法錯誤
2. `clasp push -f`
3. `clasp update-deployment <既有 ID>` — **用既有 ID 更新，不是建新的**
4. 反覆戳 `doPost` 的 `__versioncheck__`，直到版本號對上

**第 4 步為什麼不能省：** 實際踩過好幾次，`doGet` 已經回報新版本了，
`doPost`（執行函式的入口）還在跑舊程式碼，而且完全沒有錯誤訊息。

**改 `Code.gs` 一定要同步改 `BACKEND_VERSION`**，否則第 4 步會拿舊版本號自我比對成功、整道驗證空轉。
2026-08 就發生過：946 行後端改動沒改版號，驗證等於沒做。

### 環境需求

- Node.js LTS
- `npm install -g @google/clasp`
- `clasp login`（憑證寫到 `C:\Users\<user>\.clasprc.json`，**不在專案資料夾裡**）

> ⚠️ 不要在專案資料夾直接跑 `clasp pull`，那會用遠端覆蓋本機。

---

## 10. 踩過的坑

按類型整理。每一條都是實際發生過、花時間查出來的。

### Apps Script

**頂層 const 的執行順序。**
`SYSTEM_SHEET_NOTES` 原本寫成頂層 `const`，在檔案開頭就引用了宣告在 2000 多行後面的常數。
Apps Script 頂層程式碼照順序整份執行，引用「還沒宣告」的 const 會在**腳本載入當下就炸**，
結果是部署後**所有 API 全部打不通**，包括版本查詢。`node --check` 抓不出來（只驗語法，不驗執行順序）。
→ 改成函式，只有被呼叫時才組物件。

**`everyMinutes()` 只接受 1/5/10/15/30。** 非法值讓四支排程從加進來那天起就沒被安裝過。

**專案版本數 200 上限。** `clasp update-deployment` 會失敗，要先到編輯器手動刪舊版本。

**`Range.setNote()` 不是 `insertNote()`**（後者不存在，直接丟例外）。

### 試算表操作

**`getSheet()` 每次呼叫都重寫表頭 = 每次都是一次寫入。**
掃一件調撥會經過 `getSheet` 四次。→ 改成 memo + 先比對。

**同一塊資料重複讀。** 鏡射函式自己再 `readRows` 一次，但呼叫端剛整張讀完。→ 傳進去。

**整欄重掃是最大的效能殺手。** 三次都是同一個解法：建索引 + 只讀需要的列。

### PowerShell（部署腳本）

**`$ErrorActionPreference = "Stop"` + 原生程式的 stderr = 假的失敗。**
git / npm / clasp 把進度訊息寫到 stderr，PowerShell 在 Stop 之下把它當終止錯誤，
**不管結束代碼是不是 0**。`git fetch` 印出正常的「From https://...」就讓整支腳本中斷。
→ 改成 `Continue`，成敗一律看 `$LASTEXITCODE`。

**Windows PowerShell 5.1 沒有 BOM 會把 UTF-8 當 ANSI 讀**，中文全部亂碼。→ 存成 UTF-8 with BOM。

**`.ps1` 雙擊閃退** = 執行原則擋下來，腳本根本沒開始跑。
→ 從已開啟的視窗跑 `powershell -ExecutionPolicy Bypass -File ...`。

### JavaScript

**`Array.map(fn)` 會把索引當第二個參數傳進去。**
`list.map(transferRowHtml)` 讓 `transferRowHtml(it, isDone)` 的 `isDone` 收到索引，
清單裡**奇數位置**的品項被誤判成已完成，動作按鈕全部不顯示。
→ `list.map(function(it){ return transferRowHtml(it); })`。

**classic script 最外層的 `const`/`let` 不會掛到 `window` 上。**
`zbar-wasm.min.js` 用 `var` 宣告（會掛 window），`barcode-detector-polyfill.min.js` 用 `const`（不會）。
寫 `window.barcodeDetectorPolyfill` 永遠是 undefined，要用裸變數名稱存取。

**`input.value` 對真的換行字元（`\n`, ASCII 10）會在賦值當下靜默過濾掉。**
`wireScanInput` 裡那個防呆分支在這幾個輸入框身上永遠不會真的觸發（註解裡已註明，不要誤以為測過）。

### 工具鏈

**用 Python 產生含跳脫字元的多行字串會出事。**
非 raw 字串搭配 `\n` 沒有可靠地轉成兩個字元，反而寫進真正的換行把 JS 字串截斷。
→ 一律用 raw 字串，或直接用陣列 `join('\n')`。

### 流程

**量到反常數字要重複測。** 曾量到 `getState()` 跑 23 秒兩次，
用 server 端計時工具直接測才發現真正的計算只要 2.5 秒，是剛部署後的暫時現象。

**本機測試環境接的是正式後端。** 測相機掃描訂單號時不小心 `claimOrder` 認領了一張真實訂單。
→ 會寫入正式資料的操作，改用攔截 `apiPost` 檢查 payload 的方式驗證，不要真的送出。

**GitHub Pages 背後是 Fastly CDN**，不同地區／電信的邊緣節點快取更新時機不一樣，
單純重新整理不一定能繞過。vendor 檔案路徑要帶 `?v=` 版本號。

---

## 附錄：備份策略

1. **GitHub 是唯一真實來源** — 改完就 commit + push，不要只存在本機
2. Apps Script 端有一份（`clasp pull` 隨時取得），但沒有歷史
3. `index.html` 在 Drive「文山核對」資料夾有備援副本
4. 後端試算表每天 20:00 自動備份到 Drive

> 2026-08 的教訓：一支 50 行的量測函式在本機躺了一段時間、GitHub 上完全沒有備份，
> 而桌面資料夾在那之前才剛整個遺失過一次。**寫完就推。**
