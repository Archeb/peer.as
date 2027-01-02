<script>
  import { S } from '../lib/store.svelte.js'
  import { tick } from 'svelte'
  import Fa from 'svelte-fa'
  import { iNet, iClose, iZoomIn, iZoomOut, iCopy, iDownload, iCheck } from '../lib/icons.js'
  import { truncToTier1, asnName, asnLogo, isTier1, flagSrc, stripRsAsn } from '../lib/bgp.js'
  import { t } from '../lib/i18n.js'
  import { loadRouteServers, loadIxpList, openIxpBrowser, showAsn } from '../lib/queries.js'
  let { rec, liveFlash = null, liveMode = false } = $props()
  const goKey = (e, asn) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showAsn(asn) } }

  // ── 全屏模态 ──
  // 内嵌图常被抽屉宽度压扁; 点「全屏」按钮 → 整页深色遮罩, 图居中, 可拖拽/缩放看全貌。
  let full = $state(false)
  $effect(() => {
    if (!full) return
    // Consume Escape before the global detail drawer handler.
    function onEscape(e) {
      if (e.key === 'Escape') { e.stopPropagation(); closeFull() }
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  })
  const openFull = () => { zoom = 1; full = true }
  const closeFull = () => { full = false; mptrs.clear(); mpan = null; pinch = null; dragging = false }
  // 抽屉(.floatwin)有 backdrop-filter ⇒ 给 position:fixed 后代造了新的包含块, 模态会被框死在抽屉内、
  // 盖不住整页(左侧主页面露出来还压在上面)。用 portal 把模态搬到挂载根 #app 下(脱离该包含块);
  // 仍在 #app 子树内 ⇒ Svelte 5 的 click 事件委托照常生效。
  function portal(node) {
    const root = document.getElementById('app') || document.body
    root.appendChild(node)
    return { destroy() { node.remove() } }
  }

  // ── 全屏图交互: svg 始终 1:1 等比(viewBox 不变, 出图尺寸 = g.W×g.H × zoom ⇒ 矢量缩放不糊),
  //    支持 滚轮缩放 / 双指捏合缩放 / 拖拽平移; 缩放都以光标(或两指中点)为锚, 该点保持不动。 ──
  let zoom = $state(1)
  let dragging = $state(false)   // 仅光标反馈
  let fwrap = $state(null)       // 全屏滚动容器(按钮缩放/重置用)
  const ZMIN = 0.2, ZMAX = 6
  const mptrs = new Map()        // 活跃指针: pid -> {x,y}
  let mpan = null                // 单指/单击拖拽
  let pinch = null               // 双指捏合: {d0,z0,ox,oy,cx,cy,el}
  const pdist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
  // 以容器内锚点(ox,oy=相对容器左上像素)缩放到 nz, 保持锚点不动(先改 zoom→tick 等 DOM 重排→再回滚动)
  async function zoomAt(el, ox, oy, nz) {
    nz = Math.min(ZMAX, Math.max(ZMIN, nz))
    if (nz === zoom || !el) return
    const cx = (el.scrollLeft + ox) / zoom, cy = (el.scrollTop + oy) / zoom
    zoom = nz
    await tick()
    el.scrollLeft = cx * nz - ox; el.scrollTop = cy * nz - oy
  }
  async function onWheel(e) {
    // 滚轮 = 缩放(以光标为锚)。macOS 触控板「捏合」也走这里(wheel + ctrlKey, Chrome/FF/Safari 通用);
    // ctrlKey 下 deltaY 量级小很多 ⇒ 单独放大系数, 让捏合与普通滚轮手感一致。
    // 按 deltaY **比例**取指数系数 ⇒ 平滑连续, 不再每事件固定一格(触控板会狂发小 delta, 固定步长就卡)。
    e.preventDefault()
    const el = e.currentTarget, r = el.getBoundingClientRect()
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY        // 行模式换算成像素
    const k = e.ctrlKey ? 0.01 : 0.0015
    await zoomAt(el, e.clientX - r.left, e.clientY - r.top, zoom * Math.exp(-dy * k))
  }
  function mDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    mptrs.set(e.pointerId, { x: e.clientX, y: e.clientY })
    justPanned = false
    const el = e.currentTarget
    if (mptrs.size === 2) {                                   // 进入捏合: 记中点与起始间距
      const [a, b] = [...mptrs.values()], r = el.getBoundingClientRect()
      const mx = (a.x + b.x) / 2 - r.left, my = (a.y + b.y) / 2 - r.top
      pinch = { d0: pdist(a, b) || 1, z0: zoom, ox: mx, oy: my, cx: (el.scrollLeft + mx) / zoom, cy: (el.scrollTop + my) / zoom, el }
      mpan = null
    } else if (mptrs.size === 1) {                            // 单指: 暂不捕获(留给节点 click), 越阈值才拖
      mpan = { sx: e.clientX, sy: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false, pid: e.pointerId, el }
    }
  }
  async function mMove(e) {
    if (!mptrs.has(e.pointerId)) return
    mptrs.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pinch && mptrs.size >= 2) {
      const [a, b] = [...mptrs.values()]
      const nz = Math.min(ZMAX, Math.max(ZMIN, pinch.z0 * pdist(a, b) / pinch.d0))
      if (nz !== zoom) { zoom = nz; await tick(); pinch.el.scrollLeft = pinch.cx * nz - pinch.ox; pinch.el.scrollTop = pinch.cy * nz - pinch.oy }
      return
    }
    if (mpan) {
      const dx = e.clientX - mpan.sx, dy = e.clientY - mpan.sy
      if (!mpan.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) { mpan.moved = true; dragging = true; mpan.el.setPointerCapture?.(mpan.pid) }
      if (!mpan.moved) return
      mpan.el.scrollLeft = mpan.left - dx; mpan.el.scrollTop = mpan.top - dy
    }
  }
  function mUp(e) {
    mptrs.delete(e.pointerId)
    if (mpan && mpan.pid === e.pointerId) { if (mpan.moved) { justPanned = true; mpan.el.releasePointerCapture?.(mpan.pid) } mpan = null; dragging = false }
    if (mptrs.size < 2) pinch = null
  }
  // 按钮缩放: 以容器中心为锚
  const zoomBtn = f => { if (fwrap) { const r = fwrap.getBoundingClientRect(); zoomAt(fwrap, r.width / 2, r.height / 2, zoom * f) } }
  const resetZoom = async () => { zoom = 1; await tick(); if (fwrap) { fwrap.scrollLeft = 0; fwrap.scrollTop = 0 } }

  // ── 导出 SVG / PNG ── 独立文件没有外部 CSS, 故把计算样式内联到每个元素; 并还原成 1:1 自然尺寸(去 zoom)。
  const EXPORT_PROPS = ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin',
    'opacity', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'dominant-baseline']
  const exportName = () => `peeras-${(rec?.prefix || 'graph').replace(/[^\w.]+/g, '_')}`
  const flagDataCache = new Map()
  async function inlineImageHref(url) {
    if (!url || url.startsWith('data:')) return url
    if (flagDataCache.has(url)) return flagDataCache.get(url)
    try {
      const res = await fetch(url)
      if (!res.ok) return url
      const blob = await res.blob()
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader()
        fr.onload = () => resolve(String(fr.result || url))
        fr.onerror = reject
        fr.readAsDataURL(blob)
      })
      flagDataCache.set(url, dataUrl)
      return dataUrl
    } catch { return url }
  }
  async function buildExportSvg() {
    // 先清掉 hover/选中, 确保导出的是干净全图(否则会把虚化/高亮态烤进去)
    hovered = null; selected = null
    await tick()
    const live = (fwrap || document).querySelector('svg.pathsvg')
    if (!live) return null
    const clone = live.cloneNode(true)
    clone.setAttribute('width', g.W); clone.setAttribute('height', g.H)
    clone.setAttribute('viewBox', `0 0 ${g.W} ${g.H}`)
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    const src = live.querySelectorAll('*'), dst = clone.querySelectorAll('*')
    for (let i = 0; i < src.length; i++) {
      if (src[i].closest?.('foreignObject') || src[i].closest?.('defs')) continue
      const cs = getComputedStyle(src[i])
      let s = ''
      for (const p of EXPORT_PROPS) { const v = cs.getPropertyValue(p); if (v && v !== 'normal') s += `${p}:${v};` }
      dst[i].setAttribute('style', s); dst[i].removeAttribute('class')
    }
    // 导出图不支持 HTML foreignObject(会污染 canvas): 替换成纯 SVG 前几项 + "+N more"
    const NS = 'http://www.w3.org/2000/svg'
    const fgColor = getComputedStyle(live).getPropertyValue('--fg').trim() || '#111'
    const mutedColor = getComputedStyle(live).getPropertyValue('--muted').trim() || '#666'
    const endMap = new Map((g?.endpoints || []).map(e => [e.key, e]))
    for (const fo of [...clone.querySelectorAll('foreignObject[data-rs-key]')]) {
      const end = endMap.get(fo.getAttribute('data-rs-key'))
      if (!end) { fo.remove(); continue }
      const top = end.y - end.height / 2
      const grp = document.createElementNS(NS, 'g')
      const more = end.items.length > RS_MAX_ROWS
      const shown = more ? end.items.slice(0, RS_MAX_ROWS - 1) : end.items
      shown.forEach((r, i) => {
        const cy = top + RS_TOP + RS_ROW_H * i + RS_ROW_H / 2
        if (r.flag) {
          const im = document.createElementNS(NS, 'image')
          im.setAttribute('href', r.flag)
          im.setAttribute('x', String(end.left + RS_PX))
          im.setAttribute('y', String(cy - RS_FLAG_H / 2))
          im.setAttribute('width', String(RS_FLAG_W))
          im.setAttribute('height', String(RS_FLAG_H))
          im.setAttribute('preserveAspectRatio', 'xMidYMid slice')
          grp.appendChild(im)
        }
        const tx = document.createElementNS(NS, 'text')
        tx.setAttribute('x', String(end.left + RS_PX + (r.flag ? RS_FLAG_W + RS_FLAG_GAP : 0)))
        tx.setAttribute('y', String(cy + 0.5))
        tx.setAttribute('style', `fill:${fgColor};font-family:sans-serif;font-size:11px;font-weight:500;text-anchor:start;dominant-baseline:middle;`)
        tx.textContent = r.ix.length > 19 ? r.ix.slice(0, 18) + '…' : r.ix
        grp.appendChild(tx)
      })
      if (more) {
        const cy = top + RS_TOP + RS_ROW_H * (RS_MAX_ROWS - 1) + RS_ROW_H / 2
        const tx = document.createElementNS(NS, 'text')
        tx.setAttribute('x', String(end.left + RS_PX))
        tx.setAttribute('y', String(cy + 0.5))
        tx.setAttribute('style', `fill:${mutedColor};font-family:sans-serif;font-size:10.5px;text-anchor:start;dominant-baseline:middle;`)
        tx.textContent = `+${end.items.length - shown.length} more`
        grp.appendChild(tx)
      }
      fo.replaceWith(grp)
    }
    const imgs = [...clone.querySelectorAll('image')]
    await Promise.all(imgs.map(async img => {
      const href = img.getAttribute('href') || img.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
      if (!href) return
      const inlined = await inlineImageHref(href)
      img.setAttribute('href', inlined)
    }))
    return clone
  }
  async function exportStr() {
    const el = await buildExportSvg(); if (!el) return null
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(el)
  }
  function dl(blob, name) {
    const url = URL.createObjectURL(blob), a = document.createElement('a')
    a.href = url; a.download = name; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }
  async function exportSvg() {
    const str = await exportStr(); if (!str) return
    dl(new Blob([str], { type: 'image/svg+xml' }), `${exportName()}.svg`)
  }
  // 2× 光栅化为 PNG blob; white=true 先铺白底, 否则透明。供下载与复制共用。
  async function renderPng(white) {
    const str = await exportStr(); if (!str) return null
    const scale = 2, img = new Image()
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(str)
    try { await img.decode() } catch { await new Promise(r => { img.onload = r; img.onerror = r }) }
    const cv = document.createElement('canvas')
    cv.width = Math.round(g.W * scale); cv.height = Math.round(g.H * scale)
    const ctx = cv.getContext('2d')
    if (white) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height) }
    ctx.setTransform(scale, 0, 0, scale, 0, 0)
    ctx.drawImage(img, 0, 0, g.W, g.H)
    return await new Promise(res => cv.toBlob(res, 'image/png'))
  }
  async function exportPng(white) {
    const b = await renderPng(white); if (b) dl(b, `${exportName()}${white ? '-white' : ''}.png`)
  }
  // 复制到剪贴板(白底, 贴到聊天/文档里不会黑乎乎一片)。给 ClipboardItem 传 Promise<Blob> ⇒ 兼容 Safari 的用户手势要求。
  // 注意: 写图片剪贴板需**安全上下文**(https 或 http://localhost); 经 LAN IP 的 http 不行 ⇒ 明确报「失败」, 不偷偷下载。
  let copyState = $state('idle')   // 'idle' | 'ok' | 'fail'
  let copyTimer = null
  const flashCopy = s => { copyState = s; clearTimeout(copyTimer); copyTimer = setTimeout(() => copyState = 'idle', 1600) }
  async function copyPng() {
    if (!(window.isSecureContext && navigator.clipboard?.write && window.ClipboardItem)) {
      console.warn('[copy] 剪贴板写图需安全上下文(HTTPS 或 http://localhost); 当前非安全上下文, 改用「PNG」下载按钮')
      flashCopy('fail'); return
    }
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': renderPng(true).then(b => b || new Blob()) })])
      flashCopy('ok')
    } catch (e) { console.warn('[copy] 写剪贴板失败', e); flashCopy('fail') }
  }

  // ── 手型拖拽平移(桌面) ──
  // PC 上原本只能拖底部滚动条, 很难用; 改成在图上按住直接左右/上下拖。
  // 触摸设备走浏览器原生滚动(pointerdown 直接 return), 不动它, 保持移动端兼容。
  // 滚动容器取 e.currentTarget(而非单一 bind) ⇒ 内嵌图与全屏图两个容器共用同一套逻辑。
  let pan = $state(null)    // 拖拽中: { sx, sy, left, top, moved, pid, el }
  let justPanned = false    // 刚发生过拖拽 → 吞掉随后的节点 click, 避免误触导航
  function onPanDown(e) {
    if (e.pointerType === 'touch') return            // 移动端: 原生滚动
    if (e.button !== 0) return                        // 仅左键
    justPanned = false
    // 注意: 此处**不**立刻 setPointerCapture —— 一旦捕获, 后续 click 会被重定向到容器,
    // 节点 <g> 的 onclick 永不触发(纯点击失效)。改为等真正拖动(越过阈值)才捕获。
    const el = e.currentTarget
    pan = { sx: e.clientX, sy: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false, pid: e.pointerId, el }
  }
  function onPanMove(e) {
    if (!pan) return
    const dx = e.clientX - pan.sx, dy = e.clientY - pan.sy
    if (!pan.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
      pan.moved = true
      pan.el.setPointerCapture?.(pan.pid)             // 确认是拖动后才捕获, 保证拖出区域也能继续
    }
    if (!pan.moved) return                            // 阈值内: 当作点击, 不滚动也不捕获
    pan.el.scrollLeft = pan.left - dx
    pan.el.scrollTop = pan.top - dy
  }
  function onPanUp() {
    if (!pan) return
    if (pan.moved) pan.el.releasePointerCapture?.(pan.pid)
    justPanned = pan.moved
    pan = null
  }
  // ── 点击选中模式 ──
  // 第一次点击节点格子 → 进入选中(高亮像 hover 一样保持); 再点同一格子 → 跳转该 ASN;
  // 点击空白处 → 退出选中。选中态下仍可拖拽平移看长路由(justPanned 吞掉拖拽尾随的 click)。
  function onNodeClick(ev, b) {
    ev.stopPropagation()                       // 阻止冒泡到背景, 否则会被 onBgClick 立刻清掉
    if (justPanned) return                      // 刚拖完: 不当作点击
    if (selected === b.ck) { showAsn(b.asn); full = false; return }   // 跳转前先关全屏, 否则盖住新结果
    selected = b.ck
  }
  // 点图内空白(非节点): 退出选中; stopPropagation 防止冒泡到全屏遮罩把模态也关掉。
  function onBgClick(ev) { ev?.stopPropagation?.(); if (justPanned) return; selected = null }

  const NW = 120, NH = 34, COLG = 56, ROWG = 14, HEAD = 26
  const RS_PX = 10, RS_FLAG_W = 14, RS_FLAG_H = 10.5, RS_FLAG_GAP = 6, RS_ROW_H = 22, RS_TOP = 26, RS_BOT = 6, RS_MAX_ROWS = 4, RS_MAX_W = 168, RS_MAX_H = 96
  let _mctx = null
  function textW(str, font) {
    if (typeof document !== 'undefined') {
      if (!_mctx) _mctx = document.createElement('canvas').getContext('2d')
      if (_mctx) { _mctx.font = font; return _mctx.measureText(str).width }
    }
    return str.length * 6.5
  }
  function fitText(str, maxW, font) {
    if (!str) return ''
    if (textW(str, font) <= maxW) return str
    let lo = 1, hi = str.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (textW(str.slice(0, mid) + '…', font) <= maxW) lo = mid
      else hi = mid - 1
    }
    return str.slice(0, lo) + '…'
  }
  function openIx(ev, id) {
    ev.stopPropagation()
    if (justPanned || !id) return
    full = false
    openIxpBrowser(id)
  }
  // 距离轴标签(语言感知): 横轴 = 到 origin 的 AS 跳数; 第 0 列就是 origin。
  const distLabel = d => d === 0 ? 'origin' : `${d}`
  // 图按 raw(含 prepend)的路径算距离: 没 prepend 时 asnsRaw 为空, 回退 clean。
  const rawOf = p => (p.asnsRaw && p.asnsRaw.length) ? p.asnsRaw : p.asns
  function bezier(x1, y1, x2, y2, cls, sw) {
    const mx = ((x1 + x2) / 2).toFixed(1)
    return { d: `M${x1.toFixed(1)},${y1.toFixed(1)} C${mx},${y1.toFixed(1)} ${mx},${y2.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`, cls, sw }
  }
  const ek2 = (au, du, av, dv) => au + ':' + du + '>' + av + ':' + dv   // 边键: 上游asn:距离 > 下游asn:距离
  const canRs = $derived(!!S.meta?.files?.rs_paths_pid?.length && rec.pid != null)
  const zh = $derived(S.lang === 'zh')
  let feeds = $state.raw(null)
  const hasRs = $derived(!!feeds?.length)
  const enabled = $derived(hasRs && S.showIxRs)
  const rsLabel = $derived(zh ? '显示 IX 路由服务器（全局）' : 'Show IX route servers (global)')
  function toggleRs() {
    selected = hovered = null
    S.showIxRs = !S.showIxRs
    if (full && !g) closeFull()
    localStorage.setItem('ipc-show-ix-rs', S.showIxRs ? '1' : '0')
  }
  let ixMeta = $derived.by(() => {
    const m = new Map()
    for (const r of (S.ixp?.rows || [])) {
      if (r?.name && !m.has(r.name)) m.set(r.name, { id: r.ix_id, cc: r.country || '', nets: r.net_count || 0 })
    }
    return m
  })
  // DetailBody keys this component by prefix. Probe RS paths once so the toggle only appears when present.
  $effect(() => {
    if (!canRs || feeds !== null) return
    let cancelled = false
    loadRouteServers(rec.pid).then(rows => {
      if (!cancelled) feeds = rows
    }).catch(() => { if (!cancelled) feeds = [] })
    return () => { cancelled = true }
  })
  $effect(() => {
    if (enabled && S.meta?.has_peeringdb && !(S.ixp?.rows?.length) && !S.ixp?.loading) loadIxpList()
  })

  function compute(rec, rsPaths, ixMap, isLive) {
    const isPolicy = !!rec.isPolicy
    const v6 = isPolicy ? !!rec.hasV6 : rec.prefix?.includes(':')
    const policyTotal = Number(rec.policyTotal || 0)
    let tierPaths = isPolicy
      ? (rec.paths || [])
      : (rec.paths || []).filter(p => p.asns?.some(a => isTier1(a, v6)))
    if (!tierPaths.length && isLive && rec.paths?.length) {
      // 实时视角若该前缀暂无 Tier-1 路径(如局部可见或刚撤回大半), 兜底展示全部实时观测路径
      tierPaths = rec.paths
    }
    const raw = [...tierPaths, ...rsPaths]
    const visiblePath = p => p.feed ? stripRsAsn(p.asns, p.feed.asn) : (isPolicy ? rawOf(p) : truncToTier1(rawOf(p), v6))
    // A matching raw path already includes the RS peer in its aggregate.
    // Only the part beyond the first Tier-1 can add weight to the existing graph.
    const covered = new Map()
    if (rsPaths.length) {
      for (const p of tierPaths) covered.set(rawOf(p).join(' '), visiblePath(p).length)
    }
    if (!raw.length) return null
    // origin 高亮集: MOAS 时多个 origin 都高亮(rec.origins); 否则退化为单 origin / 路径末端。
    const originSet = new Set((rec.origins && rec.origins.length) ? rec.origins
      : [rec.origin_asn || raw[0].asns[raw[0].asns.length - 1]])
    // ── 拆框模型: 节点 = (asn, 距离), 每个单列框。同一 AS 多个距离 → 多个框(同一行)。 ──
    // 横轴保留含 prepend 的真实跳数(与顶部距离轴一致); prepend(同 AS 连续多份)折叠成一个节点,
    // 跨多列的上游边用虚线 + ×N 药丸, 若中间列有盒子遮挡则自动走「行间通道」绕行、绝不穿盒。
    const collapsePath = a => {
      const seq = []                                                 // origin → 上游: [{asn, d}]
      for (let i = a.length - 1, d = 0; i >= 0; i--, d++) {
        if (seq.length && seq[seq.length - 1].asn === a[i]) continue
        seq.push({ asn: a[i], d })
      }
      return seq
    }
    const cellD = new Map()          // asn -> Set(距离): 该 AS(折叠 prepend 后)出现过的列
    const cellCore = new Set()       // 至少被 1 条核心(非 minor)路径经过的格子键
    const cellCov = new Map()        // 格子键 -> 最大前缀覆盖数(仅 policy 模式)
    const edgeW = new Map()          // 边键 -> Σpeers
    const edgeCore = new Set()       // 至少被 1 条核心(非 minor)路径经过的边键
    const edgeCov = new Map()        // 边键 -> 最大前缀覆盖数(仅 policy 模式)
    const edgeMeta = new Map()       // 边键 -> {au,du,av,dv,span}
    const nodeEdges = {}             // 格子键("asn:距离" 或 rs key) -> Set(边键): 经过该格子的路径全部边(hover 用)
    const nodeCells = {}             // 格子键 -> Set("asn:距离"): 经过该格子的路径上的全部格子(不串连同 AS 的其它列)
    const starts = new Map()
    for (const p of raw) {
      const a = visiblePath(p), n = a.length, w = p.peers || 1
      const isMinor = !!(isPolicy && p.minor)
      const pCov = Number(p.pfxCount || 0)
      const seq = collapsePath(a)
      for (const s of seq) {
        if (!cellD.has(s.asn)) cellD.set(s.asn, new Set())
        cellD.get(s.asn).add(s.d)
        const sck = s.asn + ':' + s.d
        if (!isMinor) cellCore.add(sck)
        if (pCov > (cellCov.get(sck) || 0)) cellCov.set(sck, pCov)
      }
      const ek = []
      const coveredLength = p.feed ? covered.get(a.join(' ')) || 0 : 0
      if (p.feed) {
        const first = seq.at(-1)
        const key = `rs:${first.asn}:${first.d}:${n}`
        if (!starts.has(key)) starts.set(key, { ...first, key, repeats: n - first.d, sources: [] })
        starts.get(key).sources.push(p.feed)
        ek.push(key)
      }
      for (let j = 0; j < seq.length - 1; j++) {
        const lo = seq[j], hi = seq[j + 1]                           // lo 靠 origin(小 d), hi 靠上游(大 d)
        const k = ek2(hi.asn, hi.d, lo.asn, lo.d)
        edgeW.set(k, (edgeW.get(k) || 0) + (hi.d < coveredLength ? 0 : w))
        if (!isMinor) edgeCore.add(k)
        if (pCov > (edgeCov.get(k) || 0)) edgeCov.set(k, pCov)
        if (!edgeMeta.has(k)) edgeMeta.set(k, { au: hi.asn, du: hi.d, av: lo.asn, dv: lo.d, span: hi.d - lo.d })
        ek.push(k)
      }
      const pcells = seq.map(s => s.asn + ':' + s.d)
      const targets = p.feed ? [...pcells, ek[0]] : pcells
      for (const node of targets) {
        (nodeEdges[node] = nodeEdges[node] || new Set()); for (const k of ek) nodeEdges[node].add(k);
        (nodeCells[node] = nodeCells[node] || new Set()); for (const c of pcells) nodeCells[node].add(c)
      }
    }
    // 主路径 = 被最多采集点看到(peers)的核心路径 ⇒ 事实最偏好; 同票优先 is_best, 再取更短。accent 高亮其边。
    let bp = null
    for (const p of tierPaths) {
      if (isPolicy && p.minor) continue
      const sc = [p.peers || 0, p.is_best ? 1 : 0, -(p.asns.length)]
      if (!bp || sc[0] > bp.sc[0] || (sc[0] === bp.sc[0] && (sc[1] > bp.sc[1] || (sc[1] === bp.sc[1] && sc[2] > bp.sc[2])))) bp = { p, sc }
    }
    const mainEdges = new Set()
    if (bp) {
      const seq = collapsePath(visiblePath(bp.p))
      for (let j = 0; j < seq.length - 1; j++) mainEdges.add(ek2(seq[j + 1].asn, seq[j + 1].d, seq[j].asn, seq[j].d))
    }

    const asns = [...cellD.keys()]
    let maxD = 0; for (const s of cellD.values()) for (const d of s) if (d > maxD) maxD = d
    const rowP = NH + ROWG, colP = NW + COLG
    const pad = COLG
    // ── 布局(两步): ① 树序布局定每个 AS 的理想上下顺序; ② 量化到整行网格并居中。 ──
    // 这张图从 origin 向上游基本是一棵树(每个 AS 沿路径只有一个朝 origin 的下游, 可有多个上游)。
    // 按树做 DFS: 叶子顺次排号, 父节点取子节点序号均值 ⇒ 父子天然对齐、同父的子连续 ⇒ 跨列连线不交叉;
    // 兄弟里把"子树更大"的排到中间 ⇒ 主干(如 Tier-1)居中, 细碎叶子分到上下两端。
    // (旧重心法会被大量"只连同一个父"的叶子拽向中线, 反把分叉主干挤到上下端, 大量交叉。)
    const colMembers = {}
    for (const asn of asns) for (const d of cellD.get(asn)) (colMembers[d] = colMembers[d] || []).push(asn)
    // 压缩连续空白跳列: 连续 ≥2 个无节点列(超长 prepend)折叠成 1 格占位, 保留真实跳数轴标与边上的 ×N。
    const visCol = {}
    const axis = []
    let vc = 0
    for (let d = 0; d <= maxD; ) {
      if (colMembers[d]?.length) {
        visCol[d] = vc
        axis.push({ x: pad + vc * colP + NW / 2, label: distLabel(d), gap: false, tip: '' })
        vc++; d++
      } else {
        const gStart = d
        while (d <= maxD && !colMembers[d]?.length) d++
        const gEnd = d - 1
        for (let k = gStart; k <= gEnd; k++) visCol[k] = vc
        const collapsed = gEnd > gStart
        axis.push({
          x: pad + vc * colP + NW / 2,
          label: collapsed ? '…' : distLabel(gStart),
          gap: collapsed,
          tip: collapsed ? `${gStart}–${gEnd}` : '',
        })
        vc++
      }
    }
    const maxVC = Math.max(0, vc - 1)
    const cx = hop => pad + (visCol[hop] ?? (maxVC + (hop - maxD))) * colP + NW / 2
    // ── 布局(按格子 ck = asn:d 的 Sugiyama 分层布局): ──
    // ① 格子 DAG 树序 DFS 得初序; ② 多轮重心排序 + 精确相邻交换最小化交叉;
    // ③ 保持列内顺序对齐邻列行号; ④ 跨视觉列受阻边走行间通道动态撑高绕行。
    const colCells = {}, allCells = []
    for (const asn of asns) {
      for (const d of cellD.get(asn)) {
        const ck = asn + ':' + d
        allCells.push(ck)
        ;(colCells[d] = colCells[d] || []).push(ck)
      }
    }
    const orderedCols = Object.keys(colCells).map(Number).sort((a, b) => a - b)
    let maxCount = 1; for (const d of orderedCols) maxCount = Math.max(maxCount, colCells[d].length)
    const cellParents = {}, cellChildren = {}
    for (const m of edgeMeta.values()) {
      const ckU = m.au + ':' + m.du, ckV = m.av + ':' + m.dv
      const span = Math.max(1, visCol[m.du] - visCol[m.dv])
      ;(cellParents[ckU] = cellParents[ckU] || []).push({ ck: ckV, span })
      ;(cellChildren[ckV] = cellChildren[ckV] || []).push({ ck: ckU, span })
    }
    // ① 格子级 DFS 初序(子树大的居中)
    const size = {}
    const sz = ck => {
      if (size[ck] != null) return size[ck]
      size[ck] = 1
      const ch = cellChildren[ck]; if (!ch || !ch.length) return size[ck] = 1
      let s = 0; for (const nb of ch) s += sz(nb.ck); return size[ck] = s || 1
    }
    for (const ck of allCells) sz(ck)
    let roots = allCells.filter(ck => !cellParents[ck]?.length)
    if (!roots.length) roots = [allCells[0]]
    const ord = {}, seen = new Set(); let cnt = 0
    const dfs = ck => {
      if (seen.has(ck)) return ord[ck]
      seen.add(ck)
      const all = cellChildren[ck] ? cellChildren[ck].map(nb => nb.ck) : []
      if (!all.length) return ord[ck] = cnt++
      const byBig = all.filter(k => !seen.has(k)).sort((x, y) => (size[y] - size[x]) || x.localeCompare(y))
      const centered = []
      byBig.forEach((k, i) => i % 2 ? centered.push(k) : centered.unshift(k))
      const vs = []
      for (const k of centered) vs.push(dfs(k))
      for (const k of all) if (ord[k] != null && !centered.includes(k)) vs.push(ord[k])
      return ord[ck] = vs.length ? vs.reduce((s, v) => s + v, 0) / vs.length : cnt++
    }
    for (const r of roots) dfs(r)
    for (const ck of allCells) if (ord[ck] == null) ord[ck] = cnt++

    // ② 按列重心排序 + 精确相邻交换减少交叉
    const order = {}
    const rank = {}
    for (const d of orderedCols) order[d] = colCells[d].slice().sort((a, b) => (ord[a] - ord[b]) || a.localeCompare(b))
    const syncColRank = d => {
      const list = order[d], base = (maxCount - list.length) / 2
      for (let i = 0; i < list.length; i++) rank[list[i]] = base + i
    }
    for (const d of orderedCols) syncColRank(d)
    const pairCross = (topCk, botCk, map) => {
      const a = map[topCk], b = map[botCk]
      if (!a?.length || !b?.length) return 0
      let c = 0
      for (const u of a) {
        const ru = rank[u.ck]
        for (const v of b) if (ru > rank[v.ck]) c++
      }
      return c
    }
    const swapReduce = d => {
      const list = order[d]
      if (list.length <= 1) return
      for (let iter = 0; iter < list.length; iter++) {
        let changed = false
        for (let i = 0; i < list.length - 1; i++) {
          const a = list[i], b = list[i + 1]
          const before = pairCross(a, b, cellParents) + pairCross(a, b, cellChildren)
          const after = pairCross(b, a, cellParents) + pairCross(b, a, cellChildren)
          if (after < before) {
            list[i] = b; list[i + 1] = a
            const tmp = rank[a]; rank[a] = rank[b]; rank[b] = tmp
            changed = true
          }
        }
        if (!changed) break
      }
    }
    const barySort = (d, map) => {
      const list = order[d]
      if (list.length <= 1) return
      const sc = {}
      for (const ck of list) {
        const nbs = map[ck]
        if (!nbs?.length) { sc[ck] = rank[ck]; continue }
        let sw = 0, s = 0
        for (const nb of nbs) { const w = nb.span === 1 ? 2 : 1; s += rank[nb.ck] * w; sw += w }
        sc[ck] = s / sw
      }
      list.sort((a, b) => (sc[a] - sc[b]) || (rank[a] - rank[b]))
      syncColRank(d)
      swapReduce(d)
    }
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 1; i < orderedCols.length; i++) barySort(orderedCols[i], cellParents)
      for (let i = orderedCols.length - 2; i >= 0; i--) barySort(orderedCols[i], cellChildren)
    }
    for (let i = 0; i < orderedCols.length; i++) swapReduce(orderedCols[i])
    for (let i = orderedCols.length - 1; i >= 0; i--) swapReduce(orderedCols[i])

    // ③ 按列内既定顺序分配整行网格, 并把稀疏列尽量向邻列父/子行对齐(保持单调不交叉)
    const rowOf = {}
    const maxRow = maxCount - 1
    for (const d of orderedCols) {
      const list = order[d], base = Math.round((maxCount - list.length) / 2)
      for (let i = 0; i < list.length; i++) rowOf[list[i]] = base + i
    }
    const alignCol = (d, pWeight) => {
      const list = order[d], n = list.length
      if (n >= maxCount) return
      const r = new Array(n)
      for (let i = 0; i < n; i++) {
        const ck = list[i], ps = cellParents[ck], cs = cellChildren[ck]
        const avg = arr => {
          if (!arr?.length) return null
          let sw = 0, s = 0
          for (const nb of arr) { const w = nb.span === 1 ? 2 : 1; s += rowOf[nb.ck] * w; sw += w }
          return s / sw
        }
        const pa = avg(ps), ca = avg(cs)
        let ideal = rowOf[ck]
        if (pa != null && ca != null) ideal = pa * pWeight + ca * (1 - pWeight)
        else if (pa != null) ideal = pa
        else if (ca != null) ideal = ca
        r[i] = Math.max(Math.round(ideal), i === 0 ? 0 : r[i - 1] + 1)
      }
      if (r[n - 1] > maxRow) {
        r[n - 1] = maxRow
        for (let i = n - 2; i >= 0; i--) r[i] = Math.min(r[i], r[i + 1] - 1)
      }
      if (r[0] < 0) {
        const shift = -r[0]
        for (let i = 0; i < n; i++) r[i] += shift
      }
      for (let i = 0; i < n; i++) rowOf[list[i]] = r[i]
    }
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < orderedCols.length; i++) alignCol(orderedCols[i], 0.7)
      for (let i = orderedCols.length - 2; i >= 0; i--) alignCol(orderedCols[i], 0.3)
    }

    // ④ 跨视觉列边避障路由: 若跨列边在中间视觉列存在落于起止行包络内的盒子, 为其分配无遮挡的行间通道(gap),
    //    并按该通道内同时重叠的轨道数动态撑开行距(无遮挡的普通图行距保持不变)。
    const vcRows = {}
    for (const d of orderedCols) {
      const v = visCol[d]
      if (!vcRows[v]) vcRows[v] = new Set()
      for (const ck of colCells[d]) vcRows[v].add(rowOf[ck])
    }
    const shortEdges = []
    const longEdgeItems = []
    for (const [k, wt] of edgeW) {
      const m = edgeMeta.get(k)
      const ru = rowOf[m.au + ':' + m.du], rv = rowOf[m.av + ':' + m.dv]
      if (ru == null || rv == null) continue
      const vcU = visCol[m.du], vcV = visCol[m.dv]
      if (vcU - vcV <= 1) {
        shortEdges.push({ vcV, ru, rv })
      } else {
        const loR = Math.min(ru, rv), hiR = Math.max(ru, rv)
        let obstructed = false
        for (let v = vcV + 1; v < vcU; v++) {
          const rs = vcRows[v]
          if (!rs) continue
          for (const r of rs) { if (r >= loR && r <= hiR) { obstructed = true; break } }
          if (obstructed) break
        }
        if (obstructed) longEdgeItems.push({ k, m, ru, rv, vcU, vcV })
      }
    }
    const gapLanes = Array.from({ length: maxRow + 2 }, () => [])
    const edgeLane = new Map()
    // 短跨度优先选槽, 减少长边挤占近邻通道
    longEdgeItems.sort((a, b) => ((a.vcU - a.vcV) - (b.vcU - b.vcV)) || (a.vcV - b.vcV) || ((a.ru + a.rv) - (b.ru + b.rv)))
    for (const it of longEdgeItems) {
      const midRow = (it.ru + it.rv) / 2
      let bestG = 0, bestScore = Infinity
      for (let gIdx = 0; gIdx <= maxRow + 1; gIdx++) {
        const dist = Math.abs((gIdx - 0.5) - midRow)
        let cross = 0
        for (const se of shortEdges) {
          if (se.vcV >= it.vcV && se.vcV < it.vcU) {
            const sLo = Math.min(se.ru, se.rv), sHi = Math.max(se.ru, se.rv)
            if (sLo < gIdx && gIdx <= sHi) cross++
          }
        }
        let overlap = 0
        for (const other of gapLanes[gIdx]) {
          if (other.vcV < it.vcU && it.vcV < other.vcU) overlap++
        }
        // 优先距离起止行最近, 其次少与 1 跳边交叉, 再次少与同通道其它跨列边重叠
        const score = dist * 10 + cross * 3 + overlap * 1.5
        if (score < bestScore) { bestScore = score; bestG = gIdx }
      }
      gapLanes[bestG].push(it)
      edgeLane.set(it.k, { g: bestG, track: 0, total: 1 })
    }
    // 通道内轨道分配(区间着色): 按起止平均行升序排列, 偏上的边走上轨、偏下的走下轨, 避免通道内互交
    const gapTracks = new Array(maxRow + 2).fill(0)
    for (let gIdx = 0; gIdx <= maxRow + 1; gIdx++) {
      const list = gapLanes[gIdx]
      if (!list.length) continue
      list.sort((a, b) => ((a.ru + a.rv) - (b.ru + b.rv)) || (a.vcV - b.vcV) || (a.vcU - b.vcU))
      const trackEnds = []
      for (const it of list) {
        let t = trackEnds.findIndex(endVc => endVc <= it.vcV)
        if (t === -1) { t = trackEnds.length; trackEnds.push(it.vcU) }
        else trackEnds[t] = it.vcU
        edgeLane.get(it.k).track = t
      }
      gapTracks[gIdx] = trackEnds.length
      for (const it of list) edgeLane.get(it.k).total = trackEnds.length
    }
    // 按通道轨道数动态计算每行顶部坐标与各通道纵坐标
    const LANE_STEP = 19, LANE_PAD = 26
    const gapH = gapTracks.map((n, gIdx) => {
      if (n === 0) return (gIdx === 0 || gIdx === maxRow + 1) ? ROWG / 2 : ROWG
      return Math.max(ROWG, LANE_PAD + (n - 1) * LANE_STEP)
    })
    const gapTop = new Array(maxRow + 2)
    const rowTop = new Array(maxRow + 1)
    let curY = HEAD
    for (let r = 0; r <= maxRow; r++) {
      gapTop[r] = curY
      curY += gapH[r]
      rowTop[r] = curY
      curY += NH
    }
    gapTop[maxRow + 1] = curY
    curY += gapH[maxRow + 1]
    const cellY = {}
    for (const ck of allCells) cellY[ck] = rowTop[rowOf[ck]] + NH / 2
    let W = maxVC * colP + NW + 2 * pad, H = curY + ROWG / 2
    // ── 框: 每个 (asn, 距离) 各画一个单列框。同一 AS 的各列因共享一行(Y[asn]) 而天然落在同一行。 ──
    const LOGO_W = 16, LOGO_GAP = 5, BOX_PAD = 8
    const MAX_LOGO_TEXT_W = NW - BOX_PAD * 2 - LOGO_W - LOGO_GAP
    // 先算各 ASN 的 logo/文案宽度并按列汇总最大宽, 让同一列所有带 logo 节点左右两端对齐且整组居中
    const asnInfo = new Map()
    const colMaxTw = {}
    for (const asn of asns) {
      const origin = originSet.has(asn), t1 = isTier1(asn, v6), name = asnName(asn)
      const logo = asnLogo(asn)
      const label = fitText(name, logo ? MAX_LOGO_TEXT_W : (NW - BOX_PAD * 2), '10px system-ui, sans-serif')
      let tw = 0
      if (logo) {
        const w1 = textW('AS' + asn, '700 11px ui-monospace, monospace')
        const w2 = label ? textW(label, '10px system-ui, sans-serif') : 0
        tw = Math.min(MAX_LOGO_TEXT_W, Math.max(w1, w2))
        for (const d of cellD.get(asn)) colMaxTw[d] = Math.max(colMaxTw[d] || 0, tw)
      }
      asnInfo.set(asn, { origin, t1, name, label, logo, tw })
    }
    const minorTipOf = (cov) => {
      if (!isPolicy || !policyTotal || !cov) return ''
      const pct = (cov * 100 / policyTotal).toFixed(cov * 100 / policyTotal < 1 ? 1 : 0)
      return t('pol_minor_tip').replace('{c}', cov).replace('{n}', policyTotal).replace('{pct}', pct)
    }
    const boxes = []
    for (const asn of asns) {
      const info = asnInfo.get(asn)
      for (const d of cellD.get(asn)) {
        const ck = asn + ':' + d, y = cellY[ck]
        let lx = 0, tx = 0
        if (info.logo) {
          // 同一列共享最大内容宽并整体居中: logo 齐左纵线, 两行文字紧贴 logo 右侧左对齐
          const groupW = LOGO_W + LOGO_GAP + (colMaxTw[d] || info.tw)
          lx = -groupW / 2
          tx = lx + LOGO_W + LOGO_GAP
        }
        const minor = isPolicy && !cellCore.has(ck)
        boxes.push({ asn, ck, x: cx(d), y, ...info, lx, tx, minor, minorTip: minor ? minorTipOf(cellCov.get(ck)) : '' })
      }
    }
    // ── 边: 接在格子两侧(上游出左侧、下游进右侧)。多边同侧出口按走向分散端口; 跨列受阻边走行间水平通道绕行。 ──
    const edgeItems = []
    const outPorts = new Map(), inPorts = new Map()
    for (const [k, wt] of edgeW) {
      const m = edgeMeta.get(k), yu = cellY[m.au + ':' + m.du], yv = cellY[m.av + ':' + m.dv]
      if (yu == null || yv == null) continue
      const lane = edgeLane.get(k)
      const yLane = lane ? gapTop[lane.g] + (gapH[lane.g] - (lane.total - 1) * LANE_STEP) / 2 + lane.track * LANE_STEP : null
      const item = { k, wt, m, yu, yv, yLane, inOff: 0, outOff: 0 }
      edgeItems.push(item)
      const vk = m.av + ':' + m.dv, uk = m.au + ':' + m.du
      if (!outPorts.has(vk)) outPorts.set(vk, [])
      outPorts.get(vk).push(item)
      if (!inPorts.has(uk)) inPorts.set(uk, [])
      inPorts.get(uk).push(item)
    }
    const spreadPorts = (map, sortFn, field) => {
      for (const list of map.values()) {
        const n = list.length
        if (n <= 1) continue
        list.sort(sortFn)
        const span = Math.min(20, (n - 1) * 6)
        for (let i = 0; i < n; i++) list[i][field] = -span / 2 + (span * i) / (n - 1)
      }
    }
    spreadPorts(outPorts, (a, b) => ((a.yLane ?? a.yu) - (b.yLane ?? b.yu)) || (a.yu - b.yu) || (a.m.au - b.m.au), 'outOff')
    spreadPorts(inPorts, (a, b) => ((a.yLane ?? a.yv) - (b.yLane ?? b.yv)) || (a.yv - b.yv) || (a.m.av - b.m.av), 'inOff')
    const edges = []
    const repByGap = new Map()
    for (const it of edgeItems) {
      const { k, wt, m, yu, yv, yLane, inOff, outOff } = it
      const sw = Math.min(4.5, 1 + Math.log2(wt + 1) / 2)
      const x1 = cx(m.du) - NW / 2, x2 = cx(m.dv) + NW / 2
      const y1 = yu + inOff, y2 = yv + outOff
      const cls = mainEdges.has(k) ? 'gmain' : 'gedge'
      let e
      if (yLane != null) {
        // 3 段平滑绕行: 上游左边缘 → 末中间列右侧 → 水平通道穿过中间列 → 首中间列左侧 → 下游右边缘
        const vcU = visCol[m.du], vcV = visCol[m.dv]
        const xR = pad + (vcU - 1) * colP + NW
        const xL = pad + (vcV + 1) * colP
        const mxR = ((x1 + xR) / 2).toFixed(1), mxL = ((xL + x2) / 2).toFixed(1)
        const d = `M${x1.toFixed(1)},${y1.toFixed(1)} C${mxR},${y1.toFixed(1)} ${mxR},${yLane.toFixed(1)} ${xR.toFixed(1)},${yLane.toFixed(1)} L${xL.toFixed(1)},${yLane.toFixed(1)} C${mxL},${yLane.toFixed(1)} ${mxL},${y2.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`
        e = { d, cls, sw, mx: (xL + xR) / 2, my: yLane }
      } else {
        e = bezier(x1, y1, x2, y2, cls, sw)
        e.mx = (x1 + x2) / 2; e.my = (y1 + y2) / 2
      }
      e.key = k; e.pair = `${m.au}>${m.av}`; e.w = wt
      e.minor = isPolicy && !edgeCore.has(k)
      if (e.minor) { e.sw = Math.min(e.sw, 1.8); e.minorTip = minorTipOf(edgeCov.get(k)) }
      e.pre = m.span >= 2
      e.repLbl = m.span >= 2 ? `×${m.span}` : ''
      e.repW = e.repLbl ? Math.max(22, Math.ceil(textW(e.repLbl, '700 9.5px ui-monospace, monospace') + 10)) : 0
      if (e.repLbl && yLane == null) {
        if (!repByGap.has(m.dv)) repByGap.set(m.dv, [])
        repByGap.get(m.dv).push(e)
      }
      edges.push(e)
    }
    // 未走通道的 ×N 药丸若在同一列间隙内纵向过近则轻微错开
    for (const list of repByGap.values()) {
      if (list.length <= 1) continue
      list.sort((a, b) => a.my - b.my)
      for (let i = 1; i < list.length; i++) {
        if (list[i].my - list[i - 1].my < 17) list[i].my = list[i - 1].my + 17
      }
    }
    edges.sort((p, q) => (p.cls === 'gmain' ? 1 : 0) - (q.cls === 'gmain' ? 1 : 0))   // 主路径后画 ⇒ 压在上层
    // RS labels occupy free space beside their first AS, outside the hop model.
    const endpoints = []
    for (const start of starts.values()) {
      const byIx = new Map()
      for (const r of start.sources) {
        let entry = byIx.get(r.ix)
        if (!entry) {
          const meta = ixMap.get(r.ix)
          const cc = meta?.cc || ''
          entry = { ix: r.ix, id: meta?.id || null, cc, nets: meta?.nets || 0, flag: cc ? flagSrc(cc) : '', details: [] }
          byIx.set(r.ix, entry)
        }
        entry.details.push(`AS${r.asn} · ${r.collector}`)
      }
      const items = [...byIx.values()]
        .sort((a, b) => (b.nets - a.nets) || a.ix.localeCompare(b.ix))
        .map(it => {
          const fw = it.flag ? (RS_FLAG_W + RS_FLAG_GAP) : 0
          const tw = textW(it.ix, '500 11px system-ui, sans-serif')
          return {
            ...it,
            tw,
            rowW: Math.ceil(fw + tw + 12),
            tip: `${it.ix} (${[...new Set(it.details)].join(', ')})`,
          }
        })
      const title = items.length > 1 ? `IX Route Servers (${items.length})` : 'IX Route Servers'
      const rsHeadW = RS_PX * 2 + textW(title, '600 11px monospace') + 6
      const maxRowW = items.reduce((mx, it) => Math.max(mx, it.rowW), 0)
      const prelimScroll = items.length > RS_MAX_ROWS
      const width = Math.min(RS_MAX_W, Math.ceil(Math.max(NW, rsHeadW, RS_PX * 2 + maxRowW + (prelimScroll ? 8 : 0))))
      const availTextW = Math.max(60, width - 20 - RS_FLAG_W - RS_FLAG_GAP - (prelimScroll ? 6 : 0))
      const contentH = items.reduce((sum, it) => {
        const lines = Math.max(1, Math.ceil(it.tw / availTextW))
        return sum + (lines > 1 ? 6 + lines * 14 : RS_ROW_H)
      }, 0)
      const scrollable = items.length > RS_MAX_ROWS || contentH > RS_MAX_H
      const listH = scrollable ? RS_MAX_H : Math.max(RS_ROW_H, contentH)
      const left = cx(start.d + 1) - NW / 2
      const right = left + width
      const x1 = cx(start.d) + NW / 2
      const height = RS_TOP + listH + RS_BOT
      const sck = start.asn + ':' + start.d
      const sy = cellY[sck]
      let y = Math.max(HEAD + height / 2, sy)
      const overlapsX = b => {
        const bl = b.left != null ? b.left : (b.x - NW / 2)
        const br = b.right != null ? b.right : (b.x + NW / 2)
        return bl < right + 8 && br > left - 8
      }
      const occupied = [...boxes, ...endpoints].filter(overlapsX).sort((a, b) => a.y - b.y)
      for (const b of occupied) {
        const gap = ((b.height || NH) + height) / 2 + ROWG
        if (Math.abs(y - b.y) < gap) y = b.y + gap
      }
      const line = bezier(x1, sy, left, y)
      endpoints.push({
        ...start, title, items, scrollable, listH,
        left, right, width, x: left + width / 2, y, height, line: line.d, x1, y1: sy,
      })
      W = Math.max(W, right + pad)
      H = Math.max(H, y + height / 2 + ROWG)
    }
    const hasMinor = isPolicy && edges.some(e => e.minor)
    return { W, H, edges, boxes, axis, nodeEdges, nodeCells, endpoints, hasMinor }
  }
  let g = $derived(compute(rec, enabled && feeds ? feeds : [], ixMeta, liveMode))
  // hover/focus 某节点 → 高亮"到这个 node 的所有可达线路", 并在每条边中点显示其 peer 权重。
  // 选中(点击)优先于 hover: 一旦选中, hover 不再改变高亮, 直到点空白处退出。
  let hovered = $state(null)
  let selected = $state(null)
  let active = $derived(selected != null ? selected : hovered)
  let hoverSet = $derived(active != null && g ? g.nodeEdges[active] : null)
  let hoverCells = $derived(active != null && g ? g.nodeCells[active] : null)
</script>

{#snippet rsSwitch()}
  <button class="rs-toggle" title={rsLabel} aria-label={rsLabel} aria-pressed={enabled} onclick={toggleRs}>
    <Fa icon={iNet} /> IX RS
  </button>
{/snippet}

{#if g}
  {#snippet edge(e, dim, hi)}
    {@const fl = liveFlash?.edges?.get(e.pair)}
    <g class:gdim={dim}>
      <path d={e.d} class={e.cls} class:gpre={e.pre && !e.minor} class:gminor={e.minor} class:ghi={hi} class:glive={!!fl}
        class:glive-ann={fl === 'announce' || fl === 'refresh'}
        class:glive-chg={fl === 'change'}
        class:glive-wd={fl === 'withdraw'}
        stroke-width={fl ? Math.max(e.sw, 2.8) : e.sw} fill="none">
        {#if e.minorTip}<title>{e.minorTip}</title>{/if}
      </path>
      {#if fl}
        <path d={e.d} class="glive-flow"
          class:glive-ann={fl === 'announce' || fl === 'refresh'}
          class:glive-chg={fl === 'change'}
          class:glive-wd={fl === 'withdraw'}
          stroke-width="2.2" fill="none" />
      {/if}
      {#if e.repLbl}
        <g class="gpretag" class:gprehi={hi || e.cls === 'gmain'}>
          <rect class="gprebg" x={e.mx - e.repW / 2} y={e.my - 7.5} width={e.repW} height="15" rx="7.5" />
          <text class="gprelbl" x={e.mx} y={e.my + 0.5}>{e.repLbl}</text>
        </g>
      {/if}
    </g>
  {/snippet}
  {#snippet node(b, dim, hot, clipId)}
    {@const nfl = liveFlash?.nodes?.get(b.asn)}
    <g class="gnode nav" class:origin={b.origin} class:tier1={b.t1} class:gminornode={b.minor} class:hilite={hot} class:armed={selected === b.ck} class:gdimnode={dim}
      class:live-ann={nfl === 'announce' || nfl === 'refresh'}
      class:live-chg={nfl === 'change'}
      class:live-wd={nfl === 'withdraw'}
      role="button" tabindex="0" aria-label="AS{b.asn}"
      onclick={(ev) => onNodeClick(ev, b)} onkeydown={(ev) => goKey(ev, b.asn)}
      onmouseenter={() => hovered = b.ck} onmouseleave={() => { if (hovered === b.ck) hovered = null }}
      onfocus={() => hovered = b.ck} onblur={() => { if (hovered === b.ck) hovered = null }}>
      {#if b.minorTip}<title>{b.minorTip}</title>{/if}
      <rect class="gbox" x={b.x - NW / 2} y={b.y - NH / 2} width={NW} height={NH} rx="5" />
      {#if b.logo}
        {@const ix = b.x + b.lx}
        {@const iy = b.y - 8}
        {@const tx = b.x + b.tx}
        {#if b.logo.lightBg || b.logo.darkBg}
          <rect class="glogo-bg" class:lbg={b.logo.lightBg} class:dbg={b.logo.darkBg} x={ix - 1} y={iy - 1} width="18" height="18" rx="3.5" />
        {/if}
        <image class="glogo" href={b.logo.src} x={ix} y={iy} width="16" height="16" preserveAspectRatio="xMidYMid meet" clip-path="url(#{clipId})" />
        <text x={tx} y={b.label ? b.y - 3 : b.y + 0.5} class="gas gleft">AS{b.asn}</text>
        {#if b.label}<text x={tx} y={b.y + 10} class="gnm gleft">{b.label}</text>{/if}
      {:else}
        <text x={b.x} y={b.label ? b.y - 3 : b.y + 0.5} class="gas">AS{b.asn}</text>
        {#if b.label}<text x={b.x} y={b.y + 10} class="gnm">{b.label}</text>{/if}
      {/if}
    </g>
  {/snippet}
  {#snippet board(sc, key)}
    {@const clipId = `glogo-clip-${key}`}
    <svg viewBox="0 0 {g.W} {g.H}" width={g.W * sc} height={g.H * sc} class="pathsvg" class:hovering={!!hoverSet}>
      <defs>
        <clipPath id={clipId} clipPathUnits="objectBoundingBox"><rect width="1" height="1" rx="0.18" ry="0.18" /></clipPath>
      </defs>
      <!-- 距离轴: 每列一条淡竖线 + 到 origin 的跳数标签 -->
      {#each g.axis as ax}
        <line class="gaxis" class:ggap={ax.gap} x1={ax.x} y1="18" x2={ax.x} y2={g.H} />
        <text class="gaxlbl" x={ax.x} y="12">{#if ax.tip}<title>{ax.tip}</title>{/if}{ax.label}</text>
      {/each}
      {#each g.endpoints as end}
        <g class:gdim={hoverSet && !hoverSet.has(end.key)}>
          <path d={end.line} class="rs-line" fill="none" />
          {#if end.repeats > 1}
            {@const rw = Math.max(22, Math.ceil(textW(`×${end.repeats}`, '700 9.5px ui-monospace, monospace') + 10))}
            <g class="gpretag">
              <rect class="gprebg" x={end.x1 + 20 - rw / 2} y={end.y1 - 15.5} width={rw} height="15" rx="7.5" />
              <text class="gprelbl" x={end.x1 + 20} y={end.y1 - 7.5}>×{end.repeats}</text>
            </g>
          {/if}
        </g>
      {/each}
      {#if hoverSet}
        <!-- hover 分层重绘: 虚化边/节点(底) → 高亮边(中) → 权重 → 路径节点 → 当前节点(顶), 防遮挡 -->
        {#each g.edges as e}{#if !hoverSet.has(e.key)}{@render edge(e, true, false)}{/if}{/each}
        {#each g.boxes as b}{#if !hoverCells?.has(b.ck)}{@render node(b, true, false, clipId)}{/if}{/each}
        {#each g.edges as e}{#if hoverSet.has(e.key)}{@render edge(e, false, true)}{/if}{/each}
        {#each g.boxes as b}{#if hoverCells?.has(b.ck) && active !== b.ck}{@render node(b, false, false, clipId)}{/if}{/each}
        {#each g.boxes as b}{#if active === b.ck}{@render node(b, false, true, clipId)}{/if}{/each}
      {:else}
        {#each g.edges as e}{@render edge(e, false, false)}{/each}
        {#each g.boxes as b}{@render node(b, false, false, clipId)}{/each}
      {/if}
      {#each g.endpoints as end}
        {@const top = end.y - end.height / 2}
        {@const label = end.items.map(r => r.tip).join(' / ')}
        <g class="rs-node" class:gdim={hoverSet && !hoverSet.has(end.key)}
           role="button" tabindex="0" aria-label={label} aria-pressed={selected === end.key}
           onmouseenter={() => hovered = end.key} onmouseleave={() => hovered = null}
           onfocus={() => hovered = end.key} onblur={() => hovered = null}
           onclick={e => { e.stopPropagation(); if (!justPanned) selected = selected === end.key ? null : end.key }}
           onkeydown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selected = selected === end.key ? null : end.key } }}>
          <title>{label}</title>
          <rect class="rs-box" x={end.left} y={top} width={end.width} height={end.height} rx="6" />
          <text class="rs-title" x={end.x} y={top + 15}>{end.title}</text>
          <line class="rs-sep" x1={end.left + 8} y1={top + 22} x2={end.right - 8} y2={top + 22} />
          <foreignObject data-rs-key={end.key} x={end.left + 2} y={top + RS_TOP} width={end.width - 4} height={end.listH}>
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div xmlns="http://www.w3.org/1999/xhtml" class="rs-list" class:scroll={end.scrollable}
                 onwheel={e => { if (end.scrollable) e.stopPropagation() }}
                 onpointerdown={e => { if (end.scrollable) e.stopPropagation() }}>
              {#each end.items as r}
                {#if r.id}
                  <button type="button" class="rs-item link" title={r.tip}
                          onclick={e => openIx(e, r.id)}>
                    {#if r.flag}<img class="rs-flag" src={r.flag} alt="" />{/if}
                    <span class="rs-ix">{r.ix}</span>
                  </button>
                {:else}
                  <div class="rs-item" title={r.tip}>
                    {#if r.flag}<img class="rs-flag" src={r.flag} alt="" />{/if}
                    <span class="rs-ix">{r.ix}</span>
                  </div>
                {/if}
              {/each}
            </div>
          </foreignObject>
        </g>
      {/each}
    </svg>
  {/snippet}

  <div class="graphbox">
    {#if hasRs}{@render rsSwitch()}{/if}
    <button class="gfsbtn" onclick={openFull} aria-label="全屏查看" title="全屏查看">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </button>
    <!-- svelte-ignore a11y_no_static_element_interactions a11y_click_events_have_key_events -->
    <div class="graphwrap" class:grabbing={!!pan} onclick={onBgClick}
         onpointerdown={onPanDown} onpointermove={onPanMove} onpointerup={onPanUp} onpointercancel={onPanUp}>
      {@render board(1, 'in')}
    </div>
    {#if g.hasMinor}
      <div class="glegend">
        <span class="glitem"><i class="gl-core"></i>{t('pol_legend_core')}</span>
        <span class="glitem"><i class="gl-minor"></i>{t('pol_legend_minor')}</span>
      </div>
    {/if}
  </div>

  {#if full}
    <!-- svelte-ignore a11y_no_static_element_interactions a11y_no_noninteractive_tabindex -->
    <div class="gfull" role="dialog" aria-modal="true" tabindex="-1" use:portal>
      <!-- 整个全屏遮罩都是 滚动/缩放/拖拽 区域(不再局限于图那块小卡片) -->
      <!-- svelte-ignore a11y_no_static_element_interactions a11y_click_events_have_key_events -->
      <div class="gscroll" bind:this={fwrap} class:grabbing={dragging} onclick={onBgClick}
           onpointerdown={mDown} onpointermove={mMove} onpointerup={mUp} onpointercancel={mUp} onwheel={onWheel}>
        <div class="gcenter">{@render board(zoom, 'fs')}</div>
      </div>
      <div class="gctrls">
        {#if hasRs}{@render rsSwitch()}{/if}
        <button class="gbtn ic" onclick={() => zoomBtn(1 / 1.25)} aria-label="缩小" title="缩小"><Fa icon={iZoomOut} /></button>
        <button class="gbtn pct" onclick={resetZoom} aria-label="重置为 1:1" title="重置为 1:1">{Math.round(zoom * 100)}%</button>
        <button class="gbtn ic" onclick={() => zoomBtn(1.25)} aria-label="放大" title="放大"><Fa icon={iZoomIn} /></button>
        <span class="gdiv"></span>
        <button class="gbtn" class:ok={copyState === 'ok'} class:fail={copyState === 'fail'} onclick={copyPng}
          aria-label="复制图片到剪贴板" title="复制图片到剪贴板(白底, 需 HTTPS 或 localhost)">
          <Fa icon={copyState === 'ok' ? iCheck : copyState === 'fail' ? iClose : iCopy} />
          <span>{copyState === 'ok' ? '已复制' : copyState === 'fail' ? '失败' : '复制'}</span>
        </button>
        <button class="gbtn" onclick={exportSvg} aria-label="下载 SVG 矢量图" title="下载 SVG · 矢量"><Fa icon={iDownload} /><span>SVG</span></button>
        <button class="gbtn" onclick={() => exportPng(true)} aria-label="下载 PNG(白底)" title="下载 PNG · 白底"><Fa icon={iDownload} /><span>PNG</span></button>
        <span class="gdiv"></span>
        <button class="gbtn ic close" onclick={closeFull} aria-label="关闭" title="关闭 (Esc)"><Fa icon={iClose} /></button>
      </div>
    </div>
  {/if}
{:else if hasRs}
  <div class="graphbox empty">
    {@render rsSwitch()}
    {zh ? '未观测到 Tier-1 路径' : 'No Tier-1 paths observed'}
  </div>
{/if}

<style>
  .rs-toggle { display:inline-flex; gap:5px; align-items:center; height:28px; padding:0 8px; cursor:pointer; color:var(--muted); font:600 11px var(--mono); background:var(--bg); border:1px solid var(--line); border-radius:6px; }
  .graphbox > .rs-toggle { position:absolute; top:8px; right:42px; z-index:3; }
  .rs-toggle:hover, .rs-toggle[aria-pressed=true] { color:var(--accent); border-color:currentColor; }
  .rs-toggle[aria-pressed=true] { background:color-mix(in srgb,var(--accent) 12%,var(--bg)); }
  .graphbox.empty { color:var(--muted); font:12px/1.5 var(--sans); padding:12px 112px 12px 10px; }
  .empty > .rs-toggle { right:8px; }
  .rs-line, .rs-node .rs-box { stroke:color-mix(in srgb, #9665ef 80%, var(--fg)); stroke-dasharray:4 3; stroke-width:1.5; }
  .rs-node { cursor:pointer; }
  .rs-node .rs-box { fill:color-mix(in srgb, #9665ef 12%, var(--panel)); }
  .rs-node .rs-title { fill:color-mix(in srgb, #9665ef 55%, var(--fg)); font:600 11px var(--mono); text-anchor:middle; }
  .rs-node .rs-sep { stroke:color-mix(in srgb, #9665ef 28%, var(--line)); stroke-width:1; }
  .rs-list { width:100%; height:100%; box-sizing:border-box; padding:0 4px; overflow:hidden; display:flex; flex-direction:column; }
  .rs-list.scroll { overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; scrollbar-color:color-mix(in srgb, #9665ef 45%, var(--muted)) transparent; }
  .rs-list.scroll::-webkit-scrollbar { width:4px; }
  .rs-list.scroll::-webkit-scrollbar-thumb { background:color-mix(in srgb, #9665ef 45%, var(--muted)); border-radius:4px; }
  .rs-list.scroll::-webkit-scrollbar-track { background:transparent; }
  .rs-item {
    display:flex; align-items:flex-start; gap:6px; width:100%; min-height:22px; flex:0 0 auto;
    box-sizing:border-box; padding:3px 4px; border:0; border-radius:4px; background:transparent;
    color:var(--fg); font:500 11px/1.28 var(--sans); text-align:left; min-width:0;
  }
  .rs-item.link { cursor:pointer; }
  .rs-item.link:hover, .rs-item.link:focus-visible { background:color-mix(in srgb, #9665ef 18%, transparent); color:var(--accent); outline:none; }
  .rs-item.link:hover .rs-ix, .rs-item.link:focus-visible .rs-ix { text-decoration:underline; }
  .rs-flag { width:14px; height:10.5px; flex:0 0 14px; margin-top:2px; border-radius:1.5px; object-fit:cover; box-shadow:0 0 0 1px color-mix(in srgb, var(--fg) 22%, transparent); }
  .rs-ix { white-space:normal; overflow-wrap:anywhere; min-width:0; }
  .rs-node:hover .rs-box, .rs-node[aria-pressed=true] .rs-box { stroke-width:2.5; }
  .graphbox:has(> .rs-toggle) .graphwrap { padding-top:34px; }

  /* 内嵌图容器: 相对定位, 右上角浮一个全屏按钮 */
  .graphbox { position: relative; }
  .gfsbtn { position: absolute; top: 8px; right: 8px; z-index: 3; display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; padding: 0; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--muted); cursor: pointer; }
  .gfsbtn:hover { color: var(--accent); border-color: var(--accent); }
  .graphwrap { overflow: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--alt); padding: 6px; cursor: grab; }
  .graphwrap.grabbing { cursor: grabbing; user-select: none; }
  /* svg 出图按 width/height 属性的真实像素, flex 容器里也绝不收缩 ⇒ 始终 1:1 等比 */
  .pathsvg { display: block; max-width: none; flex: 0 0 auto; }
  /* ── 全屏模态 ── */
  .gfull { position: fixed; inset: 0; z-index: 1000;
    background: color-mix(in srgb, var(--bg) 82%, transparent); backdrop-filter: blur(10px); }
  /* 滚动/缩放/拖拽区 = 整个全屏遮罩; 触摸全交给自定义逻辑(单指拖/双指缩), 不跟原生滚动打架 */
  .gscroll { position: absolute; inset: 0; overflow: auto; touch-action: none; cursor: grab; }
  .gscroll.grabbing { cursor: grabbing; user-select: none; }
  /* gcenter 至少铺满视口并居中 svg; 放大到比视口大时用 safe 居中 ⇒ 可滚动/拖到任意边缘不裁切 */
  .gcenter { min-width: 100%; min-height: 100%; display: flex; align-items: safe center; justify-content: safe center; box-sizing: border-box; padding: 24px; }
  /* 控制条: 钉在遮罩右上角(滚动区之外, 不随内容滚动)。磨砂分段工具条, 缩放/导出/关闭三组。 */
  .gctrls { position: absolute; top: 18px; right: 20px; z-index: 1001; display: flex; align-items: center; gap: 6px;
    padding: 5px; border: 1px solid color-mix(in srgb, var(--line) 80%, transparent); border-radius: 13px;
    background: color-mix(in srgb, var(--panel) 88%, transparent);
    backdrop-filter: blur(10px) saturate(1.4);
    box-shadow: 0 10px 30px -12px rgba(0, 0, 0, .55), inset 0 1px 0 color-mix(in srgb, #fff 7%, transparent);
    max-width: calc(100vw - 32px); flex-wrap: wrap; }
  /* 分组靠细分隔线, 按钮本身无底色 */
  .gdiv { width: 1px; height: 18px; background: color-mix(in srgb, var(--line) 90%, transparent); margin: 0 3px; }
  .gbtn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 9px; border: 0; border-radius: 7px;
    background: none; color: var(--muted); font: 600 11.5px var(--sans); letter-spacing: .02em; line-height: 1;
    cursor: pointer; transition: color .12s; }
  .gbtn :global(svg) { width: 13px; height: 13px; flex: 0 0 auto; }
  .gbtn.ic { width: 28px; padding: 0; justify-content: center; }
  .gbtn.pct { min-width: 46px; justify-content: center; color: var(--fg); font-weight: 700; font-variant-numeric: tabular-nums; }
  .gbtn:hover { color: var(--accent); }
  .gbtn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .gbtn.ok { color: var(--signal); }
  .gbtn.fail { color: #e5484d; }
  .gbtn.close:hover { color: #e5484d; }
  /* 手机: 收起文字标签, 纯图标; 倍率仍显示 */
  @media (max-width: 640px) {
    .gctrls { top: 10px; right: 10px; }
    .gbtn span { display: none; }
    .gbtn { padding: 0; width: 30px; justify-content: center; }
    .gbtn.pct { width: auto; padding: 0 6px; }
  }
  :global(.gedge) { stroke: var(--muted); opacity: .4; fill: none; }
  :global(.gmain) { stroke: var(--accent); opacity: .85; }
  /* prepend 折叠后的上游边: 虚线 + 居中带底色 ×N 药丸标签 */
  :global(.gpre) { stroke-dasharray: 5 4; }
  /* 策略聚合图中的少数前缀增量路径: 浅色细点线 + 仅增量到达的节点浅色虚框(与 prepend 长虚线视觉区隔) */
  :global(.gminor) { stroke: var(--muted); stroke-dasharray: 2 3.5; stroke-linecap: round; opacity: .34; }
  :global(.gminor.ghi) { stroke: var(--accent); opacity: .78; }
  .gnode.gminornode { opacity: .62; }
  .gnode.gminornode rect.gbox { stroke-dasharray: 3 2.5; stroke-width: 1.2; }
  .gnode.gminornode.hilite, .gnode.gminornode:hover { opacity: 1; }
  .glegend { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; margin-top: 6px; padding: 0 2px; font-size: 11px; color: var(--muted); }
  .glitem { display: inline-flex; align-items: center; gap: 6px; }
  .gl-core { display: inline-block; width: 18px; height: 0; border-top: 2px solid var(--accent); }
  .gl-minor { display: inline-block; width: 18px; height: 0; border-top: 2px dotted var(--muted); opacity: .65; }
  .gprebg { fill: var(--bg); stroke: color-mix(in srgb, var(--muted) 55%, var(--line)); stroke-width: 1; }
  .gprelbl { font: 700 9.5px var(--mono); fill: var(--muted); text-anchor: middle; dominant-baseline: middle; }
  .gpretag.gprehi .gprebg { stroke: var(--accent); }
  .gpretag.gprehi .gprelbl { fill: var(--accent); }
  /* hover 高亮: 命中的可达线路加粗加深, 其余淡出 */
  :global(.ghi) { stroke: var(--accent); opacity: .95; }
  :global(.gdim) { opacity: .08; }
  /* hover 时路径外的节点整体虚化 */
  .gnode.gdimnode { opacity: .12; }
  /* 距离轴 */
  .gaxis { stroke: var(--line); stroke-width: 1; opacity: .5; }
  .gaxis.ggap { stroke-dasharray: 3 3; opacity: .4; }
  .gaxlbl { font: 10px var(--mono); fill: var(--muted); text-anchor: middle; }
  /* 统一着色: 非 Tier-1 一律中性色, 仅 Tier-1(下方覆盖)与 origin 上色 */
  .gnode rect.gbox { fill: var(--bg); stroke: var(--muted); stroke-width: 1.4; }
  .glogo-bg { stroke: none; fill: transparent; }
  .glogo-bg.lbg { fill: var(--logo-lbg); }
  .glogo-bg.dbg { fill: var(--logo-dbg); }
  .gnode.nav { cursor: pointer; }
  .gnode.nav:hover rect.gbox { stroke: var(--accent); stroke-width: 2.2; }
  .gnode.nav:focus { outline: none; }
  .gnode.nav:focus-visible { outline: none; }
  .gnode.nav:focus-visible rect.gbox { stroke: var(--accent); stroke-width: 2.6; }
  .gnode :global(.gas) { font: 700 11px var(--mono); fill: var(--fg); text-anchor: middle; dominant-baseline: middle; }
  .gnode :global(.gnm) { font: 10px var(--sans); fill: var(--muted); text-anchor: middle; }
  .gnode :global(.gleft) { text-anchor: start; }
  .gnode.tier1 rect.gbox { stroke: var(--signal); stroke-width: 2.6; }
  .gnode.tier1 :global(.gas) { fill: var(--signal); }
  .gnode.origin rect.gbox { fill: color-mix(in srgb, var(--accent) 14%, var(--bg)); stroke: var(--accent); stroke-width: 2; }
  .gnode.hilite rect.gbox { stroke: var(--accent); stroke-width: 2.6; }
  /* armed = 已选中, 再点一次即跳转: 实心强调 + 虚线描边提示"待跳转" */
  .gnode.armed rect.gbox { fill: color-mix(in srgb, var(--accent) 22%, var(--bg)); stroke: var(--accent); stroke-width: 3; stroke-dasharray: 4 3; }
  /* ── RIS Live 实时抖动脉冲高亮 ── */
  :global(.glive) { opacity: .95; transition: stroke .25s ease, opacity .35s ease; }
  :global(.glive.glive-ann) { stroke: #10b981; filter: drop-shadow(0 0 4px rgba(16, 185, 129, .5)); }
  :global(.glive.glive-chg) { stroke: #f59e0b; filter: drop-shadow(0 0 4px rgba(245, 158, 11, .55)); }
  :global(.glive.glive-wd) { stroke: #ef4444; filter: drop-shadow(0 0 4px rgba(239, 68, 68, .55)); }
  :global(.glive-flow) {
    stroke-dasharray: 6 10; stroke-linecap: round; opacity: .92; pointer-events: none;
    animation: liveFlowDash 1.1s linear infinite;
  }
  :global(.glive-flow.glive-ann) { stroke: #6ee7b7; }
  :global(.glive-flow.glive-chg) { stroke: #fde68a; }
  :global(.glive-flow.glive-wd) { stroke: #fca5a5; }
  @keyframes liveFlowDash {
    from { stroke-dashoffset: 32; }
    to { stroke-dashoffset: 0; }
  }
  .gnode.live-ann rect.gbox { stroke: #10b981; stroke-width: 2.5; animation: liveBoxPulse 1.4s ease-out; }
  .gnode.live-chg rect.gbox { stroke: #f59e0b; stroke-width: 2.5; animation: liveBoxPulse 1.4s ease-out; }
  .gnode.live-wd rect.gbox { stroke: #ef4444; stroke-width: 2.5; animation: liveBoxPulse 1.4s ease-out; }
  @keyframes liveBoxPulse {
    0% { filter: drop-shadow(0 0 0 rgba(45, 212, 191, 0)); }
    25% { filter: drop-shadow(0 0 8px color-mix(in srgb, var(--accent) 65%, transparent)); }
    100% { filter: drop-shadow(0 0 0 rgba(45, 212, 191, 0)); }
  }
  @media (prefers-reduced-motion: reduce) {
    :global(.glive-flow) { animation: none; }
    .gnode.live-ann rect.gbox, .gnode.live-chg rect.gbox, .gnode.live-wd rect.gbox { animation: none; }
  }
</style>
