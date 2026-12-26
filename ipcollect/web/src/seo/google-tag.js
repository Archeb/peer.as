// SPA 和独立的 /networks 目录页共用。其余 SSR 页面沿用 SPA 的 head。
export const googleTag = `<script async src="https://www.googletagmanager.com/gtm.js?id=G-6D1R5E56DL"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
</script>`
