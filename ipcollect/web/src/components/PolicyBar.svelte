<script module>
  import { S } from '../lib/store.svelte.js'
  import { asnName, asnLogo } from '../lib/bgp.js'

  // 正常饱和度清晰色板(用于细条, 不刺眼且易区分)
  const PALETTE = ['#2b7bb9', '#2f9e7e', '#d18a2a', '#7c5cbf', '#c9567d', '#64748b']

  // 国内三大运营商普通线路 vs 精品线路的跨色相高区分配色
  const ASN_TINT = {
    // 中国电信: 163 稳蓝 vs CN2 金橙 / CTGNet 亮紫
    4134: '#3b78a8',   // 电信 163
    4809: '#d97706',   // 电信 CN2
    23764: '#9333ea',  // 电信 CTGNet
    // 中国联通: 169 砖红 vs CUII 亮蓝 / CUG 紫罗兰
    4837: '#c8504b',   // 联通 169
    9929: '#2575d0',   // 联通 CUII
    10099: '#8b4fc2',  // 联通 CUG
    // 中国移动: CMI 青绿 vs CMIN2 亮琥珀橙 (互补色强反差)
    58453: '#268f87',  // 移动 CMI
    9808: '#4f9a66',   // 移动 CMNET
    58807: '#e07b24',  // 移动 CMIN2
  }

  export function upstreamColors(upstreams) {
    const used = new Set()
    const out = []
    for (const u of upstreams || []) {
      const fixed = ASN_TINT[Number(u.asn)]
      if (fixed) used.add(fixed)
    }
    let pi = 0
    for (const u of upstreams || []) {
      const fixed = ASN_TINT[Number(u.asn)]
      if (fixed) {
        out.push(fixed)
      } else {
        let pick = PALETTE[pi % PALETTE.length]
        for (let tries = 0; tries < PALETTE.length; tries++) {
          const cand = PALETTE[(pi + tries) % PALETTE.length]
          if (!used.has(cand)) { pick = cand; pi = pi + tries + 1; break }
        }
        used.add(pick)
        out.push(pick)
      }
    }
    return out
  }

  function pctStr(v, precise = false) {
    const n = (Number(v) || 0) * 100
    if (precise) return (n < 10 ? n.toFixed(1) : Math.round(n)) + '%'
    return (n < 1 && n > 0 ? n.toFixed(1) : Math.round(n)) + '%'
  }

  export function buildPolicySegments(policy) {
    if (!policy?.upstreams?.length) return []
    const colors = upstreamColors(policy.upstreams)
    const out = policy.upstreams.map((u, i) => {
      const name = asnName(u.asn)
      const logo = asnLogo(u.asn)
      const pct = Math.max(0, Number(u.pct) || 0)
      return {
        asn: u.asn,
        name,
        shortLabel: name || `AS${u.asn}`,
        logo,
        pct,
        pctText: pctStr(pct, true),
        rep: u.rep || 1,
        tint: colors[i],
        rest: false,
      }
    })
    const sum = out.reduce((s, x) => s + x.pct, 0)
    if (sum < 0.97) {
      const rem = Math.max(0, 1 - sum)
      out.push({
        asn: 0,
        name: S.lang === 'zh' ? '其他上游' : 'Other',
        shortLabel: S.lang === 'zh' ? '其他' : 'Other',
        logo: null,
        pct: rem,
        pctText: pctStr(rem, true),
        rep: 1,
        tint: 'var(--line)',
        rest: true,
      })
    }
    const rawTot = out.reduce((s, x) => s + Math.max(x.pct, 0.012), 0) || 1
    for (const sg of out) sg.grow = (Math.max(sg.pct, 0.012) / rawTot) * 100
    return out
  }
</script>

<script>
  let { segs = [], compact = false, hoverIdx = $bindable(-1) } = $props()
</script>

{#if segs.length}
  <div class="pbar" class:compact class:dimming={hoverIdx >= 0}>
    {#each segs as sg, si}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="pseg"
        class:rest={sg.rest}
        class:first={si === 0}
        class:last={si === segs.length - 1}
        class:hot={hoverIdx === si}
        style="flex:{sg.grow} 1 0%;background:{sg.tint}"
        onmouseenter={() => (hoverIdx = si)}
        onmouseleave={() => { if (hoverIdx === si) hoverIdx = -1 }}
      >
        <div class="ptip" role="tooltip">
          {#if sg.rest}
            <span class="ptip-nm">{sg.name}</span>
            <span class="ptip-pct">{sg.pctText}</span>
          {:else}
            {#if sg.logo}
              <img class="ptip-logo" class:lbg={sg.logo.lightBg} class:dbg={sg.logo.darkBg}
                src={sg.logo.src} alt="" width="13" height="13" />
            {/if}
            <span class="ptip-asn">AS{sg.asn}</span>
            {#if sg.name}<span class="ptip-nm">{sg.name}</span>{/if}
            <span class="ptip-pct">{sg.pctText}</span>
            {#if sg.rep > 1}<span class="ptip-rep">×{sg.rep}</span>{/if}
          {/if}
        </div>
      </div>
    {/each}
  </div>
{/if}

<style>
  .pbar {
    display: flex; width: 100%; height: 7px; gap: 2px; position: relative;
  }
  .pbar.compact { height: 6px; }
  .pseg {
    position: relative; height: 100%; min-width: 5px; border-radius: 2px;
    transition: opacity .12s, filter .12s;
  }
  .pseg.first { border-top-left-radius: 999px; border-bottom-left-radius: 999px; }
  .pseg.last { border-top-right-radius: 999px; border-bottom-right-radius: 999px; }
  .pbar.dimming .pseg:not(.hot) { opacity: .4; }
  .pseg.hot { filter: brightness(1.08); z-index: 12; }

  /* Hover 即时 Tooltip */
  .ptip {
    position: absolute; left: 50%; bottom: calc(100% + 7px); transform: translateX(-50%) translateY(2px);
    display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
    padding: 5px 9px; border-radius: 7px; pointer-events: none;
    background: var(--panel); color: var(--fg); border: 1px solid var(--line);
    box-shadow: 0 8px 24px -6px rgba(0, 0, 0, .34);
    font-size: 11.5px; opacity: 0; visibility: hidden; z-index: 20;
    transition: opacity .12s ease, transform .12s ease, visibility .12s;
  }
  .pseg.first .ptip { left: 0; transform: translateY(2px); }
  .pseg.last:not(.first) .ptip { left: auto; right: 0; transform: translateY(2px); }
  .pseg:hover .ptip { opacity: 1; visibility: visible; transform: translateX(-50%) translateY(0); }
  .pseg.first:hover .ptip { transform: translateY(0); }
  .pseg.last:not(.first):hover .ptip { transform: translateY(0); }
  .ptip-logo { width: 13px; height: 13px; border-radius: 3px; object-fit: contain; display: block; flex: 0 0 auto; }
  .ptip-logo.lbg { background: var(--logo-lbg); padding: 1px; }
  .ptip-logo.dbg { background: var(--logo-dbg); padding: 1px; }
  .ptip-asn { font: 700 11.5px var(--mono); color: var(--accent); }
  .ptip-nm { font-weight: 600; color: var(--fg); }
  .ptip-pct { font: 700 11.5px var(--mono); color: var(--fg); font-variant-numeric: tabular-nums; }
  .ptip-rep { font: 700 10px var(--mono); padding: 1px 4px; border-radius: 4px; background: var(--accent-dim); color: var(--accent); }
</style>
