// 調撥：以前某一天匯入、還沒收完的，一條「這天的全部放棄」（逐列呼叫 closeTransferItem）
// 用法：node tests/transfer_close_day_ui.js [截圖路徑]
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
    const now = new Date(), pad = n => String(n).padStart(2, '0');
    const today = now.getFullYear() + '/' + pad(now.getMonth() + 1) + '/' + pad(now.getDate()) + ' 09:00:00';
    const mk = (row, sku, at, by) => ({row, batchId: 'TR', sku, baseName: '品' + sku, spec: '', qty: 1, scannedQty: 0, importedAt: at, importedBy: by});
    window.SRV = {open: {}, posts: []};
    const all = [mk(2, 'A1', '2026/12/07 16:43:21', '蔡'), mk(3, 'A2', '2026/12/07 16:50:16', '黃'), mk(4, 'A3', '2026/12/07 16:54:56', '黃'),
                 mk(5, 'B1', '2026/12/08 15:16:07', '黃'), mk(6, 'T1', today, '黃')];
    all.forEach(x => SRV.open[x.row] = x);
    window.apiPost = async (a, p) => {
      SRV.posts.push([a, p]);
      if(a === 'closeTransferItem'){ if(p.row === 4 && !SRV.failedOnce){ SRV.failedOnce = true; return {ok: false, error: '系統忙碌'}; } delete SRV.open[p.row]; return {ok: true}; }
      return {ok: true, results: []};
    };
    window.loadTransferPending = async () => { transferPending = Object.values(SRV.open); transferConfirmedAt = Date.now(); renderTransferLists(); };
    window.flushTransferQueue = async () => {};
    window.confirmWithImage = async (o) => { window.__confirm = o; return true; };
    staff = [{id: 'S05', name: '蔡'}]; setCurrentStaff('S05'); opMarkConfirmed_();
    gotoView('transfer');
  });
  await pg.evaluate(() => loadTransferPending());
  let bars = await pg.$$eval('.tr-stale', els => els.map(e => e.textContent));
  ck('以前的兩天各一條（12/7 三項、12/8 一項），今天的沒有', bars.length === 2 && /12\/7 匯入.*3 項/.test(bars[0]) && /12\/8 匯入.*1 項/.test(bars[1]), bars);
  if(process.argv[2]) await pg.screenshot({path: process.argv[2]});

  console.log('\n【12/7 全部放棄（中間一項後端忙碌失敗）】');
  await pg.click('.tr-stale:has-text("12/7") button');
  await pg.waitForFunction(() => !document.querySelector('.tr-stale button[disabled]'));
  await pg.waitForTimeout(200);
  let r = await pg.evaluate(() => ({items: __confirm.items.length, title: __confirm.title,
    calls: SRV.posts.filter(p => p[0] === 'closeTransferItem').map(p => p[1].row), reason: SRV.posts.find(p => p[0] === 'closeTransferItem')[1].reason,
    left: transferPending.map(x => x.sku).sort(), flash: document.getElementById('flash').textContent}));
  ck('確認框列出 3 項', r.items === 3 && /12\/7/.test(r.title), r);
  ck('逐列呼叫放棄（2、3、4），原因寫明是整天放棄', r.calls.join(',') === '2,3,4' && /12\/7 匯入整天放棄/.test(r.reason), r);
  ck('失敗的那項（A3）留著、提示沒成功', r.left.join(',') === 'A3,B1,T1' && /沒成功/.test(r.flash), r);
  await pg.click('.tr-stale:has-text("12/7") button');
  await pg.waitForTimeout(400);
  r = await pg.evaluate(() => ({left: transferPending.map(x => x.sku).sort(), bars: Array.from(document.querySelectorAll('.tr-stale')).map(e => e.textContent)}));
  ck('再按一次：A3 也放棄，12/7 那條消失', r.left.join(',') === 'B1,T1' && r.bars.length === 1 && /12\/8/.test(r.bars[0]), r);
  ck('今天匯入的（T1）沒被動到', r.left.indexOf('T1') >= 0);

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
