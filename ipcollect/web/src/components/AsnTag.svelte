<script>
  import { asnName, asnOrg, opCls, opText, asnLogo } from '../lib/bgp.js'
  let { asn, logo = false } = $props()
  let name = $derived(asnName(asn))
  let cls = $derived(opCls(asn))
  let op = $derived(opText(asn))
  let org = $derived(asnOrg(asn))           // GeoLite organization 全名(hover 显示)
  let lg = $derived(logo ? asnLogo(asn) : null)
  let tip = $derived([op, name, org].filter(Boolean).join(' · ') || `AS${asn}`)
</script>

{#if asn}
  <span class="asnwrap" title={tip}>
    {#if lg}<img class="asnlogo" class:lbg={lg.lightBg} class:dbg={lg.darkBg} src={lg.src} alt="" width="14" height="14" loading="lazy" decoding="async" />{/if}
    <span class="num">{asn}</span>{#if name}<span class="badge {cls || 'b-mute'}">{name}</span>{/if}
  </span>
{:else}
  <span class="muted">—</span>
{/if}

<style>
  .asnwrap { display: inline-flex; align-items: center; gap: 5px; vertical-align: middle; }
  .asnlogo { width: 14px; height: 14px; flex: 0 0 14px; border-radius: 3px; object-fit: contain; display: block; }
  .asnlogo.lbg { background: var(--logo-lbg); padding: 1px; box-sizing: border-box; }
  .asnlogo.dbg { background: var(--logo-dbg); padding: 1px; box-sizing: border-box; }
  .num { font-family: var(--mono); color: var(--fg); }
  .muted { color: var(--muted); }
</style>
