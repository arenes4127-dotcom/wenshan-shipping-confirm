// 蝦皮資料更新（APP 拖檔案）：選檔 → 瀏覽器讀 xlsx → 預覽 → 確認更新
// 用法：node tests/shopee_import_ui.js [截圖路徑]
// 後端是頁面裡的假 apiPost；xlsx 用同資料夾的 xlsx.mini.min.js 在 node 裡現做一個。
const { chromium } = require('playwright');
const path = require('path'), fs = require('fs'), http = require('http'), os = require('os');
const XLSX = require(path.resolve('xlsx.mini.min.js'));
const _root = path.resolve('.');
const _srv = http.createServer((q, r) => {
  const f = path.join(_root, decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  fs.readFile(f, (e, d) => { if(e){ r.writeHead(404); r.end(); return; }
    r.writeHead(200, {'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'}); r.end(d); });
}).listen(0);
(async () => {
  // 做一個長得像蝦皮 sales_info 匯出檔的 xlsx
  const aoa = [['et_title_product_id', 'et_title_product_name'], ['sales_info', 'hash', '0', '875898924', '{}'],
    ['商品ID', '商品名稱', '商品選項ID', '商品規格名稱', '主商品貨號', '商品選項貨號', '價格'], ['', '', '', '', '', '', '必填'],
    ['100', '手套', '1001', '淺灰', '', 'SKU-A', '520']];
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shopee-')), f1 = path.join(tmp, 'mass_update_sales_info_1.xlsx'), f2 = path.join(tmp, 'not_shopee.xlsx');
  fs.writeFileSync(f1, XLSX.write(wb, {type: 'buffer', bookType: 'xlsx'}));
  const wb2 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([['品號', '品名'], ['A', 'B']]), 'Sheet1'); fs.writeFileSync(f2, XLSX.write(wb2, {type: 'buffer', bookType: 'xlsx'}));

  const b = await chromium.launch();
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  const ctx = await b.newContext({viewport: {width: 412, height: 900}});
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz|example\.invalid/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  await pg.evaluate(() => {
    window.__calls = [];
    window.apiPost = async (a, p) => {
      __calls.push([a, p.name, p.values.length, JSON.stringify(p.values[1])]);
      if(!/^\d/.test(String(p.values[1][3] || ''))) return {ok: false, error: '認不得這個檔案：前幾列沒有 sales_info／media_info，不像蝦皮「批次更新」匯出檔'};
      const r = {ok: true, shop: '秀山莊', type: 'sales_info', typeName: '銷售資訊', rows: 1, updated: 1, added: 0, unchanged: 0, priceChanged: 1, priceSamples: ['SKU-A：500 → 520'], imageUpdated: 0, noSku: 0};
      return a === 'shopeeImportPreview' ? Object.assign(r, {dryRun: true}) : r;
    };
    window.confirmWithImage = async (o) => { window.__confirm = o; return true; };
    staff = [{id: 'S1', name: '甲'}]; setCurrentStaff('S1'); opMarkConfirmed_();
    gotoView('orders');
  });
  ck('訂單資料頁最上面有「蝦皮資料更新」拖檔區', await pg.isVisible('#shopeeDrop'));
  await pg.setInputFiles('#shopeeFiles', [f1, f2]);
  await pg.waitForFunction(() => document.querySelectorAll('#shopeeList .sh-file').length === 2 && !/讀取中|預覽中/.test(document.getElementById('shopeeList').textContent), null, {timeout: 15000}).catch(async e => { console.log('LIST:', await pg.evaluate(() => document.getElementById('shopeeList').innerText), errs); throw e; });
  let r = await pg.evaluate(() => ({txt: document.getElementById('shopeeList').innerText, calls: __calls, btn: document.getElementById('btnShopeeApply').textContent, dis: document.getElementById('btnShopeeApply').disabled}));
  ck('瀏覽器讀出 xlsx、第 2 列帶賣場ID送去預覽', r.calls[0][0] === 'shopeeImportPreview' && /875898924/.test(r.calls[0][3]) && r.calls[0][2] === 5, r.calls);
  ck('預覽：秀山莊、銷售資訊、價格有變、例子', /秀山莊/.test(r.txt) && /銷售資訊/.test(r.txt) && /價格有變 1/.test(r.txt) && /SKU-A：500 → 520/.test(r.txt), r.txt);
  ck('不是蝦皮的檔：紅字說原因、不算進要更新的', /不像蝦皮/.test(r.txt) && r.btn === '確認更新（1 個檔）' && !r.dis, r);
  if(process.argv[2]) await pg.screenshot({path: process.argv[2], fullPage: true});
  await pg.click('#btnShopeeApply');
  await pg.waitForFunction(() => /已更新/.test(document.getElementById('shopeeList').textContent), null, {timeout: 10000});
  r = await pg.evaluate(() => ({calls: __calls.map(c => c[0]), confirm: __confirm.lines.map(l => l.text).join('|'), dis: document.getElementById('btnShopeeApply').disabled}));
  ck('確認框寫賣場與數字；按確定才送 shopeeImport（只送正常的那個檔）', /秀山莊/.test(r.confirm) && /價格有變 1/.test(r.confirm) && r.calls.filter(x => x === 'shopeeImport').length === 1, r);
  ck('更新完：按鈕回到不能按（不會重複送）', r.dis === true, r);
  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close(); fs.rmSync(tmp, {recursive: true, force: true});
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
