<script>
  // 上下滚动轮播的输入框示例占位符(SearchBox 与 WhoisView 共用)。
  // 无缝循环: 尾部追加第 0 项克隆, 滚到克隆项后静默归零; 遵守 prefers-reduced-motion。
  let { items = [], show = true, interval = 2800 } = $props()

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
        resetTm = setTimeout(() => { anim = false; step = 0 }, 450)
      }
    }, interval)
    return () => { clearInterval(id); clearTimeout(resetTm) }
  })
</script>

{#if show && track.length}
  <span class="ph-roll" aria-hidden="true">
    <span class="ph-track" class:anim style:--step={step}>
      {#each track as it}
        <span class="ph-item">
          <span class="ph-lbl">{it.label}</span>
          <span class="ph-dot">·</span>
          <span class="ph-ex">{it.ex}</span>
        </span>
      {/each}
    </span>
  </span>
{/if}

<style>
  .ph-roll {
    position: absolute; inset: 0; pointer-events: none; overflow: hidden;
    height: var(--ph-h, 24px); margin: auto 0;
    color: var(--muted); opacity: .78; user-select: none;
  }
  .ph-track {
    display: flex; flex-direction: column;
    transform: translateY(calc(-1 * var(--step, 0) * var(--ph-h, 24px)));
    will-change: transform;
  }
  .ph-track.anim { transition: transform .42s cubic-bezier(.22, 1, .36, 1); }
  .ph-item {
    height: var(--ph-h, 24px); line-height: var(--ph-h, 24px);
    display: flex; align-items: center; gap: 6px; min-width: 0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    font-size: var(--ph-fs, 14px);
  }
  .ph-lbl { font-family: var(--sans); opacity: .82; flex: 0 0 auto; }
  .ph-dot { opacity: .45; flex: 0 0 auto; }
  .ph-ex { font-family: var(--mono); opacity: .95; overflow: hidden; text-overflow: ellipsis; }
</style>
