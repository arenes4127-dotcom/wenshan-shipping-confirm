// 掃描框「已經選好時再點一下就叫出鍵盤」（前端 2026-12-31.56）
// 用法：node tests/scan_tap_kbd_ui.js [截圖路徑]
// 2026/12/31 現場（iPhone，查詢售價）：框已經選好了再點它，iOS 只跳「貼上／自動填寫」、鍵盤不出來，看起來就是不能用。
// 假後端在頁面裡（rawApiGet／rawApiPost），不碰真的後端。
const { chromium, devices } = require('playwright');
const path = require('path'), fs = require('fs'), http = require('http');
const _root = path.resolve('.');
const _srv = http.createServer((q, r) => {
  const f = path.join(_root, decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  fs.readFile(f, (e, d) => { if(e){ r.writeHead(404); r.end(); return; }
    r.writeHead(200, {'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'}); r.end(d); });
}).listen(0);

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({...devices['iPhone 13'], timezoneId: 'Asia/Taipei'});
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz|example\.invalid/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('pageerror', e => errs.push(String(e)));
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  await pg.evaluate(() => {
    window.PRICE = [];
    window.rawApiGet = async () => ({ok: true, orders: {}, staff: [{id: 'S05', name: '蔡'}], version: 'x'});
    window.rawApiPost = async (a, p) => { if(a === 'getShopeePriceInfo'){ PRICE.push(p.skus[0]);
      return {ok: true, updatedAt: '2026/12/30', results: {[p.skus[0]]: {ok: true, sku: p.skus[0], matches: [{shopName: '秀山莊', itemName: '測試', price: 590}]}}}; }
      return {ok: true}; };
    staff = [{id: 'S05', name: '蔡'}]; setCurrentStaff('S05'); opMarkConfirmed_(); gotoView('loc');
  });
  await pg.waitForTimeout(400);
  const st = () => pg.evaluate(() => { const el = document.getElementById('priceSkuInput');
    return {mode: el.getAttribute('inputmode'), kbd: !!el._kbdOn, focused: document.activeElement === el}; });

  console.log('【查詢售價：打開時框已選好、不跳鍵盤（掃描器模式）】');
  await pg.tap('#btnPriceQuery'); await pg.waitForTimeout(600);
  let s = await st();
  ck('框已選好、inputmode=none（掃描器照樣打得進去）', s.focused && s.mode === 'none' && !s.kbd, s);

  console.log('\n【手指點一下框：叫出鍵盤】');
  await pg.tap('#priceSkuInput'); await pg.waitForTimeout(200);
  s = await st();
  ck('拿掉 inputmode=none（鍵盤會出來）、框還是選好的', s.mode === null && s.kbd && s.focused, s);
  await pg.keyboard.type('ABC123', {delay: 120});
  await pg.tap('#priceQueryMask .btn-scan-ok'); await pg.waitForTimeout(400);
  ck('打字＋確認：查得到', (await pg.evaluate(() => PRICE)).join() === 'ABC123' && /NT\$ 590/.test(await pg.textContent('#priceQueryResult')));
  s = await st();
  ck('送出後回到掃描器模式（下次點進來又不跳鍵盤）', s.mode === 'none' && !s.kbd, s);

  console.log('\n【框還沒選好時點它：只是選好，不跳鍵盤】');
  await pg.tap('#priceQueryClose'); await pg.waitForTimeout(200);
  await pg.evaluate(() => { document.getElementById('priceQueryMask').classList.add('show'); document.activeElement && document.activeElement.blur(); });
  await pg.tap('#priceSkuInput'); await pg.waitForTimeout(200);
  s = await st();
  ck('第一下點擊：選好、inputmode 還是 none', s.focused && s.mode === 'none' && !s.kbd, s);
  await pg.waitForTimeout(450);
  await pg.tap('#priceSkuInput'); await pg.waitForTimeout(200);
  s = await st();
  ck('再點一下：叫出鍵盤', s.mode === null && s.kbd, s);

  console.log('\n【框裡已經有字：點它是要移游標，不切換】');
  await pg.evaluate(() => { const el = document.getElementById('priceSkuInput'); el.blur(); el._kbdOn = false; el.setAttribute('inputmode', 'none'); el.focus(); el.value = 'AB'; });
  await pg.waitForTimeout(450);
  await pg.tap('#priceSkuInput'); await pg.waitForTimeout(200);
  s = await st();
  ck('有字時不動', s.mode === 'none' && !s.kbd, s);

  console.log('\n【藍牙掃描器：點都不點，直接掃】');
  await pg.evaluate(() => { const el = document.getElementById('priceSkuInput'); el.value = ''; el.blur(); el._kbdOn = false; el.setAttribute('inputmode', 'none'); el.focus(); PRICE.length = 0; });
  await pg.keyboard.type('3076213KC26201BKF', {delay: 5}); await pg.keyboard.press('Enter'); await pg.waitForTimeout(400);
  s = await st();
  ck('掃得進去、查得到、鍵盤沒被叫出來', (await pg.evaluate(() => PRICE)).join() === '3076213KC26201BKF' && s.mode === 'none' && !s.kbd, s);

  if(process.argv[2]) await pg.screenshot({path: process.argv[2]});
  ck('沒有頁面錯誤', errs.length === 0, errs);
  await b.close(); _srv.close();
  if(fail){ console.log('\n失敗 ' + fail + ' 項'); process.exit(1); }
  console.log('\n介面全部通過');
})();
