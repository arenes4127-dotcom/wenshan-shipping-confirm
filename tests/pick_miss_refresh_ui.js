// 揀貨：掃到本機清單沒有的訂單號，先跟後端補抓一次再找（比照出貨掃描）
// 用法：node tests/pick_miss_refresh_ui.js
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
    const it = (sku, zh) => ({sku, baseName: '品' + sku, qty: 1, location: '', stockWs: '0', allocWs: 0, allocZh: zh, allocSp: 0, allocOm: 0, shortQty: 0});
    window.SRV = {gets: 0, orders: {
      'A0001': {orderNo: 'A0001', status: 'pending', store: 'A', shipMethod: '宅配', routingStatus: '文山', items: [it('X1', 0)]},
      'C0001': {orderNo: 'C0001', status: 'pending', store: 'A', shipMethod: '宅配', routingStatus: '文山', manualClose: '取消訂單', items: [it('X2', 0)]},
    }};
    window.rawApiGet = async () => { SRV.gets++; return {ok: true, orders: JSON.parse(JSON.stringify(SRV.orders)), staff: [{id: 'S03', name: '陳'}], version: '2026-12-08.231'}; };
    window.rawApiPost = async () => ({ok: true});
    staff = [{id: 'S03', name: '陳'}];
    orders = JSON.parse(JSON.stringify(SRV.orders));
    setCurrentStaff('S03'); opMarkConfirmed_();
    gotoView('pick'); setPickMode('single');
  });
  const flashText = () => pg.evaluate(() => { const f = document.getElementById('flash'); return f ? f.textContent : ''; });

  // 頁面開起來時自己會在背景抓一次，所以都比「掃之前／掃之後」差幾次，不比絕對次數
  await pg.waitForTimeout(500);
  const scan = code => pg.evaluate(async c => { const g0 = SRV.gets; await scanPickOrder(c); return {cur: pickCurrentOrder, gets: SRV.gets - g0}; }, code);
  console.log('【本機有的單：不打後端】');
  let r = await scan('A0001');
  ck('直接打開 A0001，沒有多打一次後端', r.cur === 'A0001' && r.gets === 0, r);

  console.log('\n【後端剛匯入的中華宅配單，本機還沒有】');
  await pg.evaluate(() => {
    pickCurrentOrder = ''; localStorage.removeItem('ssz_pick_order'); renderPickList();
    SRV.orders['2612079J10NKM9'] = {orderNo: '2612079J10NKM9', status: 'pending', store: '秀山莊', shipMethod: '新竹物流', routingStatus: '中華宅配',
      items: [{sku: '1155OD159231AS', baseName: '長褲', qty: 1, allocWs: 0, allocZh: 1, allocSp: 0, allocOm: 0, shortQty: 0}]};
  });
  r = await scan('2612079J10NKM9');
  ck('補抓一次後端後打開這張', r.cur === '2612079J10NKM9' && r.gets === 1, r);
  ck('畫面顯示成調中華', /調中華/.test(await pg.evaluate(() => document.getElementById('pickList').textContent)));

  console.log('\n【打後 4 碼：本機沒有也會補抓】');
  await pg.evaluate(() => {
    pickCurrentOrder = ''; localStorage.removeItem('ssz_pick_order'); renderPickList();
    SRV.orders['2612080NEW7788'] = {orderNo: '2612080NEW7788', status: 'pending', store: 'A', shipMethod: '宅配', routingStatus: '文山', items: [{sku: 'Y1', baseName: 'Y', qty: 1}]};
  });
  r = await scan('7788');
  ck('模糊查也找得到剛進來的單', r.cur === '2612080NEW7788' && r.gets === 1, r);

  console.log('\n【真的沒有】');
  await pg.evaluate(() => { pickCurrentOrder = ''; renderPickList(); });
  r = await scan('ZZZZ99999');
  ck('補抓後還是沒有：不打開任何單', r.cur === '' && r.gets === 1, r);
  ck('說明山物出不會匯入', /山物出/.test(await flashText()), await flashText());

  console.log('\n【人工結案的單：直接說結案原因，不打後端】');
  r = await scan('C0001');
  ck('不打開、不打後端', r.cur === '' && r.gets === 0, r);
  ck('訊息寫出結案原因', /人工結案/.test(await flashText()) && /取消訂單/.test(await flashText()), await flashText());

  console.log('\n【包貨的人已經在出貨掃描頁認領（掃描中）：照樣打得開，提醒是誰在包】');
  await pg.evaluate(() => {
    pickCurrentOrder = ''; renderPickList();
    staff = [{id: 'S03', name: '陳'}, {id: 'S06', name: '郭'}];
    window.rawApiGet = async () => { SRV.gets++; return {ok: true, orders: JSON.parse(JSON.stringify(SRV.orders)), staff: [{id: 'S03', name: '陳'}, {id: 'S06', name: '郭'}], version: '2026-12-08.231'}; };
    const o = {orderNo: '261223NCF1FWG3', status: 'scanning', claimedBy: 'S06', claimedAt: '2026-12-24T06:29:50.929Z',
      store: '青森', shipMethod: '蝦皮店到店', routingStatus: '文山', items: [{sku: '2076212T15012DS', baseName: '襪', qty: 1, location: 'B03-3'}]};
    SRV.orders[o.orderNo] = o; orders[o.orderNo] = JSON.parse(JSON.stringify(o));
  });
  r = await scan('261223NCF1FWG3');
  let ft = await flashText();
  ck('打開這張、不用多打後端', r.cur === '261223NCF1FWG3' && r.gets === 0, r);
  ck('清單上有它的品項', /2076212T15012DS|襪/.test(await pg.evaluate(() => document.getElementById('pickList').textContent)));
  ck('提醒正在包貨掃描、是誰、幾點（台北時間 14:29）', /正在包貨掃描/.test(ft) && /郭（S06）/.test(ft) && /14:29/.test(ft), ft);
  ck('不說「找不到」', !/找不到/.test(ft), ft);
  const picked = await pg.evaluate(async () => { const sent = []; window.rawApiPost = async (a, p) => { sent.push(a); return {ok: true}; };
    await handlePickScan('2076212T15012DS'); await new Promise(r => setTimeout(r, 300));
    const it = orders['261223NCF1FWG3'].items[0]; return {picked: !!it.picked, q: (pickQueue || []).length, sent}; });
  ck('掃商品照樣記成已揀', picked.picked, picked);

  console.log('\n【打後 4 碼也找得到掃描中的單】');
  await pg.evaluate(() => { pickCurrentOrder = ''; renderPickList(); });
  r = await scan('FWG3');
  ck('模糊查打開掃描中的單', r.cur === '261223NCF1FWG3', r);

  console.log('\n【抓批次：掃描中的不會被自動抓進來】');
  const batch = await pg.evaluate(() => { setPickMode('batch'); document.getElementById('pickBatchSize').value = 'all';
    startNewBatch();
    const out = pickBatch.slice(); setPickMode('single'); return out; });
  ck('批次裡沒有掃描中的單', batch.indexOf('261223NCF1FWG3') < 0 && batch.length > 0, batch);

  ck('沒有頁面錯誤', errs.length === 0, errs);
  await b.close(); _srv.close();
  if(fail){ console.log('\n失敗 ' + fail + ' 項'); process.exit(1); }
  console.log('\n介面全部通過');
})();
