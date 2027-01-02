// 实时 BGP 路由引擎: RIPEstat Looking Glass (当前全网 RIPE RIS 快照) + RIPE RIS Live WebSocket (实时 UPDATE/WITHDRAW 抖动流)。
// 纯前端直连官方公开端点, 零后端依赖; 与 PathGraph / DetailBody 的数据结构完全对齐。
import { int2ip, ip2range, ip6Range, bigToIp6 } from './ip.js'
import { rdapIp } from './rdap.js'

const LG_URL = 'https://stat.ripe.net/data/looking-glass/data.json'
const RIS_LIVE_WS = 'wss://ris-live.ripe.net/v1/ws/?client=peeras-web'

const CACHE_TTL_MS = 30_000
const CACHE_MAX = 64
const FLASH_MS = 2800
const BATCH_MS = 250
const MAX_EVENTS = 48
const MAX_RECONNECT = 3
const RDAP_PROBE_WAIT_MS = 800

const _lgCache = new Map()   // resource -> { ts, data }

// ── AS_PATH 解析与清洗 ──
// 兼容字符串("15692 13335" / "1299 {100,200}")与 RIS Live 数组([6762, 8346, [100,200]])。
// 返回 { asnsRaw, asns }：asnsRaw 保留 prepend, asns 折叠相邻重复。
export function parseAsPath(input) {
  const raw = []
  const pushNum = v => {
    const n = typeof v === 'number' ? v : Number(v)
    if (Number.isInteger(n) && n > 0 && n <= 4294967295) raw.push(n)
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item)) {
        // AS_SET: 取首个合法 ASN 维持路径连续性
        for (const sub of item) {
          const n = Number(sub)
          if (Number.isInteger(n) && n > 0) { raw.push(n); break }
        }
      } else {
        pushNum(item)
      }
    }
  } else if (typeof input === 'string') {
    for (const tok of input.trim().split(/\s+/)) {
      if (!tok) continue
      if (tok.startsWith('{') || tok.startsWith('[')) {
        const m = tok.match(/\d+/)
        if (m) pushNum(m[0])
      } else {
        pushNum(tok)
      }
    }
  }
  const clean = []
  for (const a of raw) {
    if (!clean.length || clean[clean.length - 1] !== a) clean.push(a)
  }
  return { asnsRaw: raw, asns: clean }
}

const normRrc = s => String(s || '').split('.')[0].toUpperCase()
const normPrefix = s => String(s || '').trim().toLowerCase()
const prefixLen = p => {
  const i = String(p || '').indexOf('/')
  return i >= 0 ? Number(p.slice(i + 1)) || 0 : 0
}
const sameArr = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i])

// 路径邻接边集合("au>av", 上游 -> 下游), 供 PathGraph 实时脉冲高亮。
function pathEdgePairs(asns) {
  const out = []
  for (let i = 0; i < asns.length - 1; i++) {
    if (asns[i] !== asns[i + 1]) out.push(`${asns[i]}>${asns[i + 1]}`)
  }
  return out
}

// ── 聚合 peerMap -> PathGraph / DetailBody 兼容结构 ──
export function aggregatePeers(peerMap, prefix) {
  const byPath = new Map()
  const byOrigin = new Map()
  const rrcs = new Set()

  for (const entry of peerMap.values()) {
    if (!entry.asns.length) continue
    rrcs.add(entry.rrc)
    const pk = entry.asnsRaw.join(' ')
    let g = byPath.get(pk)
    if (!g) {
      g = {
        asns: entry.asns,
        asnsRaw: entry.asnsRaw,
        peers: 0,
        is_best: false,
        rrcs: new Set(),
        lastUpdated: entry.lastUpdated || '',
      }
      byPath.set(pk, g)
    }
    g.peers++
    g.rrcs.add(entry.rrc)
    if (entry.lastUpdated && entry.lastUpdated > g.lastUpdated) g.lastUpdated = entry.lastUpdated

    const orig = entry.origin
    if (orig) byOrigin.set(orig, (byOrigin.get(orig) || 0) + 1)
  }

  const paths = [...byPath.values()]
    .sort((a, b) => (b.peers - a.peers) || (a.asns.length - b.asns.length) || (a.asnsRaw.length - b.asnsRaw.length))
    .map((g, i) => ({
      asns: g.asns,
      asnsRaw: g.asnsRaw,
      peers: g.peers,
      is_best: i === 0,
      rrcCount: g.rrcs.size,
      lastUpdated: g.lastUpdated,
    }))

  const origins = [...byOrigin.entries()]
    .map(([asn, peers]) => ({ asn, peers }))
    .sort((a, b) => (b.peers - a.peers) || (a.asn - b.asn))

  return {
    prefix,
    paths,
    n_paths: peerMap.size,
    rrc_count: rrcs.size,
    origin_asn: origins[0]?.asn || null,
    origins,
    n_origins: origins.length,
  }
}

// ── 裸 IP 兜底探测(绕过 RIPEstat IP→前缀 8h 批处理索引滞后) ──
// RIPEstat Looking Glass 对裸 IP 会先查 8h 批处理的 IP→前缀索引; 若某前缀刚宣告/久停重播,
// 查裸 IP 会返回空, 但直接查精确 CIDR 前缀能立刻命中各 RRC 实时 RIB。
function isGlobalUnicast(addr, v6) {
  if (v6) {
    if ((addr >> 125n) !== 1n) return false           // 仅 2000::/3 为公网单播
    if ((addr >> 96n) === 0x20010db8n) return false   // 排除 2001:db8::/32 文档段
    return true
  }
  const a = (addr >>> 24) & 255
  const b = (addr >>> 16) & 255
  const c = (addr >>> 8) & 255
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}

// 仅对裸 IP 或超过 DFZ 最长掩码的主机/超细分 CIDR(v4 > /24, v6 > /48)启用兜底探测;
// 明确的公网可路由前缀(v4 <= /24, v6 <= /48)若为空即代表该前缀当前确实未宣告, 不静默替换成母段。
function parseFallbackTarget(resource) {
  const s = String(resource || '').trim()
  const v6 = s.includes(':')
  const r = v6 ? ip6Range(s) : ip2range(s)
  if (!r) return null
  const maxRoutable = v6 ? 48 : 24
  if (r.isCidr && r.plen <= maxRoutable) return null
  if (!isGlobalUnicast(r.start, v6)) return null
  return { ip: s.split('/')[0], v6, addr: r.start }
}

function cidrForLen(addr, v6, plen) {
  if (v6) {
    const host = 128n - BigInt(plen)
    const net = (addr >> host) << host
    return `${bigToIp6(net)}/${plen}`
  }
  const size = Math.pow(2, 32 - plen)
  const net = addr - (addr % size)
  return `${int2ip(net)}/${plen}`
}

function extractRdapCidrs(rdap, { addr, v6 }) {
  const raw = rdap?.raw?.cidr0_cidrs
  if (!Array.isArray(raw)) return []
  const minLen = v6 ? 19 : 8
  const maxLen = v6 ? 48 : 24
  const out = []
  for (const c of raw) {
    const pfx = v6 ? c?.v6prefix : c?.v4prefix
    const len = Number(c?.length)
    if (!pfx || !Number.isInteger(len) || len < minLen || len > maxLen) continue
    const r = v6 ? ip6Range(`${pfx}/${len}`) : ip2range(`${pfx}/${len}`)
    if (!r || addr < r.start || addr > r.end) continue
    out.push(cidrForLen(addr, v6, len))
  }
  return out
}

function pickBestProbe(hits) {
  hits.sort((a, b) => {
    const ap = a.peerMap.size, bp = b.peerMap.size
    const dl = prefixLen(b.matchedPrefix) - prefixLen(a.matchedPrefix)
    // 最长前缀优先(同真路由器 LPM); 两侧均 >=3 peer 避免单点误播压过正式路由
    if (dl && ap >= 3 && bp >= 3) return dl
    return (bp - ap) || dl
  })
  return hits[0]
}

async function queryLookingGlassOnce(resource, signal) {
  const key = normPrefix(resource)
  const url = `${LG_URL}?resource=${encodeURIComponent(resource)}&sourceapp=peer.as`
  const res = await fetch(url, { signal, headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`RIPEstat HTTP ${res.status}`)
  const json = await res.json()
  const data = json?.data || {}
  const rrcList = Array.isArray(data.rrcs) ? data.rrcs : []

  // 收集全部条目并统计每个返回 prefix 的 peer 数量
  const rawEntries = []
  const pfxCounts = new Map()
  for (const r of rrcList) {
    const rrc = normRrc(r.rrc)
    const location = r.location || ''
    for (const p of (r.peers || [])) {
      const { asnsRaw, asns } = parseAsPath(p.as_path)
      if (!asns.length) continue
      const pfx = String(p.prefix || '').trim()
      const orig = Number(p.asn_origin) || asns[asns.length - 1]
      rawEntries.push({
        rrc,
        location,
        peer: String(p.peer || ''),
        prefix: pfx,
        asnsRaw,
        asns,
        origin: orig,
        lastUpdated: p.last_updated || '',
      })
      if (pfx) pfxCounts.set(pfx, (pfxCounts.get(pfx) || 0) + 1)
    }
  }

  // 选定主前缀:
  // 1) 输入是 CIDR 且恰好在返回集中 → 优先精确匹配
  // 2) 否则(如裸 IP)选 peer 观测最多的最长前缀
  let matchedPrefix = ''
  const isCidr = resource.includes('/')
  if (isCidr) {
    for (const pfx of pfxCounts.keys()) {
      if (normPrefix(pfx) === key) { matchedPrefix = pfx; break }
    }
  }
  if (!matchedPrefix && pfxCounts.size) {
    const sorted = [...pfxCounts.entries()].sort((a, b) => {
      if (!isCidr) {
        const dl = prefixLen(b[0]) - prefixLen(a[0])
        if (dl && b[1] >= 3 && a[1] >= 3) return dl
      }
      return (b[1] - a[1]) || (prefixLen(b[0]) - prefixLen(a[0]))
    })
    matchedPrefix = sorted[0][0]
  }
  if (!matchedPrefix) matchedPrefix = isCidr ? resource : ''

  const peerMap = new Map()
  const normMatched = normPrefix(matchedPrefix)
  for (const e of rawEntries) {
    // 若同时存在多个不同前缀(少见), 仅聚合主前缀保持路由图语义一致
    if (normMatched && e.prefix && normPrefix(e.prefix) !== normMatched) continue
    peerMap.set(`${e.rrc}|${e.peer}`, e)
  }

  const prefixes = [...pfxCounts.entries()]
    .map(([prefix, peers]) => ({ prefix, peers }))
    .sort((a, b) => (b.peers - a.peers) || (prefixLen(b.prefix) - prefixLen(a.prefix)))

  return {
    resource,
    matchedPrefix,
    prefixes,
    latestTime: data.latest_time || new Date().toISOString(),
    fetchedAt: Date.now(),
    peerMap,
  }
}

async function probeCoveringPrefixes(target, signal) {
  const { ip, v6, addr } = target
  const tried = new Set()
  // 复用 DetailBody/Whois 已发起的 RDAP in-flight 缓存, 零额外请求; 失败静默
  const rdapP = rdapIp(ip).catch(() => null)

  const probeWave = async cidrs => {
    const batch = []
    for (const c of cidrs) {
      const k = normPrefix(c)
      if (!tried.has(k)) { tried.add(k); batch.push(c) }
    }
    if (!batch.length) return null
    const results = await Promise.all(batch.map(c =>
      queryLookingGlassOnce(c, signal).catch(err => {
        if (err?.name === 'AbortError' || signal?.aborted) throw err
        return null
      })
    ))
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const hits = results.filter(r => r && r.peerMap.size > 0)
    return hits.length ? pickBestProbe(hits) : null
  }

  // 第一波: 覆盖绝大多数 DFZ 前缀长度(v4: /24,/23,/22; v6: /48,/44,/32), 不等 RDAP 立刻并发探测
  const wave1 = (v6 ? [48, 44, 32] : [24, 23, 22]).map(len => cidrForLen(addr, v6, len))
  const hit1 = await probeWave(wave1)
  if (hit1) return hit1

  // 第二波: 合并 RDAP cidr0_cidrs(限时等待避免慢 RIR 阻塞) + 其余常见 DFZ 长度
  let timerId
  const rdap = await Promise.race([
    rdapP,
    new Promise(resolve => { timerId = setTimeout(() => resolve(null), RDAP_PROBE_WAIT_MS) }),
  ])
  clearTimeout(timerId)
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

  const rdapCidrs = extractRdapCidrs(rdap, target)
  const restLens = v6 ? [40, 36, 29] : [21, 20, 19, 18, 17, 16]
  const wave2 = [...rdapCidrs, ...restLens.map(len => cidrForLen(addr, v6, len))]
  return probeWave(wave2)
}

// ── RIPEstat Looking Glass 查询 ──
export async function fetchLiveLookingGlass(resource, { force = false, signal } = {}) {
  const key = normPrefix(resource)
  if (!key) throw new Error('empty resource')
  if (!force) {
    const hit = _lgCache.get(key)
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
      // 返回 peerMap 的浅拷贝, 避免 RIS Live 增量变更污染缓存基线
      return {
        ...hit.data,
        peerMap: new Map(hit.data.peerMap),
        fromCache: true,
      }
    }
  }

  let result = await queryLookingGlassOnce(resource, signal)
  if (result.peerMap.size === 0) {
    const fallbackTarget = parseFallbackTarget(resource)
    if (fallbackTarget) {
      const probed = await probeCoveringPrefixes(fallbackTarget, signal)
      if (probed) {
        result = { ...probed, resource }
      } else if (resource.includes('/')) {
        // 超细分主机 CIDR(如 /32, /128)无命中时清空 matchedPrefix, 让 RIS Live 按 lessSpecific:true 监听
        result = { ...result, matchedPrefix: '' }
      }
    }
  }

  if (_lgCache.size >= CACHE_MAX) {
    const oldest = _lgCache.keys().next().value
    if (oldest !== undefined) _lgCache.delete(oldest)
  }
  _lgCache.set(key, { ts: Date.now(), data: result })

  return { ...result, peerMap: new Map(result.peerMap), fromCache: false }
}

// ── 实时会话控制器 (RIPEstat 打底 + RIS Live WebSocket 增量更新 + 脉冲高亮) ──
export function createLiveBgpSession(resource, callbacks = {}) {
  let destroyed = false
  let paused = false
  let ws = null
  let ac = null
  let reconnectTimer = null
  let batchTimer = null
  let flashTimer = null
  let reconnects = 0
  let evSeq = 0

  let peerMap = new Map()
  let targetPrefix = ''
  let latestTime = ''
  let prefixes = []
  let events = []
  let stats = { announce: 0, change: 0, withdraw: 0, refresh: 0, total: 0 }
  let streamState = 'idle'   // 'idle' | 'connecting' | 'connected' | 'paused' | 'reconnecting' | 'error'

  // 脉冲高亮表: key -> { kind, until }
  const edgeFlash = new Map()
  const nodeFlash = new Map()

  function buildFlashSnapshot() {
    const now = Date.now()
    const edges = new Map()
    const nodes = new Map()
    for (const [k, v] of edgeFlash) {
      if (v.until > now) edges.set(k, v.kind)
      else edgeFlash.delete(k)
    }
    for (const [k, v] of nodeFlash) {
      if (v.until > now) nodes.set(k, v.kind)
      else nodeFlash.delete(k)
    }
    return { edges, nodes }
  }

  function scheduleFlashCleanup() {
    clearTimeout(flashTimer)
    if (!edgeFlash.size && !nodeFlash.size) return
    let soonest = Infinity
    for (const v of edgeFlash.values()) if (v.until < soonest) soonest = v.until
    for (const v of nodeFlash.values()) if (v.until < soonest) soonest = v.until
    const delay = Math.max(80, soonest - Date.now() + 30)
    flashTimer = setTimeout(() => {
      if (destroyed) return
      emitState(false)
      if (edgeFlash.size || nodeFlash.size) scheduleFlashCleanup()
    }, delay)
  }

  function markFlash(asns, kind) {
    if (!asns || !asns.length) return
    const until = Date.now() + FLASH_MS
    for (const ep of pathEdgePairs(asns)) edgeFlash.set(ep, { kind, until })
    for (const a of asns) nodeFlash.set(a, { kind, until })
    scheduleFlashCleanup()
  }

  function setStreamState(st) {
    if (streamState === st) return
    streamState = st
    callbacks.onStreamState?.(st)
  }

  let _dirty = false
  function emitState(reaggregate = true) {
    if (destroyed) return
    const agg = reaggregate ? aggregatePeers(peerMap, targetPrefix || resource) : null
    callbacks.onUpdate?.({
      ...(agg ? { data: agg } : {}),
      matchedPrefix: targetPrefix,
      prefixes,
      latestTime,
      events,
      stats: { ...stats },
      flash: buildFlashSnapshot(),
      streamState,
      paused,
    })
  }

  function scheduleBatchEmit() {
    _dirty = true
    if (batchTimer) return
    batchTimer = setTimeout(() => {
      batchTimer = null
      if (!destroyed && _dirty) {
        _dirty = false
        emitState(true)
      }
    }, BATCH_MS)
  }

  function closeWs() {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    if (ws) {
      const old = ws
      ws = null
      old.onopen = old.onmessage = old.onerror = old.onclose = null
      try { old.close() } catch { /* ignore */ }
    }
  }

  function subscribePayload() {
    const isV6 = (targetPrefix || resource).includes(':')
    if (targetPrefix && targetPrefix.includes('/')) {
      return {
        type: 'ris_subscribe',
        data: {
          type: 'UPDATE',
          prefix: targetPrefix,
          moreSpecific: false,
          lessSpecific: false,
          socketOptions: { includeRaw: false },
        },
      }
    }
    // 裸 IP 且 Looking Glass 暂无覆盖: 监听覆盖该 IP 的任意更宽前缀
    const hostPrefix = resource.includes('/') ? resource : `${resource}/${isV6 ? 128 : 32}`
    return {
      type: 'ris_subscribe',
      data: {
        type: 'UPDATE',
        prefix: hostPrefix,
        moreSpecific: false,
        lessSpecific: true,
        socketOptions: { includeRaw: false },
      },
    }
  }

  function handleRisMessage(rawStr) {
    if (destroyed || paused) return
    let msg
    try { msg = JSON.parse(rawStr) } catch { return }
    if (msg?.type !== 'ris_message') return
    const d = msg.data
    if (!d || d.type !== 'UPDATE') return

    const rrc = normRrc(d.host)
    const peer = String(d.peer || '')
    const peerAsn = Number(d.peer_asn) || null
    const peerKey = `${rrc}|${peer}`
    const ts = d.timestamp ? Math.round(d.timestamp * 1000) : Date.now()
    const targetNorm = normPrefix(targetPrefix)

    // 匹配通告(announcements)
    let annPrefix = ''
    if (Array.isArray(d.announcements)) {
      for (const grp of d.announcements) {
        for (const p of (grp.prefixes || [])) {
          if (!targetNorm || normPrefix(p) === targetNorm) { annPrefix = p; break }
        }
        if (annPrefix) break
      }
    }

    // 匹配撤回(withdrawals)
    let wdPrefix = ''
    if (Array.isArray(d.withdrawals)) {
      for (const p of d.withdrawals) {
        if (!targetNorm || normPrefix(p) === targetNorm) { wdPrefix = p; break }
      }
    }

    if (!annPrefix && !wdPrefix) return

    // 若之前裸 IP 没查到前缀, 首次收到实时通告时锁定前缀
    if (!targetPrefix && annPrefix) targetPrefix = annPrefix

    let changed = false
    if (annPrefix) {
      const { asnsRaw, asns } = parseAsPath(d.path)
      if (!asns.length) return
      const prev = peerMap.get(peerKey)
      const origin = asns[asns.length - 1]
      const entry = {
        rrc,
        location: prev?.location || '',
        peer,
        prefix: annPrefix,
        asnsRaw,
        asns,
        origin,
        lastUpdated: new Date(ts).toISOString(),
      }
      peerMap.set(peerKey, entry)

      let kind = 'announce'
      if (prev) {
        kind = sameArr(prev.asnsRaw, asnsRaw) ? 'refresh' : 'change'
      }
      stats[kind]++
      stats.total++
      latestTime = entry.lastUpdated

      markFlash(asns, kind)
      events = [{
        id: ++evSeq,
        ts,
        kind,
        rrc,
        peer,
        peerAsn,
        prefix: annPrefix,
        asns,
        asnsRaw,
        prevAsns: prev?.asns || null,
      }, ...events].slice(0, MAX_EVENTS)
      changed = true
    } else if (wdPrefix) {
      const prev = peerMap.get(peerKey)
      peerMap.delete(peerKey)
      stats.withdraw++
      stats.total++
      latestTime = new Date(ts).toISOString()

      if (prev?.asns?.length) markFlash(prev.asns, 'withdraw')
      events = [{
        id: ++evSeq,
        ts,
        kind: 'withdraw',
        rrc,
        peer,
        peerAsn,
        prefix: wdPrefix,
        asns: [],
        asnsRaw: [],
        prevAsns: prev?.asns || null,
      }, ...events].slice(0, MAX_EVENTS)
      changed = true
    }

    if (changed) scheduleBatchEmit()
  }

  function connectWs() {
    if (destroyed || paused) return
    closeWs()
    setStreamState(reconnects > 0 ? 'reconnecting' : 'connecting')
    try {
      const sock = new WebSocket(RIS_LIVE_WS)
      ws = sock
      sock.onopen = () => {
        if (destroyed || ws !== sock) return
        reconnects = 0
        setStreamState('connected')
        try { sock.send(JSON.stringify(subscribePayload())) } catch { /* ignore */ }
      }
      sock.onmessage = ev => handleRisMessage(ev.data)
      sock.onerror = () => {
        // onclose 会紧随其后处理重连
      }
      sock.onclose = () => {
        if (destroyed || ws !== sock || paused) return
        ws = null
        if (reconnects < MAX_RECONNECT) {
          const delay = 2000 * (1 << reconnects)
          reconnects++
          setStreamState('reconnecting')
          reconnectTimer = setTimeout(() => connectWs(), delay)
        } else {
          setStreamState('error')
        }
      }
    } catch {
      setStreamState('error')
    }
  }

  async function load({ force = false } = {}) {
    if (destroyed) return
    if (ac) ac.abort()
    ac = new AbortController()
    closeWs()
    reconnects = 0
    edgeFlash.clear()
    nodeFlash.clear()
    callbacks.onLoading?.(true)
    try {
      const res = await fetchLiveLookingGlass(resource, { force, signal: ac.signal })
      if (destroyed) return
      peerMap = res.peerMap
      targetPrefix = res.matchedPrefix
      latestTime = res.latestTime
      prefixes = res.prefixes
      if (force) {
        events = []
        stats = { announce: 0, change: 0, withdraw: 0, refresh: 0, total: 0 }
      }
      callbacks.onLoading?.(false)
      emitState(true)
      // 拿到精确前缀后再开启 RIS Live 实时流
      if (!paused) connectWs()
      else setStreamState('paused')
    } catch (err) {
      if (destroyed || err?.name === 'AbortError') return
      callbacks.onLoading?.(false)
      setStreamState('error')
      callbacks.onError?.(err)
    }
  }

  function setPaused(next) {
    if (destroyed || paused === next) return
    paused = next
    if (paused) {
      closeWs()
      setStreamState('paused')
    } else {
      reconnects = 0
      connectWs()
    }
    emitState(false)
  }

  function clearEvents() {
    events = []
    stats = { announce: 0, change: 0, withdraw: 0, refresh: 0, total: 0 }
    emitState(false)
  }

  function destroy() {
    destroyed = true
    if (ac) { ac.abort(); ac = null }
    closeWs()
    clearTimeout(batchTimer)
    clearTimeout(flashTimer)
    edgeFlash.clear()
    nodeFlash.clear()
  }

  return {
    start: () => load({ force: false }),
    refresh: () => load({ force: true }),
    setPaused,
    clearEvents,
    destroy,
  }
}
