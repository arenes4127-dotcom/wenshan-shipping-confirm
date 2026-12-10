// 同款不同規格擺在一起：品號／品名「不一樣的那一段」要標出來，品號不能被擠成兩行
// 2026/12/10：雪手套 2076252I75001A／C／D 三件看起來一模一樣（A 被擠到第二行、顏色只在品名最後）
// 用法：node tests/spec_diff_ui.js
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
  const ctx = await b.newContext({viewport: {width: 375, height: 900}, hasTouch: true, isMobile: true});
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz|example\.invalid/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');

  console.log('【規則】');
  let r = await pg.evaluate(() => {
    const P = ['2076252I75001A', '2076252I75001C', '2076252I75001D', '3178CL1704'];
    const N = ['女款雪花滑加絨雪手套 淺灰', '女款雪花滑加絨雪手套 黑白', '女款雪花滑加絨雪手套 粉色', '女款雪花滑加絨雪手套 粉紅', '[Collonil] 德國 碳元素'];
    const t = h => { const d = document.createElement('div'); d.innerHTML = h; const x = d.querySelector('.sku-tail, .name-tail'); return x ? x.textContent : ''; };
    return {a: t(skuEmphHtml_('2076252I75001A', P)), col: t(skuEmphHtml_('3178CL1704', P)),
      gray: t(nameEmphHtml_(N[0], N)), pink: t(nameEmphHtml_(N[2], N)), other: t(nameEmphHtml_(N[4], N)),
      single: t(skuEmphHtml_('2076252I75001A', ['2076252I75001A']))};
  });
  ck('品號：標出最後不一樣的「A」', r.a === 'A', r);
  ck('不像的品號（Collonil）不標', r.col === '', r);
  ck('品名：標出「淺灰」；「粉色／粉紅」從詞的開頭標整個「粉色」（不是只標「色」）', r.gray === '淺灰' && r.pink === '粉色', r);
  ck('不像的品名不標；只有自己一件也不標', r.other === '' && r.single === '', r);

  console.log('\n【儲位頁，375px】');
  await pg.evaluate(() => {
    window.rawApiPost = async () => ({ok: true}); staff = [{id: 'S1', name: '甲'}]; setCurrentStaff('S1'); opMarkConfirmed_();
    gotoView('loc');
    locBatch = [['A', '淺灰'], ['C', '黑白'], ['D', '粉色']].map((x, i) => ({uid: i + 1, ok: true, sku: '2076252I75001' + x[0], baseName: '女款雪花滑加絨雪手套 ' + x[1], location: 'C06-2'}));
    renderLocBatch();
  });
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => Array.from(document.querySelectorAll('#locBatchList .loc-row')).map(row => ({
    tail: row.querySelector('.sku-tail').textContent, name: row.querySelector('.name-tail').textContent,
    h: row.querySelector('.sku-badge').getBoundingClientRect().height,
    btnRow: (() => { const bs = row.querySelectorAll('.loc-act .btn'); return bs.length === 2 && Math.abs(bs[0].getBoundingClientRect().top - bs[1].getBoundingClientRect().top) < 2; })()})));
  ck('三件各標出 A／C／D 與 淺灰／黑白／粉色', r.map(x => x.tail + x.name).join(',') === 'A淺灰,C黑白,D粉色', r);
  ck('品號一行（不被擠成兩行）', r.every(x => x.h < 40), r.map(x => x.h));
  ck('「移除／同款規格」在下面並排', r.every(x => x.btnRow), r);

  console.log('\n【揀貨、調撥、出貨也一樣】');
  r = await pg.evaluate(() => {
    const it = (sku, name) => ({sku, baseName: name, qty: 1, location: 'C06-2', stockWs: '3', allocWs: 1});
    orders = {'O1': {orderNo: 'O1', status: 'pending', store: 'A', items: [it('2076252I75001A', '雪手套 淺灰'), it('2076252I75001C', '雪手套 黑白')]}};
    pickCurrentOrder = 'O1'; gotoView('pick');
    const pick = Array.from(document.querySelectorAll('#pickList .sku-tail')).map(e => e.textContent).sort().join('');
    transferPending = [{row: 2, sku: '2076252I75001A', baseName: '雪手套 淺灰', qty: 1, scannedQty: 0}, {row: 3, sku: '2076252I75001D', baseName: '雪手套 粉色', qty: 1, scannedQty: 0}];
    transferDone = []; transferConfirmedAt = Date.now(); renderTransferLists();
    const tr = Array.from(document.querySelectorAll('#transferPendingList .sku-tail')).map(e => e.textContent).sort().join('');
    current = {orderNo: 'O9', items: [{sku: '2076252I75001A', baseName: '雪手套 淺灰', qty: 1, scanned: 0}, {sku: '2076252I75001C', baseName: '雪手套 黑白', qty: 1, scanned: 0}]};
    renderItemTable();
    const ship = Array.from(document.querySelectorAll('#itemTable .sku-tail')).map(e => e.textContent).sort().join('');
    return {pick, tr, ship};
  });
  ck('揀貨卡片標 A、C', r.pick === 'AC', r);
  ck('調撥清單標 A、D', r.tr === 'AD', r);
  ck('出貨核對表標 A、C', r.ship === 'AC', r);

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
