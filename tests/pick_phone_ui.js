// 小手機（360×640）揀貨版面：開一張單之後，第一個畫面就要看得到要揀的商品
// 2026/12/10 量到：控制列＋兩個掃描框＋完成鈕把整個畫面佔滿，一件商品都看不到；貨號被擠成三行
// 用法：node tests/pick_phone_ui.js [截圖路徑]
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
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  for(const [W, H] of [[360, 640], [375, 667]]){
    console.log('【' + W + '×' + H + '】');
    const ctx = await b.newContext({viewport: {width: W, height: H}, hasTouch: true, isMobile: true});
    await ctx.route(/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz|example\.invalid/, r => r.abort());
    const pg = await ctx.newPage();
    const errs = []; pg.on('pageerror', e => errs.push(String(e)));
    await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
    await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
    await pg.evaluate(() => {
      const it = (sku, name, spec, loc, qty, extra) => Object.assign({sku, baseName: name, spec, qty, location: loc, stockWs: '5', allocWs: qty}, extra || {});
      orders = {'2612094UQFRM3W': {orderNo: '2612094UQFRM3W', status: 'pending', store: '秀山莊', shipMethod: '蝦皮店到店', date: '2026/12/10', items: [
        it('3076213S826021AGF', '秀山莊 熱縮管拉鍊繩 拉鍊拉頭 拉鍊延長繩 背包 外套', '軍綠色', 'C01-2下 M45-3', 2),
        it('2076212R65010E', '[秀山莊] 旅行輕便帽夾(混色) 帽夾扣 萬用夾 登山 健行 戶外', '深灰色', 'B03-4', 1),
        it('3178CL1704', '[Collonil] 德國 碳元素 奈米防水噴霧 400ml', '', 'E02-4', 1, {allocWs: 0, allocZh: 1})]}};
      window.rawApiPost = async () => ({ok: true});
      document.documentElement.setAttribute('data-conn', 'x');
      setConnStatus('err', '連線失敗，使用本機快取');
      staff = [{id: 'S09', name: '黃韋森'}]; setCurrentStaff('S09'); opMarkConfirmed_();
      pickCurrentOrder = '2612094UQFRM3W';
    });
    await pg.evaluate(() => gotoView('pick')); await pg.waitForTimeout(400);
    const m = await pg.evaluate(() => {
      const nav = document.querySelector('nav.tabbar').getBoundingClientRect();
      const bar = document.getElementById('pickDoneBar').getBoundingClientRect();
      const card = document.querySelector('#pickList .card').getBoundingClientRect();
      const sku = document.querySelector('#pickList .card .sku-badge');
      const lh = parseFloat(getComputedStyle(sku).lineHeight) || 24;
      const btn = document.querySelector('#pickDoneBar .btn');
      return {navTop: nav.top, barTop: bar.top, barBottom: bar.bottom, barH: bar.height, cardTop: card.top,
        skuLines: Math.round(sku.getBoundingClientRect().height / (lh + 6)) || 1, skuH: sku.getBoundingClientRect().height,
        headerH: document.querySelector('header').getBoundingClientRect().height, btnH: btn.getBoundingClientRect().height,
        topCard: getComputedStyle(document.getElementById('pickTopCard')).display, orderBox: getComputedStyle(document.getElementById('pickSingleBox')).display};
    });
    ck('頁首一行（≤ 60px）', m.headerH <= 60, m.headerH);
    ck('第一張商品卡在第一個畫面裡（在完成鈕上方開始）', m.cardTop < m.barTop - 60, m);
    ck('完成鈕那條貼在底部、看得到、在分頁列上方', m.barBottom <= m.navTop + 1 && m.barTop > m.cardTop, m);
    ck('完成鈕一行字（不折兩行）', m.btnH < 56, m.btnH);
    ck('17 碼貨號一行', m.skuH < 40, m.skuH);
    ck('揀貨中：人員／模式／狀態那張收起、訂單號那格還在', m.topCard === 'none' && m.orderBox !== 'none', m);
    if(process.argv[2] && W === 360) await pg.screenshot({path: process.argv[2]});
    // 換一張：全部回來
    await pg.evaluate(() => { window.confirmLeaveOrder = async () => true; });
    await pg.click('#btnPickClearOrder'); await pg.waitForTimeout(200);
    ck('按「換一張」：人員／狀態列回來、完成鈕那條收起', await pg.isVisible('#btnPickShowTodo') && !(await pg.isVisible('#pickDoneBar')));
    ck('沒有頁面錯誤', errs.length === 0, errs);
    await ctx.close();
  }
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
