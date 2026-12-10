// 只用「掃描槍」走完出貨、揀貨、調撥：每一步都只往「目前游標所在的框」打字＋Enter，不點畫面。
// 游標不在對的框＝現場掃描會掃到空氣（2026/12/10 全面檢查：進揀貨頁游標不在訂單號框）。
// 另外檢查：手機寬度下出貨核對表的「應出／已掃」和三顆按鈕都在畫面內，不用橫著滑。
// 用法：node tests/scanner_flow_ui.js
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
  const ctx = await b.newContext({viewport: {width: 412, height: 900}, hasTouch: true, isMobile: true});
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz|example\.invalid/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = [], notes = [];
  pg.on('pageerror', e => errs.push(String(e)));
  pg.on('dialog', d => { notes.push('瀏覽器對話框：' + d.message().slice(0, 80)); d.accept(); });
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  await pg.evaluate(() => {
    const it = (sku, loc, extra) => Object.assign({sku, name: '品' + sku, baseName: '品' + sku, spec: '', qty: 1, location: loc, stockWs: '3', allocWs: 1}, extra || {});
    window.SRV = {orders: {
      'O1': {orderNo: 'O1AAAA0001', status: 'pending', store: '秀山莊', shipMethod: '蝦皮店到店', date: '2026/12/10', routingStatus: '文山', items: [it('S1', 'B03-4'), it('S2', 'C01-2', {qty: 2, allocWs: 2})]},
      'O2': {orderNo: 'O2AAAA0002', status: 'pending', store: '秀山莊', shipMethod: '7-11', date: '2026/12/10', routingStatus: '文山', items: [it('S3', 'A01-1')]},
    }, posts: [], tr: [{row: 2, batchId: 'TR1', sku: 'T1', baseName: '調撥品', qty: 2, scannedQty: 0, importedAt: '2026/12/10 09:00:00', importedBy: '蔡'}]};
    Object.values(SRV.orders).forEach(o => { SRV.orders[o.orderNo] = o; }); delete SRV.orders.O1; delete SRV.orders.O2;
    window.rawApiGet = async () => ({ok: true, orders: JSON.parse(JSON.stringify(SRV.orders)), staff: [{id: 'S03', name: '陳'}], version: '2026-12-09.234'});
    window.rawApiPost = async (a, p) => {
      SRV.posts.push(a);
      if(a === 'finalizeShipment'){ SRV.orders[p.entry.orderNo].status = 'shipped'; return {ok: true}; }
      if(a === 'getTransferPending') return {ok: true, items: SRV.tr.filter(x => x.scannedQty < x.qty), recentDone: []};
      if(a === 'scanTransferBatch') return {ok: true, results: p.ops.map(op => { const t = SRV.tr.find(x => x.sku === op.sku && x.scannedQty < x.qty); if(!t) return {ok: false, reason: 'no_match', sku: op.sku}; t.scannedQty++; return {ok: true, sku: op.sku, row: t.row, scannedQty: t.scannedQty, qty: t.qty, status: t.scannedQty >= t.qty ? 'done' : 'open', baseName: t.baseName, batchId: 'TR1'}; })};
      if(a === 'markPickedBatch' || a === 'markPickDone' || a === 'claimOrder') return {ok: true};
      return {ok: true, results: []};
    };
    staff = [{id: 'S03', name: '陳'}]; setCurrentStaff('S03'); opMarkConfirmed_();
  });
  await pg.evaluate(() => refreshFromBackend(true));
  const act = () => pg.evaluate(() => (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || '');
  const scan = async (code) => { await pg.keyboard.type(code, {delay: 8}); await pg.keyboard.press('Enter'); await pg.waitForTimeout(700); };
  const log = [];
  const step = async (label, expectFocus) => { const a = await act(); const ok = !expectFocus || a === expectFocus; log.push((ok ? '  ok  ' : '  ✗✗  ') + label + '　游標：' + a + (ok ? '' : '（應該在 ' + expectFocus + '）')); };

  log.push('【出貨掃描】');
  await pg.evaluate(() => gotoView('scan')); await pg.waitForTimeout(300);
  await step('進到出貨頁', 'inputOrder');
  await scan('O1AAAA0001'); await step('掃完訂單號', 'inputBarcode');
  const vis = await pg.evaluate(() => {
    const vw = window.innerWidth, inView = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= vw + 1; };
    const row = document.querySelector('#itemTable tbody tr');
    return {qty: inView(row.querySelector('.c-mob')), btns: Array.from(row.querySelectorAll('.c-act button')).every(inView), n: row.querySelectorAll('.c-act button').length,
            text: row.querySelector('.c-mob').textContent};
  });
  log.push((vis.qty && vis.btns && vis.n >= 3 && /應出 1/.test(vis.text) ? '  ok  ' : '  ✗✗  ') + '手機寬度：應出／已掃和 ' + vis.n + ' 顆按鈕都在畫面內　' + JSON.stringify(vis));
  await scan('S1'); await step('掃完第 1 件', 'inputBarcode');
  await scan('S2'); await scan('S2'); await step('全部掃齊', 'inputFinalWaybill');
  await scan('TW268836992730'); await pg.waitForTimeout(800); await step('掃完運單（應自動完成並回到訂單號）', 'inputOrder');
  const nFin = await pg.evaluate(() => SRV.posts.filter(x => x === 'finalizeShipment').length);
  log.push((nFin === 1 ? '  ok  ' : '  ✗✗  ') + '出貨紀錄送出 ' + nFin + ' 次');
  await scan('O2AAAA0002'); await step('直接掃下一張', 'inputBarcode');
  // 掃錯商品
  await scan('XXXX'); await step('掃到不屬於這張的商品後', 'inputBarcode');


  log.push('\n【揀貨（單張）】');
  await pg.evaluate(() => { SRV.orders['O1AAAA0001'].status = 'pending'; });
  await pg.evaluate(() => gotoView('pick')); await pg.waitForTimeout(300);
  await step('進到揀貨頁', 'pickOrderInput');
  await scan('O1AAAA0001'); await step('掃完訂單號', 'pickBarcodeInput');
  await scan('S1'); await step('揀完第 1 件', 'pickBarcodeInput');
  await scan('S2'); await scan('S2'); await pg.waitForTimeout(800);
  const pd = await pg.evaluate(() => ({done: !!(orders['O1AAAA0001'] && orders['O1AAAA0001'].pickDoneAt)}));
  log.push((pd.done ? '  ok  ' : '  ✗✗  ') + '全部揀齊後自動完成');
  await step('整張揀完', 'pickOrderInput');

  log.push('\n【調撥驗收】');
  await pg.evaluate(() => gotoView('transfer')); await pg.waitForTimeout(600);
  await step('進到調撥頁', 'transferScanInput');
  await scan('T1'); await step('掃 1 件', 'transferScanInput');
  await scan('T1'); await pg.waitForTimeout(1800); await step('掃完', 'transferScanInput');

  log.push('\n【儲位頁】');
  await pg.evaluate(() => gotoView('loc')); await pg.waitForTimeout(400);
  await step('進到儲位頁', 'locSkuInput');

  console.log(log.join('\n'));
  const fail = log.filter(l => /✗✗/.test(l)).length + (errs.length ? 1 : 0) + (notes.length ? 1 : 0);
  if(errs.length) console.log('頁面錯誤：', errs);
  if(notes.length) console.log('跳出瀏覽器對話框（現場會卡住）：', notes);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
