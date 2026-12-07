// 商品條碼板：四種加入方式、同一貨號不重複、不用填張數、條碼預設印貨號、卡片與條碼表兩種樣式、清單存在本機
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
  // 「印好了要從待印清單移除嗎？」預設按取消（留著），要測移除時把 ans.remove 設成 true
  const dialogs = [];
  const ans = {remove: false};
  pg.on('dialog', d => { dialogs.push(d.message());
    if(/待印清單移除/.test(d.message())) ans.remove ? d.accept() : d.dismiss();
    else d.accept(); });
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
      staff = [{id:'S06', name:'郭'}, {id:'S07', name:'蔡'}];
    });
  }
  await setup();
  await pg.evaluate(() => gotoView('loc'));

  console.log('\n【加入人】條碼板也要確認是誰在操作（實際發生：自己帶入的全記成上一個人）');
  await pg.evaluate(() => { setCurrentStaff('S07'); localStorage.removeItem('ssz_op_confirm'); try{ opConfirmedAt = 0; }catch(e){} });
  await pg.click('#btnLabelGen');
  await pg.waitForTimeout(200);
  let g = await pg.evaluate(() => ({op: document.getElementById('opMask').classList.contains('show'), lbl: document.getElementById('lblMask').classList.contains('show')}));
  ck('當天第一次打開條碼板：先跳出「你是誰」確認框', g.op && !g.lbl, g);
  await pg.click('#opGrid [data-op-id="S06"]');
  await pg.waitForSelector('#lblMask.show');
  g = await pg.evaluate(() => ({who: document.getElementById('lblWho').textContent, cur: currentStaffId}));
  ck('選了郭 → 條碼板打開，標題旁顯示「加入人：郭」', g.who === '郭' && g.cur === 'S06', g);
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

  console.log('\n【指定儲位：選單】跟查詢貨架一樣選區／格位／層，可以選全部');
  await pg.evaluate(() => {
    window.locZoneList = () => ({shelf: [{code: 'A'}, {code: 'B'}], text: [{code: '掛衣架'}]});
    window.locZoneInfo = (z) => (z === 'A' || z === 'B' ? {code: z, slots: [1, 2, 3, 4], usedSlots: [4], levels: [1, 2, 3]} : null);
    lblFillLocZones_();
  });
  r = await pg.evaluate(() => ({zones: Array.from(document.getElementById('lblLZone').options).map(o => o.value),
    slot0: document.getElementById('lblLSlot').options[0].textContent, level0: document.getElementById('lblLLevel').options[0].textContent}));
  ck('區選單有貨架區與其他區；格位、層第一個是「全部」', r.zones.join(',') === 'A,B,__t__掛衣架' && r.slot0 === '全部格位' && r.level0 === '全部層', r);
  await pg.selectOption('#lblLZone', 'B');
  await pg.click('#lblLocGo');
  await pg.waitForTimeout(100);
  r = await pg.evaluate(() => window.__calls.filter(c => c.action === 'listLocationContents').pop().p);
  ck('選 B 區、全部格位、全部層 → 查整區', r.zone === 'B' && r.slot === '' && r.level === '', r);
  await pg.fill('#lblLocInput', 'A04-3'); await pg.press('#lblLocInput', 'Enter');
  await pg.waitForTimeout(100);
  r = await pg.evaluate(() => ({q: window.__calls.filter(c => c.action === 'listLocationContents').pop().p,
    z: document.getElementById('lblLZone').value, sl: document.getElementById('lblLSlot').value, lv: document.getElementById('lblLLevel').value}));
  ck('掃／打 A04-3：選單跟著帶到 A 區 4 格 3 層再查', r.z === 'A' && r.sl === '4' && r.lv === '3' && r.q.zone === 'A' && r.q.slot === '4' && r.q.level === '3', r);
  await pg.selectOption('#lblLZone', '__t__掛衣架');
  ck('選其他區域：格位、層藏起來', await pg.evaluate(() => document.getElementById('lblLSlotField').style.display === 'none'));
  await pg.click('#lblLocGo');
  await pg.waitForTimeout(100);
  r = await pg.evaluate(() => window.__calls.filter(c => c.action === 'listLocationContents').pop().p);
  ck('其他區域用文字區查', r.zone === '掛衣架' && r.textZone === true, r);
  await pg.evaluate(() => lblHidePick_());

  console.log('\n【移除】不用填張數：一個規格一張');
  ck('清單沒有張數欄', await pg.evaluate(() => !document.querySelector('#lblList input.qty')));
  await pg.click('[data-lbl-del="6"]');   // 移除 H2
  r = await pg.evaluate(() => ({skus: lblItems.map(x => x.sku), stat: document.getElementById('lblStat').textContent}));
  ck('H2 移除', r.skus.indexOf('H2') < 0, r);
  ck('統計：7 個規格', r.stat.indexOf('7 個規格') >= 0, r.stat);
  r = await pg.evaluate(() => { const row = document.querySelector('#lblList .lbl-row'); return {sku: row.querySelector('.sku').textContent, spec: row.querySelector('.spec').textContent, loc: (row.querySelector('.loc')||{}).textContent}; });
  ck('清單第一行：貨號＋規格，第二行有儲位', r.sku === 'A1' && r.spec === '22949 珊瑚粉' && r.loc === '📍 B11-2', r);

  console.log('\n【條碼內容】預設印貨號；選「國際碼」時國際碼優先、沒有就印貨號');
  ck('預設是印貨號', await pg.evaluate(() => document.getElementById('lblCode').value === 'sku' && lblBarcodeFor('A1', 'sku').code === 'A1'));
  r = await pg.evaluate(() => ({A1: lblBarcodeFor('A1', 'gtin'), B1: lblBarcodeFor('B1', 'gtin'), S1: lblBarcodeFor('S1', 'gtin'), H1: lblBarcodeFor('H1', 'gtin'), A2: lblBarcodeFor('A2', 'gtin')}));
  ck('A1：13 碼 EAN-13（不選補 0 的 14 碼）', r.A1.code === '4901234567894' && r.A1.format === 'EAN13', r.A1);
  ck('B1：12 碼 UPC-A', r.B1.code === '012345678905' && r.B1.format === 'UPC', r.B1);
  ck('S1：8 碼 EAN-8', r.S1.code === '96385074' && r.S1.format === 'EAN8', r.S1);
  ck('A2：沒有國際碼 → 印貨號（Code 128）', r.A2.code === 'A2' && r.A2.format === 'CODE128' && r.A2.isSku, r.A2);
  r = await pg.evaluate(() => { barcodeMap['4712345678904'] = ['B2', 'B9']; const x = lblBarcodeFor('B2', 'gtin'); delete barcodeMap['4712345678904']; return x; });
  ck('國際碼同時對到別的貨號（同款共用）：不用它，改印貨號', r.code === 'B2' && r.isSku, r);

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
      a2loc: !!full[1].querySelector('.lb-loc'),
      a2price: full[1].querySelector('.lb-price').textContent, a3price: full[2].querySelector('.lb-price').textContent,
      a2code: full[1].querySelector('.lb-code').textContent,
      h1noimg: !!full.find(c => c.querySelector('.lb-sku').textContent === 'H2'),
      printing: document.body.classList.contains('printing-lbl')};
  });
  ck('大卡 10 格一張：7 張＋前面空 1 格 → 1 張紙', r.sheets === 1 && r.cells === 10 && r.full === 7, r);
  ck('從第 2 格開始：第 1 格空著', r.firstEmpty);
  ck('A1 有特惠：印 $990、小字原價 $1,280', r.a1price === '$990原價 $1,280', r.a1price);
  ck('A1 用規格圖（原圖，不是縮圖）', /ee0001$/.test(r.a1img), r.a1img);
  ck('A1 條碼印貨號（預設）、有畫出來、數字印在下面', r.a1code === 'A1' && r.a1bars > 10, r);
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
  r = await pg.evaluate(() => { const h = lblBuildSheets(lblItems, 'S', 1, 'list', true, 'gtin'); const d = document.createElement('div'); d.innerHTML = h;
    return {sheets: d.querySelectorAll('.lb-sheet.S').length, cells: d.querySelectorAll('.lb-cell').length, price: d.querySelector('.lb-price').textContent,
      cut: d.querySelectorAll('.lb-cell.cut').length, code: d.querySelector('.lb-code').textContent}; });
  ck('小卡 21 格一張；只印定價；國際碼模式印 EAN', r.sheets === 1 && r.cells === 21 && r.price === '$1,280' && r.cut === 7 && r.code === '4901234567894', r);
  ck('「從第幾格」選單跟著尺寸變成 21 格', await pg.evaluate(() => document.getElementById('lblStart').options.length === 21));
  await pg.selectOption('#lblSize', 'X');
  ck('迷你卡：「從第幾格」變成 30 格', await pg.evaluate(() => document.getElementById('lblStart').options.length === 30));
  r = await pg.evaluate(() => { const items = []; for(let i = 0; i < 31; i++) items.push({sku: 'M' + i, baseName: '迷你測試', spec: '規' + i, listPrice: '100'});
    const d = document.createElement('div'); d.innerHTML = lblBuildSheets(items, 'X', 1, 'list', true, 'sku');
    return {sheets: d.querySelectorAll('.lb-sheet.X').length, cells: d.querySelectorAll('.lb-cell').length, bars: d.querySelectorAll('.lb-cell svg').length}; });
  ck('迷你卡 30 格一張：31 個 → 2 張', r.sheets === 2 && r.cells === 60 && r.bars === 31, r);
  await pg.selectOption('#lblSize', 'S');

  console.log('\n【條碼表】同款排一起、一列一個規格');
  await pg.selectOption('#lblSize', 'T');
  ck('條碼表不顯示「從第幾格」「裁切線」', await pg.evaluate(() => document.getElementById('lblStartField').style.display === 'none' && document.getElementById('lblCutField').style.display === 'none'));
  r = await pg.evaluate(() => { const d = document.createElement('div'); d.innerHTML = lblBuildSheets(lblItems, 'T', 1, 'both', false, 'sku');
    return {groups: Array.from(d.querySelectorAll('.lt-g td')).map(t => t.textContent),
      rows: Array.from(d.querySelectorAll('.lt-r')).map(tr => tr.querySelector('.lt-sku').textContent),
      head: d.querySelector('thead th').textContent, bars: d.querySelectorAll('.lt-r svg').length,
      a1: d.querySelector('.lt-r .lt-meta').textContent, a1spec: d.querySelector('.lt-r .lt-spec').textContent}; });
  ck('分組：同款（同主品名）排在一起', r.groups.length === 4 && r.groups[0].indexOf('Outdoorbase 舒壓充氣枕') === 0 && r.groups[0].indexOf('3 個規格') > 0, r.groups);
  ck('7 列、每列都有條碼', r.rows.length === 7 && r.bars === 7, r);
  ck('每頁表頭寫日期、規格數、條碼內容', /共 7 個規格/.test(r.head) && /條碼＝貨號/.test(r.head), r.head);
  ck('A1 那列：規格、價格、儲位', r.a1spec === '22949 珊瑚粉' && r.a1.indexOf('$990') === 0 && r.a1.indexOf('B11-2') > 0, r);
  await pg.click('#lblPrintBtn');
  await pg.waitForFunction(() => window.__printed === 2, null, {timeout: 12000});
  r = await pg.evaluate(() => ({page: (document.getElementById('lblPageStyle') || {}).textContent, table: !!document.querySelector('#lblPrintArea table.lt')}));
  ck('條碼表用一般 A4（留 10mm 邊）', r.table && /margin:10mm/.test(r.page), r);
  r = await pg.evaluate(() => { const d = document.createElement('div'); d.innerHTML = lblBuildSheets(lblItems, 'T2', 1, 'both', false, 'sku');
    return {groups: d.querySelectorAll('.lt2-g').length, cells: d.querySelectorAll('.lt2-cell').length, bars: d.querySelectorAll('.lt2-cell svg').length,
      grids: d.querySelectorAll('.lt2-grid').length, first: d.querySelector('.lt2-cell .lt2-line b').textContent,
      code: d.querySelector('.lt2-cell .lt2-sub .k').textContent, loc: (d.querySelector('.lt2-cell .lt2-imgcol .lb-loc') || {}).textContent,
      head: d.querySelector('.lt2-head').textContent, mix: d.querySelectorAll('.lt2-mix').length,
      mixFirst: (d.querySelector('.lt2-mix .lt2-line b') || {}).textContent}; });
  ck('條碼表（精簡）：同款一組、兩欄、每格一個條碼；單一規格的併成一格', r.groups === 3 && r.grids === 3 && r.mix === 1 && r.cells === 7 && r.bars === 7, r);
  ck('併在一起的單一規格格子印「品名 規格」', r.mixFirst === '防風頭巾 A03 黑', r.mixFirst);
  ck('精簡格：規格、條碼下面印貨號、儲位', r.first === '22949 珊瑚粉' && r.code === 'A1' && r.loc === 'B11-2', r);
  ck('精簡表頭寫規格數', /共 7 個規格/.test(r.head), r.head);
  await pg.evaluate(() => window.dispatchEvent(new Event('afterprint')));

  console.log('\n【QR 碼／不印價格】印表機解析度不夠時多印 QR');
  await pg.evaluate(() => loadQrLib());
  r = await pg.evaluate(() => {
    const out = {};
    ['L', 'S', 'X', 'T', 'T2'].forEach(size => ['bar', 'both', 'qr'].forEach(sym => {
      const d = document.createElement('div'); d.innerHTML = lblBuildSheets(lblItems, size, 1, 'none', false, 'sku', sym);
      out[size + '_' + sym] = {qr: d.querySelectorAll('svg.lb-qr').length, bar: d.querySelectorAll('svg[data-code]').length, dollar: d.textContent.indexOf('$') >= 0,
        qrText: (d.querySelector('svg.lb-qr') || {getAttribute: () => ''}).getAttribute('data-qr')};
    }));
    return out;
  });
  ck('五種樣式：條碼／條碼＋QR／只印 QR 的數量都對', Object.keys(r).every(k => {
    const sym = k.split('_')[1], x = r[k];
    return sym === 'bar' ? (x.qr === 0 && x.bar === 7) : sym === 'both' ? (x.qr === 7 && x.bar === 7) : (x.qr === 7 && x.bar === 0);
  }), r);
  ck('QR 內容跟條碼一樣（貨號）', r.L_both.qrText === 'A1' && r.T2_qr.qrText === 'A1', r.L_both);
  ck('不印價格：五種樣式都沒有 $', Object.keys(r).every(k => !r[k].dollar), r);
  const prevPrice = await pg.evaluate(() => document.getElementById('lblPrice').value);
  await pg.selectOption('#lblSym', 'both'); await pg.selectOption('#lblPrice', 'none');
  ck('選項記住：碼的種類、不印價格', await pg.evaluate(() => { const o = JSON.parse(localStorage.getItem('ssz_label_opts')); return o.sym === 'both' && o.price === 'none'; }));
  await pg.selectOption('#lblSym', 'bar'); await pg.selectOption('#lblPrice', prevPrice);

  console.log('\n【多儲位】一格一行、全部印出來');
  r = await pg.evaluate(() => {
    const its = [{sku: 'A1', baseName: '頭巾', spec: '落日', listPrice: '180', location: 'C06-2上、C06-3下、D01-1'}];
    const out = {};
    ['L', 'S', 'X', 'H', 'T', 'T2'].forEach(size => ['bar', 'both'].forEach(sym => {
      const d = document.createElement('div'); d.innerHTML = lblBuildSheets(its, size, 1, 'list', false, 'sku', sym);
      out[size + '_' + sym] = Array.from(d.querySelectorAll('.lb-loc, .lt-locs .loc')).map(e => e.textContent).join('|');
    }));
    return out;
  });
  ck('六種樣式（含熱感）都拆成三格、一個都不少，照揀貨順序（層數最低的 D01-1 在前）', Object.keys(r).every(k => r[k] === 'D01-1|C06-2上|C06-3下'), r);

  console.log('\n【品名價格要是新的】之前查不到的、太久沒查的，印之前重查');
  r = await pg.evaluate(async () => {
    const keep = lblItems; const calls0 = window.__calls.length;
    lblItems = [{sku: 'A2', baseName: '', spec: '', notFound: true, infoDone: true, infoAt: Date.now() - 5 * 60 * 1000},
                {sku: 'A3', baseName: '舊品名', spec: '', listPrice: '999', infoDone: true, infoAt: Date.now() - 11 * 60 * 1000},
                {sku: 'B1', baseName: 'Kovea CUBIC 迷你暖爐', spec: 'KGH2010', listPrice: '2980', infoDone: true, infoAt: Date.now()}];
    await lblFillInfo_();
    const asked = window.__calls.slice(calls0).filter(c => c.action === 'getLabelInfo').map(c => c.p.skus.join(','));
    const res = {asked, a2: lblItems[0].baseName, a2nf: lblItems[0].notFound, a3: lblItems[1].listPrice};
    lblItems = keep; lblSave_();
    return res;
  });
  ck('上次查不到的 A2、超過 10 分鐘的 A3 重查；剛查過的 B1 不重查', r.asked.join(';') === 'A2,A3', r);
  ck('A2 這次查到品名、A3 價格更新成現在的', r.a2 === 'Outdoorbase 舒壓充氣枕' && r.a2nf === false && r.a3 === '1280', r);

  console.log('\n【熱感標籤機 10×10cm】一張一個商品');
  await pg.selectOption('#lblSize', 'H');
  g = await pg.evaluate(() => ({start: document.getElementById('lblStartField').style.display, cut: document.getElementById('lblCutField').style.display}));
  ck('熱感：不顯示「從第幾格」「裁切線」', g.start === 'none' && g.cut === 'none', g);
  r = await pg.evaluate(() => { const d = document.createElement('div'); d.innerHTML = lblBuildSheets(lblItems, 'H', 5, 'both', false, 'sku', 'both');
    return {sheets: d.querySelectorAll('.lb-sheet.H').length, cells: d.querySelectorAll('.lb-cell.th').length, qr: d.querySelectorAll('svg.lb-qr').length,
      bars: d.querySelectorAll('svg[data-code]').length, name: d.querySelector('.th-name').textContent, price: d.querySelector('.lb-price').textContent}; });
  ck('7 個 → 7 張 10×10（「從第幾格」不影響）、每張條碼＋QR', r.sheets === 7 && r.cells === 7 && r.qr === 7 && r.bars === 7, r);
  ck('熱感：品名、價格', r.name === 'Outdoorbase 舒壓充氣枕' && r.price.indexOf('$990') === 0, r);
  await pg.click('#lblPrintBtn');
  await pg.waitForFunction(() => /100mm 100mm/.test((document.getElementById('lblPageStyle') || {}).textContent || ''), null, {timeout: 12000});
  ck('熱感列印：頁面大小 100mm×100mm、邊界 0', true);
  await pg.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await pg.selectOption('#lblSize', 'T2');

  console.log('\n【整理箱／分類袋標示】規格拆款號、大字、款號 QR');
  r = await pg.evaluate(() => [lblSpecParse_('26-2A3601A-05 落日'), lblSpecParse_('21-2T2026-A 黑色'), lblSpecParse_('Q2008-D 灰'), lblSpecParse_('KGH2010')]);
  ck('規格拆解：26-2A3601A-05 落日 → 26／2A3601A／05／落日；21-2T2026-A → 21／2T2026／A；Q2008-D → Q2008／D；沒有「-」整段當款號',
    r[0].prefix === '26' && r[0].model === '2A3601A' && r[0].variant === '05' && r[0].color === '落日' && r[1].prefix === '21' && r[1].model === '2T2026' && r[1].variant === 'A' &&
    r[2].model === 'Q2008' && r[2].variant === 'D' && r[3].model === 'KGH2010' && r[3].variant === '', r);
  r = await pg.evaluate(async () => {
    await loadQrLib();
    const its = [{sku: 'Q1', baseName: '針織帽 黑色', spec: '26-Q2008-D 黑色', location: 'K02-1'}, {sku: 'Q2', baseName: '針織帽 灰色', spec: '26-Q2008-E 灰色', location: 'K02-1、K02-2'},
      {sku: 'S1', baseName: '襪子 米白', spec: '21-61001-D 藏青', location: ''}];
    const n = sz => { const d = document.createElement('div'); d.innerHTML = lblBuildSheets(its, sz, 1, 'list', false, 'sku', 'bar'); return d; };
    const bx = n('BX'), bg = n('BG'), hb = n('HB'), hb1 = n('HB1');
    return {bx: bx.querySelectorAll('.lb-sheet.BX').length, bxModel: bx.querySelector('.bx-model').textContent, bxVar: bx.querySelector('.bx-var').textContent,
      bxImg: bx.querySelectorAll('img').length, bxQr: bx.querySelector('svg.lb-qr').getAttribute('data-qr'),
      bg: bg.querySelectorAll('.lb-sheet.BG').length, bgRows: Array.from(bg.querySelectorAll('.lb-sheet.BG')[0].querySelectorAll('.bgc b')).map(e => e.textContent),
      bgLoc: Array.from(bg.querySelectorAll('.lb-sheet.BG')[0].querySelectorAll('.bg-locs span')).map(e => e.textContent).join('|'),
      big: (() => { const L = []; for(let i = 1; i <= 42; i++) L.push({sku: 'Z' + i, baseName: '頭巾 色' + i, spec: '26-2A3601A-' + String(i).padStart(2, '0') + ' 色' + i, location: i < 20 ? 'C06-2上、C05-4' : 'C06-2上、C06-4'});
        const d = document.createElement('div'); d.innerHTML = lblBuildSheets(L, 'BG', 1, 'list', false, 'sku', 'bar');
        return {sheets: d.querySelectorAll('.lb-sheet.BG').length, cells: d.querySelectorAll('.bgc').length, locs: Array.from(d.querySelectorAll('.lb-sheet.BG')[0].querySelectorAll('.bg-locs span')).map(e => e.textContent).join('|'),
          name: d.querySelector('.bg-name').textContent}; })(),
      // 現場：2076262A3601A01 查無品名規格，原本自己多印一張空白的；要併進同一款、依變體排序
      orphan: (() => { const L = [{sku: '2076262A3601A01', baseName: '', spec: '', location: ''}];
        [19, 25, 20].forEach(function(i){ L.push({sku: '2076262A3601A' + i, baseName: '冰絲魔術頭巾 色' + i, spec: '26-2A3601A-' + i + ' 色' + i, location: 'C06-4'}); });
        L.push({sku: 'ZZZ999', baseName: '', spec: '', location: ''});   // 對不到任何一款的，照舊自己一張
        L.push({sku: '2076262A3601A11', baseName: '冰絲魔術頭巾 黛藍星空', spec: '', location: 'C06-2上'});   // 有品名（儲位表補的）、沒規格
        L.push({sku: '2076262A3601A20', baseName: '冰絲魔術頭巾 灰色', spec: '', location: 'C06-2上'});      // 同貨號重複、這筆沒規格 → 只印一次
        const d = document.createElement('div'); d.innerHTML = lblBuildSheets(L, 'BG', 1, 'list', false, 'sku', 'bar');
        const first = d.querySelectorAll('.lb-sheet.BG')[0];
        return {sheets: d.querySelectorAll('.lb-sheet.BG').length, rows: Array.from(first.querySelectorAll('.bgc b')).map(e => e.textContent).join(','),
          cells: Array.from(first.querySelectorAll('.bgc')).map(e => e.textContent).join('|'),
          name: first.querySelector('.bg-name').textContent, model: first.querySelector('.bg-model').textContent, prefix: (first.querySelector('.bg-prefix') || {}).textContent}; })(),
      // 現場：顏色四個字（黃昏大地、深林之木）的規格原本被當成不同款、丟進「其他商品」，品名＋規格被截成「…」
      t2: (() => { const C = ['黃昏大地', '深林之木', '黑色', '千禧年之戀'];
        const L = C.map((c, i) => ({sku: '2076262A3601A0' + (i + 2), baseName: '冰絲魔術頭巾 ' + c, spec: '26-2A3601A-0' + (i + 2) + ' ' + c, location: 'C06-2上', listPrice: '180', specialPrice: '114'}));
        L.push({sku: 'MB1', baseName: 'mont-bell Pear Skin Cotton T Cliff懸崖鷹短袖T恤 牙白/XS', spec: '2104823-Cliff 懸崖鷹 牙白 XS', location: 'A01-1', listPrice: '1280', specialPrice: ''});
        const d = document.createElement('div'); d.style.width = '190mm'; document.body.appendChild(d);
        d.innerHTML = lblBuildSheets(L, 'T2', 1, 'both', false, 'sku', 'bar');
        const bs = Array.from(d.querySelectorAll('.lt2-line b'));
        const out = {groups: Array.from(d.querySelectorAll('.lt2-g')).map(e => e.firstChild.textContent), labels: bs.map(b => b.textContent),
          clipped: bs.filter(b => b.scrollWidth > b.clientWidth + 1 || getComputedStyle(b).textOverflow === 'ellipsis').length,
          overflow: Array.from(d.querySelectorAll('.lt2-main')).filter(m => m.scrollHeight > m.clientHeight + 1).length};
        d.remove(); return out; })(),
      hb: hb.querySelectorAll('.lb-sheet.HB').length, hbHalves: hb.querySelectorAll('.hb').length, hbMv: Array.from(hb.querySelectorAll('.hb-mv')).map(e => e.textContent),
      hbVc: Array.from(hb.querySelectorAll('.hb-color')).map(e => e.textContent), hbPre: (hb.querySelector('.hb-prefix') || {}).textContent,
      bxPre: (bx.querySelector('.bx-prefix') || {}).textContent,
      hbBar: hb.querySelector('.hb-bar svg').getAttribute('data-code'), hb1: hb1.querySelectorAll('.lb-sheet.HB1').length,
      thImg: (() => { const d = document.createElement('div'); d.innerHTML = lblBuildSheets(its, 'H', 1, 'list', false, 'sku', 'both'); return d.querySelectorAll('img').length; })()};
  });
  ck('整理箱（一規格一張）：3 張；26／Q2008／D 黑色 三行；不印圖、QR＝款號', r.bx === 3 && r.bxPre === '26' && r.bxModel === 'Q2008' && r.bxVar === 'D黑色' && r.bxImg === 0 && r.bxQr === 'STY:Q2008', r);
  ck('整理箱（同款多色）：Q2008 一張列 D、E，另一款一張；整款儲位合併只印一次', r.bg === 2 && r.bgRows.join(',') === 'D,E' && r.bgLoc === 'K02-1|K02-2', r);
  ck('42 個變體：兩張就印完、儲位合併成 C06-2上／C05-4／C06-4、品名不帶顏色', r.big.sheets === 2 && r.big.cells === 42 && r.big.locs === 'C06-2上|C05-4|C06-4' && r.big.name === '頭巾', r.big);
  ck('查無規格的 A01／A11 併進同款（不再多一張）、同貨號只印一次（留有規格那筆）、照變體排序、組名用有品名的', r.orphan.sheets === 2 && r.orphan.rows === '01,11,19,20,25' &&
    r.orphan.cells.indexOf('11黛藍星空') >= 0 && r.orphan.cells.indexOf('20色20') >= 0 &&
    r.orphan.name === '冰絲魔術頭巾' && r.orphan.model === '2A3601A' && r.orphan.prefix === '26', r.orphan);
  ck('條碼表（精簡）：四個字的顏色也歸同一款、不進「其他商品」', r.t2.groups.join('|') === '冰絲魔術頭巾|其他商品' && r.t2.labels.slice(0, 4).join('|') === '26-2A3601A-02 黃昏大地|26-2A3601A-03 深林之木|26-2A3601A-04 黑色|26-2A3601A-05 千禧年之戀', r.t2);
  ck('條碼表（精簡）：規格名稱完整顯示（不截斷、長的換行也不超出格子）', r.t2.clipped === 0 && r.t2.overflow === 0 && r.t2.labels[4].indexOf('牙白 XS') > 0, r.t2);
  const rL = await pg.evaluate(async () => {
    await loadQrLib(); await loadBarcodeLib();
    const its = [{sku: '2076262A3601A05', baseName: '冰絲魔術頭巾 落日餘暉', spec: '26-2A3601A-05 落日餘暉', location: 'C06-2上、C05-4', listPrice: '180', specialPrice: '120'},
      {sku: '3076213P65701A', baseName: '青森好物 挪車電話牌 臨時停車牌 臨停電話牌', spec: '胡桃木紳士灰單號款', location: 'A01-1', listPrice: '199', specialPrice: ''}];
    const mount = html => { const d = document.createElement('div'); d.innerHTML = html; document.body.appendChild(d); return d; };
    const hl = mount(lblBuildSheets(its, 'HL', 1, 'both', false, 'sku', 'both'));
    const bxl = mount(lblBuildSheets(its, 'BXL', 1, 'list', false, 'sku', 'bar'));
    const fits = (d, sel) => Array.from(d.querySelectorAll(sel)).every(c => c.scrollHeight <= c.clientHeight + 1 && c.scrollWidth <= c.clientWidth + 1);
    const out = {hl: hl.querySelectorAll('.lb-sheet.HL').length, hlFit: fits(hl, '.lb-cell.hl'),
      hlVc: hl.querySelector('.hl-vc').textContent, hlModel: hl.querySelector('.hl-model').textContent, hlFree: hl.querySelectorAll('.hl-free').length,
      hlPrice: hl.querySelector('.lb-price').textContent, hlPricePt: parseFloat(getComputedStyle(hl.querySelector('.hl .lb-price')).fontSize),
      hlBar: hl.querySelectorAll('.hl-bot .lb-bar svg').length, hlQr: hl.querySelectorAll('.hl-bot svg.lb-qr').length,
      bxl: bxl.querySelectorAll('.lb-sheet.BXL').length, bxlFit: fits(bxl, '.bxl'),
      bxlModel: bxl.querySelector('.bxl-model').textContent, bxlVc: bxl.querySelector('.bxl-vc').textContent,
      bxlScale: getComputedStyle(bxl.querySelector('.bxl-model')).transform, bxlQr: bxl.querySelector('svg.lb-qr').getAttribute('data-qr'),
      page: [LBL_PAGE_MM.HL.join('x'), LBL_PAGE_MM.BXL.join('x')].join(','), thumbs: !!(LBL_STYLE_THUMBS.HL && LBL_STYLE_THUMBS.BXL)};
    hl.remove(); bxl.remove();
    const sel = document.getElementById('lblSize');
    sel.value = 'BXL'; sel.dispatchEvent(new Event('change'));
    out.bxlHidesPrice = document.getElementById('lblPrice').closest('label').style.display === 'none';
    sel.value = 'HL'; sel.dispatchEvent(new Event('change'));
    out.hlShowsPrice = document.getElementById('lblPrice').closest('label').style.display !== 'none';
    out.styleBtns = Array.from(document.querySelectorAll('#lblStyles [data-lbl-style]')).map(b => b.getAttribute('data-lbl-style')).filter(v => v === 'HL' || v === 'BXL').join(',');
    return out;
  });
  ck('熱感大字版（HL）：一張一個、10×10、規格拆成款號＋「05 落日餘暉」、拆不開的整段放大、價格 38pt、條碼＋QR、不超出', rL.hl === 2 && rL.hlFit && rL.hlModel === '262A3601A' &&
    rL.hlVc === '05落日餘暉' && rL.hlFree === 1 && rL.hlPrice.indexOf('$120') === 0 && Math.round(rL.hlPricePt * 0.75) === 38 && rL.hlBar === 2 && rL.hlQr === 2 && rL.page.indexOf('100x100') === 0, rL);
  ck('整理箱大字版（BXL）：款號拉高 1.4 倍、變體＋顏色一行、款號 QR、不超出', rL.bxl === 2 && rL.bxlFit && rL.bxlModel === '2A3601A' && rL.bxlVc === '05落日餘暉' &&
    /matrix\(1, 0, 0, 1\.4/.test(rL.bxlScale) && rL.bxlQr === 'STY:2A3601A' && rL.page === '100x100,100x100', rL);
  ck('樣式選單有兩個大字版縮圖；整理箱大字版藏價格選項、熱感大字版保留', rL.thumbs && rL.styleBtns === 'HL,BXL' && rL.bxlHidesPrice && rL.hlShowsPrice, rL);
  const rG = await pg.evaluate(async () => {
    await loadQrLib();
    const COL = ['藏青色', '灰色', '黑色', '軍綠色', '紅色', '大好河山', '高山夕陽', '海上日出', '黃山雲海', '激流冰川', '金沙星光', '藍色冰川', '綠色極光', '秋日森林', '日照雪山', '沙漠雪山', '千禧年之戀', '雲杉湖面', '雲霧雪山', '張家界山水', '珠峰冰川', '荒原紅星'];
    const mk = (n, letters) => { const L = []; for(let i = 0; i < n; i++){ const v = letters ? String.fromCharCode(65 + i) : String(i + 1).padStart(2, '0'); const c = COL[i % COL.length];
      L.push({sku: '2076262A3601A' + v, baseName: '冰絲魔術頭巾 ' + c, spec: '26-2A3601A-' + v + ' ' + c, location: 'C06-2上、C06-4、C06-5、C06-6、C06-7、C06-8、C06-9'}); } return L; };
    const run = (L, size) => { const d = document.createElement('div'); d.innerHTML = lblBuildSheets(L, size, 1, 'list', false, 'sku', 'bar'); document.body.appendChild(d);
      const sheets = Array.from(d.querySelectorAll('.lb-sheet.' + size));
      const box = size === 'BGL' ? '.bgl' : '.bg', cellSel = size === 'BGL' ? '.bglc' : '.bgc';
      const out = {pages: sheets.length, per: sheets.map(x => x.querySelectorAll(cellSel).length).join('/'),
        fit: Array.from(d.querySelectorAll(box)).every(c => c.scrollHeight <= c.clientHeight + 1),
        clip: Array.from(d.querySelectorAll(cellSel)).filter(x => x.scrollWidth > x.clientWidth + 1 || x.scrollHeight > x.clientHeight + 1 || Array.from(x.children).some(ch => ch.scrollWidth > ch.clientWidth + 1)).length,
        vPt: size === 'BGL' && d.querySelector('.bglc b') ? Math.round(parseFloat(getComputedStyle(d.querySelector('.bglc b')).fontSize) * 0.75) : 0};
      d.remove(); return out; };
    const per = document.getElementById('lblPer');
    per.value = '';
    const auto = {n3: run(mk(3, true), 'BGL'), n26: run(mk(26), 'BGL'), n42: run(mk(42), 'BGL')};
    per.value = '9';
    const fixed = {bgl: run(mk(26), 'BGL'), bg: run(mk(26), 'BG')};
    per.value = '';
    const sel = document.getElementById('lblSize'), vis = {};
    ['BG', 'BGL', 'BX', 'H', 'L'].forEach(function(sz){ sel.value = sz; sel.dispatchEvent(new Event('change')); vis[sz] = document.getElementById('lblPerField').style.display !== 'none'; });
    return {auto, fixed, vis, thumb: !!LBL_STYLE_THUMBS.BGL};
  });
  ck('同款多色大字版：3 個變體一張、字放很大（7 個儲位佔兩行時也 ≥30pt）', rG.auto.n3.pages === 1 && rG.auto.n3.vPt >= 30 && rG.auto.n3.fit && !rG.auto.n3.clip, rG.auto.n3);
  ck('同款多色大字版：26 個變體兩張印完（13／13），長顏色（千禧年之戀、張家界山水）也不超出', rG.auto.n26.pages === 2 && rG.auto.n26.per === '13/13' && rG.auto.n26.fit && !rG.auto.n26.clip, rG.auto.n26);
  ck('同款多色大字版：42 個也不超出、最多分到字還看得清楚（≥12pt）', rG.auto.n42.fit && !rG.auto.n42.clip && rG.auto.n42.vPt >= 12, rG.auto.n42);
  ck('每張幾個規格選 9：26 個 → 9／9／8（大字版、一般版都照選的）', rG.fixed.bgl.per === '9/9/8' && rG.fixed.bg.per === '9/9/8' && rG.fixed.bgl.fit && !rG.fixed.bgl.clip, rG.fixed);
  ck('「每張幾個規格」只在同款多色（一般、大字）出現；有縮圖', rG.vis.BG && rG.vis.BGL && !rG.vis.BX && !rG.vis.H && !rG.vis.L && rG.thumb, rG.vis);
  ck('分類袋：3 個 → 2 張 10×10（上下）；款號 Q2008、「D 黑色」、年份 26、下方條碼＝貨號', r.hb === 2 && r.hbHalves === 4 && r.hbMv.join(',') === 'Q2008,Q2008,61001' &&
    r.hbVc.join(',') === 'D黑色,E灰色,D藏青' && r.hbPre === '26' && r.hbBar === 'Q1', r);
  ck('分類袋 10×5 捲紙：一張一個', r.hb1 === 3, r);
  ck('熱感 10×10（商品卡）：黑白機不印商品圖', r.thImg === 0, r);
  r = await pg.evaluate(() => [styQrDecode(styQrEncode('2A3601A')), styQrDecode(styQrEncode('門口')), styQrDecode('ＳＴＹ：Q2008'), styQrDecode('A01')]);
  ck('款號 QR 編碼解得回來（含中文、全形）；一般貨號不是', r[0] === '2A3601A' && r[1] === '門口' && r[2] === 'Q2008' && r[3] === null, r);
  await pg.evaluate(() => { window.__calls = []; lblSetTab_('scan'); });
  await pg.fill('#lblScanInput', 'STY:Q2008'); await pg.press('#lblScanInput', 'Enter');
  await pg.waitForTimeout(250);
  r = await pg.evaluate(() => window.__calls.filter(c => c.action === 'searchLocations').map(c => c.p.q));
  ck('條碼板掃到整理箱 QR：用款號模糊搜尋（*Q2008*）', r.indexOf('*Q2008*') >= 0, r);
  await pg.evaluate(() => lblHidePick_());
  await pg.evaluate(() => { window.__calls = []; return locScan('STY:Q2008'); });
  await pg.waitForTimeout(250);
  r = await pg.evaluate(() => ({mask: document.getElementById('findMask').classList.contains('show'), q: document.getElementById('findInput').value,
    calls: window.__calls.filter(c => c.action === 'searchLocations').map(c => c.p.q)}));
  ck('儲位頁掃到整理箱 QR：打開搜尋、帶入 *Q2008* 並查詢', r.mask && r.q === '*Q2008*' && r.calls.indexOf('*Q2008*') >= 0, r);
  await pg.evaluate(() => closeLocSearch(false));
  await pg.selectOption('#lblSize', 'BX');
  r = await pg.evaluate(() => ({price: document.getElementById('lblPrice').closest('label').style.display, start: document.getElementById('lblStartField').style.display}));
  ck('選整理箱樣式：價格／條碼內容／碼的種類、從第幾格都藏起來', r.price === 'none' && r.start === 'none', r);
  await pg.click('#lblPrintBtn');
  await pg.waitForFunction(() => /100mm 100mm/.test((document.getElementById('lblPageStyle') || {}).textContent || ''), null, {timeout: 12000});
  await pg.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await pg.selectOption('#lblSize', 'HB1');
  await pg.click('#lblPrintBtn');
  await pg.waitForFunction(() => /100mm 50mm/.test((document.getElementById('lblPageStyle') || {}).textContent || ''), null, {timeout: 12000});
  ck('列印頁面：整理箱 100×100、分類袋捲紙 100×50', true);
  await pg.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await pg.selectOption('#lblSize', 'T2');

  console.log('\n【ERP 品名帶顏色／尺寸】去掉尾巴當同款分組');
  r = await pg.evaluate(() => {
    const k = function(n, sp){ const g = lblGroupKey_(n, sp); return g.key + '|' + g.tail; };
    return {a: k('美麗諾羊毛短筒運動襪 米白/L', ''), b: k('加厚加絨保暖全羊毛中筒襪 深咖', ''), c: k('MERRELL MOAB 3 GTX US 8.5', ''),
      d: k('Kovea CUBIC 迷你暖爐', 'KGH2010'), e: k('美麗諾羊毛短筒運動襪 米白/L', '米白/L'), f: k('防風頭巾', ''), g: k('尾西即食飯-竹筍飯', 'FR1008'),
      h: k('襪子 米白 L', 'L'), lbl1: lblSpecLabel_('米白/L', '米白/L'), lbl2: lblSpecLabel_('', '深咖'), lbl3: lblSpecLabel_('L', '米白')}; });
  ck('「米白/L」「深咖」「US 8.5」去掉，其他品名不動', r.a === '美麗諾羊毛短筒運動襪|米白/L' && r.b === '加厚加絨保暖全羊毛中筒襪|深咖' &&
    r.c === 'MERRELL MOAB 3 GTX|US 8.5' && r.d === 'Kovea CUBIC 迷你暖爐|' && r.e === '美麗諾羊毛短筒運動襪|米白/L' && r.f === '防風頭巾|' &&
    r.g === '尾西即食飯-竹筍飯|' && r.h === '襪子|米白 L', r);
  ck('格子文字：規格已含尾巴就只印規格，沒規格就印尾巴，不同就補在前面', r.lbl1 === '米白/L' && r.lbl2 === '深咖' && r.lbl3 === '米白 L', r);
  r = await pg.evaluate(() => {
    const its = [['W1','美麗諾羊毛短筒運動襪 米白/L'],['W2','美麗諾羊毛短筒運動襪 米白/M'],['W3','美麗諾羊毛短筒運動襪 黑/L'],
      ['W4','美麗諾羊毛長筒運動襪 綠色/L'],['W5','加厚加絨保暖全羊毛中筒襪 深咖'],['W6','加厚加絨保暖全羊毛中筒襪 卡其']]
      .map(a => ({sku: a[0], baseName: a[1], spec: '', listPrice: '450'}));
    const d = document.createElement('div'); d.innerHTML = lblBuildSheets(its, 'T2', 1, 'list', false, 'sku');
    const t = document.createElement('div'); t.innerHTML = lblBuildSheets(its, 'T', 1, 'list', false, 'sku');
    return {g: Array.from(d.querySelectorAll('.lt2-g:not(.lt2-gmix)')).map(e => e.firstChild.textContent), grids: Array.from(d.querySelectorAll('.lt2-grid')).map(e => e.children.length),
      cells: Array.from(d.querySelectorAll('.lt2-line b')).map(e => e.textContent), tg: t.querySelectorAll('.lt-g').length, mixHead: d.querySelectorAll('.lt2-gmix').length,
      tspec: Array.from(t.querySelectorAll('.lt-spec')).map(e => e.textContent)}; });
  ck('同款的尺寸／顏色排同一組、兩欄填滿', JSON.stringify(r.g) === JSON.stringify(['美麗諾羊毛短筒運動襪', '加厚加絨保暖全羊毛中筒襪']) &&
    JSON.stringify(r.grids) === JSON.stringify([3, 1, 2]), r);
  ck('單一規格的另有「其他商品」小標，不會看起來像上一組的', r.mixHead === 1, r);
  ck('格子印出顏色／尺寸；單獨一款的印品名', r.cells[0] === '米白/L' && r.cells[2] === '黑/L' && r.cells[3] === '美麗諾羊毛長筒運動襪 綠色/L' && r.cells[4] === '深咖', r.cells);
  ck('條碼表（一欄）也照同款分組', r.tg === 3 && r.tspec[1] === '米白/M', r);

  console.log('\n【勾了沒按加入就按列印】自動一起加入再印');
  await pg.evaluate(() => { lblShowPick_('測試', [{sku: 'Z9', baseName: '測試品', checked: true}, {sku: 'Z8', baseName: '沒勾的', checked: false}]); window.__printed = 0; });
  await pg.click('#lblPrintBtn');
  await pg.waitForFunction(() => window.__printed === 1, null, {timeout: 12000});
  r = await pg.evaluate(() => ({skus: lblItems.map(x => x.sku), pickHidden: document.getElementById('lblPickWrap').style.display === 'none'}));
  ck('勾的 Z9 加進來並印了、沒勾的 Z8 沒加', r.skus.indexOf('Z9') >= 0 && r.skus.indexOf('Z8') < 0 && r.pickHidden, r);
  await pg.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await pg.evaluate(() => { lblItems = lblItems.filter(x => x.sku !== 'Z9'); lblSave_(); lblRenderList_(); });
  await pg.evaluate(() => { lblItems = []; lblSave_(); lblRenderList_(); window.__printed = 0; });
  await pg.click('#lblPrintBtn');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => ({printed: window.__printed, msg: document.getElementById('flashBig').textContent}));
  ck('真的什麼都沒有：不印、說清單是空的', r.printed === 0 && r.msg === '清單是空的', r);
  await pg.evaluate(() => { lblItems = JSON.parse(localStorage.getItem('__lblBackup') || '[]'); });

  console.log('\n【預覽】先在畫面上看，再印');
  await pg.evaluate(() => { lblItems = ['A1','A2','A3','B1','B2','H1','S1'].map(k => ({sku: k, baseName: '品' + k, spec: '規' + k, listPrice: '100', specialPrice: ''})); lblSave_(); lblRenderList_(); window.__printed = 0; });
  await pg.selectOption('#lblSize', 'L');
  await pg.click('#lblPreviewBtn');
  await pg.waitForSelector('#lblPreviewMask.show');
  r = await pg.evaluate(() => ({pages: document.querySelectorAll('#lblPreviewBody .lpv-page').length, cells: document.querySelectorAll('#lblPreviewBody .lb-cell').length,
    info: document.getElementById('lblPreviewInfo').textContent, bars: document.querySelectorAll('#lblPreviewBody .lb-bar svg').length}));
  ck('大卡預覽：1 頁、10 格、7 個條碼', r.pages === 1 && r.cells === 10 && r.bars === 7, r);
  ck('上方寫幾個規格、幾頁', /7 個規格、1 頁/.test(r.info), r.info);
  // 熱感紙：每一種尺寸的預覽頁都要是 10cm 寬（現場：大字版新增時漏列，預覽變成 A4 寬、標籤只佔半頁）
  const pvW = {};
  for(const sz of ['H', 'HL', 'BX', 'BXL', 'BG', 'BGL', 'HB', 'HB1']){
    await pg.click('#lblPreviewClose').catch(() => {});
    await pg.selectOption('#lblSize', sz);
    await pg.click('#lblPreviewBtn');
    await pg.waitForSelector('#lblPreviewMask.show');
    pvW[sz] = await pg.evaluate(() => { const p = document.querySelector('#lblPreviewBody .lpv-page');
      return {w: Math.round(p.getBoundingClientRect().width / (parseFloat(document.getElementById('lblPreviewBody').style.zoom) || 1) / 96 * 25.4), info: document.getElementById('lblPreviewInfo').textContent}; });
  }
  ck('熱感紙每種樣式的預覽頁都是 10cm 寬、上方寫「張 10×10cm」（10×5 寫 10×5cm）',
    Object.keys(pvW).every(k => pvW[k].w === 100) && /張 10×10cm/.test(pvW.BXL.info) && /張 10×5cm/.test(pvW.HB1.info), pvW);
  await pg.click('#lblPreviewClose');
  await pg.selectOption('#lblSize', 'L');
  await pg.click('#lblPreviewBtn');
  await pg.waitForSelector('#lblPreviewMask.show');
  await pg.selectOption('#lblSize', 'T').catch(() => {});
  await pg.click('#lblPreviewClose');
  ck('返回修改：預覽關掉', await pg.evaluate(() => !document.getElementById('lblPreviewMask').classList.contains('show')));
  await pg.selectOption('#lblSize', 'T');
  await pg.click('#lblPreviewBtn');
  r = await pg.evaluate(() => ({table: !!document.querySelector('#lblPreviewBody .lpv-page.T table.lt'), rows: document.querySelectorAll('#lblPreviewBody .lt-r').length}));
  ck('條碼表預覽：一張白紙上的表格、7 列', r.table && r.rows === 7, r);
  await pg.click('#lblPreviewPrint');
  await pg.waitForFunction(() => window.__printed === 1, null, {timeout: 12000});
  ck('預覽裡按列印：關掉預覽、送去印', await pg.evaluate(() => !document.getElementById('lblPreviewMask').classList.contains('show') && document.querySelectorAll('#lblPrintArea .lt-r').length === 7));
  await pg.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await pg.evaluate(() => { lblItems = ['A1','A2','A3','B1','B2','H1','S1'].map(k => ({sku: k})); lblSave_(); });

  console.log('\n【轉出 PDF】手機／盤點機沒有印表機：存成 PDF 傳到電腦印');
  await pg.selectOption('#lblSize', 'L');
  const [dl] = await Promise.all([pg.waitForEvent('download', {timeout: 60000}), pg.click('#lblPdfBtn')]);
  const pdfPath = require('os').tmpdir() + '/label_ui_test.pdf';
  await dl.saveAs(pdfPath);
  const head = fs.readFileSync(pdfPath).slice(0, 5).toString();
  r = await pg.evaluate(() => ({boxes: (window.__lastPdfBoxes || []).length, pages: window.__lastPdf && window.__lastPdf.getNumberOfPages(),
    stageEmpty: (document.getElementById('lblPdfStage') || {}).innerHTML === '', mask: document.getElementById('lblPdfMask').classList.contains('show')}));
  ck('下載的是 PDF、檔名是 barcode_labels_日期_時間.pdf', head === '%PDF-' && /^barcode_labels_\d{8}_\d{4}\.pdf$/.test(dl.suggestedFilename()), {head, name: dl.suggestedFilename()});
  ck('大卡 7 個 → 1 頁、7 個條碼', r.pages === 1 && r.boxes === 7, r);
  ck('轉完清掉暫存版面、關掉進度框', r.stageEmpty && !r.mask, r);
  await pg.waitForTimeout(600);
  ck('轉完問要不要從待印清單移除', dialogs.some(m => /PDF 存好了嗎/.test(m)), dialogs.slice(-2));
  await pg.selectOption('#lblSize', 'T2');
  const [dl2] = await Promise.all([pg.waitForEvent('download', {timeout: 60000}), pg.click('#lblPdfBtn')]);
  r = await pg.evaluate(() => ({boxes: (window.__lastPdfBoxes || []).length, pages: window.__lastPdf.getNumberOfPages()}));
  ck('條碼表（精簡）也轉得出來：1 頁、7 個條碼', r.pages === 1 && r.boxes === 7 && /\.pdf$/.test(dl2.suggestedFilename()), r);

  console.log('\n【重新整理】清單還在');
  await pg.reload();
  await setup();
  r = await pg.evaluate(() => lblItems.map(x => x.sku).join(','));
  ck('7 個規格都還在', r === 'A1,A2,A3,B1,B2,H1,S1', r);
  await pg.click('#btnLabelGen').catch(() => {});
  r = await pg.evaluate(() => { openLabelGen(); return {size: document.getElementById('lblSize').value, price: document.getElementById('lblPrice').value}; });
  ck('上次選的樣式、價格選項記住了', r.size === 'T2' && r.price === 'list', r);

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
