// 相機掃條碼（pos.html、price.html 共用）
//
// 跟 index.html 同一套做法：有原生 BarcodeDetector（Android Chrome）就用原生；
// 沒有的（iOS Safari）載入同網域的 zbar-wasm + polyfill。倉庫／門市網路連不到外部 CDN，
// 所以兩個檔案都放在這個 repo 裡。
//
// 用法：CamScan.open(function(code){ ... })；畫面上要有
//   <div id="camMask"><video id="camVideo" playsinline muted></video><div id="camStatus"></div>
//   <button id="camClose">關閉</button></div>
(function(){
  const ZBAR_VER = '2026-08-17c';   // 跟 index.html 的 ZBAR_ASSET_VERSION 一致
  let stream = null, rafId = null, onResult = null, zbarPromise = null;

  function loadScript(src, ms){
    return new Promise(function(resolve, reject){
      const s = document.createElement('script');
      let done = false;
      const t = setTimeout(function(){ if(done) return; done = true; s.remove(); reject(new Error('timeout')); }, ms);
      s.src = src;
      s.onload = function(){ if(done) return; done = true; clearTimeout(t); resolve(); };
      s.onerror = function(){ if(done) return; done = true; clearTimeout(t); s.remove(); reject(new Error('load_error')); };
      document.head.appendChild(s);
    });
  }
  function loadZbar(){
    if(window.BarcodeDetector) return Promise.resolve();
    if(zbarPromise) return zbarPromise;
    zbarPromise = (async function(){
      try{
        await loadScript('zbar-wasm.min.js?v=' + ZBAR_VER, 8000);
        if(!window.zbarWasm) throw new Error('zbarWasm 未定義');
        await loadScript('barcode-detector-polyfill.min.js?v=' + ZBAR_VER, 8000);
        // polyfill 用 const 宣告，不會掛在 window 上，只能用裸變數名稱取
        // eslint-disable-next-line no-undef
        if(typeof barcodeDetectorPolyfill === 'undefined') throw new Error('polyfill 沒有生效');
        // eslint-disable-next-line no-undef
        window.BarcodeDetector = barcodeDetectorPolyfill.BarcodeDetectorPolyfill;
      }catch(err){
        zbarPromise = null;
        throw new Error('相機掃描元件下載失敗：' + (err && err.message));
      }
    })();
    return zbarPromise;
  }
  function status(t){ const el = document.getElementById('camStatus'); if(el) el.textContent = t || ''; }

  function close(){
    const mask = document.getElementById('camMask');
    if(mask) mask.classList.remove('show');
    status('');
    if(rafId){ cancelAnimationFrame(rafId); rafId = null; }
    if(stream){ stream.getTracks().forEach(function(t){ t.stop(); }); stream = null; }
    const v = document.getElementById('camVideo');
    if(v) v.srcObject = null;
    onResult = null;
  }

  async function open(cb){
    onResult = cb;
    const mask = document.getElementById('camMask');
    const video = document.getElementById('camVideo');
    mask.classList.add('show');
    status('請允許使用相機…');
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
      status('這個瀏覽器不支援相機掃描，請改用手動輸入');
      return;
    }
    try{
      stream = await navigator.mediaDevices.getUserMedia({
        video: {facingMode: {ideal: 'environment'}, width: {ideal: 1920}, height: {ideal: 1080}}
      });
    }catch(err){
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
      status(denied ? '沒有取得相機權限，請到瀏覽器設定允許這個網站使用相機'
                    : '找不到可用的相機（' + ((err && err.message) || err) + '）');
      return;
    }
    if(!onResult){ close(); return; }   // 等權限的時候已經被關掉了
    video.srcObject = stream;
    try{ await video.play(); }catch(e){}
    try{
      const track = stream.getVideoTracks()[0];
      const caps = track && track.getCapabilities ? track.getCapabilities() : null;
      if(caps && caps.focusMode && caps.focusMode.indexOf('continuous') >= 0){
        await track.applyConstraints({advanced: [{focusMode: 'continuous'}]});
      }
    }catch(e){}
    if(!window.BarcodeDetector){
      status('第一次使用，正在下載掃描元件…');
      try{ await loadZbar(); }catch(err){ status(err.message); return; }
    }
    status('把條碼對準畫面中間');
    const detector = new window.BarcodeDetector({
      formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code']
    });
    let busy = false;
    const tick = async function(){
      if(!stream) return;
      if(!busy && video.readyState >= 2){
        busy = true;
        try{
          const codes = await detector.detect(video);
          if(codes && codes.length){
            const cbNow = onResult;
            const code = String(codes[0].rawValue || '').trim();
            close();
            if(cbNow && code) cbNow(code);
            return;
          }
        }catch(e){ /* 單幀失敗很常見，繼續下一幀 */ }
        busy = false;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  document.addEventListener('DOMContentLoaded', function(){
    const b = document.getElementById('camClose');
    if(b) b.addEventListener('click', close);
  });
  window.CamScan = {open: open, close: close};
})();
