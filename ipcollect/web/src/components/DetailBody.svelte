<script module>
  let _pathGraph = null
  let _pathGraphP = null
</script>

<script>
  // 详情正文(按 S.detailKind 分派): ASN -> AsnDetail; 域名 -> DomainDetail; 前缀/IP -> 本组件内联渲染
  // (概览 pill + MOAS + PathGraph[快照/实时切换 + RIS Live 抖动流] + 上下级 + paths 表 + IRR/RPKI + IP WHOIS)。
  // 从 InsightDrawer 抽出, 供 InsightDrawer(右侧抽屉 / trace 浮窗)与 WhoisView(首页内联)共用同一份渲染。
  import Fa from 'svelte-fa'
  import { S } from '../lib/store.svelte.js'
  import { t } from '../lib/i18n.js'
  import { features } from '../lib/site.js'
  import { compilePathQuery, asnName, asnLogo } from '../lib/bgp.js'
  import { createLiveBgpSession } from '../lib/live-bgp.js'
  import { holderOrg } from '../lib/rdap.js'
  import { showInsight, showAsn } from '../lib/queries.js'
  import { iStar, iUp, iDown, iSpinner, iRefresh } from '../lib/icons.js'
  import AsPath from './AsPath.svelte'
  import Whois from './Whois.svelte'
  import AsnDetail from './AsnDetail.svelte'
  import DomainDetail from './DomainDetail.svelte'
  import PolicyDetail from './PolicyDetail.svelte'
  import OriginStatus from './OriginStatus.svelte'
  import LiveStreamBar from './LiveStreamBar.svelte'

  let PathGraphComp = $state(_pathGraph)
  function ensurePathGraph() {
    if (PathGraphComp) return
    if (_pathGraph) { PathGraphComp = _pathGraph; return }
    if (!_pathGraphP) {
      _pathGraphP = import('./PathGraph.svelte').then(m => {
        _pathGraph = m.default
        return _pathGraph
      }).catch(e => { _pathGraphP = null; throw e })
    }
    _pathGraphP.then(c => { PathGraphComp = c }).catch(() => {})
  }

  const canLive = features.liveBgp

  let ins = $derived(S.insight)
  // 库内无前缀覆盖该 IP(bareIp): 支持实时查 RIPE RIS(默认实时), 若切快照或实时也无可见路由则显示占位。
  let bare = $derived(!!ins?.bareIp)
  let subj = $derived(ins?.prefix || ins?.bareIp || '')   // WHOIS/holder/实时查询主体: 前缀或裸 IP

  // ── 快照 / 实时模式切换 ──
  // 普通前缀: 读写全局 S.graphMode + localStorage('ipc-graph-mode') (默认 snapshot)。
  // 裸 IP(bareIp): 默认进入 live(自动实时查), 不覆写用户的全局偏好; 切回快照仍可查看库内无覆盖说明。
  let bareMode = $state('live')
  $effect(() => {
    void ins?.bareIp
    if (ins?.bareIp) bareMode = 'live'
  })
  let effectiveMode = $derived(!canLive ? 'snapshot' : (bare ? bareMode : S.graphMode))
  let isLive = $derived(effectiveMode === 'live')

  function setGraphMode(next) {
    if (!canLive || (next !== 'snapshot' && next !== 'live')) return
    if (bare) {
      bareMode = next
    } else {
      S.graphMode = next
      try { localStorage.setItem('ipc-graph-mode', next) } catch { /* ignore */ }
    }
  }

  // ── 实时会话状态(RIPEstat Looking Glass + RIS Live WebSocket) ──
  let liveLoading = $state(false)
  let liveError = $state('')
  let liveData = $state.raw(null)           // aggregatePeers 结果: { prefix, paths, n_paths, rrc_count, origin_asn, origins, n_origins }
  let liveMatchedPrefix = $state('')
  let liveLatestTime = $state('')
  let liveStreamState = $state('idle')
  let livePaused = $state(false)
  let liveEvents = $state.raw([])
  let liveStats = $state({ announce: 0, change: 0, withdraw: 0, refresh: 0, total: 0 })
  let liveFlash = $state.raw(null)
  let liveRefreshing = $state(false)
  let _liveCtrl = null

  function resetLiveState() {
    liveLoading = false
    liveError = ''
    liveData = null
    liveMatchedPrefix = ''
    liveLatestTime = ''
    liveStreamState = 'idle'
    livePaused = false
    liveEvents = []
    liveStats = { announce: 0, change: 0, withdraw: 0, refresh: 0, total: 0 }
    liveFlash = null
    liveRefreshing = false
  }

  $effect(() => {
    const active = canLive && S.detailKind === 'prefix' && isLive && !!subj && !ins?.loading && !ins?.error
    if (!active) {
      _liveCtrl?.destroy()
      _liveCtrl = null
      resetLiveState()
      return
    }
    const target = subj
    resetLiveState()
    const ctrl = createLiveBgpSession(target, {
      onLoading: v => { liveLoading = v; if (!v) liveRefreshing = false },
      onStreamState: st => { liveStreamState = st },
      onError: err => { liveError = err?.message || t('live_err'); liveRefreshing = false },
      onUpdate: snap => {
        liveError = ''
        if (snap.data) liveData = snap.data
        liveMatchedPrefix = snap.matchedPrefix || ''
        liveLatestTime = snap.latestTime || ''
        liveEvents = snap.events || []
        liveStats = snap.stats || { announce: 0, change: 0, withdraw: 0, refresh: 0, total: 0 }
        liveFlash = snap.flash || null
        liveStreamState = snap.streamState || liveStreamState
        livePaused = !!snap.paused
      },
    })
    _liveCtrl = ctrl
    ctrl.start()
    return () => {
      ctrl.destroy()
      if (_liveCtrl === ctrl) _liveCtrl = null
    }
  })

  function refreshLive() {
    if (!_liveCtrl || liveLoading) return
    liveRefreshing = true
    liveError = ''
    _liveCtrl.refresh()
  }

  // 实时模式下给顶部概览、MOAS、路由图与路径表使用的有效数据
  let liveOrigin = $derived(liveData?.origin_asn || null)
  let bareLiveHit = $derived(bare && isLive && !!(liveData?.paths?.length))
  let displayOriginAsn = $derived(bare ? (bareLiveHit ? liveOrigin : null) : ins?.origin_asn)
  let originLogo = $derived(displayOriginAsn ? asnLogo(displayOriginAsn) : null)
  let liveOriginDiff = $derived(!bare && isLive && !!liveOrigin && !!ins?.origin_asn && liveOrigin !== ins.origin_asn)

  // IRR 来源库权威性(RIR 直营=权威绿; 第三方=中性灰)。
  let irrAuth = $derived(new Set(S.meta?.irr?.authoritative || []))
  const isAuth = s => irrAuth.has(String(s).toUpperCase())
  let pq = $derived(compilePathQuery(S.filters.path))

  // 去重路径默认只显示 5 行, 可展开。换前缀或切换模式时重置。
  const PATHS_HEAD = 5
  let pathsOpen = $state(false)
  $effect(() => { void subj; void effectiveMode; pathsOpen = false })
  let activePaths = $derived(isLive ? (liveData?.paths || []) : (ins?.paths || []))
  let shownPaths = $derived(activePaths ? (pathsOpen ? activePaths : activePaths.slice(0, PATHS_HEAD)) : [])

  // MOAS origin 列表默认只显示 9 个, 可折叠展开。换前缀时重置。
  const ORIGINS_HEAD = 9
  let originsOpen = $state(false)
  $effect(() => { void subj; originsOpen = false })
  let activeOrigins = $derived(bare ? (bareLiveHit ? (liveData?.origins || []) : []) : (ins?.origins || []))
  let activeNOrigins = $derived(bare ? (bareLiveHit ? (liveData?.n_origins || 0) : 0) : (ins?.n_origins || 0))
  let shownOrigins = $derived(activeOrigins ? (originsOpen ? activeOrigins : activeOrigins.slice(0, ORIGINS_HEAD)) : [])

  // 路由图传参 rec
  let graphRec = $derived.by(() => {
    if (isLive) {
      if (!liveData?.paths?.length) return null
      return {
        paths: liveData.paths,
        pid: null,
        origin_asn: liveData.origin_asn,
        origins: liveData.origins?.map(o => o.asn),
        prefix: liveMatchedPrefix || subj,
      }
    }
    if (bare || !ins?.paths?.length) return null
    return {
      paths: ins.paths,
      pid: ins.pid,
      origin_asn: ins.origin_asn,
      origins: ins.origins?.map(o => o.asn),
      prefix: ins.prefix,
    }
  })

  // 进入前缀详情时即并行预载 PathGraph chunk(裸 IP 支持实时查也预载)，避免数据返回后再补载引发 CLS。
  $effect(() => {
    if (S.detailKind === 'prefix' && (!bare || canLive)) {
      ensurePathGraph()
    }
  })

  // IP 所属组织(RDAP inetnum 持有者): 与 origin ASN(运营商)不同, 实时查、失败静默。换前缀重置。
  let holder = $state('')
  $effect(() => {
    const px = ins?.prefix || ins?.bareIp
    holder = ''
    if (px) holderOrg(px).then(h => { if ((S.insight?.prefix || S.insight?.bareIp) === px && h) holder = h })
  })
</script>

{#if S.detailKind === 'asn'}
  <AsnDetail />
{:else if S.detailKind === 'policy'}
  <PolicyDetail />
{:else if S.detailKind === 'domain'}
  <DomainDetail />
{:else if ins?.loading}
  <div class="dload"><Fa icon={iSpinner} spin /> {t('querying')}</div>
{:else if ins?.error}
  <div class="dload err">{ins.error}</div>
{:else if ins}
  <h2 class="dh2">
    <span>{subj}</span>
    {#if bare}
      {#if bareLiveHit && liveMatchedPrefix && liveMatchedPrefix !== subj}
        <span class="badge b-ok livepfx-tag" title={t('live_matched_pfx')}>→ {liveMatchedPrefix}</span>
      {:else}
        <span class="loc">· {t('no_cover')}</span>
      {/if}
      {#if originLogo}
        <button type="button" class="hlogo-btn" onclick={() => showAsn(displayOriginAsn)} title="AS{displayOriginAsn}{asnName(displayOriginAsn) ? ` · ${asnName(displayOriginAsn)}` : ''}">
          <img class="hlogo" class:lbg={originLogo.lightBg} class:dbg={originLogo.darkBg} src={originLogo.src} alt="" width="16" height="16" decoding="async" />
        </button>
      {/if}
    {:else}
      {#if ins.loc}<span class="loc">· {ins.loc}</span>{/if}
      {#if originLogo}
        <button type="button" class="hlogo-btn" onclick={() => showAsn(ins.origin_asn)} title="AS{ins.origin_asn}{ins.origin_name ? ` · ${ins.origin_name}` : ''}">
          <img class="hlogo" class:lbg={originLogo.lightBg} class:dbg={originLogo.darkBg} src={originLogo.src} alt="" width="16" height="16" decoding="async" />
        </button>
      {/if}
    {/if}
  </h2>

  {#if !bare}
  <div class="pill">
    origin asn <button class="originlink" onclick={() => showAsn(ins.origin_asn)} disabled={!ins.origin_asn}><b>{ins.origin_asn || ''}</b>{ins.origin_name ? ` (${ins.origin_name})` : ''}</button><OriginStatus rpki={ins.rpki} irr={ins.irr} unknown />
    {#if ins.n_origins > 1}<span class="badge b-moas moastag" title={t('moas_note')}>{t('moas')} · {ins.n_origins}</span>{/if}
    · {ins.paths.length} {t('distinct')} / {ins.n_paths || 0} {t('peers')}
    {#if S.meta?.dfz_ref}
      · <span class="badge {ins.lowvis ? 'b-warn' : 'b-ok'}">{ins.n_paths || 0}/{S.meta.dfz_ref} {ins.lowvis ? t('lowvis') : 'DFZ'}</span>
    {/if}
  </div>
  {:else if bareLiveHit}
  <div class="pill live-bare-pill">
    <span class="badge b-ok livetag">LIVE</span>
    origin asn <button class="originlink" onclick={() => showAsn(liveData.origin_asn)} disabled={!liveData.origin_asn}><b>{liveData.origin_asn || ''}</b>{asnName(liveData.origin_asn) ? ` (${asnName(liveData.origin_asn)})` : ''}</button>
    {#if liveData.n_origins > 1}<span class="badge b-moas moastag" title={t('moas_note')}>{t('moas')} · {liveData.n_origins}</span>{/if}
    · {liveData.paths.length} {t('distinct')} / {liveData.n_paths} {t('peers')}
  </div>
  {/if}

  {#if holder}
    <div class="pill holder"><span class="hk">{t('ip_holder')}</span> {holder}</div>
  {/if}

  {#if activeNOrigins > 1 && activeOrigins.length}
    <div class="moasbox" data-sec="moas">
      <div class="moashdr"><span class="badge b-moas">{t('moas')} · {activeNOrigins}</span> {t('moas_origins')}</div>
      <div class="moaslist">
        {#each shownOrigins as o}
          <button class="moasitem" onclick={() => showAsn(o.asn)}>
            <b>AS{o.asn}</b>{#if asnName(o.asn)}<span class="onm">{asnName(o.asn)}</span>{/if}{#if o.peers}<span class="opeers">{o.peers} {t('peers')}</span>{/if}{#if !bare}<OriginStatus rpki={o.rpki} irr={o.irr} />{/if}
          </button>
        {/each}
        {#if originsOpen && activeOrigins.length < activeNOrigins}<span class="omore">+{activeNOrigins - activeOrigins.length}…</span>{/if}
      </div>
      {#if activeOrigins.length > ORIGINS_HEAD}
        <button class="expandrow moasexp" onclick={() => (originsOpen = !originsOpen)}>
          {originsOpen ? t('collapse') : t('show_all').replace('{n}', activeOrigins.length)}
        </button>
      {/if}
    </div>
  {/if}

  {#if bare && !canLive}
    <!-- dn42 等未启用实时 BGP 的站点: 保持原占位 -->
    <div class="nopath">{t('no_visible_path')}</div>
  {:else}
    <div class="dsec graph-hdr" data-sec="graph">
      <span class="gh-title">
        {t('graph_title')}
        {#if bare && isLive}
          <span class="gh-note">{t('live_bare_note')}</span>
        {/if}
      </span>
      {#if canLive}
        <div class="gh-ctrls">
          <div class="gmode-seg" role="radiogroup" aria-label={t('live_mode_label')}>
            <span class="gmode-pill" class:live={isLive} style="transform: translateX({isLive ? '100%' : '0%'})"></span>
            <button type="button" class="gmode-opt" class:on={!isLive} role="radio" aria-checked={!isLive}
              onclick={() => setGraphMode('snapshot')}>
              {t('live_mode_snapshot')}
            </button>
            <button type="button" class="gmode-opt" class:on={isLive} role="radio" aria-checked={isLive}
              onclick={() => setGraphMode('live')}>
              <span class="gmode-dot"
                class:on={isLive && liveStreamState === 'connected'}
                class:busy={isLive && (liveLoading || liveStreamState === 'connecting' || liveStreamState === 'reconnecting')}
                class:err={isLive && (!!liveError || liveStreamState === 'error')}></span>
              {t('live_mode_live')}
            </button>
          </div>
          <button type="button" class="gref-btn" class:show={isLive} disabled={!isLive || liveLoading}
            onclick={refreshLive} title={t('live_refresh')} aria-label={t('live_refresh')}>
            <Fa icon={iRefresh} spin={liveRefreshing || liveLoading} />
          </button>
        </div>
      {/if}
    </div>

    <div class="graph-stage">
      {#key `${subj}:${effectiveMode}`}
        <div class="stage-pane">
          {#if isLive}
            {#if liveLoading && !liveData}
              <div class="graph-placeholder live-ph">
                <Fa icon={iSpinner} spin /> {t('live_loading')}
              </div>
            {:else if liveError && !liveData}
              <div class="graph-placeholder live-err">
                <span>{t('live_err')}：{liveError}</span>
                <button type="button" class="retry-btn" onclick={refreshLive}>{t('live_retry')}</button>
              </div>
            {:else if graphRec}
              {#if PathGraphComp}
                <PathGraphComp rec={graphRec} liveFlash={liveFlash} liveMode={true} />
              {:else}
                <div class="graph-placeholder"><Fa icon={iSpinner} spin /> {t('loading')}</div>
              {/if}
            {:else}
              <div class="nopath">{bare ? t('live_bare_no_path') : t('live_no_path')}</div>
            {/if}

            {#if liveData || liveStreamState === 'connected' || liveStreamState === 'connecting'}
              <LiveStreamBar
                prefix={liveMatchedPrefix || subj}
                rrcCount={liveData?.rrc_count || 0}
                peerCount={liveData?.n_paths || 0}
                latestTime={liveLatestTime}
                streamState={liveStreamState}
                paused={livePaused}
                events={liveEvents}
                stats={liveStats}
                originDiff={liveOriginDiff}
                onTogglePause={() => _liveCtrl?.setPaused(!livePaused)}
                onClearEvents={() => _liveCtrl?.clearEvents()}
              />
            {/if}
          {:else if bare}
            <div class="nopath">{t('no_visible_path')}</div>
          {:else if graphRec}
            {#if PathGraphComp}
              <PathGraphComp rec={graphRec} />
            {:else}
              <div class="graph-placeholder"><Fa icon={iSpinner} spin /> {t('loading')}</div>
            {/if}
          {/if}
        </div>
      {/key}
    </div>

    {#if !bare}
      <div class="rel" data-sec="rel">
        <div class="relbox">
          <b><Fa icon={iUp} /> {t('sup')}</b>
          {#if ins.sup.length}
            {#each ins.sup as r, i}{#if i}<span class="sub-sep">⊂</span>{/if}<button class="rellink" onclick={() => showInsight(r.pid, r.prefix)}>{r.prefix}</button>{/each}
          {:else}<span class="muted">{t('none_in_db')}</span>{/if}
        </div>
        <div class="relbox">
          <b><Fa icon={iDown} /> {t('sub')}</b>
          {#if ins.sub.length}
            <div class="rels">{#each ins.sub as r}<button class="rellink" onclick={() => showInsight(r.pid, r.prefix)}>{r.prefix}</button>{/each}</div>
          {:else}<span class="muted">{t('none_in_db')}</span>{/if}
        </div>
      </div>
    {/if}

    {#if !bare || bareLiveHit}
      <h3 class="dsec" data-sec="paths">
        <span>{t('paths_all')}</span>
        {#if isLive}
          <span class="badge b-ok livetag">LIVE · {t('live_src')}</span>
        {/if}
      </h3>
      {#if isLive && liveLoading && !liveData}
        <div class="muted paths-loading"><Fa icon={iSpinner} spin /> {t('live_loading')}</div>
      {:else if shownPaths.length}
        {#key `${subj}:${effectiveMode}`}
          <div class="paths-pane">
            <table class="paths">
              <thead><tr><th>#peer</th><th>len</th><th>AS_PATH</th></tr></thead>
              <tbody>
                {#each shownPaths as g}
                  <tr class:hit={pq.hasInclude && pq.test(g.asns)}>
                    <td class="num">{g.peers}</td>
                    <td class="num">{g.asns.length}</td>
                    <td>{#if g.is_best}<span class="star"><Fa icon={iStar} /></span> {/if}<AsPath prefix={liveMatchedPrefix || ins.prefix || subj} asns={g.asnsRaw || g.asns} nav arrow /></td>
                  </tr>
                {/each}
              </tbody>
            </table>
            {#if activePaths.length > PATHS_HEAD}
              <button class="expandrow" onclick={() => (pathsOpen = !pathsOpen)}>
                {pathsOpen ? t('collapse') : t('show_all').replace('{n}', activePaths.length)}
              </button>
            {/if}
          </div>
        {/key}
      {:else if isLive}
        <div class="muted irrnone">{t('live_no_path')}</div>
      {/if}
    {/if}
  {/if}

  {#if S.meta?.has_irr}
    <h3 class="dsec" data-sec="irr">{t('sec_irr')}</h3>
    {#if ins.irrObjs?.length}
      <div class="irrlist">
        {#each ins.irrObjs as o}
          <div class="irritem">
            <button class="originlink" onclick={() => showAsn(o.origin)}><b>AS{o.origin}</b></button>{#if asnName(o.origin)}<span class="irrnm">{asnName(o.origin)}</span>{/if}{#if o.origin === displayOriginAsn}<span class="badge b-ok irrcur" title={t('irr_observed')}>●</span>{/if}
            <span class="irrsrcs">{#each o.sources as s}<span class="badge {isAuth(s) ? 'b-ok' : 'b-mute'} srcb" title={isAuth(s) ? t('irr_auth') : t('irr_thirdparty')}>{s}</span>{/each}</span>
          </div>
        {/each}
      </div>
    {:else}
      <div class="muted irrnone">{t('irr_none')}</div>
    {/if}
  {/if}
  {#if S.meta?.rpki?.as_of || S.meta?.irr?.as_of}
    <div class="provenance">
      {#if S.meta?.rpki?.as_of}<span>{t('rpki_badge')} {t('data_asof')} {S.meta.rpki.as_of}</span>{/if}
      {#if S.meta?.irr?.as_of}<span>IRR {t('data_asof')} {S.meta.irr.as_of}</span>{/if}
    </div>
  {/if}

  <Whois kind="ip" rkey={subj} />
{/if}

<style>
  .expandrow {
    width: 100%; margin-top: 2px; padding: 6px; background: transparent; border: 1px dashed var(--line);
    border-radius: 7px; color: var(--link); cursor: pointer; font: 600 11.5px var(--sans); transition: all .12s;
  }
  .expandrow:hover { border-color: var(--accent); color: var(--accent); background: var(--accent-dim); }
  .originlink { background: transparent; border: 0; padding: 0; cursor: pointer; color: var(--link); font: inherit; }
  .originlink b { color: var(--link); font-family: var(--mono); }
  .originlink:hover:not(:disabled) { text-decoration: underline; }
  .originlink:disabled { cursor: default; color: var(--muted); }
  .originlink:disabled b { color: var(--fg); }
  /* 裸 IP(库内无覆盖): 替代路由图/路径的占位说明 */
  .nopath {
    margin: 10px 0 4px; padding: 14px 16px; font-size: 12.5px; line-height: 1.6; color: var(--muted);
    background: var(--inbg); border: 1px dashed var(--line); border-radius: 8px;
  }
  .dload { color: var(--muted); padding: 30px 0; font-size: 13px; }
  .dload.err { color: var(--bad, #dc2626); }
  .graph-placeholder {
    min-height: 180px; display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap;
    color: var(--muted); font-size: 12.5px; background: var(--alt); border: 1px solid var(--line); border-radius: 8px;
    padding: 16px;
  }
  .graph-placeholder.live-err { color: var(--bad, #dc2626); }
  .retry-btn {
    padding: 4px 10px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel);
    color: var(--fg); font: 600 11.5px var(--sans); cursor: pointer; transition: border-color .14s, color .14s;
  }
  .retry-btn:hover { border-color: var(--accent); color: var(--accent); }

  /* ── 路由图标题栏 + 滑动分段切换器 ── */
  .dsec.graph-hdr { justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  .gh-title { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .gh-note { font: 500 11px var(--sans); text-transform: none; letter-spacing: 0; color: var(--muted); }
  .gh-ctrls { display: inline-flex; align-items: center; gap: 5px; margin-left: auto; text-transform: none; letter-spacing: 0; }
  .gmode-seg {
    position: relative; display: inline-grid; grid-template-columns: 1fr 1fr;
    height: 26px; padding: 2px; border-radius: 7px;
    background: var(--inbg); border: 1px solid var(--line); user-select: none;
  }
  .gmode-pill {
    position: absolute; top: 2px; left: 2px; bottom: 2px; width: calc(50% - 2px);
    background: var(--accent); border-radius: 5px;
    box-shadow: 0 2px 8px var(--accent-dim);
    transition: transform .26s cubic-bezier(.34, 1.25, .64, 1), background .2s ease;
    will-change: transform; z-index: 0;
  }
  .gmode-opt {
    position: relative; z-index: 1; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    min-width: 56px; padding: 0 10px; border: 0; border-radius: 5px; background: transparent;
    color: var(--muted); font: 600 11px var(--sans); cursor: pointer; white-space: nowrap;
    transition: color .2s ease;
  }
  .gmode-opt.on { color: var(--accent-fg); }
  .gmode-opt:not(.on):hover { color: var(--fg); }
  .gmode-dot {
    width: 6px; height: 6px; border-radius: 999px; background: currentColor; opacity: .45;
    transition: background .2s, opacity .2s, box-shadow .2s;
  }
  .gmode-dot.on {
    background: #6ee7b7; opacity: 1;
    box-shadow: 0 0 0 2px rgba(110, 231, 183, .3);
    animation: dotBreath 2s ease-in-out infinite;
  }
  .gmode-dot.busy { background: #fde68a; opacity: 1; animation: dotBreath .9s ease-in-out infinite; }
  .gmode-dot.err { background: #fca5a5; opacity: 1; }
  @keyframes dotBreath {
    0%, 100% { opacity: .65; transform: scale(.9); }
    50% { opacity: 1; transform: scale(1.15); }
  }
  .gref-btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 26px; width: 0; padding: 0; opacity: 0; pointer-events: none; overflow: hidden;
    background: var(--inbg); border: 1px solid transparent; border-radius: 7px;
    color: var(--muted); cursor: pointer;
    transition: width .22s cubic-bezier(.4, 0, .2, 1), opacity .18s ease, border-color .16s, color .14s;
  }
  .gref-btn.show { width: 26px; opacity: 1; pointer-events: auto; border-color: var(--line); }
  .gref-btn:hover:not(:disabled) { color: var(--accent); border-color: var(--accent); background: var(--accent-dim); }
  .gref-btn:disabled { opacity: .45; cursor: default; }
  .gref-btn :global(svg) { width: 11px; height: 11px; }

  /* ── 快照 ↔ 实时 丝滑内容过渡 ── */
  .graph-stage { position: relative; }
  .stage-pane { animation: modeSwap .26s cubic-bezier(.22, 1, .36, 1); }
  .paths-pane { animation: modeSwap .24s cubic-bezier(.22, 1, .36, 1); }
  @keyframes modeSwap {
    from { opacity: 0; transform: translateY(5px) scale(.994); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  .livetag { font-size: 9.5px; padding: 0 5px; letter-spacing: .04em; }
  .livepfx-tag { font-family: var(--mono); font-size: 11px; }
  .live-bare-pill { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; }
  .paths-loading { font-size: 12px; display: inline-flex; align-items: center; gap: 6px; padding: 8px 0; }

  h2 { font: 600 15px var(--mono); margin: 0 0 7px; color: var(--fg); }
  h2.dh2 { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  h2 .loc { color: var(--muted); font-weight: 400; font-size: 13px; font-family: var(--sans); }
  .hlogo-btn { display: inline-flex; align-items: center; justify-content: center; background: transparent; border: 0; padding: 0; margin: 0; cursor: pointer; line-height: 0; }
  .hlogo { width: 16px; height: 16px; border-radius: 3px; object-fit: contain; display: block; }
  .hlogo.lbg { background: var(--logo-lbg); padding: 1px; box-sizing: border-box; }
  .hlogo.dbg { background: var(--logo-dbg); padding: 1px; box-sizing: border-box; }
  .pill { font-size: 11.5px; color: var(--muted); margin-bottom: 6px; line-height: 1.7; }
  .pill b { color: var(--fg); font-family: var(--mono); }
  .pill.holder { color: var(--fg); font-size: 12.5px; font-family: var(--sans); margin-top: -2px; }
  .pill.holder .hk { font: 700 9px var(--sans); letter-spacing: .12em; text-transform: uppercase; color: var(--muted); margin-right: 6px; }
  .moastag { margin: 0 4px; font-size: 10px; padding: 0 6px; vertical-align: middle; cursor: help; }
  .moasbox { margin: 6px 0 2px; padding: 9px 11px; border: 1px solid color-mix(in srgb, #8b5cf6 32%, transparent); border-radius: 8px; background: color-mix(in srgb, #8b5cf6 7%, transparent); }
  .moashdr { font-size: 11px; color: var(--muted); margin-bottom: 7px; display: flex; align-items: center; gap: 7px; }
  .moaslist { display: flex; flex-wrap: wrap; gap: 6px 8px; }
  .moasitem { display: inline-flex; align-items: baseline; gap: 6px; background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 3px 8px; cursor: pointer; font: 12px var(--sans); transition: border-color .12s; }
  .moasitem:hover { border-color: var(--accent); }
  .moasitem b { color: var(--link); font-family: var(--mono); font-weight: 700; }
  .moasitem .onm { color: var(--fg); }
  .moasitem .opeers { color: var(--muted); font-size: 10.5px; font-family: var(--mono); }
  .omore { color: var(--muted); font-size: 11px; align-self: center; }
  .moasexp { margin-top: 8px; }
  .dsec { font: 700 11px var(--sans); letter-spacing: .05em; text-transform: uppercase; color: var(--accent); margin: 20px 0 8px; border-top: 1px solid var(--line2); padding-top: 13px; display: flex; align-items: center; gap: 7px; }
  .rel { margin-top: 8px; }
  .relbox { margin: 10px 0 0; font-size: 12px; }
  .relbox b { color: var(--muted); font-weight: 600; display: inline-flex; align-items: center; gap: 6px; }
  .rels { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 5px 11px; }
  .rellink { background: transparent; border: 0; color: var(--link); cursor: pointer; font: 12px var(--mono); padding: 0; }
  .rellink:hover { text-decoration: underline; }
  .sub-sep { color: var(--muted); margin: 0 6px; }
  .muted { color: var(--muted); }
  .irrlist { display: flex; flex-direction: column; gap: 5px; margin-top: 4px; }
  .irritem { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; font-size: 12px; }
  .irritem .originlink b { font-family: var(--mono); }
  .irrnm { color: var(--fg); }
  .irrcur { font-size: 8px; padding: 0 4px; align-self: center; }
  .irrsrcs { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-left: auto; }
  .srcb { font-size: 9.5px; padding: 0 5px; cursor: help; }
  .irrnone { font-size: 12px; margin-top: 2px; }
  .provenance { display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--muted); font-size: 10.5px; margin: 14px 0 2px; }
  table.paths { border-collapse: collapse; width: 100%; font-size: 12px; }
  table.paths th { text-align: left; font: 700 10px var(--mono); text-transform: uppercase; color: var(--muted); padding: 4px 9px; border-bottom: 1px solid var(--line); }
  table.paths td { padding: 5px 9px; border-bottom: 1px solid var(--line2); vertical-align: top; }
  table.paths td.num { font-family: var(--mono); text-align: right; color: var(--muted); white-space: nowrap; }
  table.paths tr.hit { background: var(--hit); }
  .star { color: var(--signal); }
  @media (max-width: 820px) {
    /* 标题下移一点, 避免顶到右上浮岛(抽屉模式) */
    h2 { margin-top: 16px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .gmode-pill, .gref-btn { transition: none; }
    .stage-pane, .paths-pane, .gmode-dot.on, .gmode-dot.busy { animation: none; }
  }
</style>
