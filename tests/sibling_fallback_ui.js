// 同款規格：後端（舊版）沒用品號規則找到時，APP 改用品號搜尋補上
// 用法：node tests/sibling_fallback_ui.js
// 現場（2026-12-10 截圖）：2076252I75002A 按「同款規格」說找不到，手動搜 2076252I75002 卻有 A、B、C。
// 後端是頁面裡的假 apiPost，不連正式環境。
const { chromium } = require('playwright');
const path = require('path'), fs = require('fs'), http = require('http');
const _root = path.resolve('.');
const _srv = http.createServer((q, r) => {
  const f = path.join(_root, decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  fs.readFile(f, (e, d) => { if(e){ r.writeHead(404); r.end(); return; }
    r.writeHead(200, {'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'}); r.end(d); });
}).listen(0);
(async () => {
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
    window.__sib = [];   // 舊版後端：同品號前綴找不到
    window.apiPost = async (a, p) => {
      __calls.push([a, JSON.stringify(p)]);
      if(a === 'findSiblingSkus') return {ok: true, sku: p.sku, siblings: __sib};
      if(a === 'searchLocations') return {ok: true, items: [
        {sku: '2076252I75002A', baseName: '男款雪花滑雪加絨手套 黑白', location: 'C06-2'},
        {sku: '2076252I75002B', baseName: '男款雪花滑雪加絨手套 黑灰', location: 'C06-2'},
        {sku: '2076252I75002C', baseName: '男款雪花滑雪加絨手套 藏藍', location: ''},
        {sku: '2076252I750021A', baseName: '別款', location: 'A01-1'}   // 前綴相同但型號多一碼：不能算
      ], '符合幾筆': 4};
      return {ok: true};
    };
    staff = [{id: 'S1', name: '甲'}]; setCurrentStaff('S1'); opMarkConfirmed_();
    gotoView('loc');
    locBatch.push({uid: ++locSeq, code: '2076252I75002A', ok: true, sku: '2076252I75002A', baseName: '男款雪花滑雪加絨手套', spec: '黑白',
      location: 'C06-2', locations: ['C06-2'], note: '', updated: '', isNew: false});
  });

  console.log('【舊版後端找不到 → 用品號搜尋補】');
  await pg.evaluate(() => openSiblings('2076252I75002A'));
  await pg.waitForFunction(() => document.querySelectorAll('#sibList input[type=checkbox]').length > 0, null, {timeout: 5000}).catch(() => {});
  const calls = await pg.evaluate(() => __calls.map(c => c[0] + ' ' + c[1]));
  ck('先問後端，沒找到再搜「型號*」', calls.some(c => c.indexOf('findSiblingSkus') === 0) && calls.some(c => c.indexOf('searchLocations {"q":"2076252I75002*"}') === 0), calls);
  const rows = await pg.evaluate(() => sibCandidates.map(x => [x.sku, x.checked]));
  ck('候選是 B、C（自己 A 不列、型號多一碼的別款不列）', JSON.stringify(rows.map(r => r[0]).sort()) === '["2076252I75002B","2076252I75002C"]', rows);
  ck('同款放在一起：沒庫存、沒儲位的 C 也預設勾', JSON.stringify(rows) === '[["2076252I75002B",true],["2076252I75002C",true]]', rows);
  const shown = await pg.$$eval('#sibList input[type=checkbox]', xs => xs.map(x => x.dataset.sku).sort());
  ck('「只顯示文山有貨的」預設不勾：全部看得到', JSON.stringify(shown) === '["2076252I75002B","2076252I75002C"]', shown);
  await pg.click('#sibOnlyStock');
  const shown2 = await pg.$$eval('#sibList input[type=checkbox]', xs => xs.map(x => x.dataset.sku));
  ck('要的話勾起來只看文山有貨（有儲位）的', JSON.stringify(shown2) === '["2076252I75002B"]', shown2);
  await pg.click('#sibOnlyStock');
  ck('視窗有打開', await pg.isVisible('#sibMask.show'));
  await pg.evaluate(() => closeSiblings(true));
  const batch = await pg.evaluate(() => locBatch.map(x => x.sku));
  ck('加入清單後有 A、B、C', JSON.stringify(batch) === '["2076252I75002A","2076252I75002B","2076252I75002C"]', batch);

  console.log('\n【新版後端找得到 → 不再多搜一次】');
  await pg.evaluate(() => { __calls.length = 0; __sib = [{sku: '2076252I75002C', why: '同品號前綴', baseName: 'x', spec: '藏藍', stockWs: '3', stockMain: '', location: '', inMap: true}]; });
  await pg.evaluate(() => openSiblings('2076252I75002A'));
  await pg.waitForFunction(() => document.querySelectorAll('#sibList input[type=checkbox]').length > 0, null, {timeout: 5000}).catch(() => {});
  const calls2 = await pg.evaluate(() => __calls.map(c => c[0]));
  ck('只問後端一次', JSON.stringify(calls2) === '["findSiblingSkus"]', calls2);
  await pg.evaluate(() => closeSiblings(false));

  console.log('\n【全部都已經在清單裡】');
  await pg.evaluate(() => { __sib = []; locBatch.push({uid: ++locSeq, code: '2076252I75002C', ok: true, sku: '2076252I75002C', baseName: 'x', spec: '', location: '', locations: [], note: '', updated: '', isNew: false}); });
  await pg.evaluate(() => openSiblings('2076252I75002A'));
  await pg.waitForTimeout(400);
  const flashTxt = await pg.evaluate(() => document.body.innerText);
  ck('說「同款的都已經在清單裡了」，不是「找不到」', /同款的都已經在清單裡了/.test(flashTxt));

  console.log('\n【掃到沒有庫存、主檔沒建的規格（107620FB124AM）：也要能找同款】');
  await pg.evaluate(() => {
    locBatch.length = 0; __calls.length = 0;
    window.apiPost = async (a, p) => {
      __calls.push([a, JSON.stringify(p)]);
      if(a === 'lookupLocations') return {ok: true, found: [], newItems: []};
      if(a === 'findSiblingSkus') return {ok: true, sku: p.sku, siblings: [
        {sku: '107620FB124A3XL', why: '同品號前綴', baseName: 'KSHIDA 男薄款單層防風抗水衝鋒衣', spec: '彩藍/3XL', stockWs: '1', stockMain: '1', location: 'F02-1', inMap: true},
        {sku: '107620FB124BXL', why: '同品號前綴', baseName: 'KSHIDA 男薄款單層防風抗水衝鋒衣', spec: '紅色/XL', stockWs: '2', stockMain: '', location: 'F02-1', inMap: true}]};
      return {ok: true};
    };
  });
  await pg.evaluate(() => locScan('107620FB124AM'));
  await pg.waitForFunction(() => /同款有 2 個其他規格/.test(document.getElementById('locBatchList').innerText), null, {timeout: 5000}).catch(() => {});
  const badTxt = await pg.evaluate(() => document.getElementById('locBatchList').innerText);
  ck('查無資料的那一列寫出「同款有 2 個其他規格」', /同款有 2 個其他規格/.test(badTxt), badTxt);
  ck('查無資料的那一列有「同款規格」按鈕', await pg.evaluate(() => [...document.querySelectorAll('#locBatchList .loc-row.bad button')].some(b => b.textContent === '同款規格')));
  ck('用掃到的貨號本身去找同款', await pg.evaluate(() => __calls.some(c => c[0] === 'findSiblingSkus' && c[1] === JSON.stringify({sku: '107620FB124AM'}))));
  await pg.evaluate(() => [...document.querySelectorAll('#locBatchList .loc-row.bad button')].find(b => b.textContent === '同款規格').click());
  await pg.waitForFunction(() => typeof sibCandidates !== 'undefined' && sibCandidates.length === 2, null, {timeout: 5000}).catch(() => {});
  ck('按下去列出 A3XL、BXL，全部預設勾', JSON.stringify(await pg.evaluate(() => sibCandidates.map(x => [x.sku, x.checked]))) === '[["107620FB124A3XL",true],["107620FB124BXL",true]]');
  await pg.evaluate(() => closeSiblings(true));
  ck('加入清單後可以一起指定新儲位', JSON.stringify(await pg.evaluate(() => locBatch.filter(x => x.ok).map(x => x.sku))) === '["107620FB124A3XL","107620FB124BXL"]');

  console.log('\n【同款也找不到：不顯示同款按鈕，只留移除】');
  await pg.evaluate(() => { locBatch.length = 0; const old = window.apiPost; window.apiPost = async (a, p) => a === 'findSiblingSkus' ? {ok: true, siblings: []} : (a === 'searchLocations' ? {ok: true, items: []} : old(a, p)); });
  await pg.evaluate(() => locScan('ZZZ999999XYZ'));
  await pg.waitForTimeout(500);
  ck('沒有同款時不放同款按鈕', await pg.evaluate(() => ![...document.querySelectorAll('#locBatchList .loc-row.bad button')].some(b => b.textContent === '同款規格')));

  console.log('\n【山物獵人網購倉：不算文山，但要看得到】');
  await pg.evaluate(() => { locBatch.length = 0; sibPrefetchClear_(); window.apiPost = async (a, p) => a === 'findSiblingSkus' ? {ok: true, siblings: [
      {sku: '107620FB124A2XL', why: '同品號前綴', baseName: 'KSHIDA 男薄款單層防風抗水衝鋒衣 彩藍/2XL', spec: '彩藍', stockWs: '', stockMain: '', stockHunter: '2', location: '', inMap: false},
      {sku: '107620FB124B3XL', why: '同品號前綴', baseName: 'x', spec: '紅色', stockWs: '1', stockMain: '', stockHunter: '', location: 'C06-2', inMap: true},
      {sku: '107620FB124C2XL', why: '同品號前綴', baseName: 'x', spec: '黑色', stockWs: '', stockMain: '', stockHunter: '', location: 'C06-2', inMap: true}]} : {ok: true}; });
  await pg.evaluate(() => openSiblings('107620FB124AM'));
  await pg.waitForFunction(() => document.querySelectorAll('#sibList input[type=checkbox]').length === 3, null, {timeout: 5000}).catch(() => {});
  const stockTxt = await pg.evaluate(() => document.getElementById('sibList').innerText);
  ck('寫出「山物獵人 2」「文山 1」「沒庫存」', /山物獵人 2/.test(stockTxt) && /文山 1/.test(stockTxt) && /沒庫存/.test(stockTxt), stockTxt);
  ck('三個都預設勾（沒庫存的也一起調）', await pg.evaluate(() => sibCandidates.every(x => x.checked)));
  await pg.evaluate(() => closeSiblings(false));

  console.log('\n【新品號預先上架：主檔隔天才有】');
  await pg.evaluate(() => {
    locBatch.length = 0; __calls.length = 0;
    window.apiPost = async (a, p) => {
      __calls.push([a, JSON.stringify(p)]);
      if(a === 'lookupLocations') return {ok: true, found: [], newItems: []};
      if(a === 'findSiblingSkus') return {ok: true, siblings: [
        {sku: '107620FB126AL', why: '同品號前綴', baseName: 'KSHIDA 新款外套 彩藍/L', spec: '彩藍', stockWs: '', stockMain: '', location: 'C07-1', inMap: true},
        {sku: '107620FB126AXL', why: '同品號前綴', baseName: 'KSHIDA 新款外套 彩藍/XL', spec: '彩藍', stockWs: '', stockMain: '', location: 'C07-1,D01-1', inMap: true}]};
      if(a === 'changeLocation' || a === 'changeLocationBatch') return {ok: true, okCount: 1, results: [{ok: true, sku: '107620FB126AM', from: '', to: 'C07-1', created: true}], sku: '107620FB126AM', from: '', to: 'C07-1', created: true};
      return {ok: true};
    };
    window.prompt = (msg, def) => { window.__promptDef = def; return def; };
    window.confirmWithImage = async () => true;   // 送出前的確認視窗：測試直接按確定
  });
  await pg.evaluate(() => locScan('107620FB126AM'));
  await pg.waitForFunction(() => /放在 C07-1/.test(document.getElementById('locBatchList').innerText), null, {timeout: 5000}).catch(() => {});
  ck('查無資料的列寫出同款放在 C07-1', /同款有 2 個其他規格，放在 C07-1/.test(await pg.evaluate(() => document.getElementById('locBatchList').innerText)));
  ck('有「當新品建檔」按鈕', await pg.evaluate(() => [...document.querySelectorAll('#locBatchList .loc-row.bad button')].some(b => b.textContent === '當新品建檔')));
  await pg.evaluate(() => [...document.querySelectorAll('#locBatchList .loc-row.bad button')].find(b => b.textContent === '當新品建檔').click());
  ck('品名建議用同款的品名拿掉規格', await pg.evaluate(() => window.__promptDef) === 'KSHIDA 新款外套', await pg.evaluate(() => window.__promptDef));
  const preRow = await pg.evaluate(() => locBatch.map(x => [x.sku, x.ok, x.pre, x.baseName]));
  ck('變成可以送出的一列（預先建檔）', JSON.stringify(preRow) === '[["107620FB126AM",true,true,"KSHIDA 新款外套"]]', preRow);
  ck('畫面標「預先建檔（主檔還沒有）」', /預先建檔（主檔還沒有）/.test(await pg.evaluate(() => document.getElementById('locBatchList').innerText)));
  await pg.evaluate(async () => { window.locTargetValue = () => 'C07-1'; __calls.length = 0; await locSubmit(); });
  await pg.waitForTimeout(150);
  const sent = await pg.evaluate(() => __calls.filter(c => /changeLocation/.test(c[0])).map(c => JSON.parse(c[1])));
  ck('送出帶 createIfMissing ＋ preItems（品號→品名）', sent.length === 1 && sent[0].createIfMissing === true && sent[0].preItems && sent[0].preItems['107620FB126AM'] === 'KSHIDA 新款外套', sent);

  console.log('\n【掃到商品條碼（全數字）不給當新品建檔】');
  await pg.evaluate(() => { locBatch.length = 0; });
  await pg.evaluate(() => locScan('4710000000017'));
  await pg.waitForTimeout(300);
  ck('全數字條碼：沒有「當新品建檔」', await pg.evaluate(() => ![...document.querySelectorAll('#locBatchList .loc-row.bad button')].some(b => b.textContent === '當新品建檔')));

  console.log('\n【掃進來就先在背景查同款：按「同款規格」不用再等】');
  await pg.evaluate(() => {
    locBatch.length = 0; sibPrefetchClear_(); window.__calls = [];
    window.apiPost = async (a, p) => {
      __calls.push([a, JSON.stringify(p)]);
      if(a === 'lookupLocations') return {ok: true, found: [{sku: p.skus[0], baseName: '手套', spec: '', location: 'C06-2', locations: ['C06-2']}], newItems: []};
      if(a === 'findSiblingSkus'){ await new Promise(r => setTimeout(r, 300)); return {ok: true, siblings: [
        {sku: '2076252I75002B', why: '同品號前綴', baseName: '手套', spec: '黑灰', stockWs: '1', stockMain: '', location: 'C06-2', inMap: true},
        {sku: '2076252I75002C', why: '同品號前綴', baseName: '手套', spec: '藏藍', stockWs: '1', stockMain: '', location: 'C06-2', inMap: true}]}; }
      return {ok: true};
    };
  });
  await pg.evaluate(() => locScan('2076252I75002A'));
  await pg.waitForTimeout(400);   // 背景查完
  ck('掃到就順便在背景查同款（只查一次）', (await pg.evaluate(() => __calls.filter(c => c[0] === 'findSiblingSkus').length)) === 1);
  const t0 = Date.now();
  await pg.evaluate(() => openSiblings('2076252I75002A'));
  await pg.waitForFunction(() => typeof sibCandidates !== 'undefined' && sibCandidates.length === 2, null, {timeout: 3000}).catch(() => {});
  const ms = Date.now() - t0;
  ck('按「同款規格」直接用查好的：不用再問後端，' + ms + 'ms 就出來', (await pg.evaluate(() => __calls.filter(c => c[0] === 'findSiblingSkus').length)) === 1 && ms < 250, ms);
  await pg.evaluate(() => closeSiblings(true));
  await pg.evaluate(() => locScan('2076252I75002D'));
  await pg.waitForTimeout(100);
  ck('同一款再掃一件：不重複查', (await pg.evaluate(() => __calls.filter(c => c[0] === 'findSiblingSkus').length)) === 1);
  await pg.evaluate(() => sibPrefetchClear_());

  ck('沒有頁面錯誤', errs.length === 0, errs);
  await b.close(); _srv.close();
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n全部通過');
  process.exit(fail ? 1 : 0);
})();
