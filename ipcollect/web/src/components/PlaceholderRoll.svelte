<script>
  // 上下滚动轮播的输入框示例占位符(SearchBox 与 WhoisView 共用)。
  // 直接写 inline transform(而非改未注册的 CSS 变量)，保证各浏览器稳定触发 transform 过渡；
  // 尾部追加第 0 项克隆实现无缝向上循环；采用链式 timer + 双 rAF 复位，避免后台切回或动画关闭策略导致停摆。
  let { items = [], show = true, interval = 1500 } = $props()

  let step = $state(0)
  let anim = $state(true)
  let track = $derived(items.length > 1 ? [...items, items[0]] : items)

  $effect(() => {
    const n = items.length
    step = 0
    anim = true
    if (!show || n <= 1) return
    let alive = true
    let tickTm = null
    let resetTm = null
    let raf1 = 0, raf2 = 0

    const schedule = (ms) => {
      clearTimeout(tickTm)
      tickTm = setTimeout(advance, ms)
    }
    const advance = () => {
      if (!alive) return
      if (typeof document !== 'undefined' && document.hidden) {
        schedule(interval)
        return
      }
      anim = true
      step = step >= n ? 1 : step + 1
      if (step >= n) {
        clearTimeout(resetTm)
        resetTm = setTimeout(() => {
          if (!alive) return
          anim = false
          step = 0
          // 等浏览器完成无动画归零后再恢复过渡，保证 Chrome/Safari/Firefox 下一轮首步都平滑滑动。
          raf1 = requestAnimationFrame(() => {
            raf2 = requestAnimationFrame(() => { if (alive) anim = true })
          })
        }, 520)
      }
      schedule(interval)
    }
    const onVis = () => {
      if (typeof document !== 'undefined' && !document.hidden && alive) schedule(interval)
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
    schedule(interval)
    return () => {
      alive = false
      clearTimeout(tickTm)
      clearTimeout(resetTm)
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
    }
  })
</script>

{#if show && track.length}
  <span class="ph-roll" aria-hidden="true">
    <span class="ph-track" class:anim style:transform={`translate3d(0, ${(-step * 100) / track.length}%, 0)`}>
      {#each track as text}
        <span class="ph-item">{text}</span>
      {/each}
    </span>
  </span>
{/if}

<style>
  .ph-roll {
    position: absolute; inset: 0; pointer-events: none; overflow: hidden;
    height: var(--ph-h, 24px); margin: auto 0;
    color: var(--muted); opacity: .72; user-select: none;
    mask-image: linear-gradient(to bottom, transparent 0%, #000 14%, #000 86%, transparent 100%);
    -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 14%, #000 86%, transparent 100%);
  }
  .ph-track {
    display: flex; flex-direction: column;
    will-change: transform;
  }
  .ph-track.anim { transition: transform .48s cubic-bezier(.22, 1, .36, 1); }
  .ph-item {
    flex: 0 0 auto;
    height: var(--ph-h, 24px); line-height: var(--ph-h, 24px);
    display: block; min-width: 0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    font: 500 var(--ph-fs, 14px)/var(--ph-h, 24px) var(--mono);
  }
</style>
