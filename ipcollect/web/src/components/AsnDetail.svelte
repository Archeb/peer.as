<script>
  import Fa from 'svelte-fa'
  import { S } from '../lib/store.svelte.js'
  import { t } from '../lib/i18n.js'
  import { showInsight, showAsn, showPolicy, scanNeighbors, runAsSet } from '../lib/queries.js'
  import { ccLabel, isTier1, isV6OnlyTier1, asnOrg, cleanAsName, opText, opCls, placeLabel, regionName } from '../lib/bgp.js'
  import { iPrefix, iUp, iDown, iRange, iNodes, iSpinner, iUsers, iSignal, iLoc } from '../lib/icons.js'
  import Whois from './Whois.svelte'
  import RelGroup from './RelGroup.svelte'
  import PeeringDbBlock from './PeeringDbBlock.svelte'
  import AsnTag from './AsnTag.svelte'
  import PolicyBar, { buildPolicySegments } from './PolicyBar.svelte'

  let a = $derived(S.asnView)
  let total = $derived((a?.count4 || 0) + (a?.count6 || 0))
  // 三层命名摊开: op 分类(运营商/厂商) · 原始注册名(APNIC handle, 便于搜索消歧) · GeoLite 组织名
  let handle = $derived(a ? cleanAsName(S.asnNames?.[a.asn]) : '')
  let geoOrg = $derived(a ? asnOrg(a.asn) : '')
  let op = $derived(a ? opText(a.asn) : '')
  let t1 = $derived(a && isTier1(a.asn))
  let neighEmpty = $derived(a?.neigh && !a.neigh.loading && !a.neigh.error && !a.neigh.up.length && !a.neigh.peer.length && !a.neigh.down.length)

  // 通告前缀与出口策略默认只显示 5 行, 可展开。换 ASN 时重置。
  const HEAD = 5
  let pfxOpen = $state(false)
  let polOpen = $state(false)
  let moOpen = $state(false)
  let polHover = $state({})
  $effect(() => { a?.asn; pfxOpen = false; polOpen = false; moOpen = false; polHover = {} })
  let shownPfx = $derived(a?.prefixes ? (pfxOpen ? a.prefixes : a.prefixes.slice(0, HEAD)) : [])
  let shownPols = $derived(a?.policies ? (polOpen ? a.policies : a.policies.slice(0, HEAD)) : [])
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
</script>

{#if a}
  <h2>AS{a.asn} {#if a.name}<span class="loc">· {a.name}</span>{/if}</h2>

  {#if op || handle || (geoOrg && geoOrg !== handle)}
    <div class="names">
      {#if op}<span class="opbadge {opCls(a.asn)}">{op}</span>{/if}
      {#if handle}<span class="ni"><span class="nl">{t('asn_handle')}</span><span class="mono">{handle}</span></span>{/if}
      {#if geoOrg && geoOrg !== handle}<span class="ni"><span class="nl">{t('asn_org')}</span>{geoOrg}</span>{/if}
    </div>
  {/if}

  {#if a.error}
    <div class="dload err">{a.error}</div>
  {:else}
    <div class="pill">
      {#if a.loading}<Fa icon={iSpinner} spin /> {t('querying')}
      {:else}
        <Fa icon={iPrefix} /> {total.toLocaleString()} {t('asn_originated')}
        {#if a.count4 || a.count6}<span class="fam">· IPv4 {(a.count4 || 0).toLocaleString()} · IPv6 {(a.count6 || 0).toLocaleString()}</span>{/if}
      {/if}
    </div>

    <!-- WHOIS / RDAP -->
    <Whois kind="autnum" rkey={a.asn} />

    {#if S.meta?.has_peeringdb && a.peeringdb}
      <PeeringDbBlock data={a.peeringdb} />
    {/if}

    {#if !a.loading}
      <!-- 出口策略概览(同左侧条状运营商占比样式, 点击打开右侧聚合图详情) -->
      {#if S.meta?.has_policies && a.policies?.length}
        <h3 class="dsec" data-sec="graph"><Fa icon={iNodes} /> {t('pol_summary_sec')} · {a.policies.length}</h3>
        <div class="polsum">
          {#each shownPols as p (p.policy_id)}
            {@const segs = buildPolicySegments(p)}
            {@const hIdx = polHover[p.policy_id] ?? -1}
            <!-- svelte-ignore a11y_no_static_element_interactions a11y_click_events_have_key_events -->
            <div class="polcard" role="button" tabindex="0"
              onclick={() => showPolicy(a.asn, p)}
              onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showPolicy(a.asn, p) } }}>
              <div class="polcard-top">
                <div class="polcard-meta">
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
                    <span class="badge b-warn plv" title={t('pol_partial_tip')}><Fa icon={iSignal} /> {t('pol_partial_vis')}</span>
                  {/if}
                  {#if segs.length}
                    <span class="plinks">
                      {#each segs as sg, si}
                        <!-- svelte-ignore a11y_no_static_element_interactions -->
                        <span
                          class="plitem"
                          class:rest={sg.rest}
                          class:hot={hIdx === si}
                          onmouseenter={() => (polHover[p.policy_id] = si)}
                          onmouseleave={() => { if (polHover[p.policy_id] === si) polHover[p.policy_id] = -1 }}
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
                <span class="polcnt">
                  {#if p.all_v4}<span class="cnt v4"><b>v4</b> {p.all_v4.toLocaleString()}</span>{/if}
                  {#if p.all_v6}<span class="cnt v6"><b>v6</b> {p.all_v6.toLocaleString()}</span>{/if}
                </span>
              </div>
              {#if segs.length}
                <PolicyBar {segs} compact bind:hoverIdx={() => polHover[p.policy_id] ?? -1, v => (polHover[p.policy_id] = v)} />
              {/if}
            </div>
          {/each}
        </div>
        {#if a.policies.length > HEAD}
          <button class="expandrow" onclick={() => (polOpen = !polOpen)}>
            {polOpen ? t('collapse') : t('show_all').replace('{n}', a.policies.length)}
          </button>
        {/if}
      {/if}

      <!-- 通告前缀 -->
      <h3 class="dsec" data-sec="originated"><Fa icon={iPrefix} /> {t('asn_originated')}{#if total} · {total.toLocaleString()}{/if}</h3>
      {#if a.prefixes?.length}
        <div class="plist">
          {#each shownPfx as p}
            <button class="prow" onclick={() => showInsight(p.pid, p.prefix)}>
              <span class="px">{p.prefix}</span>
              <span class="pm">{ccLabel(p.cc)} · {p.n_paths}</span>
            </button>
          {/each}
        </div>
        {#if a.prefixes.length > HEAD}
          <button class="expandrow" onclick={() => (pfxOpen = !pfxOpen)}>
            {pfxOpen ? t('collapse') : t('show_all').replace('{n}', a.prefixes.length)}
          </button>
        {/if}
        {#if total > a.prefixes.length}<div class="more">… {(total - a.prefixes.length).toLocaleString()} more（取样 {a.prefixes.length}）</div>{/if}
      {:else}
        <div class="muted small">{t('asn_no_origin')}</div>
      {/if}

      <!-- IRR as-set 反查: 此 ASN 被哪些 as-set 直接列为成员(登记的客户锥归属) -->
      {#if S.meta?.has_asset && a.memberOf?.length}
        <h3 class="dsec" data-sec="memberof"><Fa icon={iUsers} /> {t('asn_memberof')} · {a.memberOf.length}</h3>
        <div class="msets">
          {#each (moOpen ? a.memberOf : a.memberOf.slice(0, 12)) as k}
            <button class="msetb" onclick={() => runAsSet(k)} title={t('asset_open')}>{k}</button>
          {/each}
        </div>
        {#if a.memberOf.length > 12}
          <button class="expandrow" onclick={() => (moOpen = !moOpen)}>{moOpen ? t('collapse') : t('show_all').replace('{n}', a.memberOf.length)}</button>
        {/if}
      {/if}

      <!-- 观测关系 = 完整邻居(三态 up/peer/down): 预计算邻接(asn_neigh)自动加载、完整无截断;
           旧数据无该列时回退「按需全表扫」按钮。「观测关系」与「完整邻居」已合并为本分区。 -->
      <h3 class="dsec" data-sec="relations"><Fa icon={iRange} /> {t('asn_rel')}</h3>
      {#if !a.neigh}
        <button class="scanbtn" onclick={() => scanNeighbors(a.asn)}><Fa icon={iNodes} /> {t('asn_neigh_btn')}</button>
        <div class="relnote">{t('asn_neigh_note')}</div>
      {:else if a.neigh.loading}
        <div class="muted small"><Fa icon={iSpinner} spin /> {t('querying')}</div>
      {:else if a.neigh.error}
        <div class="dload err">{a.neigh.error}</div>
      {:else}
        {#if neighEmpty}<div class="muted small">{t('none_in_db')}</div>{/if}
        <RelGroup title={t('rel_up')} icon={iUp} items={a.neigh.up} subject={a.asn} />
        <RelGroup title={t('rel_peer')} icon={iRange} items={a.neigh.peer} subject={a.asn} />
        <RelGroup title={t('rel_down')} icon={iDown} items={a.neigh.down} subject={a.asn} />
        <div class="relnote">{a.neigh.precomputed ? t('asn_neigh_pre') : t('asn_scanned').replace('{n}', a.neigh.scanned.toLocaleString())}{a.neigh.capped ? t('asn_capped') : ''}{t1 ? ' · ' + t('asn_rel_t1_note') : isV6OnlyTier1(a.asn) ? ' · ' + t('asn_rel_t1_v6_note') : ''}</div>
      {/if}
    {/if}
  {/if}
{/if}

<style>
  h2 { font: 600 15px var(--mono); margin: 0 0 7px; color: var(--fg); }
  h2 .loc { color: var(--muted); font-weight: 400; font-size: 13px; font-family: var(--sans); }
  .names { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 0 0 8px; font-size: 12.5px; color: var(--fg); }
  .names .ni { display: inline-flex; align-items: baseline; gap: 5px; }
  .names .nl { font: 700 9px var(--sans); letter-spacing: .12em; text-transform: uppercase; color: var(--muted); }
  .names .mono { font-family: var(--mono); }
  .opbadge { font: 700 10px var(--sans); padding: 2px 8px; border-radius: 999px; background: var(--alt); border: 1px solid var(--line); color: var(--muted); }
  .opbadge.op-ct { color: #c0392b; border-color: color-mix(in srgb, #c0392b 40%, transparent); background: color-mix(in srgb, #c0392b 10%, transparent); }
  .opbadge.op-cu { color: #2563eb; border-color: color-mix(in srgb, #2563eb 40%, transparent); background: color-mix(in srgb, #2563eb 10%, transparent); }
  .opbadge.op-cm { color: #15803d; border-color: color-mix(in srgb, #15803d 40%, transparent); background: color-mix(in srgb, #15803d 10%, transparent); }
  .pill { font-size: 11.5px; color: var(--muted); margin-bottom: 6px; line-height: 1.7; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .pill .fam { color: var(--muted); }
  .dsec { font: 700 11px var(--sans); letter-spacing: .05em; text-transform: uppercase; color: var(--accent); margin: 20px 0 8px; border-top: 1px solid var(--line2); padding-top: 13px; display: flex; align-items: center; gap: 7px; }
  .dload.err { color: var(--bad, #dc2626); font-size: 13px; padding: 10px 0; }
  .muted { color: var(--muted); }
  .small { font-size: 12px; }
  .plist { max-height: 280px; overflow: auto; display: flex; flex-direction: column; border: 1px solid var(--line2); border-radius: 8px; }
  .prow { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; background: transparent; border: 0; border-bottom: 1px solid var(--line2); cursor: pointer; padding: 5px 10px; text-align: left; }
  .prow:last-child { border-bottom: 0; }
  .prow:hover { background: var(--line2); }
  .prow .px { font: 12px var(--mono); color: var(--link); }
  .prow .pm { font-size: 11px; color: var(--muted); font-family: var(--sans); white-space: nowrap; }
  .polsum { display: flex; flex-direction: column; gap: 7px; }
  .polcard {
    display: flex; flex-direction: column; gap: 6px; padding: 8px 10px;
    border: 1px solid var(--line2); border-radius: 9px; background: var(--alt);
    cursor: pointer; transition: border-color .12s, background .12s;
  }
  .polcard:hover { border-color: var(--accent); background: var(--rowhover); }
  .polcard-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; min-height: 18px; }
  .polcard-meta { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; min-width: 0; flex: 1; }
  .geobadge {
    display: inline-flex; align-items: center; gap: 4px; padding: 1px 6px; border-radius: 5px;
    font: 600 10.5px var(--sans); color: var(--muted); background: var(--bg); border: 1px solid var(--line2);
  }
  .geobadge :global(svg) { width: 9px; color: var(--accent); opacity: .8; }
  .via { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; font-size: 11px; color: var(--muted); }
  .vialbl { font-size: 10px; font-weight: 700; text-transform: uppercase; opacity: .85; }
  .arr { opacity: .7; font-size: 10.5px; }
  .viatag { display: inline-flex; align-items: center; }
  .plv { font-size: 9.5px; padding: 1px 5px; display: inline-flex; align-items: center; gap: 3px; }
  .plinks { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 3px 9px; font-size: 11.5px; }
  .plitem { display: inline-flex; align-items: center; gap: 3.5px; color: var(--fg); transition: color .12s; }
  .plitem.rest { color: var(--muted); }
  .plitem.hot .plname { color: var(--accent); }
  .pllogo { width: 12px; height: 12px; border-radius: 2.5px; object-fit: contain; display: block; flex: 0 0 auto; }
  .pllogo.lbg { background: var(--logo-lbg); padding: 1px; }
  .pllogo.dbg { background: var(--logo-dbg); padding: 1px; }
  .plname { font-weight: 600; color: var(--fg); }
  .plitem.rest .plname { font-weight: 500; color: var(--muted); }
  .plpct { font: 600 10.5px var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
  .plrep { font: 700 9px var(--mono); padding: 0 3.5px; border-radius: 4px; background: var(--accent-dim); color: var(--accent); }
  .sp-tag { font: 600 11px var(--sans); color: var(--muted); padding: 1px 6px; border-radius: 5px; background: var(--bg); border: 1px dashed var(--line); }
  .sp-tag.direct { color: color-mix(in srgb, var(--signal) 78%, var(--fg)); background: color-mix(in srgb, var(--signal) 10%, var(--bg)); border-color: color-mix(in srgb, var(--signal) 35%, var(--line)); border-style: solid; }
  .polcnt {
    display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; margin-left: auto;
    font: 600 10.5px var(--mono); font-variant-numeric: tabular-nums;
  }
  .cnt { padding: 1px 5px; border-radius: 4px; background: var(--bg); border: 1px solid var(--line2); color: var(--fg); }
  .cnt b { font-weight: 700; margin-right: 2px; font-size: 9.5px; }
  .cnt.v4 b { color: #0284c7; }
  .cnt.v6 b { color: #059669; }
  .more { font-size: 11px; color: var(--muted); padding: 6px 2px 0; }
  .expandrow { width: 100%; margin-top: 6px; padding: 6px; background: transparent; border: 1px dashed var(--line); border-radius: 7px; color: var(--link); cursor: pointer; font: 600 11.5px var(--sans); transition: all .12s; }
  .expandrow:hover { border-color: var(--accent); color: var(--accent); background: var(--accent-dim); }
  .msets { display: flex; flex-wrap: wrap; gap: 5px; }
  .msetb { background: var(--alt); border: 1px solid var(--line); border-radius: 5px; color: var(--link); cursor: pointer; font: 600 11px var(--mono); padding: 2px 7px; transition: border-color .12s; }
  .msetb:hover { border-color: var(--accent); color: var(--accent); }
  .relnote { color: var(--muted); font-size: 11px; margin: 8px 0 2px; line-height: 1.5; }
  .scanbtn { display: inline-flex; align-items: center; gap: 7px; background: var(--inbg); color: var(--accent); border: 1px solid var(--line); border-radius: 8px; cursor: pointer; padding: 7px 14px; font: 600 12px var(--sans); transition: all .12s; }
  .scanbtn:hover { border-color: var(--accent); background: var(--accent-dim); }
  /* 标题下移一点, 避免顶到右上浮岛(与 InsightDrawer 一致) */
  @media (max-width: 820px) { h2 { margin-top: 16px; } }
</style>
