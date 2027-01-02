// 搜索 / insight 逻辑 (从 web_ref/app.js 移植), 结果写入 S。
import { S } from './store.svelte.js'
import { t } from './i18n.js'
import { q, queryPage, rsQueryPage, rpList, pathsFileFor, pathsearchFilesForOrigin, pathsearchFilesForOrigins,
  byoriginFilesForOrigin, byoriginFilesForOrigins, originCountsFiles,
  prefixesFilesForRange, irrFilesForRange,
  assetSetFiles, assetSetFilesForKey, assetMemberFilesForKey, assetMemberOfFilesForKey, asnNeighFilesForAsn,
  asnPoliciesFilesForAsn,
  peeringdbFiles, peeringdbNetFilesForAsn, peeringdbNetixlanFilesForAsn, peeringdbNetixlanFilesForIx,
  peeringdbNetfacFilesForAsn, peeringdbIxFilesForIx, peeringdbIxlanFilesForIx, peeringdbIxfacFilesForIx,
  ensureEngine, ensureBasic, ensureMeta, ensureCities, refreshMeta } from './db.js'
import { lookup, presence, keyed, read, matchingPrefixes, matchingPaths } from './light.js'
import { resolveDns } from './dns.js'
import { features } from './site.js'
import { progressBegin, progressSet, progressFinish, progressAbort } from './progress.js'
import {
  int2ip, parseSeq, sqlStr, ccLabel, regionName, lowCut, lowCutFor, isLowVis, asnName, classifyQuery,
  asnsMatchingName, compilePathQuery, ip2range, ip6Range, parseBest, placeLabel, classifyRelation, isTier1,
  registrableDomain, RS_CLEAN_PATH_SQL,
} from './bgp.js'

const NAME_CAP = 200   // AS 名称命中的 origin ASN 上限(过多则提示精确化)

// family 单选(S.filters.fam: 'all'|'4'|'6')过滤分片清单: v6 文件路径含 '_v6/'(geo_v6/、pathsearch_v6/)。
function byFam(files) {
  const fam = S.filters?.fam || 'all'
  if (fam === '4') return (files || []).filter(f => !f.includes('_v6/'))
  if (fam === '6') return (files || []).filter(f => f.includes('_v6/'))
  return files || []
}

let _ccMap = { lang: null, map: null }
function ccMap() {
  if (_ccMap.lang === S.lang && _ccMap.map) return _ccMap.map
  const m = {}
  ;(S.meta?.countries || []).forEach(c => { m[ccLabel(c.cc).toLowerCase()] = c.cc; m[c.cc.toLowerCase()] = c.cc })
  _ccMap = { lang: S.lang, map: m }
  return m
}
export function resolveCC(v) {
  v = (v || '').trim(); if (!v) return null
  return ccMap()[v.toLowerCase()] || (/^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null)
}

// Keep one window of ranked AS_PATH results, keyed by versioned source and
// filters. Keep the extra row used to decide whether another page exists.
let lastPathPage
const PATH_WINDOW = 5000
function pathCacheHit(table, limit, off) {
  const key = JSON.stringify(table)
  const hit = lastPathPage
  if (hit?.key === key && off >= hit.off &&
      (hit.complete || off + limit <= hit.off + hit.rows.length)) {
    return hit.rows.slice(off - hit.off, off - hit.off + limit)
  }
  return null
}
async function pathPage(table, limit, off, stale, report, onPartial, previewLimit = limit) {
  const hit = pathCacheHit(table, limit, off)
  if (hit) return hit
  if (limit > PATH_WINDOW + 1) return queryPage(table, limit, off, stale, report, onPartial, previewLimit)
  const rows = await queryPage(table, PATH_WINDOW + 1, off, stale, report, onPartial, previewLimit)
  if (!stale()) lastPathPage = { key: JSON.stringify(table), off, rows, complete: rows.length <= PATH_WINDOW }
  return rows.slice(0, limit)
}

// A newer search supersedes a pending scan. Ignore stale progress and results.
let searchGen = 0
function cancelSearch() {
  searchGen++
  S.scanStatus = ''
  S.streaming = false
  if (S.ready && S.busy) progressAbort()
}

// 流式预览窗口：首批最多填满 60 行，后续每批把最新到达的最多 24 行插到列表最上方，形成可见的下推效果。
const STREAM_MAX_ROWS = 60
const STREAM_BATCH_ROWS = 24
function prependStreamRows(fresh, limit) {
  if (!fresh.length) return
  const cap = Math.min(limit, STREAM_MAX_ROWS)
  const take = S.rows.length ? Math.min(cap, STREAM_BATCH_ROWS) : cap
  S.rows = [...fresh.slice(0, take), ...S.rows].slice(0, cap)
}

function formatRsRows(rows) {
  rows.forEach(r => {
    r.rs_asns = r.rs_path ? String(r.rs_path).split(' ').map(Number).filter(Boolean) : []
    r.rs_ix_count = Number(r.rs_ix_count) || 1
    r._best = false
  })
  return rows
}

function formatSearchRows(rows, pq, weightedPath) {
  rows.forEach(r => {
    if (weightedPath) {
      r.matched_peers = Number(r.matched_peers) || 0
      r.observed_peers = Number(r.observed_peers) || 0
      r.match_ratio = r.observed_peers ? r.matched_peers / r.observed_peers : 0
      r._dominant = r.matched_peers * 2 > r.observed_peers
      r._best = r._dominant // 兼容行高亮 class；语义已改为「多数观测匹配」
    } else {
      r._best = !!(pq.hasInclude && pq.testStr(r.best_path))
    }
  })
  rows.sort((a, b) => weightedPath
    ? cmpBy('match_ratio', -1, a, b) || cmpBy('matched_peers', -1, a, b) || cmpBy('n_paths', -1, a, b)
    : (pq.hasInclude ? (b._best ? 1 : 0) - (a._best ? 1 : 0) : 0) || cmpBy('n_paths', -1, a, b))
  return rows
}

let _timer = null
// 当前表格搜索(global/country/subnet)的 SQL 片段缓存, 供「数据导出」无 offset、大上限地复用整套查询。
// 仅这三种模式置之; domain/asset/空 置 null(导出按钮随之不可用)。
let _tableQuery = null
// 详情面板请求代数: 每次切换前缀/ASN/域名、关闭或切视图递增。后台子查询(memberOf/peeringdb/neighbors/irr)
// 入队与写回前校验代数, 过期即退出, 避免堵塞单线程 DuckDB worker。
let _detailGen = 0
const nextDetailGen = () => ++_detailGen
// 最近一次纯 origin ASN 搜索(无 cc/path/offset、含低可见)的 byorigin 结果缓存, 供 showAsn 复用免二次查表。
let _lastOriginCache = null   // { asn, fam, ver, rows }
// 当前 S.rows 生成时的 meta.version: 数据后台刷新后若左侧表未重搜, 点击行时据此直接按 prefix 定位新 pid。
let _rowsVer = ''
// Network Policies 缓存:
// 1) _asnPolicyCache: ver:asn -> parsed policy[] (最多保留 32 个 ASN)
// 2) _policyRowsCache: 当前左侧策略视图按 policy_id 分桶好的全量行(非 Proxy, 避免大数组进 Svelte $state)
const _asnPolicyCache = new Map()
let _policyRowsCache = null   // { asn, cc, city, fam, inclLow, ver, byPolicy: Map<number, {v4: [], v6: []}> }

function _safeJson(s, fallback) {
  if (!s) return fallback
  if (typeof s !== 'string') return s
  try { return JSON.parse(s) } catch { return fallback }
}

function parsePolicyRow(r) {
  return {
    origin_asn: Number(r.origin_asn),
    policy_id: Number(r.policy_id),
    policy_key: String(r.policy_key || ''),
    via_asns: _safeJson(r.via_asns, []),
    upstreams: _safeJson(r.upstreams, []),
    n_v4: Number(r.n_v4 || 0),
    n_v6: Number(r.n_v6 || 0),
    n_total: Number(r.n_total || 0),
    all_v4: Number(r.n_v4 || 0),
    all_v6: Number(r.n_v6 || 0),
    low_vis: !!r.low_vis,
    direct_peering: !!r.direct_peering,
    is_other: !!r.is_other,
    geo_hint: _safeJson(r.geo_hint, null),
    graph_paths: _safeJson(r.graph_paths, []),
  }
}

export async function loadAsnPolicies(asn, stale) {
  asn = +asn
  if (!S.meta?.has_policies || !Number.isFinite(asn)) return []
  const ck = `${S.meta.version || ''}:${asn}`
  if (_asnPolicyCache.has(ck)) return _asnPolicyCache.get(ck)
  const files = asnPoliciesFilesForAsn(asn)
  if (!files.length) return []
  try {
    const raw = await lookup(
      () => keyed(files, 'origin_asn', asn),
      () => q(`SELECT * FROM ${rpList(files)} WHERE origin_asn=${asn} ORDER BY policy_id`, stale),
      stale,
    )
    if (stale?.()) return []
    const parsed = (raw || []).map(parsePolicyRow).sort((a, b) => a.policy_id - b.policy_id)
    if (_asnPolicyCache.size >= 32) _asnPolicyCache.delete(_asnPolicyCache.keys().next().value)
    _asnPolicyCache.set(ck, parsed)
    return parsed
  } catch (e) {
    console.warn('loadAsnPolicies failed', asn, e)
    return []
  }
}

// 同步读取当前内存桶缓存中的某 policy_id 行(零异步/零闪烁); 未命中返回 null。
export function peekPolicyGroupRows(asn, policyId) {
  asn = +asn; policyId = +policyId
  const f = S.filters
  const fam = f.fam || 'all', inclLow = !!f.incllow, ver = S.meta?.version || ''
  const cc = resolveCC(f.cc) || '', city = (f.city || '').trim()
  if (_policyRowsCache
      && _policyRowsCache.asn === asn
      && _policyRowsCache.cc === cc
      && _policyRowsCache.city === city
      && _policyRowsCache.fam === fam
      && _policyRowsCache.inclLow === inclLow
      && _policyRowsCache.ver === ver) {
    return _policyRowsCache.byPolicy.get(policyId) || { v4: [], v6: [] }
  }
  return null
}

// 获取当前策略分组上下文中某 policy_id 的 { v4, v6 } 行数组(先走内存桶缓存，未命中则按需查 byorigin)。
export async function getPolicyGroupRows(asn, policyId) {
  const hit = peekPolicyGroupRows(asn, policyId)
  if (hit) return hit
  asn = +asn; policyId = +policyId
  const f = S.filters
  const inclLow = !!f.incllow
  const psAll = S.meta?.has_byorigin ? byoriginFilesForOrigin(asn) : null
  const psFiles = psAll ? byFam(psAll) : []
  if (!psFiles.length) return { v4: [], v6: [] }
  const all = await lookup(
    () => originRows(psFiles, asn),
    () => q(`SELECT pid, prefix, cc, origin_asn,${S.meta?.has_rpki ? ' rpki,' : ''}${S.meta?.has_irr ? ' irr,' : ''}${S.meta?.has_n_origins ? ' n_origins,' : ''} policy_id, n_paths, best_path FROM ${rpList(psFiles)} WHERE origin_asn=${asn} AND policy_id=${policyId} ORDER BY n_paths DESC`),
  )
  const v4 = [], v6 = []
  for (const r of all) {
    if (Number(r.policy_id || 0) !== policyId) continue
    const is6 = (r.prefix || '').includes(':')
    if (!inclLow && r.n_paths < Math.ceil(lowCutFor(is6))) continue
    ;(is6 ? v6 : v4).push(r)
  }
  return { v4, v6 }
}

function buildPolicyBuckets(rows, policies, { asn, cc, city, fam, inclLow }) {
  const byPolicy = new Map()
  for (const r of rows) {
    const pidId = Number(r.policy_id || 0)
    if (!pidId) continue
    let bucket = byPolicy.get(pidId)
    if (!bucket) { bucket = { v4: [], v6: [] }; byPolicy.set(pidId, bucket) }
    ;((r.prefix || '').includes(':') ? bucket.v6 : bucket.v4).push(r)
  }
  const items = []
  let totalPrefixes = 0
  for (const p of policies) {
    const b = byPolicy.get(p.policy_id)
    const n4 = b ? b.v4.length : 0
    const n6 = b ? b.v6.length : 0
    const nt = n4 + n6
    if (nt <= 0) continue
    totalPrefixes += nt
    items.push({ ...p, n_v4: n4, n_v6: n6, n_total: nt })
  }
  items.sort((a, b) => (b.n_total - a.n_total) || (a.policy_id - b.policy_id))
  _policyRowsCache = { asn, cc: cc || '', city: city || '', fam, inclLow, ver: S.meta?.version || '', byPolicy }
  return items.length ? { asn, cc: cc || '', city: city || '', items, totalPrefixes, loading: false } : null
}

// 打开策略详情抽屉(聚合路由图 + 上游占比/Prepend 明细)
export async function showPolicy(asn, policyOrKey, { push = true } = {}) {
  asn = +asn
  const gen = nextDetailGen()
  S.selectedPid = null
  S.insight = null
  let pol = typeof policyOrKey === 'object' ? policyOrKey : null
  if (!pol) {
    S.detailKind = 'policy'
    S.policyView = { asn, name: asnName(asn), policy: null, loading: true }
    const list = await loadAsnPolicies(asn, () => gen !== _detailGen)
    if (gen !== _detailGen) return
    pol = list.find(x => x.policy_key === String(policyOrKey) || String(x.policy_id) === String(policyOrKey))
    if (!pol) { showAsn(asn); return }
  }
  S.detailKind = 'policy'
  S.policyView = { asn, name: asnName(asn), policy: pol, loading: false }
  if (push && S.view !== 'trace' && S.view !== 'whois') {
    go(`/${asn}?policy=${encodeURIComponent(pol.policy_key)}`)
  }
}

// 一键导出指定策略组下的全量前缀(复用 ExportModal)
export async function openPolicyExport(asn, policy) {
  if (!policy) return
  const { v4, v6 } = await getPolicyGroupRows(asn, policy.policy_id)
  const rows = [...v4, ...v6]
  const cc = resolveCC(S.filters.cc) || ''
  const cols = cc
    ? `pid, prefix, city, province, plen, origin_asn,${S.meta?.has_rpki ? ' rpki,' : ''}${S.meta?.has_irr ? ' irr,' : ''}${S.meta?.has_n_origins ? ' n_origins,' : ''} n_paths, segs, best_path`
    : `pid, prefix, cc, origin_asn,${S.meta?.has_rpki ? ' rpki,' : ''}${S.meta?.has_irr ? ' irr,' : ''}${S.meta?.has_n_origins ? ' n_origins,' : ''} n_paths, best_path`
  S.exportOverride = {
    asn: +asn,
    policy,
    rows,
    cc,
    cols,
  }
  S.exportOpen = true
}
export function scheduleSearch(ms = 700) { clearTimeout(_timer); _timer = setTimeout(runSearch, ms) }
export function searchNow() { clearTimeout(_timer); runSearch() }

export async function runSearch(keepPage = false, { forceOpenAsn = false, _retried = false } = {}) {
  if (!S.meta) return
  cancelSearch()
  const gen = searchGen
  const stale = () => gen !== searchGen
  if (!keepPage) S.page = 0          // 新搜索归首页; 翻页(gotoPage)调 runSearch(true) 保留 S.page
  S.dataStale = false
  if (!keepPage && !_retried) {
    await refreshMeta().catch(() => false)
    if (stale()) return
  }
  _tableQuery = null                 // 默认清空; 仅 global/country/subnet 分支重新缓存
  S.policies = null
  _policyRowsCache = null
  const f = S.filters
  // 精确框(子网/express)优先：非空即抢占，其余筛选忽略(并在 UI 禁用)。
  const probe = classifyQuery(f.ip)
  // 域名 -> DNS 解析视图(左:记录, 右:域名详情面板); 抢占其它一切, 自成一支。
  // 域名: peeras 走 DoH 解析视图; dn42(无 DoH)直接展示 registry 域名 whois。
  if (probe.kind === 'domain') return features.dns ? runDns(probe.domain) : runDomainWhois(probe.domain)
  if (probe.kind === 'asset') return runAsSet(probe.key)   // as-set -> 左侧嵌套列表视图
  S.dns = null; S.asset = null   // 离开 DNS / as-set 模式: 清空, 主内容区回到结果表
  if (probe.kind === 'ipv6' || probe.kind === 'ipv4') {
    S.subject = null
    return runSubnet(probe, f, stale)
  }
  const boxAsn = probe.kind === 'asn' ? probe.asn : null   // 纯数字 -> origin AS, 可与国家/城市/AS_PATH 叠加

  // AS 名称搜索: 含字母的查询(name), 或带点但非合法 IP 的串(text, 如 amazon.com) -> 反推匹配的 origin ASN
  // (可能多个), 作为 origin 过滤集。
  let nameHit = null
  const nameQ = probe.kind === 'name' ? probe.q : (probe.kind === 'text' ? f.ip.trim() : null)
  if (nameQ != null) {
    S.subject = null
    nameHit = asnsMatchingName(nameQ, NAME_CAP)
    if (!nameHit.asns.length) {
      S.rows = []; S.mode = 'global'
      S.msg = (S.lang === 'zh' ? `无 ASN 名称匹配 “${nameQ}”` : `no ASN name matches “${nameQ}”`)
      return
    }
  }

  const cc = resolveCC(f.cc)
  const pq = compilePathQuery(f.path)       // AS_PATH 查询(支持 * ? ! 通配/排除); empty=无 path 条件
  const hasPath = !pq.empty
  // origin 过滤集: 来自纯数字框(单个) 或 名称反查(多个); null=不过滤 origin。
  // person 筛选(dn42, 取代国家/地区): 选定 person -> 用其 origin ASN 集合走全表 origin 过滤(复用 pathsearch)。
  let personAsns = null, personName = null
  if (f.person && f.person.trim()) {
    const p = (S.meta?.persons || []).find(x => x.id === f.person.trim())
    personAsns = p ? p.asns : []
    personName = p ? (p.name || p.id) : f.person.trim()
  }
  const originAsns = boxAsn != null ? [boxAsn] : (nameHit ? nameHit.asns : (personAsns || null))
  const city = (f.city || '').trim()
  const limit = Math.max(1, parseInt(f.limit || '500', 10))
  const inclLow = !!f.incllow

  // 精确框是 ASN 时: 设为「主体」并在需要时展开右侧 ASN 详情面板(去重: 不再与 applyRoute/openInRouting 二次调用)。
  // 纯 origin 搜索(无 cc/path/offset、含低可见)可把本次 byorigin 行直接复用给 showAsn, 免二次查询 byorigin。
  const canReuseOrigin = boxAsn != null && !cc && !hasPath && (S.page || 0) === 0 && inclLow
  let deferredAsnGen = null
  if (boxAsn == null) {
    S.subject = null
  } else {
    const alreadyShowing = S.subject?.kind === 'asn' && S.subject.id === boxAsn && !!S.detailKind
    S.subject = { kind: 'asn', id: boxAsn }
    const needShowAsn = forceOpenAsn
      ? (S.detailKind !== 'asn' || S.asnView?.asn !== boxAsn || !!S.asnView?.error)
      : (!isMobileViewport() && !alreadyShowing)
    if (needShowAsn) {
      if (canReuseOrigin) {
        // 先置 loading 态与 URL(保持 #seo-shell 等待与同步 URL 语义), 等下方 byorigin 返回后直接复用行数据调 showAsn
        deferredAsnGen = nextDetailGen()
        S.detailKind = 'asn'
        S.selectedPid = null
        S.insight = null
        S.asnView = { asn: boxAsn, name: asnName(boxAsn), loading: true }
        if (S.view !== 'trace' && S.view !== 'whois') go('/' + boxAsn)
      } else {
        showAsn(boxAsn)
      }
    }
  }

  // MOAS 角标列: geo/pathsearch 的 n_origins 是新增列, 旧数据无 -> 由 meta.has_n_origins 门控, 缺标志即不 SELECT
  // (避免新前端 + 旧数据 SELECT 缺列报错; 下次刷新后自动点亮)。结尾留空格以拼进列表。
  const moasCol = S.meta?.has_n_origins ? ' n_origins,' : ''
  // RPKI/IRR 状态列(门控: 旧数据无此列不 SELECT)。结尾留逗号以拼进列表。
  const statSel = (S.meta?.has_rpki ? ' rpki,' : '') + (S.meta?.has_irr ? ' irr,' : '')
  const wantPolicy = boxAsn != null && !hasPath && !!S.meta?.has_policies
  const polCol = wantPolicy ? ' policy_id,' : ''
  const policyPromise = wantPolicy ? loadAsnPolicies(boxAsn, stale) : null

  // ── IX Route Server 过滤分支(ix:* / ix:<名> / rs:<ASN>) ──
  // 直接扫轻量 rs_paths(15MB) 再联表 prefixes(15MB)，无需扫 300MB+ pathsearch，也不污染主 AS_PATH 语义。
  if (pq.hasRs) {
    const rsFiles = S.meta?.files?.rs_paths || []
    const prefixFiles = byFam([...(S.meta?.files?.prefixes || []), ...(S.meta?.files?.prefixes_v6 || [])])
    if (!rsFiles.length || !prefixFiles.length) {
      S.rows = []; S.more = false; S.mode = cc ? 'country' : 'global'
      S.msg = t('rs_search_empty')
      return
    }
    const rsParts = [pq.sqlRsCond(), pq.sqlRsPathCond(RS_CLEAN_PATH_SQL)].filter(x => x && x !== 'TRUE')
    const rsWhere = rsParts.length ? rsParts.join(' AND ') : 'TRUE'
    const pw = []
    if (cc) {
      pw.push(`cc = ${sqlStr(cc)}`)
      if (city) {
        const cities = S.cities || S.meta?.cities || await ensureCities()
        if (stale()) return
        if (cities?.[cc]) pw.push(`city = ${sqlStr(city)}`)
      }
    }
    if (originAsns) pw.push(originAsns.length === 1 ? `origin_asn = ${originAsns[0]}` : `origin_asn IN (${originAsns.join(',')})`)
    if (!inclLow) pw.push(`n_paths >= (CASE WHEN prefix LIKE '%:%' THEN ${Math.ceil(lowCutFor(true))} ELSE ${Math.ceil(lowCutFor(false))} END)`)
    const prefixCols = `pid, prefix, cc, province, city, origin_asn,${statSel}${moasCol} n_paths`
    const off = (S.page || 0) * limit
    const report = (done, total) => {
      if (stale()) return
      S.scanStatus = `${t('scanning_path')} · ${done}/${total}`
      progressSet(done / total)
    }
    const targetMode = cc ? 'country' : 'global'
    const previewCap = Math.min(limit, STREAM_MAX_ROWS)
    const onPartial = (part) => {
      if (stale()) return
      const fresh = formatRsRows(part.slice(0, previewCap))
      if (!fresh.length) return
      S.mode = targetMode
      S.sortKey = 'n_paths'; S.sortDir = -1
      prependStreamRows(fresh, limit)
    }
    let res
    try {
      S.streaming = true
      if (rsFiles.length + prefixFiles.length > 1) { S.rows = []; S.more = false; S.selectedPid = null }
      S.scanStatus = S.ready ? t('scanning_path') : t('preparing_path')
      if (!S.ready) await ensureEngine()
      if (stale()) return
      S.msg = t('querying')
      progressBegin()
      res = await rsQueryPage({
        rsFiles, prefixFiles, rsWhere, cleanPathExpr: RS_CLEAN_PATH_SQL,
        prefixWhere: pw.join(' AND '), prefixCols,
        order: 'rs_ix_count DESC, n_paths DESC, pid',
        limit: limit + 1, offset: off, previewLimit: previewCap,
      }, stale, report, onPartial)
      if (stale()) return
    } catch (e) {
      if (stale()) return
      if (!_retried && await refreshMeta({ force: true }).catch(() => false)) {
        if (!stale()) return runSearch(keepPage, { forceOpenAsn, _retried: true })
        return
      }
      S.rows = []; S.more = false; S.msg = `${t('query_failed')}: ${e.message}`
      return
    } finally {
      if (!stale()) {
        S.streaming = false
        S.scanStatus = ''
        if (res) progressFinish()
        else progressAbort()
      }
    }
    let rows = res.rows || []
    const more = rows.length > limit; if (more) rows = rows.slice(0, limit)
    S.more = more
    S.rows = formatRsRows(rows)
    _rowsVer = S.meta?.version || ''
    S.mode = targetMode
    S.sortKey = 'n_paths'; S.sortDir = -1
    const N = `${rows.length}${more ? '+' : ''}`
    const scope = cc ? `${ccLabel(cc)}${city ? ' · ' + city : ''}` : t('global')
    const oTxt = originAsns ? ` · ${originLabel(originAsns, nameHit, nameQ, personName)}` : ''
    S.msg = (S.lang === 'zh'
      ? `${scope}：显示 ${N} 个前缀${oTxt} · RS [${pq.summary()}]` + (!inclLow ? ' · 已隐藏低可见' : '')
      : `${scope}: ${N} prefixes${oTxt} · RS [${pq.summary()}]` + (!inclLow ? ' · low-vis hidden' : ''))
    return
  }

  const w = []
  let originFiles, scanFileCount = 0
  let fromExpr, cols, isGlobal = false
  if (cc) {
    // 国家视图: v4 + v6 geo working-set 一起读(schema 一致, segs 均为 CIDR 串列表), 显示层合并。
    // 受 family 单选(f.fam: all/4/6)约束: byFam 只留对应 family 的分片。
    const geoFiles = byFam([...(S.meta?.files?.geo?.[cc] || []), ...(S.meta?.files?.geo_v6?.[cc] || [])])
    if (!geoFiles.length) { S.rows = []; S.mode = 'country'; S.msg = t('no_data_cc'); return }
    scanFileCount = geoFiles.length
    fromExpr = rpList(geoFiles)
    cols = `pid, prefix, city, province, plen, origin_asn,${statSel}${moasCol}${polCol} n_paths, segs, best_path`
    if (city) {
      if (hasPath) S.scanStatus = t('querying')
      const cities = S.cities || S.meta?.cities || await ensureCities()
      if (stale()) return
      if (cities?.[cc]) w.push(`city = ${sqlStr(city)}`)
    }
  } else {
    if (!hasPath && !originAsns) { S.rows = []; S.mode = 'prompt'; S.msg = ''; return }
    isGlobal = true
    // 纯 origin 过滤(有 originAsns 且无 AS_PATH 子串)走 byorigin 轻量分片(无 paths_blob, 文件/footer ~10×↓);
    // 含 AS_PATH 子串(需 paths_blob)或纯 path 搜索仍走 pathsearch。缺 byorigin(旧数据)回退 pathsearch。
    const useBy = originAsns && !hasPath && S.meta?.has_byorigin
    const psAll = useBy ? byoriginFilesForOrigins(originAsns)
      : originAsns ? pathsearchFilesForOrigins(originAsns) : pathsearchFilesForOrigin(null)
    const psFiles = psAll === null ? [] : byFam(psAll)   // family 单选过滤
    if (!psFiles.length) {   // 无覆盖分片(origin 不在库, 或被 family 过滤空) -> 空结果, 不下任何文件
      S.rows = []; S.mode = 'global'
      const lbl = originLabel(originAsns, nameHit, nameQ, personName)
      S.msg = (S.lang === 'zh' ? `全表：显示 0 个前缀 · ${lbl}` : `global: 0 prefixes · ${lbl}`)
      if (canReuseOrigin) {
        _lastOriginCache = { asn: boxAsn, fam: f.fam || 'all', ver: S.meta?.version || '', rows: [] }
        if (deferredAsnGen != null && deferredAsnGen === _detailGen) showAsn(boxAsn, { prefetchedPrefixes: [], gen: deferredAsnGen })
      }
      return
    }
    if (useBy) originFiles = psFiles
    scanFileCount = psFiles.length
    fromExpr = rpList(psFiles)
    cols = `pid, prefix, cc, origin_asn,${statSel}${moasCol}${polCol} n_paths, best_path`
  }
  // 新数据按「所有匹配路径的 peer 观测权重 / 本前缀导出观测权重」判断主导性。不能用某一条
  // 完整代表路径代替全球 peer 分布：不同观察者的左侧 AS 天然会把同一主流走廊拆成许多路径。
  const weightedPath = hasPath && !!S.meta?.has_path_weights
  let matchExpr = null
  if (weightedPath) {
    matchExpr = pq.sqlMatchedPeers('paths_blob')
    const quick = pq.sqlIncludeCond('paths_blob')
    if (quick) w.push(quick)
    w.push(`(${matchExpr}) > 0`)
    cols += `, ${matchExpr} AS matched_peers, observed_peers`
  } else if (hasPath) {
    for (const c of pq.sqlConds('paths_blob')) w.push(c)
  }
  if (originAsns) w.push(originAsns.length === 1 ? `origin_asn = ${originAsns[0]}` : `origin_asn IN (${originAsns.join(',')})`)
  // MOAS: pathsearch 现按 (前缀,origin) 多行 -> 纯 AS_PATH 搜索(不按 origin)需 is_primary 去重回每前缀一行;
  // 按 origin 搜索时不去重(要的就是该 origin 那行, 含次要 origin)。仅新数据(has_moas)有此列。
  if (isGlobal && !originAsns && S.meta?.has_moas) w.push('is_primary')
  // 低可见阈值按 family 取(结果可能混 v4+v6): prefix 含 ':' 用 v6 阈值, 否则 v4。
  if (!inclLow) w.push(`n_paths >= (CASE WHEN prefix LIKE '%:%' THEN ${Math.ceil(lowCutFor(true))} ELSE ${Math.ceil(lowCutFor(false))} END)`)
  const bestExpr = !weightedPath && pq.sqlBest('best_path')
  const ranking = weightedPath
    ? 'matched_peers::DOUBLE / NULLIF(observed_peers, 0) DESC, matched_peers DESC, n_paths DESC'
    : (bestExpr ? `(${bestExpr}) DESC, ` : '') + 'n_paths DESC'
  // Stable tie breaks keep equal scores on the same page across batch boundaries.
  const order = hasPath || cc ? ranking + (cc ? ', pid, city, province' : ', pid') : ranking
  const where = w.join(' AND ')
  const off = (S.page || 0) * limit
  const table = { src: fromExpr, where, cols, order, cc: cc || '', ranked: true }
  const report = (done, total) => {
    if (stale()) return
    S.scanStatus = `${t('scanning_path')} · ${done}/${total}`
    progressSet(done / total)
  }
  const targetMode = cc ? 'country' : 'global'
  const cachedPath = hasPath && !!pathCacheHit(table, limit + 1, off)
  const previewCap = Math.min(limit, STREAM_MAX_ROWS)
  const onPartial = (part) => {
    if (stale()) return
    const fresh = formatSearchRows(part.slice(0, previewCap), pq, weightedPath)
    if (!fresh.length) return
    S.mode = targetMode
    S.sortKey = weightedPath ? 'match_ratio' : 'n_paths'; S.sortDir = -1
    prependStreamRows(fresh, limit)
  }
  let rows, allOriginRows = null, geoPolicyRows = null
  try {
    if (!cachedPath) {
      S.streaming = true
      if (scanFileCount > 1) { S.rows = []; S.more = false; S.selectedPid = null }
    }
    if (hasPath) S.scanStatus = S.ready ? t('scanning_path') : t('preparing_path')
    // Finish the engine download before starting the scan's progress bar.
    if (!originFiles && !S.ready) await ensureEngine()
    if (stale()) return
    S.msg = t('querying')
    if (hasPath) progressBegin()
    else S.busy = true
    const sqlPage = () => hasPath
      ? pathPage(table, limit + 1, off, stale, report, onPartial, previewCap)
      : queryPage(table, limit + 1, off, stale, null, onPartial, previewCap)
    if (originFiles) {
      rows = await lookup(async () => {
        const all = await originRows(originFiles, boxAsn ?? originAsns.map(Number), (chunk) => {
          if (stale()) return
          const part = chunk
            .filter(r => inclLow || r.n_paths >= Math.ceil(lowCutFor(r.prefix.includes(':'))))
            .sort((a, b) => b.n_paths - a.n_paths)
          if (part.length) onPartial(part)
        })
        const filtered = all.filter(r => inclLow || r.n_paths >= Math.ceil(lowCutFor(r.prefix.includes(':'))))
        if (wantPolicy) allOriginRows = filtered
        return filtered.slice(off, off + limit + 1)
      }, async () => {
        if (wantPolicy) {
          const allSql = await queryPage(table, 100000, 0, stale, null, onPartial, previewCap)
          allOriginRows = allSql
          return allSql.slice(off, off + limit + 1)
        }
        return sqlPage()
      }, stale)
    } else if (wantPolicy && cc) {
      // 国家/城市 + 单 ASN: 一次拉全该地区下该 ASN 的全部行(通常远小于 5 万)，同时喂策略分组与表格分页
      const allGeo = await queryPage(table, 50000, 0, stale, null, onPartial, previewCap)
      geoPolicyRows = allGeo
      rows = allGeo.slice(off, off + limit + 1)
    } else {
      rows = await sqlPage()
    }
    if (stale()) return
    _tableQuery = table
  } catch (e) {
    if (stale()) return
    if (!_retried && await refreshMeta({ force: true }).catch(() => false)) {
      if (!stale()) return runSearch(keepPage, { forceOpenAsn, _retried: true })
      return
    }
    S.rows = []; S.msg = `${t('query_failed')}: ${e.message}`
    if (deferredAsnGen != null && deferredAsnGen === _detailGen) showAsn(boxAsn, { gen: deferredAsnGen })
    return
  } finally {
    if (!stale()) {
      S.streaming = false
      S.scanStatus = ''
      if (hasPath && rows) progressFinish()
      else progressAbort()
    }
  }
  const more = rows.length > limit; if (more) rows = rows.slice(0, limit)
  S.more = more
  S.rows = formatSearchRows(rows, pq, weightedPath)
  _rowsVer = S.meta?.version || ''
  S.mode = targetMode
  S.sortKey = weightedPath ? 'match_ratio' : 'n_paths'; S.sortDir = -1
  if (wantPolicy && policyPromise) {
    const pols = await policyPromise
    if (!stale() && pols.length) {
      const sourceRows = allOriginRows || geoPolicyRows || S.rows
      S.policies = buildPolicyBuckets(sourceRows, pols, {
        asn: boxAsn, cc, city, fam: f.fam || 'all', inclLow,
      })
    }
  }
  if (canReuseOrigin) {
    const prefetched = (limit >= 400 || !more) ? rows.slice(0, 400) : null
    if (prefetched) _lastOriginCache = { asn: boxAsn, fam: f.fam || 'all', ver: S.meta?.version || '', rows: prefetched }
    if (deferredAsnGen != null && deferredAsnGen === _detailGen) {
      showAsn(boxAsn, { prefetchedPrefixes: prefetched, gen: deferredAsnGen })
    }
  }

  const N = `${rows.length}${more ? '+' : ''}`
  const scope = cc ? `${ccLabel(cc)}${city ? ' · ' + city : ''}` : t('global')
  const oTxt = originAsns ? ` · ${originLabel(originAsns, nameHit, nameQ, personName)}` : ''
  const pTxt = hasPath ? (S.lang === 'zh'
    ? ` · path [${pq.summary()}]${weightedPath ? '（★=超过半数 peer 观测匹配）' : pq.hasInclude ? '（★=代表路径命中）' : ''}`
    : ` · path [${pq.summary()}]${weightedPath ? ' (★=matched by a majority of peer observations)' : pq.hasInclude ? ' (★=representative path matched)' : ''}`) : ''
  S.msg = (S.lang === 'zh'
    ? `${scope}：显示 ${N} 个前缀${oTxt}${pTxt}` + (!inclLow ? ' · 已隐藏低可见' : '')
    : `${scope}: ${N} prefixes${oTxt}${pTxt}` + (!inclLow ? ' · low-vis hidden' : ''))
}

// origin 过滤的人类可读标签: 名称搜索显示 “名称→N 个 ASN(列前几个)”, 纯数字显示单个 origin AS。
function originLabel(asns, nameHit, nameQ, personName) {
  if (personName) return (S.lang === 'zh' ? `person ${personName}` : `person ${personName}`)
  if (nameHit && nameQ) {
    const n = asns.length
    const head = asns.slice(0, 6).map(a => 'AS' + a).join(', ')
    const tail = (n > 6 || nameHit.more) ? '…' : ''
    return (S.lang === 'zh'
      ? `名称 “${nameQ}” → ${n}${nameHit.more ? '+' : ''} 个 origin (${head}${tail})`
      : `name “${nameQ}” → ${n}${nameHit.more ? '+' : ''} origins (${head}${tail})`)
  }
  return `origin AS${asns[0]}`
}

async function originRows(files, asn, onPartial) {
  const columns = ['pid', 'prefix', 'cc', 'origin_asn', 'n_paths', 'best_path']
  if (S.meta.has_n_origins) columns.push('n_origins')
  if (S.meta.has_rpki) columns.push('rpki')
  if (S.meta.has_irr) columns.push('irr')
  if (S.meta.has_policies) columns.push('policy_id')
  return (await keyed(files, 'origin_asn', asn, columns, onPartial)).sort((a, b) => b.n_paths - a.n_paths)
}

function prefixRows(start, end, v6, onPartial) {
  return matchingPrefixes(prefixesFilesForRange(start, end, v6), start, end, onPartial)
}

function pathRows(pid, bestFirst = false, stale) {
  const files = pathsFileFor(pid)
  return lookup(async () => {
    const rows = await matchingPaths(files, pid)
    return rows.slice().sort((a, b) => (bestFirst && Number(b.is_best) - Number(a.is_best))
      || a.path_len - b.path_len || b.n_peers - a.n_peers)
  }, () => q(`SELECT path_arr, path_arr_raw, path_len, n_peers, is_best FROM ${rpList(files)}
    WHERE pid=${pid} ORDER BY ${bestFirst ? 'is_best DESC, ' : ''}path_len ASC, n_peers DESC`, stale), stale)
}

async function runSubnet(r, f, stale) {
  S.msg = t('querying')
  const v6 = r.kind === 'ipv6'
  const { start, end, isCidr, plen } = r
  const label = (f.ip || '').trim() || (isCidr ? `${start}/${plen}` : `${start}`)
  // v6: 比较在 SQL 里做(start/end 是 BigInt -> 十进制串 + ::UHUGEINT); 不取回原始 ip 整数(JS 会丢精度)。
  const lit = v6 ? (x => `'${x}'::UHUGEINT`) : (x => `${x}`)
  const pxFiles = prefixesFilesForRange(start, end, v6)
  const src = rpList(pxFiles)
  if (v6 && !(S.meta?.files?.prefixes_v6 || []).length) { S.rows = []; S.mode = 'subnet'; S.msg = `${label} · ${t('no_cover')}`; showBareIp((f.ip || '').trim() || label, v6); return }
  // 区间重叠: 命中覆盖该范围的母段, 以及落在该范围内的更具体段。
  const w = [`ip_start <= ${lit(end)}`, `ip_end >= ${lit(start)}`]
  const cc = resolveCC(f.cc)
  if (cc) w.push(`cc = ${sqlStr(cc)}`)
  const city = (f.city || '').trim()
  if (city) w.push(`city = ${sqlStr(city)}`)
  if (!f.incllow) w.push(`n_paths >= ${Math.ceil(lowCutFor(v6))}`)
  const limit = Math.max(1, parseInt(f.limit || '500', 10))
  let rows
  S.busy = true   // 子网查询: 状态行转圈
  S.streaming = true
  if (pxFiles.length > 1) { S.rows = []; S.more = false; S.selectedPid = null }
  const previewCap = Math.min(limit, STREAM_MAX_ROWS)
  const onPartial = (part) => {
    if (stale?.()) return
    if (!part.length) return
    S.mode = 'subnet'
    prependStreamRows(part, limit)
  }
  try {
    const statSel = (S.meta?.has_rpki ? 'rpki, ' : '') + (S.meta?.has_irr ? 'irr, ' : '')
    const subCols = `pid, prefix, plen, ip_start, cc, city, origin_asn, ${statSel}n_origins, n_paths`
    const subWhere = w.join(' AND '), subOrder = 'plen DESC, ip_start'
    const off = (S.page || 0) * limit
    const subTable = { src, where: subWhere, cols: subCols, order: subOrder, cc: cc || '', ranked: true }
    const minPaths = f.incllow ? 0 : Math.ceil(lowCutFor(v6))
    rows = await lookup(async () => {
      const matches = await prefixRows(start, end, v6, (chunk) => {
        if (stale?.()) return
        const filtered = chunk.filter(x => (!cc || x.cc === cc) && (!city || x.city === city) && x.n_paths >= minPaths)
        if (filtered.length) onPartial(filtered)
      })
      return matches.filter(x => (!cc || x.cc === cc) && (!city || x.city === city) && x.n_paths >= minPaths)
        .slice(off, off + limit + 1)
    }, () => queryPage(subTable, limit + 1, off, stale, null, onPartial, previewCap), stale)
    if (stale?.()) return
    _tableQuery = subTable   // 供导出复用
  } catch (e) {
    if (stale?.()) return
    S.rows = []; S.msg = `${t('query_failed')}: ${e.message}`
    return
  } finally {
    if (!stale?.()) { S.busy = false; S.streaming = false }
  }
  const more = rows.length > limit; if (more) rows = rows.slice(0, limit)
  S.rows = rows; _rowsVer = S.meta?.version || ''; S.mode = 'subnet'; S.more = more
  const extra = [cc && ccLabel(cc), city, !f.incllow && (S.lang === 'zh' ? '隐藏低可见' : 'low-vis hidden')].filter(Boolean).join(' · ')
  const tail = extra ? ' · ' + extra : ''
  // 库内无任何覆盖行(含母段/更具体段)= 该 IP 不可见: 自动弹出「裸 IP」详情抽屉(WHOIS/RDAP/IRR, 无路径)。
  if (!rows.length) { S.msg = `${label}${tail} · ${t('no_cover')}`; showBareIp((f.ip || '').trim() || label, v6); return }
  S.msg = `${label} · ${rows.length}${more ? '+' : ''} ${t('subnet_done')}${tail}`
}

// ── DNS 解析(DoH) + A/AAAA 富集前缀/origin ASN ───────────────────────────────
// 一个 IP -> 库内覆盖它的最具体前缀 + origin ASN(供点击下钻到前缀/ASN 详情)。库内无覆盖则 prefix=null。
async function enrichIp(ip, v6) {
  const r = v6 ? ip6Range(ip) : ip2range(ip)
  if (!r) return { ip }
  if (v6 && !(S.meta?.files?.prefixes_v6 || []).length) return { ip }   // 无 v6 前缀数据集
  const src = rpList(prefixesFilesForRange(r.start, r.end, v6))
  const lit = v6 ? (x => `'${x}'::UHUGEINT`) : (x => `${x}`)
  try {
    // 覆盖该地址的前缀里取最具体(范围最小)那一条。
    const rows = await lookup(async () => (await prefixRows(r.start, r.end, v6))
      .filter(x => x.ip_start <= r.start && x.ip_end >= r.end),
    () => q(`SELECT pid, prefix, origin_asn, n_paths, cc, city, province FROM ${src}
      WHERE ip_start <= ${lit(r.start)} AND ip_end >= ${lit(r.end)}
      ORDER BY (ip_end - ip_start) ASC LIMIT 1`))
    const m = rows[0]
    if (m) return { ip, pid: m.pid, prefix: m.prefix, asn: m.origin_asn, n_paths: m.n_paths, cc: m.cc, city: m.city, province: m.province }
  } catch (e) { /* 富集失败不影响记录展示 */ }
  return { ip }
}

// 全球路由跟踪用: 给定一个 IP, 用库内 geo 数据集富集 cc/city/province + origin ASN/前缀。
// 元数据未就绪先 ensureMeta; 库内无覆盖 / 失败 -> 仅回 {ip}。
// 这是 geo-resolve.js 默认解析器的本地数据源(坐标另由 geo.js 质心补; 外部 geoip API 走可插拔接口)。
export async function geoEnrich(ip) {
  const s = (ip || '').trim()
  if (!s) return null
  const v6 = s.includes(':')
  try { await ensureMeta() } catch { return { ip: s } }
  try { return await enrichIp(s, v6) } catch { return { ip: s } }
}

// 只读: 给定 IP/前缀, 算出其去重路径经过的 Tier-1 路由图(供首页地球 doodle "画路由图")。
//   asns    = 路径里出现过的全部 Tier-1
//   entries = 各路径最上游(收集器侧)的第一个 Tier-1 —— 用户起点连向它们
//   adj     = 相邻 Tier-1 对(上游→朝前缀方向), 构成 Tier-1 间的链路结构
// 不改 S、不切视图; 引擎未就绪 / 无覆盖则全空。失败静默退化。
export async function routeTier1s(input) {
  const empty = { asns: [], entries: [], adj: [], origin_asn: null, prefix: null }
  const s = (input || '').trim()
  if (!s) return empty
  try { await ensureMeta() } catch { return empty }
  const v6 = s.includes(':')
  const r = v6 ? ip6Range(s) : ip2range(s)
  if (!r) return empty
  let m
  try { m = await enrichIp(s, v6) } catch (e) { return empty }
  if (!m || m.pid == null) return { ...empty, origin_asn: m?.asn ?? null, prefix: m?.prefix ?? null }
  let paths = []
  try { paths = await pathRows(m.pid) } catch (e) { /* ignore */ }
  const set = new Set(), entries = new Set(), adj = new Set()
  for (const p of paths) {
    const t1 = Array.from(p.path_arr || []).map(Number).filter(a => isTier1(a, v6))
    for (const a of t1) set.add(a)
    if (t1.length) entries.add(t1[0])
    for (let i = 0; i < t1.length - 1; i++) if (t1[i] !== t1[i + 1]) adj.add(t1[i] + '_' + t1[i + 1])
  }
  return { asns: [...set], entries: [...entries], adj: [...adj].map(x => x.split('_').map(Number)), origin_asn: m.asn, prefix: m.prefix }
}

// 首页自助探测: 给定用户来源 IP, 算出库内覆盖前缀 / origin ASN / 直接观测上游。
// 上游 = 各去重路径里 origin 前一跳的 AS(跳过 origin 自身的 prepend), 按经过的去重路径条数排序。
// 元数据未就绪先 ensureMeta; 库内无覆盖则 prefix/origin 为 null(前端按"无覆盖"展示)。失败静默退化。
export async function probeIp(ip) {
  const s = (ip || '').trim()
  if (!s) return null
  const v6 = s.includes(':')
  try { await ensureMeta() } catch { return { ip: s, v6 } }
  let m
  try { m = await enrichIp(s, v6) } catch (e) { return { ip: s, v6 } }
  await ensureBasic()
  // 地理: geo 库给到的城市级位置(国内到城市); cc='ZZ'/缺失视为无。
  const cc = m?.cc && m.cc !== 'ZZ' ? m.cc : ''
  const out = {
    ip: s, v6,
    prefix: m?.prefix ?? null,
    origin_asn: m?.asn ?? null,
    origin_name: m?.asn != null ? asnName(m.asn) : '',
    n_paths: m?.n_paths ?? 0,
    cc,
    loc: cc ? placeLabel(m.province, m.city, cc) : '',
    upstreams: [],
    paths: [],            // 该前缀的全部去重 AS_PATH(≤PATH_CAP), 供卡片堆展开看
  }
  if (m?.pid == null) return out
  let rows = []
  try {
    rows = await pathRows(m.pid, true)
  } catch (e) { /* ignore */ }
  const up = new Map()
  for (const p of rows) {
    const a = Array.from(p.path_arr || []).map(Number)
    // 展示用原始 path(含 prepend); 仅含 prepend 的行才带 path_arr_raw, 否则回退折叠后的 a。
    const araw = p.path_arr_raw ? Array.from(p.path_arr_raw).map(Number) : a
    out.paths.push({ asns: araw, len: Number(p.path_len) || araw.length, peers: Number(p.n_peers) || 0, best: !!p.is_best })
    if (a.length < 2) continue
    const origin = a[a.length - 1]
    let i = a.length - 2
    while (i >= 0 && a[i] === origin) i--      // 跳过 origin 自身 prepend
    if (i < 0) continue
    const u = a[i]
    if (u === origin || Number.isNaN(u)) continue
    up.set(u, (up.get(u) || 0) + 1)
  }
  out.upstreams = [...up.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 6)
    .map(([asn, n]) => ({ asn, name: asnName(asn), n }))
  return out
}

// 域名 -> DNS 解析视图。左侧主内容区(DnsView)显示记录, 右侧(桌面)自动展开域名详情面板(DomainDetail)。
export async function runDns(domain) {
  domain = String(domain || '').toLowerCase().replace(/\.$/, '')
  if (!domain) return
  _tableQuery = null   // DNS 视图非表格: 禁用导出
  S.mode = 'dns'
  S.rows = []; S.selectedPid = null
  setSubjectDomain(domain)            // 设主体 + 桌面端自动开域名详情面板
  go('/dns/' + domain)
  S.dns = { domain, loading: true }
  S.msg = (S.lang === 'zh' ? `正在解析 ${domain} 的 DNS…` : `Resolving DNS for ${domain}…`)
  let res
  try { res = await resolveDns(domain) }
  catch (e) { S.dns = { domain, error: e.message }; S.msg = (S.lang === 'zh' ? `DNS 解析失败：${e.message}` : `DNS failed: ${e.message}`); return }
  // 仍在看同一域名才写回(用户可能已切走)。
  if (S.dns?.domain !== domain) return
  const recsOf = ty => (res.types.find(x => x.type === ty)?.records) || []
  const aRecs = recsOf('A'), aaaaRecs = recsOf('AAAA')
  const [a, aaaa] = await Promise.all([
    Promise.all(aRecs.map(rec => enrichIp(rec.data, false).then(e => ({ ...rec, ...e })))),
    Promise.all(aaaaRecs.map(rec => enrichIp(rec.data, true).then(e => ({ ...rec, ...e })))),
  ])
  if (S.dns?.domain !== domain) return
  const others = res.types.filter(t => t.type !== 'A' && t.type !== 'AAAA')
  S.dns = { domain, status: res.status, a, aaaa, others, errors: res.errors }
  const n = a.length + aaaa.length + others.reduce((s, t) => s + t.records.length, 0)
  S.msg = (S.lang === 'zh'
    ? (res.status === 3 ? `${domain}：域名不存在（NXDOMAIN）` : `${domain}：${n} 条 DNS 记录 · DNS over HTTPS`)
    : (res.status === 3 ? `${domain}: NXDOMAIN` : `${domain}: ${n} DNS records · DNS over HTTPS`))
}

// ── as-set 嵌套列表(Phase 3): 左侧主内容区显示客户锥层级树, 点子 as-set 就地懒展开 ──────────────
const ASSET_SRC_PRIO = ['RIPE', 'APNIC', 'ARIN', 'AFRINIC', 'LACNIC', 'RIPE-NONAUTH', 'RADB', 'DN42']
// 择优: ① 先排掉空壳(0 成员的同名占位, 如 ARIN::AS-HURRICANE) ② 非空者按来源优先级(权威优先) ③ 再按成员数。
// 这样既避免默认落到空集合, 又在多个非空版本间偏好权威库; 其余版本仍列在「也登记于」供切换。
function pickBestAssetSource(cands) {
  const rank = s => { const i = ASSET_SRC_PRIO.indexOf(String(s).toUpperCase()); return i < 0 ? 99 : i }
  return [...cands].sort((a, b) =>
    (a.n_members ? 0 : 1) - (b.n_members ? 0 : 1)
    || rank(a.source) - rank(b.source)
    || (b.n_members - a.n_members))[0]
}

// 精确框输入 as-set 名(AS-FOO / AS123:AS-X / SOURCE::AS-X) -> 在左侧主内容区展开嵌套树。
export async function runAsSet(input) {
  const key = String(input || '').trim().toUpperCase()
  if (!key) return
  _tableQuery = null   // as-set 视图非表格: 禁用导出
  S.mode = 'asset'; S.rows = []; S.dns = null; S.selectedPid = null; S.subject = null
  closeDetailState()                       // as-set 是主内容(左), 关掉右侧子页
  S.asset = { input: key, loading: true }
  go('/asset/' + encodeURIComponent(key))
  S.msg = `as-set ${key} …`
  // 本数据集无 IRR as-set(has_asset=false / 无 asset_set 分片)时: 直接空态, 绝不构造 read_parquet([])
  // 空清单(DuckDB 会报 Binder Error)。与 loadMemberOf 的门控一致。
  if (!S.meta?.has_asset || !assetSetFiles().length) {
    S.asset = { input: key, unavailable: true }
    S.msg = (S.lang === 'zh' ? `as-set ${key}：本数据集未包含 IRR as-set` : `as-set ${key}: IRR as-set data not available`)
    return
  }
  try {
    let row, candidates = null
    const qualified = key.includes('::')
    const files = qualified ? assetSetFilesForKey(key) : assetSetFiles()
    const field = qualified ? 'set_key' : 'name'
    const columns = ['set_key', 'source', 'name', 'descr', 'n_members']
    const cands = files.length ? await lookup(
      async () => (await keyed(files, field, key, columns)).sort((a, b) => b.n_members - a.n_members),
      () => q(`SELECT ${columns.join(',')} FROM ${rpList(files)} WHERE ${field}=${sqlStr(key)} ORDER BY n_members DESC`)
    ) : []
    if (qualified) row = cands[0]
    else if (cands.length) { row = pickBestAssetSource(cands); candidates = cands }
    if (S.asset?.input !== key) return     // 用户已切走
    if (!row) {
      S.asset = { input: key, notfound: true }
      S.msg = (S.lang === 'zh' ? `as-set ${key}：库内无登记` : `as-set ${key}: not registered in IRR`)
      return
    }
    S.asset = { key: row.set_key, source: row.source, name: row.name, descr: row.descr,
      n_members: Number(row.n_members), candidates }
    S.msg = (S.lang === 'zh' ? `as-set ${row.set_key} · ${row.n_members} 个直接成员`
                             : `as-set ${row.set_key} · ${row.n_members} direct members`)
  } catch (e) { S.asset = { input: key, error: e.message }; S.msg = `${t('query_failed')}: ${e.message}` }
}

// 懒加载某 as-set 的直接成员(AsSetTree 展开一层时调) -> [{ord, kind:'asn'|'set', val}]。
export async function loadAsSetMembers(setKey) {
  const files = assetMemberFilesForKey(setKey)
  if (!files || !files.length) return []
  const rows = await lookup(
    async () => (await keyed(files, 'set_key', setKey, ['ord', 'kind', 'val'])).sort((a, b) => a.ord - b.ord),
    () => q(`SELECT ord,kind,val FROM ${rpList(files)} WHERE set_key=${sqlStr(setKey)} ORDER BY ord`)
  )
  return rows.map(r => ({ ord: Number(r.ord), kind: r.kind, val: r.val }))
}

// 反查: 某成员(ASN 'AS123' 或子 set_key)被哪些 as-set 直接包含 -> [parent_key]。
export async function loadMemberOf(member, isStale) {
  if (isStale?.() || !S.meta?.has_asset) return []
  const files = assetMemberOfFilesForKey(member)
  if (!files || !files.length) return []
  try {
    const rows = await lookup(async () => {
      const matches = await keyed(files, 'member', member, ['parent_key'])
      return [...new Set(matches.map(r => r.parent_key))].sort().slice(0, 500).map(parent_key => ({ parent_key }))
    }, () => q(`SELECT DISTINCT parent_key FROM ${rpList(files)} WHERE member=${sqlStr(member)} ORDER BY parent_key LIMIT 500`, isStale), isStale)
    if (isStale?.()) return []
    return rows.map(r => r.parent_key)
  } catch (e) { return [] }
}

export function cmpBy(key, dir, a, b) {
  let x = a[key], y = b[key]
  if (x == null) x = -Infinity; if (y == null) y = -Infinity
  if (typeof x === 'string' || typeof y === 'string') { x = String(x); y = String(y) }
  return x < y ? -dir : (x > y ? dir : 0)
}
export function sortRows(key) {
  if (S.streaming) return
  if (S.sortKey === key) S.sortDir = -S.sortDir; else { S.sortKey = key; S.sortDir = -1 }
  S.rows = [...S.rows].sort((a, b) => cmpBy(S.sortKey, S.sortDir, a, b))
}

// ---- 详情面板: prefix / asn 视图 + 导航历史 ----
async function loadPrefixDetail(curPid, prefix, prng, v6, isStale) {
  const src = rpList(prefixesFilesForRange(prng?.start, prng?.end, v6))
  // 不取 ip_start/ip_end(v6 取回 JS 会丢精度); 范围从 prefix 串算。
  // MOAS: origin_asns/origin_npaths 是新数组列(仅 has_moas 数据有, 且仅多源前缀非空) -> 完整 origin 列表。
  const moasCols = S.meta?.has_moas ? ', origin_asns, origin_npaths' : ''
  // RPKI/IRR: 代表 origin 状态 + MOAS 每 origin 数组(与 origin_asns 对齐)。门控缺列不 SELECT。
  const statCols = (S.meta?.has_rpki ? ', rpki, origin_rpki' : '') + (S.meta?.has_irr ? ', irr, origin_irr' : '')
  if (curPid != null) {
    // 常规快速路径: 并行拉取前缀详情、路径列表与父子段(已知 prng 时), 消除 4 次串行等待。
    const [detRows, pathsRows, relRes] = await Promise.all([
      lookup(async () => (await prefixRows(prng.start, prng.end, v6)).filter(r => r.pid === curPid),
        () => q(`SELECT pid, prefix, plen, origin_asn, n_origins${moasCols}${statCols}, n_paths, cc, city, province FROM ${src} WHERE pid=${curPid} LIMIT 1`, isStale), isStale),
      pathRows(curPid, false, isStale),
      prng ? relData(curPid, prng.start, prng.end, v6, isStale) : Promise.resolve(null),
    ])
    const det = detRows[0]
    return { activePid: det?.pid ?? curPid, det, paths: pathsRows, rel: relRes }
  }
  // 跨数据版本恢复路径: 旧表里的 pid 已随新导出漂移 -> 按前缀 CIDR 范围重新查出新版 pid, 再查路径与父子段。
  if (!prng) return { activePid: null, det: null, paths: [], rel: null }
  const lit = v6 ? (x => `'${x}'::UHUGEINT`) : (x => `${x}`)
  const detRows = await lookup(
    async () => (await prefixRows(prng.start, prng.end, v6))
      .filter(r => r.prefix === prefix || (r.ip_start === prng.start && r.ip_end === prng.end)),
    () => q(`SELECT pid, prefix, plen, origin_asn, n_origins${moasCols}${statCols}, n_paths, cc, city, province
             FROM ${src} WHERE ip_start=${lit(prng.start)} AND ip_end=${lit(prng.end)}
             ORDER BY n_paths DESC LIMIT 1`, isStale),
    isStale
  )
  if (isStale()) return null
  const det = detRows[0]
  if (!det) return { activePid: null, det: null, paths: [], rel: null }
  const activePid = det.pid
  const [pathsRows, relRes] = await Promise.all([
    pathRows(activePid, false, isStale),
    relData(activePid, prng.start, prng.end, v6, isStale),
  ])
  return { activePid, det, paths: pathsRows, rel: relRes }
}

export async function showInsight(pid, prefix) {
  const gen = nextDetailGen()
  const isStale = () => gen !== _detailGen
  S.detailKind = 'prefix'
  S.asnView = null
  S.selectedPid = pid
  if (S.view !== 'trace' && S.view !== 'whois') go('/' + prefix)   // trace 浮窗 / whois 首页内联: 不动 URL(whois 保 /whois/<raw>)
  S.insight = { loading: true, prefix }   // prefix 先填上, 让页标题/历史项立刻可辨识(查询返回前)
  const v6 = (prefix || '').includes(':')
  // 用 prefix 串的 [start,end] 裁剪 prefixes 文件(该 pid 的行 ip_start 落在此区间内, 只读相交文件)。
  const prng = v6 ? ip6Range(prefix) : ip2range(prefix)
  const staleRowsPid = !!(prefix && prng && _rowsVer && S.meta?.version && _rowsVer !== S.meta.version)
  let activePid = pid, det, paths, rel
  const retryFresh = async () => {
    if (!prefix || !prng) return false
    const updated = await refreshMeta({ force: true }).catch(() => false)
    if (isStale() || !updated) return false
    if (S.rows.length && ['global', 'country', 'subnet'].includes(S.mode)) S.dataStale = true
    const fresh = await loadPrefixDetail(null, prefix, prng, v6, isStale)
    if (isStale() || !fresh) return true
    activePid = fresh.activePid; det = fresh.det; paths = fresh.paths; rel = fresh.rel
    return true
  }
  try {
    const res = await loadPrefixDetail(staleRowsPid ? null : pid, prefix, prng, v6, isStale)
    if (isStale() || !res) return
    activePid = res.activePid; det = res.det; paths = res.paths; rel = res.rel
    // 跨数据刷新漂移检测: 同名 paths 分片被新版本覆盖后, 旧 pid 会静默命中 0 行或前缀错位。
    const drifted = !det
      || (prefix && det.prefix !== prefix)
      || (Number(det.n_paths) > 0 && !paths.length)
    if (drifted) {
      await retryFresh()
      if (isStale()) return
    }
  } catch (e) {
    if (isStale()) return
    try {
      const recovered = await retryFresh()
      if (isStale()) return
      if (!recovered) { S.insight = { error: e.message }; return }
    } catch (e2) {
      if (!isStale()) S.insight = { error: e2.message }
      return
    }
  }
  if (!det) { S.insight = { error: 'not found' }; return }
  const rng = prng || (v6 ? ip6Range(det.prefix) : ip2range(det.prefix))
  const [sup, sub] = rel ?? (rng ? await relData(activePid, rng.start, rng.end, v6, isStale) : [[], []])
  if (isStale()) return
  // asns = clean(供路由图拓扑/origin 聚合/路径搜索, 无连续自环); asnsRaw = 含 prepend 的原始数组, 仅展示用(AsPath 折叠成 ×N)。
  const pmap = paths.map(p => ({
    asns: Array.from(p.path_arr || []).map(Number),
    asnsRaw: p.path_arr_raw ? Array.from(p.path_arr_raw).map(Number) : null,
    peers: p.n_peers, is_best: p.is_best,
  }))
  // MOAS 全部 origin: 优先用 prefixes 的 origin_asns/origin_npaths 数组(权威完整, 不受 PATH_CAP 截断);
  // 缺数组时(单源前缀 / 旧数据)退化为从去重路径末端 AS 聚合(可能不全 -> 由 +N… 提示)。
  let origins
  // RPKI/IRR 每 origin 状态数组(与 origin_asns 对齐; 仅 MOAS 多源前缀非空)。
  const orpki = det.origin_rpki ? Array.from(det.origin_rpki).map(Number) : null
  const oirr = det.origin_irr ? Array.from(det.origin_irr).map(Number) : null
  if (det.origin_asns) {
    const asns = Array.from(det.origin_asns).map(Number)
    const nps = Array.from(det.origin_npaths || []).map(Number)
    origins = asns.map((a, i) => ({ asn: a, peers: nps[i] || 0, paths: 0, rpki: orpki ? orpki[i] : 0, irr: oirr ? oirr[i] : 0 }))
  } else {
    const oAgg = new Map()
    for (const p of pmap) {
      const o = p.asns[p.asns.length - 1]
      if (o == null || Number.isNaN(o)) continue
      const c = oAgg.get(o) || { asn: o, peers: 0, paths: 0 }
      c.peers += Number(p.peers) || 0; c.paths += 1; oAgg.set(o, c)
    }
    origins = [...oAgg.values()].sort((a, b) => (b.peers - a.peers) || (b.paths - a.paths))
    // 单源前缀: 代表 origin 的 rpki/irr 取自 det(prefixes 行)。
    for (const o of origins) if (o.asn === Number(det.origin_asn)) { o.rpki = Number(det.rpki) || 0; o.irr = Number(det.irr) || 0 }
  }
  S.insight = {
    pid: activePid, prefix: det.prefix,
    loc: placeLabel(det.province, det.city, det.cc),
    origin_asn: det.origin_asn, origin_name: asnName(det.origin_asn), n_paths: det.n_paths,
    n_origins: Number(det.n_origins ?? origins.length), origins,
    lowvis: isLowVis(det),
    rpki: Number(det.rpki) || 0, irr: Number(det.irr) || 0, irrObjs: [],
    paths: pmap,
    sup, sub,
  }
  // IRR route 对象明细(精确前缀): 异步加载, 不阻塞详情主体。
  if (S.meta?.has_irr && rng) loadInsightIrr(activePid, rng, v6, isStale)
}

// Called only when the global graph overlay is enabled.
export async function loadRouteServers(pid) {
  const files = (S.meta?.files?.rs_paths_pid || []).filter(e => pid >= e.lo && pid <= e.hi).map(e => e.f)
  if (!files.length) return []
  const rows = await lookup(async () => (await keyed(files, 'pid', pid,
    ['ix', 'rs_asn', 'collector', 'path_raw', 'observations']))
    .sort((a, b) => a.ix.localeCompare(b.ix) || a.rs_asn - b.rs_asn ||
      a.collector.localeCompare(b.collector) || a.path_raw.localeCompare(b.path_raw)),
  () => q(`SELECT ix, rs_asn, collector, path_raw, observations FROM ${rpList(files)}
    WHERE pid=${pid} ORDER BY ix, rs_asn, collector, path_raw`))
  return rows.map(r => ({
    asns: r.path_raw.split(' ').map(Number), peers: r.observations,
    feed: { ix: r.ix, asn: r.rs_asn, collector: r.collector },
  }))
}

// 该前缀(精确)在 IRR 里登记的全部 route 对象 -> [{origin, sources:[库名]}], 写回 S.insight.irrObjs。
async function loadInsightIrr(pid, rng, v6, isStale) {
  if (isStale?.()) return
  try {
    const src = rpList(irrFilesForRange(rng.start, rng.end, v6))
    const lit = v6 ? (x => `'${x}'::UHUGEINT`) : (x => `${x}`)
    const rows = await lookup(async () => (await keyed(irrFilesForRange(rng.start, rng.end, v6),
      'pid', pid, ['origin', 'sources'])).sort((a, b) => a.origin - b.origin),
    () => q(`SELECT origin, sources FROM ${src} WHERE ip_start=${lit(rng.start)} AND ip_end=${lit(rng.end)} ORDER BY origin`, isStale), isStale)
    if (isStale?.()) return
    const objs = rows.map(r => ({ origin: Number(r.origin), sources: Array.from(r.sources || []).map(String) }))
    if (S.insight && S.insight.pid === pid) S.insight = { ...S.insight, irrObjs: objs }
  } catch (e) { /* IRR 明细失败不影响详情主体 */ }
}
// 父子段(更大/更小): v6 用 prefixes_v6 + ::UHUGEINT 字面量(范围在 SQL 里比, 不取回原始整数)。并行查询。
async function relData(pid, s, e, v6, isStale) {
  if (isStale?.()) return [[], []]
  const src = rpList(prefixesFilesForRange(s, e, v6))
  const lit = v6 ? (x => `'${x}'::UHUGEINT`) : (x => `${x}`)
  try {
    return await lookup(async () => {
      const rows = await prefixRows(s, e, v6)
      return [
        rows.filter(r => r.pid !== pid && r.ip_start <= s && r.ip_end >= e).slice(0, 12),
        rows.filter(r => r.pid !== pid && r.ip_start >= s && r.ip_end <= e)
          .sort((a, b) => Number(a.ip_start - b.ip_start) || a.plen - b.plen).slice(0, 64),
      ]
    }, () => Promise.all([
      q(`SELECT pid, prefix, plen FROM ${src} WHERE ip_start <= ${lit(s)} AND ip_end >= ${lit(e)} AND pid <> ${pid} ORDER BY (ip_end-ip_start) ASC LIMIT 12`, isStale),
      q(`SELECT pid, prefix, plen FROM ${src} WHERE ip_start >= ${lit(s)} AND ip_end <= ${lit(e)} AND pid <> ${pid} ORDER BY ip_start LIMIT 64`, isStale),
    ]), isStale)
  } catch (e) { return [[], []] }
}
// ── ASN 详情视图(whois 由 Whois.svelte 自取; 这里只算本地 BGP: 通告前缀 + 观测上游) ──────
export async function showAsn(asn, { prefetchedPrefixes = null, gen = null } = {}) {
  asn = +asn
  if (gen == null) {
    gen = nextDetailGen()
    S.detailKind = 'asn'
    S.selectedPid = null
    S.insight = null
    S.asnView = { asn, name: asnName(asn), loading: true }
    if (S.view !== 'trace' && S.view !== 'whois') go('/' + asn)      // trace 浮窗 / whois 首页内联: 不动 URL(whois 保 /whois/<raw>)
  } else if (gen !== _detailGen) {
    return
  }
  await ensureBasic()
  if (gen !== _detailGen) return
  const isStale = () => gen !== _detailGen
  try {
    // 复用 runSearch 已查好的同 ASN byorigin 行, 避免对同一分片二次查询。
    const fam = S.filters?.fam || 'all'
    const ver = S.meta?.version || ''
    const cachedRows = prefetchedPrefixes
      ?? (_lastOriginCache && _lastOriginCache.asn === asn && _lastOriginCache.fam === fam && _lastOriginCache.ver === ver
        ? _lastOriginCache.rows : null)
    // 通告前缀列表走 byorigin(纯 origin, 无 paths_blob); 计数走 origin_counts 预聚合(O(1), 与 family 过滤无关)。
    // 缺新数据集(旧数据)各自回退: byorigin->pathsearch, origin_counts->分片运行时 SUM。
    const psAll = S.meta?.has_byorigin ? byoriginFilesForOrigin(asn) : pathsearchFilesForOrigin(asn)
    const psFiles = psAll === null ? [] : byFam(psAll)
    let rows = cachedRows ? cachedRows.slice(0, 400) : [], c4 = 0, c6 = 0
    const tasks = []
    if (!cachedRows && psFiles.length) {    // 该 ASN 是库内某些前缀的 origin -> 取通告前缀(纯 transit/不在库则为空, 仍展示邻居)
      const from = rpList(psFiles)
      tasks.push(lookup(async () => (await originRows(psFiles, asn)).slice(0, 400),
        () => q(`SELECT pid, prefix, cc, n_paths, best_path FROM ${from} WHERE origin_asn=${asn} ORDER BY n_paths DESC LIMIT 400`, isStale), isStale)
        .then(r => { rows = r }))
    }
    if (S.meta?.has_origin_counts) {
      tasks.push(lookup(async () => (await keyed(originCountsFiles(), 'origin_asn', asn, ['n_v4', 'n_v6']))
        .map(r => ({ c4: r.n_v4, c6: r.n_v6 })),
      () => q(`SELECT n_v4 AS c4, n_v6 AS c6 FROM ${rpList(originCountsFiles())} WHERE origin_asn=${asn}`, isStale), isStale)
        .then(r => { c4 = Number(r[0]?.c4 || 0); c6 = Number(r[0]?.c6 || 0) }))
    } else if (psFiles.length) {
      const from = rpList(psFiles)
      tasks.push(q(`SELECT SUM(CASE WHEN prefix LIKE '%:%' THEN 0 ELSE 1 END) AS c4, SUM(CASE WHEN prefix LIKE '%:%' THEN 1 ELSE 0 END) AS c6 FROM ${from} WHERE origin_asn=${asn}`, isStale)
        .then(r => { c4 = Number(r[0]?.c4 || 0); c6 = Number(r[0]?.c6 || 0) }))
    }
    if (tasks.length) await Promise.all(tasks)
    if (isStale()) return
    S.asnView = {
      asn, name: asnName(asn),
      count4: c4, count6: c6,
      prefixes: rows, neigh: null,
    }
  } catch (e) {
    if (isStale()) return
    S.asnView = { asn, name: asnName(asn), error: e.message }
    return
  }
  if (isStale()) return
  // 反查该 ASN 被哪些 as-set 直接包含(member-of), 异步补到面板。
  if (S.meta?.has_policies && S.asnView?.asn === asn && !S.asnView.error) {
    loadAsnPolicies(asn, isStale).then(ps => {
      if (!isStale() && S.asnView?.asn === asn) S.asnView = { ...S.asnView, policies: ps }
    })
  }
  if (S.meta?.has_asset && S.asnView?.asn === asn && !S.asnView.error) {
    loadMemberOf('AS' + asn, isStale).then(ms => {
      if (!isStale() && S.asnView?.asn === asn) S.asnView = { ...S.asnView, memberOf: ms }
    })
  }
  if (S.meta?.has_peeringdb && S.asnView?.asn === asn && !S.asnView.error) {
    S.asnView = { ...S.asnView, peeringdb: { loading: true } }
    loadPeeringdbForAsn(asn, isStale).then(p => {
      if (!isStale() && S.asnView?.asn === asn) S.asnView = { ...S.asnView, peeringdb: p || { empty: true } }
    }).catch(e => {
      if (!isStale() && S.asnView?.asn === asn) S.asnView = { ...S.asnView, peeringdb: { error: e.message } }
    })
  }
  // 完整邻居已预计算(asn_neigh)-> 廉价, 自动加载(不再需要「按需」按钮; 旧数据无此列时仍由按钮触发全表扫)。
  if (S.meta?.has_asn_neigh && S.asnView?.asn === asn && !S.asnView.error) scanNeighbors(asn, gen)
}

async function loadPeeringdbForAsn(asn, isStale) {
  if (isStale?.()) return null
  const netFiles = peeringdbNetFilesForAsn(asn)
  const ixFiles = peeringdbNetixlanFilesForAsn(asn)
  const facFiles = peeringdbNetfacFilesForAsn(asn)
  const ixAll = peeringdbFiles('pdb_ix')
  const ixlanAll = peeringdbFiles('pdb_ixlan')
  const facAll = peeringdbFiles('pdb_fac')
  return lookup(() => presence(asn, netFiles, ixFiles, facFiles, ixAll, ixlanAll, facAll),
    () => presenceSql(asn, netFiles, ixFiles, facFiles, ixAll, ixlanAll, facAll, isStale), isStale)
}

async function presenceSql(asn, netFiles, ixFiles, facFiles, ixAll, ixlanAll, facAll, isStale) {
  let net = null, ix = [], fac = []
  const tasks = []
  if (netFiles.length) tasks.push(q(`SELECT * FROM ${rpList(netFiles)} WHERE asn=${asn} LIMIT 1`, isStale).then(r => { net = r[0] || null }))
  if (ixFiles.length && ixAll.length && ixlanAll.length) tasks.push(q(`
    SELECT n.*, ix.name AS ix_name, ix.city AS ix_city, ix.country AS ix_country, ix.region_continent AS ix_region,
           ix.website AS ix_website, ix.url_stats AS ix_stats, l.name AS lan_name, l.rs_asn AS rs_asn
    FROM ${rpList(ixFiles)} n
    LEFT JOIN ${rpList(ixAll)} ix ON ix.ix_id=n.ix_id
    LEFT JOIN ${rpList(ixlanAll)} l ON l.ixlan_id=n.ixlan_id
    WHERE n.asn=${asn}
    ORDER BY n.operational DESC, n.speed DESC, ix.name
    LIMIT 800
  `, isStale).then(r => { ix = r }))
  if (facFiles.length && facAll.length) tasks.push(q(`
    SELECT nf.*, f.name AS fac_name, f.org_name, f.region_continent, f.state, f.net_count, f.ix_count, f.carrier_count,
           f.latitude, f.longitude, f.website AS fac_website
    FROM ${rpList(facFiles)} nf
    LEFT JOIN ${rpList(facAll)} f ON f.fac_id=nf.fac_id
    WHERE nf.asn=${asn}
    ORDER BY f.net_count DESC NULLS LAST, f.name
    LIMIT 300
  `, isStale).then(r => { fac = r }))
  await Promise.all(tasks)
  if (isStale?.()) return null
  if (!net && !ix.length && !fac.length) return null
  return { net, ix, fac }
}
// ── 邻居关系(三态: up=provider / peer / down=customer) ──────────────────────────────────
const emptyRel = () => ({ up: [], peer: [], down: [] })
// 在 acc(Map y -> {d,u,w,wd,evd,evu}) 中累计一条邻接观测。可靠证据 d/u, 假象 wd/w 仅供落 peer + 计数。
//   'd'  = Y 在 origin 侧, 且 X 左侧(收集器侧)存在 Tier-1 ⇒ X 经 DFZ 到达收集器, Y 是可靠客户;
//   'wd' = Y 在 origin 侧, 但 X 左侧无 Tier-1(X 是 full-feed 收集器边缘) ⇒ 方向不可靠(Y 可能是 X 的 provider/peer);
//   'u'  = Y 在收集器侧, 且其位置之上存在 Tier-1 ⇒ 可靠上游;
//   'w'  = Y 在收集器侧, 但其上无 Tier-1(full-feed/泄漏) ⇒ 上游假象。
// 各侧留一条样本路径作为「依据」(首次出现即记, 不覆盖)。
function bumpNeighbor(acc, y, side, prefix, arr) {
  let o = acc.get(y)
  if (!o) { o = { d: 0, u: 0, w: 0, wd: 0, v6Only: true, evd: null, evu: null }; acc.set(y, o) }
  if (!prefix?.includes(':')) o.v6Only = false
  o[side]++
  if (side === 'd' || side === 'wd') { if (!o.evd) o.evd = { prefix, path: arr, side: 'd' } }
  else if (!o.evu) o.evu = { prefix, path: arr, side: 'u' }   // u/w 都属收集器侧
}
// 把累计的邻接 Map 按 classifyRelation 分到 up/peer/down 三组, 各带计数 + 一条依据路径。
// 关键: 方向分类只用可靠证据(d/u, 已剔除 full-feed 假象 wd/w); 不丢弃任何邻居 ——
//   只有绝对证据进上游/下游, 其余(含纯假象)一律落到 peer, 不臆测方向。
// 不截断: 返回**全部**邻居(已按 n 降序), 计数即真实邻居数。展示侧(RelGroup)再按需折叠显示个数 ——
// 「采集/计算不能漏, 展示可以限制默认显示个数」。
function groupRelations(asn, acc) {
  const out = emptyRel()
  for (const [y, o] of acc) {
    const rel = classifyRelation(asn, y, o.d, o.u, o.v6Only)         // wd/w 不传入, 不污染方向 ⇒ 仅假象者落 peer
    // 依据: 预计算带代表样本 pid(点开懒查 path) + ev_prefix(直接显示在哪条前缀上观测到);
    //       旧数据全表扫路径已有现成 evd/evu(含 path/prefix/side)。
    const ev = o.ev_pid != null ? { pid: o.ev_pid, prefix: o.ev_prefix } : (rel === 'down' ? (o.evd || o.evu) : (o.evu || o.evd))
    // 计数: 上下游用可靠证据; peer(含假象)用总观测次数, 以反映其被看到的频度。
    const n = rel === 'peer' ? (o.d + o.u + o.w + o.wd) : (o.d + o.u)
    out[rel].push({ asn: y, n, d: o.d, u: o.u, ev })
  }
  for (const k of ['up', 'peer', 'down']) out[k].sort((a, b) => b.n - a.n)
  return out
}
// 处理一条路径: 累计 asn 两侧邻接。上/下游证据都要求路径经过 DFZ 核心(Tier-1), 否则记为假象(w/wd)。
function accPath(acc, arr, asn, prefix) {
  const v6 = prefix?.includes(':')
  let firstT1 = Infinity                          // 路径中第一个 Tier-1 的下标(从收集器侧起)
  for (let j = 0; j < arr.length; j++) { if (isTier1(arr[j], v6)) { firstT1 = j; break } }
  for (let i = 0; i < arr.length; i++) if (arr[i] === asn) {
    if (i < arr.length - 1 && arr[i + 1] !== asn) {
      const weakDown = firstT1 >= i                // X 左侧(收集器侧)无 Tier-1 ⇒ X 未经 DFZ(full-feed 边缘),
      bumpNeighbor(acc, arr[i + 1], weakDown ? 'wd' : 'd', prefix, arr)  //   origin 侧邻居方向不可靠(可能是 provider)
    }
    if (i > 0 && arr[i - 1] !== asn) {
      const weakUp = firstT1 > i - 1               // 左邻位置之上无 Tier-1 ⇒ 未经 DFZ(full-feed/泄漏) ⇒ 上游假象
      bumpNeighbor(acc, arr[i - 1], weakUp ? 'w' : 'u', prefix, arr)
    }
  }
}
// (deriveRelations 已删: 「观测关系」与「完整邻居」合并 —— 详情面板只剩一个邻居分区, 用预计算的完整邻接,
//  样本「依据」由 showAsn 的 evacc 补。accPath/groupRelations 仍由 scanNeighbors 复用。)
// 「完整邻居」: has_asn_neigh 时读预计算 asn_neigh; 否则(旧数据)回退全表扫 pathsearch。
// 重(大 transit ASN 命中分片多), 故不自动触发, 由面板按钮触发; LIMIT 兜底防超大。
export async function scanNeighbors(asn, gen = _detailGen) {
  asn = +asn
  const isStale = () => gen !== _detailGen
  if (isStale() || !S.asnView || S.asnView.asn !== asn) return
  S.asnView = { ...S.asnView, neigh: { loading: true } }
  try {
    // 预计算路径(has_asn_neigh): 只读覆盖该 asn 的 1 个 asn_neigh 分片取邻接计数 d/u/w/wd，
    // up/peer/down 分类仍用前端 groupRelations(算法可调)。无 2 万截断、瞬时返回。
    if (S.meta?.has_asn_neigh) {
      const files = asnNeighFilesForAsn(asn)
      if (!files.length) {
        if (!isStale() && S.asnView?.asn === asn) S.asnView = { ...S.asnView, neigh: { ...emptyRel(), scanned: 0, precomputed: true } }
        return
      }
      const src = rpList(files)
      // 新旧分片列不同。缺少 v6_only 时不对混合邻接应用 IPv6 专属规则。
      const rows = await lookup(() => keyed(files, 'asn', asn),
        () => q(`SELECT * FROM ${src} WHERE asn=${asn}`, isStale), isStale)
      if (isStale() || S.asnView?.asn !== asn) return
      const acc = new Map()
      for (const r of rows) acc.set(Number(r.neighbor),
        { d: Number(r.d), u: Number(r.u), w: Number(r.w), wd: Number(r.wd),
          v6Only: !!r.v6_only, ev_pid: r.ev_pid == null ? null : Number(r.ev_pid), ev_prefix: r.ev_prefix ?? null })
      // 每对带代表样本 pid -> ℹ 依据在点开时才按 pid 懒查(loadEvidence), 不在此处取, 不拖慢 ASN 加载。
      S.asnView = { ...S.asnView, neigh: { ...groupRelations(asn, acc), scanned: rows.length, precomputed: true } }
      return
    }
    // 旧数据回退: 前端全表扫 pathsearch(重 + 2 万截断)。
    const psAll = pathsearchFilesForOrigin(null)
    const psFiles = psAll === null ? [] : byFam(psAll)
    if (!psFiles.length) {
      if (!isStale() && S.asnView?.asn === asn) S.asnView = { ...S.asnView, neigh: { ...emptyRel(), scanned: 0 } }
      return
    }
    // MOAS: pathsearch 多源前缀有多行(每 origin 一行, paths_blob 相同) -> 全表扫邻居要 is_primary 去重, 防重复计数。
    const primary = S.meta?.has_moas ? 'is_primary AND ' : ''
    const rows = await q(`SELECT prefix, paths_blob FROM ${rpList(psFiles)} WHERE ${primary}paths_blob LIKE '% ${asn} %' LIMIT 20000`, isStale)
    if (isStale() || S.asnView?.asn !== asn) return
    const acc = new Map()
    for (const r of rows) {
      for (const path of String(r.paths_blob || '').trim().split('|')) {
        // 新加权 blob 记录以 @n_peers@ 开头；旧数据无此前缀。邻接扫描只消费 AS_PATH 本体。
        accPath(acc, path.replace(/^@\d+@/, '').trim().split(/\s+/).map(Number), asn, r.prefix)
      }
    }
    S.asnView = { ...S.asnView, neigh: { ...groupRelations(asn, acc), scanned: rows.length, capped: rows.length >= 20000 } }
  } catch (e) { if (!isStale() && S.asnView?.asn === asn) S.asnView = { ...S.asnView, neigh: { error: e.message } } }
}

// 按代表样本 pid 懒查一条含 (subj,nb) 相邻的路径 -> {path, side}。RelGroup 点开 ℹ 时才调, 不在 ASN 加载时取(不拖慢)。
export async function loadEvidence(pid, subj, nb) {
  try {
    const rows = await pathRows(pid)
    for (const r of rows) {
      const arr = Array.from(r.path_arr || []).map(Number)
      for (let k = 0; k < arr.length; k++) if (arr[k] === subj) {
        if (arr[k + 1] === nb) return { path: arr, side: 'd' }   // nb 在 origin 侧(右) = 下行
        if (arr[k - 1] === nb) return { path: arr, side: 'u' }   // nb 在收集器侧(左) = 上行
      }
    }
  } catch (e) { /* 证据取失败不影响列表 */ }
  return null
}

// dn42: 无 DoH 解析, 域名 -> 直接展示 registry whois(右侧域名详情面板; 左侧不进 DNS 记录视图)。
export function runDomainWhois(domain) {
  domain = String(domain || '').toLowerCase().replace(/\.$/, '')
  if (!domain) return
  S.rows = []; S.selectedPid = null; S.dns = null; S.mode = 'prompt'
  setSubjectDomain(domain)            // 设主体 + 桌面端自动开域名详情面板(Whois kind='domain' -> registry)
  S.msg = `${domain} · registry WHOIS`
}

// ── 域名详情视图(WHOIS/RDAP 由 Whois.svelte kind='domain' 自取; 这里只置面板状态) ──
export function showDomain(domain) {
  nextDetailGen()
  domain = String(domain || '').toLowerCase().replace(/\.$/, '')
  S.detailKind = 'domain'
  S.selectedPid = null
  S.insight = null
  S.asnView = null
  S.domainView = { domain }
  if (S.view !== 'whois') go('/dns/' + domain)   // whois 首页内联: 不动 URL(保 /whois/<raw>)
}

// 移动端: 详情页全屏, 输入即自动弹出会打断输入 -> 只设主体不自动开, 由 Topbar 的「Whois」按钮显式打开。
const isMobileViewport = () => typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 820px)').matches
// 域名主体: 设主体 + 桌面端自动开域名详情面板。
function setSubjectDomain(domain) {
  if (S.subject?.kind === 'domain' && S.subject.id === domain && S.detailKind === 'domain') return
  S.subject = { kind: 'domain', id: domain }
  if (!isMobileViewport()) showDomain(domain)
}
// Topbar「Whois」按钮(移动端): 显式打开当前精确框主体(ASN 或 域名)的详情面板。
export function openWhoisFromBox() {
  if (S.subject?.kind === 'asn') showAsn(S.subject.id)
  else if (S.subject?.kind === 'domain') showDomain(S.subject.id)
}

// ── WHOIS 首页视图(features.whoisView; 落地页 = /) ───────────────────
// 解析输入串 -> 设 S.whois 载荷并切到 whois 视图; 不跑 BGP 搜索(纯网络 RDAP/WHOIS, 与 DuckDB 无关)。
// kind 映射: asn->autnum; ipv4/ipv6(含 CIDR)->ip(key=原串); domain->domain(RDAP 站取可注册根域名, registry 站取原域名)。
// **as-set / 名称 / 其它非 WHOIS 对象 -> 直接转路由分析**(openInRouting)。go() 在 applyRoute(_suppressUrl) 内为 no-op。
// 注: 「高级搜索」开关的「任何查询都进路由」由 UI 提交层(WhoisView)决定, 不在此 —— 免得 URL 驱动的 /whois/x 深链被开关劫持。
export function runWhois(input) {
  const raw = String(input || '').trim()
  S.view = 'whois'
  S.probeExpanded = false   // 进入查询时收起「你的接入」摊开网格
  closeDetailState()        // 换查询先清旧详情态(详情随后由下方深度加载重建)
  S.filters.ip = raw
  if (!raw) { S.whois = { input: '', kind: null, key: null, err: '' }; go('/'); return }   // 首页 = /
  const p = classifyQuery(raw)
  if (p.kind === 'asn') S.whois = { input: raw, kind: 'autnum', key: String(p.asn), err: '' }
  else if (p.kind === 'ipv4' || p.kind === 'ipv6') S.whois = { input: raw, kind: 'ip', key: raw, err: '' }
  else if (p.kind === 'domain') S.whois = { input: raw, kind: 'domain', key: features.rdapWhois ? registrableDomain(p.domain) : p.domain, err: '' }
  else return openInRouting(raw)   // as-set / name / text -> 路由分析(不在 WHOIS 范围)
  go('/whois/' + encodeURIComponent(raw))
  // 首页内联「完整详情」= 复用路由页那套抽屉加载(DetailBody 据 S.detailKind 渲染);
  // whois 视图内这些 loader 已被门控为不改 URL(仍保 /whois/<raw>)。asn/ip 默认用轻量查询。
  if (p.kind === 'domain') showDomain(S.whois.key)     // 纯 RDAP, 不碰引擎
  else loadInsightFor(raw)                             // asn -> showAsn; ip/前缀 -> 覆盖前缀开 insight
}

// 跳到路由分析: 「查看更多信息」、首页搜非 WHOIS 对象、「高级搜索」开关。把对象填进精确框跑一次 + 开对应详情。
// 基线先压一个路由 URL(/?q=), 详情类(asn/prefix/dns/asset)随后由 showAsn/openPrefix/runDns/runAsSet 各自细化覆盖。
export async function openInRouting(input) {
  const s = String(input || '').trim()
  if (!s) return
  S.view = 'routing'
  S.filters.ip = s
  S.whois = { ...S.whois, input: s }
  go('/?q=' + encodeURIComponent(s))
  try { await ensureBasic() } catch { return }
  const probe = classifyQuery(s)
  if (probe.kind === 'asn') {
    await runSearch(false, { forceOpenAsn: true })     // 显式开 ASN 详情(移动端也开, 且不重复调用 showAsn)
  } else {
    await runSearch()                                  // 域名 -> runDns(/dns/); as-set -> runAsSet(/asset/); ip -> 搜索
    if (probe.kind === 'ipv4' || probe.kind === 'ipv6') await openPrefixByString(s)
  }
}

// 在「浮窗」里加载 insight(供 trace 视图点 IP/ASN 用): 不切视图、不改 URL。
// 先即时置 loading 态(让浮窗带 spinner 弹出), 再加载数据。ASN→ASN 详情; IP/前缀→找覆盖前缀开 prefix 详情。
export async function loadInsightFor(query) {
  const s = String(query || '').trim()
  if (!s) return
  const probe = classifyQuery(s)
  const gen = nextDetailGen()
  if (probe.kind === 'asn') { S.detailKind = 'asn'; S.insight = null; S.selectedPid = null; S.asnView = { asn: probe.asn, name: asnName(probe.asn), loading: true } }
  else if (probe.kind === 'ipv4' || probe.kind === 'ipv6') { S.detailKind = 'prefix'; S.asnView = null; S.insight = { loading: true } }
  else return
  try { await ensureBasic() } catch { if (gen === _detailGen) S.insight = { error: t('query_failed') }; return }
  if (gen !== _detailGen) return
  if (probe.kind === 'asn') { showAsn(probe.asn, { gen }); return }
  const v6 = probe.kind === 'ipv6'
  let m
  try { m = await enrichIp(s, v6) } catch { m = null }
  if (gen !== _detailGen) return
  if (m && m.pid != null) showInsight(m.pid, m.prefix)
  else showBareIp(s, v6)                              // 库内无覆盖: 仍开抽屉, 只给 WHOIS/RDAP/IRR(无路径)
}

// 库内无前缀覆盖该 IP 时的「裸 IP」详情: 不查 BGP 路径/路由图, 只保留 WHOIS/RDAP + 尽力的 IRR。
// 供 WHOIS 首页内联 & 路由分析抽屉复用; DetailBody 据 insight.bareIp 渲染占位「无可见路径」。不动 URL。
export function showBareIp(ip, v6) {
  const s = String(ip || '').trim()
  if (!s) return
  if (S.insight?.bareIp === s) return   // 幂等: runSubnet 与 openPrefixByString 可能对同一 IP 都调, 避免重复加载 IRR
  const gen = nextDetailGen()
  S.detailKind = 'prefix'
  S.selectedPid = null
  S.asnView = null
  S.insight = {
    bareIp: s, prefix: null, loc: '',
    origin_asn: null, origin_name: '', n_paths: 0,
    n_origins: 0, origins: [],
    lowvis: false, rpki: 0, irr: 0, irrObjs: [],
    paths: [], sup: [], sub: [],
  }
  if (S.meta?.has_irr) loadBareIrr(s, v6, () => gen !== _detailGen)
}

// 尽力: 库内 IRR 里覆盖该 IP 的 route 对象(取覆盖范围最小/最具体那一档的全部 origin), 写回 S.insight.irrObjs。
// 无对应 pid, 故按范围覆盖查(而非 loadInsightIrr 的精确前缀相等)。失败/无数据静默。
async function loadBareIrr(ip, v6, isStale) {
  if (isStale?.()) return
  try {
    const r = v6 ? ip6Range(ip) : ip2range(ip)
    if (!r) return
    const src = rpList(irrFilesForRange(r.start, r.end, v6))
    const lit = v6 ? (x => `'${x}'::UHUGEINT`) : (x => `${x}`)
    const cover = `${src} WHERE ip_start <= ${lit(r.start)} AND ip_end >= ${lit(r.end)}`
    // 只保留最具体那一档(range 宽度最小)的 route 对象, 避免混入 /8 这类超大母段。
    const rows = await lookup(async () => {
      const rows = await read(irrFilesForRange(r.start, r.end, v6), {
        range: { start: r.start, end: r.end }, columns: ['ip_start', 'ip_end', 'prefix', 'origin', 'sources'],
      })
      const covers = rows.filter(x => x.ip_start <= r.start && x.ip_end >= r.end)
      const span = x => x.ip_end - x.ip_start
      covers.sort((a, b) => Number(span(a) - span(b)) || a.origin - b.origin)
      return covers.filter(x => span(x) === span(covers[0]))
    }, () => q(`SELECT origin, sources FROM ${cover}
      AND (ip_end - ip_start) = (SELECT min(ip_end - ip_start) FROM ${cover}) ORDER BY origin`, isStale), isStale)
    if (isStale?.()) return
    const objs = rows.map(r0 => ({ origin: Number(r0.origin), sources: Array.from(r0.sources || []).map(String) }))
    if (S.insight?.bareIp === ip && objs.length) S.insight = { ...S.insight, irrObjs: objs }
  } catch (e) { /* IRR 明细失败不影响裸 IP 详情主体 */ }
}
// 仅清空详情状态(不动 URL): 供 trace 浮窗的关闭钮用。
export function clearDetail() { closeDetailState() }

// 点 LOGO 回首页。peeras: WHOIS 首页(/); dn42(无 whoisView): 路由分析干净落地页(/)。均清详情/筛选/结果。
export function goHome() {
  cancelSearch()
  closeDetailState()
  S.notFound = null         // 离开 404
  S.probeExpanded = false   // 回首页复位「你的接入」摊开网格
  Object.assign(S.filters, { cc: '', city: '', person: '', path: '', origin: '', ip: '', limit: 500, incllow: true, fam: 'all' })
  S.dns = null; S.asset = null; S.rows = []; S.msg = ''
  if (features.whoisView) { S.view = 'whois'; S.whois = { input: '', kind: null, key: null, err: '' }; S.filters.ip = ''; go('/') }
  else { S.view = 'routing'; go('/'); ensureBasic().then(() => S.view === 'routing' && runSearch()).catch(() => {}) }
}

// 「IP 探测」专用视图(= WHOIS 首页 + 卡片摊开网格, URL /probe)。侧栏/移动菜单入口指向它。
// 复位到干净首页(同 goHome), 但摊开「你的接入」网格 + 落 /probe URL(可深链/前进后退)。
export function openProbe() {
  cancelSearch()
  closeDetailState()
  Object.assign(S.filters, { cc: '', city: '', person: '', path: '', origin: '', ip: '', limit: 500, incllow: true, fam: 'all' })
  S.dns = null; S.asset = null; S.rows = []; S.msg = ''
  S.view = 'whois'
  S.whois = { input: '', kind: null, key: null, err: '' }
  S.probeExpanded = true
  go('/probe')
}
// 收起摊开网格(卡堆收起钮): 回到 WHOIS 首页 URL(/)。
export function collapseProbe() {
  S.probeExpanded = false
  if (S.view === 'whois' && !S.whois.kind) go('/')
}

// ── 全球路由跟踪视图 ───────────────────────────────────────────────
// 侧栏/移动菜单入口: 切到干净 trace 视图；NextTrace traceMap 深链走 /trace?nt=<id>。
export function openTrace() { setView('trace') }

// ── PeeringDB / IXP 浏览器 ───────────────────────────────────────
// keepDetail: 从 ASN 详情面板内点 IX 时用 —— 左侧主内容切到 IXP 视图, 但右侧详情面板(当前 ASN)保留、
// 不整页刷新、也不动 URL(URL 仍是被钉住的 /<asn>, 主区 IXP 为临时浏览面; 刷新回落到 ASN 详情)。移动端无
// 左右分栏、详情为全屏浮层, 故 keepDetail 在窄屏降级为原「替换」行为(否则 IXP 会被全屏详情盖住看不见)。
export async function openIxpBrowser(ixId = null, { keepDetail = false } = {}) {
  cancelSearch()
  const keep = keepDetail && !isMobileViewport()
  if (!keep) closeDetailState()
  S.view = 'routing'
  S.mode = 'ixp'
  Object.assign(S.filters, { cc: '', city: '', person: '', path: '', origin: '', ip: '' })
  S.rows = []; S.dns = null; S.asset = null; S.msg = ''
  const id = ixId == null ? null : Number(ixId)
  if (!keep) go(id ? `/ixp/${id}` : '/ixp')
  try { await ensureMeta() } catch { return }
  await loadIxpList()   // 供空态「热门交换中心」快捷入口 + 顶栏搜索建议
  // 列表侧栏已删: 无 id 时不再自动选中首个 IX, 展示空态引导(搜索框 / IX 目录)。
  if (id) await selectIxp(id, { noUrl: keep })
  else S.ixp = { ...S.ixp, selected: null, detail: null }
}

export async function loadIxpList() {
  if (!S.meta?.has_peeringdb) {
    S.ixp = { ...S.ixp, rows: [], loading: false, error: t('pdb_missing') }
    return
  }
  if (S.ixp.rows?.length) return
  const files = peeringdbFiles('pdb_ix')
  if (!files.length) {
    S.ixp = { ...S.ixp, rows: [], loading: false, error: t('pdb_missing') }
    return
  }
  S.ixp = { ...S.ixp, loading: true, error: '' }
  try {
    const rows = await lookup(async () => (await read(files))
      .sort((a, b) => b.net_count - a.net_count || String(a.name).localeCompare(b.name)),
    () => q(`SELECT ix_id, name, aka, name_long, city, country, region_continent, net_count, fac_count, proto_ipv6, website, url_stats
      FROM ${rpList(files)} ORDER BY net_count DESC, name`))
    S.ixp = { ...S.ixp, rows, loading: false, error: '' }
  } catch (e) {
    S.ixp = { ...S.ixp, rows: [], loading: false, error: e.message }
  }
}

export async function selectIxp(ixId, { noUrl = false } = {}) {
  const id = Number(ixId)
  if (!id || !S.meta?.has_peeringdb) return
  S.ixp = { ...S.ixp, selected: id, detail: { loading: true }, error: '' }
  if (!noUrl && S.mode === 'ixp') go(`/ixp/${id}`)
  const ixFiles = peeringdbIxFilesForIx(id)
  const memberFiles = peeringdbNetixlanFilesForIx(id)
  const ixlanFiles = peeringdbIxlanFilesForIx(id)
  const pfxFiles = peeringdbFiles('pdb_ixpfx')
  const netFiles = peeringdbFiles('pdb_net')
  const ixfacFiles = peeringdbIxfacFilesForIx(id)
  const facFiles = peeringdbFiles('pdb_fac')
  try {
    const ix = ixFiles.length ? (await q(`SELECT * FROM ${rpList(ixFiles)} WHERE ix_id=${id} LIMIT 1`))[0] : null
    const ixlans = ixlanFiles.length ? await q(`SELECT * FROM ${rpList(ixlanFiles)} WHERE ix_id=${id} ORDER BY ixlan_id`) : []
    const prefixes = (ixlanFiles.length && pfxFiles.length) ? await q(`
      SELECT p.*, l.name AS lan_name
      FROM ${rpList(pfxFiles)} p
      JOIN ${rpList(ixlanFiles)} l ON l.ixlan_id=p.ixlan_id
      WHERE l.ix_id=${id}
      ORDER BY p.protocol, p.prefix
    `) : []
    const members = (memberFiles.length && netFiles.length && ixlanFiles.length) ? await q(`
      SELECT n.asn, net.name AS net_name, net.info_type, net.info_traffic, n.speed, n.ipaddr4, n.ipaddr6,
             n.is_rs_peer, n.bfd_support, n.operational, n.updated, l.name AS lan_name, l.rs_asn
      FROM ${rpList(memberFiles)} n
      LEFT JOIN ${rpList(netFiles)} net ON net.asn=n.asn
      LEFT JOIN ${rpList(ixlanFiles)} l ON l.ixlan_id=n.ixlan_id
      WHERE n.ix_id=${id}
      ORDER BY n.operational DESC, n.speed DESC, n.asn
      LIMIT 3000
    `) : []
    const facilities = (ixfacFiles.length && facFiles.length) ? await q(`
      SELECT xf.fac_id, COALESCE(f.name, xf.name) AS fac_name, COALESCE(f.city, xf.city) AS city,
             COALESCE(f.country, xf.country) AS country, f.state, f.org_name, f.net_count, f.ix_count,
             f.carrier_count, f.latitude, f.longitude
      FROM ${rpList(ixfacFiles)} xf
      LEFT JOIN ${rpList(facFiles)} f ON f.fac_id=xf.fac_id
      WHERE xf.ix_id=${id}
      ORDER BY f.net_count DESC NULLS LAST, fac_name
    `) : []
    S.ixp = { ...S.ixp, selected: id, detail: { ix, ixlans, prefixes, members, facilities, loading: false }, error: '' }
  } catch (e) {
    S.ixp = { ...S.ixp, detail: { loading: false, error: e.message }, error: '' }
  }
}

// ── IXP 详情页「RS 可见路由」支持检测与分页查询 ──────────────────────
// 仅读 rs_paths 首个分片(1.1MB)的 ix 列即可判断支持哪些 IXP，不触发全量下载。
let _rsIxCache = { ver: null, promise: null }
export async function getSupportedRsIxSet() {
  const first = S.meta?.files?.rs_paths?.[0]
  if (!first) return new Set()
  const ver = S.meta?.version || ''
  if (_rsIxCache.ver === ver && _rsIxCache.promise) return _rsIxCache.promise
  const p = lookup(
    async () => new Set((await read([first], ['ix'])).map(r => r.ix).filter(Boolean)),
    async () => new Set((await q(`SELECT DISTINCT ix FROM ${rpList([first])}`)).map(r => r.ix).filter(Boolean)),
  ).catch(() => new Set())
  _rsIxCache = { ver, promise: p }
  return p
}

export async function loadIxpRsRoutes(ixName, { fam = 'all', query = '', page = 0, limit = 100 } = {}, isStale) {
  const rsFiles = S.meta?.files?.rs_paths || []
  const allPx = [...(S.meta?.files?.prefixes || []), ...(S.meta?.files?.prefixes_v6 || [])]
  const prefixFiles = fam === '4' ? allPx.filter(f => !f.includes('_v6/'))
    : fam === '6' ? allPx.filter(f => f.includes('_v6/')) : allPx
  if (!ixName || !rsFiles.length || !prefixFiles.length) return { rows: [], total: 0, more: false }
  const rsParts = [`ix = ${sqlStr(ixName)}`]
  const pxParts = []
  const qs = String(query || '').trim()
  if (qs) {
    if (qs.includes('.') || qs.includes(':')) {
      pxParts.push(`lower(prefix) LIKE ${sqlStr('%' + qs.toLowerCase() + '%')}`)
    } else {
      const pq = compilePathQuery(qs)
      if (!pq.empty) {
        const cond = pq.sqlRsPathCond(RS_CLEAN_PATH_SQL)
        if (cond && cond !== 'TRUE') rsParts.push(cond)
      }
    }
  }
  const moasCol = S.meta?.has_n_origins ? ' n_origins,' : ''
  const statSel = (S.meta?.has_rpki ? ' rpki,' : '') + (S.meta?.has_irr ? ' irr,' : '')
  const prefixCols = `pid, prefix, cc, province, city, origin_asn,${statSel}${moasCol} n_paths`
  const res = await rsQueryPage({
    rsFiles, prefixFiles,
    rsWhere: rsParts.join(' AND '),
    cleanPathExpr: RS_CLEAN_PATH_SQL,
    prefixWhere: pxParts.join(' AND '),
    prefixCols,
    order: 'n_paths DESC, pid',
    limit: limit + 1,
    offset: page * limit,
    countTotal: true,
  }, isStale)
  if (isStale?.()) return { rows: [], total: 0, more: false }
  let rows = res.rows || []
  const more = rows.length > limit
  if (more) rows = rows.slice(0, limit)
  rows.forEach(r => {
    r.rs_asns = r.rs_path ? String(r.rs_path).split(' ').map(Number).filter(Boolean) : []
  })
  return { rows, total: res.total || 0, more }
}

// 从 IXP 详情页一键带入「在 BGP 观测中搜索 ix:<name>」
export function searchInRoutingByIx(ixName) {
  if (!ixName) return
  const tok = /\s/.test(ixName) ? `ix:"${ixName}"` : `ix:${ixName}`
  S.view = 'routing'
  S.mode = 'global'
  S.dns = null; S.asset = null
  Object.assign(S.filters, { ip: '', path: tok, cc: '', city: '', person: '' })
  S.page = 0
  go(ROUTING_HOME)
  ensureBasic().then(() => S.view === 'routing' && runSearch()).catch(() => {})
}

// ── 结果表分页 + 导出 ─────────────────────────────────────────────
// 翻页: 调 runSearch(true) 保留 S.page; OFFSET=page*limit 重查(复用整套搜索逻辑与 _best/排序后处理)。
export function gotoPage(delta) {
  const cur = S.page || 0
  const np = Math.max(0, cur + delta)
  if (np === cur || (delta > 0 && !S.more)) return
  S.page = np
  runSearch(true)
}
export function canExport() { return !!_tableQuery && S.rows.length > 0 }

// 导出列注册表: 仅列出当前 _tableQuery(或 S.exportOverride)真正取得的列。值函数从结果行取/廉价派生(AS 名/地理)。
function colDefs() {
  const ov = S.exportOverride
  const tq = ov || _tableQuery || {}, has = s => (tq.cols || '').includes(s), cc = tq.cc || ''
  return [
    { key: 'prefix', label: t('col_prefix'), on: true, val: r => r.prefix },
    { key: 'origin', label: t('col_origin'), on: true, val: r => r.origin_asn },
    { key: 'origin_name', label: t('exp_origin_name'), on: true, val: r => asnName(r.origin_asn) || '' },
    { key: 'cc', label: t('exp_cc'), on: has('cc') || !!cc, val: r => r.cc || cc || '' },
    { key: 'loc', label: t('col_loc'), on: true, val: r => placeLabel(r.province, r.city, r.cc || cc) },
    { key: 'plen', label: t('exp_plen'), on: has('plen'), val: r => r.plen ?? '' },
    { key: 'n_paths', label: t('col_path'), on: true, val: r => r.n_paths ?? 0 },
    { key: 'matched_peers', label: t('exp_match_peers'), on: has('matched_peers'), val: r => r.matched_peers ?? 0 },
    { key: 'observed_peers', label: t('exp_observed_peers'), on: has('matched_peers'), val: r => r.observed_peers ?? 0 },
    { key: 'match_share', label: t('exp_match_share'), on: has('matched_peers'), val: r => r.observed_peers ? (Number(r.matched_peers) / Number(r.observed_peers) * 100).toFixed(2) + '%' : '0.00%' },
    { key: 'rpki', label: t('exp_rpki'), on: has('rpki'), val: r => r.rpki ?? '' },
    { key: 'irr', label: t('exp_irr'), on: has('irr'), val: r => r.irr ?? '' },
    { key: 'moas', label: t('exp_moas'), on: has('n_origins'), val: r => r.n_origins ?? '' },
    { key: 'best', label: t('exp_best'), on: has('best_path'), val: r => (r.best_path ? parseBest(r.best_path).join(' ') : '') },
    { key: 'segs', label: t('exp_segs'), on: has('segs'), val: r => Array.from(r.segs || []).join(' ') },
  ].filter(c => c.on)
}
// 当前可导出的列(给浮窗渲染勾选框)。
export function exportColumns() { return colDefs().map(c => ({ key: c.key, label: c.label })) }

function csvEsc(v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v }
function exportFilename() {
  const d = new Date(), p = n => String(n).padStart(2, '0')
  const ov = S.exportOverride
  const tag = ov ? `AS${ov.asn}_policy_${ov.policy.policy_key || ov.policy.policy_id}` : S.mode
  return `peer.as_${tag}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.csv`
}
// 完整导出当前搜索结果(或当前策略组)为 CSV。返回 {ok,n,capped}。
const EXPORT_CAP = 100000
export async function exportCsv(keys) {
  const ov = S.exportOverride
  if (!ov && !_tableQuery) return { ok: false }
  const defs = colDefs().filter(c => keys.includes(c.key))
  if (!defs.length) return { ok: false }
  let rows
  if (ov?.rows) {
    rows = ov.rows.slice(0, EXPORT_CAP)
  } else {
    const { src, where, cols, order } = _tableQuery
    try {
      rows = _tableQuery.ranked ? await queryPage(_tableQuery, EXPORT_CAP)
        : await q(`SELECT ${cols} FROM ${src} ${where ? 'WHERE ' + where : ''} ORDER BY ${order} LIMIT ${EXPORT_CAP}`)
    }
    catch (e) { return { ok: false, error: e.message } }
  }
  const head = defs.map(c => csvEsc(c.label)).join(',')
  const body = rows.map(r => defs.map(c => csvEsc(c.val(r))).join(',')).join('\n')
  const csv = '﻿' + head + '\n' + body + '\n'   // BOM: Excel 正确识别 UTF-8(中文不乱码)
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a'); a.href = url; a.download = exportFilename()
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { ok: true, n: rows.length, capped: rows.length >= EXPORT_CAP }
}

function currentDetailQuery() {
  if (S.detailKind === 'asn' && S.asnView?.asn) return 'AS' + S.asnView.asn
  if (S.detailKind === 'policy' && S.policyView?.asn) return 'AS' + S.policyView.asn
  if (S.detailKind === 'prefix' && (S.insight?.prefix || S.insight?.bareIp)) return S.insight.prefix || S.insight.bareIp
  if (S.detailKind === 'domain' && S.domainView?.domain) return S.domainView.domain
  return ''
}

// 顶层视图切换(侧栏 / 移动菜单)。各视图保留自身 S 状态, 仅翻 S.view + 还原对应 URL(入历史栈, 可前进/后退)。
export function setView(v) {
  const prev = S.view
  if (v !== prev) cancelSearch()
  S.notFound = null   // 切视图(侧栏/移动菜单)离开 404
  if (v === 'whois') {
    S.probeExpanded = false   // 从「IP 探测」摊开态/其它视图回首页时收起网格
    S.view = 'whois'
    if (prev === 'trace') closeDetailState()
    if (S.detailKind) {
      // 从 /advanced 等视图带着已打开的详情回首页: 同步首页查询框与 S.whois 载荷, 隐藏首页探测卡片与 Hero。
      const q = currentDetailQuery() || (S.filters.ip || '').trim() || (S.whois?.input || '').trim()
      const kind = S.detailKind === 'asn' ? 'autnum' : S.detailKind === 'prefix' ? 'ip' : 'domain'
      const key = S.detailKind === 'asn' ? String(S.asnView?.asn || '')
        : S.detailKind === 'prefix' ? (S.insight?.prefix || S.insight?.bareIp || q)
        : (features.rdapWhois ? registrableDomain(S.domainView?.domain || q) : (S.domainView?.domain || q))
      S.whois = { input: q, kind, key, err: '' }
      S.filters.ip = q
      go(q ? '/whois/' + encodeURIComponent(q) : '/')
    } else {
      nextDetailGen()
      const inp = prev === 'routing' ? (S.filters.ip || '').trim() : (S.whois?.input || '').trim()
      if (prev === 'routing') S.whois = { input: inp, kind: null, key: null, err: '' }
      go(S.whois?.kind && inp ? '/whois/' + encodeURIComponent(inp) : '/')   // 首页 = /
    }
  } else if (v === 'trace') {
    nextDetailGen()
    S.view = 'trace'                                       // 全球路由跟踪(不依赖 DuckDB 引擎); 只有 /trace 一个路径
    S.trace = { target: '' }
    go('/trace')
  } else if (v === 'ixp') {
    openIxpBrowser()
  } else {
    if (v === prev) return
    S.view = 'routing'
    if (prev === 'whois') {
      const q = currentDetailQuery() || (S.whois?.input || '').trim()
      S.filters.ip = q
    }
    const box = (S.filters.ip || '').trim()
    go(box ? `/?q=${encodeURIComponent(box)}` : ROUTING_HOME)   // 路由分析落地页 = /advanced(peeras)
    // 切换视图只准备基础数据。真正执行 SQL 时再加载 DuckDB。
    ensureBasic().then(() => S.view === 'routing' && runSearch()).catch(() => {})
  }
}
// 路由分析的「空落地页」URL: peeras 让出 / 给 WHOIS 首页, 故用 /advanced; dn42(无 whoisView)路由本就是 /。
const ROUTING_HOME = features.whoisView ? '/advanced' : '/'

// ── 浏览器历史路由(PJAX) ──────────────────────────────────────────
// 单一真相 = 浏览器历史。开详情 pushState('/<asn|prefix>'); 面板 ←/→ = history.back()/forward();
// popstate 按 URL 重渲染。S.nav.{idx,max} 仅用于 ←/→ 的可用态。_suppressUrl 在按 URL 渲染时屏蔽回写。
let _suppressUrl = false
function go(path) {
  if (_suppressUrl || typeof history === 'undefined') return
  const cur = location.pathname + location.search
  if (cur === path) { history.replaceState({ idx: S.nav.idx }, '', path); return }   // 同 URL 不新增历史项
  const idx = S.nav.idx + 1
  history.pushState({ idx }, '', path)
  S.nav.idx = idx; S.nav.max = idx                                                    // 新前进 -> 截断更前的历史
}
export function navCanBack() { return S.nav.idx > 0 }
export function navCanFwd() { return S.nav.idx < S.nav.max }
export function navBack() { if (navCanBack()) history.back() }
export function navForward() { if (navCanFwd()) history.forward() }

function closeDetailState() { nextDetailGen(); S.detailKind = null; S.selectedPid = null; S.insight = null; S.asnView = null; S.domainView = null; S.policyView = null }
// 智能关闭: 看子页(prefix/policy/asn)且有主体上下文(ASN 或 域名) -> 先返回主体页; 否则真正关闭(再点即关)。
export function closeInsight() {
  if (S.detailKind === 'policy' && S.policyView?.asn) { showAsn(S.policyView.asn); return }
  if (S.detailKind === 'prefix' && S.subject?.kind === 'asn') { showAsn(S.subject.id); return }
  if (S.detailKind !== 'domain' && S.subject?.kind === 'domain') { showDomain(S.subject.id); return }
  hardCloseDetail()
}
// 彻底关闭(Esc / 移动端关闭): 关详情 + URL 回到搜索态。DNS 模式下保留 /dns/<域名>(左侧记录仍在);
// 否则框非空 -> /?q=, 否则根。
export function hardCloseDetail() {
  closeDetailState()
  if (S.mode === 'dns' && S.dns?.domain) { go('/dns/' + S.dns.domain); return }
  const box = (S.filters.ip || '').trim()
  go(box ? `/?q=${encodeURIComponent(box)}` : ROUTING_HOME)   // 空 -> 路由分析落地页(/advanced)
}

// 按前缀串精确开 prefix 详情(URL/popstate 用, 因 URL 只有前缀串无 pid)。命中库内同范围前缀则展开。
async function openPrefixByString(s) {
  const v6 = s.includes(':')
  const r = v6 ? ip6Range(s) : ip2range(s)
  if (!r) return
  const src = rpList(prefixesFilesForRange(r.start, r.end, v6))
  const lit = v6 ? (x => `'${x}'::UHUGEINT`) : (x => `${x}`)
  try {
    const rows = await lookup(async () => (await prefixRows(r.start, r.end, v6))
      .filter(x => x.ip_start === r.start && x.ip_end === r.end),
    () => q(`SELECT pid, prefix FROM ${src} WHERE ip_start=${lit(r.start)} AND ip_end=${lit(r.end)} ORDER BY n_paths DESC LIMIT 1`))
    if (rows[0]) { showInsight(rows[0].pid, rows[0].prefix); return }
  } catch (e) { /* 无精确匹配, 落到下面的裸 IP 判定 */ }
  // 无精确前缀 + 左侧子网表也无任何覆盖行 = 库内完全无覆盖 -> 直接开「裸 IP」抽屉(仅 WHOIS/RDAP/IRR)。
  // 有覆盖行(更大母段)时不自动开, 让用户从左表点选具体段。
  if (!S.rows.length) showBareIp(s, v6)
}

// 本站「已定义」的路径形态白名单(供 applyRoute 的 404 守卫用)。传入的 path 已去掉首尾斜杠并解码。
// 注意: 首页('')、whois/、trace/、probe 在 applyRoute 中已先行处理并 return, 不会走到这里; 故此处
// 只需覆盖剩余的「对象/视图」路由。名称搜索不占路径(走 /?q=), 故 name/text 一律视为未知 -> 404。
function isKnownRoute(path) {
  if (path === 'advanced') return true                                  // 路由分析空落地页
  if (features.peeringdb && /^ixp(\/\d+)?$/.test(path)) return true      // PeeringDB IXP 浏览器
  if (features.peeringdb && /^ixps(\/[A-Za-z]{2}(\/\d{1,4})?)?$/.test(path)) return true  // IX 目录(SSR) /ixps[/<cc>[/<page>]]
  if (/^networks(\/[A-Za-z]{2}(\/\d{1,4})?)?$/.test(path)) return true  // 国家目录(SSR) /networks[/<cc>[/<page>]]
  if (/^asset\/.+/.test(path)) return true                             // /asset/<as-set 键>
  if (/^dns\/.+/.test(path)) return true                              // /dns/<域名>
  const k = classifyQuery(path).kind                                   // 其余: 仅 ASN / IPv4 / IPv6·前缀 是合法对象路由
  return k === 'asn' || k === 'ipv4' || k === 'ipv6'
}

// 给 App.onMount 同步预判「直开此 URL 是否会落到 404」—— 与下面 applyRoute 的 404 守卫完全同源。
// 404 不依赖引擎/meta, 应像 whois/trace 一样首帧直出 NotFound, 不闪「正在加载查询引擎」。
export function isNotFoundPath() {
  if (typeof location === 'undefined') return false
  const path = decodeURIComponent(location.pathname).replace(/^\/+/, '').replace(/\/+$/, '')
  if (path === '') return false                                                          // 首页
  if (features.whoisView && (path === 'whois' || path.startsWith('whois/') || path === 'probe')) return false
  if (features.routeTrace && (path === 'trace' || path.startsWith('trace/'))) return false
  return !isKnownRoute(path)
}

// 解析 URL(路径 /<asn|prefix> 或 ?q=<词>)并渲染。initial=首次加载(种 history.state.idx); 否则 popstate。
export async function applyRoute({ initial = false } = {}) {
  cancelSearch()
  _suppressUrl = true
  try {
    if (initial && history.state?.idx == null) history.replaceState({ idx: 0 }, '', location.pathname + location.search)
    S.nav.idx = history.state?.idx ?? 0
    if (initial) S.nav.max = S.nav.idx
    const sp = new URLSearchParams(location.search)
    const q0 = sp.get('q')
    const path = decodeURIComponent(location.pathname).replace(/^\/+/, '').replace(/\/+$/, '')
    S.notFound = null                              // 每次路由都先清 404 态(上次 404 -> 这次正常路由即恢复)
    S.view = 'routing'                             // 默认顶层视图; whois 分支改 'whois'(从 whois 后退到路由 URL 即自动复位)
    // peeras 首页 = WHOIS 视图: 空路径且无 ?q(落地页), 以及 /whois[/<q>] 深链。纯 RDAP, 不碰引擎。
    // dn42(无 whoisView)空路径仍走下面的路由空落地页, 不进 whois。
    if (features.whoisView && ((path === '' && q0 == null) || path === 'whois' || path.startsWith('whois/') || path === 'probe')) {
      S.loading = false
      runWhois(path.startsWith('whois/') ? decodeURIComponent(path.slice(6)) : '')
      S.probeExpanded = (path === 'probe')   // /probe -> 直接进「IP 探测」摊开态(runWhois 已先置 false)
      return
    }
    // /trace[?nt=<id>] -> 全球路由跟踪(纯前端 MTR/traceMap 可视化, 不碰 DuckDB 引擎)。
    // ?nt= NextTrace traceMap JSON 深链；路径段仍规范化掉，避免和 IP/prefix 路由冲突。
    if (features.routeTrace && (path === 'trace' || path.startsWith('trace/'))) {
      S.loading = false
      S.view = 'trace'
      const nt = (sp.get('nt') || '').trim()
      S.trace = { target: '', ntraceId: nt }
      if (path !== 'trace' && typeof history !== 'undefined') {
        history.replaceState(history.state || { idx: S.nav.idx }, '', nt ? `/trace?nt=${encodeURIComponent(nt)}` : '/trace')
      }
      return
    }
    // ── 通用路由守卫(404)──────────────────────────────────────────────
    // 走到这里说明已排除首页 / whois / trace / probe 等已处理的视图路由。
    // 只放行本站**已定义**的路径形态;其余任何乱打的 URL 一律 404(整站守卫, 不限于路由服务,
    // 也不必加载 34MB 查询引擎)。真正的「按名称搜索」走 /?q=(下面的 q0 分支), 不占用路径。
    if (path && !isKnownRoute(path)) {
      S.loading = false
      S.notFound = { target: decodeURIComponent(location.pathname) }
      return
    }
    try { await ensureBasic() } catch { S.loading = false; return }
    S.loading = false
    if (features.peeringdb && (path === 'ixp' || path.startsWith('ixp/'))) {
      const id = path.startsWith('ixp/') ? Number(path.slice(4)) : null
      await openIxpBrowser(id)
    } else if (path === 'advanced') {              // /advanced -> 路由分析空落地页(peeras 让出 / 给 WHOIS 首页后的去处)
      closeDetailState()
      await runSearch()
    } else if (path.startsWith('asset/')) {        // /asset/<as-set 键> -> 左侧嵌套列表
      const key = decodeURIComponent(path.slice(6))
      S.filters.ip = key
      await runAsSet(key)
    } else if (path.startsWith('dns/')) {          // /dns/<域名> -> DNS 视图(dn42 无 DoH: registry 域名 whois)
      const domain = path.slice(4)
      S.filters.ip = domain
      if (features.dns) await runDns(domain)
      else runDomainWhois(domain)
    } else if (path) {
      const probe = classifyQuery(path)
      S.filters.ip = path
      if (probe.kind === 'asn') {
        const polParam = (sp.get('policy') || '').trim()
        if (polParam && S.meta?.has_policies) {
          await runSearch(false, { forceOpenAsn: false })
          await showPolicy(probe.asn, polParam, { push: false })
        } else {
          await runSearch(false, { forceOpenAsn: true })
        }
      } else {
        await runSearch()
        if (probe.kind === 'ipv4' || probe.kind === 'ipv6') await openPrefixByString(path)
      }
    } else if (q0 != null) {
      S.filters.ip = q0
      await runSearch()
    } else {
      closeDetailState()
      await runSearch()
    }
  } finally { _suppressUrl = false }
}
