<script>
  import { untrack } from 'svelte'
  import Fa from 'svelte-fa'
  import { S } from '../lib/store.svelte.js'
  import { t } from '../lib/i18n.js'
  import { isLowVis, placeLabel, regionName } from '../lib/bgp.js'
  import {
    showInsight, closeInsight, showPolicy,
    peekPolicyGroupRows, getPolicyGroupRows,
  } from '../lib/queries.js'
  import {
    iChevD, iChevR, iSignal, iLoc, iSpinner, iGraph,
  } from '../lib/icons.js'
  import AsnTag from './AsnTag.svelte'
  import OriginStatus from './OriginStatus.svelte'
  import PolicyBar, { buildPolicySegments } from './PolicyBar.svelte'

  const INIT_SHOW = 50
  const STEP_SHOW = 100

  let pol = $derived(S.policies)
  let items = $derived(pol?.items || [])
  let isSingle = $derived(items.length === 1)
  let activeKey = $derived(S.detailKind === 'policy' ? S.policyView?.policy?.policy_key : '')

  // 每个 policy_id 的展开态、已加载行({v4,v6})、当前显示条数({v4,v6})、细条 hover 联动索引
  let expanded = $state(new Set())
  let loaded = $state.raw({})
  let shown = $state({})
  let hoverMap = $state({})

  async function ensureLoaded(asn, pidId) {
    const cur = untrack(() => loaded[pidId])
    if (cur && !cur.loading) return
    const syncHit = peekPolicyGroupRows(asn, pidId)
    if (syncHit) {
      loaded = { ...untrack(() => loaded), [pidId]: { v4: syncHit.v4 || [], v6: syncHit.v6 || [], loading: false } }
      return
    }
    loaded = { ...untrack(() => loaded), [pidId]: { v4: [], v6: [], loading: true } }
    try {
      const res = await getPolicyGroupRows(asn, pidId)
      loaded = { ...untrack(() => loaded), [pidId]: { v4: res.v4 || [], v6: res.v6 || [], loading: false } }
    } catch {
      loaded = { ...untrack(() => loaded), [pidId]: { v4: [], v6: [], loading: false } }
    }
  }

  // 每次策略上下文切换: 单策略 OR 总前缀 <= 20 全部默认展开; > 20 默认全部折叠
  $effect(() => {
    const cur = pol
    untrack(() => {
      shown = {}
      if (!cur?.items?.length) {
        loaded = {}
        expanded = new Set()
        return
      }
      const autoOpen = cur.items.length === 1 || cur.totalPrefixes <= 20
      if (autoOpen) {
        const ids = cur.items.map(p => p.policy_id)
        const initLoaded = {}
        const asyncIds = []
        for (const id of ids) {
          const hit = peekPolicyGroupRows(cur.asn, id)
          if (hit) initLoaded[id] = { v4: hit.v4 || [], v6: hit.v6 || [], loading: false }
          else asyncIds.push(id)
        }
        loaded = initLoaded
        expanded = new Set(ids)
        for (const id of asyncIds) ensureLoaded(cur.asn, id)
      } else {
        loaded = {}
        expanded = new Set()
      }
    })
  })

  const isMobile = () => typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 820px)').matches

  // 点击组头:
  // - 手机端(<=820px): 仅切换展开/折叠, 不自动弹出全屏详情(改由手机专属 Graph 按钮打开)
  // - 桌面端单策略: 直接在右侧打开聚合详情
  // - 桌面端多策略折叠态: 展开并同步在右侧显示该策略聚合详情
  // - 桌面端多策略已展开态: 若右侧未在看该组 -> 切右侧看该组; 若正在看该组 -> 折叠收起
  function onCardHeaderClick(p) {
    if (isMobile()) {
      if (isSingle) return
      const next = new Set(expanded)
      if (next.has(p.policy_id)) next.delete(p.policy_id)
      else { next.add(p.policy_id); ensureLoaded(pol.asn, p.policy_id) }
      expanded = next
      return
    }
    if (isSingle) {
      showPolicy(pol.asn, p)
      return
    }
    const isOpen = expanded.has(p.policy_id)
    const isAct = activeKey === p.policy_key
    if (!isOpen) {
      const next = new Set(expanded)
      next.add(p.policy_id)
      expanded = next
      ensureLoaded(pol.asn, p.policy_id)
      showPolicy(pol.asn, p)
    } else if (!isAct) {
      showPolicy(pol.asn, p)
    } else {
      const next = new Set(expanded)
      next.delete(p.policy_id)
      expanded = next
    }
  }

  // 单独点击折叠箭头: 仅切换折叠/展开(桌面端展开时同步右侧显示, 手机端不自动弹详情)
  function onChevronClick(e, p) {
    e.stopPropagation()
    const next = new Set(expanded)
    if (next.has(p.policy_id)) {
      next.delete(p.policy_id)
    } else {
      next.add(p.policy_id)
      ensureLoaded(pol.asn, p.policy_id)
      if (!isMobile()) showPolicy(pol.asn, p)
    }
    expanded = next
  }

  // 同步全部展开态给 Topbar statusline 的按钮
  $effect(() => {
    S.policyAllExpanded = items.length > 0 && expanded.size === items.length
  })

  // 响应 Topbar statusline 的「全部展开 / 全部收起」指令
  let _lastReqSeq = 0
  $effect(() => {
    const req = S.policyExpandReq
    if (!req || req.seq === _lastReqSeq) return
    _lastReqSeq = req.seq
    untrack(() => {
      if (req.expand) expandAll()
      else collapseAll()
    })
  })

  function expandAll() {
    if (!pol?.items?.length) return
    const ids = pol.items.map(p => p.policy_id)
    expanded = new Set(ids)
    for (const id of ids) ensureLoaded(pol.asn, id)
  }

  function collapseAll() {
    expanded = new Set()
  }

  function loadMore(pidId, fam) {
    const cur = shown[pidId] || { v4: INIT_SHOW, v6: INIT_SHOW }
    shown = { ...shown, [pidId]: { ...cur, [fam]: cur[fam] + STEP_SHOW } }
  }

  function rowClick(r) {
    if (S.streaming) return
    if (S.selectedPid === r.pid) closeInsight()
    else showInsight(r.pid, r.prefix)
  }

  function geoLabel(gh) {
    if (!gh) return ''
    const pct = Math.round((gh.ratio || 0) * 100)
    const place = gh.level === 'city'
      ? placeLabel(gh.province, gh.city, gh.cc)
      : gh.level === 'province'
        ? placeLabel(gh.province, '', gh.cc)
        : regionName(gh.cc)
    return `${place}${pct < 100 ? ` ${pct}%` : ''}`
  }

  const loc = r => placeLabel(r.province, r.city, r.cc)
</script>

{#if pol && items.length}
  <div class="polwrap" class:streaming={S.streaming}>
    <!-- 策略分组列表 -->
    <div class="pollist">
      {#each items as p (p.policy_id)}
        {@const open = isSingle || expanded.has(p.policy_id)}
        {@const isAct = activeKey && activeKey === p.policy_key}
        {@const segs = buildPolicySegments(p)}
        {@const hIdx = hoverMap[p.policy_id] ?? -1}
        {@const bucket = loaded[p.policy_id]}
        {@const lim = shown[p.policy_id] || { v4: INIT_SHOW, v6: INIT_SHOW }}
        <section class="pcard" class:open class:single={isSingle} class:act={isAct}>
          <!-- 策略组头: 点击展开并在右侧同步展示策略聚合详情 -->
          <!-- svelte-ignore a11y_no_static_element_interactions a11y_no_noninteractive_tabindex -->
          <div
            class="phdr"
            role="button"
            tabindex="0"
            aria-expanded={isSingle ? undefined : open}
            onclick={() => onCardHeaderClick(p)}
            onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onCardHeaderClick(p) } }}
          >
            <div class="phdr-top">
              <div class="phdr-main">
                {#if !isSingle}
                  <button type="button" class="chevbtn" onclick={(e) => onChevronClick(e, p)} aria-label={open ? t('collapse') : t('pol_expand_all')}>
                    <Fa icon={open ? iChevD : iChevR} />
                  </button>
                {/if}
                {#if p.geo_hint}
                  <span class="geobadge" title={t('pol_geo_hint')}><Fa icon={iLoc} /> {geoLabel(p.geo_hint)}</span>
                {/if}
                {#if p.via_asns?.length}
                  <span class="via">
                    <span class="vialbl">{t('pol_via')}</span>
                    {#each p.via_asns as va, vi}
                      {#if vi > 0}<span class="arr">→</span>{/if}
                      <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
                      <span class="viatag" onclick={(e) => e.stopPropagation()}><AsnTag asn={va} logo /></span>
                    {/each}
                  </span>
                {/if}
                {#if p.low_vis}
                  <span class="badge b-warn pbadge" title={t('pol_partial_tip')}><Fa icon={iSignal} /> {t('pol_partial_vis')}</span>
                {/if}
                <!-- 厂商按细条顺序直接排在 phdr-main 最后(无圆点, hover 与下方细条双向联动) -->
                {#if segs.length}
                  <span class="plinks">
                    {#each segs as sg, si}
                      <!-- svelte-ignore a11y_no_static_element_interactions -->
                      <span
                        class="plitem"
                        class:rest={sg.rest}
                        class:hot={hIdx === si}
                        onmouseenter={() => (hoverMap[p.policy_id] = si)}
                        onmouseleave={() => { if (hoverMap[p.policy_id] === si) hoverMap[p.policy_id] = -1 }}
                        title={sg.rest ? `${sg.name} ${sg.pctText}` : `AS${sg.asn}${sg.name ? ' · ' + sg.name : ''} · ${sg.pctText}${sg.rep > 1 ? ` (Prepend ×${sg.rep})` : ''}`}
                      >
                        {#if sg.logo}
                          <img class="pllogo" class:lbg={sg.logo.lightBg} class:dbg={sg.logo.darkBg}
                            src={sg.logo.src} alt="" width="12" height="12" decoding="async" />
                        {/if}
                        <span class="plname">{sg.shortLabel}</span>
                        <span class="plpct">{sg.pctText}</span>
                        {#if sg.rep > 1}<span class="plrep">×{sg.rep}</span>{/if}
                      </span>
                    {/each}
                  </span>
                {:else if p.direct_peering}
                  <span class="sp-tag direct">{t('pol_direct')}</span>
                {:else if p.is_other}
                  <span class="sp-tag" title={t('pol_other_note')}>{t('pol_other')}</span>
                {/if}
              </div>

              <div class="phdr-right">
                <span class="counts">
                  {#if p.n_v4 > 0}<span class="cnt v4"><b>v4</b> {p.n_v4.toLocaleString()}</span>{/if}
                  {#if p.n_v6 > 0}<span class="cnt v6"><b>v6</b> {p.n_v6.toLocaleString()}</span>{/if}
                </span>
                {#if p.graph_paths?.length}
                  <button type="button" class="mob-graph" class:on={isAct}
                    onclick={(e) => { e.stopPropagation(); showPolicy(pol.asn, p) }}
                    title={t('pol_graph_btn')}>
                    <Fa icon={iGraph} /><span>{t('pol_graph_btn')}</span>
                  </button>
                {/if}
              </div>
            </div>

            <!-- 细色条(正常饱和度, hover 弹 Tooltip + 与上方厂商双向联动) -->
            {#if segs.length}
              <PolicyBar {segs} bind:hoverIdx={() => hoverMap[p.policy_id] ?? -1, v => (hoverMap[p.policy_id] = v)} />
            {/if}
          </div>

          <!-- 展开内容: 上 IPv4, 下 IPv6 -->
          {#if open}
            <div class="pbody">
              {#if !bucket || bucket.loading}
                <div class="pload"><Fa icon={iSpinner} spin /> {t('querying')}</div>
              {:else}
                {#each [{ fam: 'v4', label: 'IPv4', list: bucket.v4 }, { fam: 'v6', label: 'IPv6', list: bucket.v6 }] as sec}
                  {#if sec.list.length}
                    {@const cap = lim[sec.fam]}
                    {@const slice = sec.list.length > cap ? sec.list.slice(0, cap) : sec.list}
                    <div class="famhdr">
                      <span class="fambadge {sec.fam}">{sec.label}</span>
                      <span class="famcnt">{sec.list.length.toLocaleString()}</span>
                    </div>
                    <div class="ptblwrap">
                      <table class="ptbl">
                        <tbody>
                          {#each slice as r, ri (`${r.pid}:${r.province || ''}:${r.city || ''}:${ri}`)}
                            {@const sel = S.selectedPid === r.pid}
                            {@const low = isLowVis(r)}
                            <tr class="prow" class:selected={sel} onclick={() => rowClick(r)}>
                              <td class="pfx">
                                <span class="chev-s"><Fa icon={sel ? iChevD : iChevR} /></span>{r.prefix}
                              </td>
                              <td class="stat">
                                <OriginStatus rpki={r.rpki} irr={r.irr} />
                                {#if r.n_origins > 1}<span class="badge b-moas moas" title={t('moas_note')}>{t('moas')} {r.n_origins}</span>{/if}
                              </td>
                              <td class="loc">{loc(r)}</td>
                              <td class="num">
                                <span class="np">{r.n_paths ?? 0}</span>
                                {#if low}<span class="badge b-warn lv" title={t('lowvis')}><Fa icon={iSignal} /></span>{/if}
                              </td>
                            </tr>
                            {#if sel && r.segs && r.segs.length}
                              <tr class="segrow"><td colspan="4">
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
                    {#if sec.list.length > cap}
                      <button type="button" class="morebtn" onclick={() => loadMore(p.policy_id, sec.fam)}>
                        {t('pol_load_more')
                          .replace('{n}', Math.min(STEP_SHOW, sec.list.length - cap).toLocaleString())
                          .replace('{rem}', (sec.list.length - cap).toLocaleString())}
                      </button>
                    {/if}
                  {/if}
                {/each}
              {/if}
            </div>
          {/if}
        </section>
      {/each}
    </div>
  </div>
{/if}

<style>
  .polwrap { display: flex; flex-direction: column; }
  .polwrap.streaming { opacity: .48; pointer-events: none; }

  .pollist { display: flex; flex-direction: column; }
  /* 平铺贴边分组样式(与 Results 表格统一, 无卡片边框/外边距; 不设 overflow:hidden 防 tooltip 裁切) */
  .pcard {
    border: 0; border-bottom: 1px solid var(--line); border-radius: 0;
    background: var(--panel);
  }
  .phdr {
    display: flex; flex-direction: column; gap: 7px; padding: 9px 12px;
    background: var(--alt); border-radius: 0; cursor: pointer; user-select: none;
    transition: background .12s;
  }
  .pcard.act .phdr { box-shadow: inset 3px 0 0 var(--accent); background: var(--rowhover); }
  .phdr:hover { background: var(--rowhover); }
  .phdr-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; min-height: 22px; }
  .phdr-main { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1; }
  .chevbtn {
    display: inline-flex; align-items: center; justify-content: center;
    width: 20px; height: 20px; padding: 0; border: 0; border-radius: 5px;
    background: transparent; color: var(--muted); font-size: 10px; cursor: pointer; flex: 0 0 auto;
    transition: color .12s, background .12s;
  }
  .chevbtn:hover, .phdr:hover .chevbtn { color: var(--accent); }
  .chevbtn:hover { background: var(--line2); }

  .via { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; font-size: 11.5px; color: var(--muted); }
  .vialbl { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; opacity: .85; }
  .arr { color: var(--muted); opacity: .7; font-size: 11px; }
  .viatag { display: inline-flex; align-items: center; }

  .pbadge { font-size: 10px; padding: 1px 6px; display: inline-flex; align-items: center; gap: 4px; }
  .geobadge {
    display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 5px;
    font: 600 10.5px var(--sans); color: var(--muted);
    background: var(--bg); border: 1px solid var(--line2);
  }
  .geobadge :global(svg) { width: 9px; color: var(--accent); opacity: .8; }

  .plinks { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; font-size: 12px; }
  .plitem { display: inline-flex; align-items: center; gap: 4px; color: var(--fg); transition: color .12s; }
  .plitem.rest { color: var(--muted); }
  .plitem.hot .plname { color: var(--accent); }
  .pllogo { width: 13px; height: 13px; border-radius: 2.5px; object-fit: contain; display: block; flex: 0 0 auto; }
  .pllogo.lbg { background: var(--logo-lbg); padding: 1px; }
  .pllogo.dbg { background: var(--logo-dbg); padding: 1px; }
  .plname { font-weight: 600; color: var(--fg); }
  .plitem.rest .plname { font-weight: 500; color: var(--muted); }
  .plpct { font: 600 11px var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
  .plrep { font: 700 9.5px var(--mono); padding: 0 4px; border-radius: 4px; background: var(--accent-dim); color: var(--accent); }
  .sp-tag { font: 600 11.5px var(--sans); color: var(--muted); padding: 1px 7px; border-radius: 5px; background: var(--bg); border: 1px dashed var(--line); }
  .sp-tag.direct { color: color-mix(in srgb, var(--signal) 78%, var(--fg)); background: color-mix(in srgb, var(--signal) 10%, var(--bg)); border-color: color-mix(in srgb, var(--signal) 35%, var(--line)); border-style: solid; }

  .phdr-right { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; margin-left: auto; }
  .counts { display: inline-flex; align-items: center; gap: 5px; font: 600 11px var(--mono); font-variant-numeric: tabular-nums; }
  .cnt { padding: 2px 6px; border-radius: 5px; background: var(--bg); border: 1px solid var(--line2); color: var(--fg); }
  .cnt b { font-weight: 700; margin-right: 3px; font-size: 10px; }
  .cnt.v4 b { color: #0284c7; }
  .cnt.v6 b { color: #059669; }
  /* 聚合图按钮仅在手机版(<=820px)显示, 桌面端点击组头直接联动右侧 */
  .mob-graph {
    display: none; align-items: center; gap: 4px; height: 24px; padding: 0 8px;
    background: var(--bg); border: 1px solid var(--line); border-radius: 6px;
    color: var(--fg); font: 600 11px var(--sans); cursor: pointer; transition: all .12s;
  }
  .mob-graph :global(svg) { width: 11px; color: var(--accent); }
  .mob-graph:hover, .mob-graph.on { border-color: var(--accent); color: var(--accent); background: var(--accent-dim); }
  @media (max-width: 820px) {
    .mob-graph { display: inline-flex; }
  }

  .pbody { border-top: 1px solid var(--line2); background: var(--bg); }
  .pload { padding: 12px 14px; font-size: 12px; color: var(--muted); display: flex; align-items: center; gap: 7px; }
  .famhdr {
    display: flex; align-items: center; gap: 7px; padding: 6px 12px;
    background: color-mix(in srgb, var(--alt) 65%, transparent);
    border-bottom: 1px solid var(--line2); border-top: 1px solid var(--line2);
  }
  .famhdr:first-child { border-top: 0; }
  .fambadge { font: 700 10px var(--mono); padding: 1px 6px; border-radius: 4px; }
  .fambadge.v4 { color: #0284c7; background: color-mix(in srgb, #0284c7 12%, transparent); }
  .fambadge.v6 { color: #059669; background: color-mix(in srgb, #059669 12%, transparent); }
  .famcnt { font: 600 11px var(--mono); color: var(--muted); }

  .ptblwrap { overflow-x: auto; }
  .ptbl { border-collapse: collapse; width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
  .ptbl td { padding: 5px 11px; border-bottom: 1px solid var(--line2); white-space: nowrap; }
  .ptbl tr.prow { cursor: pointer; }
  .ptbl tr.prow:hover { background: var(--rowhover); }
  .ptbl tr.selected td { background: var(--rowhover); }
  .ptbl tr.selected td.pfx { box-shadow: inset 3px 0 0 var(--accent); }
  .pfx { font-family: var(--mono); color: var(--link); }
  .chev-s { color: var(--muted); font-size: 9px; margin-right: 7px; display: inline-block; width: 8px; }
  .ptbl tr.selected .chev-s, .ptbl tr.prow:hover .chev-s { color: var(--accent); }
  .stat { width: 1%; }
  .moas { margin-left: 5px; font-size: 9px; padding: 0 5px; }
  .loc { color: var(--fg); }
  .num { text-align: right; }
  .np { font-family: var(--mono); }
  .lv { padding: 0 5px; font-size: 9px; margin-left: 4px; }
  .segrow td { background: var(--alt); padding: 8px 12px 10px; box-shadow: inset 3px 0 0 var(--accent); white-space: normal; }
  .seghdr { font-size: 11px; color: var(--muted); margin-bottom: 6px; }
  .segs { display: flex; flex-wrap: wrap; gap: 4px 12px; }
  .segpill { font: 11.5px var(--mono); color: var(--code); }

  .morebtn {
    width: 100%; padding: 7px 12px; border: 0; border-top: 1px dashed var(--line);
    background: transparent; color: var(--link); font: 600 11.5px var(--sans); cursor: pointer;
  }
  .morebtn:hover { color: var(--accent); background: var(--accent-dim); }
</style>
