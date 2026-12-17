# 文山前台 POS 及顧客查價系統

門市用的 **COSMOS POS 沒辦法跟著蝦皮價格隨時更新**，兩邊價格會不同步。
這套只做一件事：**照蝦皮價格算出結帳金額**。實際銷貨、收款、開發票照舊在 COSMOS 做。

| 頁面 | 給誰用 | 網址（合併到 master 之後） |
|---|---|---|
| `pos.html` | 門市收銀人員 | https://arenes4127-dotcom.github.io/wenshan-shipping-confirm/pos/pos.html |
| `price.html` | 顧客自己用手機掃（店內貼 QR code） | https://arenes4127-dotcom.github.io/wenshan-shipping-confirm/pos/price.html |

## 跟出貨系統的關係：完全獨立

- **自己的 Apps Script 專案、自己的試算表、自己的部署網址**。不跟揀貨／出貨搶寫入鎖，
  這邊部署或出錯都不影響出貨。
- 只**讀**這幾份，一格都不寫：
  - 「規格選項_圖片_貨號對應_四賣場總表」→「貨號對應選項」：出貨系統每週匯入的蝦皮售價（備援）
  - ERP「山物地圖(快取)」：品名、規格、定價／特惠價（＝COSMOS 的價格，拿來對照）
  - 出貨系統後端的「條碼轉品號」「條碼補充」「品名補充」「商品主圖」：條碼→品號、商品圖
- 只**寫**自己的試算表：「POS結帳紀錄」、「蝦皮_<賣場ID>」（POS 匯入的蝦皮價格）、「蝦皮匯入紀錄」。

## 商品主檔（鏡射）：為什麼查價快

2026-12-17 實測：直接去外部大表搜尋，第一次查一個商品要 **8～9 秒**（蝦皮表 7 萬列、ERP 3 萬列、圖片 4.5 萬列各搜一次）。
所以改成鏡射：

1. 後端**每小時（7:00～22:59）自動同步一次**：把 ERP（品名、規格、定價、特惠價）、條碼轉品號＋條碼補充（各種寫法都展開）、
   品名補充、商品主圖、每週蝦皮價、POS 匯入的蝦皮價，整份讀一次，合併成一份「商品主檔」，
   分 512 桶存在 POS 試算表的「商品主檔(快取)」分頁，同時放進快取。
2. **收銀台**把整份主檔下載到機器上（瀏覽器的 IndexedDB），**掃描直接在本機查，約 0.1 秒**，斷線也能查。
   後端主檔版本有變才重新下載（每 10 分鐘檢查一次）。主檔裡沒有的才問後端。
3. **顧客查價頁**只讀主檔裡「那一桶」，不再去外部大表搜尋。
4. 「蝦皮資料」頁匯入後，後端**直接改主檔裡那幾個貨號**，不用等下一次同步；收銀台馬上抓新版。

代價：ERP 改價、出貨系統新綁條碼，最慢要等下一次整點同步。急的話在 POS「設定」按「**立即同步主檔**」（約 1～2 分鐘）。

## 顧客查價：只能在店內用（動態 QR）

避免顧客離開賣場後還繼續用查價：

1. **櫃台螢幕開 `qr.html`**（https://arenes4127-dotcom.github.io/wenshan-shipping-confirm/pos/qr.html ，POS「設定」也有連結），
   顯示**每 5 分鐘換一次**的 QR code。螢幕第一次要輸入「QR 螢幕金鑰」，所以在店外拿不到有效的 QR；
   拍照帶走的 QR 最多 10 分鐘就失效。
2. **顧客用手機相機掃** → 打開 `price.html` 並換到一張**查價通行證**：預設 **2 小時**有效，而且不超過當天打烊時間。
   時間到了頁面會請他回店裡重掃。一張通行證最多查 300 次（擋大量抓價）。
3. **營業時間以外**一律不能查（QR 螢幕也會顯示「目前非營業時間」）。

設定都在「文山前台POS-後端」試算表的「**系統設定**」分頁，直接改那一格（2 分鐘內生效）：

| 項目 | 預設 | 說明 |
|---|---|---|
| 營業時間 | `09:00-22:00` | **請改成門市實際的營業時間** |
| 查價有效時數 | `2` | 掃 QR 後可查幾小時 |
| QR螢幕金鑰 | 自動產生 | 外流了就清空這格，系統會換一組新的，櫃台螢幕要重新輸入 |

入場碼和通行證都是後端用祕密金鑰（指令碼屬性 `QR_SECRET`，自動產生）簽出來的，網頁偽造不了。
直接打開 `price.html`、或拿舊的連結進來，都會被請去掃櫃台的 QR。

## 價格怎麼決定

1. 蝦皮有上架 → 用蝦皮價。**同一個品號在好幾個賣場、價格不同時，取最低價**
   （`Code.gs` 開頭 `SHOPEE_SHOP_PRIORITY = []`＝取最低；要改成某賣場優先再填賣場名稱）。
   同一個賣場把同一個貨號上架兩次，也取低的那個。
2. 蝦皮沒上架 → 用 ERP 價（特惠價比定價低用特惠價，否則定價），畫面標「ERP價」。
3. 收銀畫面上，跟 COSMOS（ERP）價格不一樣的品項會標紅色「COSMOS xxx → 要改價」，
   按「結帳金額」時列出要在 COSMOS 改價的清單。

## 更新蝦皮價格（POS「蝦皮資料」頁）

門市人員每天、或蝦皮一改價就可以自己更新，不用等出貨系統每週匯入：

1. 蝦皮賣家中心 →「批次更新」→ 匯出**銷售資訊**（`mass_update_sales_info_<賣場ID>_….xlsx`）。
2. POS 上方點「蝦皮資料」，把檔案拖進去。可以一次拖好幾個賣場、好幾個檔，蝦皮打包的 `.zip` 也可以。
   系統會從檔案自己認賣場。「媒體資訊」檔不用拖（拖了會顯示「略過」）：商品規格圖已經從出貨系統的「商品主圖」自動帶進主檔。
3. 按「確認匯入」。每個檔會列出新增／更新／**價格有變**幾筆，下一次掃描就用新價格。

說明：
- 價格存在 POS 自己試算表的「蝦皮_<賣場ID>」分頁，**依貨號更新或新增**，不整張覆蓋
  （大賣場會拆成 1.xlsx～5.xlsx，分開匯入也不會互相蓋掉）。
- 某個賣場在 POS 匯入過的貨號，就用 POS 匯入的價格；沒匯入過的才用出貨系統每週那份（「貨號對應選項」）。
- 蝦皮下架的商品不會自己從 POS 消失。要整個賣場重來：在試算表刪掉那個「蝦皮_<賣場ID>」分頁，再重新匯入。
- 每次匯入都記在「蝦皮匯入紀錄」分頁（誰、哪個賣場、哪個檔、幾筆價格有變）。
- **匯入密碼（選用）**：POS 網址是公開的，怕有人亂匯入的話，在 Apps Script「專案設定」→「指令碼屬性」
  新增 `IMPORT_PIN`（值＝密碼）。設了之後「蝦皮資料」頁會多一格密碼，沒輸入對就不能匯入。

⚠️ 蝦皮後台改了價、但還沒在 POS 匯入的話，這裡看到的還是舊價。畫面上會顯示「蝦皮價格資料更新於 …」。

## 雲端硬碟位置

| 名稱 | ID | 說明 |
|---|---|---|
| 文山前台POS及顧客查價系統（資料夾） | `12DcibNhljTFJc0Z6oFm9KhdoRWM89cun` | 這套系統在雲端硬碟的資料夾（程式儲存庫底下） |
| 文山前台POS-後端（試算表） | `1hWulPjcLf2W9IXhjOYwK_RRFEBAurmOt5GYTeSv-FNU` | POS 的 Apps Script 綁在這份上；「POS結帳紀錄」分頁也在這裡 |
| 文山前台POS-後端（Apps Script） | scriptId `15oTXF8WAbndlPhTpPxuCK2p3PfRgZgoM_puiB7CrqYPZb56D9u16Pg-f` | 綁在上面那份試算表；`pos/.clasp.json` 已寫好，`cd pos` 後 `clasp push -f` 就推得上去 |
| 文山前台POS-後端（網頁應用程式網址） | `https://script.google.com/macros/s/AKfycbzA-5Y9Ce4JpGjaaoMax0cP-F6xPG32KMW1t3wXJtVVDILSQrNJvwlIqCWV2YckR1ABsw/exec` | 已填在 `config.js`。之後改程式要「管理部署作業 → 編輯 → 新版本」，用同一個部署，網址才不會變 |

## 第一次安裝（不用裝任何工具，瀏覽器就能做，約 10 分鐘）

1. 打開試算表「文山前台POS-後端」：
   https://docs.google.com/spreadsheets/d/1hWulPjcLf2W9IXhjOYwK_RRFEBAurmOt5GYTeSv-FNU/edit
2. 上方選單「擴充功能」→「Apps Script」。會開一個新的 Apps Script 專案，**它就綁在這份試算表上**。
3. 把編輯器裡預設的 `function myFunction() {}` 全部刪掉，貼上 `pos/Code.gs` 的完整內容
  （原始檔：https://raw.githubusercontent.com/arenes4127-dotcom/wenshan-shipping-confirm/master/pos/Code.gs ），按儲存。
   專案名稱可以改成「文山前台POS-後端」。
4. 上方函式下拉選 `setupCheck` → 執行。第一次會要求授權（讀寫試算表、讀雲端硬碟檔案的修改時間），允許。
   「執行紀錄」應該列出 ERP、蝦皮價格表、出貨後端各有幾列，試算表裡會多一個「POS結帳紀錄」分頁。
5. 函式下拉選 `setupCatalog` → 執行（約 1～2 分鐘）。會再要求一次授權（「管理觸發條件」，用來每小時自動同步），允許。
   完成後執行紀錄會寫「商品主檔同步完成：○○ 個貨號…」，試算表多一個「商品主檔(快取)」分頁，
   左邊「觸發條件」（鬧鐘圖示）會有一個每小時跑的 `syncCatalogTrigger`。
6. 右上「部署」→「新增部署作業」→ 齒輪選「網頁應用程式」→ 執行身分「我」、存取權「所有人」→ 部署。
7. 複製網址（`https://script.google.com/macros/s/…/exec`），填進 `pos/config.js` 的 `POS_API_URL`，
   commit 後合併到 master，兩個頁面就接上了。

想用 clasp 的話：在 `pos` 資料夾執行
`clasp create --type sheets --title "文山前台POS-後端" --parentId 1hWulPjcLf2W9IXhjOYwK_RRFEBAurmOt5GYTeSv-FNU`
（`--parentId` 讓專案綁在上面這份既有的試算表，不另外建新的），再 `clasp push -f`。

## 之後改後端：自動更新（不用再手動貼程式）

後端會**每小時自動到 GitHub 檢查 master 上的 `pos/Code.gs`**，版本號（`POS_BACKEND_VERSION`）跟正在跑的不一樣，
就自己換程式、建新版本、把原本那個網頁應用程式部署指到新版本（**網址不變**）。
所以之後改後端只要：改 `pos/Code.gs`、**記得改 `POS_BACKEND_VERSION`**、合併到 master，最慢一小時內就上線。
想馬上上線：POS「設定」→「立即更新後端程式」。每次更新都記在「程式更新紀錄」分頁。

### 第一次開自動更新（一次就好）

1. 打開 https://script.google.com/home/usersettings ，把「**Google Apps Script API**」切成「開啟」。
2. 打開 POS 的 Apps Script 編輯器 → 左邊齒輪「**專案設定**」→ 勾選「**在編輯器中顯示「appsscript.json」資訊清單檔案**」。
3. 回到「編輯器」，左邊會多一個 `appsscript.json`：內容整個換成 `pos/appsscript.json`
   （https://raw.githubusercontent.com/arenes4127-dotcom/wenshan-shipping-confirm/master/pos/appsscript.json ），儲存。
4. `Code.gs` 整個換成最新的 `pos/Code.gs`
   （https://raw.githubusercontent.com/arenes4127-dotcom/wenshan-shipping-confirm/master/pos/Code.gs ），儲存。
5. 函式選 `setupAutoUpdate` → 執行 → 授權（會列出：試算表、雲端硬碟唯讀、觸發條件、連外網路、管理 Apps Script 專案與部署），允許。
   它會：裝「每小時自動更新」、商品主檔還沒建就順便建（`setupCatalog`）、確認 Apps Script API 打得通、檢查一次更新。
6. 不用再手動部署：`setupAutoUpdate`（和之後每小時的檢查）會發現網頁應用程式還指在舊版本，自動把它部署到最新版（網址不變）。
   執行紀錄寫「網頁應用程式已重新部署到 …」或「目前已是最新版 …（網頁應用程式也已部署這一版）」就好了。

注意：
- 新版本如果要用到**新的權限**（`appsscript.json` 的 `oauthScopes` 多了東西），自動更新會停下來不部署，
  「程式更新紀錄」會寫「等待授權」——到編輯器執行一次 `setupAutoUpdate` 授權就好。
- GitHub 上的內容看起來不完整（讀不到、被截斷）也不會更新，正在跑的版本不受影響。
- 自動更新只會拿 **master** 上的程式，分支上的不會被部署。

## 測試

```bash
cd pos
cp Code.gs /tmp/PosRun.js && node tests/pos_harness.js /tmp/PosRun.js
```

## 檔案

| 檔案 | 說明 |
|---|---|
| `Code.gs` / `appsscript.json` | 後端（POS 自己的 Apps Script 專案；每小時從 master 自動更新） |
| `config.js` | 後端網址（部署後填） |
| `pos.html` | 收銀計算畫面：掃碼、**商品規格縮圖（點了看大圖）**、數量、改價、整單折扣、COSMOS 改價清單、明細列印、今日紀錄、作廢、**蝦皮資料匯入** |
| `xlsx.mini.min.js` | 讀蝦皮匯出的 xlsx／zip（SheetJS，跟出貨 APP 同一份） |
| `price.html` | 顧客查價：要先掃店內 QR 換通行證；相機掃條碼或輸入號碼，只顯示品名、規格、售價、圖 |
| `qr.html` | 櫃台螢幕：顯示每 5 分鐘換一次的顧客查價 QR code |
| `qrcode.js` | 產生 QR code（跟出貨 APP 同一份） |
| `camscan.js` + `zbar*` + `barcode-detector-polyfill.min.js` | 相機掃條碼（跟出貨 APP 同一套，檔案放同網域） |
| `tests/pos_harness.js` | 後端離線測試 |
