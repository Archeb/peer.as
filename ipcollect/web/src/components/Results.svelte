<script>
  import { untrack } from 'svelte'
  import Fa from 'svelte-fa'
  import { S } from '../lib/store.svelte.js'
  import { t } from '../lib/i18n.js'
  import { isLowVis, parseBest, ccLabel, placeLabel } from '../lib/bgp.js'
  import { sortRows, showInsight, closeInsight } from '../lib/queries.js'
  import { iStar, iSignal, iChevD, iChevR } from '../lib/icons.js'
  import AsnTag from './AsnTag.svelte'
  import AsPath from './AsPath.svelte'
  import OriginStatus from './OriginStatus.svelte'
  import OverviewStats from './OverviewStats.svelte'
  import PolicyGroups from './PolicyGroups.svelte'

  // DMIT 赞助 logo(本地 public/dmit.svg)。绝对化以适配任意部署根(同 db.js 的做法)。
  const DMIT = new URL('./dmit.svg', document.baseURI).href

  let showPolicyGroups = $derived(!!(S.policies?.items?.length) && S.policyMode)

  let hasPath = $derived((S.filters.path || '').trim().length > 0)
  let rsMode = $derived(S.rows.some(r => r.rs_path != null))
  let weightedPath = $derived(hasPath && !rsMode && !!S.meta?.has_path_weights)
  let cols = $derived(4 + (hasPath ? 1 : 0)) // prefix, origin, loc, #path (+seg col always) (+match)

  // 渐进式表格渲染: 每次 S.rows 变化只首绘 60 行，滚动接近底部哨兵时再按帧追加 60 行，
  // 避免 500 行(10k+ DOM 节点)一次性挂载阻塞主线程。
  const INIT_ROWS = 60
  const CHUNK_ROWS = 60
  let visibleCount = $state(INIT_ROWS)
  let sentinelEl = $state(null)
  let visibleRows = $derived(S.rows.length > visibleCount ? S.rows.slice(0, visibleCount) : S.rows)
  let hasMoreRows = $derived(visibleCount < S.rows.length)

  $effect(() => {
    const rows = S.rows
    visibleCount = Math.min(INIT_ROWS, rows.length)
  })

  $effect(() => {
    const pid = S.selectedPid
    if (pid == null) return
    const rows = S.rows
    const vc = untrack(() => visibleCount)
    if (vc >= rows.length) return
    const idx = rows.findIndex(r => r.pid === pid)
    if (idx >= vc) visibleCount = Math.min(rows.length, idx + CHUNK_ROWS)
  })

  $effect(() => {
    const el = sentinelEl
    if (!el || !hasMoreRows) return
    let rafId = 0
    const pump = () => {
      rafId = 0
      const cur = untrack(() => visibleCount)
      const total = S.rows.length
      if (cur >= total) return
      visibleCount = Math.min(total, cur + CHUNK_ROWS)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        if (el.isConnected && untrack(() => visibleCount) < S.rows.length) {
          if (el.getBoundingClientRect().top <= window.innerHeight + 400) pump()
        }
      })
    }
    if (typeof IntersectionObserver !== 'function') {
      rafId = requestAnimationFrame(pump)
      return () => { if (rafId) cancelAnimationFrame(rafId) }
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting) && !rafId) {
        rafId = requestAnimationFrame(pump)
      }
    }, { root: null, rootMargin: '400px 0px' })
    io.observe(el)
    return () => {
      io.disconnect()
      if (rafId) cancelAnimationFrame(rafId)
    }
  })

  function rowClick(r) {
    if (S.streaming) return
    if (S.selectedPid === r.pid) closeInsight()
    else showInsight(r.pid, r.prefix)
  }
  const loc = r => placeLabel(r.province, r.city, r.cc)
  const pct = r => {
    const n = Number(r.match_ratio) || 0
    return (n * 100).toLocaleString(S.lang === 'zh' ? 'zh-CN' : 'en-US', { maximumFractionDigits: n < .01 ? 2 : 1 }) + '%'
  }
  function arrow(key) { return S.sortKey === key ? (S.sortDir < 0 ? '▾' : '▴') : '' }
</script>

{#if showPolicyGroups}
  <PolicyGroups />
{:else if S.rows.length}
  <div class="tablewrap" class:streaming={S.streaming} aria-busy={S.streaming}>
    <table inert={S.streaming || undefined}>
      <thead>
        <tr>
          <th onclick={() => sortRows('prefix')}>{t('col_prefix')} <span class="ar">{arrow('prefix')}</span></th>
          <th onclick={() => sortRows('origin_asn')}>{t('col_origin')} <span class="ar">{arrow('origin_asn')}</span></th>
          <th onclick={() => sortRows('city')}>{t('col_loc')} <span class="ar">{arrow('city')}</span></th>
          <th class="num" onclick={() => sortRows('n_paths')}>{t('col_path')} <span class="ar">{arrow('n_paths')}</span></th>
          <th class="nosort">{t('col_seg')}</th>
          {#if hasPath}<th class:ns={!weightedPath} onclick={() => weightedPath && sortRows('match_ratio')}>{rsMode ? t('col_rs_path') : t('col_match')} <span class="ar">{weightedPath ? arrow('match_ratio') : ''}</span></th>{/if}
        </tr>
      </thead>
      <tbody>
        {#each visibleRows as r, i (i)}
          {@const sel = S.selectedPid === r.pid}
          {@const low = isLowVis(r)}
          <tr class="prow" class:hit={r._best} class:selected={sel} onclick={() => rowClick(r)}>
            <td class="pfx">
              <span class="chev"><Fa icon={sel ? iChevD : iChevR} /></span>{r.prefix}
            </td>
            <td><span class="origcell"><AsnTag asn={r.origin_asn} logo /><OriginStatus rpki={r.rpki} irr={r.irr} />{#if r.n_origins > 1}<span class="badge b-moas moas" title={t('moas_note')}>{t('moas')} {r.n_origins}</span>{/if}</span></td>
            <td class="loc">{loc(r)}</td>
            <td class="num">
              <span class="np">{r.n_paths ?? 0}</span>
              {#if low}<span class="badge b-warn lv" title={t('lowvis')}><Fa icon={iSignal} /></span>{/if}
            </td>
            <td class="seg">{#if r.segs && r.segs.length}<span class="segn">{r.segs.length}</span>{/if}</td>
            {#if hasPath}
              <td class="match">
                {#if rsMode && r.rs_path != null}
                  <span class="rsbadge" title={r.rs_ixes || r.rs_ix}>{r.rs_ix}{#if r.rs_ix_count > 1} <em>+{r.rs_ix_count - 1}</em>{/if}</span>
                  <AsPath prefix={r.prefix} asns={r.rs_asns || []} />
                {:else if weightedPath}
                  {#if r._dominant}<span class="star" title={t('match_majority')}><Fa icon={iStar} /></span>{/if}
                  <span class="ratio" title={t('match_hint')}><b>{r.matched_peers ?? 0}</b>/{r.observed_peers ?? 0}</span>
                  <span class="pct">{pct(r)}</span>
                {:else if r.best_path}
                  {#if r._best}<span class="star"><Fa icon={iStar} /></span>{/if}
                  <AsPath prefix={r.prefix} asns={parseBest(r.best_path)} dim={!r._best} />
                {/if}
              </td>
            {/if}
          </tr>
          {#if sel && r.segs && r.segs.length}
            <tr class="segrow"><td></td><td colspan={cols}>
              <div class="seghdr">{t('segs_title')}</div>
              <div class="segs">
                {#each Array.from(r.segs || []).slice(0, 64) as cidr}<span class="segpill">{cidr}</span>{/each}
              </div>
            </td></tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
  {#if hasMoreRows && !S.streaming}
    <div class="more-sentinel" bind:this={sentinelEl} aria-hidden="true"></div>
  {/if}
{:else}
  {#if S.mode === 'prompt'}
    <OverviewStats prompt />
  {:else if !S.streaming}
    <div class="empty">{t('no_results')}</div>
  {/if}
  {#if S.edge === 'cn' && (S.mode === 'prompt' || !S.streaming)}
    <!-- 仅当正使用中国优化服务器时, 在空内容区显示浅色赞助提示 -->
    <div class="cn-accel">
      <span>{t('cn_accel_pre')}</span>
      <a href="https://www.dmit.io" target="_blank" rel="noopener noreferrer" aria-label="DMIT">
        <img src={DMIT} alt="DMIT" />
      </a>
      {#if t('cn_accel_post')}<span>{t('cn_accel_post')}</span>{/if}
    </div>
  {/if}
{/if}

<style>
  .tablewrap { overflow-x: auto; -webkit-overflow-scrolling: touch; transition: opacity .16s ease, filter .16s ease; }
  .tablewrap.streaming { opacity: .48; filter: grayscale(1); user-select: none; cursor: default; }
  .tablewrap.streaming table { pointer-events: none; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 6px 11px; border-bottom: 1px solid var(--line2); white-space: nowrap; }
  thead th {
    position: sticky; top: 0; z-index: 2; background: var(--alt); color: var(--muted);
    font: 700 10.5px var(--sans); letter-spacing: .04em; text-transform: uppercase;
    cursor: pointer; border-bottom: 1px solid var(--line); user-select: none;
  }
  thead th.nosort, thead th.ns { cursor: default; }
  th.num, td.num { text-align: right; }
  .ar { color: var(--accent); }
  tbody tr.prow { cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 32px; }
  .more-sentinel { height: 1px; pointer-events: none; }
  tbody tr.prow:hover { background: var(--rowhover); }
  tr.hit { background: var(--hit); }
  tr.hit:hover { background: var(--hit-h); }
  tr.selected td { background: var(--rowhover); }
  tr.selected td.pfx { box-shadow: inset 3px 0 0 var(--accent); }
  .pfx { font-family: var(--mono); color: var(--link); }
  .chev { color: var(--muted); font-size: 9px; margin-right: 7px; display: inline-block; width: 8px; }
  tr.selected .chev, tr.prow:hover .chev { color: var(--accent); }
  .origcell { display: inline-flex; align-items: center; vertical-align: middle; }
  .loc { color: var(--fg); }
  .np { font-family: var(--mono); }
  .lv { padding: 0 5px; font-size: 9px; }
  .moas { margin-left: 6px; font-size: 9px; padding: 0 5px; cursor: help; }
  .rsbadge {
    display: inline-flex; align-items: center; gap: 3px; margin-right: 7px; padding: 1px 6px;
    border-radius: 5px; font: 600 10px var(--sans); vertical-align: 1px;
    color: color-mix(in srgb, #9665ef 65%, var(--fg));
    background: color-mix(in srgb, #9665ef 12%, transparent);
    border: 1px solid color-mix(in srgb, #9665ef 32%, transparent);
  }
  .rsbadge em { font-style: normal; opacity: .8; font-family: var(--mono); }
  .seg .segn {
    font: 600 10px var(--mono); color: var(--muted); background: var(--alt);
    border: 1px solid var(--line); border-radius: 4px; padding: 1px 6px;
  }
  .match .star { color: var(--signal); margin-right: 4px; }
  .match .ratio { font-family: var(--mono); color: var(--fg); }
  .match .ratio b { color: var(--signal); }
  .match .pct { font: 10px var(--mono); color: var(--muted); margin-left: 6px; }
  tr.segrow td { background: var(--alt); padding: 9px 12px 11px; box-shadow: inset 3px 0 0 var(--accent); }
  .seghdr { font-size: 11px; color: var(--muted); margin-bottom: 6px; }
  .segs { display: flex; flex-wrap: wrap; gap: 4px 12px; }
  .segpill { font: 11.5px var(--mono); color: var(--code); }

  .empty { color: var(--muted); padding: 40px 6px; font-size: 13px; text-align: center; }
  /* 中国优化服务器赞助提示: 文字用与 prompt 一致的 muted 色; margin-top:auto 贴到内容区底部,
     与侧栏底部控制栏(.foot)高度对齐 */
  .cn-accel {
    display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 8px;
    margin-top: auto; padding-top: 24px;margin-bottom:8px; color: var(--muted); font-size: 11.5px;
  }
  .cn-accel a { line-height: 0; }
  .cn-accel img { height: 15px; display: block; }
</style>
