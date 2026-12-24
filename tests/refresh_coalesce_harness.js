// 前端 refreshFromBackend「同時只有一個在路上」的規則測試（前端 2026-12-24.51）
//
// 用法：node tests/refresh_coalesce_harness.js   （直接讀 index.html，不用參數；給參數也會忽略）
//
// 把 index.html 裡的 refreshFromBackend 抽出來，refreshFromBackendNow_ 換成假的（記次數、手動放行），驗：
//   1. 背景輪詢／切分頁（share）：路上有一個就搭同一班，不另外發
//   2. 寫完要拉權威資料（不 share）：路上那個是之前發的 → 等它回來再發新的；之後發的 → 可以搭
//   3. 路上是 lean、這次要完整的：等它回來再發完整的
//   4. 好幾個不 share 的同時在等：前一班回來後只發一班新的，大家一起搭
//   5. silent=false 照舊自己發；失敗不會卡住後面的
const fs = require('fs'), path = require('path'), vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const m = html.match(/let _refreshInflight = null;[\s\S]*?\n}\n/);
if(!m){ console.log('FAIL 找不到 refreshFromBackend'); process.exit(1); }

let fail = 0;
const ck = (id, cond, extra) => { if(!cond){ console.log('  FAIL', id, extra === undefined ? '' : JSON.stringify(extra)); fail++; } else console.log('  ok  ', id); };

function setup(){
  const calls = [];
  let clock = 1000;
  const sb = {
    calls,
    Date: { now: () => clock },
    tick(ms){ clock += ms; },
    hasBackend: () => true,
    refreshFromBackendNow_(silent, lean, share){
      const c = {silent, lean: !!lean, share: !!share};
      c.p = new Promise((res, rej) => { c.res = res; c.rej = rej; });
      calls.push(c);
      return c.p;
    },
  };
  vm.createContext(sb);
  vm.runInContext(m[0] + '\nthis.refreshFromBackend = refreshFromBackend;', sb);
  return sb;
}
const flush = () => new Promise(r => setImmediate(r));

(async () => {
  console.log('【背景輪詢／切分頁：搭同一班】');
  let s = setup();
  const a = s.refreshFromBackend(true, true, true);
  const b = s.refreshFromBackend(true, true, true);
  const c = s.refreshFromBackend(true, true, true);
  ck('三次只發一次', s.calls.length === 1, s.calls.length);
  s.calls[0].res(true);
  ck('三個都拿到結果', (await a) === true && (await b) === true && (await c) === true);
  s.refreshFromBackend(true, true, true);
  ck('回來之後再叫會發新的', s.calls.length === 2);

  console.log('\n【寫完要拉權威資料：不搭之前發的那班】');
  s = setup();
  s.refreshFromBackend(true, true, true);            // 輪詢先出發
  s.tick(500);
  const w = s.refreshFromBackend(true);              // 寫完之後要完整的、新的
  await flush();
  ck('路上那班回來之前不另外發（不並行）', s.calls.length === 1);
  s.calls[0].res(true); await flush(); await flush();
  ck('前一班回來後發了新的一班、而且是完整的', s.calls.length === 2 && s.calls[1].lean === false, s.calls.map(x => x.lean));
  s.calls[1].res(true);
  ck('拿到新那班的結果', (await w) === true);

  console.log('\n【之後才發的那班：可以搭】');
  s = setup();
  const w1 = s.refreshFromBackend(true);             // 寫完要資料
  const w2 = s.refreshFromBackend(true);             // 同一毫秒又一個（路上那班是這次呼叫當下發的）
  ck('同時兩個寫後刷新只發一次', s.calls.length === 1);
  s.calls[0].res(true);
  ck('兩個都拿到', (await w1) === true && (await w2) === true);

  console.log('\n【路上是 lean、這次要完整的】');
  s = setup();
  s.refreshFromBackend(true, true, true);
  const full = s.refreshFromBackend(true, false, true);   // 出貨紀錄頁：要完整的
  await flush();
  ck('先不發', s.calls.length === 1);
  s.calls[0].res(true); await flush(); await flush();
  ck('lean 回來後發完整的', s.calls.length === 2 && s.calls[1].lean === false);
  s.calls[1].res(true); await full;

  console.log('\n【好幾個在等：只發一班新的，大家一起搭】');
  s = setup();
  s.refreshFromBackend(true, true, true);
  s.tick(100);
  const q = [s.refreshFromBackend(true), s.refreshFromBackend(true), s.refreshFromBackend(true, true)];
  s.calls[0].res(true); await flush(); await flush();
  ck('只多發一班', s.calls.length === 2, s.calls.length);
  s.calls[1].res(true);
  const rs = await Promise.all(q);
  ck('三個都拿到', rs.every(x => x === true));

  console.log('\n【可以共用的才跟後端說 shared】');
  s = setup();
  s.refreshFromBackend(true, true, true);
  ck('背景輪詢：帶 share 下去', s.calls[0].share === true);
  s.calls[0].res(true); await flush();
  s.refreshFromBackend(true, true);
  ck('寫完要最新的：不帶 share', s.calls[1].share === false);
  const um = html.match(/function getUrlFresh_\(lean, shared\)\{[\s\S]*?\n\}\n/);
  const us = {settings: {backendUrl: 'https://x.invalid/exec'}, Date, Math};
  vm.createContext(us); vm.runInContext(um[0] + '\nthis.u = getUrlFresh_;', us);
  ck('網址：lean＋shared 才有 shared=1', /lean=1&shared=1&/.test(us.u(true, true)) && !/shared/.test(us.u(true, false)) && !/shared/.test(us.u(false, true)),
    [us.u(true, true), us.u(true, false), us.u(false, true)]);

  console.log('\n【silent=false 照舊自己發；失敗不卡住後面】');
  s = setup();
  s.refreshFromBackend(true, true, true);
  s.refreshFromBackend(false);
  ck('silent=false 不等、直接發', s.calls.length === 2);
  s = setup();
  const e1 = s.refreshFromBackend(true, true, true);
  s.calls[0].rej(new Error('x'));
  await e1.catch(() => {});
  s.refreshFromBackend(true, true, true);
  ck('上一班失敗後還能再發', s.calls.length === 2);

  console.log(fail ? '\n有 ' + fail + ' 項沒過' : '\n全部通過');
  process.exit(fail ? 1 : 0);
})();
