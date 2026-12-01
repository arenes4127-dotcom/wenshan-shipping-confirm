// 條碼板共用待印清單：手機／盤點機掃進來，電腦看得到、印完可以移除；斷線補送；舊後端退回只存本機
//
// 用法：node tests/label_queue_ui.js
// 兩個瀏覽器（各自的 localStorage＝兩台裝置）共用同一個假後端（在這支程式的記憶體裡）。
const { chromium } = require('playwright');
const path = require('path'), fs = require('fs'), http = require('http');
const _root = path.resolve('.');
const _srv = http.createServer((q, r) => {
  const f = path.join(_root, decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  fs.readFile(f, (e, d) => { if(e){ r.writeHead(404); r.end(); return; }
    r.writeHead(200, {'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'}); r.end(d); });
}).listen(0);

// 假後端：跟 Code.gs 的 labelQueueOps 同樣的規則（加：不重複、保留原本加入人；移除：沒有的不報錯）
const SRV = {list: [], down: false, old: false, calls: []};
function serverCall(action, p){
  SRV.calls.push(action);
  if(SRV.down) throw new Error('Failed to fetch');
  if(SRV.old && (action === 'getLabelQueue' || action === 'labelQueueOps')) throw new Error('後端還沒更新：unknown action: ' + action);
  if(action === 'getLabelQueue') return {ok: true, items: SRV.list.slice()};
  if(action === 'labelQueueOps'){
    (p.ops || []).forEach(o => {
      if(o.op === 'add') o.skus.forEach(k => { if(!SRV.list.some(x => x.sku === k)) SRV.list.push({sku: k, by: p.by || '', at: 'now'}); });
      if(o.op === 'remove') SRV.list = SRV.list.filter(x => o.skus.indexOf(x.sku) < 0);
    });
    return {ok: true, items: SRV.list.slice()};
  }
  if(action === 'getLabelInfo'){ const results = {}; p.skus.forEach(k => { results[k] = {sku: k, baseName: '品' + k, spec: '規' + k, listPrice: '100', specialPrice: '', location: 'A01-1'}; }); return {ok: true, results}; }
  return {ok: true};
}

(async () => {
  const b = await chromium.launch();
  const _PROD = /script\.google\.com|script\.googleusercontent\.com|docs\.google\.com|shopeesz/;
  let fail = 0; const errs = [];
  const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra===undefined?'':JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };
  const ans = {remove: false};
  async function device(staffId, staffName){
    const ctx = await b.newContext();
    await ctx.route(_PROD, r => r.abort());
    const pg = await ctx.newPage();
    pg.on('pageerror', e => errs.push(String(e)));
    pg.on('dialog', d => (/待印清單移除/.test(d.message()) ? (ans.remove ? d.accept() : d.dismiss()) : d.accept()));
    await pg.exposeFunction('__server', (action, p) => { try{ return {r: serverCall(action, p)}; }catch(e){ return {e: e.message}; } });
    await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})));
    await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html');
    await pg.evaluate(([id, name]) => {
      window.rawApiGet = async () => ({ok: true, orders: {}, staff: [{id: 'S01', name: '郭'}, {id: 'S02', name: '蔡'}], version: '2026-12-01.223'});
      window.rawApiPost = async (action, p) => { const x = await window.__server(action, p); if(x.e) throw new Error(x.e); return x.r; };
      staff = [{id: 'S01', name: '郭'}, {id: 'S02', name: '蔡'}];
      setCurrentStaff(id); opMarkConfirmed_();
      barcodeMap = {'4901234567894': ['A1']};
      window.__printed = 0; window.print = () => { window.__printed++; };
      gotoView('loc');
    }, [staffId, staffName]);
    await pg.click('#btnLabelGen');
    await pg.waitForSelector('#lblMask.show');
    return pg;
  }
  const skus = pg => pg.evaluate(() => lblItems.map(x => x.sku).join(','));
  const sync = pg => pg.evaluate(() => lblSyncQueue_());

  const phone = await device('S01', '郭');
  const pc = await device('S02', '蔡');

  console.log('\n【手機掃、電腦看得到】');
  await phone.fill('#lblScanInput', '4901234567894'); await phone.press('#lblScanInput', 'Enter');
  await phone.fill('#lblScanInput', 'B7'); await phone.evaluate(() => { productImages['B7'] = 'x'; });
  await phone.press('#lblScanInput', 'Enter');
  await phone.waitForTimeout(600);   // 動作排隊 300ms 後送出
  ck('後端共用清單有手機掃的 A1、B7，加入人是郭', SRV.list.map(x => x.sku + ':' + x.by).join(',') === 'A1:郭,B7:郭', SRV.list);
  await sync(pc);
  ck('電腦同步後看到 A1、B7', await skus(pc) === 'A1,B7', await skus(pc));
  await pc.waitForFunction(() => lblItems.every(x => !x.loading), null, {timeout: 3000});
  let r = await pc.evaluate(() => ({by: document.querySelector('#lblList .lbl-row .by').textContent, note: document.getElementById('lblSyncNote').textContent, name: lblItems[0].baseName}));
  ck('電腦上每列標出是誰加的、說明是共用清單', r.by === '郭' && /共用清單/.test(r.note) && /2 個是別人加的/.test(r.note), r);
  ck('電腦這邊也補到品名、規格', r.name === '品A1', r);

  console.log('\n【電腦開著不用按：每 10 秒自動抓】');
  await phone.evaluate(() => lblAddSkus_([{sku: 'C3'}]));
  await phone.waitForTimeout(600);
  await pc.waitForFunction(() => lblItems.some(x => x.sku === 'C3'), null, {timeout: 13000});
  ck('手機再掃一個，電腦 10 秒內自己出現', (await skus(pc)).indexOf('C3') >= 0, await skus(pc));

  console.log('\n【電腦移除一個 → 手機也不見】');
  await pc.click('[data-lbl-del="0"]');
  await pc.waitForTimeout(600);
  await sync(phone);
  ck('A1 從共用清單與手機上都移除', SRV.list.map(x => x.sku).join(',') === 'B7,C3' && await skus(phone) === 'B7,C3', {srv: SRV.list, phone: await skus(phone)});

  console.log('\n【手機斷線時掃的，連上後補送】');
  SRV.down = true;
  await phone.evaluate(() => lblAddSkus_([{sku: 'D4'}]));
  await phone.waitForTimeout(600);
  r = await phone.evaluate(() => ({ops: JSON.parse(localStorage.getItem('ssz_label_ops') || '[]'), note: document.getElementById('lblSyncNote').textContent, items: lblItems.map(x => x.sku).join(',')}));
  ck('斷線：手機畫面先有 D4、動作留在本機', r.items === 'B7,C3,D4' && r.ops.length === 1 && /連不上/.test(r.note), r);
  ck('後端還沒有 D4', !SRV.list.some(x => x.sku === 'D4'));
  SRV.down = false;
  await sync(phone);
  ck('連上：補送成功、本機排隊清空', SRV.list.map(x => x.sku).join(',') === 'B7,C3,D4' && await phone.evaluate(() => JSON.parse(localStorage.getItem('ssz_label_ops') || '[]').length === 0), SRV.list);

  console.log('\n【電腦列印前先抓最新的；印完選「移除」→ 共用清單清空】');
  await phone.evaluate(() => lblAddSkus_([{sku: 'E5'}]));
  await phone.waitForTimeout(600);
  await pc.evaluate(() => { window.__printed = 0; });
  await pc.click('#lblPrintBtn');
  await pc.waitForFunction(() => window.__printed === 1, null, {timeout: 12000});
  r = await pc.evaluate(() => Array.from(document.querySelectorAll('#lblPrintArea .lb-sku')).map(e => e.textContent).join(','));
  ck('剛掃的 E5 也印進去了', r === 'B7,C3,D4,E5', r);
  ans.remove = true;
  await pc.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await pc.waitForTimeout(800);
  ck('選移除：共用清單空了', SRV.list.length === 0, SRV.list);
  await sync(phone);
  ck('手機同步後也空了', await skus(phone) === '', await skus(phone));
  ans.remove = false;

  console.log('\n【後端還沒部署 .223】退回只存在這台，清單不會被清掉');
  SRV.old = true;
  const solo = await device('S01', '郭');
  await solo.evaluate(() => lblAddSkus_([{sku: 'F6'}, {sku: 'G7'}]));
  await solo.waitForTimeout(700);
  r = await solo.evaluate(() => ({items: lblItems.map(x => x.sku).join(','), note: document.getElementById('lblSyncNote').textContent, shared: lblShared}));
  ck('清單還在、說明只存在這台', r.items === 'F6,G7' && /只存在這台/.test(r.note) && r.shared === false, r);

  console.log('\n【從後端試算表列印】選單／連結開 ?print=labels → 自動帶入共用清單、直接開預覽');
  SRV.old = false;
  SRV.list = [{sku: 'H8', by: '郭', at: 'now'}, {sku: 'J9', by: '蔡', at: 'now'}];
  {
    const ctx = await b.newContext();
    await ctx.route(_PROD, r => r.abort());
    // 這一頁一打開就會呼叫後端，來不及在頁面裡換掉 rawApiPost，所以在網路層攔假後端（example.invalid，碰不到正式環境）
    await ctx.route(/example\.invalid/, async r => {
      const req = r.request();
      let body = {ok: true, orders: {}, staff: [{id: 'S01', name: '郭'}], version: '2026-12-01.224'};
      if(req.method() === 'POST'){ const p = JSON.parse(req.postData() || '{}'); try{ body = serverCall(p.action, p); }catch(e){ body = {ok: false, error: e.message}; } }
      await r.fulfill({status: 200, contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'}, body: JSON.stringify(body)});
    });
    const pg = await ctx.newPage();
    pg.on('pageerror', e => errs.push(String(e)));
    pg.on('dialog', d => d.dismiss());
    await pg.addInitScript(() => { localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: 'https://example.invalid/exec'})); window.print = () => {}; });
    await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html?print=labels');
    await pg.waitForSelector('#lblPreviewMask.show', {timeout: 15000});
    r = await pg.evaluate(() => ({skus: Array.from(document.querySelectorAll('#lblPreviewBody .lb-sku, #lblPreviewBody .lt-sku, #lblPreviewBody .lt2-sub .k')).map(e => e.textContent).join(','),
      url: location.search, modal: document.getElementById('lblMask').classList.contains('show')}));
    ck('自動打開條碼板、帶入 H8、J9 並開預覽', r.skus === 'H8,J9' && r.modal, r);
    ck('網址參數用完拿掉（重新整理不會又跳出來）', r.url === '', r.url);
    await ctx.close();
  }
  {
    const ctx = await b.newContext();
    await ctx.route(_PROD, r => r.abort());
    const pg = await ctx.newPage();
    pg.on('pageerror', e => errs.push(String(e)));
    await pg.addInitScript(() => localStorage.setItem('ssz_settings', JSON.stringify({backendUrl: ''})));
    await pg.goto('http://127.0.0.1:' + _srv.address().port + '/index.html?print=labels');
    await pg.waitForTimeout(900);
    r = await pg.evaluate(() => ({msg: document.body.innerText.indexOf('還沒設定後端網址') >= 0, modal: document.getElementById('lblMask').classList.contains('show')}));
    ck('這台沒設後端網址：提示要先設定、不開空的條碼板', r.msg && !r.modal, r);
    await ctx.close();
  }

  ck('沒有頁面錯誤', errs.length === 0, errs);
  console.log(fail ? '\n有 ' + fail + ' 項失敗' : '\n介面全部通過');
  await b.close(); _srv.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
