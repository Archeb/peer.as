<script>
  import Fa from 'svelte-fa'
  import { S } from '../lib/store.svelte.js'
  import { SITE } from '../lib/site.js'
  import { iClose } from '../lib/icons.js'
  const close = () => (S.about = false)
  const RIPE_LIGHT = new URL('./ripe-ncc-light.png', document.baseURI).href
  const RIPE_DARK = new URL('./ripe-ncc-dark.png', document.baseURI).href
</script>

{#if S.about}
  <div class="modal" onclick={(e) => e.target === e.currentTarget && close()} role="presentation">
    <div class="modal-box">
      <button class="close" onclick={close} aria-label="close"><Fa icon={iClose} /></button>
      <h2>PEER.AS · 关于 / About</h2>
      <p><b>PEER.AS</b> — 全球 IPv4/IPv6 BGP 表的<b>静态、可复现</b>浏览器：每个前缀、它的 origin ASN，以及真正到达它的
        <b>AS_PATH</b>。全程在浏览器内运行，<b>无后端 / API / 数据库</b>，纯静态文件可自托管或镜像。
        <span class="en">A static, reproducible in-browser explorer of the global IPv4/IPv6 BGP table — every prefix, its
        origin ASNs, and the real AS_PATHs reaching it. Runs fully client-side; no backend, API or database.</span></p>

      <h3>数据与架构 / Data &amp; stack</h3>
      <ul>
        <li><b>数据</b>：来自 <b>RouteViews</b> 与 <b>RIPE RIS</b> 的全表 MRT RIB Dump（IPv4/IPv6）。
          <span class="en">Full-table MRT RIB dumps from RouteViews and RIPE RIS (IPv4/IPv6).</span></li>
        <li><b>查询</b>：导出 <b>Parquet</b>，浏览器内 <b>DuckDB-WASM</b> 直查；靠 <code>meta.json</code> 区间索引只取查询所需的少数分片。
          <span class="en">Parquet queried in-browser by DuckDB-WASM, fetching only the shards a query needs.</span></li>
        <li><b>可复现</b>：数据源公开，任何人都能重跑流水线、重建同一份站点。
          <span class="en">Reproducible & self-hostable from a fully public source.</span></li>
      </ul>

      {#if SITE !== 'dn42'}
      <h3>数据源署名 / Data source attribution</h3>
      <div class="attr-card">
        <div class="attr-hd">
          <b>RouteViews</b>
          <span class="attr-meta">University of Oregon · <a href="https://www.routeviews.org" target="_blank" rel="noopener noreferrer">www.routeviews.org</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a></span>
        </div>
        <p>部分 BGP 路由数据来自俄勒冈大学 <a href="https://www.routeviews.org" target="_blank" rel="noopener noreferrer">RouteViews</a> 项目，遵循 <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a> 协议。本站为独立第三方站点，请勿就本站使用问题向 RouteViews 寻求技术支持。
          <span class="en">Routing data from the University of Oregon <a href="https://www.routeviews.org" target="_blank" rel="noopener noreferrer">RouteViews</a> project, licensed under <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>. Please do not contact RouteViews for technical support regarding this site.</span></p>
      </div>

      <div class="attr-card">
        <div class="attr-hd">
          <a class="ripe-logo" href="https://www.ripe.net/ris" target="_blank" rel="noopener noreferrer" aria-label="RIPE NCC RIS">
            <img class="logo-l" src={RIPE_LIGHT} alt="RIPE NCC" loading="lazy" />
            <img class="logo-d" src={RIPE_DARK} alt="RIPE NCC" loading="lazy" />
          </a>
          <span class="attr-meta"><a href="https://www.ripe.net/ris" target="_blank" rel="noopener noreferrer">https://www.ripe.net/ris</a> · <a href="https://www.ripe.net/analyse/internet-measurements/routing-information-service-ris/commercial-use/" target="_blank" rel="noopener noreferrer">RIS Terms</a></span>
        </div>
        <blockquote class="ris-desc">
          <p>The RIPE Routing Information Service (RIS) is a RIPE NCC service. With the help of network operators all over the world, RIS employs a globally distributed set of Remote Route Collectors (RRCs), typically located at Internet Exchange Points, to collect and store Internet routing data. Volunteers peer with the RRCs using the BGP protocol and RIS stores the update and withdraw messages. RIS data can be accessed via:</p>
          <ul>
            <li>RIPEstat, the “one-stop shop” for all available information about Internet number resources. RIPEstat uses individual widgets to display routing and other information;</li>
            <li>RIS Live, a real time BGP streaming API allowing server-side filtering of BGP messages by prefix or autonomous system;</li>
            <li>RIS Raw Data, available for each route collector, with state dumps and batches of updates made available periodically;</li>
            <li>RISwhois, that searches the latest RIS data for details of an IP address using a plaintext “whois”-style interface. It is useful when querying RIS data using scripts.</li>
          </ul>
        </blockquote>
      </div>
      {/if}

      <h3>中国优化 / China-optimized server</h3>
      <p>中国大陆访问由 <a href="https://www.dmit.io" target="_blank" rel="noopener noreferrer"><b>DMIT</b></a> 赞助的<b>中国优化线路服务器</b>就近加速（数据与查询引擎自该节点分发），海外经 Cloudflare；特此鸣谢。
        <span class="en">Mainland-China visitors are served from a China-optimized server kindly sponsored by
        <a href="https://www.dmit.io" target="_blank" rel="noopener noreferrer">DMIT</a>; elsewhere via Cloudflare.</span></p>

      <p class="disc"><b>免责声明 / Disclaimer</b>：本站按“现状”提供，仅供参考，不保证数据准确性与服务可用性。公共实例无 SLA，生产或商业用途请基于 AGPLv3 协议自行部署并配置数据源。
        <span class="en">Provided "as-is" for informational purposes only, with no guarantee of accuracy or uptime. This public instance is best-effort with no SLA; for production or commercial use, please self-host the AGPLv3 code with your own data sources.</span></p>
      <p class="egg">✨ 试试点击 10 次首页 logo。<span class="en">Try tapping the homepage logo 10 times.</span></p>
    </div>
  </div>
{/if}

<style>
  .modal { position: fixed; inset: 0; background: rgba(2, 6, 14, .62); backdrop-filter: blur(3px); display: flex; align-items: flex-start; justify-content: center; padding: 7vh 16px; overflow: auto; z-index: 50; animation: fade .15s ease; }
  @keyframes fade { from { opacity: 0 } }
  .modal-box { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; max-width: 660px; width: 100%; padding: 24px 28px; box-shadow: 0 24px 70px rgba(0, 0, 0, .5); position: relative; }
  .close { position: absolute; top: 16px; right: 18px; background: transparent; border: 0; cursor: pointer; color: var(--muted); font-size: 18px; }
  .close:hover { color: var(--accent); }
  h2 { font: 600 16px var(--sans); margin: 0 0 12px; }
  h3 { font: 700 11px var(--sans); letter-spacing: .05em; text-transform: uppercase; color: var(--accent); margin: 18px 0 6px; }
  p { font-size: 12.5px; line-height: 1.75; margin: 6px 0; color: var(--fg); }
  b { font-weight: 600; }
  code { font: 11.5px var(--mono); color: var(--code); }
  ul { margin: 4px 0; padding-left: 18px; }
  li { font-size: 12.5px; line-height: 1.7; margin: 4px 0; }
  .modal-box a { color: var(--link); text-decoration: none; }
  .modal-box a:hover { text-decoration: underline; }
  .attr-card { border: 1px solid var(--line2); background: color-mix(in srgb, var(--alt) 65%, transparent); border-radius: 8px; padding: 10px 12px; margin: 8px 0; }
  .attr-hd { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; margin-bottom: 6px; font-size: 12.5px; color: var(--fg); }
  .attr-meta { font-size: 11.5px; color: var(--muted); }
  .attr-card > p { font-size: 12px; line-height: 1.65; margin: 0; }
  .ripe-logo { display: inline-flex; align-items: center; line-height: 0; }
  .ripe-logo img { height: 28px; width: auto; display: block; }
  .ripe-logo .logo-d { display: none; }
  @media (prefers-color-scheme: dark) {
    :global(:root:not([data-theme])) .ripe-logo .logo-l { display: none; }
    :global(:root:not([data-theme])) .ripe-logo .logo-d { display: block; }
  }
  :global(:root[data-theme='dark']) .ripe-logo .logo-l { display: none; }
  :global(:root[data-theme='dark']) .ripe-logo .logo-d { display: block; }
  .ris-desc { margin: 4px 0 0; padding: 6px 0 2px 10px; border-left: 2px solid var(--line); color: var(--muted); font-size: 11.5px; line-height: 1.55; }
  .ris-desc p { font-size: 11.5px; line-height: 1.55; color: var(--muted); margin: 0 0 4px; }
  .ris-desc ul { margin: 0; padding-left: 16px; }
  .ris-desc li { font-size: 11.5px; line-height: 1.5; margin: 2px 0; color: var(--muted); }
  /* 英文副行: muted, 与中文主行拉开层次 */
  .en { display: block; color: var(--muted); margin-top: 2px; }
  .disc { color: var(--muted); font-size: 12px; line-height: 1.65; border-top: 1px solid var(--line2); margin-top: 16px; padding-top: 13px; }
  .disc .en { display: block; margin-top: 4px; }
  .egg { color: var(--accent); font-size: 12px; margin-top: 8px; }
  .egg .en { display: inline; color: var(--muted); margin-left: 4px; }
</style>
