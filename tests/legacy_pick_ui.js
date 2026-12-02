// 揀貨畫面：舊揀貨系統已經有人揀的商品，卡片上標「舊系統已揀：○○」
// 用法：node tests/legacy_pick_ui.js [截圖路徑]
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
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  await pg.evaluate(() => {
    const it = (sku, loc, extra) => Object.assign({sku, baseName: '品' + sku, qty: 1, location: loc, stockWs: '3'}, extra || {});
    const srvOrders = {'2612020LEG0001': {orderNo: '2612020LEG0001', status: 'pending', store: '青森', shipMethod: '宅配',
      items: [it('L1', 'A01-1', {legacyPicker: '王小明'}), it('L2', 'A02-1'), it('L3', 'A03-1', {legacyPicker: '林', picked: true, pickedBy: 'S03'})]}};
    window.rawApiGet = async () => ({ok: true, orders: JSON.parse(JSON.stringify(srvOrders)), staff: [{id: 'S03', name: '陳'}], version: '2026-12-02.229'});
    window.rawApiPost = async () => ({ok: true});
    staff = [{id: 'S03', name: '陳'}];
    setCurrentStaff('S03'); opMarkConfirmed_();
  });
  await pg.evaluate(async () => { await refreshFromBackend(true, true); gotoView('pick'); setPickMode('single');
    pickCurrentOrder = '2612020LEG0001'; renderPickList(); });

  const card = sku => pg.evaluate(s => { const c = [...document.querySelectorAll('#pickList .card')].find(x => x.textContent.includes(s));
    return c ? {legacy: (c.querySelector('.pk-legacy') || {}).textContent || '', done: c.classList.contains('pk-done')} : null; }, sku);
  let c = await card('L1');
  ck('L1（舊系統王小明揀了）：卡片標「舊系統已揀：王小明」', c && c.legacy === '⚠ 舊系統已揀：王小明', c);
  c = await card('L2');
  ck('L2（舊系統沒人揀）：沒有標示', c && c.legacy === '', c);
  c = await card('L3');
  ck('L3（新系統已揀）：在已揀區，不再標舊系統', c && c.done && c.legacy === '', c);
  ck('標示只是提醒：L1 還能照常點選確認', await pg.evaluate(() => { togglePick('2612020LEG0001', 'L1');
    return orders['2612020LEG0001'].items[0].picked === true; }));
  await pg.evaluate(() => { orders['2612020LEG0001'].items[0].picked = false; renderPickList(); });

  if(process.argv[2]){
    await pg.evaluate(() => window.scrollTo(0, 0));
    await pg.screenshot({path: process.argv[2], fullPage: false});
  }
  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
