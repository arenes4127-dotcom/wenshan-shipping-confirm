// 掃描框：確認鈕、藍牙掃描器自動送出（不用 Enter）、掃描器模式不跳手機鍵盤
// 用法：node tests/scan_input_ui.js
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
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: ''})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  // 測試專用的掃描框：跟真的一樣用 wireScanInput 綁，收到的碼記在 __got
  await pg.evaluate(() => {
    window.__got = [];
    const row = document.createElement('div'); row.className = 'scan-row'; row.id = 'tRow';
    row.innerHTML = '<input id="tIn" class="scan-input" type="text"><button type="button" class="btn-camera">📷</button>';
    document.querySelector('main').prepend(row);
    wireScanInput(document.getElementById('tIn'), c => window.__got.push(c));
  });
  const got = () => pg.evaluate(() => window.__got.slice());
  const reset = () => pg.evaluate(() => { window.__got = []; document.getElementById('tIn').value = ''; });

  console.log('【按鈕】');
  let r = await pg.evaluate(() => Array.from(document.getElementById('tRow').children).map(e => e.className || e.tagName));
  ck('順序：輸入框、確認、⌨、相機', JSON.stringify(r) === JSON.stringify(['scan-input', 'btn-scan-ok', 'btn-scan-kbd', 'btn-camera']), r);
  ck('真的掃描框也都加上確認鈕（揀貨訂單號、商品條碼、出貨）', await pg.evaluate(() =>
    ['pickOrderInput', 'pickBarcodeInput', 'inputOrder'].every(id => document.getElementById(id).parentNode.querySelector('.btn-scan-ok'))));

  console.log('\n【藍牙掃描器：沒有 Enter 也自動確認】');
  await pg.click('#tIn');
  await pg.keyboard.type('2612015ABC1234', {delay: 4});
  await pg.waitForTimeout(350);
  ck('掃描器速度打進來、沒按 Enter：0.15 秒後自動送出一次', JSON.stringify(await got()) === '["2612015ABC1234"]', await got());
  ck('送出後清空', await pg.inputValue('#tIn') === '');
  await reset();
  await pg.keyboard.type('4901234567894', {delay: 4}); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(350);
  ck('掃描器有送 Enter：只算一次，不會重複', JSON.stringify(await got()) === '["4901234567894"]', await got());
  await reset();
  await pg.evaluate(() => { const el = document.getElementById('tIn'); el.value = 'A04-3'; el.dispatchEvent(new Event('input')); });
  await pg.waitForTimeout(350);
  ck('一次整串注入（盤點機 Wedge）：也自動送出', JSON.stringify(await got()) === '["A04-3"]', await got());

  console.log('\n【手動打字：不自動送，按確認才送】');
  await reset();
  await pg.click('#tIn');
  await pg.keyboard.type('1234', {delay: 140});
  await pg.waitForTimeout(400);
  ck('人手打字速度：不會自己送出', (await got()).length === 0 && await pg.inputValue('#tIn') === '1234', await got());
  await pg.click('#tRow .btn-scan-ok');
  ck('按「確認」送出', JSON.stringify(await got()) === '["1234"]', await got());
  await reset();
  await pg.click('#tRow .btn-scan-ok');
  ck('空的按確認：不送', (await got()).length === 0);

  console.log('\n【掃描器模式：不跳手機鍵盤】');
  r = await pg.evaluate(() => ({im: document.getElementById('tIn').getAttribute('inputmode'), kbdShown: getComputedStyle(document.querySelector('#tRow .btn-scan-kbd')).display !== 'none'}));
  ck('預設開：inputmode=none、⌨ 鈕看得到', r.im === 'none' && r.kbdShown, r);
  await pg.click('#tRow .btn-scan-kbd');
  await pg.waitForTimeout(80);
  r = await pg.evaluate(() => ({im: document.getElementById('tIn').getAttribute('inputmode'), focus: document.activeElement.id}));
  ck('按 ⌨：這一格可以跳鍵盤、游標在框裡', r.im === null && r.focus === 'tIn', r);
  await pg.keyboard.type('AB12', {delay: 140});
  await pg.click('#tRow .btn-scan-ok');
  ck('打完送出後回到不跳鍵盤', await pg.evaluate(() => document.getElementById('tIn').getAttribute('inputmode')) === 'none');

  // iPhone 的情況：點按鈕不會把游標從輸入框拿走（桌機 Chromium 會），所以 ⌨ 自己的 blur()
  // 會打到 blur 監聽。以前那裡把空框的 _kbdOn 關掉、inputmode 改回 none——剛打開就被關掉。
  // 而且 iOS 要在點擊當下同步 focus 才跳鍵盤，所以點完「立刻」就要是對的狀態，不能等。
  console.log('\n【iPhone：游標已在框裡，按 ⌨（按鈕不搶焦點）】');
  for(const id of ['tIn', 'pickOrderInput']){
    r = await pg.evaluate(i => {
      const el = document.getElementById(i);
      el.value = ''; el._kbdOn = false; el.setAttribute('inputmode', 'none');
      const v = el.closest('.view'); if(v && !v.classList.contains('active')) gotoView(v.id.replace('view-', ''));
      el.focus();
      el.parentNode.querySelector('.btn-scan-kbd').click();   // 同步呼叫，不經過 mousedown 搶焦點
      return {im: el.getAttribute('inputmode'), focus: document.activeElement.id, on: !!el._kbdOn};
    }, id);
    ck(id + '：點完當下就可以跳鍵盤、游標在框裡（沒有被 blur 關回去）', r.im === null && r.focus === id && r.on, r);
  }
  await pg.evaluate(() => { const el = document.getElementById('pickOrderInput'); el.blur(); });
  ck('打開後沒打字就離開：回到不跳鍵盤', await pg.evaluate(() => document.getElementById('pickOrderInput').getAttribute('inputmode')) === 'none');
  await pg.evaluate(() => gotoView('home'));
  await pg.evaluate(() => gotoView('settings'));
  await pg.click('#setScanNoKbd');
  r = await pg.evaluate(() => ({im: document.getElementById('pickOrderInput').getAttribute('inputmode'), saved: localStorage.getItem('ssz_scan_nokbd'),
    kbdShown: getComputedStyle(document.querySelector('#tRow .btn-scan-kbd')).display !== 'none'}));
  ck('設定頁關掉：掃描框恢復跳鍵盤、⌨ 鈕藏起來、記住', r.im === null && r.saved === '0' && !r.kbdShown, r);
  await pg.reload();
  r = await pg.evaluate(() => ({im: document.getElementById('pickOrderInput').getAttribute('inputmode'), cb: document.getElementById('setScanNoKbd').checked}));
  ck('重新整理後還是關的', r.im === null && r.cb === false, r);

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
