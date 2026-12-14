// 後端試算表選單「📂 拖檔案匯入（調撥單、蝦皮資料）」視窗
// 用法：node tests/file_dialog_ui.js
// 視窗的 HTML 由 Code.gs 的 fileDialogHtml_() 產生；這裡把它放進瀏覽器，
// google.script.run 換成假的（不連正式環境），檔案用 node 現做、SheetJS 用專案裡那一份。
const { chromium } = require('playwright');
const path = require('path'), fs = require('fs'), os = require('os'), vm = require('vm');
const XLSX = require(path.resolve('xlsx.mini.min.js'));

const src = fs.readFileSync(path.resolve('Code.gs'), 'utf8');
const sb = { console, Logger: {log(){}}, Utilities: {}, CacheService: {}, LockService: {}, PropertiesService: {}, ScriptApp: {},
  ContentService: {}, HtmlService: {}, DriveApp: {}, SpreadsheetApp: {} };
sb.globalThis = sb; vm.createContext(sb);
vm.runInContext(src + '\n;globalThis.__html = fileDialogHtml_();', sb);
const HTML = sb.__html;

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fdlg-'));
  const mk = (name, aoa) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
    const f = path.join(tmp, name); fs.writeFileSync(f, XLSX.write(wb, {type: 'buffer', bookType: 'xlsx'})); return f; };
  const fMedia = mk('mass_update_media_info_875898924.xlsx', [['et_title_product_id', 'et_title_option_1_for_variation_1'], ['media_info', 'h', '0', '875898924', '{}'], ['商品ID', '選項1'], ['100', '淺灰']]);
  const fSales = mk('1.xlsx', [['et_title_product_id'], ['sales_info', 'h', '0', '875898924', '{}'], ['商品ID', '商品名稱', '商品選項ID', '商品規格名稱', '主商品貨號', '商品選項貨號', '價格'], ['100', '手套', '1001', '淺灰', '', 'SKU-A', '520']]);
  // ERP 調撥單：第 1 列是標題、第 2 列才是表頭
  const fTr = mk('transfer_1214.xlsx', [['ERP 調撥單 2026/12/14'], ['品號', '品名', '規格', '轉撥數量', '轉出庫', '轉入庫', '庫別名稱'],
    ['04221ALT0A4VQHA115', 'Altra 鞋', '221-AL', '1', '3013', '901', '網購庫存倉'], ['2020MB1123894NV', 'mont-bell', '1123894NV', '2', '3013', '901', '網購庫存倉']]);
  const fBad = mk('not_shopee.xlsx', [['日期', '金額'], ['A', 'B']]);
  // Big5 編碼的 CSV（ERP 常見）：品號,品名,轉撥數量 / SKU-B5,手套,3
  // 「品號,品名,轉撥數量\r\nSKU-B5,手套,3\r\n」的 Big5 位元組（用 Python .encode('big5') 產生）
  const big5 = Buffer.from('ab7eb8b92cab7ea6572cc2e0bcb7bcc6b6710d0a534b552d42352ca4e2ae4d2c330d0a', 'hex');
  const fCsv = path.join(tmp, 'tr_big5.csv'); fs.writeFileSync(fCsv, big5);
  const fDup = mk('dup_transfer.xlsx', [['品號', '轉撥數量'], ['SKU-D', '1']]);

  const b = await chromium.launch();
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  const ctx = await b.newContext({viewport: {width: 780, height: 660}});
  // SheetJS：cdnjs 擋掉（退回 GitHub Pages 那一份），GitHub Pages 換成專案裡的；其他外部連線一律擋掉
  await ctx.route(/github\.io\/.*xlsx\.mini\.min\.js/, r => r.fulfill({path: path.resolve('xlsx.mini.min.js'), contentType: 'text/javascript'}));
  await ctx.route(/cdnjs|script\.google|googleusercontent|shopeesz|example\.invalid/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  const dialogs = []; pg.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  await pg.addInitScript(() => {
    window.__calls = []; window.__closed = false;
    // 假後端：照 fileDialogRun_ 的判斷方式回答
    const answer = (fn, body) => {
      if(fn === 'fileDialogStaff') return ['甲', '蔡佩璇'];
      const v = body.values, t = String(v[1] && v[1][0]);
      if(t === 'sales_info') return {ok: true, kind: 'shopee', shop: '秀山莊', type: 'sales_info', typeName: '銷售資訊', rows: 1, updated: 1, added: 0, unchanged: 0, priceChanged: 1, priceSamples: ['SKU-A：500 → 520'], imageUpdated: 0};
      if(t === 'media_info') return {ok: true, kind: 'shopee', shop: '秀山莊', type: 'media_info', typeName: '媒體資訊', rows: 1, imageUpdated: 3, coverFilled: 1, updated: 0, added: 0, unchanged: 0, priceChanged: 0, priceSamples: []};
      const hdr = v.findIndex(r => r.indexOf('品號') >= 0);
      if(hdr < 0) return {ok: false, error: '認不得這個檔案：不是蝦皮「批次更新」匯出檔，前幾列也找不到「品號」表頭'};
      const rows = v.slice(hdr + 1).filter(r => r[0]);
      const qi = v[hdr].indexOf('轉撥數量');
      const n = rows.length, q = rows.reduce((s, r) => s + (Number(r[qi]) || 0), 0);
      if(/dup/.test(body.name) && !body.allowDup) return {ok: false, kind: 'transfer', blocked: true, n, totalQty: q, msg: '⚠️ 沒有匯入：這份內容跟 TR20261211 一模一樣，看起來是重複匯入。'};
      if(fn === 'fileDialogImport') return {ok: true, kind: 'transfer', n, totalQty: q, batchId: 'TR20261214100000', sample: rows.slice(0, 3).map(r => r[0] + '×' + r[qi])};
      return {ok: true, kind: 'transfer', dryRun: true, n, totalQty: q, sample: rows.slice(0, 3).map(r => r[0] + '×' + r[qi])};
    };
    const call = (fn, body, ok) => {
      __calls.push([fn, body && body.name, body && body.staffName, body && JSON.stringify(body.values)]);
      setTimeout(() => ok(answer(fn, body)), 20);
    };
    const runner = (ok, no) => new Proxy({}, {get: (_, k) => {
      if(k === 'withSuccessHandler') return f => runner(f, no);
      if(k === 'withFailureHandler') return f => runner(ok, f);
      return body => call(k, body, ok || (() => {}));
    }});
    window.google = {script: {run: runner(null, null), host: {close(){ window.__closed = true; }}}};
  });
  await ctx.route('http://dialog.test/', r => r.fulfill({body: HTML, contentType: 'text/html; charset=utf-8'}));
  const settle = n => pg.waitForFunction(k => document.querySelectorAll('#list .f').length === k && !/讀取中|預覽中|匯入中/.test(document.getElementById('list').textContent), n, {timeout: 15000})
    .catch(async e => { console.log('LIST:', await pg.evaluate(() => document.getElementById('list').innerText), errs); throw e; });
  await pg.goto('http://dialog.test/');
  await pg.waitForFunction(() => document.querySelectorAll('#staff option').length === 3);
  ck('匯入人員選單從「人員」帶入', JSON.stringify(await pg.$$eval('#staff option', o => o.map(x => x.value))) === '["","甲","蔡佩璇"]');

  console.log('\n【蝦皮＋調撥單＋認不得的，一起拖】');
  await pg.setInputFiles('#pick', [fMedia, fSales, fTr, fBad]);
  await settle(4);
  let txt = await pg.evaluate(() => document.getElementById('list').innerText);
  ck('調撥單：表頭在第 2 列也認得，預覽寫品項數、件數、例子', /調撥單/.test(txt) && /2 個品項、共 3 件/.test(txt) && /04221ALT0A4VQHA115×1/.test(txt), txt);
  ck('蝦皮檔照舊預覽', /秀山莊/.test(txt) && /價格有變 1/.test(txt) && /主商品圖補/.test(txt), txt);
  ck('認不得的檔：紅字說原因', /認不得這個檔案/.test(txt), txt);
  ck('有調撥單又沒選人員：按鈕寫「先選匯入人員」、不能按', (await pg.textContent('#apply')) === '先選匯入人員' && await pg.isDisabled('#apply'));
  await pg.selectOption('#staff', '蔡佩璇');
  ck('選好人員：確認匯入（3 個檔）', (await pg.textContent('#apply')) === '確認匯入（3 個檔）' && !(await pg.isDisabled('#apply')));
  const ord = await pg.evaluate(() => [...document.querySelectorAll('#list .f > b:first-child')].map(b => b.textContent));
  ck('清單順序：調撥單、蝦皮銷售、蝦皮媒體、認不得的', JSON.stringify(ord) === '["transfer_1214.xlsx","1.xlsx","mass_update_media_info_875898924.xlsx","not_shopee.xlsx"]', ord);

  console.log('\n【確認匯入】');
  await pg.click('#apply');
  await pg.waitForFunction(() => /全部匯入完成/.test(document.getElementById('sum').textContent), null, {timeout: 10000});
  const imp = await pg.evaluate(() => __calls.filter(c => c[0] === 'fileDialogImport').map(c => [c[1], c[2]]));
  ck('有先問確定（寫調撥單幾個、匯入人員、蝦皮幾個）', dialogs.length === 1 && /調撥單 1 個（匯入人員：蔡佩璇）/.test(dialogs[0]) && /蝦皮資料 2 個/.test(dialogs[0]), dialogs);
  ck('匯入順序：調撥單 → 蝦皮銷售 → 蝦皮媒體；調撥單帶匯入人員', JSON.stringify(imp) === '[["transfer_1214.xlsx","蔡佩璇"],["1.xlsx","蔡佩璇"],["mass_update_media_info_875898924.xlsx","蔡佩璇"]]', imp);
  const sumTxt = await pg.evaluate(() => document.getElementById('sum').innerText);
  ck('最上面寫全部匯入完成＋調撥單、蝦皮各自的總數', /全部匯入完成（3 個檔）/.test(sumTxt) && /調撥單 1 個檔：2 個品項、共 3 件/.test(sumTxt) && /蝦皮銷售資訊 1 個檔/.test(sumTxt) && /蝦皮媒體資訊 1 個檔：圖片 3 張/.test(sumTxt), sumTxt);
  ck('調撥單那一列寫批次編號', /已匯入：2 個品項、共 3 件，批次編號 TR20261214100000/.test(await pg.evaluate(() => document.getElementById('list').innerText)));
  ck('按鈕寫「已全部匯入完成」、不能再按', (await pg.textContent('#apply')) === '已全部匯入完成' && await pg.isDisabled('#apply'));

  console.log('\n【Big5 編碼的 CSV 調撥單】');
  await pg.goto('http://dialog.test/');
  await pg.waitForFunction(() => document.querySelectorAll('#staff option').length === 3);
  await pg.evaluate(() => { __calls.length = 0; });
  await pg.setInputFiles('#pick', [fCsv]);
  await settle(1);
  const csvSent = await pg.evaluate(() => __calls.filter(c => c[0] === 'fileDialogPreview').map(c => c[3])[0]);
  ck('Big5 解成正確的中文（品號／品名／轉撥數量）', /品號/.test(csvSent) && /轉撥數量/.test(csvSent) && /手套/.test(csvSent), csvSent);
  ck('預覽 1 個品項、共 3 件', /1 個品項、共 3 件/.test(await pg.evaluate(() => document.getElementById('list').innerText)));
  ck('上次選的人員記住了', await pg.$eval('#staff', s => s.value) === '蔡佩璇');

  console.log('\n【重複匯入被擋：勾「允許重複匯入」才放行】');
  await pg.click('#clear');
  await pg.setInputFiles('#pick', [fDup]);
  await settle(1);
  txt = await pg.evaluate(() => document.getElementById('list').innerText);
  ck('寫出擋下的原因、有「允許重複匯入」可以勾、不能按確認', /一模一樣/.test(txt) && /允許重複匯入/.test(txt) && await pg.isDisabled('#apply'), txt);
  await pg.click('[data-dup]');   // 勾下去會重新預覽、勾選框隨即換掉，用 click 不用 check
  await settle(1);
  ck('勾了之後重新預覽、可以匯入', /1 個品項、共 1 件/.test(await pg.evaluate(() => document.getElementById('list').innerText)) && !(await pg.isDisabled('#apply')));

  console.log('\n【直接拖 .zip】');
  const zc = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(zc, '2.xlsx', fs.readFileSync(fSales));
  XLSX.CFB.utils.cfb_add(zc, '1.xlsx', fs.readFileSync(fSales));
  XLSX.CFB.utils.cfb_add(zc, 'readme.txt', Buffer.from('x'));
  const fz = path.join(tmp, 'sales.zip'); fs.writeFileSync(fz, XLSX.CFB.write(zc, {fileType: 'zip', type: 'buffer'}));
  await pg.click('#clear');
  await pg.evaluate(() => { __calls.length = 0; });
  await pg.setInputFiles('#pick', [fz]);
  await settle(2);
  const zcalls = await pg.evaluate(() => __calls.filter(c => c[0] === 'fileDialogPreview').map(c => c[1]));
  ck('解開 zip：兩個 xlsx 各自預覽、照 1、2 排', JSON.stringify(zcalls) === '["sales.zip › 1.xlsx","sales.zip › 2.xlsx"]', zcalls);
  await pg.click('#close');
  ck('關閉鍵關掉視窗', await pg.evaluate(() => window.__closed));

  console.log('\n【選單】');
  ck('選單是「拖檔案匯入（調撥單、蝦皮資料）」', /addItem\('📂 拖檔案匯入（調撥單、蝦皮資料）', 'menuFileImportDialog'\)/.test(src));
  ck('舊選單名稱還叫得到（已開著的試算表）', /function menuShopeeImportDialog\(\)\{ return menuFileImportDialog\(\); \}/.test(src));
  ck('入口函式沒有底線結尾（google.script.run 叫得到）', /function fileDialogPreview\(/.test(src) && /function fileDialogImport\(/.test(src) && /function fileDialogStaff\(/.test(src));
  ck('沒有頁面錯誤', errs.length === 0, errs);

  await b.close(); fs.rmSync(tmp, {recursive: true, force: true});
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n全部通過');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
