<script>
  import { onMount } from 'svelte'
  import Fa from 'svelte-fa'
  import { S } from './lib/store.svelte.js'
  import { configure, ensureBasic, ensureMeta, refreshMeta } from './lib/db.js'
  import { applyTheme, setLang } from './lib/ui.js'
  import { ccLabel, classifyQuery } from './lib/bgp.js'
  import { applyRoute, hardCloseDetail, clearDetail, isNotFoundPath, searchNow } from './lib/queries.js'
  import { t } from './lib/i18n.js'
  import { brand, features } from './lib/site.js'
  import { iSpinner, iMenu, iClose } from './lib/icons.js'
  import Sidebar from './components/Sidebar.svelte'
  import MobileBar from './components/MobileBar.svelte'
  import Topbar from './components/Topbar.svelte'
  import Results from './components/Results.svelte'
  import InsightDrawer from './components/InsightDrawer.svelte'

  // 按需懒加载次级视图与弹窗，缓存已加载的组件避免切换闪烁。
  const VIEW_LOADERS = {
    WhoisView: () => import('./components/WhoisView.svelte'),
    RouteTraceView: () => import('./components/RouteTraceView.svelte'),
    IxpView: () => import('./components/IxpView.svelte'),
    DnsView: () => import('./components/DnsView.svelte'),
    AsSetView: () => import('./components/AsSetView.svelte'),
    NotFound: () => import('./components/NotFound.svelte'),
    AboutModal: () => import('./components/AboutModal.svelte'),
    ChangelogModal: () => import('./components/ChangelogModal.svelte'),
    PathHelpModal: () => import('./components/PathHelpModal.svelte'),
    ExportModal: () => import('./components/ExportModal.svelte'),
  }
  const views = $state({})
  const viewInflight = new Map()
  let failedView = $state(null)
  function ensureView(name) {
    if (!name || views[name] || viewInflight.has(name)) return
    const p = VIEW_LOADERS[name]().then(m => {
      if (failedView === name) failedView = null
      views[name] = m.default
    }).catch(error => {
      console.error('Failed to load view', name, error)
      failedView = name
      viewInflight.delete(name)
    })
    viewInflight.set(name, p)
  }

  let neededView = $derived.by(() => {
    if (S.notFound) return 'NotFound'
    if (S.view === 'whois') return 'WhoisView'
    if (S.view === 'trace') return 'RouteTraceView'
    if (S.mode === 'ixp') return 'IxpView'
    if (S.mode === 'dns') return 'DnsView'
    if (S.mode === 'asset') return 'AsSetView'
    return null
  })
  let showLoadError = $derived(failedView && (
    failedView === neededView || (failedView === 'AboutModal' && S.about)
    || (failedView === 'ChangelogModal' && S.changelog) || (failedView === 'PathHelpModal' && S.pathHelp)
    || (failedView === 'ExportModal' && S.exportOpen)
  ))
  $effect(() => {
    if (neededView) ensureView(neededView)
  })
  $effect(() => { if (S.about) ensureView('AboutModal') })
  $effect(() => { if (S.changelog) ensureView('ChangelogModal') })
  $effect(() => { if (S.pathHelp) ensureView('PathHelpModal') })
  $effect(() => { if (S.exportOpen) ensureView('ExportModal') })

  // 当前正在查看的详情(prefix/asn/domain/dns)对应的页标题 —— 让每个 pushState 历史项可辨识(便于翻历史记录)；
  // 无详情时回落默认页标题。随详情状态 + 语言响应式变化(与 queries.js 的 go() pushState 同源, 故历史项标题对应正确)。
  function pageTitle() {
    const B = brand.main + brand.hi
    if (S.notFound) return `404 · ${t('nf_title')} · ${B}`   // 404 独立页标题
    // 详情子页(prefix/asn/domain): 对象名 · 品牌。trace 浮窗里开 insight 也命中, 故先于各视图落地页判定。
    if (S.detailKind === 'prefix' && S.insight?.prefix) return `${S.insight.prefix} · ${B}`
    if (S.detailKind === 'asn' && S.asnView) {
      const n = S.asnView.name
      return `AS${S.asnView.asn}${n ? ' ' + n : ''} · ${B}`
    }
    if (S.detailKind === 'policy' && S.policyView) {
      const pv = S.policyView
      return `AS${pv.asn}${pv.name ? ' ' + pv.name : ''} · ${t('pol_detail_title')} · ${B}`
    }
    if (S.detailKind === 'domain' && S.domainView?.domain) return `${S.domainView.domain} · ${B}`
    if (S.mode === 'dns' && S.dns?.domain) return `${S.dns.domain} · ${B}`   // 移动端无右侧面板时仍用域名
    if (S.mode === 'asset' && (S.asset?.key || S.asset?.input)) return `${S.asset.key || S.asset.input} · ${B}`
    // 各视图落地页标题:首页用品牌默认标题(不带 WHOIS); 其余三页带 "<名称> · 品牌"。
    if (S.view === 'whois') {
      if (S.whois?.input) return `${S.whois.input} · WHOIS · ${B}`   // WHOIS 查询结果(非首页, 仍标 WHOIS)
      if (S.probeExpanded) return `${t('nav_probe')} · ${B}`         // IP 探测落地页
      return t('page_title')                                        // 首页(去掉 WHOIS)
    }
    if (S.view === 'trace') return `${t('nav_trace')} · ${B}`        // 环球网测落地页
    if (S.mode === 'ixp') return `${t('nav_ixp')} · ${B}`
    if (S.view === 'routing') return `${t('nav_routing')} · ${B}`    // 路由分析落地页
    return t('page_title')
  }

  // 首帧同步恢复详情栏宽度并预判详情落地页，避免非 SSR 详情页(如 /1.1.1.0/24)在 .boot -> 表格 -> 抽屉展开间发生大幅 CLS。
  try {
    const dw = parseFloat(localStorage.getItem('ipc-detail-w'))
    if (dw) S.detailW = Math.min(72, Math.max(38, dw))
  } catch { /* ignore */ }
  const safeDecode = s => { try { return decodeURIComponent(s) } catch { return s } }
  const initQp = new URLSearchParams(location.search)
  const initPath = safeDecode(location.pathname).replace(/^\/+/, '').replace(/\/+$/, '')
  const initWhois = features.whoisView && (/^\/whois(\/|$)/.test(location.pathname) || (location.pathname === '/' && !initQp.has('q')) || initPath === 'probe')
  const initTrace = !initWhois && features.routeTrace && /^\/trace(\/|$)/.test(location.pathname)
  const initNotFound = !initWhois && !initTrace && isNotFoundPath()
  const initProbe = (!initWhois && !initTrace && !initNotFound && initPath) ? classifyQuery(initPath) : null
  const initIsDetail = !initWhois && !initTrace && !initNotFound && (
    initPath.startsWith('dns/')
    || initProbe?.kind === 'asn'
    || ((initProbe?.kind === 'ipv4' || initProbe?.kind === 'ipv6') && initProbe.isCidr)
  )
  if (!initWhois && !initTrace && !initNotFound) {
    if (initPath.startsWith('asset/')) S.filters.ip = safeDecode(initPath.slice(6))
    else if (initPath.startsWith('dns/')) S.filters.ip = initPath.slice(4)
    else if (initProbe && (initProbe.kind === 'asn' || initProbe.kind === 'ipv4' || initProbe.kind === 'ipv6')) S.filters.ip = initPath
    else if (initQp.get('q') != null) S.filters.ip = initQp.get('q')
  }
  let routeBooting = $state(!initWhois && !initTrace && !initNotFound)
  let reserveDetail = $state(initIsDetail)

  // 在 SPA 接管前保存详情页的 SSR 文案。校验 canonical，避免离线时复用其它 URL 的缓存壳。
  const description = document.querySelector('meta[name="description"]')
  const canonical = document.querySelector('link[rel="canonical"]')
  const shell = document.getElementById('seo-shell')
  const landing = shell && canonical && description
    && !document.querySelector('meta[name="robots"][content*="noindex"]')
    && /^\/(?:\d+\/?|asset\/.+)$/.test(location.pathname) && new URL(canonical.href).pathname === location.pathname
    ? { path: location.pathname, lang: document.documentElement.lang, title: document.title, desc: description.content }
    : null

  // A language change or in-app navigation can select a detail without matching SSR text.
  function pageDescription() {
    const a = S.asnView
    if (S.detailKind === 'asn' && a) {
      const name = `AS${a.asn}${a.name ? ' ' + a.name : ''}`
      if (a.count4 == null) return `${name} · ${t('graph_title')}`
      return S.lang === 'zh'
        ? `${name} 通告了 ${a.count4} 个 IPv4 前缀和 ${a.count6} 个 IPv6 前缀。查看 BGP 邻居和 AS_PATH。`
        : `${name} announces ${a.count4} IPv4 and ${a.count6} IPv6 prefixes. Explore its BGP neighbors and AS paths.`
    }
    if (S.mode === 'asset' && S.asset) {
      const key = S.asset.key || S.asset.input
      return S.lang === 'zh' ? `查看 IRR AS-SET ${key} 的成员和客户锥。` : `Explore the members and customer cone of IRR AS-SET ${key}.`
    }
    return t('page_desc')
  }

  $effect(() => {
    const lang = S.lang === 'zh' ? 'zh-CN' : 'en'
    document.documentElement.lang = lang
    // pushState / popstate 通过 nav.idx 触发更新，返回初始详情时恢复其标题和摘要。
    void S.nav.idx
    const useLanding = landing && landing.path === location.pathname && landing.lang === lang
    document.title = useLanding ? landing.title : pageTitle()
    if (description) description.content = useLanding ? landing.desc : pageDescription()
  })

  // Keep the readable landing page until the specific view (not just WASM) is ready.
  const status = shell?.querySelector('.seo-load')
  const openApp = status?.querySelector('button')
  const app = document.getElementById('app')
  let slowTimer
  function dropSeo() {
    clearTimeout(slowTimer)
    shell?.remove()
    app.inert = false
  }
  function keepSnapshot() {
    if (!status || !openApp) return dropSeo()
    status.querySelector('.seo-spin')?.remove()
    status.querySelector('[role=status]').textContent = S.lang === 'zh'
      ? '交互数据加载失败，当前显示采集快照。'
      : 'Interactive data unavailable. Showing the routing snapshot.'
    openApp.hidden = false
  }
  $effect(() => {
    if (!shell?.isConnected) return
    if (showLoadError) return dropSeo()
    void S.nav.idx
    const viewReady = !neededView || !!views[neededView]
    if (S.notFound || S.view !== 'routing' || (landing && landing.path !== location.pathname)) {
      if (viewReady) dropSeo()
      return
    }
    if (S.fatal) return landing ? keepSnapshot() : dropSeo()
    if (S.loading || routeBooting || !viewReady) return
    if (landing) {
      const detail = landing.path.startsWith('/asset/') ? S.asset : S.asnView
      if (!detail || detail.loading) return
      if (detail.error || detail.unavailable || detail.notfound) return keepSnapshot()
    }
    dropSeo()
  })

  onMount(async () => {
    applyTheme(localStorage.getItem('ipc-theme') || 'auto')
    if (shell?.isConnected) {
      app.inert = true
      if (status) status.hidden = false
      if (openApp) openApp.onclick = dropSeo
      slowTimer = setTimeout(() => {
        if (landing && openApp) openApp.hidden = false
        else dropSeo()
      }, 12000)
    }

    S.showIxRs = localStorage.getItem('ipc-show-ix-rs') === '1'
    S.policyMode = localStorage.getItem('ipc-policy-mode') === '1'   // 平铺 / 路由策略记忆态(默认平铺)
    const gm = localStorage.getItem('ipc-graph-mode')
    if (gm === 'live' || gm === 'snapshot') S.graphMode = gm
    S.advWhois = localStorage.getItem('ipc-adv-whois') === '1'   // 「高级搜索」记忆态
    S.probePinned = localStorage.getItem('ipc-probe-pinned') !== '0'   // 首页探测卡片默认显示(记忆态, 默认开)
    const qp = initQp
    setLang(qp.get('lang') || localStorage.getItem('ipc-lang')
      || ((navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en'))

    // peeras 首页(/, 无 ?q)与 /whois、/probe 深链 = WHOIS 视图: 不依赖引擎/meta, 立刻**同步**解析并渲染终态。
    // 关键: 不能只切 view 而把目标留到下面 await 之后再解析 —— 否则首帧落在 WHOIS 首页(地球/立体字可见),
    // 等 meta 拉完才 applyRoute 出详情, 会从首页"动画收起"到详情。这里同步 applyRoute, 让首帧直接就是详情/首页终态。
    const whoisLanding = initWhois
    if (whoisLanding) { ensureView('WhoisView'); S.view = 'whois'; S.loading = false; applyRoute({ initial: true }) }

    // /trace 同理: 全球路由跟踪是纯前端可视化(globalping MTR), 不依赖引擎/meta。直接深开 /trace 时
    // 也立刻**同步**切到 trace 视图渲染, 否则首帧会落在「路由分析·正在加载查询引擎」boot 闪屏;
    const traceLanding = initTrace
    if (traceLanding) { ensureView('RouteTraceView'); S.view = 'trace'; S.loading = false; applyRoute({ initial: true }) }

    // 404 同理: 未定义的 URL 不依赖引擎/meta, 立刻同步渲染 NotFound, 不闪「路由分析·加载引擎」boot。
    const notFoundLanding = initNotFound
    if (notFoundLanding) { ensureView('NotFound'); S.loading = false; applyRoute({ initial: true }) }

    // 选定数据宿主: 直连 CN 时同源，经过 Cloudflare 时走 data.peer.as。
    // wasm 同源打包(CN 完整自托管); CF 节点超 25MiB 的 wasm 回退外部 CDN(见 db.js wasmSrcs)。
    // edge 存入 store, 供空状态显示「正在使用中国优化服务器」赞助提示。
    S.edge = await configure()

    // 路由监听 + Esc 尽早注册(独立于数据/引擎): 直开 /whois 也要能 PJAX 前进后退、Esc。
    window.addEventListener('popstate', () => applyRoute())
    window.addEventListener('keydown', e => { if (e.key === 'Escape') { S.about = false; S.changelog = false; S.pathHelp = false; S.menu = false; S.side = false; S.exportOpen = false; S.exportOverride = null; if (S.detailKind) hardCloseDetail() } })
    document.addEventListener('visibilitychange', () => {
      if (document.hidden || !S.meta) return
      refreshMeta().then(changed => {
        if (changed && S.rows.length && ['global', 'country', 'subnet'].includes(S.mode)) S.dataStale = true
      }).catch(() => {})
    })

    // meta.json 必须拿最新的(它带 version, 决定其它文件的 ?v=); no-cache 强制条件请求(未变则 304, 变了取新)。
    // getData 带回退: 选定宿主(可能是 CN VPS)失败时整体回退 CF。失败置 fatal(路由视图显示), 但不 return ——
    // WHOIS 视图不依赖 meta, 仍要能用; 故继续 applyRoute。
    try {
      await ensureMeta()
      if (!notFoundLanding) ensureBasic().catch(() => {})
    }
    catch (e) { S.fatal = `meta.json: ${e.message}（先跑 ipc export-parquet）` }

    const cc0 = qp.get('cc'); if (cc0) S.filters.cc = ccLabel(cc0.toUpperCase())
    const city0 = qp.get('city'); if (city0) S.filters.city = city0

    // 首页、trace 与 404 已解析；其余路由按查询类型选择引擎。
    if (!whoisLanding && !traceLanding && !notFoundLanding) {
      try { await applyRoute({ initial: true }) }
      finally { routeBooting = false; reserveDetail = false }
    }
  })
</script>

{#if S.notFound}
  <!-- 404: 完全独立的整屏页面, 不挂任何 app 外壳(无 Sidebar / Topbar / MobileBar) -->
  {#if views.NotFound}
    {@const NotFoundComp = views.NotFound}
    <NotFoundComp target={S.notFound.target} />
  {/if}
{:else}
<div class="app">
  <Sidebar />
  <!-- 左上角开合按钮(桌面专用, 首页 + 路由分析两页都有); 抽屉展开时由侧栏自带的关闭钮/遮罩收起 -->
  {#if !S.side}
    <button class="sidetoggle" onclick={() => (S.side = true)} aria-label={t('menu')} aria-expanded={S.side}>
      <Fa icon={iMenu} />
    </button>
  {/if}
  {#if S.view === 'whois'}
    <!-- WHOIS·RDAP 独立视图(自带 MobileBar + 全宽 record, 无 Topbar 过滤器 / 无右侧详情面板) -->
    {#if views.WhoisView}
      {@const WhoisViewComp = views.WhoisView}
      <WhoisViewComp />
    {:else}
      <main class="main"><div class="boot"><Fa icon={iSpinner} spin /> <span>{t('loading')}</span></div></main>
    {/if}
  {:else if S.view === 'trace'}
    <!-- 全球路由跟踪(globalping MTR + 自有 IP 库, 3D 地球; 自带 MobileBar) -->
    {#if views.RouteTraceView}
      {@const RouteTraceViewComp = views.RouteTraceView}
      <RouteTraceViewComp />
    {:else}
      <main class="main"><div class="boot"><Fa icon={iSpinner} spin /> <span>{t('loading')}</span></div></main>
    {/if}
    <!-- 点击 trace 面板里的 IP/ASN -> 浮窗复用 InsightDrawer 展示 insight -->
    <InsightDrawer floating onclose={clearDetail} />
  {:else}
    <main class="main">
      <MobileBar />
      <Topbar />
      <div class="content">
        {#if S.fatal}
          <div class="fatal"><b>×</b> {S.fatal}</div>
        {:else if S.loading || routeBooting}
          <div class="boot"><Fa icon={iSpinner} spin /> <span>{S.msg || t('loading')}</span></div>
        {:else if S.mode === 'ixp'}
          {#if views.IxpView}
            {@const IxpViewComp = views.IxpView}
            <IxpViewComp />
          {:else}
            <div class="boot"><Fa icon={iSpinner} spin /> <span>{t('loading')}</span></div>
          {/if}
        {:else if S.mode === 'dns'}
          {#if views.DnsView}
            {@const DnsViewComp = views.DnsView}
            <DnsViewComp />
          {:else}
            <div class="boot"><Fa icon={iSpinner} spin /> <span>{t('loading')}</span></div>
          {/if}
        {:else if S.mode === 'asset'}
          {#if views.AsSetView}
            {@const AsSetViewComp = views.AsSetView}
            <AsSetViewComp />
          {:else}
            <div class="boot"><Fa icon={iSpinner} spin /> <span>{t('loading')}</span></div>
          {/if}
        {:else}
          <Results />
        {/if}
      </div>
    </main>
    <InsightDrawer reserve={reserveDetail} />
  {/if}
</div>
{/if}
{#if views.AboutModal}{@const AboutModalComp = views.AboutModal}<AboutModalComp />{/if}
{#if views.ChangelogModal}{@const ChangelogModalComp = views.ChangelogModal}<ChangelogModalComp />{/if}
{#if views.PathHelpModal}{@const PathHelpModalComp = views.PathHelpModal}<PathHelpModalComp />{/if}
{#if views.ExportModal}{@const ExportModalComp = views.ExportModal}<ExportModalComp />{/if}

{#if showLoadError}
  <div class="load-error" role="alert">
    <span>{S.lang === 'zh' ? '页面资源加载失败，请刷新后重试。' : 'Page resources failed to load. Refresh to try again.'}</span>
    <button onclick={() => location.reload()}>{S.lang === 'zh' ? '刷新页面' : 'Refresh page'}</button>
    {#if failedView !== neededView}
      <button onclick={() => { failedView = null; S.about = S.changelog = S.pathHelp = S.exportOpen = false }}>{t('detail_close')}</button>
    {/if}
  </div>
{:else if S.dataStale}
  <div class="load-error" role="status">
    <span>{S.lang === 'zh' ? '路由快照已更新，详情已自动加载最新数据。' : 'Routing snapshot updated; details now load the latest data.'}</span>
    <button onclick={() => searchNow()}>{S.lang === 'zh' ? '刷新列表' : 'Refresh list'}</button>
    <button onclick={() => { S.dataStale = false }}>{t('detail_close')}</button>
  </div>
{/if}

<style>
  .load-error {
    position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 100;
    width: max-content; max-width: 94vw; padding: 14px; display: flex; align-items: center; gap: 12px;
    color: var(--fg); background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
    font: 14px var(--sans); box-shadow: 0 6px 24px #0003;
  }
  .load-error button { cursor: pointer; white-space: nowrap; color: var(--accent); border: 0; background: transparent; }
  .app { display: flex; min-height: 100vh; min-height: 100dvh; }
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  /* 左上角开合按钮: 固定悬浮, 用主题 token 与页面同色(明暗自适应)。抽屉收起时常驻。 */
  .sidetoggle {
    position: fixed; top: 12px; left: 12px; z-index: 31;
    display: inline-flex; align-items: center; justify-content: center; width: 38px; height: 38px;
    background: var(--panel); border: 1px solid var(--line); border-radius: 9px;
    color: var(--muted); cursor: pointer; box-shadow: 0 6px 18px -12px rgba(0,0,0,.45);
    -webkit-tap-highlight-color: transparent; outline: none; appearance: none;
    transition: border-color .14s, color .14s, background .14s;
  }
  .sidetoggle:hover { color: var(--fg); border-color: var(--accent); background: var(--alt); }
  .sidetoggle:active { background: var(--alt); }            /* 明确 active 态, 避免 UA 默认白底闪烁 */
  .sidetoggle:focus-visible { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-dim); }
  .sidetoggle :global(svg) { width: 15px; }
  /* flex 列: 让空状态的赞助条用 margin-top:auto 贴到底部; 底 padding 14px 与侧栏 .foot 对齐 */
  .content { flex: 1; padding: 6px 18px 14px; display: flex; flex-direction: column; }
  .boot { padding: 70px 20px; text-align: center; color: var(--muted); font: 13px var(--mono); display: flex; align-items: center; justify-content: center; gap: 10px; }
  .boot :global(svg) { color: var(--accent); }
  .fatal { padding: 40px 20px; color: #e06c6c; font-size: 13px; }
  .fatal b { color: #e06c6c; }
  @media (max-width: 820px) {
    .app { flex-direction: column; }
    /* 底部留出 iOS/安卓浏览器底栏 + 刘海安全区, 左右留出横屏刘海 → 内容不被系统 UI 遮住 */
    .content {
      padding: 4px calc(12px + env(safe-area-inset-right, 0px)) calc(24px + env(safe-area-inset-bottom, 0px)) calc(12px + env(safe-area-inset-left, 0px));
    }
    .sidetoggle { display: none; }   /* 移动端用 MobileBar 的菜单钮 */
  }
</style>
