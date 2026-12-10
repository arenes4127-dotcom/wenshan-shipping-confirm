// 多儲位一排：揀貨頁的儲位標題，兩個、三個儲位都不能折成兩排（12/10 現場要求），各種手機寬度都要放得下
// 用法：node tests/loc_row_ui.js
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
  for(const W of [320, 360, 375, 412, 768]){
    const ctx = await b.newContext({viewport: {width: W, height: 800}, hasTouch: true, isMobile: W < 600});
    await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz|example\.invalid/, r => r.abort());
    const pg = await ctx.newPage();
    const errs = []; pg.on('pageerror', e => errs.push(String(e)));
    await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
    await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
    await pg.evaluate(() => {
      const it = (sku, loc) => ({sku, baseName: '品' + sku, qty: 1, location: loc, stockWs: '3', allocWs: 1});
      orders = {'O1': {orderNo: 'O1', status: 'pending', store: 'A', items: [it('A', 'M45-3、C01-2下'), it('B', 'D05-1、C06-2上、F11-3下'),
        it('C', 'M45-3、L12-4上、K10-3下'), it('D', 'B03-4')]}};
      window.rawApiPost = async () => ({ok: true}); staff = [{id: 'S1', name: '甲'}]; setCurrentStaff('S1'); opMarkConfirmed_();
      pickCurrentOrder = 'O1'; gotoView('pick');
    });
    await pg.waitForTimeout(300);
    const r = await pg.evaluate(() => Array.from(document.querySelectorAll('#pickList .loc-badges')).map(g => {
      const bs = Array.from(g.querySelectorAll('.loc-badge'));
      return {n: bs.length, rows: new Set(bs.map(x => Math.round(x.getBoundingClientRect().top))).size,
        fits: g.scrollWidth <= g.clientWidth + 1, sizes: new Set(bs.map(x => getComputedStyle(x).fontSize)).size};
    }));
    ck(W + 'px：每組儲位都一排、放得下（不用滑）', r.length === 4 && r.every(g => g.rows === 1 && g.fits), r);
    ck(W + 'px：同一組裡幾個儲位字一樣大', r.every(g => g.sizes === 1), r);
    ck(W + 'px：沒有頁面錯誤', errs.length === 0, errs);
    await ctx.close();
  }
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
