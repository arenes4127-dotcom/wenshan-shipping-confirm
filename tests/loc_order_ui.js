// 多儲位排序（M 展售最前、揀貨儲位＝層數最低其次、備庫在後）＋改儲位帶庫存數量／人工備註
// 用法：node tests/loc_order_ui.js [截圖路徑]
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
  const ctx = await b.newContext({viewport: {width: 412, height: 900}});
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('pageerror', e => errs.push(String(e)));
  pg.on('dialog', d => d.dismiss());
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  console.log('【排序規則】');
  let r = await pg.evaluate(() => ({
    a: orderLocList_(['B03-4', 'B05-1下']), b: orderLocList_(['B03-4', 'M45-3', 'B05-1下']), c: orderLocList_(['M45-3', 'B03-4']),
    d: orderLocList_(['2樓', 'B03-4', 'B02-2上', 'B02-2下']), e: orderLocList_(['M45-3', 'M10-1']), f: orderLocList_(['C04-1'])}));
  ck('B03-4、B05-1下 → 層數低的 B05-1下 是揀貨儲位，排第一', r.a.join('、') === 'B05-1下、B03-4', r.a);
  ck('有 M：M 展售 → 揀貨儲位 → 備庫', r.b.join('、') === 'M45-3、B05-1下、B03-4', r.b);
  ck('M 原本寫在後面也一樣排到最前', r.c.join('、') === 'M45-3、B03-4', r.c);
  ck('同一層「下」比「上」低；認不得的（2樓）放最後', r.d.join('、') === 'B02-2下、B02-2上、B03-4、2樓', r.d);
  ck('只有 M：照原順序；只有一個：不動', r.e.join('、') === 'M45-3、M10-1' && r.f.join('') === 'C04-1', [r.e, r.f]);
  r = await pg.evaluate(() => ({route: parseLocation('B03-4 B05-1下').level, lbl: lblLocList_('B03-4 B05-1下').join('、'),
    card: parseLocList('B03-4 B05-1下').list.join('、'), note: lblLocList_('R04-2 牌面').join('、')}));
  ck('用空白隔開（B03-4 B05-1下）也一樣：卡片、路線、條碼板都是 B05-1下 在前', r.card === 'B05-1下、B03-4' && r.route === 1 && r.lbl === 'B05-1下、B03-4', r);
  ck('一個儲位加註記（R04-2 牌面）維持原樣', r.note === 'R04-2 牌面', r);

  console.log('\n【揀貨畫面】');
  await pg.evaluate(() => {
    const it = (sku, loc) => ({sku, baseName: '品' + sku, qty: 1, location: loc, stockWs: '3'});
    orders = {'2612070LOC0001': {orderNo: '2612070LOC0001', status: 'pending', store: '秀山莊', shipMethod: '宅配',
      items: [it('S1', 'B03-4、B05-1下'), it('S2', 'B04-2'), it('S3', 'B03-3、M45-3'), it('S4', 'D01-1、C06-2上、C06-3下')]}};
    staff = [{id: 'S09', name: '杜振弘'}]; setCurrentStaff('S09'); opMarkConfirmed_();
    gotoView('pick'); setPickMode('single'); pickCurrentOrder = '2612070LOC0001'; renderPickList();
  });
  r = await pg.evaluate(() => {
    const heads = Array.from(document.querySelectorAll('#pickList .loc-badge:not(.l2):not(.l3)')).map(e => e.textContent);
    const groups = Array.from(document.querySelectorAll('#pickList .loc-badges')).map(g => Array.from(g.querySelectorAll('.loc-badge')).map(e => e.textContent + ':' + (e.classList.contains('l2') ? 'l2' : e.classList.contains('l3') ? 'l3' : 'l1')).join(' '));
    // 同一組裡幾個儲位字一樣大（組跟組之間會依儲位個數縮小，好讓一排放得下）
    const big = Array.from(document.querySelectorAll('#pickList .loc-badges')).map(g => new Set(Array.from(g.querySelectorAll('.loc-badge')).map(e => getComputedStyle(e).fontSize)).size);
    return {heads, groups, big, route: Array.from(document.querySelectorAll('#pickList .sku-badge')).map(e => e.textContent)};
  });
  ck('S1：B05-1下（第一個、藍）＋ B03-4（第二個、同樣大小的框換顏色）', r.groups.indexOf('B05-1下:l1 B03-4:l2') >= 0, r.groups);
  ck('三個儲位（層數低的在前）：D01-1 → C06-2上 → C06-3下，第三個也是同樣的框、另一個顏色', r.groups.indexOf('D01-1:l1 C06-2上:l2 C06-3下:l3') >= 0, r.groups);
  ck('同一組裡第二、第三個跟第一個字一樣大', r.big.every(n => n === 1), r.big);
  ck('S3（B03-3、M45-3）標題是 M45-3（M 展售排最前）', r.heads.indexOf('M45-3') >= 0 && r.heads.indexOf('B03-3') < 0, r.heads);
  ck('揀貨路線照第一個儲位排（M 區先走：M45-3 → B04-2 → B05-1下 → D01-1）', r.route.join(',') === 'S3,S2,S1,S4', r.route);
  ck('條碼板也照這個順序印', await pg.evaluate(() => lblLocList_('B03-4、M45-3、B05-1下').join('、')) === 'M45-3、B05-1下、B03-4');

  console.log('\n【改儲位：庫存數量＋人工備註】');
  r = await pg.evaluate(async () => {
    window.__calls = [];
    window.apiPost = async (a, p) => { window.__calls.push([a, JSON.parse(JSON.stringify(p))]); return {ok: true, sku: 'S1', from: 'B03-4、B05-1下', to: 'B05-1下'}; };
    window.confirmWithImage = async () => true;
    window.locTargetValue = () => 'B05-1下';
    gotoView('loc'); renderStaffSelects();
    document.getElementById('locStaffSelect').value = 'S09';
    locBatch = [{sku: 'S1', ok: true, baseName: '品S1', location: 'B03-4、B05-1下'}];
    renderLocBatch();
    const out = {qtyShown1: getComputedStyle(document.getElementById('locQtyField')).display !== 'none',
      noteLabel: document.getElementById('locNoteInput').closest('label').textContent};
    document.getElementById('locQtyInput').value = '5';
    document.getElementById('locNoteInput').value = '外箱破損';
    await locSubmit();
    out.call = window.__calls.find(c => c[0] === 'changeLocation');
    out.cleared = document.getElementById('locQtyInput').value === '' && document.getElementById('locNoteInput').value === '';
    // 數量亂打：擋掉、不送
    locBatch = [{sku: 'S1', ok: true, baseName: '品S1', location: 'B05-1下'}]; renderLocBatch();
    document.getElementById('locQtyInput').value = '-2';
    window.__calls = []; await locSubmit(); out.badSent = window.__calls.length;
    document.getElementById('locQtyInput').value = '';
    // 兩件一起：數量欄藏起來、不送數量
    locBatch = [{sku: 'S1', ok: true, baseName: '品S1', location: 'B05-1下'}, {sku: 'S2', ok: true, baseName: '品S2', location: 'B04-2'}];
    renderLocBatch();
    out.qtyShown2 = getComputedStyle(document.getElementById('locQtyField')).display !== 'none';
    return out;
  });
  ck('一件時顯示「庫存數量」；備註欄寫明會寫進重要訊息備註', r.qtyShown1 && /重要訊息 備註/.test(r.noteLabel), r);
  ck('送出：changeLocation 帶 qty 5、note 外箱破損', r.call && r.call[0] === 'changeLocation' && r.call[1].qty === 5 && r.call[1].note === '外箱破損', r.call);
  ck('成功後數量、備註欄清空', r.cleared);
  ck('數量 -2：擋下來、沒有送出', r.badSent === 0, r.badSent);
  ck('兩件一起搬：數量欄藏起來', r.qtyShown2 === false);

  if(process.argv[2]){
    await pg.evaluate(() => { locBatch = [{sku: '2076212T16027I', ok: true, baseName: '美麗諾羊毛中筒襪 珊瑚紅粉', location: 'B03-4、B05-1下'}]; renderLocBatch();
      document.getElementById('locQtyInput').value = '5'; document.getElementById('locNoteInput').value = '外箱破損'; });
    await pg.waitForTimeout(2600);
    await pg.evaluate(() => document.getElementById('locQtyField').scrollIntoView({block: 'center'}));
    await pg.screenshot({path: process.argv[2]});
  }
  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
