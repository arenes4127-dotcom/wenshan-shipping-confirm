// 揀貨：訂單號後四碼模糊查、已揀完清單可取消完成、緩揀與調出來核驗
// 用法：node tests/pick_hold_ui.js
// 假後端在頁面裡（rawApiGet／rawApiPost 換掉），正式環境的網址一律擋掉。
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
  const ctx = await b.newContext({viewport: {width: 430, height: 900}});
  await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('pageerror', e => errs.push(String(e)));
  pg.on('dialog', d => d.accept());
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

  await pg.evaluate(() => {
    const it = (sku, loc) => ({sku, baseName: '品' + sku, spec: '', qty: 1, location: loc, stockWs: '5', stockMain: '0'});
    window.__calls = [];
    window.rawApiPost = async (action, p) => { window.__calls.push({action, p}); return {ok: true}; };
    window.rawApiGet = async () => ({ok: true, orders, staff, version: '2026-12-02.226'});
    staff = [{id: 'S03', name: '陳'}];
    orders = {
      '2612015ABC1234': {orderNo: '2612015ABC1234', status: 'pending', store: 'A店', shipMethod: '7-11', items: [it('P1', 'A01-1'), it('P2', 'A02-1')]},
      '2612015XYZ5678': {orderNo: '2612015XYZ5678', status: 'pending', store: 'B店', shipMethod: '全家', items: [it('P3', 'B01-1')]},
      '2612016QQQ5678': {orderNo: '2612016QQQ5678', status: 'pending', store: 'C店', shipMethod: '全家', items: [it('P4', 'C01-1')]},
      '2612010OLD9999': {orderNo: '2612010OLD9999', status: 'shipped'},
      '2612017DON0001': {orderNo: '2612017DON0001', status: 'pending', store: 'D店', shipMethod: '宅配', items: [it('P5', 'D01-1')],
        pickDoneAt: '2026/12/2 上午9:00:00', pickDoneBy: '陳'}
    };
    setCurrentStaff('S03'); opMarkConfirmed_();
    gotoView('pick');
    setPickMode('single');
  });
  // 換單時，上一張還有沒揀的會跳「確定要換單？」——測試一律按確定
  const okLeave = async () => { await pg.waitForTimeout(120); if(await pg.evaluate(() => document.getElementById('confirmMask').classList.contains('show'))){ await pg.click('#confirmOk'); await pg.waitForTimeout(120); } };
  // 訂單號那格在選好訂單後會收起來（一頁式），要換單就跟人一樣先按「換一張」
  const scanOrder = async code => {
    if(!(await pg.isVisible('#pickOrderInput'))){ await pg.click('#btnPickClearOrder'); await okLeave(); }
    await pg.fill('#pickOrderInput', code); await pg.press('#pickOrderInput', 'Enter'); await okLeave();
  };

  console.log('【訂單號後四碼模糊查】');
  await scanOrder('1234');
  ck('打 1234 → 只有一張符合，直接帶出 2612015ABC1234', await pg.evaluate(() => pickCurrentOrder) === '2612015ABC1234');
  await pg.waitForTimeout(120);
  ck('帶入訂單後游標在商品條碼框', await pg.evaluate(() => document.activeElement.id) === 'pickBarcodeInput');
  await scanOrder('5678');
  let r = await pg.evaluate(() => ({show: document.getElementById('pickChooseMask').classList.contains('show'),
    n: document.querySelectorAll('#pickChooseList [data-pick-choose]').length, title: document.getElementById('pickChooseTitle').textContent}));
  ck('打 5678 → 兩張符合，跳出清單讓人選', r.show && r.n === 2 && /2 張/.test(r.title), r);
  await pg.click('#pickChooseList [data-pick-choose="1"]');
  await okLeave();
  ck('選第二張 → 帶出 2612016QQQ5678', await pg.evaluate(() => pickCurrentOrder) === '2612016QQQ5678');
  await pg.waitForTimeout(120);
  ck('從清單選的也一樣：游標在商品條碼框', await pg.evaluate(() => document.activeElement.id) === 'pickBarcodeInput');
  await scanOrder('xyz5678');
  ck('不分大小寫：xyz5678 → 2612015XYZ5678', await pg.evaluate(() => pickCurrentOrder) === '2612015XYZ5678');
  await scanOrder('9999');
  r = await pg.evaluate(() => ({cur: pickCurrentOrder, flash: document.body.innerText.indexOf('找不到此訂單') >= 0}));
  ck('已出貨的單不會被模糊查到（原本那張留著）', r.cur === '2612015XYZ5678' && r.flash, r);
  await scanOrder('12');
  ck('少於 3 碼不做模糊查', await pg.evaluate(() => pickCurrentOrder) === '2612015XYZ5678');

  console.log('\n【一頁式】訂單號那格一直在；在商品框掃別張的訂單號也會換單');
  await scanOrder('xyz5678');
  r = await pg.evaluate(() => ({box: document.getElementById('pickSingleBox').style.display, clr: document.getElementById('btnPickClearOrder').style.display}));
  ck('有訂單：訂單號那格還在（可以直接掃下一張、打後 4 碼）、出現「換一張」', r.box === '' && r.clr === '', r);
  await pg.fill('#pickBarcodeInput', '2612015ABC1234'); await pg.press('#pickBarcodeInput', 'Enter'); await okLeave();
  ck('商品框掃到另一張的訂單號 → 換成那張', await pg.evaluate(() => pickCurrentOrder) === '2612015ABC1234');
  await pg.click('#btnPickClearOrder'); await okLeave();
  r = await pg.evaluate(() => ({box: document.getElementById('pickSingleBox').style.display, cur: pickCurrentOrder}));
  ck('按「換一張」：訂單號那格回來', r.box === '' && r.cur === '', r);
  await scanOrder('xyz5678');

  console.log('\n【已揀完清單：可以看、可以取消完成】');
  r = await pg.evaluate(() => ({done: document.getElementById('pickDoneCount').textContent, hold: document.getElementById('pickHoldCount').textContent}));
  ck('已揀完 1 張、緩揀 0 張', r.done === '1' && r.hold === '0', r);
  // 揀貨中狀態列收起來（小手機要看得到商品），按「換一張」就回來
  ck('揀貨中：待揀／已揀／緩揀那列收起來', !(await pg.isVisible('#btnPickShowDone')));
  await pg.click('#btnPickClearOrder'); await okLeave();
  await pg.click('#btnPickShowDone');
  r = await pg.evaluate(() => document.getElementById('pickStatusList').innerText);
  ck('清單列出 2612017DON0001、完成時間與人', /2612017DON0001/.test(r) && /陳/.test(r), r);
  await pg.click('#pickStatusList button:has-text("取消完成")');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => ({at: orders['2612017DON0001'].pickDoneAt, call: window.__calls.filter(c => c.action === 'markPickDone').pop(),
    cnt: document.getElementById('pickDoneCount').textContent}));
  ck('取消完成：送 markPickDone undo、畫面上數字歸 0', r.at === '' && r.call && r.call.p.undo === true && r.cnt === '0', r);

  console.log('\n【緩揀：先放著，等貨到再調出來核驗】');
  await scanOrder('1234');
  await pg.click('#pickDoneBar button:has-text("緩揀")');
  await pg.waitForSelector('#pickHoldMask.show');
  ck('沒選原因前「緩揀」按不下去', await pg.evaluate(() => document.getElementById('pickHoldOk').disabled));
  await pg.click('#pickHoldReasons [data-hold-reason="等調撥到貨"]');
  await pg.fill('#pickHoldNote', 'P2 從總倉調');
  await pg.click('#pickHoldOk');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => ({hold: orders['2612015ABC1234'].pickHold, call: window.__calls.filter(c => c.action === 'setPickHold').pop(),
    cnt: document.getElementById('pickHoldCount').textContent, box: document.getElementById('pickDoneBar').innerText + document.getElementById('pickList').innerText}));
  ck('記下原因、送 setPickHold、緩揀數 1', r.hold && r.hold.reason === '等調撥到貨：P2 從總倉調' && r.call && r.call.p.hold === true && r.cnt === '1', r);
  ck('這張的區塊改成「緩揀中」＋核驗完成／解除緩揀', /緩揀中/.test(r.box) && /核驗完成/.test(r.box) && /解除緩揀/.test(r.box), r.box);

  await pg.evaluate(() => { setPickMode('batch'); document.getElementById('pickBatchSize').value = 'all'; });
  await pg.click('#btnNewBatch');
  r = await pg.evaluate(() => pickBatch.slice().sort());
  ck('開新批次：緩揀的、已揀完的都不抓', r.indexOf('2612015ABC1234') < 0 && r.indexOf('2612015XYZ5678') >= 0, r);

  await pg.click('#btnPickShowHold');
  r = await pg.evaluate(() => document.getElementById('pickStatusList').innerText);
  ck('緩揀中清單：訂單號、原因、還缺幾件', /2612015ABC1234/.test(r) && /等調撥到貨/.test(r) && /還沒揀 2 件/.test(r), r);
  await pg.click('#pickStatusList button:has-text("調出來核驗")');
  await okLeave();
  r = await pg.evaluate(() => ({mode: pickMode, cur: pickCurrentOrder}));
  ck('調出來核驗：切到單張、帶出這張', r.mode === 'single' && r.cur === '2612015ABC1234', r);
  await pg.fill('#pickBarcodeInput', 'P1'); await pg.press('#pickBarcodeInput', 'Enter');
  await pg.fill('#pickBarcodeInput', 'P2'); await pg.press('#pickBarcodeInput', 'Enter');
  await pg.waitForTimeout(250);
  r = await pg.evaluate(() => ({o: orders['2612015ABC1234'], hold: document.getElementById('pickHoldCount').textContent, done: document.getElementById('pickDoneCount').textContent,
    call: window.__calls.filter(c => c.action === 'markPickDone').pop()}));
  ck('逐件核驗到全部揀齊：自動完成（不用按）、緩揀自動解除', !!r.o.pickDoneAt && !r.o.pickHold && r.hold === '0' && r.done === '1' && r.call.p.orderNo === '2612015ABC1234' && !r.call.p.undo, r);
  await pg.evaluate(() => { document.getElementById('pickHideDone').checked = false; }); await pg.evaluate(() => renderPickList());
  await pg.click('#pickList .card:has-text("P2")');
  await pg.waitForTimeout(250);
  await pg.evaluate(() => { document.getElementById('pickHideDone').checked = true; }); await pg.evaluate(() => renderPickList());
  r = await pg.evaluate(() => ({at: orders['2612015ABC1234'].pickDoneAt, call: window.__calls.filter(c => c.action === 'markPickDone').pop()}));
  ck('揀齊後又把一件改回沒揀：自動取消完成', r.at === '' && r.call.p.undo === true, r);

  console.log('\n【數量多：掃一次算一件，少的話用緩揀・數量不足】');
  await pg.evaluate(() => {
    orders['2612018MANY003'] = {orderNo: '2612018MANY003', status: 'pending', store: 'E店', shipMethod: '宅配',
      items: [{sku: 'Q3', baseName: '品Q3', qty: 3, location: 'E01-1', stockWs: '9'}, {sku: 'Q1', baseName: '品Q1', qty: 1, location: 'E01-2', stockWs: '9'}]};
  });
  await scanOrder('MANY003');
  await pg.evaluate(() => { document.getElementById('pickHideDone').checked = false; }); await pg.evaluate(() => renderPickList());   // 揀齊的卡片也要看得到才按得到 −
  await pg.fill('#pickBarcodeInput', 'Q3'); await pg.press('#pickBarcodeInput', 'Enter');
  await pg.fill('#pickBarcodeInput', 'Q3'); await pg.press('#pickBarcodeInput', 'Enter');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => { const it = orders['2612018MANY003'].items[0]; return {picked: it.picked, pq: itemPickedQty(it),
    card: document.querySelector('#pickList .pk-qty b').textContent, op: window.__calls.length, q: pickQueue.slice(-1)[0]}; });
  ck('掃兩次：已揀 2／3、還不算揀齊', r.picked === false && r.pq === 2 && r.card === '2／3', r);
  ck('送後端時帶 n=2（部分揀）', r.q && r.q.n === 2 && r.q.qty === 3, r.q);
  await pg.click('#pickList .pk-qty button:has-text("＋")');
  await pg.waitForTimeout(100);
  ck('按＋：3／3 揀齊', await pg.evaluate(() => orders['2612018MANY003'].items[0].picked === true));
  await pg.click('#pickList .card:has-text("Q3") .pk-qty button:has-text("−")');
  await pg.waitForTimeout(100);
  ck('按−：回到 2／3', await pg.evaluate(() => itemPickedQty(orders['2612018MANY003'].items[0])) === 2);
  await pg.fill('#pickBarcodeInput', 'Q1'); await pg.press('#pickBarcodeInput', 'Enter');
  await pg.waitForTimeout(150);
  ck('其他品項揀齊、Q3 還少 1 件：不會自動完成', await pg.evaluate(() => !orders['2612018MANY003'].pickDoneAt));
  await pg.click('#pickDoneBar button:has-text("緩揀")');
  await pg.waitForSelector('#pickHoldMask.show');
  r = await pg.evaluate(() => document.getElementById('pickHoldInfo').textContent);
  ck('緩揀框列出少的：Q3 已揀 2／3（少 1）', /Q3 已揀 2／3（少 1）/.test(r), r);
  await pg.click('#pickHoldReasons [data-hold-reason="數量不足"]');
  await pg.click('#pickHoldOk');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => orders['2612018MANY003'].pickHold);
  ck('選「數量不足」沒補充說明：自動帶入少幾件', r && r.reason === '數量不足：Q3 已揀 2／3（少 1）', r);
  await pg.click('#pickList .card:has-text("Q3") .pk-qty button:has-text("＋")');
  await pg.waitForTimeout(250);
  r = await pg.evaluate(() => orders['2612018MANY003']);
  ck('貨補到了按＋揀齊：自動完成、緩揀解除', !!r.pickDoneAt && !r.pickHold, {at: r.pickDoneAt, hold: r.pickHold});

  console.log('\n【點選確認的不消失】反灰薄霧排到最下面，整張揀完才收起來，保留查看已揀');
  await pg.evaluate(() => { document.getElementById('pickHideDone').checked = true; });
  await pg.evaluate(() => {
    orders['2612019TAP0003'] = {orderNo: '2612019TAP0003', status: 'pending', store: 'F店', shipMethod: '宅配',
      items: ['T1', 'T2', 'T3'].map((k, i) => ({sku: k, baseName: '品' + k, qty: 1, location: 'F0' + (i + 1) + '-1', stockWs: '3'}))};
  });
  await scanOrder('TAP0003');
  await pg.click('#pickList .card:has-text("T1")');
  await pg.waitForTimeout(150);
  r = await pg.evaluate(() => { const cards = Array.from(document.querySelectorAll('#pickList .card[onclick*="togglePick"]'));
    return {order: cards.map(c => c.querySelector('.sku-badge').textContent), done: cards.map(c => c.classList.contains('pk-done')),
      tag: (document.querySelector('#pickList .pk-done .pk-done-tag') || {}).textContent, head: document.getElementById('pickList').innerText.indexOf('已揀 1 項') >= 0}; });
  ck('點了 T1：沒消失，排到最下面、反灰', JSON.stringify(r.order) === '["T2","T3","T1"]' && JSON.stringify(r.done) === '[false,false,true]', r);
  ck('已揀區有標題、卡片標「✅ 已揀　F01-1」', r.head && r.tag === '✅ 已揀　F01-1', r);
  await pg.click('#pickList .card.pk-done:has-text("T1")');
  await pg.waitForTimeout(150);
  ck('點反色的卡片：改回沒揀、回到原位', await pg.evaluate(() => !document.querySelector('#pickList .pk-done') && !orders['2612019TAP0003'].items[0].picked));
  for(const k of ['T1', 'T2', 'T3']){ await pg.click('#pickList .card:not(.pk-done):has-text("' + k + '")'); await pg.waitForTimeout(120); }
  await pg.waitForTimeout(150);
  r = await pg.evaluate(() => ({cards: document.querySelectorAll('#pickList .card[onclick*="togglePick"]').length, txt: document.getElementById('pickList').innerText, at: orders['2612019TAP0003'].pickDoneAt}));
  ck('三件都點完：自動完成、清單收起來', r.cards === 0 && /都揀完了/.test(r.txt) && !!r.at, r);
  ck('這張揀完：游標回到訂單號框，直接掃下一張', await pg.evaluate(() => document.activeElement.id) === 'pickOrderInput');
  ck('收起來後保留「🔍 查看已揀 3 項」鍵', /查看已揀 3 項/.test(r.txt), r.txt);
  await pg.click('#pickList button:has-text("查看已揀")');
  await pg.waitForTimeout(120);
  r = await pg.evaluate(() => ({n: document.querySelectorAll('#pickList .card.pk-done').length,
    mist: (() => { const c = document.querySelector('#pickList .card.pk-done'); const cs = getComputedStyle(c); return cs.filter.indexOf('grayscale') >= 0 && Number(cs.opacity) < 0.8; })()}));
  ck('按查看已揀：3 張已揀卡片出來（反灰薄霧）', r.n === 3 && r.mist, r);
  await pg.click('#pickList .card.pk-done:has-text("T2")');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => ({t2: orders['2612019TAP0003'].items[1].picked, at: orders['2612019TAP0003'].pickDoneAt, top: document.querySelector('#pickList .card[onclick*="togglePick"] .sku-badge').textContent}));
  ck('修改揀貨單：T2 改回沒揀、自動取消完成、T2 回到上面', r.t2 === false && r.at === '' && r.top === 'T2', r);
  await pg.click('#pickList button:has-text("收起")');
  await pg.waitForTimeout(120);
  r = await pg.evaluate(() => ({done: document.querySelectorAll('#pickList .card.pk-done').length, txt: document.getElementById('pickList').innerText}));
  ck('揀貨中也可以把已揀區收起來，留「查看已揀 2 項」', r.done === 0 && /查看已揀 2 項/.test(r.txt), r);

  console.log('\n【首頁揀貨進度】完成揀貨／未完成／緩揀中');
  r = await pg.evaluate(async () => {
    await gotoView('home');
    const pend = Object.values(orders).filter(o => o.status === 'pending' && !isManuallyClosed(o));
    const want = {done: pend.filter(o => o.pickDoneAt).length, hold: pend.filter(o => o.pickHold && !o.pickDoneAt).length};
    want.todo = pend.length - want.done - want.hold;
    const t = id => Number(document.getElementById(id).textContent);
    return {want, got: {done: t('statPickDone'), hold: t('statPickHold'), todo: t('statPickTodo')}};
  });
  ck('首頁三格數字跟訂單一致', JSON.stringify(r.want) === JSON.stringify({done: r.got.done, hold: r.got.hold, todo: r.got.todo}) && r.want.done > 0, r);
  await pg.click('#statPickDone');
  await pg.waitForTimeout(200);
  r = await pg.evaluate(() => ({view: document.querySelector('.view.active').id, tab: pickStatusTab, list: document.getElementById('pickStatusList').style.display}));
  ck('點「完成揀貨」：到揀貨頁、打開已揀完清單', r.view === 'view-pick' && r.tab === 'done' && r.list === '', r);

  console.log('\n【緩揀送不出去】退回原狀');
  await pg.evaluate(() => { window.rawApiPost = async (action) => { if(action === 'setPickHold') throw new Error('Failed to fetch'); return {ok: true}; }; });
  await scanOrder('2612016QQQ5678');
  await pg.click('#pickDoneBar button:has-text("緩揀")');
  await pg.click('#pickHoldReasons [data-hold-reason="找不到商品"]');
  await pg.click('#pickHoldOk');
  await pg.waitForTimeout(300);
  ck('網路失敗：緩揀退回、提示再按一次', await pg.evaluate(() => !orders['2612016QQQ5678'].pickHold && document.body.innerText.indexOf('緩揀沒有記錄下來') >= 0));

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
