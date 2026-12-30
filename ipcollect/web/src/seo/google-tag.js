// SPA 和独立的 /networks、/ixps 目录页共用。其余 SSR 页面沿用 SPA 的 head。
// 延迟按真人门控加载 Google Tag，避免云机房无头浏览器/爬虫在 0 秒抓取时污染 GA4：
//   1. 硬排除明显自动化/爬虫指纹（webdriver、已知 bot/Headless UA、0 尺寸视口、空 languages、本地调试）。
//   2. 其余访客：页面可见时发生真实交互（pointerdown/pointermove/keydown/wheel/touchstart）立即加载；
//      无交互时等待连续可见满 5 秒，再复核无头环境特征（仅 Chromium 的 Linux UA-CH 或软件 WebGL），
//      非可疑环境自动加载（不漏“只看不动”的真人），可疑环境继续等待真实交互。
export const googleTag = `<script>
(function () {
  var ID = 'G-6D1R5E56DL';
  var n = navigator, ua = n.userAgent || '', h = location.hostname || '';
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return;
  if (n.webdriver) return;
  if (Array.isArray(n.languages) && n.languages.length === 0) return;
  if (/HeadlessChrome|PhantomJS|Lighthouse|Playwright|Puppeteer|Selenium|bot\\b|crawler|spider|slurp|facebookexternalhit|meta-webindexer|keenable|reflectionbot|elevenlabs|semrush|ahrefs|bytespider|gptbot|claudebot|yandex/i.test(ua)) return;
  if (screen && (screen.width === 0 || screen.height === 0)) return;

  var loaded = false, timer = 0, DWELL_MS = 5000;
  var EVTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'];

  function cleanup() {
    if (timer) { clearTimeout(timer); timer = 0; }
    for (var i = 0; i < EVTS.length; i++) window.removeEventListener(EVTS[i], onAct, true);
    document.removeEventListener('visibilitychange', onVis);
  }

  function load() {
    if (loaded) return;
    loaded = true;
    cleanup();
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtm.js?id=' + ID;
    (document.head || document.documentElement).appendChild(s);
  }

  function isSuspiciousHeadless() {
    try {
      if (window.outerWidth === 0 && window.outerHeight === 0) return true;
      var uad = n.userAgentData;
      if (uad && Array.isArray(uad.brands) && /Linux/i.test(uad.platform || ua) && !/Android/i.test(ua)) {
        var hasChr = false, hasReal = false;
        for (var i = 0; i < uad.brands.length; i++) {
          var b = uad.brands[i].brand || '';
          if (b === 'Chromium') hasChr = true;
          else if (/Chrome|Edge|Opera|Brave|Vivaldi/i.test(b)) hasReal = true;
        }
        if (hasChr && !hasReal) return true;
      }
      var c = document.createElement('canvas');
      var gl = c.getContext('webgl') || c.getContext('experimental-webgl');
      if (gl) {
        var ext = gl.getExtension('WEBGL_debug_renderer_info');
        var r = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : '';
        var lc = gl.getExtension('WEBGL_lose_context');
        if (lc) lc.loseContext();
        if (/SwiftShader|llvmpipe|Software Rasterizer|Mesa OffScreen/i.test(r)) return true;
      }
    } catch (e) {}
    return false;
  }

  function armTimer() {
    if (loaded || timer || document.visibilityState !== 'visible') return;
    timer = setTimeout(function () {
      timer = 0;
      if (loaded || document.visibilityState !== 'visible') return;
      if (!isSuspiciousHeadless()) load();
    }, DWELL_MS);
  }

  function onVis() {
    if (document.visibilityState === 'visible') armTimer();
    else if (timer) { clearTimeout(timer); timer = 0; }
  }

  function onAct(e) {
    if (loaded || !e || e.isTrusted === false) return;
    if (e.type === 'pointermove' && e.clientX === 0 && e.clientY === 0) return;
    if (document.visibilityState !== 'visible') return;
    load();
  }

  for (var i = 0; i < EVTS.length; i++) {
    window.addEventListener(EVTS[i], onAct, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', onVis);
  armTimer();
})();
</script>`
