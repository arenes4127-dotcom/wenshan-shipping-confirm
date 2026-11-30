// 商品條碼板：四種加入方式、同一貨號不重複、張數、列印內容（條碼格式、價格、圖片）、清單存在本機
//
// 用法：node tests/label_ui.js [預覽圖輸出路徑]
const { chromium } = require('playwright');
const path = require('path'), fs = require('fs'), http = require('http');
const _root = path.resolve('.');
const _srv = http.createServer((q, r) => {
  const f = path.join(_root, decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  fs.readFile(f, (e, d) => { if(e){ r.writeHead(404); r.end(); return; }
    r.writeHead(200, {'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'}); r.end(d); });
}).listen(0);
const PREVIEW = process.argv[2] || '';
(async () => {
  const b = await chromium.launch();
  const _PROD = /script\.google\.com|script\.googleusercontent\.com|docs\.google\.com/;
  const errs = [];
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra===undefined?'':JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  const ctx = await b.newContext();
  await ctx.route(_PROD, r => r.abort());
  // 商品圖：給一張本機畫的色塊，不連外網
  await ctx.route(/shopeesz\.com\/file\//, r => {
    const id = r.request().url().split('/file/')[1];
    const color = '#' + (id.replace(/[^0-9a-f]/gi, '') + '6a9fd4').slice(0, 6);
    r.fulfill({contentType: 'image/svg+xml', body:
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="${color}"/>` +
      `<circle cx="100" cy="100" r="60" fill="#fff" opacity=".6"/></svg>`});
  });
  const pg = await ctx.newPage();
  pg.on('pageerror', e => errs.push(String(e)));
  pg.on('dialog', d => d.accept());
  await pg.addInitScript(() => {
    localStorage.setItem('ssz_settings', JSON.stringify({backendUrl:'https://example.invalid/exec', store:'odm_shilin'}));
    if(!sessionStorage.getItem('__lblInit')){ localStorage.removeItem('ssz_label_list'); sessionStorage.setItem('__lblInit', '1'); }
  });
  const url = 'http://127.0.0.1:' + _srv.address().port + '/index.html';
  await pg.goto(url);
  async function setup(){
    await pg.evaluate(() => {
      const INFO = {
        A1: {baseName:'Outdoorbase 舒壓充氣枕', spec:'22949 珊瑚粉', listPrice:'1280', specialPrice:'990', location:'B11-2'},
        A2: {baseName:'Outdoorbase 舒壓充氣枕', spec:'22950 深灰', listPrice:'1280', specialPrice:''},
        A3: {baseName:'Outdoorbase 舒壓充氣枕', spec:'22951 卡其', listPrice:'1280', specialPrice:'1280'},
        B1: {baseName:'Kovea CUBIC 迷你暖爐', spec:'KGH2010', listPrice:'2980', specialPrice:'2680'},
        B2: {baseName:'Kovea CUBIC 迷你暖爐', spec:'KGH2011 黑', listPrice:'2980', specialPrice:''},
        H1: {baseName:'防風頭巾', spec:'A03 黑', listPrice:'450', specialPrice:''},
        H2: {baseName:'防風頭巾', spec:'A04 紅', listPrice:'450', specialPrice:''},
        S1: {baseName:'尾西即食飯-竹筍飯', spec:'FR1008', listPrice:'180', specialPrice:'150'},
      };
      const SIB = {A1:['A1','A2','A3'], B1:['B1','B2']};
      window.__calls = [];
      window.rawApiGet = async () => ({ok:true, orders:{}, staff:[{id:'S06', name:'郭'}], version:'2026-11-30.221'});
      window.rawApiPost = async (action, p) => {
        window.__calls.push({action, p: JSON.parse(JSON.stringify(p || {}))});
        if(action === 'getLabelInfo'){
          const results = {};
          p.skus.forEach(k => { results[k] = INFO[k] ? Object.assign({sku:k}, INFO[k]) : {sku:k, notFound:true}; });
          return {ok:true, results};
        }
        if(action === 'findSiblingSkus'){
          const fam = SIB[p.sku] || [p.sku];
          return {ok:true, sku:p.sku, siblings: fam.filter(k => k !== p.sku).map(k => ({sku:k, baseName: INFO[k].baseName, spec: INFO[k].spec}))};
        }
        if(action === 'searchLocations') return {ok:true, 符合幾筆:2, items:[{sku:'H1', baseName:'防風頭巾', location:'C01-2'}, {sku:'H2', baseName:'防風頭巾', location:'C01-3'}]};
        if(action === 'listLocationContents') return {ok:true, items:[{sku:'S1', baseName:'尾西即食飯-竹筍飯', matched:'A04-3'}, {sku:'H1', baseName:'防風頭巾', matched:'A04-3'}], locations:[{location:'A04-3', count:2}]};
        return {ok:true};
      };
      barcodeMap = {'4901234567894': ['A1'], '04901234567894': ['A1'], '012345678905': ['B1'], '96385074': ['S1'], '9999': ['H2']};
      productImages = {A1:'aa1111', A2:'aa2222', A3:'aa3333', B1:'bb1111', B2:'bb2222', H1:'cc1111', S1:'dd1111'};
      specImages = {A1:'ee0001'};
      window.locZoneInfo = (z) => (z === 'A' ? {code:'A'} : null);
      window.__printed = 0;
      window.print = () => { window.__printed++; };
    });
  }
  await setup();
  await pg.evaluate(() => gotoView('loc'));
  await pg.click('#btnLabelGen');
  await pg.waitForSelector('#lblMask.show');
  const items = () => pg.evaluate(() => lblItems.map(x => x.sku));
  const waitInfo = () => pg.waitForFunction(() => lblItems.every(x => !x.loading), null, {timeout: 3000});

  console.log('\n【掃條碼】國際碼 → 貨號，補上品名、規格、價格');
  await pg.fill('#lblScanInput', '4901234567894'); await pg.press('#lblScanInput', 'Enter');
  await pg.waitForFunction(() => lblItems.length === 1);
  await waitInfo();
  let r = await pg.evaluate(() => lblItems[0]);
  ck('加入 A1', r.sku === 'A1', r);
  ck('品名、規格、定價、特惠價都補上', r.baseName === 'Outdoorbase 舒壓充氣枕' && r.spec === '22949 珊瑚粉' && r.listPrice === '1280' && r.specialPrice === '990', r);
  await pg.fill('#lblScanInput', '04901234567894'); await pg.press('#lblScanInput', 'Enter');
  await pg.waitForTimeout(100);
  ck('同一個商品的另一種寫法：不重複加入', (await items()).length === 1, await items());

  console.log('\n【掃條碼＋同款】勾「連同其他規格」→ 列出同款、預設全勾');
  await pg.check('#lblScanSib');
  await pg.fill('#lblScanInput', '4901234567894'); await pg.press('#lblScanInput', 'Enter');
  await pg.waitForFunction(() => document.querySelectorAll('#lblPick input[data-lbl-pick]').length === 3);
  r = await pg.evaluate(() => Array.from(document.querySelectorAll('#lblPick input[data-lbl-pick]')).map(cb => ({c: cb.checked, d: cb.disabled})));
  ck('三個規格：已在清單的 A1 鎖住，另外兩個預設勾', r[0].d && r[1].c && r[2].c, r);
  await pg.click('#lblPickAdd');
  await waitInfo();
  ck('A2、A3 加進來了', (await items()).join(',') === 'A1,A2,A3', await items());
  await pg.uncheck('#lblScanSib');

  console.log('\n【同款不同規格】可以一組一組加');
  await pg.click('[data-lbl-tab="sib"]');
  await pg.fill('#lblSibInput', '012345678905'); await pg.press('#lblSibInput', 'Enter');
  await pg.waitForFunction(() => document.querySelectorAll('#lblPick input[data-lbl-pick]').length === 2);
  await pg.click('#lblPickAdd');
  await waitInfo();
  ck('第二組 B1、B2 加入', (await items()).join(',') === 'A1,A2,A3,B1,B2', await items());

  console.log('\n【搜尋】模糊搜尋，預設不勾、自己挑');
  await pg.click('[data-lbl-tab="search"]');
  await pg.fill('#lblSearchInput', '＊頭巾＊'); await pg.press('#lblSearchInput', 'Enter');
  await pg.waitForFunction(() => document.querySelectorAll('#lblPick input[data-lbl-pick]').length === 2);
  r = await pg.evaluate(() => window.__calls.filter(c => c.action === 'searchLocations').pop().p.q);
  ck('全形＊轉成半形送出', r === '*頭巾*', r);
  ck('預設一個都不勾', await pg.evaluate(() => Array.from(document.querySelectorAll('#lblPick input[data-lbl-pick]')).every(cb => !cb.checked)));
  await pg.click('#lblPickAdd');
  ck('沒勾就按加入：不加', (await items()).length === 5);
  await pg.click('#lblPickAll');
  await pg.click('#lblPickAdd');
  await waitInfo();
  ck('全選後加入 H1、H2', (await items()).join(',') === 'A1,A2,A3,B1,B2,H1,H2', await items());

  console.log('\n【指定儲位】打 A04-3 → 查那一格的商品，預設全勾');
  await pg.click('[data-lbl-tab="loc"]');
  await pg.fill('#lblLocInput', 'a04-3'); await pg.press('#lblLocInput', 'Enter');
  await pg.waitForFunction(() => document.querySelectorAll('#lblPick input[data-lbl-pick]').length === 2);
  r = await pg.evaluate(() => window.__calls.filter(c => c.action === 'listLocationContents').pop().p);
  ck('查詢條件是 A 區第 4 格第 3 層', r.zone === 'A' && r.slot === '4' && r.level === '3', r);
  await pg.click('#lblPickAdd');
  await waitInfo();
  ck('S1 加入（H1 已在清單不重複）', (await items()).join(',') === 'A1,A2,A3,B1,B2,H1,H2,S1', await items());

  console.log('\n【張數、移除】');
  await pg.fill('[data-lbl-qty="0"]', '3'); await pg.dispatchEvent('[data-lbl-qty="0"]', 'change');
  await pg.click('[data-lbl-del="6"]');   // 移除 H2
  r = await pg.evaluate(() => ({skus: lblItems.map(x => x.sku), q: lblItems[0].qty, stat: document.getElementById('lblStat').textContent}));
  ck('A1 印 3 張、H2 移除', r.q === 3 && r.skus.indexOf('H2') < 0, r);
  ck('統計：7 種、共 9 張', r.stat.indexOf('7 種、共 9 張') >= 0, r.stat);
  r = await pg.evaluate(() => { const row = document.querySelector('#lblList .lbl-row'); return {sku: row.querySelector('.sku').textContent, spec: row.querySelector('.spec').textContent, loc: (row.querySelector('.loc')||{}).textContent}; });
  ck('清單第一行：貨號＋規格，第二行有儲位', r.sku === 'A1' && r.spec === '22949 珊瑚粉' && r.loc === '📍 B11-2', r);

  console.log('\n【條碼選擇】國際碼優先、沒有就印貨號');
  r = await pg.evaluate(() => ({A1: lblBarcodeFor('A1'), B1: lblBarcodeFor('B1'), S1: lblBarcodeFor('S1'), H1: lblBarcodeFor('H1'), A2: lblBarcodeFor('A2')}));
  ck('A1：13 碼 EAN-13（不選補 0 的 14 碼）', r.A1.code === '4901234567894' && r.A1.format === 'EAN13', r.A1);
  ck('B1：12 碼 UPC-A', r.B1.code === '012345678905' && r.B1.format === 'UPC', r.B1);
  ck('S1：8 碼 EAN-8', r.S1.code === '96385074' && r.S1.format === 'EAN8', r.S1);
  ck('A2：沒有國際碼 → 印貨號（Code 128）', r.A2.code === 'A2' && r.A2.format === 'CODE128' && r.A2.isSku, r.A2);

  console.log('\n【列印】');
  await pg.selectOption('#lblStart', '2');
  await pg.click('#lblPrintBtn');
  await pg.waitForFunction(() => window.__printed === 1, null, {timeout: 12000});
  r = await pg.evaluate(() => {
    const a = document.getElementById('lblPrintArea');
    const cells = Array.from(a.querySelectorAll('.lb-cell'));
    const full = cells.filter(c => c.children.length);
    const a1 = full[0];
    return {sheets: a.querySelectorAll('.lb-sheet').length, cells: cells.length, full: full.length,
      firstEmpty: cells[0].children.length === 0,
      a1price: a1.querySelector('.lb-price').textContent, a1img: a1.querySelector('img').getAttribute('src'),
      a1code: a1.querySelector('.lb-code').textContent, a1bars: a1.querySelectorAll('.lb-bar svg rect').length,
      a1loc: (a1.querySelector('.lb-loc') || {}).textContent, s1loc: (full.find(c => c.querySelector('.lb-sku').textContent === 'S1').querySelector('.lb-loc') || {}).textContent,
      a2loc: !!full[3].querySelector('.lb-loc'),
      a2price: full[3].querySelector('.lb-price').textContent, a3price: full[4].querySelector('.lb-price').textContent,
      a2code: full[3].querySelector('.lb-code').textContent,
      h1noimg: !!full.find(c => c.querySelector('.lb-sku').textContent === 'H2'),
      printing: document.body.classList.contains('printing-lbl')};
  });
  ck('大尺寸 10 格一張：9 張＋前面空 1 格 → 1 張紙', r.sheets === 1 && r.cells === 10 && r.full === 9, r);
  ck('從第 2 格開始：第 1 格空著', r.firstEmpty);
  ck('A1 有特惠：印 $990、小字原價 $1,280', r.a1price === '$990原價 $1,280', r.a1price);
  ck('A1 用規格圖（原圖，不是縮圖）', /ee0001$/.test(r.a1img), r.a1img);
  ck('A1 條碼有畫出來、數字印在下面', r.a1code === '4901234567894' && r.a1bars > 20, r);
  ck('A2 沒特惠：印定價 $1,280', r.a2price === '$1,280', r.a2price);
  ck('印儲位：A1 用後端查到的 B11-2、S1 用指定儲位查到的 A04-3', r.a1loc === 'B11-2' && r.s1loc === 'A04-3', r);
  ck('沒有儲位的不印空框', r.a2loc === false, r.a2loc);
  ck('A3 特惠價跟定價一樣：當成沒特惠', r.a3price === '$1,280', r.a3price);
  ck('A2 條碼印貨號', r.a2code === 'A2', r.a2code);
  ck('移除的 H2 沒印', !r.h1noimg);
  ck('列印期間只顯示列印區', r.printing);

  await pg.selectOption('#lblPrice', 'list');
  await pg.selectOption('#lblSize', 'S');
  await pg.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  ck('印完清掉列印區', await pg.evaluate(() => !document.body.classList.contains('printing-lbl') && document.getElementById('lblPrintArea').innerHTML === ''));
  r = await pg.evaluate(() => { const h = lblBuildSheets(lblItems, 'S', 1, 'list', true); const d = document.createElement('div'); d.innerHTML = h;
    return {sheets: d.querySelectorAll('.lb-sheet.S').length, cells: d.querySelectorAll('.lb-cell').length, price: d.querySelector('.lb-price').textContent, cut: d.querySelectorAll('.lb-cell.cut').length}; });
  ck('小尺寸 21 格一張；只印定價', r.sheets === 1 && r.cells === 21 && r.price === '$1,280' && r.cut === 9, r);
  ck('「從第幾格」選單跟著尺寸變成 21 格', await pg.evaluate(() => document.getElementById('lblStart').options.length === 21));

  console.log('\n【重新整理】清單還在');
  await pg.reload();
  await setup();
  r = await pg.evaluate(() => lblItems.map(x => x.sku + ':' + x.qty).join(','));
  ck('7 種、A1 還是 3 張', r === 'A1:3,A2:1,A3:1,B1:1,B2:1,H1:1,S1:1', r);

  if(PREVIEW){
    // 預覽圖：把列印區當成螢幕畫出來（A4 一張的上半部）
    await pg.evaluate(async () => {
      await loadBarcodeLib();
      const a = document.createElement('div'); a.id = 'pv';
      a.innerHTML = lblBuildSheets(lblItems, 'L', 1, 'both', true);
      document.body.innerHTML = ''; document.body.appendChild(a);
      document.body.style.background = '#888'; document.body.style.padding = '10px';
      await Promise.all(Array.from(a.querySelectorAll('img')).map(im => im.complete ? 0 : new Promise(r => { im.onload = im.onerror = r; })));
    });
    await pg.setViewportSize({width: 840, height: 520});
    const el = await pg.$('.lb-sheet');
    await el.screenshot({path: PREVIEW, clip: undefined});
  }

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
