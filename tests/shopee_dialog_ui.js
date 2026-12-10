// 後端試算表選單「蝦皮資料更新（拖檔案）」視窗
// 用法：node tests/shopee_dialog_ui.js
// 視窗的 HTML 由 Code.gs 的 shopeeDialogHtml_() 產生；這裡把它放進瀏覽器，
// google.script.run 換成假的（不連正式環境），xlsx 用 node 現做、SheetJS 用專案裡那一份。
const { chromium } = require('playwright');
const path = require('path'), fs = require('fs'), os = require('os'), vm = require('vm');
const XLSX = require(path.resolve('xlsx.mini.min.js'));

const src = fs.readFileSync(path.resolve('Code.gs'), 'utf8');
const sb = { console, Logger: {log(){}}, Utilities: {}, CacheService: {}, LockService: {}, PropertiesService: {}, ScriptApp: {},
  ContentService: {}, HtmlService: {}, DriveApp: {}, SpreadsheetApp: {} };
sb.globalThis = sb; vm.createContext(sb);
vm.runInContext(src + '\n;globalThis.__html = shopeeDialogHtml_();', sb);
const HTML = sb.__html;

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shdlg-'));
  const mk = (name, aoa) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
    const f = path.join(tmp, name); fs.writeFileSync(f, XLSX.write(wb, {type: 'buffer', bookType: 'xlsx'})); return f; };
  const fMedia = mk('mass_update_media_info_875898924.xlsx', [['et_title_product_id', 'et_title_option_1_for_variation_1'], ['media_info', 'h', '0', '875898924', '{}'], ['商品ID', '選項1'], ['100', '淺灰']]);
  const fSales = mk('1.xlsx', [['et_title_product_id'], ['sales_info', 'h', '0', '875898924', '{}'], ['商品ID', '商品名稱', '商品選項ID', '商品規格名稱', '主商品貨號', '商品選項貨號', '價格'], ['100', '手套', '1001', '淺灰', '', 'SKU-A', '520']]);
  const fBad = mk('not_shopee.xlsx', [['品號', '品名'], ['A', 'B']]);

  const b = await chromium.launch();
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  const ctx = await b.newContext({viewport: {width: 760, height: 620}});
  // SheetJS：GitHub Pages 那一份換成專案裡的；其他外部連線一律擋掉
  await ctx.route(/github\.io\/.*xlsx\.mini\.min\.js/, r => r.fulfill({path: path.resolve('xlsx.mini.min.js'), contentType: 'text/javascript'}));
  await ctx.route(/cdnjs|script\.google|googleusercontent|shopeesz|example\.invalid/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  const dialogs = []; pg.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  await pg.addInitScript(() => {
    window.__calls = []; window.__closed = false;
    const call = (fn, body, ok, no) => {
      __calls.push([fn, body.name, body.values.length]);
      setTimeout(() => {
        const t = String(body.values[1] && body.values[1][0]);
        if(t !== 'sales_info' && t !== 'media_info') return ok({ok: false, error: '認不得這個檔案：前幾列沒有 sales_info／media_info，不像蝦皮「批次更新」匯出檔'});
        const media = t === 'media_info';
        const r = media ? {ok: true, shop: '秀山莊', type: 'media_info', typeName: '媒體資訊', rows: 1, imageUpdated: 3, coverFilled: 1, updated: 0, added: 0, unchanged: 0, priceChanged: 0, priceSamples: []}
                        : {ok: true, shop: '秀山莊', type: 'sales_info', typeName: '銷售資訊', rows: 1, updated: 1, added: 0, unchanged: 0, priceChanged: 1, priceSamples: ['SKU-A：500 → 520'], imageUpdated: 0};
        ok(r);
      }, 20);
    };
    const runner = (ok, no) => new Proxy({}, {get: (_, k) => {
      if(k === 'withSuccessHandler') return f => runner(f, no);
      if(k === 'withFailureHandler') return f => runner(ok, f);
      return body => call(k, body, ok || (() => {}), no || (() => {}));
    }});
    window.google = {script: {run: runner(null, null), host: {close(){ window.__closed = true; }}}};
  });
  await ctx.route('http://dialog.test/', r => r.fulfill({body: HTML, contentType: 'text/html; charset=utf-8'}));
  await pg.goto('http://dialog.test/');

  console.log('【拖三個檔：媒體、銷售、不是蝦皮的】');
  ck('有拖檔區與確認鍵，一開始不能按', await pg.isVisible('#drop') && await pg.isDisabled('#apply'));
  await pg.setInputFiles('#pick', [fMedia, fSales, fBad]);
  await pg.waitForFunction(() => document.querySelectorAll('#list .f').length === 3 && !/讀取中|預覽中/.test(document.getElementById('list').textContent), null, {timeout: 15000})
    .catch(async e => { console.log('LIST:', await pg.evaluate(() => document.getElementById('list').innerText), errs); throw e; });
  let txt = await pg.evaluate(() => document.getElementById('list').innerText);
  ck('瀏覽器讀出 xlsx、逐檔預覽', (await pg.evaluate(() => __calls.filter(c => c[0] === 'shopeeDialogPreview').length)) === 3);
  ck('預覽寫出賣場、種類、價格有變、例子、用主商品圖補', /秀山莊/.test(txt) && /銷售資訊/.test(txt) && /媒體資訊/.test(txt) && /價格有變 1/.test(txt) && /SKU-A：500 → 520/.test(txt) && /主商品圖補/.test(txt), txt);
  ck('不是蝦皮的檔：紅字說原因', /不像蝦皮/.test(txt), txt);
  ck('確認鍵寫「2 個檔」', (await pg.textContent('#apply')) === '確認更新（2 個檔）');

  console.log('\n【確認更新】');
  await pg.click('#apply');
  await pg.waitForFunction(() => (document.getElementById('list').textContent.match(/已更新/g) || []).length === 2, null, {timeout: 10000});
  const imp = await pg.evaluate(() => __calls.filter(c => c[0] === 'shopeeDialogImport').map(c => c[1]));
  ck('有先問確定（寫賣場）', dialogs.length === 1 && /秀山莊/.test(dialogs[0]), dialogs);
  ck('先寫銷售資訊、再寫媒體資訊（拖的順序相反也一樣）', JSON.stringify(imp) === '["1.xlsx","mass_update_media_info_875898924.xlsx"]', imp);
  ck('寫完確認鍵不能再按（不會重複送）', await pg.isDisabled('#apply'));
  const sumTxt = await pg.evaluate(() => document.getElementById('sum').innerText);
  ck('最上面寫「全部更新完成（2 個檔）」＋銷售、媒體各自的總數＋完成時間', /全部更新完成（2 個檔）/.test(sumTxt) && /銷售資訊 1 個檔：更新 1、新增 0、價格有變 1/.test(sumTxt) && /媒體資訊 1 個檔：圖片 3 張/.test(sumTxt) && /完成時間/.test(sumTxt), sumTxt);
  ck('按鈕寫「已全部更新完成」', (await pg.textContent('#apply')) === '已全部更新完成');
  const ordNames = await pg.evaluate(() => [...document.querySelectorAll('#list .f > b:first-child')].map(b => b.textContent));
  ck('清單照寫入順序排：銷售在前、媒體在後、認不得的最後', JSON.stringify(ordNames) === '["1.xlsx","mass_update_media_info_875898924.xlsx","not_shopee.xlsx"]', ordNames);
  await pg.click('#close');
  ck('關閉鍵關掉視窗', await pg.evaluate(() => window.__closed));

  console.log('\n【直接拖 .zip】');
  const zc = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(zc, '2.xlsx', fs.readFileSync(fSales));
  XLSX.CFB.utils.cfb_add(zc, '1.xlsx', fs.readFileSync(fSales));
  XLSX.CFB.utils.cfb_add(zc, 'readme.txt', Buffer.from('x'));
  const fz = path.join(tmp, 'sales.zip'); fs.writeFileSync(fz, XLSX.CFB.write(zc, {fileType: 'zip', type: 'buffer'}));
  const pg2 = pg;   // 同一頁重新載入：假的 google.script.run 會重新裝上
  await pg2.goto('http://dialog.test/');
  await pg2.setInputFiles('#pick', [fz]);
  await pg2.waitForFunction(() => document.querySelectorAll('#list .f').length === 2 && !/讀取中|預覽中/.test(document.getElementById('list').textContent), null, {timeout: 15000})
    .catch(async e => { console.log('LIST2:', await pg2.evaluate(() => document.getElementById('list').innerText)); throw e; });
  const zcalls = await pg2.evaluate(() => __calls.filter(c => c[0] === 'shopeeDialogPreview').map(c => c[1]));
  ck('視窗也能解 zip：兩個 xlsx 各自預覽、照 1、2 排', JSON.stringify(zcalls) === '["sales.zip › 1.xlsx","sales.zip › 2.xlsx"]', zcalls);
  ck('確認鍵寫「2 個檔」', (await pg2.textContent('#apply')) === '確認更新（2 個檔）');

  console.log('\n【選單與舊分頁】');
  ck('選單有「蝦皮資料更新（拖檔案）」', /addItem\('🛒 蝦皮資料更新（拖檔案）', 'menuShopeeImportDialog'\)/.test(src));
  ck('舊的貼上流程程式拿掉了', !/function importShopeeUpdateStage_|function setupShopeeUpdateStageSheet_|SHEET_SHOPEE_STAGE_SALES/.test(src));
  ck('入口函式沒有底線結尾（google.script.run 叫得到）', /function shopeeDialogPreview\(/.test(src) && /function shopeeDialogImport\(/.test(src));
  ck('沒有頁面錯誤', errs.length === 0, errs);

  await b.close(); fs.rmSync(tmp, {recursive: true, force: true});
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n全部通過');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
