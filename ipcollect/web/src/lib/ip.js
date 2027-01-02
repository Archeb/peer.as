export function ip2int(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec((s || '').trim())
  if (!m) return null
  let n = 0
  for (let i = 1; i <= 4; i++) { const o = +m[i]; if (o > 255) return null; n = n * 256 + o }
  return n >>> 0
}
export const int2ip = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')

// IPv4 地址或 CIDR -> {start,end,plen,isCidr}; 纯 IP 视作单点(/32)。非法返回 null。
export function ip2range(s) {
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?:\/(\d{1,2}))?$/.exec((s || '').trim())
  if (!m) return null
  const base = ip2int(m[1])
  if (base === null) return null
  if (m[2] === undefined) return { start: base, end: base, plen: 32, isCidr: false }
  const plen = +m[2]
  if (plen > 32) return null
  const size = Math.pow(2, 32 - plen)        // plen=0 -> 2^32, 仍在安全整数内
  const start = base - (base % size)          // 对齐到网络地址
  return { start, end: start + size - 1, plen, isCidr: true }
}

// IPv6 地址串 -> BigInt(128 位); 支持一个 :: 压缩。非法返回 null。
export function ip6ToBig(s) {
  s = (s || '').trim()
  if (!s.includes(':') || !/^[0-9a-fA-F:]+$/.test(s)) return null
  if (s.indexOf('::') !== s.lastIndexOf('::')) return null      // 至多一个 ::
  let groups
  if (s.includes('::')) {
    const [h, t] = s.split('::')
    const hp = h ? h.split(':') : [], tp = t ? t.split(':') : []
    const fill = 8 - hp.length - tp.length
    if (fill < 0) return null
    groups = [...hp, ...Array(fill).fill('0'), ...tp]
  } else groups = s.split(':')
  if (groups.length !== 8) return null
  let n = 0n
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null
    n = (n << 16n) | BigInt(parseInt(g, 16))
  }
  return n
}

// IPv6 地址或 CIDR -> {start,end,plen,isCidr} (start/end 为 BigInt)。非法返回 null。
export function ip6Range(s) {
  const m = /^([0-9a-fA-F:]+)(?:\/(\d{1,3}))?$/.exec((s || '').trim())
  if (!m) return null
  const base = ip6ToBig(m[1])
  if (base === null) return null
  if (m[2] === undefined) return { start: base, end: base, plen: 128, isCidr: false }
  const plen = +m[2]
  if (plen > 128) return null
  const host = 128n - BigInt(plen)
  const start = (base >> host) << host
  return { start, end: start | ((1n << host) - 1n), plen, isCidr: true }
}

// BigInt(128 位) -> RFC 5952 压缩格式 IPv6 地址串。
export function bigToIp6(n) {
  const groups = []
  let v = BigInt(n)
  for (let i = 0; i < 8; i++) {
    groups.unshift(Number(v & 0xffffn))
    v >>= 16n
  }
  let bestStart = -1, bestLen = 0
  let curStart = -1, curLen = 0
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart < 0) curStart = i
      curLen++
      if (curLen > bestLen) { bestStart = curStart; bestLen = curLen }
    } else {
      curStart = -1
      curLen = 0
    }
  }
  if (bestLen < 2) return groups.map(g => g.toString(16)).join(':')
  const head = groups.slice(0, bestStart).map(g => g.toString(16)).join(':')
  const tail = groups.slice(bestStart + bestLen).map(g => g.toString(16)).join(':')
  return `${head}::${tail}`
}
