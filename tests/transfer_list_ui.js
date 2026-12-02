// 調撥驗收：一份清單，還沒收齊的在上面，今天已完成的反灰排到下面
// 用法：node tests/transfer_list_ui.js [截圖路徑]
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

  const r = await pg.evaluate(() => {
    gotoView('transfer');
    const mk = (sku, qty, sc, extra) => Object.assign({row: 2, sku, baseName: '調撥品' + sku, spec: '', qty, scannedQty: sc, importedBy: '陳', importedAt: '2026/12/02 09:00'}, extra || {});
    transferPending = [mk('P1', 3, 1), mk('P2', 2, 0)];
    transferDone = [mk('D1', 1, 1), mk('D2', 4, 4)];
    transferConfirmedAt = Date.now(); transferLoadError = '';
    renderTransferLists();
    const rows = Array.from(document.querySelectorAll('#view-transfer .tr-row'));
    const head = document.querySelector('.tr-done-head');
    return {order: rows.map(x => x.querySelector('.sku-badge').textContent + (x.classList.contains('done') ? '*' : '')),
      gray: rows.filter(x => x.classList.contains('done')).every(x => getComputedStyle(x).filter.indexOf('grayscale') >= 0),
      headAfterPending: !!head && rows[1].compareDocumentPosition(head) === Node.DOCUMENT_POSITION_FOLLOWING && head.compareDocumentPosition(rows[2]) === Node.DOCUMENT_POSITION_FOLLOWING,
      head: head ? head.textContent : '', counts: document.getElementById('transferPendingCount').textContent + '/' + document.getElementById('transferDoneCount').textContent,
      sameCard: document.getElementById('transferPendingList').parentNode === document.getElementById('transferDoneList').parentNode,
      doneBtns: rows.filter(x => x.classList.contains('done')).map(x => x.querySelectorAll('button').length).join(','),
      tag: rows[2].querySelector('.tr-done-tag') ? rows[2].querySelector('.tr-done-tag').textContent : ''};
  });
  ck('同一份清單：待驗收在上、已完成排在下面', r.order.join(',') === 'P1,P2,D1*,D2*' && r.sameCard, r);
  ck('已完成的反灰（grayscale）、標「✅ 已完成」', r.gray && r.tag === '✅ 已完成', r);
  ck('中間有「今天已完成 2 項」分隔', r.headAfterPending && r.head.indexOf('今天已完成 2 項') >= 0, r);
  ck('標題數字：待驗收 2、已完成 2', r.counts === '2/2', r);
  ck('已完成的不顯示動作按鈕', r.doneBtns === '0,0', r);

  const r2 = await pg.evaluate(() => { transferPending = []; renderTransferLists();
    return {txt: document.getElementById('transferPendingList').textContent, done: document.querySelectorAll('.tr-row.done').length}; });
  ck('全部收完：上面說沒有待驗收，已完成的照樣列在下面', r2.txt.indexOf('目前沒有待驗收') >= 0 && r2.done === 2, r2);
  const r3 = await pg.evaluate(() => { transferDone = []; renderTransferLists(); return document.getElementById('transferDoneList').innerHTML; });
  ck('今天還沒完成任何一項：下面整段不顯示', r3 === '', r3);

  if(process.argv[2]){
    await pg.evaluate(() => { const mk = (sku, qty, sc, n) => ({row: 2, sku, baseName: n, spec: '', qty, scannedQty: sc, importedBy: '陳', importedAt: '2026/12/02 09:00'});
      transferPending = [mk('2076262A3601A02', 3, 1, '冰絲魔術頭巾 黃昏大地'), mk('1020MB2104823BXS', 2, 0, 'mont-bell Pear Skin Cotton T 牙白/XS')];
      transferDone = [mk('3076213P65701A', 1, 1, '挪車電話牌 胡桃木紳士灰'), mk('2076232R3005F', 4, 4, '美式速乾棒球帽 軍綠色')];
      try{ staff = [{id: 'S09', name: '黃韋森'}]; setCurrentStaff('S09'); opMarkConfirmed_(); }catch(e){}
      renderTransferLists(); window.scrollTo(0, 0); });
    await pg.setViewportSize({width: 412, height: 1250});
    await pg.screenshot({path: process.argv[2], fullPage: true});
  }
  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
