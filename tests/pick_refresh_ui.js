// 揀貨：點卡片確認後，背景刷新拿到「還沒寫進去的舊資料」也不能把它蓋回未確認
// 用法：node tests/pick_refresh_ui.js
// 假後端在頁面裡：SRV 是後端的訂單資料，點件要等送出（2.5 秒）＋寫入（這裡可以控制慢）才會進到 SRV。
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
    const it = (sku, loc) => ({sku, baseName: '品' + sku, qty: 1, location: loc, stockWs: '3'});
    window.SRV = {orders: {'2612020REF0001': {orderNo: '2612020REF0001', status: 'pending', store: 'A', shipMethod: '宅配', items: [it('R1', 'A01-1'), it('R2', 'A02-1')]}},
      writeDelay: 0, posts: []};
    window.rawApiGet = async () => ({ok: true, orders: JSON.parse(JSON.stringify(SRV.orders)), staff: [{id: 'S03', name: '陳'}], version: '2026-12-02.227'});
    window.rawApiPost = async (action, p) => {
      SRV.posts.push(action);
      await new Promise(r => setTimeout(r, SRV.writeDelay));
      const o = SRV.orders[p.orderNo || (p.ops && p.ops[0] && p.ops[0].orderNo)];
      if(action === 'markPickedBatch') p.ops.forEach(op => { const i = SRV.orders[op.orderNo].items.find(x => x.sku === op.sku);
        if(op.action === 'unpick'){ i.picked = false; delete i.pickedQty; } else if(op.n){ i.picked = false; i.pickedQty = op.n; } else i.picked = true; });
      if(action === 'markPickDone'){ o.pickDoneAt = p.undo ? '' : p.time; o.pickDoneBy = p.undo ? '' : p.pickerName; }
      return {ok: true};
    };
    staff = [{id: 'S03', name: '陳'}];
    orders = JSON.parse(JSON.stringify(SRV.orders));
    setCurrentStaff('S03'); opMarkConfirmed_();
    gotoView('pick'); setPickMode('single');
    pickCurrentOrder = '2612020REF0001'; renderPickList();
  });
  const picked = sku => pg.evaluate(s => orders['2612020REF0001'].items.find(i => i.sku === s).picked === true, sku);
  const refresh = () => pg.evaluate(async () => { await refreshFromBackend(true, true); renderPickList(); });

  console.log('【點完馬上被刷新】還沒送出（2.5 秒內）');
  await pg.click('#pickList .card:has-text("R1")');
  await refresh();
  ck('刷新拿到舊資料：R1 還是已確認', await picked('R1'));
  ck('畫面上 R1 在已揀區', await pg.evaluate(() => !!document.querySelector('#pickList .card.pk-done')));

  console.log('\n【送出去了但後端還在寫】');
  await pg.evaluate(() => { SRV.writeDelay = 2500; });
  await pg.waitForTimeout(2700);                 // 佇列已經送出，後端還沒寫完
  ck('後端還沒有 R1', await pg.evaluate(() => !SRV.orders['2612020REF0001'].items[0].picked));
  await refresh();
  ck('這時刷新：R1 還是已確認', await picked('R1'));
  await pg.waitForTimeout(2600);                 // 寫完了
  await refresh();
  ck('後端寫好了：R1 已確認、暫存拿掉', await picked('R1') && await pg.evaluate(() => !pickOverlay['i|2612020REF0001|R1']));

  console.log('\n【改回未確認也一樣不會被蓋掉】');
  await pg.evaluate(() => { SRV.writeDelay = 0; });
  await pg.evaluate(() => { document.getElementById('pickHideDone').checked = false; }); await pg.evaluate(() => renderPickList());
  await pg.click('#pickList .card.pk-done:has-text("R1")');
  await refresh();
  ck('點回未確認、馬上刷新：R1 還是未確認', !(await picked('R1')));
  await pg.waitForTimeout(2800);
  await refresh();
  ck('送完、刷新：一致', !(await picked('R1')) && await pg.evaluate(() => !SRV.orders['2612020REF0001'].items[0].picked));

  console.log('\n【全部揀齊自動完成，也不會被刷新蓋掉】');
  await pg.click('#pickList .card:has-text("R1")');
  await pg.click('#pickList .card:has-text("R2")');
  await pg.waitForTimeout(100);
  await refresh();
  let r = await pg.evaluate(() => ({at: orders['2612020REF0001'].pickDoneAt, r1: orders['2612020REF0001'].items[0].picked, r2: orders['2612020REF0001'].items[1].picked}));
  ck('刷新後：兩件都已確認、揀貨完成還在', !!r.at && r.r1 && r.r2, r);

  console.log('\n【別台改過、而且已經過了 2 分鐘】以後端為準');
  await pg.waitForTimeout(2800); await refresh();
  await pg.evaluate(() => { SRV.orders['2612020REF0001'].items[1].picked = false; pickOverlaySet_('i|2612020REF0001|R2', {picked: true, pq: 0}); pickOverlay['i|2612020REF0001|R2'].t = Date.now() - 200000; });
  await refresh();
  ck('超過 2 分鐘、也沒在待送佇列：照後端（R2 未確認）', !(await picked('R2')));

  console.log('\n【重新整理頁面前還有沒送出的】');
  await pg.evaluate(() => { pickQueue = [{orderNo: '2612020REF0001', sku: 'R2', action: 'pick', pickerId: 'S03', qty: 1}]; saveJSON(LS.pickQueue, pickQueue); });
  await pg.evaluate(() => { localStorage.setItem('__srv', JSON.stringify(SRV.orders)); });
  await pg.reload();
  await pg.evaluate(() => {
    window.SRV = {orders: JSON.parse(localStorage.getItem('__srv')), writeDelay: 999999, posts: []};
    window.rawApiGet = async () => ({ok: true, orders: JSON.parse(JSON.stringify(SRV.orders)), staff: [{id: 'S03', name: '陳'}], version: '2026-12-02.227'});
    window.rawApiPost = async () => new Promise(() => {});
  });
  await refresh();
  ck('重開後第一次刷新：還沒送出的 R2 仍是已確認', await picked('R2'));

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
