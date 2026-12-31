<script>
  // RIS Live 实时 BGP 抖动流状态栏与可折叠事件列表。
  import { slide } from 'svelte/transition'
  import Fa from 'svelte-fa'
  import { t } from '../lib/i18n.js'
  import { iPlay, iPause, iChevD, iClear } from '../lib/icons.js'
  import AsPath from './AsPath.svelte'

  const RIPE_LIGHT = new URL('./ripe-ncc-light.png', document.baseURI).href
  const RIPE_DARK = new URL('./ripe-ncc-dark.png', document.baseURI).href

  let {
    prefix = '',
    rrcCount = 0,
    peerCount = 0,
    latestTime = '',
    streamState = 'idle',
    paused = false,
    events = [],
    stats = { announce: 0, change: 0, withdraw: 0, refresh: 0, total: 0 },
    originDiff = false,
    onTogglePause,
    onClearEvents,
  } = $props()

  let open = $state(false)

  // 收到首条真正实时事件时自动保持用户手动控制, 点击整栏或按钮即可展开/收起
  function fmtTime(isoOrMs) {
    if (!isoOrMs) return ''
    const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs)
    if (Number.isNaN(d.getTime())) return ''
    return d.toISOString().slice(11, 19) + ' UTC'
  }

  let statusText = $derived.by(() => {
    switch (streamState) {
      case 'connected': return t('live_stream_connected')
      case 'connecting': return t('live_stream_connecting')
      case 'reconnecting': return t('live_stream_reconnecting')
      case 'paused': return t('live_stream_paused')
      case 'error': return t('live_stream_error')
      default: return t('live_stream_idle')
    }
  })

  function kindLabel(k) {
    if (k === 'announce') return t('live_ev_announce')
    if (k === 'change') return t('live_ev_change')
    if (k === 'withdraw') return t('live_ev_withdraw')
    return t('live_ev_refresh')
  }
</script>

<div class="livebar" transition:slide={{ duration: 220 }}>
  <div class="livebar-top">
    <div class="livebar-left">
      <a class="ripe" href="https://stat.ripe.net/" target="_blank" rel="noopener noreferrer" title="RIPE NCC · RIPEstat / RIS Live">
        <img class="logo-l" src={RIPE_LIGHT} alt="RIPE NCC" loading="lazy" />
        <img class="logo-d" src={RIPE_DARK} alt="RIPE NCC" loading="lazy" />
      </a>
      <span class="ldot"
        class:ok={streamState === 'connected'}
        class:warn={streamState === 'connecting' || streamState === 'reconnecting' || streamState === 'paused'}
        class:err={streamState === 'error'}></span>
      <span class="lstatus">{statusText}</span>
      {#if rrcCount > 0}
        <span class="lsep">·</span>
        <span class="lmeta">{rrcCount} {t('live_rrcs')} / {peerCount} {t('peers')}</span>
      {/if}
      {#if latestTime}
        <span class="lsep">·</span>
        <span class="ltime" title={latestTime}>{fmtTime(latestTime)}</span>
      {/if}
      {#if originDiff}
        <span class="badge b-warn ldiff">{t('live_origin_diff')}</span>
      {/if}
    </div>

    <div class="livebar-right">
      {#if stats.total > 0}
        <div class="lcounts">
          {#if stats.announce + stats.refresh > 0}
            <span class="lcnt ann" title={t('live_ev_announce')}>+{stats.announce + stats.refresh}</span>
          {/if}
          {#if stats.change > 0}
            <span class="lcnt chg" title={t('live_ev_change')}>~{stats.change}</span>
          {/if}
          {#if stats.withdraw > 0}
            <span class="lcnt wd" title={t('live_ev_withdraw')}>-{stats.withdraw}</span>
          {/if}
        </div>
      {/if}
      <button type="button" class="lbtn" onclick={() => onTogglePause?.()}
        title={paused ? t('live_resume') : t('live_pause')}
        aria-label={paused ? t('live_resume') : t('live_pause')}>
        <Fa icon={paused ? iPlay : iPause} />
      </button>
      <button type="button" class="lbtn lexp" class:open onclick={() => (open = !open)}
        title={open ? t('live_ev_collapse') : t('live_ev_expand')}
        aria-expanded={open}>
        <span class="lexp-txt">{stats.total > 0 ? `${stats.total} ${t('live_ev_count')}` : (open ? t('live_ev_collapse') : t('live_ev_expand'))}</span>
        <span class="lchev" class:rot={open}><Fa icon={iChevD} /></span>
      </button>
    </div>
  </div>

  {#if open}
    <div class="live-feed" transition:slide={{ duration: 200 }}>
      {#if !events.length}
        <div class="feed-empty">
          <span class="pulse-ring" class:paused></span>
          <span>{t('live_stream_waiting')}</span>
        </div>
      {:else}
        <div class="feed-list">
          {#each events as ev (ev.id)}
            <div class="feed-row" class:ann={ev.kind === 'announce' || ev.kind === 'refresh'} class:chg={ev.kind === 'change'} class:wd={ev.kind === 'withdraw'}>
              <span class="ev-ts">{fmtTime(ev.ts).replace(' UTC', '')}</span>
              <span class="ev-kind" class:ann={ev.kind === 'announce' || ev.kind === 'refresh'} class:chg={ev.kind === 'change'} class:wd={ev.kind === 'withdraw'}>
                {kindLabel(ev.kind)}
              </span>
              <span class="ev-rrc" title="{ev.rrc} · {ev.peer}">{ev.rrc}</span>
              <span class="ev-path">
                {#if ev.kind === 'withdraw'}
                  {#if ev.prevAsns?.length}
                    <span class="ev-wd-path"><AsPath prefix={ev.prefix || prefix} asns={ev.prevAsns} nav arrow /></span>
                  {:else}
                    <span class="ev-wd-none">{ev.prefix || prefix}</span>
                  {/if}
                {:else}
                  <AsPath prefix={ev.prefix || prefix} asns={ev.asnsRaw?.length ? ev.asnsRaw : ev.asns} nav arrow />
                {/if}
              </span>
            </div>
          {/each}
        </div>
        <div class="feed-foot">
          <button type="button" class="feed-clr" onclick={() => onClearEvents?.()}>
            <Fa icon={iClear} /> {t('live_clear_events')}
          </button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .livebar {
    margin-top: 8px; border: 1px solid var(--line); border-radius: 8px;
    background: color-mix(in srgb, var(--panel) 84%, var(--alt));
    overflow: hidden; font-size: 11.5px;
  }
  .livebar-top {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    flex-wrap: wrap; padding: 7px 10px;
  }
  .livebar-left { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
  .livebar-right { display: flex; align-items: center; gap: 5px; margin-left: auto; flex: 0 0 auto; }

  .ripe { display: inline-flex; align-items: center; line-height: 0; flex: 0 0 auto; opacity: .9; transition: opacity .14s; }
  .ripe:hover { opacity: 1; }
  .ripe img { height: 18px; width: auto; display: block; }
  .ripe .logo-d { display: none; }
  @media (prefers-color-scheme: dark) {
    :global(:root:not([data-theme])) .ripe .logo-l { display: none; }
    :global(:root:not([data-theme])) .ripe .logo-d { display: block; }
  }
  :global(:root[data-theme='dark']) .ripe .logo-l { display: none; }
  :global(:root[data-theme='dark']) .ripe .logo-d { display: block; }

  .ldot {
    width: 7px; height: 7px; border-radius: 999px; flex: 0 0 auto;
    background: var(--muted); position: relative;
  }
  .ldot.ok { background: #10b981; box-shadow: 0 0 0 2px rgba(16, 185, 129, .2); }
  .ldot.ok::after {
    content: ''; position: absolute; inset: -3px; border-radius: 999px;
    border: 1.5px solid #10b981; opacity: 0;
    animation: liveRipple 2.2s cubic-bezier(0, 0, .2, 1) infinite;
  }
  .ldot.warn { background: #f59e0b; }
  .ldot.err { background: #ef4444; }
  @keyframes liveRipple {
    0% { transform: scale(.7); opacity: .75; }
    100% { transform: scale(1.9); opacity: 0; }
  }

  .lstatus { font-weight: 600; color: var(--fg); }
  .lsep { color: var(--muted); opacity: .5; }
  .lmeta, .ltime { color: var(--muted); font-family: var(--mono); font-size: 11px; }
  .ldiff { font-size: 10px; padding: 0 5px; }

  .lcounts { display: inline-flex; align-items: center; gap: 4px; margin-right: 2px; }
  .lcnt {
    font: 700 10.5px var(--mono); padding: 1px 5px; border-radius: 4px;
    animation: popIn .22s cubic-bezier(.34, 1.56, .64, 1);
  }
  .lcnt.ann { color: #10b981; background: rgba(16, 185, 129, .14); }
  .lcnt.chg { color: #f59e0b; background: rgba(245, 158, 11, .15); }
  .lcnt.wd { color: #ef4444; background: rgba(239, 68, 68, .15); }
  @keyframes popIn {
    from { transform: scale(.86); opacity: .5; }
    to { transform: scale(1); opacity: 1; }
  }

  .lbtn {
    display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 7px;
    background: var(--bg); border: 1px solid var(--line); border-radius: 6px;
    color: var(--muted); font: 600 11px var(--sans); cursor: pointer;
    transition: color .14s, border-color .14s, background .14s;
  }
  .lbtn:hover { color: var(--accent); border-color: var(--accent); background: var(--accent-dim); }
  .lbtn :global(svg) { width: 10px; height: 10px; }
  .lchev { display: inline-flex; transition: transform .2s cubic-bezier(.4, 0, .2, 1); }
  .lchev.rot { transform: rotate(180deg); }

  .live-feed { border-top: 1px solid var(--line2); background: var(--alt); }
  .feed-empty {
    display: flex; align-items: center; gap: 8px; padding: 12px 12px;
    color: var(--muted); font-size: 11.5px;
  }
  .pulse-ring {
    width: 8px; height: 8px; border-radius: 999px; background: var(--accent); opacity: .8;
    animation: waitPulse 1.6s ease-in-out infinite;
  }
  .pulse-ring.paused { animation: none; background: var(--muted); opacity: .45; }
  @keyframes waitPulse {
    0%, 100% { opacity: .35; transform: scale(.85); }
    50% { opacity: 1; transform: scale(1.1); }
  }

  .feed-list { max-height: 220px; overflow-y: auto; padding: 4px 0; }
  .feed-row {
    display: grid; grid-template-columns: 58px 44px 50px minmax(0, 1fr);
    align-items: baseline; gap: 6px; padding: 4px 10px;
    border-bottom: 1px solid color-mix(in srgb, var(--line2) 70%, transparent);
    animation: evSlideIn .22s cubic-bezier(.22, 1, .36, 1);
  }
  .feed-row:last-child { border-bottom: 0; }
  @keyframes evSlideIn {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .ev-ts { font: 10.5px var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
  .ev-kind {
    display: inline-flex; justify-content: center; font: 700 10px var(--sans);
    padding: 0 5px; border-radius: 4px; line-height: 1.6;
  }
  .ev-kind.ann { color: #10b981; background: rgba(16, 185, 129, .14); }
  .ev-kind.chg { color: #f59e0b; background: rgba(245, 158, 11, .15); }
  .ev-kind.wd { color: #ef4444; background: rgba(239, 68, 68, .15); }
  .ev-rrc { font: 600 10.5px var(--mono); color: var(--fg); opacity: .82; }
  .ev-path { min-width: 0; overflow-wrap: anywhere; }
  .ev-wd-path { opacity: .65; text-decoration: line-through; }
  .ev-wd-none { font: 11px var(--mono); color: var(--muted); }

  .feed-foot {
    display: flex; justify-content: flex-end; padding: 4px 10px 6px;
    border-top: 1px solid var(--line2);
  }
  .feed-clr {
    display: inline-flex; align-items: center; gap: 4px; background: transparent;
    border: 0; padding: 2px 4px; color: var(--muted); font: 600 10.5px var(--sans); cursor: pointer;
  }
  .feed-clr:hover { color: var(--accent); }

  @media (max-width: 520px) {
    .feed-row { grid-template-columns: 52px 40px 44px minmax(0, 1fr); gap: 4px; padding: 4px 8px; }
    .lexp-txt { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ldot.ok::after, .pulse-ring, .lcnt, .feed-row { animation: none; }
  }
</style>
