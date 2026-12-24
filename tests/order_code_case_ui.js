// 訂單號大小寫、全形不一樣也找得到（出貨掃描頁、揀貨頁）
// 用法：node tests/order_code_case_ui.js
// 2026/12/24：郭慧玉掃 261223NCF1FWG3 出現「找不到此訂單」，再掃一次才認領成功。
// Caps Lock 開著時掃描槍打出來大小寫會反過來；輸入法全形模式打出來是全形。
// 假後端在頁面裡（rawApiGet），不碰真的後端。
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
  const ctx = await b.newContext({viewport: {width: 412, height: 900}, timezoneId: 'Asia/Taipei'});
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('pageerror', e => errs.push(String(e)));
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  await pg.evaluate(() => {
    window.SRV = {gets: 0, posts: [], orders: {
      '261223NCF1FWG3': {orderNo: '261223NCF1FWG3', status: 'pending', store: '青森', shipMethod: '蝦皮店到店', routingStatus: '文山',
        items: [{sku: '2076212T15012DS', baseName: '襪', name: '襪', qty: 1, location: 'B03-3'}]},
      '261223ABCDE001': {orderNo: '261223ABCDE001', status: 'pending', store: '青森', shipMethod: '宅配', routingStatus: '文山',
        items: [{sku: 'X1', baseName: 'X', name: 'X', qty: 1}]},
    }};
    window.rawApiGet = async () => { SRV.gets++; return {ok: true, orders: JSON.parse(JSON.stringify(SRV.orders)), staff: [{id: 'S06', name: '郭'}], version: '2026-12-24.256'}; };
    window.rawApiPost = async (action, payload) => { SRV.posts.push({action, payload});
      if(action === 'claimOrder') return {ok: true, order: Object.assign({}, SRV.orders[payload.orderNo], {claimedAt: new Date().toISOString()})};
      return {ok: true}; };
    staff = [{id: 'S06', name: '郭'}];
    orders = JSON.parse(JSON.stringify(SRV.orders));
    setCurrentStaff('S06'); opMarkConfirmed_();
  });
  await pg.waitForTimeout(500);
  const flashText = () => pg.evaluate(() => { const f = document.getElementById('flash'); return f ? f.textContent : ''; });

  const ship = code => pg.evaluate(async c => {
    if(current) closeScanScreen();
    gotoView('scan'); SRV.posts = []; scanResidueUntil_ = 0;
    await scanOrder(c); await new Promise(r => setTimeout(r, 200));
    return {cur: current ? current.orderNo : '', claims: SRV.posts.filter(p => p.action === 'claimOrder').map(p => p.payload.orderNo)};
  }, code);

  console.log('【出貨掃描頁】');
  let r = await ship('261223ncf1fwg3');
  ck('小寫（Caps Lock 開著）：打開正確那張、用正確寫法認領', r.cur === '261223NCF1FWG3' && r.claims.join() === '261223NCF1FWG3', r);
  r = await ship('２６１２２３ＮＣＦ１ＦＷＧ３');
  ck('全形：打開、認領', r.cur === '261223NCF1FWG3' && r.claims.join() === '261223NCF1FWG3', r);
  r = await ship(' 261223NcF1fWG3 ');
  ck('大小寫混雜、前後空白：打開', r.cur === '261223NCF1FWG3', r);

  console.log('\n【後端剛進來、本機還沒有：補抓後也不分大小寫】');
  await pg.evaluate(() => { SRV.orders['261224NEWORD99'] = {orderNo: '261224NEWORD99', status: 'pending', store: 'A', shipMethod: '宅配', routingStatus: '文山',
    items: [{sku: 'Y1', baseName: 'Y', name: 'Y', qty: 1}]}; });
  r = await ship('261224neword99');
  ck('補抓後打開、用正確寫法認領', r.cur === '261224NEWORD99' && r.claims.join() === '261224NEWORD99', r);

  console.log('\n【真的沒有：訊息提醒 Caps Lock】');
  r = await ship('261223zzzzz999');
  const ft = await flashText();
  ck('不打開', r.cur === '', r);
  ck('說找不到、並提醒小寫可能是 Caps Lock', /找不到此訂單/.test(ft) && /Caps Lock/.test(ft), ft);
  r = await ship('261223ZZZZZ999');
  ck('大寫找不到時不提 Caps Lock', !/Caps Lock/.test(await flashText()), await flashText());

  console.log('\n【揀貨頁】');
  const pick = code => pg.evaluate(async c => { if(current) closeScanScreen(); gotoView('pick'); setPickMode('single'); pickCurrentOrder = ''; renderPickList(); await scanPickOrder(c); return pickCurrentOrder; }, code);
  // 上面出貨掃描頁的認領是假後端回的，本機狀態會是掃描中；揀貨頁也打得開（見 pickOpenable_）
  ck('小寫打開正確那張', (await pick('261223abcde001')) === '261223ABCDE001');
  ck('全形打開', (await pick('２６１２２３ＡＢＣＤＥ００１')) === '261223ABCDE001');
  const sw = await pg.evaluate(async () => { gotoView('pick'); setPickMode('single'); await scanPickOrder('261223ABCDE001');
    orders['261223ABCDE001'].items.forEach(i => { i.picked = true; });   // 這張揀完了，換單不會跳「還有幾件沒點到」
    await handlePickScan('261224neword99'); await new Promise(r => setTimeout(r, 200)); return pickCurrentOrder; });
  ck('商品框掃到小寫的另一張單號：換過去', sw === '261224NEWORD99', sw);

  ck('沒有頁面錯誤', errs.length === 0, errs);
  await b.close(); _srv.close();
  if(fail){ console.log('\n失敗 ' + fail + ' 項'); process.exit(1); }
  console.log('\n介面全部通過');
})();
