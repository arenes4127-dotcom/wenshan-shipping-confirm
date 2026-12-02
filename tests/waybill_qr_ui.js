// 掃超商運單 QR（好幾行、很長）完成出貨：不能只收第一行、剩下的不能被當成訂單號去後端重抓（現場：確認出貨卡很久）
// 用法：node tests/waybill_qr_ui.js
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
  await pg.addInitScript(() => {
    localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'}));
    localStorage.setItem('ssz_current_staff', 'S06');
  });
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  await pg.evaluate(() => {
    const mk = no => ({orderNo: no, date: '2026/12/02', store: '蝦皮', status: 'pending', items: [{sku: 'A1', name: '水壺', baseName: '水壺', spec: '', qty: 1}]});
    window.__orders = {'2612020QRA0001': mk('2612020QRA0001'), '2612020QRA0002': mk('2612020QRA0002')};
    window.__gets = 0; window.__posts = [];
    window.rawApiGet = async () => { window.__gets++; await new Promise(r => setTimeout(r, 300)); return {ok: true, orders: JSON.parse(JSON.stringify(window.__orders)), staff: [{id: 'S06', name: '郭'}], version: '2026-12-02.229'}; };
    window.rawApiPost = async (action, p) => { window.__posts.push({action, waybill: p && p.entry && p.entry.waybill}); return {ok: true}; };
    window.__flashes = []; const of = window.flash; window.flash = function(k, t){ window.__flashes.push(t); return of.apply(this, arguments); };
  });
  await pg.evaluate(() => refreshFromBackend(true));
  await pg.evaluate(() => { staff = [{id: 'S06', name: '郭'}]; currentStaffId = 'S06'; opMarkConfirmed_(); gotoView('scan'); });

  console.log('【超商 QR：三行、掃描器每行送 Enter】');
  await pg.evaluate(async () => { await scanOrder('2612020QRA0001'); });
  await pg.waitForFunction(() => current && current.items, null, {timeout: 3000});
  await pg.evaluate(() => scanShipmentBarcode('A1'));
  await pg.waitForFunction(() => document.getElementById('completeBox').style.display !== 'none', null, {timeout: 3000});
  const gets0 = await pg.evaluate(() => window.__gets);
  await pg.focus('#inputFinalWaybill');
  // 掃描器速度：每字 3ms，行與行之間 Enter；第二行中間停 120ms（藍牙緩衝常見）
  await pg.keyboard.type('F12345678901', {delay: 3}); await pg.keyboard.press('Enter');
  await pg.keyboard.type('7-11|160745|', {delay: 3}); await pg.waitForTimeout(120); await pg.keyboard.type('TW00123', {delay: 3}); await pg.keyboard.press('Enter');
  await pg.keyboard.type('20261202', {delay: 3}); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(1200);
  // 掃描器在完成後還有殘留（例如結尾多送一行）也不能被當成訂單去查
  await pg.keyboard.type('END', {delay: 3}); await pg.keyboard.press('Enter');
  await pg.waitForTimeout(500);
  const r = await pg.evaluate(() => ({log: log[0] && log[0].orderNo, waybill: log[0] && log[0].waybill, status: orders['2612020QRA0001'].status,
    gets: window.__gets, flashes: window.__flashes.slice(), orderBox: document.getElementById('inputOrder').value}));
  ck('整串收完才送出：運單＝三行接起來', r.waybill === 'F12345678901 7-11|160745|TW00123 20261202', r);
  ck('只出了一次貨、這張狀態是已出貨', r.log === '2612020QRA0001' && r.status === 'shipped', r);
  ck('沒有因為殘留的字去後端重抓', r.gets === gets0, {before: gets0, after: r.gets});
  ck('沒有跳「找不到此訂單」', !r.flashes.some(t => /找不到此訂單/.test(t)), r.flashes);

  console.log('\n【單行運單（一般條碼）照樣很快】');
  await pg.waitForTimeout(1600);
  await pg.evaluate(async () => { await scanOrder('2612020QRA0002'); });
  await pg.waitForFunction(() => current && current.items, null, {timeout: 3000});
  await pg.evaluate(() => scanShipmentBarcode('A1'));
  await pg.focus('#inputFinalWaybill');
  const t0 = Date.now();
  await pg.keyboard.type('TW1234567890', {delay: 3}); await pg.keyboard.press('Enter');
  await pg.waitForFunction(() => orders['2612020QRA0002'].status === 'shipped', null, {timeout: 3000});
  const dt = Date.now() - t0;
  ck('單行運單：收到 Enter 後 1 秒內完成（等 0.4 秒確定掃完）', dt < 1000, dt);
  const wb2 = await pg.evaluate(() => log.map(l => l.orderNo + ':' + l.waybill));
  ck('運單號正確', wb2[0] === '2612020QRA0002:TW1234567890', wb2);

  console.log('\n【訂單號框掃到不像訂單號的東西】');
  await pg.waitForTimeout(1600);
  const g1 = await pg.evaluate(() => window.__gets);
  await pg.evaluate(async () => { window.__flashes = []; await scanOrder('7-11|160745|TW00123 20261202'); });
  const r2 = await pg.evaluate(() => ({gets: window.__gets, flashes: window.__flashes.slice()}));
  ck('不去後端重抓，直接說「這不是訂單號」', r2.gets === g1 && r2.flashes.some(t => /這不是訂單號/.test(t)), r2);
  await pg.evaluate(async () => { window.__flashes = []; await scanOrder('2612020ZZZ9999'); });
  ck('像訂單號但本機沒有：照舊去後端補抓一次', await pg.evaluate(() => window.__gets) === g1 + 1);

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
