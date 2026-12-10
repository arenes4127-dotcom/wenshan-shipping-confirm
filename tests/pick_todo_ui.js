// 揀貨：「📋 待揀」清單——沒有紙本出貨單也能點開一張開始揀；首頁「未完成揀貨」直接打開這份清單；
// 進揀貨頁游標就在訂單號框（掃描槍不用先點）
// 用法：node tests/pick_todo_ui.js [截圖路徑]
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
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz|example\.invalid/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('pageerror', e => errs.push(String(e)));
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  await pg.evaluate(() => {
    const it = (sku, extra) => Object.assign({sku, baseName: '品' + sku, qty: 1, location: 'B03-4', stockWs: '3', allocWs: 1}, extra || {});
    window.rawApiPost = async () => ({ok: true});
    orders = {
      'N2': {orderNo: 'N2', status: 'pending', store: 'A', shipMethod: '宅配', date: '2026/12/10', items: [it('A'), it('B')]},
      'N1': {orderNo: 'N1', status: 'pending', store: 'A', shipMethod: '7-11', date: '2026/12/9', items: [it('C', {picked: true}), it('D')]},
      'N3': {orderNo: 'N3', status: 'pending', store: 'A', shipMethod: '宅配', date: '2026/12/10', items: [it('E', {allocWs: 0, allocZh: 1})]},
      'D1': {orderNo: 'D1', status: 'pending', store: 'A', date: '2026/12/9', pickDoneAt: '2026/12/10 10:00', items: [it('F', {picked: true})]},
      'H1': {orderNo: 'H1', status: 'pending', store: 'A', date: '2026/12/9', pickHold: {reason: '找不到商品'}, items: [it('G')]},
      'S1': {orderNo: 'S1', status: 'shipped', store: 'A', date: '2026/12/9', items: [it('H')]},
      'M1': {orderNo: 'M1', status: 'pending', manualClose: '取消訂單', store: 'A', date: '2026/12/9', items: [it('I')]},
    };
    staff = [{id: 'S03', name: '陳'}]; setCurrentStaff('S03'); opMarkConfirmed_();
    pickCurrentOrder = ''; localStorage.removeItem('ssz_pick_order');
  });
  await pg.evaluate(() => gotoView('pick'));
  await pg.waitForTimeout(250);
  ck('進揀貨頁：游標在訂單號框', await pg.evaluate(() => document.activeElement.id) === 'pickOrderInput');
  let r = await pg.evaluate(() => ({todo: document.getElementById('pickTodoCount').textContent, done: document.getElementById('pickDoneCount').textContent, hold: document.getElementById('pickHoldCount').textContent}));
  ck('待揀 3（N1、N2、N3）、已揀 1、緩揀 1；已出貨與人工結案不算', r.todo === '3' && r.done === '1' && r.hold === '1', r);

  await pg.click('#btnPickShowTodo');
  r = await pg.evaluate(() => Array.from(document.querySelectorAll('#pickStatusList .card')).map(c => c.textContent));
  ck('清單照日期排：12/9 的 N1 在最前', r.length === 3 && /^N1/.test(r[0]) && /^N2/.test(r[1]) && /^N3/.test(r[2]), r);
  ck('揀到一半的標出已揀幾項；調撥未到的標出來', /已揀 1 項/.test(r[0]) && /調撥未到 1 項/.test(r[2]), r);
  if(process.argv[2]) await pg.screenshot({path: process.argv[2]});
  await pg.click('#pickStatusList .card:has-text("N2") button');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => ({cur: pickCurrentOrder, listShown: document.getElementById('pickStatusList').style.display !== 'none', focus: document.activeElement.id}));
  ck('點「開始揀這張」：打開 N2、清單收起、游標在商品條碼框', r.cur === 'N2' && !r.listShown && r.focus === 'pickBarcodeInput', r);

  console.log('\n【首頁「未完成揀貨」】');
  await pg.evaluate(() => { pickCurrentOrder = ''; gotoView('home'); });
  await pg.click('.stat-tile:has(#statPickTodo)');
  await pg.waitForTimeout(250);
  r = await pg.evaluate(() => ({view: document.querySelector('.view.active').id, tab: pickStatusTab, n: document.querySelectorAll('#pickStatusList .card').length}));
  ck('點首頁「未完成揀貨」：到揀貨頁、直接打開待揀清單', r.view === 'view-pick' && r.tab === 'todo' && r.n === 3, r);

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
