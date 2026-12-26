<script>
  // 上下滚动轮播的输入框示例占位符(SearchBox 与 WhoisView 共用)。
  // 直接写 inline transform(而非改未注册的 CSS 变量)，保证各浏览器稳定触发 transform 过渡；
  // 尾部追加第 0 项克隆实现无缝向上循环，遵守 prefers-reduced-motion。
  let { items = [], show = true, interval = 3000 } = $props()

  let step = $state(0)
  let anim = $state(true)
  let track = $derived(items.length > 1 ? [...items, items[0]] : items)

  $effect(() => {
    const n = items.length
    step = 0
    anim = true
    if (!show || n <= 1) return
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    let resetTm = null
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      anim = true
      step += 1
      if (step >= n) {
        resetTm = setTimeout(() => { anim = false; step = 0 }, 520)
      }
    }, interval)
    return () => { clearInterval(id); clearTimeout(resetTm) }
  })
</script>

{#if show && track.length}
  <span class="ph-roll" aria-hidden="true">
    <span class="ph-track" class:anim style:transform={`translateY(${(-step * 100) / track.length}%)`}>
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
    height: var(--ph-h, 24px); line-height: var(--ph-h, 24px);
    display: block; min-width: 0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    font: 500 var(--ph-fs, 14px)/var(--ph-h, 24px) var(--mono);
  }
</style>
