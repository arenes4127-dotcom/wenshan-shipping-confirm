// 揀貨 → 改儲位（簡易模式）：只留選新儲位＋確認；有返回／取消；改完自動回揀貨；
// 儲位頁原本的清單不會被這一趟洗掉。儲位頁本身也有「取消，不變更」。
// 用法：node tests/loc_quick_ui.js [截圖路徑]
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
  pg.on('dialog', d => d.dismiss());
  await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
  await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
  let fail = 0;
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  const vis = id => pg.evaluate(i => { const e = document.getElementById(i); return !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length); }, id);
  const view = () => pg.evaluate(() => document.querySelector('.view.active').id);

  await pg.evaluate(() => {
    window.__calls = [];
    window.apiPost = async (a, p) => {
      window.__calls.push([a, JSON.parse(JSON.stringify(p))]);
      if(a === 'lookupLocations') return {ok: true, found: [{sku: 'S1', baseName: '品S1', location: 'B03-4', locations: ['B03-4']}]};
      if(a === 'changeLocation') return {ok: true, sku: 'S1', from: 'B03-4', to: 'B05-1下'};
      return {ok: true};
    };
    window.confirmWithImage = async () => true;
    window.loadLocVocab = async () => {};
    const it = (sku, loc) => ({sku, baseName: '品' + sku, qty: 1, location: loc, stockWs: '3'});
    orders = {'2612080QK0001': {orderNo: '2612080QK0001', status: 'pending', store: 'A', shipMethod: '宅配', items: [it('S1', 'B03-4'), it('S2', 'B04-2')]}};
    staff = [{id: 'S09', name: '杜'}]; setCurrentStaff('S09'); opMarkConfirmed_();
    // 儲位頁原本累積了一件還沒送出的
    locBatch = [{uid: 900, sku: 'OLD1', ok: true, baseName: '舊的', location: 'A01-1'}];
    gotoView('pick'); setPickMode('single'); pickCurrentOrder = '2612080QK0001'; renderPickList();
  });

  console.log('【從揀貨進來：簡易模式】');
  await pg.evaluate(() => locFromPick('S1'));
  await pg.waitForTimeout(100);
  ck('在儲位頁', await view() === 'view-loc');
  ck('上方有「返回揀貨」', await vis('btnLocQuickBack'));
  ck('有「取消，不變更」', await vis('btnLocCancel'));
  let r = {};
  for(const id of ['locToolsCard', 'locKindField', 'locHistoryWrap', 'locStaffField', 'btnLocClear']) r[id] = await vis(id);
  ck('工具按鈕、類型、人員、已變更清單都收起來', Object.values(r).every(v => !v), r);
  ck('庫存數量、人工備註看得到', await vis('locQtyField') && await vis('locNoteField'));
  ck('清單只有這一件（S1），儲位頁原本的不在畫面上', await pg.evaluate(() => locBatch.length === 1 && locBatch[0].sku === 'S1'));
  ck('看得到新儲位選單和確認鍵', await vis('locZoneSelect') && await vis('btnLocSubmit'));

  console.log('\n【沒有要改：按返回】');
  await pg.click('#btnLocQuickBack');
  await pg.waitForTimeout(100);
  ck('回到揀貨，訂單還開著', await view() === 'view-pick' && await pg.evaluate(() => pickCurrentOrder === '2612080QK0001'));
  ck('沒有送出任何異動', await pg.evaluate(() => !__calls.some(c => /changeLocation/.test(c[0]))));
  ck('儲位頁原本的清單放回去了', await pg.evaluate(() => locBatch.length === 1 && locBatch[0].sku === 'OLD1'));

  console.log('\n【按「取消，不變更」也一樣】');
  await pg.evaluate(() => locFromPick('S1'));
  await pg.waitForTimeout(100);
  await pg.click('#btnLocCancel');
  await pg.waitForTimeout(100);
  ck('回到揀貨、原清單放回', await view() === 'view-pick' && await pg.evaluate(() => locBatch[0].sku === 'OLD1'));

  console.log('\n【點下方分頁離開也會放回】');
  await pg.evaluate(() => locFromPick('S1'));
  await pg.waitForTimeout(100);
  await pg.evaluate(() => gotoView('home'));
  ck('原清單放回、簡易模式關掉', await pg.evaluate(() => locBatch[0].sku === 'OLD1' && !locQuick && !document.getElementById('view-loc').classList.contains('loc-quick')));

  console.log('\n【掃儲位 QR 帶進新儲位】');
  await pg.evaluate(() => locFromPick('S1'));
  await pg.waitForTimeout(150);
  ck('簡易模式看得到「掃儲位 QR」，游標就在裡面', await vis('locTargetScanInput') && await pg.evaluate(() => document.activeElement.id === 'locTargetScanInput'));
  await pg.fill('#locTargetScanInput', 'LOC:' + encodeURIComponent('B05-1下'));
  await pg.press('#locTargetScanInput', 'Enter');
  await pg.waitForTimeout(150);
  r = await pg.evaluate(() => ({t: locTargetValue(), box: document.getElementById('locTargetScanInput').value}));
  ck('掃標籤 → 新儲位是 B05-1下（含「下」），掃描框清空', r.t === 'B05-1下' && r.box === '', r);
  await pg.evaluate(() => locTargetScan_('2076212T16027I'));
  ck('掃到商品條碼：擋掉，新儲位不變', await pg.evaluate(() => locTargetValue()) === 'B05-1下' && /認不得/.test(await pg.evaluate(() => document.getElementById('flash').textContent)));
  await pg.evaluate(() => { document.getElementById('locModeSelect').value = 'remove'; renderLocModeUi(); });
  await pg.evaluate(() => locTargetScan_('LOC:B03-4'));
  ck('移除模式：掃標籤帶進「要移除的儲位」', await pg.evaluate(() => document.getElementById('locRemoveSelect').value) === 'B03-4');
  await pg.click('#btnLocQuickBack');
  await pg.waitForTimeout(100);

  console.log('\n【真的改：改完自動回揀貨】');
  await pg.evaluate(() => locFromPick('S1'));
  await pg.waitForTimeout(100);
  if(process.argv[2]){ await pg.screenshot({path: process.argv[2]}); }
  await pg.evaluate(async () => { window.locTargetValue = () => 'B05-1下'; __calls = [];
    document.getElementById('locQtyInput').value = '7'; document.getElementById('locNoteInput').value = '傘架底層';
    await locSubmit(); });
  await pg.waitForTimeout(150);
  const call = await pg.evaluate(() => __calls.find(c => c[0] === 'changeLocation'));
  ck('送出：類型「揀貨時發現」、人員是目前揀貨人員、數量 7、備註 傘架底層', call && call[1].kind === '揀貨時發現' && call[1].staffId === 'S09' && call[1].qty === 7 && call[1].note === '傘架底層', call);
  ck('自動回到揀貨', await view() === 'view-pick');
  ck('揀貨卡片上 S1 的儲位馬上變成 B05-1下', await pg.evaluate(() => orders['2612080QK0001'].items[0].location === 'B05-1下'));
  ck('儲位頁原本的清單還在', await pg.evaluate(() => locBatch.length === 1 && locBatch[0].sku === 'OLD1'));

  console.log('\n【沒有任何人員：人員欄要顯示（才看得到「請先新增」）】');
  await pg.evaluate(() => { window.__staff = staff; staff = []; renderStaffSelects(); locFromPick('S1'); });
  await pg.waitForTimeout(150);
  ck('人員欄顯示', await vis('locStaffField'));
  await pg.click('#btnLocQuickBack');
  await pg.evaluate(() => { staff = window.__staff; });

  console.log('\n【儲位頁本身：完整版，也有取消】');
  await pg.evaluate(() => { setCurrentStaff('S09'); gotoView('loc'); });
  await pg.waitForTimeout(100);
  r = {};
  for(const id of ['locToolsCard', 'locKindField', 'locNoteField', 'locStaffField']) r[id] = await vis(id);
  ck('類型、人員、備註、工具都在', Object.values(r).every(v => v), r);
  ck('沒有「返回揀貨」', !(await vis('btnLocQuickBack')));
  ck('有「取消，不變更」', await vis('btnLocCancel'));
  ck('完整版也有「掃儲位 QR」', await pg.evaluate(() => !!document.getElementById('locTargetScanInput')));
  await pg.evaluate(() => { locBatch = []; renderLocBatch(); locTargetScan_('LOC:A01-1'); });
  ck('清單是空的時掃：提示先掃商品', /先掃商品/.test(await pg.evaluate(() => document.getElementById('flash').textContent)));
  await pg.evaluate(() => { locBatch = [{uid: 1, sku: 'S2', ok: true, baseName: '品S2', location: 'B04-2'}]; renderLocBatch(); });
  await pg.click('#btnLocCancel');
  ck('按了清單清空、表單收起來', await pg.evaluate(() => locBatch.length === 0) && !(await vis('locFormBox')));

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
