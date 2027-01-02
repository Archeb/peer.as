<script module>
  let _pathGraph = null
  let _pathGraphP = null
</script>

<script>
  import { untrack } from 'svelte'
  import Fa from 'svelte-fa'
  import { S } from '../lib/store.svelte.js'
  import { t } from '../lib/i18n.js'
  import { placeLabel, regionName } from '../lib/bgp.js'
  import { showAsn } from '../lib/queries.js'
  import { iArrowL, iGraph, iPath, iSignal, iLoc, iNodes, iSpinner } from '../lib/icons.js'
  import AsnTag from './AsnTag.svelte'
  import { upstreamColors } from './PolicyBar.svelte'

  let PathGraphComp = $state(_pathGraph)
  function ensurePathGraph() {
    if (untrack(() => PathGraphComp)) return
    if (_pathGraph) { PathGraphComp = _pathGraph; return }
    if (!_pathGraphP) {
      _pathGraphP = import('./PathGraph.svelte').then(m => {
        _pathGraph = m.default
        return _pathGraph
      }).catch(e => { _pathGraphP = null; throw e })
    }
    _pathGraphP.then(c => { PathGraphComp = c }).catch(() => {})
  }

  let pv = $derived(S.policyView)
  let p = $derived(pv?.policy || null)
  let upColors = $derived(upstreamColors(p?.upstreams))

  $effect(() => {
    if (p?.graph_paths?.length) ensurePathGraph()
  })

  function cleanAsns(raw) {
    const out = []
    for (const a of raw || []) {
      if (!out.length || out[out.length - 1] !== a) out.push(a)
    }
    return out
  }

  // 将方案 B 预计算聚合图数据转换为 PathGraph.svelte 兼容格式
  let graphRec = $derived.by(() => {
    if (!pv || !p?.graph_paths?.length) return null
    const paths = p.graph_paths.map((item, idx) => {
      const raw = item.r || []
      const clean = cleanAsns(raw)
      return {
        asns: clean,
        asnsRaw: raw.length !== clean.length ? raw : null,
        peers: Number(item.w || 1),
        pfxCount: Number(item.c || 0),
        minor: !!item.m,
        is_best: idx === 0 && !item.m,
      }
    })
    const total = (p.all_v4 ?? p.n_v4 ?? 0) + (p.all_v6 ?? p.n_v6 ?? 0) || p.n_total || 1
    return {
      isPolicy: true,
      hasV6: ((p.all_v6 ?? p.n_v6) || 0) > 0,
      policyTotal: total,
      pid: null,
      origin_asn: pv.asn,
      origins: [pv.asn],
      prefix: `AS${pv.asn}-policy-${p.policy_key || p.policy_id}`,
      paths,
    }
  })

  function geoLabel(gh) {
    if (!gh) return ''
    const pct = Math.round((gh.ratio || 0) * 100)
    const place = gh.level === 'city'
      ? placeLabel(gh.province, gh.city, gh.cc)
      : gh.level === 'province'
        ? placeLabel(gh.province, '', gh.cc)
        : regionName(gh.cc)
    return `${place}${pct < 100 ? ` · ${pct}%` : ''}`
  }

  function pctStr(v) {
    const n = (Number(v) || 0) * 100
    return (n < 1 && n > 0 ? n.toFixed(1) : Math.round(n)) + '%'
  }
</script>

<!-- 直接挂载在 .dbody 下(不包 BFC 壳), 让上方标题环绕 .dfloat、下方图表占满整栏宽度 -->
{#if pv}
  <button type="button" class="backbtn" onclick={() => showAsn(pv.asn)}>
    <Fa icon={iArrowL} /> {t('pol_back_asn').replace('{asn}', pv.asn)}{#if pv.name} · {pv.name}{/if}
  </button>

  {#if pv.loading || !p}
    <div class="dload"><Fa icon={iSpinner} spin /> {t('querying')}</div>
  {:else}
    <h2 class="ph2">
      <Fa icon={iNodes} /> {t('pol_detail_title')}
      {#if p.policy_key}<span class="pkey">#{p.policy_key}</span>{/if}
    </h2>
    <div class="pmeta">
      {#if (p.all_v4 ?? p.n_v4) > 0}<span class="cnt v4">IPv4 {(p.all_v4 ?? p.n_v4).toLocaleString()}</span>{/if}
      {#if (p.all_v6 ?? p.n_v6) > 0}<span class="cnt v6">IPv6 {(p.all_v6 ?? p.n_v6).toLocaleString()}</span>{/if}
      {#if p.low_vis}<span class="badge b-warn" title={t('pol_partial_tip')}><Fa icon={iSignal} /> {t('pol_partial_vis')}</span>{/if}
      {#if p.direct_peering}<span class="badge b-ok">{t('pol_direct')}</span>{/if}
      {#if p.is_other}<span class="badge">{t('pol_other')}</span>{/if}
      {#if p.geo_hint}<span class="geotag"><Fa icon={iLoc} /> {geoLabel(p.geo_hint)}</span>{/if}
    </div>

    <!-- 穿透前置链 + 主要上游比例/Prepend 明细 -->
    {#if p.via_asns?.length || p.upstreams?.length}
      <h3 class="dsec" data-sec="paths"><Fa icon={iPath} /> {t('pol_upstreams')}</h3>
      {#if p.via_asns?.length}
        <div class="viarow">
          <span class="vialbl">{t('pol_via')}</span>
          {#each p.via_asns as va, i}
            {#if i > 0}<span class="arr">→</span>{/if}
            <AsnTag asn={va} logo />
          {/each}
        </div>
      {/if}
      {#if p.upstreams?.length}
        <div class="uplist">
          {#each p.upstreams as u, i}
            <div class="uprow">
              <div class="uphead">
                <span class="upname">
                  <i class="udot" style="background:{upColors[i]}"></i>
                  <AsnTag asn={u.asn} logo />
                  {#if u.rep > 1}
                    <span class="uprep" title={t('pol_prepend_hint').replace('{n}', u.rep)}>Prepend ×{u.rep}</span>
                  {/if}
                </span>
                <span class="upval">{pctStr(u.pct)}</span>
              </div>
              <div class="uptrack">
                <div class="upfill" style="width:{Math.min(100, (u.pct || 0) * 100)}%;background:{upColors[i]}"></div>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    {/if}

    <!-- 聚合路由图(方案 B) -->
    {#if graphRec}
      <h3 class="dsec" data-sec="graph"><Fa icon={iGraph} /> {t('pol_agg_graph')}</h3>
      <div class="gnote">{t('pol_agg_note')}</div>
      {#if PathGraphComp}
        {#key `${pv.asn}:${p.policy_key}`}
          <PathGraphComp rec={graphRec} />
        {/key}
      {:else}
        <div class="dload"><Fa icon={iSpinner} spin /> {t('querying')}</div>
      {/if}
    {/if}
  {/if}
{/if}

<style>
  .backbtn {
    display: inline-flex; align-items: center; gap: 6px;
    margin: 0 0 10px; padding: 4px 10px; border-radius: 7px;
    background: var(--alt); border: 1px solid var(--line); color: var(--muted);
    font: 600 11.5px var(--sans); cursor: pointer; transition: all .12s;
  }
  .backbtn:hover { color: var(--accent); border-color: var(--accent); }
  .backbtn :global(svg) { width: 11px; }

  .ph2 {
    margin: 0 0 8px; font: 700 15px var(--sans); color: var(--fg);
    display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
  }
  .ph2 :global(svg) { color: var(--accent); width: 14px; }
  .pkey {
    font: 600 11.5px var(--mono); color: var(--muted); padding: 1px 6px;
    border-radius: 5px; background: var(--alt); border: 1px solid var(--line2);
  }
  .pmeta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; margin-bottom: 4px; }
  .cnt {
    font: 600 11px var(--mono); padding: 2px 7px; border-radius: 5px;
    background: var(--alt); border: 1px solid var(--line2); color: var(--fg);
  }
  .cnt.v4 { border-color: color-mix(in srgb, #0284c7 40%, transparent); }
  .cnt.v6 { border-color: color-mix(in srgb, #059669 40%, transparent); }
  .geotag {
    display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 5px;
    background: var(--alt); border: 1px solid var(--line2); color: var(--muted); font-size: 11px;
  }
  .geotag :global(svg) { width: 9px; color: var(--accent); }

  .dsec {
    clear: both;
    font: 700 11px var(--sans); letter-spacing: .05em; text-transform: uppercase;
    color: var(--accent); margin: 18px 0 8px; border-top: 1px solid var(--line2);
    padding-top: 13px; display: flex; align-items: center; gap: 7px;
  }
  .viarow {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    margin-bottom: 10px; padding: 6px 9px; border-radius: 7px;
    background: var(--alt); border: 1px solid var(--line2); font-size: 12px;
  }
  .vialbl { font: 700 10px var(--sans); text-transform: uppercase; color: var(--muted); letter-spacing: .05em; }
  .arr { color: var(--muted); }

  .uplist { display: flex; flex-direction: column; gap: 9px; }
  .uprow { display: flex; flex-direction: column; gap: 4px; }
  .uphead { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .upname { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .udot { width: 7px; height: 7px; border-radius: 999px; flex: 0 0 auto; }
  .uprep {
    font: 700 10px var(--mono); padding: 1px 5px; border-radius: 4px;
    color: var(--accent); background: var(--accent-dim);
  }
  .upval { font: 700 12px var(--mono); color: var(--fg); font-variant-numeric: tabular-nums; }
  .uptrack { height: 5px; border-radius: 999px; background: var(--line2); overflow: hidden; }
  .upfill { height: 100%; border-radius: 999px; }

  .gnote { font-size: 11.5px; color: var(--muted); margin: -2px 0 8px; }
  .dload { padding: 18px 0; color: var(--muted); font-size: 12.5px; display: flex; align-items: center; gap: 7px; }
  @media (max-width: 820px) { .backbtn { margin-top: 16px; } }
</style>
