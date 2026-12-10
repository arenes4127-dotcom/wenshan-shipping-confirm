// 手機返回鍵／Esc：關掉最上層的彈出視窗，不會離開 APP；用按鈕關的不會留下多餘的瀏覽紀錄
// 用法：node tests/back_button_ui.js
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
  const base = 'http://127.0.0.1:' + _srv.address().port;
  await pg.goto(base + '/tests/');   // 先有一頁「上一頁」：返回鍵要是沒被攔下，就會回到這裡
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto(base + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  await pg.evaluate(() => { window.rawApiPost = async () => ({ok: true}); staff = [{id: 'S03', name: '陳'}, {id: 'S09', name: '杜'}]; setCurrentStaff('S03'); opMarkConfirmed_(); });
  const onApp = () => pg.evaluate(() => /index\.html/.test(location.pathname));
  const shown = id => pg.evaluate(id => document.getElementById(id).classList.contains('show'), id);

  console.log('【確認框：返回鍵＝取消】');
  let p = pg.evaluate(() => confirmWithImage({title: '測試', lines: [{text: 'x'}], okText: '確定'}).then(v => window.__r = v));
  await pg.waitForTimeout(100);
  await pg.goBack({waitUntil: 'commit'}).catch(() => {});
  await pg.waitForTimeout(250);
  ck('視窗關了、還在 APP、回傳「取消」', !(await shown('confirmMask')) && await onApp() && await pg.evaluate(() => window.__r === false));

  console.log('\n【Esc 也一樣】');
  pg.evaluate(() => confirmWithImage({title: '測試2', lines: [{text: 'x'}], okText: '確定'}).then(v => window.__r2 = v));
  await pg.waitForTimeout(100);
  await pg.keyboard.press('Escape');
  await pg.waitForTimeout(250);
  ck('Esc 關掉確認框', !(await shown('confirmMask')) && await pg.evaluate(() => window.__r2 === false) && await onApp());

  console.log('\n【用按鈕關：不會留下多餘紀錄】');
  pg.evaluate(() => confirmWithImage({title: '測試3', lines: [{text: 'x'}], okText: '確定'}).then(v => window.__r3 = v));
  await pg.waitForTimeout(100);
  await pg.click('#confirmOk');
  await pg.waitForTimeout(250);
  ck('按確定：關掉、回傳 true、瀏覽紀錄退回', !(await shown('confirmMask')) && await pg.evaluate(() => window.__r3 === true && !(history.state && history.state.sszMask)));
  await pg.goBack({waitUntil: 'commit'}).catch(() => {});
  await pg.waitForTimeout(300);
  ck('這時再按返回：真的回到上一頁（沒有卡一個空的返回）', !(await onApp()));
  await pg.goForward(); await pg.waitForTimeout(300);
  await pg.evaluate(() => { window.rawApiPost = async () => ({ok: true}); staff = [{id: 'S03', name: '陳'}, {id: 'S09', name: '杜'}]; setCurrentStaff('S03'); opMarkConfirmed_(); });

  console.log('\n【兩層視窗：返回只關最上面那層】');
  await pg.evaluate(() => { document.getElementById('sibMask').classList.add('show'); });
  await pg.waitForTimeout(50);
  pg.evaluate(() => confirmWithImage({title: '上層', lines: [{text: 'x'}], okText: '確定'}));
  await pg.waitForTimeout(100);
  await pg.goBack({waitUntil: 'commit'}).catch(() => {});
  await pg.waitForTimeout(250);
  ck('第一次返回：確認框關、下面那層還在', !(await shown('confirmMask')) && await shown('sibMask'));
  await pg.goBack({waitUntil: 'commit'}).catch(() => {});
  await pg.waitForTimeout(250);
  ck('第二次返回：下面那層也關、還在 APP', !(await shown('sibMask')) && await onApp());

  console.log('\n【各種視窗都關得掉】');
  for(const id of ['shelfMask', 'recordLocPickMask', 'clearLocPickMask', 'priceQueryMask', 'qrMask', 'findMask', 'pickChooseMask', 'pickHoldMask', 'lblMask', 'lblPreviewMask', 'tbindMask', 'countQtyMask', 'cameraMask']){
    await pg.evaluate(id => document.getElementById(id).classList.add('show'), id);
    await pg.waitForTimeout(60);
    await pg.goBack({waitUntil: 'commit'}).catch(() => {});
    await pg.waitForTimeout(200);
    ck(id + '：返回鍵關掉、還在 APP', !(await shown(id)) && await onApp());
  }

  console.log('\n【操作人員確認：多了「取消這個動作」，返回鍵也能取消】');
  await pg.evaluate(() => { window.__did = 0; opShowMask_(); opPendingRetry = () => { window.__did++; }; });
  await pg.waitForTimeout(80);
  ck('看得到「取消這個動作」', await pg.isVisible('#opCancel'));
  await pg.goBack({waitUntil: 'commit'}).catch(() => {});
  await pg.waitForTimeout(250);
  ck('返回：視窗關掉、剛才的動作沒有做、還在 APP', !(await shown('opMask')) && await pg.evaluate(() => window.__did === 0 && opPendingRetry === null) && await onApp());

  console.log('\n【產生 PDF 中（沒有取消鈕）：返回鍵不關、也不離開】');
  await pg.evaluate(() => document.getElementById('lblPdfMask').classList.add('show'));
  await pg.waitForTimeout(60);
  await pg.goBack({waitUntil: 'commit'}).catch(() => {});
  await pg.waitForTimeout(250);
  ck('還開著、還在 APP', await shown('lblPdfMask') && await onApp());
  await pg.evaluate(() => document.getElementById('lblPdfMask').classList.remove('show'));

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
