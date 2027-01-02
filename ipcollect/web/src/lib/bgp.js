// AS_PATH / ASN / geo 纯逻辑 (从 web_ref/app.js 移植)。读 S.meta / S.lang 故有响应性。
import { S } from './store.svelte.js'
import { SITE, features } from './site.js'
import { ASN_LOGO, OP_LOGO, LIGHT_BG_LOGOS, DARK_BG_LOGOS } from './asn-logos.js'

export { ip2int, ip6ToBig, int2ip, bigToIp6, ip2range, ip6Range } from './ip.js'
import { int2ip, ip2range, ip6Range } from './ip.js'

const OP_CLS = { '电信': 'op-ct', '联通': 'op-cu', '移动': 'op-cm', '国际': 'op-intl' }
// 运营商(op)分类的英文显示名(i18n)。op 仅几个固定类别, 故在前端维护译名(类似 UI 词表), 不进 config。
const OP_EN = { '电信': 'Telecom', '联通': 'Unicom', '移动': 'Mobile', '国际': 'International', '其他': 'Other' }
const TIER1 = new Set([174, 701, 702, 1239, 1299, 2828, 2914, 3257, 3320, 3356, 3491,
  5511, 6453, 6461, 6762, 6830, 7018, 7473, 12956, 1273, 3551, 209])

// CJK 判断/剥离: 英文界面下从中文别名/地名里滤出拉丁部分, 避免英中混排。
const CJK_RE = /[㐀-鿿豈-﫿぀-ヿ]/
export const hasCJK = s => CJK_RE.test(s || '')
const stripCJK = s => (s || '').replace(/[㐀-鿿豈-﫿぀-ヿ]+/g, '').replace(/\(\s*\)/g, '').replace(/\s{2,}/g, ' ').trim()

const BAD_ASNAME = new Set(['UNASSIGNED', 'RESERVED', '-RESERVED AS-', '-PRIVATE USE AS-', 'PRIVATE-USE', 'NOT-ALLOCATED'])
export function cleanAsName(s) {
  const v = String(s || '').trim()
  return (v && !BAD_ASNAME.has(v.toUpperCase())) ? v : ''
}
function orgFallback(a) {
  const o = cleanAsName(S.asnOrg && S.asnOrg[a])
  return (o && o.toUpperCase() !== `AS${a}`) ? o : ''
}

// ASN 名(语言感知)。zh: 注册表中文别名优先 → APNIC 全量名 → GeoLite org 兜底。
// en: 注册表英文别名(asn_names_en) → APNIC 英文名(非中文) → 从中文别名滤出的拉丁部分(CN2/CUII/CERNET…) → GeoLite org 兜底。
export function asnName(a) {
  const reg = S.meta && S.meta.asn_names && S.meta.asn_names[a]
  const full = cleanAsName(S.asnNames && S.asnNames[a])
  if (S.lang === 'zh') return reg || full || orgFallback(a)
  const en = S.meta && S.meta.asn_names_en && S.meta.asn_names_en[a]
  if (en) return en
  if (full && !hasCJK(full)) return full
  const base = reg || full || ''
  return stripCJK(base) || full || orgFallback(a) || base
}
export const asnOrg = a => (S.asnOrg && S.asnOrg[a]) || ''     // GeoLite organization(全名)
export const opOf = a => (S.meta && S.meta.asn_ops && S.meta.asn_ops[a]) || ''   // 原始分类(中文 key; 用于配色/排序)
export const opText = a => { const o = opOf(a); return (S.lang !== 'zh' && OP_EN[o]) ? OP_EN[o] : o }   // 显示用(语言感知)
export const opCls = a => OP_CLS[opOf(a)] || ''
// HE 仅在 IPv6 上属于 Tier-1。未指定地址族时只应用双栈规则。
export const isV6OnlyTier1 = a => +a === 6939
export const isTier1 = (a, v6 = false) => TIER1.has(+a) || (v6 && isV6OnlyTier1(a))

// 邻居关系判定(基于收集器路径方向 + Tier-1 集合)。
// 路径方向: index0=收集器侧(上行/朝全表), 末位=origin(下行/朝边缘)。
//   Y 在 X 的 origin 侧(arr[i+1]) ⇒ X 把 Y 的路由往上扩散 ⇒ Y 多半是 X 的「客户(down)」, 可靠;
//   Y 在 X 的收集器侧(arr[i-1]) ⇒ Y 可能是 X 的 provider, 也可能只是 peer/收集器位置假象, 不可靠。
// 入参 d=origin 侧出现次数, u=**经 Tier-1 校验后**的收集器侧上游证据次数(调用方已剔除 full-feed 假象)。
// 原则: 只有绝对证据才判上游/下游, 其余一律 peer(不臆测方向)。返回 'up'|'down'|'peer'。
const REL_HI = 0.8, REL_LO = 0.2          // 方向比阈值: ≥HI 判客户, ≤LO 判上游, 居中判 peer
export function classifyRelation(x, y, d, u, v6Only = false) {
  const xt = isTier1(x, v6Only), yt = isTier1(y, v6Only)
  if (xt && yt) return 'peer'            // 两个 Tier-1 之间只可能对等(无客户/供应商), 与方向无关
  if (yt && !xt) return 'up'              // 对方是 Tier-1、本侧不是 ⇒ 上游(绝对证据)
  const tot = d + u
  if (!tot) return 'peer'                  // 无任何可靠方向证据(如仅 full-feed 假象) ⇒ peer
  const r = d / tot                        // 越接近 1 越像客户, 越接近 0 越像上游
  if (r >= REL_HI) return 'down'           // 强烈偏 origin 侧 ⇒ 客户(绝对证据)
  if (!xt && r <= REL_LO) return 'up'      // 强烈偏收集器侧(u 已过 Tier-1 校验) ⇒ 上游; Tier-1 无上游故排除
  return 'peer'                            // 方向混杂 / Tier-1 自身 / 证据不足 ⇒ 对端
}

// 地名(语言感知): 省+市拼接。英文界面滤掉 CJK 段(geo 里日韩等城市可能是中文名 + 英文省 -> 避免混排);
// 滤空则回退英文国名(ccLabel)。中文界面原样显示。
export function placeLabel(province, city, cc) {
  let parts = [province, city].filter(Boolean)
  if (S.lang !== 'zh') parts = parts.filter(p => !hasCJK(p))
  return parts.join(' ') || (cc ? ccLabel(cc) : '')
}

// 国家/地区名覆盖(必须先于 Intl.DisplayNames): CN/TW/HK/MO 的规范表述。
const CC_OVERRIDE = {
  zh: { CN: '中国大陆', TW: '中国台湾', MO: '中国澳门', HK: '中国香港' },
  en: { CN: 'Chinese Mainland', TW: 'Taiwan, China', MO: 'Macao, China', HK: 'Hong Kong, China' },
}
let _region = {}
export function regionName(cc) {
  const lang = S.lang === 'zh' ? 'zh' : 'en'
  if (CC_OVERRIDE[lang][cc]) return CC_OVERRIDE[lang][cc]
  try {
    _region[lang] = _region[lang] || new Intl.DisplayNames([lang], { type: 'region' })
    const n = _region[lang].of(cc); if (n && n !== cc) return n
  } catch (e) { /* ignore */ }
  const m = lang === 'zh' ? (S.meta && S.meta.country_names) : (S.meta && S.meta.country_names_en)
  return (m && m[cc]) || cc
}
export const ccLabel = cc => `${regionName(cc)} (${cc})`

// 国旗图标 URL(deploy/og-icons/flags 的 4x3 PNG, 已拷到 public/flags, 文件名小写 CC)。
// TW 不出旗(与 og-renderer FLAG_HIDE 及 CC_OVERRIDE 的表述口径一致); 非法/两位以外一律空。
export function flagSrc(cc) {
  cc = String(cc || '').trim().toLowerCase()
  if (!/^[a-z]{2}$/.test(cc) || cc === 'tw') return ''
  return `flags/${cc}.png`
}

// ASN 品牌 logo(本地 public/logos/<slug>.png, 离线抓取官网 favicon)。
// 优先按 ASN 精确映射(ASN_LOGO), 未命中再按 op 分类兜底(三大运营商省网自动共享主 logo)。
// dn42 站(features.asnLogos=false)一律返回 null。
export function asnLogo(a) {
  if (!features.asnLogos || a == null || a === '') return null
  const slug = ASN_LOGO[String(a)] || OP_LOGO[opOf(a)]
  if (!slug) return null
  return {
    slug,
    src: `logos/${slug}.png`,
    lightBg: LIGHT_BG_LOGOS.has(slug),
    darkBg: DARK_BG_LOGOS.has(slug),
  }
}

// 低可见阈值按 family 取(v6 全网 peer 数远少, 自有 dfz_ref_v6)。
export const lowCutFor = v6 => Math.max(3, 0.2 * ((v6 ? (S.meta && S.meta.dfz_ref_v6) : (S.meta && S.meta.dfz_ref)) || 1))
export const lowCut = () => lowCutFor(false)
export const isLowVis = r => !!r && r.n_paths != null && S.meta && r.n_paths < lowCutFor((r.prefix || '').includes(':'))

const short = s => (s && s.length > 22) ? s.slice(0, 21) + '…' : s
// AS_PATH -> [{asn,name,nameShort,op,cls,tier1}]  (供 <AsPath> 渲染; nameShort 防超长 handle 撑爆路径)
// 折叠连续重复(AS prepend)成单 token + rep 计数: rep>1 时 UI 渲染为 "ASN ×rep"。
// 入参可能是原始 path(含 prepend)或已折叠的 clean path(rep 恒为 1, 无副作用)。
export function pathTokens(asns, v6 = false) {
  const out = []
  for (const a of asns || []) {
    const prev = out[out.length - 1]
    if (prev && prev.asn === a) { prev.rep++; continue }
    const name = asnName(a)
    out.push({ asn: a, name, nameShort: short(name), op: opText(a), cls: opCls(a), tier1: isTier1(a, v6), rep: 1 })
  }
  return out
}
export const parseBest = s => (s ? s.trim().split(/\s+/).map(Number) : [])

export const sqlStr = s => "'" + String(s).replace(/'/g, "''") + "'"

// 域名判定: 多段标签 + 字母(或 xn--)结尾的 TLD; 不含空格/斜杠。用于把 "mozz.ie" 这类带点但非 IP 的串
// 路由到 DNS 解析(而非当作 AS 名称搜索)。允许 IDN(\p{L} 含 Unicode 字母)与末尾点。
const DOMAIN_RE = /^(?=.{1,253}\.?$)([\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+([\p{L}]{2,}|xn--[\p{L}\p{N}-]{2,})\.?$/u
// dn42 站: TLD 允许字母开头的字母数字(如 .dn42), 否则 foo.dn42 不会被识别为域名。
const DOMAIN_RE_DN42 = /^(?=.{1,253}\.?$)([\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+([\p{L}][\p{L}\p{N}]+|xn--[\p{L}\p{N}-]{2,})\.?$/u
const ACTIVE_DOMAIN_RE = SITE === 'dn42' ? DOMAIN_RE_DN42 : DOMAIN_RE
export const isDomain = s => ACTIVE_DOMAIN_RE.test((s || '').trim())

// 常见「二级公共后缀」(SLD): 形如 co.uk / com.cn / com.au / co.jp / ne.jp / gov.cn …。
// 用于把子域名缩略到可注册域名(eTLD+1)做 WHOIS/RDAP —— RDAP 域名查询通常只对可注册域名有效。
// 轻量启发式(非完整 PSL): 命中即多取一段。覆盖绝大多数真实场景, 不引入 ~200KB 的 Public Suffix List。
const SLD = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gr',
  'lg', 'ed', 'ad', 'sch', 'mil', 'in', 'idv', 'asn', 'id', 'biz', 'info', 'name'])
// 域名 -> 可注册域名(根域名)。'a.b.example.co.uk' -> 'example.co.uk'; 'mail.google.com' -> 'google.com'。
export function registrableDomain(domain) {
  const labels = String(domain || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean)
  if (labels.length <= 2) return labels.join('.')
  // 倒数第二段是常见二级后缀(co.uk / com.cn) 且还有更前段 -> 取末三段; 否则取末二段。
  if (SLD.has(labels[labels.length - 2])) return labels.slice(-3).join('.')
  return labels.slice(-2).join('.')
}

// as-set 名判定: AS-FOO(扁平) / AS2914:AS-GLOBAL(层级) / RADB::AS-FOO(显式来源键)。排除纯 ASN 与 IPv6。
// 用于把这类查询路由到 as-set 嵌套列表视图(而非 IPv6 / AS 名称搜索)。
export function isAsSet(s) {
  const u = (s || '').trim().toUpperCase()
  if (!u || /\s/.test(u)) return false
  if (!/^[A-Z0-9:_.-]+$/.test(u)) return false
  if (/^AS\d+$/.test(u)) return false                 // 纯 ASN 不是 as-set
  if (u.includes('::')) return /::AS-?\w/.test(u)      // SOURCE::AS-FOO 显式来源键
  return /^AS-/.test(u) || /^AS\d+:AS/.test(u) || /:AS-/.test(u)
}

// 把精确框文本归类成查询类型并路由: asn / ipv4 / ipv6 / domain / asset / text / empty
export function classifyQuery(s) {
  s = (s || '').trim()
  if (!s) return { kind: 'empty' }
  if (isAsSet(s)) return { kind: 'asset', key: s.toUpperCase() }  // as-set 嵌套列表(须早于 ':' -> IPv6 分支)
  if (s.includes(':')) {                                        // 冒号 -> IPv6
    const r = ip6Range(s)
    return r ? { kind: 'ipv6', ...r } : { kind: 'text' }
  }
  if (s.includes('.') || s.includes('/')) {                     // 点分十进制 / 带掩码 -> IPv4
    const r = ip2range(s)
    if (r) return { kind: 'ipv4', ...r }
    if (isDomain(s)) return { kind: 'domain', domain: s.toLowerCase().replace(/\.$/, '') }  // 域名 -> DNS 解析
    return { kind: 'text' }
  }
  const asm = /^(?:asn?\s*)?([0-4]?\d{1,9})$/i.exec(s)  // 纯数字 或 AS/ASN 前缀(大小写均可) -> ASN
  if (asm) return { kind: 'asn', asn: parseInt(asm[1], 10) }
  return { kind: 'name', q: s }   // 其余(含字母, 无点/冒号/斜杠) -> 按 AS 名称搜索, 反推 origin ASN
}

// AS 名称 -> origin ASN 反查。索引由全量 asnames.json + 注册表(meta.asn_names 中文 / asn_names_en 英文别名)
// 合并而成(同一 ASN 的多个名都收录, 中/英名都能命中)。
//
// 性能: 索引存为**两条并行数组**(_idxNames 小写名 + _idxAsns 对应 ASN), 而非对象数组 ——
//   ~9 万条, 热循环里按下标取值(无解构/无对象分配), indexOf + charCodeAt(不用正则), 命中按 rank 分桶
//   (只有 0/1/2 三档, 免全量比较器排序)。索引按数据条目数缓存, 变了才重建; 首建可用 warmAsnNameIndex()
//   在数据加载后的空闲期预热, 避免落在首次按键上。
// 原始(非代理)数据源: 由 db.js 在数据加载后交入(setAsnNameData)。
// **关键**: S.asnNames / S.meta.* 是 Svelte $state 深代理, 对其 Object.keys / for-in 会逐键触发代理 trap,
// 9 万键足以卡 1s+。故建索引只迭代 db 交入的明文对象(JSON.parse 原件, 无代理), 且缓存判定用**引用相等**
// (O(1), 绝不再 Object.keys)。单键查询(asnName 等)仍走 S.*(单次 get, 廉价)。
let _srcFull = null, _srcReg = null, _srcRegEn = null
let _idxNames = null, _idxAsns = null, _bFull = null, _bReg = null, _bRegEn = null
let _job = null
const _now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
const WARM_SLICE_MS = 6     // 每片空闲预热预算(ms), 远低于 50ms Long Task 阈值(避免 TBT 尖峰)
const WARM_BATCH = 512      // 每批处理条目数后再检时, 降低 performance.now() 调用频度

function _currentSources() {
  return {
    full: _srcFull || S.asnNames || {},
    reg: _srcReg || (S.meta && S.meta.asn_names) || {},
    regEn: _srcRegEn || (S.meta && S.meta.asn_names_en) || {},
  }
}
function _sameSources(a, b) { return a.full === b.full && a.reg === b.reg && a.regEn === b.regEn }
function _clearWarmTimer(job) {
  if (!job || job.timer == null) return
  if (job.timerKind === 'idle' && typeof cancelIdleCallback === 'function') cancelIdleCallback(job.timer)
  else clearTimeout(job.timer)
  job.timer = null; job.timerKind = null
}
function _cancelWarm() {
  if (!_job) return
  _clearWarmTimer(_job)
  _job = null
}
function _createJob(src) {
  return {
    full: src.full, reg: src.reg, regEn: src.regEn,
    sources: [src.reg, src.regEn, src.full],
    si: 0, keys: null, ki: 0,
    names: [], asns: [],
    timer: null, timerKind: null,
  }
}
function _commitJob(job) {
  _idxNames = job.names; _idxAsns = job.asns
  _bFull = job.full; _bReg = job.reg; _bRegEn = job.regEn
}
// 增量推进一步: 在 budget 毫秒内处理尽可能多的条目; 返回 true 表示全部完成。
function _stepJob(job, t0, budget) {
  while (job.si < job.sources.length) {
    const obj = job.sources[job.si]
    if (job.keys == null) {
      job.keys = obj ? Object.keys(obj) : []
      job.ki = 0
      // 大表(如 8万+ 键的 full)仅 Object.keys 就可能耗尽本片预算 -> 先让出主线程再进入循环, 防止叠加成 Long Task。
      if (job.keys.length > WARM_BATCH && _now() - t0 >= budget) return false
    }
    const keys = job.keys, len = keys.length
    while (job.ki < len) {
      const end = Math.min(len, job.ki + WARM_BATCH)
      for (let i = job.ki; i < end; i++) {
        const k = keys[i], name = cleanAsName(obj[k])
        if (!name) continue
        const a = +k
        if (!a) continue
        job.asns.push(a); job.names.push(name.toLowerCase())
      }
      job.ki = end
      if (_now() - t0 >= budget) return false
    }
    job.si++; job.keys = null; job.ki = 0
  }
  return true
}
function _finishJobSync(job) {
  while (job.si < job.sources.length) {
    const obj = job.sources[job.si]
    const keys = job.keys != null ? job.keys : (obj ? Object.keys(obj) : [])
    for (let i = job.ki; i < keys.length; i++) {
      const k = keys[i], name = cleanAsName(obj[k])
      if (!name) continue
      const a = +k
      if (!a) continue
      job.asns.push(a); job.names.push(name.toLowerCase())
    }
    job.si++; job.keys = null; job.ki = 0
  }
}
function _scheduleWarm(job) {
  const run = deadline => {
    if (_job !== job) return
    job.timer = null; job.timerKind = null
    const hasRem = deadline && !deadline.didTimeout && typeof deadline.timeRemaining === 'function'
    if (hasRem && deadline.timeRemaining() < 2) { _scheduleWarm(job); return }
    const budget = hasRem ? Math.min(WARM_SLICE_MS, deadline.timeRemaining() - 1) : WARM_SLICE_MS
    try {
      if (_stepJob(job, _now(), budget)) { _job = null; _commitJob(job) }
      else if (_job === job) _scheduleWarm(job)
    } catch { if (_job === job) _job = null }
  }
  if (typeof requestIdleCallback === 'function') {
    job.timerKind = 'idle'
    job.timer = requestIdleCallback(run, { timeout: 2000 })
  } else {
    job.timerKind = 'timeout'
    job.timer = setTimeout(() => run(null), 16)
  }
}

// db.js 数据到位后调用, 传入原始明文对象(asnames.json 全量 + meta.asn_names / asn_names_en)。
export function setAsnNameData({ full, reg, regEn } = {}) {
  if (full !== undefined) _srcFull = full || null
  if (reg !== undefined) _srcReg = reg || null
  if (regEn !== undefined) _srcRegEn = regEn || null
  _cancelWarm()
  _idxNames = null; _idxAsns = null   // 源已更新 -> 取消在途预热并失效, 下次重建
}
function buildIndex() {
  const src = _currentSources()
  if (_idxNames && src.full === _bFull && src.reg === _bReg && src.regEn === _bRegEn) return   // 引用一致 = 已建好, O(1)
  // 若匹配当前数据源的增量预热仍在进行中, 直接同步补完剩余项(不从头返工), 保证搜索结果 100% 完整确定。
  let job = _job
  if (job && _sameSources(job, src)) {
    _clearWarmTimer(job)
    _job = null
  } else {
    _cancelWarm()
    job = _createJob(src)
  }
  _finishJobSync(job)
  _commitJob(job)
}
// 数据加载后调用: 分片在空闲期增量预热索引(每片 ≤6ms, 不制造 Long Task), 让首次搜索也尽量走热路径。
export function warmAsnNameIndex() {
  try {
    const src = _currentSources()
    if (_idxNames && src.full === _bFull && src.reg === _bReg && src.regEn === _bRegEn) return
    if (_job && _sameSources(_job, src)) return
    _cancelWarm()
    _job = _createJob(src)
    _scheduleWarm(_job)
  } catch { /* 数据未就绪, 之后查询时会再建 */ }
}

// prev 字符是否「词内」(字母/数字/下划线) —— 等价旧的 !/\W/, 但免正则(热循环里快很多)。
function isWordChar(c) { return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 }
const _numAsc = (a, b) => a - b
// 返回 { asns:[origin...], more } : 子串(忽略大小写)命中, 按 精确=0 / 词首=1 / 子串=2 排序, 同 ASN 去重, 截断到 cap。
export function asnsMatchingName(query, cap = 200) {
  const ql = (query || '').trim().toLowerCase()
  if (!ql) return { asns: [], more: false }
  buildIndex()
  const names = _idxNames, asns = _idxAsns, N = names.length, qlen = ql.length
  const best = new Map()               // asn -> 最优 rank(去重: 同 ASN 多名只留最好那次)
  for (let i = 0; i < N; i++) {
    const nl = names[i]
    const idx = nl.indexOf(ql)
    if (idx < 0) continue
    const rank = idx === 0 ? (nl.length === qlen ? 0 : 1) : (isWordChar(nl.charCodeAt(idx - 1)) ? 2 : 1)
    const asn = asns[i]
    const prev = best.get(asn)
    if (prev == null || rank < prev) best.set(asn, rank)
  }
  // rank 只有 0/1/2 -> 桶排序(桶内按 asn 升序), 免对全部命中跑比较器排序。
  const b0 = [], b1 = [], b2 = []
  for (const [asn, rank] of best) (rank === 0 ? b0 : rank === 1 ? b1 : b2).push(asn)
  b0.sort(_numAsc); b1.sort(_numAsc); b2.sort(_numAsc)
  const all = b0.concat(b1, b2)
  return { asns: all.slice(0, cap), more: all.length > cap }
}

export function parseSeq(str) {
  return (str || '').trim().replace(/->/g, ' ').replace(/,/g, ' ')
    .split(/\s+/).filter(x => /^\d+$/.test(x)).map(Number)
}
export function seqIn(asns, seq) {
  if (!seq.length) return true
  const n = asns.length, m = seq.length
  for (let i = 0; i + m <= n; i++) {
    let ok = true
    for (let j = 0; j < m; j++) if (asns[i + j] !== seq[j]) { ok = false; break }
    if (ok) return true
  }
  return false
}

// ── AS_PATH 高级查询: 通配 + 排除 ──────────────────────────────────────────────
// 语法: 数字=ASN; `*`=任意间隔(含 0 跳, 同一条路径内); `?`=正好一跳; `!N`/`-N`=排除该 ASN(整条路径都不含)。
//   1299 4538      相邻
//   1299 * 4538    1299 在 4538 之前(任意间隔, 同一路径)
//   1299 ? 4538    中间正好 1 跳
//   4538 !174      含 4538、且全程不经 174
// paths_blob 形如 ' a b c | d e f ': 用 `[0-9]` 字符类(不含 `|`)保证序列匹配锁在同一条路径内,
// 不会出现「A 在路径1、B 在路径2」的假命中。
function _normWild(include) {     // 去首尾通配 + 合并连续通配(任一 * 则为 *, 否则 ? 计数累加)
  const a = include.slice()
  while (a.length && (a[0] === '*' || a[0] === '?')) a.shift()
  while (a.length && (a[a.length - 1] === '*' || a[a.length - 1] === '?')) a.pop()
  const out = []
  for (const tok of a) {
    const prev = out[out.length - 1]
    if ((tok === '*' || tok === '?') && prev && (prev === '*' || typeof prev === 'object')) {
      if (tok === '*' || prev === '*') out[out.length - 1] = '*'
      else prev.q++           // 连续 ? 累加成 {q:n}
    } else if (tok === '?') out.push({ q: 1 })
    else out.push(tok)        // 数字 或 '*'
  }
  return out
}
// 把归一化 include 编译成锚定空格的正则源(对 blob 与单路径串都适用)
function _reSource(norm) {
  let re = ' '
  for (const tok of norm) {
    if (tok === '*') re += '(?:[0-9]+ )*'
    else if (typeof tok === 'object') re += '(?:[0-9]+ ){' + tok.q + '}'   // 正好 q 跳
    else re += tok + ' '
  }
  return re
}
// 剥离非透明 RS(如 HKIX AS4635、MIX-IT AS57463)在 AS_PATH 开头垫入的自身 RS ASN；
// 保留至少末跳，不误伤 RS 自通告前缀。
export function stripRsAsn(asns, rsAsn) {
  const a = Array.isArray(asns) ? asns : []
  const rs = Number(rsAsn)
  if (!rs || a.length <= 1 || a[0] !== rs) return a
  let i = 0
  while (i < a.length - 1 && a[i] === rs) i++
  return i ? a.slice(i) : a
}

// SQL 表达式: 对 rs_paths.path_raw 剥离前导非透明 RS ASN(与前端 stripRsAsn 口径一致)。
export const RS_CLEAN_PATH_SQL = "CASE WHEN length(path_raw) > length(CAST(rs_asn AS VARCHAR)) AND starts_with(path_raw, CAST(rs_asn AS VARCHAR) || ' ') THEN ltrim(regexp_replace(path_raw, '^(' || CAST(rs_asn AS VARCHAR) || ' )+', '')) ELSE path_raw END"

export function parsePathQuery(str) {
  const s = (str || '').trim().replace(/->/g, ' ')
  const raw = s.match(/(?:ix|rs):(?:"[^"]*"|'[^']*'|[^\s,]+)|[^\s,]+/gi) || []
  const include0 = [], excludes = [], ixTerms = [], rsAsns = []
  let ixAny = false
  for (const tok of raw) {
    const ixm = /^ix:(.+)$/i.exec(tok)
    if (ixm) {
      const v = ixm[1].replace(/^["']|["']$/g, '').trim()
      if (!v || v === '*') ixAny = true
      else {
        const low = v.toLowerCase()
        if (!ixTerms.includes(low)) ixTerms.push(low)
      }
      continue
    }
    const rsm = /^rs:(.+)$/i.exec(tok)
    if (rsm) {
      const v = rsm[1].replace(/^["']|["']$/g, '').trim()
      if (!v || v === '*') ixAny = true
      else {
        const nm = /^(?:as)?(\d+)$/i.exec(v)
        if (nm) {
          const n = +nm[1]
          if (!rsAsns.includes(n)) rsAsns.push(n)
        }
      }
      continue
    }
    if (/^\*+$/.test(tok)) { include0.push('*'); continue }       // 一个或多个 * 都视作任意间隔
    if (/^\?+$/.test(tok)) { for (let i = 0; i < tok.length; i++) include0.push('?'); continue }  // ?? = 两跳
    const ex = /^[!-](\d+)$/.exec(tok); if (ex) { excludes.push(+ex[1]); continue }
    const m = /^(?:as)?(\d+)$/i.exec(tok); if (m) include0.push(+m[1])
  }
  const norm = _normWild(include0)
  const nums = norm.filter(x => typeof x === 'number')
  const wildcard = norm.some(x => x === '*' || typeof x === 'object')
  const hasRs = ixAny || ixTerms.length > 0 || rsAsns.length > 0
  return {
    include: norm, nums, excludes, wildcard, hasInclude: norm.length > 0,
    reSource: norm.length ? _reSource(norm) : null,
    ixAny, ixTerms, rsAsns, hasRs,
  }
}
// 编译查询: 提供 prefix 级快速过滤、单路径加权匹配、RS 路径匹配、单路径 JS 匹配、状态栏摘要。
export function compilePathQuery(str) {
  const q = parsePathQuery(str)
  const empty = !q.hasInclude && !q.excludes.length && !q.hasRs
  const re = q.reSource ? new RegExp(q.reSource) : null
  return {
    ...q, empty,
    // 单条路径的完整条件。排除项必须与 include 在**同一条路径**内判断；这是加权计票的事实口径。
    sqlPathCond(col) {
      const c = []
      if (q.hasInclude) c.push(q.wildcard
        ? `regexp_matches(${col}, ${sqlStr(q.reSource)})`
        : `${col} LIKE ${sqlStr('% ' + q.nums.join(' ') + ' %')}`)
      for (const x of q.excludes) c.push(`${col} NOT LIKE ${sqlStr('% ' + x + ' %')}`)
      return c.length ? c.join(' AND ') : 'TRUE'
    },
    // rs_paths 表过滤条件(ix:* / ix:<关键词> / rs:<ASN>)；多个条件之间为 OR。
    sqlRsCond() {
      if (!q.hasRs || q.ixAny) return 'TRUE'
      const parts = []
      for (const term of q.ixTerms) parts.push(`lower(ix) LIKE ${sqlStr('%' + term + '%')}`)
      if (q.rsAsns.length === 1) parts.push(`rs_asn = ${q.rsAsns[0]}`)
      else if (q.rsAsns.length > 1) parts.push(`rs_asn IN (${q.rsAsns.join(',')})`)
      return parts.length ? `(${parts.join(' OR ')})` : 'TRUE'
    },
    // 作用于 rs_paths 规范化后的单条路径(首尾补空格以复用 sqlPathCond)。
    sqlRsPathCond(cleanExpr = RS_CLEAN_PATH_SQL) {
      if (!q.hasInclude && !q.excludes.length) return 'TRUE'
      return this.sqlPathCond(`' ' || (${cleanExpr}) || ' '`)
    },
    // 加权 blob 的每条记录形如 "@n_peers@ path"；筛出匹配路径后解析并汇总其 peer 权重。
    sqlMatchedPeers(pathsCol) {
      const cond = this.sqlPathCond('x')
      return `COALESCE(list_sum(list_transform(list_filter(string_split(${pathsCol}, '|'), x -> ${cond}), x -> TRY_CAST(split_part(x, '@', 2) AS BIGINT))), 0)`
    },
    // 加权表达式较重；有 include 时先用 blob 做便宜的存在性预筛。排除项留给单路径条件处理。
    sqlIncludeCond(col) {
      if (!q.hasInclude) return null
      return q.wildcard
        ? `regexp_matches(${col}, ${sqlStr(q.reSource)})`
        : `${col} LIKE ${sqlStr('% ' + q.nums.join(' ') + ' %')}`
    },
    // WHERE 条件数组(作用于给定列, 通常 'paths_blob')
    sqlConds(col) {
      const c = []
      if (q.hasInclude) c.push(q.wildcard
        ? `regexp_matches(${col}, ${sqlStr(q.reSource)})`
        : `${col} LIKE ${sqlStr('% ' + q.nums.join(' ') + ' %')}`)
      for (const x of q.excludes) c.push(`${col} NOT LIKE ${sqlStr('% ' + x + ' %')}`)
      return c
    },
    // 旧数据回退：代表路径命中 include 时置顶。新数据不再用它判断主导性。
    sqlBest(bestCol) {
      if (!q.hasInclude) return null
      return q.wildcard
        ? `regexp_matches(${bestCol}, ${sqlStr(q.reSource)})`
        : `${bestCol} LIKE ${sqlStr('% ' + q.nums.join(' ') + ' %')}`
    },
    // 单条路径(asn 数组)是否命中 include 序列 — 抽屉里高亮用
    test(asns) { return re ? re.test(' ' + (asns || []).join(' ') + ' ') : true },
    // 路径字符串(best_path, 已带首尾空格)是否命中 include
    testStr(s) { return re && s ? re.test(s) : false },
    // 状态栏可读摘要
    summary() {
      const parts = []
      if (q.ixAny) parts.push('ix:*')
      for (const term of q.ixTerms) parts.push(term.includes(' ') ? `ix:"${term}"` : `ix:${term}`)
      for (const asn of q.rsAsns) parts.push('rs:' + asn)
      if (q.hasInclude) parts.push(q.include.map(t => t === '*' ? '*' : typeof t === 'object' ? '?'.repeat(t.q) : t).join(' '))
      for (const x of q.excludes) parts.push('!' + x)
      return parts.join(' ')
    },
  }
}
export function truncToTier1(asns, v6 = false) {
  // 从最上游(数组头)往下找**第一个** Tier-1, 保留它到 origin 的整段 ⇒ 图的末端(最上游列)恒为 Tier-1,
  // 且经多个 Tier-1 转接的链完整保留(如 1299→174→origin、3549→3356→174→origin);
  // origin 之上、最上游 Tier-1 之前的非 Tier-1(IXP/小上游)被裁掉, 以保证「末端为 Tier-1」。
  for (let i = 0; i < asns.length; i++) if (isTier1(asns[i], v6)) return asns.slice(i)
  return asns.length > 1 ? asns.slice(1) : asns
}

// 区间 [{s,e}] -> 最简 CIDR (不用位运算防 32 位溢出; BigInt 转 Number)
export function rangesToCidrs(segs) {
  const out = []
  const merged = Array.from(segs || []).map(o => [Number(o.s), Number(o.e)]).sort((a, b) => a[0] - b[0])
  for (let [s, e] of merged) {
    while (s <= e) {
      let size = 1, plen = 32
      while (plen > 0) {
        const ns = s - (s % (size * 2))
        if (ns !== s || s + size * 2 - 1 > e) break
        size *= 2; plen--
      }
      out.push(`${int2ip(s)}/${plen}`)
      s += size
    }
  }
  return out
}
