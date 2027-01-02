// DuckDB-WASM 数据层 (从 web_ref/app.js 移植)。无后端: 浏览器对静态 parquet 发 HTTP Range 查询。
import { S } from './store.svelte.js'
import { features } from './site.js'
import { t } from './i18n.js'
import { warmAsnNameIndex, setAsnNameData } from './bgp.js'
import { fetchTrace } from './geo.js'
import { progressBegin, progressSet, progressFinish, progressAbort } from './progress.js'
// DuckDB-WASM 资产经 Vite `?url` 打包: 输出带内容 hash 的独立资源(不内联到 JS), 随 dist 部署。
// **wasm 自托管的边界**: CN 镜像(Caddy, 无大小限制)同源托管完整 wasm;**CF Pages 单文件 ≤25MiB,
// 而 duckdb-eh/mvp.wasm 达 33/39MB 放不下** -> CF 部署临时移出这俩 wasm(见 daily-refresh 3b),
// CF 路径下 wasm 同源取不到时回退外部 CDN(见 CDN_DIST / wasmSrcs)。worker(<1MB)与 JS API 始终同源打包。
import wasmMvp from '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm?url'
import workerMvp from '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js?url'
import wasmEh from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url'
import workerEh from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url'

const DUCKDB_VER = '1.32.0'
// wasm 解压后字节数(进度条分母): 流式读到的是**解压后**字节, content-length 多为压缩值不可用 ->
// 用此已知常数算下载百分比。与 DUCKDB_VER 绑定; 升级版本时同步更新(偏差也无妨, 收尾会补满 100%)。
const WASM_BYTES = { eh: 34242586, mvp: 39362651 }
// CF Pages 路径下 wasm 的外部回退源(同源放不下时按序尝试)。两个全球 CDN 互为备份、均带 CORS。
// 文件用 duckdb 官方原名(非 hash); 仅 CF 海外/直连节点会用到, 国内主路径走 CN VPS 同源、不碰这里。
const CDN_DIST = [
  `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${DUCKDB_VER}/dist`,
  `https://unpkg.com/@duckdb/duckdb-wasm@${DUCKDB_VER}/dist`,
]

// 数据宿主只跟随实际入口，GeoDNS 暂停时不主动连接 CN 镜像。
const SAME = new URL('./data', document.baseURI).href.replace(/\/$/, '')       // 同源 /data
const CN_ORIGIN = (import.meta.env.VITE_CN_BASE || 'https://cn.peer.as').replace(/\/$/, '')
let CN_HOST = 'cn.peer.as'; try { CN_HOST = new URL(CN_ORIGIN).hostname } catch { /* 默认 cn.peer.as */ }
// 海外数据宿主: 数据已**与前端解耦**到独立 CF Pages 项目(data.peer.as,同样边缘分发),
// 前端项目不再含 /data。海外 CF 用户从此取数;也是所有路径的最终回退源。仅 peeras(cnMirror)用;
// dn42 等无 cn 镜像的站仍走同源 /data(其前端项目自带数据)。
const OVERSEAS = (import.meta.env.VITE_DATA_BASE || 'https://data.peer.as/data').replace(/\/$/, '')

export let DATA = SAME             // parquet/json 基址。ES module 活绑定: 重新赋值后各处即时生效。
export let edge = 'cf'             // 'cf' | 'cn', 仅诊断用。

// CF 路径的大 wasm 保持走 CDN，直连 CN 和本地优先同源。
function wasmSrcs(assetUrl, cdnName, sameOriginMissing) {
  const abs = new URL(assetUrl, document.baseURI)
  const cdn = CDN_DIST.map(d => `${d}/${cdnName}`)
  if (sameOriginMissing && edge === 'cf') return cdn   // CF Pages 上大 wasm 不存在 -> 直接 CDN
  return [abs.href, ...cdn]                             // CN VPS/本地同源有; worker 任何路径同源有
}

let db = null, conn = null

// 首页探测可能抢在 App 启动完成前调用 ensureMeta，共用同一次入口判定。
let entryPromise
export function configure() {
  return entryPromise ??= selectEntry()
}

async function selectEntry() {
  DATA = OVERSEAS; edge = 'cf'   // 默认(海外 CF): 走独立数据项目 data.peer.as
  // Vite dev server 可能通过 0.0.0.0 暴露后用 LAN IP / 临时域名访问, 这些 host 不会命中
  // localhost 分支, 也没有真实 /cdn-cgi/trace。开发态始终用 web/public/data(本 worktree 的 dist/data symlink)。
  if (import.meta.env.DEV) { DATA = SAME; edge = 'cn'; return edge }
  // 本站无 cn.peer.as 整站镜像(profile cn_mirror=false, 如 dn42): 永远同源(其前端项目自带 /data),
  // 不做任何 CN 探测/分流, 也不碰 data.peer.as(那是 peeras 数据集, dn42 切过去会加载错 meta/parquet 直接炸)。
  if (!features.cnMirror) { DATA = SAME; return edge }
  // 1) 同源即正确源的两种情形, 直接定盘(不必探 trace):
  //    - 直连 CN 机器(host=cn.peer.as): 同源即 CN 机器, 数据 /data 同源(Caddy 本地)。
  //    - 本地 serve(localhost/127.0.0.1/::1): 同源即本地 dist(自带 /data 与同源 wasm)。
  //    两者均 edge='cn' —— 让 wasm 走同源优先(见 wasmSrcs: edge!='cf' 时同源优先, 否则大 wasm 直奔 CDN)。
  const host = location.hostname
  if (host === CN_HOST || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
    DATA = SAME; edge = 'cn'
    return edge
  }
  // 只有直连 Caddy 才带 edge=cn。Cloudflare 的 loc 只表示访客位置。
  // 复用 geo.fetchTrace() 共享 promise(消除首页重复 /cdn-cgi/trace 请求), 仍保留 1200ms 入口判定超时。
  let timer
  try {
    const tr = await Promise.race([
      fetchTrace(),
      new Promise(r => { timer = setTimeout(() => r(null), 1200) }),
    ])
    if (tr?.edge === 'cn') {
      DATA = SAME
      edge = 'cn'
    }
  } catch { /* 无法确认入口时使用 data.peer.as */ }
  finally { clearTimeout(timer) }
  return edge
}

// 仅在直连 CN 时使用同源 DoH 和 WHOIS 代理。
export function cnProxyBase() {
  if (edge === 'cn' && typeof location !== 'undefined' && /(^|\.)peer\.as$/.test(location.hostname)) return ''
  return null
}

export async function getJSON(url, opts) {
  const r = await fetch(url, opts)
  if (!r.ok) throw new Error(`${url} → ${r.status}`)
  return r.json()
}

// meta/asnames 等关键 JSON 的「带回退」取数: 先试选定宿主(可能是 CN VPS), 失败则整体回退 CF
// 并把后续数据源也切回 CF(consistent fallback)。path 形如 `/meta.json`、`/asnames.json?v=…`。
export async function getData(path, opts) {
  try { return await getJSON(`${DATA}${path}`, opts) }
  catch (e) {
    // 取数失败 -> 回退到海外数据项目(data.peer.as, 权威边缘源)。dn42(无 cn 镜像)无此项目, 不回退(throw)。
    if (features.cnMirror && DATA !== OVERSEAS) { DATA = OVERSEAS; edge = 'cf'; return await getJSON(`${OVERSEAS}${path}`, opts) }
    throw e
  }
}

// 数据版本查询串: meta.version 拼成 ?v=<hash>。数据一变 version 就变 -> URL 变 -> 旧缓存(浏览器/CDN)失效。
// 所有 parquet/asnames URL 都带上它; 因此即便 parquet 长缓存(max-age=86400)也不会读到过期数据。
export const dv = () => { const v = S.meta?.version; return v ? `?v=${encodeURIComponent(v)}` : '' }

// 版本入名: 升级 duckdb 自动弃旧缓存。`-r3`: 早期版本曾把坏响应(CF SPA-200 HTML / 空/截断的大 wasm)
// 误存进缓存导致持续空白; 配合下方「字节级校验」从源头堵死, bump 版本名再弃一次历史毒化缓存。
const WASM_CACHE = `duckdb-wasm-${DUCKDB_VER}-r3`

// 校验取到的字节确实是预期资源, 而非空/截断/被 CF SPA 回的 HTML。坏数据一律不入缓存、不喂 duckdb。
// wasm: 必须以 magic `00 61 73 6d` 开头; worker(JS): 非空且不以 '<'(0x3c, HTML)开头。
function validBytes(buf, isWasm) {
  if (!buf || buf.byteLength < 8) return false
  const u = new Uint8Array(buf, 0, 4)
  if (isWasm) return u[0] === 0x00 && u[1] === 0x61 && u[2] === 0x73 && u[3] === 0x6d
  return u[0] !== 0x3c
}

// 流式读 Response, 边读边上报进度(frac=已读/expectBytes)。返回拼好的 ArrayBuffer。
// expectBytes 用解压后大小: content-length 在 gzip 下是压缩值会算超 100%, 故优先用已知常数(无则退 content-length)。
async function readWithProgress(r, onProgress, expectBytes) {
  const total = expectBytes || Number(r.headers.get('content-length')) || 0
  const reader = r.body.getReader()
  const chunks = []; let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value); received += value.length
    if (total) onProgress(received / total)
  }
  let len = 0; for (const c of chunks) len += c.length
  const out = new Uint8Array(len); let off = 0
  for (const c of chunks) { out.set(c, off); off += c.length }
  return out.buffer
}

// 把大体积 wasm/worker 存进 Cache Storage, 以 blob: URL 交给 duckdb。
// 为何不靠浏览器 HTTP 缓存: eh.wasm 解压后 34MB, 超出磁盘缓存单资源上限 -> 易缓存失败/截断、每刷新重下;
// 故 fetch 一律 `no-store`(不读不写 HTTP 缓存), 改由 Cache Storage(无单资源上限)持久化。
// urls 按序尝试(CN 镜像/同源/CDN), 每个候选都做字节级校验, 首个合法即止并存入。键与宿主无关(稳定)。
// onProgress(frac 0..1) + expectBytes: 仅大 wasm 传, 用流式读上报真实下载进度(分母为解压后已知大小)。
// 缓存命中则瞬时返回(不调 onProgress); 其它候选(worker)走普通 arrayBuffer。
async function cachedBlobURL(key, urls, type, isWasm, onProgress, expectBytes) {
  const req = `${location.origin}/__duckdbwasm__/${key}`
  let cache, buf
  try {
    cache = await caches.open(WASM_CACHE)
    const hit = await cache.match(req)
    if (hit) {
      const b = await hit.arrayBuffer()
      if (validBytes(b, isWasm)) buf = b          // 命中且合法: 用缓存
      else await cache.delete(req).catch(() => {}) // 命中但坏(历史毒化): 删除并回退到重新取
    }
  } catch { /* 无 Cache API */ }
  if (!buf) {
    let err
    for (const u of urls) {
      try {
        const r = await fetch(u, { cache: 'no-store' })
        if (!r.ok) { err = new Error(`${u} → ${r.status}`); continue }
        const b = onProgress && r.body ? await readWithProgress(r, onProgress, expectBytes) : await r.arrayBuffer()
        if (!validBytes(b, isWasm)) { err = new Error(`${u} → 非法内容(${b.byteLength}B)`); continue }
        buf = b
        try { if (cache) await cache.put(req, new Response(b, { headers: { 'content-type': type } })) }
        catch { /* 配额/无痕: 不缓存也能用 */ }
        break
      } catch (e) { err = e }
    }
    if (!buf) throw err
  }
  return URL.createObjectURL(new Blob([buf], type ? { type } : undefined))
}

export async function initDuck() {
  // 首次引擎加载进度条(各阶段步进; wasm 下载段为真实字节进度)。失败由 ensureEngine 的 catch 收起(progressAbort)。
  progressBegin(); S.msg = t('loading')
  // JS API: 动态 import 打包出的同源 chunk(惰性加载, 不进首屏; 不再碰 jsDelivr)。
  const duckdb = await import('@duckdb/duckdb-wasm')
  // 候选 bundle 指向打包资产(?url); selectBundle 按浏览器特性挑 mvp/eh。
  const picked = await duckdb.selectBundle({
    mvp: { mainModule: wasmMvp, mainWorker: workerMvp },
    eh:  { mainModule: wasmEh,  mainWorker: workerEh },
  })
  const variant = picked.mainModule === wasmEh ? 'eh' : 'mvp'
  progressSet(0.08)
  // worker.js + 大 wasm 并行经 Cache Storage 拉取(跨刷新命中); wasmSrcs 给候选: CN 镜像优先 / 同源 / CDN 兜底。
  // cdnName 用 duckdb 官方原名(CDN 上即此名): worker=duckdb-browser-<v>.worker.js, wasm=duckdb-<v>.wasm。
  // wasm 是首载主成本(~34/39MB): 流式上报真实下载进度, 占进度条 0.08→0.78 段(缓存命中则瞬时跳过)。
  const [workerUrl, wasmUrl] = await Promise.all([
    cachedBlobURL(`${variant}.worker.js`,
      wasmSrcs(picked.mainWorker, `duckdb-browser-${variant}.worker.js`, false), 'text/javascript', false),
    cachedBlobURL(`${variant}.wasm`,
      wasmSrcs(picked.mainModule, `duckdb-${variant}.wasm`, true), 'application/wasm', true,
      frac => progressSet(0.08 + frac * 0.70), WASM_BYTES[variant]),
  ])

  const worker = new Worker(workerUrl)
  const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING)
  resetParquetCache()
  db = new duckdb.AsyncDuckDB(logger, worker)
  progressSet(0.80)
  await db.instantiate(wasmUrl, picked.pthreadWorker)
  progressSet(0.88)
  // 全 GET 模式: 关掉 duckdb-wasm 读 parquet 前的 HEAD(取大小/Range 支持)与 Range 探测,
  // 每个分片只发一条普通 GET(200, 无 Range 头) —— 直接整片下。我们的分片是手工小分片 + 文件级
  // 区间裁剪(prefixes_ip/pathsearch_origin 等), 本就不依赖 duckdb 的 Range 部分读; 整片 GET 让
  // 不可变 ?v= URL 100% 落浏览器磁盘缓存(max-age=1y), 二次访问/重复查询零网络, 且消灭首屏串行
  // HEAD RTT 链。forceFullHttpReads 需配 allowFullHttpReads=true(否则全 GET 分支不执行)。
  await db.open({
    path: ':memory:',
    filesystem: { reliableHeadRequests: false, allowFullHttpReads: true, forceFullHttpReads: true },
  })
  URL.revokeObjectURL(workerUrl)
  URL.revokeObjectURL(wasmUrl)   // instantiate 已读完 wasm, 释放 blob
  conn = await db.connect()
  progressSet(0.90); S.msg = t('loading_ext')   // parquet 扩展加载阶段
  // **顺序关键(踩过坑)**: 必须先 setupExtensions 再 tuneSession。tuneSession 里的
  // `SET parquet_metadata_cache=true` 是 **parquet 扩展注册的设置**, DuckDB 为满足该 SET 会
  // autoload parquet(PhysicalSet -> AutoloadExtensionByConfigName)。若此时仓库还没指到自托管,
  // autoload 就跨境拉 extensions.duckdb.org。setupExtensions 先跑(已 LOAD parquet)后, 该 SET
  // 不再触发任何 autoload; 即便 eager 预热失败, 仓库也已指向自托管, autoload 不跨境。
  await setupExtensions(variant)
  await tuneSession()
  progressFinish()   // 补满淡出(asnames/org 由 ensureEngine 并行小补, 不计入)
}

// meta.json 单次加载(它带 version, 决定其它文件的 ?v=, 以及 files 文件清单)。**App 启动与任何按需查询
// 共用这一个 promise** —— 关键: 首页自助探测(SelfProbe)在 meta 到位前就会触发 ensureEngine, 若引擎抢先就绪而
// S.meta 仍为 null, enrichIp 读到的文件清单是空数组 -> read_parquet([]) 抛错 -> 误报「库内无前缀覆盖」。
// 让 ensureEngine 也经此等到 meta 即可堵死该竞态。幂等; 失败不缓存(允许重试)。no-cache: 条件请求拿最新。
let _metaPromise = null
let _metaCheckedAt = 0
export function ensureMeta() {
  if (S.meta) return Promise.resolve(S.meta)
  if (!_metaPromise) {
    _metaPromise = configure().then(() => getData('/meta.json', { cache: 'no-cache' }))
      .then(m => { S.meta = m; _metaCheckedAt = Date.now(); return m })
      .catch(e => { _metaPromise = null; throw e })
  }
  return _metaPromise
}

// 复查服务端 meta.json 是否已发布新数据版本(每 2h/8h 自动刷新后会原地覆盖同名 parquet 分片)。
// 非强制调用自带 5 分钟节流，避免高频请求；命中新版本时原子更新 S.meta 并后台刷新字典，返回 true。
const META_CHECK_MS = 5 * 60 * 1000
let _refreshMetaP = null
export function refreshMeta({ force = false } = {}) {
  if (!S.meta) return ensureMeta().then(() => false)
  if (!force && Date.now() - _metaCheckedAt < META_CHECK_MS) return Promise.resolve(false)
  if (!_refreshMetaP) {
    const prev = S.meta.version
    _refreshMetaP = configure()
      .then(() => getData('/meta.json', { cache: 'no-cache' }))
      .then(fresh => {
        _metaCheckedAt = Date.now()
        if (!fresh?.version || fresh.version === prev) return false
        S.meta = fresh
        _citiesPromise = null
        S.cities = null
        getData(`/asnorg.json${dv()}`).then(o => { S.asnOrg = o }).catch(() => {})
        getData(`/asnames.json${dv()}`).then(names => {
          S.asnNames = names
          setAsnNameData({ full: names, reg: fresh.asn_names, regEn: fresh.asn_names_en })
          warmAsnNameIndex()
        }).catch(() => {})
        return true
      })
      .catch(() => false)
      .finally(() => { _refreshMetaP = null })
  }
  return _refreshMetaP
}

// 城市字典惰性加载: 新数据从 meta.json 拆分到 /cities.json?v= (节省 ~770KB no-cache 首屏载荷),
// 旧数据仍内联在 S.meta.cities。幂等去重; 失败或无地理站点(dn42)返回 {} 不抛错。
let _citiesPromise = null
export function ensureCities() {
  if (S.cities) return Promise.resolve(S.cities)
  if (S.meta?.cities) { S.cities = S.meta.cities; return Promise.resolve(S.cities) }
  if (!S.meta?.has_cities_file) return Promise.resolve({})
  if (!_citiesPromise) {
    _citiesPromise = getData(`/cities.json${dv()}`)
      .then(d => { S.cities = d || {}; return S.cities })
      .catch(() => { _citiesPromise = null; return {} })
  }
  return _citiesPromise
}

// Ordinary lookups need metadata and names, but no SQL engine.
let basicPromise
export function ensureBasic() {
  return basicPromise ??= ensureMeta().then(async meta => {
    getData(`/asnorg.json${dv()}`).then(o => { S.asnOrg = o }).catch(() => {})
    const names = await getData(`/asnames.json${dv()}`).catch(() => ({}))
    S.asnNames = names
    setAsnNameData({ full: names, reg: meta.asn_names, regEn: meta.asn_names_en })
    warmAsnNameIndex()
  }).catch(e => { basicPromise = null; throw e })
}

// Only advanced analysis and the compatibility fallback need DuckDB.
let _enginePromise = null
export function ensureEngine() {
  if (_enginePromise) return _enginePromise
  _enginePromise = (async () => {
    S.loading = true
    try {
      await configure()
      await Promise.all([initDuck(), ensureBasic()])
    } catch (e) {
      progressAbort()
      S.fatal = `DuckDB-WASM: ${e.message}`
      S.loading = false
      _enginePromise = null
      throw e
    }
    S.ready = true; S.loading = false; S.msg = ''
  })()
  return _enginePromise
}

// 会话级缓存设置(内存, **仅本会话、不跨刷新**): 减少对同一文件的重复元数据请求 —— 主要是 read_parquet
// 前为取文件大小发的 HEAD(~200ms RTT), 以及 parquet footer 重复解析。同一会话内重复读同一分片即可跳过。
// 逐条 try: 不同 duckdb 版本设置名可能有差异, 缺失则忽略, 不影响主流程。
async function tuneSession() {
  for (const sql of [
    `SET enable_http_metadata_cache=true`,   // 缓存 HTTP 文件元数据(HEAD 取的大小/支持 Range 等)
    `SET enable_object_cache=true`,           // 缓存已解析对象(parquet 元数据), 跨查询复用
    `SET parquet_metadata_cache=true`,        // 缓存 parquet footer 元数据
  ]) {
    try { await conn.query(sql) } catch { /* 该版本无此设置: 忽略 */ }
  }
}

// read_parquet 会 autoload **parquet 扩展**(~3MB)。默认从 extensions.duckdb.org 跨境拉, 首查卡 ~2s。
// 自托管: 把扩展仓库指到同源, 启动即预装+加载、首查不卡。
// 引擎按 `${repo}/<引擎版本>/wasm_<variant>/parquet.duckdb_extension.wasm` 取(版本由引擎自填);
// 文件 vendor 在 dist/duckdb-ext/(见 scripts/vendor-duckdb-ext.sh)。**带回退**: 自托管源**确实**不可用(缺文件/被
// CF 当 SPA 回 200 HTML)时, RESET 回退官方 extensions.duckdb.org(退化成默认行为, 不炸)。
//
// **关键(踩过坑)**: eager `INSTALL parquet` 在 duckdb-wasm 浏览器端可能偶发抛错(即便自托管源完全可用); 旧逻辑
// 一抛错就无条件 RESET 回官方源, 于是随后 read_parquet 的 autoload 跨境拉扩展 —— 这正是「自托管失效又跨境」的回归。
// 现在: **只有探测确认自托管扩展真的坏了(取不到 wasm magic)才 RESET**; 否则保留自托管仓库, autoload 仍走自托管。
async function setupExtensions(variant) {
  const repo = new URL('./duckdb-ext', document.baseURI).href.replace(/\/$/, '')
  try {
    await conn.query(`SET custom_extension_repository='${repo}'`)
    await conn.query(`SET autoinstall_extension_repository='${repo}'`)
    await conn.query(`INSTALL parquet`)   // 预装(从自托管源)
    await conn.query(`LOAD parquet`)       // 预热: 首个 read_parquet 不再触发拉取
  } catch (e) {
    // eager 预热失败。**不无条件 RESET**(那会让 autoload 跨境)。先探测自托管扩展是否真坏。
    if (await selfHostExtBroken(repo, variant)) {
      try {
        await conn.query(`RESET custom_extension_repository`)
        await conn.query(`RESET autoinstall_extension_repository`)
      } catch { /* ignore */ }
    }
    // 自托管可用但 eager 失败: 保留仓库, read_parquet 时 autoload 自走自托管(不跨境), 仅首查略慢。
  }
}

// 探测自托管 parquet 扩展是否不可用: 取扩展文件头几个字节校验 wasm magic(`\0asm`)。
// 取不到 / 非 wasm(SPA-200 HTML / 404)=> 坏 => 回退官方源。只在 eager 预热失败时调用(happy path 不调)。
// 用 Range 取头部; 若上游忽略 Range 返回整文件(如 CF), 也只读首个 chunk 后 cancel(), 不整下 3MB。
async function selfHostExtBroken(repo, variant) {
  try {
    const ver = await db.getVersion()   // 形如 'v1.4.3'
    const url = `${repo}/${ver}/wasm_${variant}/parquet.duckdb_extension.wasm`
    const r = await fetch(url, { cache: 'no-store', headers: { Range: 'bytes=0-7' } })
    if (!r.ok && r.status !== 206) return true
    const reader = r.body.getReader()
    const { value } = await reader.read()
    reader.cancel().catch(() => {})
    const b = value || new Uint8Array()
    return !(b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d)
  } catch {
    return true
  }
}

// ── Parquet 分片并行预取 + 内存 LRU 缓存(registerFileBuffer) ────────────────────────
// DuckDB-WASM 1.32 对 http(s):// 路径在 glob()/checkFile() 阶段仍会逐文件发同步 HEAD XHR,
// 且多文件数组在单线程 worker 内串行 GET。对常规点查/多表 JOIN(≤12 个分片)改为:
//   1) 浏览器 fetch() 并行拉取所有未命中分片(带 ?v= 命中 HTTP immutable 磁盘缓存, 零 HEAD);
//   2) registerFileBuffer 注册为本地虚拟名(pq_N.parquet) -> DuckDB 直接内存读, 零 XHR/HEAD;
//   3) 带活跃引用计数(refs)与字节/文件数上限的 LRU 淘汰(dropFile 释放 WASM 堆内存)。
// 排序分页和导出由 queryPage 分批处理，避免直接传 URL 给 DuckDB 触发逐片 HEAD。
const PQ_PREFETCH_MAX_FILES = 12
const PQ_CACHE_MAX_BYTES = 80 * 1024 * 1024
const PQ_CACHE_MAX_FILES = 32
const PQ_LIST_RE = /read_parquet\(\[(?:'[^']*'(?:,\s*'[^']*')*)\]\)/g
const PQ_URL_RE = /'(https?:\/\/[^']+)'/g
const _pqCache = new Map()      // url -> { url, vname, size, refs, lastUsed }
const _pqInflight = new Map()   // url -> Promise<entry>
let _pqTotalBytes = 0, _pqSeq = 0, _pqTick = 0

function resetParquetCache() {
  _pqCache.clear()
  _pqInflight.clear()
  _pqTotalBytes = 0
}

export async function fetchParquetBuf(url) {
  const load = async u => {
    const r = await fetch(u)
    if (!r.ok) throw new Error(`${u} → ${r.status}`)
    const buf = await r.arrayBuffer()
    // 校验 Parquet magic 'PAR1', 防止 SPA-200 HTML 或截断响应被注入 DuckDB
    if (buf.byteLength < 12) throw new Error(`${u} → truncated (${buf.byteLength}B)`)
    const u8 = new Uint8Array(buf, 0, 4)
    if (u8[0] !== 0x50 || u8[1] !== 0x41 || u8[2] !== 0x52 || u8[3] !== 0x31) {
      throw new Error(`${u} → invalid parquet`)
    }
    return buf
  }
  try { return await load(url) }
  catch (e) {
    if (features.cnMirror && DATA !== OVERSEAS && url.startsWith(`${DATA}/`)) {
      const fb = `${OVERSEAS}${url.slice(DATA.length)}`
      DATA = OVERSEAS; edge = 'cf'
      return await load(fb)
    }
    throw e
  }
}

function evictParquet(reserveBytes = 0) {
  const maxBytes = Math.max(0, PQ_CACHE_MAX_BYTES - reserveBytes)
  if (_pqTotalBytes <= maxBytes && _pqCache.size <= PQ_CACHE_MAX_FILES) return
  const idle = [..._pqCache.values()].filter(e => e.refs === 0).sort((a, b) => a.lastUsed - b.lastUsed)
  for (const e of idle) {
    if (_pqTotalBytes <= maxBytes && _pqCache.size <= PQ_CACHE_MAX_FILES) break
    _pqCache.delete(e.url)
    _pqTotalBytes = Math.max(0, _pqTotalBytes - e.size)
    db?.dropFile(e.vname).catch(() => {})
  }
}

async function acquireParquet(url) {
  for (;;) {
    const hit = _pqCache.get(url)
    if (hit) {
      hit.refs++
      hit.lastUsed = ++_pqTick
      return hit
    }
    let p = _pqInflight.get(url)
    if (!p) {
      p = (async () => {
        const buf = await fetchParquetBuf(url)
        evictParquet(buf.byteLength)
        const vname = `pq_${++_pqSeq}.parquet`
        await db.registerFileBuffer(vname, new Uint8Array(buf))
        const entry = { url, vname, size: buf.byteLength, refs: 0, lastUsed: ++_pqTick }
        _pqCache.set(url, entry)
        _pqTotalBytes += entry.size
        return entry
      })().finally(() => { _pqInflight.delete(url) })
      _pqInflight.set(url, p)
    }
    const entry = await p
    if (_pqCache.get(url) === entry) {
      entry.refs++
      entry.lastUsed = ++_pqTick
      return entry
    }
  }
}

function releaseParquet(entries) {
  for (const e of entries) e.refs = Math.max(0, e.refs - 1)
  evictParquet()
}

function extractParquetUrls(sql) {
  const urls = new Set()
  for (const m of sql.matchAll(PQ_LIST_RE)) {
    for (const u of m[0].matchAll(PQ_URL_RE)) urls.add(u[1])
  }
  return [...urls]
}

function rowsToObjects(res) {
  return res.toArray().map(row => {
    const o = row.toJSON()
    for (const k in o) if (typeof o[k] === 'bigint') o[k] = Number(o[k])
    return o
  })
}

// 跑 SQL, 返回普通对象数组 (顶层 BigInt -> Number)。可选 isStale() 为真时跳过入队, 避免过期查询堵塞单线程 worker。
export async function q(sql, isStale) {
  if (isStale?.()) return []
  if (!S.ready) await ensureEngine()
  if (isStale?.()) return []
  const urls = extractParquetUrls(sql)
  if (!urls.length || urls.length > PQ_PREFETCH_MAX_FILES) {
    return rowsToObjects(await conn.query(sql))
  }
  const { entries: acquired, failed } = await acquireBatch(urls)
  try {
    if (failed) throw failed.reason
    const map = new Map(acquired.map(e => [e.url, e.vname]))
    if (isStale?.()) return []
    const rewritten = sql.replace(PQ_LIST_RE, m =>
      m.replace(PQ_URL_RE, (_, u) => map.has(u) ? `'${map.get(u)}'` : `'${u}'`)
    )
    return rowsToObjects(await conn.query(rewritten))
  } finally {
    if (acquired.length) releaseParquet(acquired)
  }
}

// Always wait for sibling fetches before releasing their references, including
// on failure. A pending batch may finish while the worker scans the last one.
async function acquireBatch(urls) {
  const parts = await Promise.allSettled(urls.map(acquireParquet))
  const entries = parts.filter(p => p.status === 'fulfilled').map(p => p.value)
  const failed = parts.find(p => p.status === 'rejected')
  return { entries, failed }
}

// Filter and rank each batch in DuckDB, keeping only its first offset + limit
// rows. A row below that cut cannot make the global page. Never apply OFFSET
// inside a batch. Only projected columns reach the temporary table, not blobs.
let scanSeq = 0
const SCAN_BATCH = 4
export async function queryPage({ src, cols, where, order }, limit, offset = 0, stale, progress, onPartial, previewLimit = limit) {
  if (stale?.()) return []
  const urls = extractParquetUrls(src)
  const select = from => `SELECT ${cols} FROM ${from} ${where ? 'WHERE ' + where : ''} ORDER BY ${order}`
  const page = `LIMIT ${limit} OFFSET ${offset}`
  progress?.(0, urls.length)
  if (urls.length <= SCAN_BATCH) {
    const rows = await q(`${select(src)} ${page}`, stale)
    if (!stale?.()) progress?.(urls.length, urls.length)
    return rows
  }
  if (!S.ready) await ensureEngine()
  if (stale?.()) return []
  const table = `scan_hits_${++scanSeq}`
  const batchTbl = `${table}_b`
  let pending = acquireBatch(urls.slice(0, SCAN_BATCH))
  let created = false, batchCreated = false
  try {
    for (let i = 0; i < urls.length; i += SCAN_BATCH) {
      const { entries, failed } = await pending
      pending = null
      try {
        if (stale?.()) return []
        if (failed) throw failed.reason
        const next = i + entries.length
        if (next < urls.length) pending = acquireBatch(urls.slice(next, next + SCAN_BATCH))
        const local = `read_parquet([${entries.map(e => "'" + e.vname + "'").join(',')}])`
        if (onPartial && next < urls.length) {
          await conn.query(`CREATE OR REPLACE TEMP TABLE ${batchTbl} AS ${select(local)} LIMIT ${offset + limit}`)
          batchCreated = true
          const write = created ? `INSERT INTO ${table} SELECT * FROM ${batchTbl}` : `CREATE TEMP TABLE ${table} AS SELECT * FROM ${batchTbl}`
          await conn.query(write)
          created = true
          if (stale?.()) return []
          progress?.(next, urls.length)
          const part = rowsToObjects(await conn.query(`SELECT * FROM ${batchTbl} LIMIT ${previewLimit}`))
          if (stale?.()) return []
          if (part.length) onPartial(part, next, urls.length)
        } else {
          const write = created ? `INSERT INTO ${table}` : `CREATE TEMP TABLE ${table} AS`
          await conn.query(`${write} ${select(local)} LIMIT ${offset + limit}`)
          created = true
          if (stale?.()) return []
          progress?.(next, urls.length)
        }
      } finally {
        releaseParquet(entries)
      }
    }
    return rowsToObjects(await conn.query(`SELECT * FROM ${table} ORDER BY ${order} ${page}`))
  } finally {
    if (pending) pending.then(({ entries }) => releaseParquet(entries))
    if (batchCreated) await conn.query(`DROP TABLE IF EXISTS ${batchTbl}`).catch(() => {})
    if (created) await conn.query(`DROP TABLE ${table}`)
  }
}

// 分批扫描 rs_paths(全 GET 预取, 无 HEAD) -> 按 pid 聚合 -> 与 prefixes(分批)联表返回分页结果。
// 供 AS_PATH 框的 ix:/rs: 搜索及 IXP 详情页「RS 可见路由」共用。
export async function rsQueryPage({
  rsFiles, prefixFiles, rsWhere = 'TRUE', cleanPathExpr, prefixWhere = '',
  prefixCols, order = 'rs_ix_count DESC, n_paths DESC, pid', limit = 100, offset = 0, countTotal = false, previewLimit = limit,
}, stale, progress, onPartial) {
  if (stale?.() || !rsFiles?.length || !prefixFiles?.length) return { rows: [], total: 0 }
  if (!S.ready) await ensureEngine()
  if (stale?.()) return { rows: [], total: 0 }
  const rsUrls = rsFiles.map(f => `${DATA}/parquet/${f}${dv()}`)
  const pxUrls = prefixFiles.map(f => `${DATA}/parquet/${f}${dv()}`)
  const totalSteps = rsUrls.length + pxUrls.length
  let doneSteps = 0
  progress?.(0, totalSteps)

  const id = ++scanSeq
  const rawTbl = `rs_raw_${id}`
  const aggTbl = `rs_agg_${id}`
  const outTbl = `rs_out_${id}`
  const outBatchTbl = `${outTbl}_b`
  let rawCreated = false, aggCreated = false, outCreated = false, outBatchCreated = false
  let pending = acquireBatch(rsUrls.slice(0, SCAN_BATCH))
  try {
    // 1) 分批读 rs_paths，过滤出命中的 (pid, clean_path, ix, rs_asn, observations)
    for (let i = 0; i < rsUrls.length; i += SCAN_BATCH) {
      const { entries, failed } = await pending
      pending = null
      try {
        if (stale?.()) return { rows: [], total: 0 }
        if (failed) throw failed.reason
        const next = i + entries.length
        if (next < rsUrls.length) pending = acquireBatch(rsUrls.slice(next, next + SCAN_BATCH))
        const local = `read_parquet([${entries.map(e => "'" + e.vname + "'").join(',')}])`
        const write = rawCreated ? `INSERT INTO ${rawTbl}` : `CREATE TEMP TABLE ${rawTbl} AS`
        await conn.query(`${write}
          SELECT pid, (${cleanPathExpr}) AS rs_path, ix, rs_asn, observations
          FROM ${local}
          WHERE ${rsWhere}`)
        rawCreated = true
        doneSteps = next
        if (stale?.()) return { rows: [], total: 0 }
        progress?.(doneSteps, totalSteps)
      } finally {
        releaseParquet(entries)
      }
    }
    if (!rawCreated) return { rows: [], total: 0 }
    // 2) 跨分片按 pid 归并: 保留观测最多的 rs_path + 代表 ix + 命中的独立 IX 列表与计数
    await conn.query(`
      CREATE TEMP TABLE ${aggTbl} AS
      SELECT pid,
             arg_max(rs_path, observations) AS rs_path,
             arg_max(ix, observations) AS rs_ix,
             arg_max(rs_asn, observations) AS rs_asn,
             count(DISTINCT ix) AS rs_ix_count,
             string_agg(DISTINCT ix, ', ' ORDER BY ix) AS rs_ixes,
             sum(observations) AS rs_obs
      FROM ${rawTbl}
      GROUP BY pid`)
    aggCreated = true
    await conn.query(`DROP TABLE ${rawTbl}`); rawCreated = false
    const aggCnt = rowsToObjects(await conn.query(`SELECT count(*) AS n FROM ${aggTbl}`))[0]?.n || 0
    if (!aggCnt) {
      progress?.(totalSteps, totalSteps)
      return { rows: [], total: 0 }
    }
    // 3) 分批读 prefixes{,_v6} 与 rs_agg 联表，过滤地区/origin/可见度
    let totalMatched = 0
    pending = acquireBatch(pxUrls.slice(0, SCAN_BATCH))
    for (let i = 0; i < pxUrls.length; i += SCAN_BATCH) {
      const { entries, failed } = await pending
      pending = null
      try {
        if (stale?.()) return { rows: [], total: 0 }
        if (failed) throw failed.reason
        const next = i + entries.length
        if (next < pxUrls.length) pending = acquireBatch(pxUrls.slice(next, next + SCAN_BATCH))
        const local = `read_parquet([${entries.map(e => "'" + e.vname + "'").join(',')}])`
        const joinSql = `FROM ${local} p INNER JOIN ${aggTbl} r USING (pid)${prefixWhere ? ' WHERE ' + prefixWhere : ''}`
        if (countTotal) {
          const c = rowsToObjects(await conn.query(`SELECT count(*) AS n ${joinSql}`))[0]?.n || 0
          totalMatched += Number(c)
        }
        if (onPartial && next < pxUrls.length) {
          await conn.query(`CREATE OR REPLACE TEMP TABLE ${outBatchTbl} AS
            SELECT ${prefixCols}, r.rs_path, r.rs_ix, r.rs_asn, r.rs_ix_count, r.rs_ixes, r.rs_obs
            ${joinSql}
            ORDER BY ${order}
            LIMIT ${offset + limit}`)
          outBatchCreated = true
          const write = outCreated ? `INSERT INTO ${outTbl} SELECT * FROM ${outBatchTbl}` : `CREATE TEMP TABLE ${outTbl} AS SELECT * FROM ${outBatchTbl}`
          await conn.query(write)
          outCreated = true
          doneSteps = rsUrls.length + next
          if (stale?.()) return { rows: [], total: 0 }
          progress?.(doneSteps, totalSteps)
          const part = rowsToObjects(await conn.query(`SELECT * FROM ${outBatchTbl} LIMIT ${previewLimit}`))
          if (stale?.()) return { rows: [], total: 0 }
          if (part.length) onPartial(part, doneSteps, totalSteps)
        } else {
          const write = outCreated ? `INSERT INTO ${outTbl}` : `CREATE TEMP TABLE ${outTbl} AS`
          await conn.query(`${write}
            SELECT ${prefixCols}, r.rs_path, r.rs_ix, r.rs_asn, r.rs_ix_count, r.rs_ixes, r.rs_obs
            ${joinSql}
            ORDER BY ${order}
            LIMIT ${offset + limit}`)
          outCreated = true
          doneSteps = rsUrls.length + next
          if (stale?.()) return { rows: [], total: 0 }
          progress?.(doneSteps, totalSteps)
        }
      } finally {
        releaseParquet(entries)
      }
    }
    if (!outCreated) return { rows: [], total: 0 }
    const rows = rowsToObjects(await conn.query(`SELECT * FROM ${outTbl} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`))
    return { rows, total: countTotal ? totalMatched : rows.length }
  } finally {
    if (pending) pending.then(({ entries }) => releaseParquet(entries))
    if (rawCreated) await conn.query(`DROP TABLE IF EXISTS ${rawTbl}`).catch(() => {})
    if (aggCreated) await conn.query(`DROP TABLE IF EXISTS ${aggTbl}`).catch(() => {})
    if (outBatchCreated) await conn.query(`DROP TABLE IF EXISTS ${outBatchTbl}`).catch(() => {})
    if (outCreated) await conn.query(`DROP TABLE IF EXISTS ${outTbl}`).catch(() => {})
  }
}

// HTTP 不支持 glob -> 用 meta.files 的显式文件清单; 每个 URL 带 ?v=<数据版本> 做缓存失效。
export const rpList = files => `read_parquet([${(files || []).map(f => `'${DATA}/parquet/${f}${dv()}'`).join(',')}])`
export const rp = name => rpList((S.meta?.files || {})[name])

// paths 分多文件(v4 + v6); pid 全局唯一且两族不交 -> 合查两族 paths_pid 区间, 命中即只读那 1 个文件。
export function pathsFileFor(pid) {
  const idx = [...(S.meta?.files?.paths_pid || []), ...(S.meta?.files?.paths_pid_v6 || [])]
  const hits = idx.filter(e => pid >= e.lo && pid <= e.hi)
  return hits.length ? hits.map(e => e.f)
    : [...(S.meta?.files?.paths || []), ...(S.meta?.files?.paths_v6 || [])]
}

// 全局搜索的 pathsearch 文件全集(v4 + v6)。
const _psAll = () => [...(S.meta?.files?.pathsearch || []), ...(S.meta?.files?.pathsearch_v6 || [])]
const _psOriginIdx = () => [...(S.meta?.files?.pathsearch_origin || []), ...(S.meta?.files?.pathsearch_origin_v6 || [])]

// pathsearch 按 origin_asn 排序 + 区间索引(两族): origin AS 搜索只读覆盖该 ASN 的文件。
// 返回 null = 两族都无该 origin(直接给空结果, 不发查询)。无 origin 过滤 -> 返回全部分片(全表扫)。
export function pathsearchFilesForOrigin(originAsn) {
  const idx = _psOriginIdx()
  if (originAsn == null || !idx.length) return _psAll()
  const hit = idx.filter(e => e.lo != null && e.hi != null && originAsn >= e.lo && originAsn <= e.hi)
  return hit.length ? hit.map(e => e.f) : null
}

// prefixes 按 ip_start 排序 + 每文件 [min ip_start, max ip_end] 区间索引(meta.files.prefixes_ip, **仅 v4**)。
// 精确 IP / 子网 / 父子段查询只读区间与 [start,end] 相交的小文件, 其余整文件跳过(原来恒读整套 ~24MB)。
// v4 ip 列是精确 BIGINT(Number 装得下); v6 的 UHUGEINT 写进 parquet 是有损 DOUBLE 且仅 1~2 个小文件 ->
// 不建索引、回退读全部(行为不变)。无索引(旧数据)/缺 start,end 同样回退全部, 仍正确。
export function prefixesFilesForRange(start, end, v6) {
  const all = v6 ? (S.meta?.files?.prefixes_v6 || []) : (S.meta?.files?.prefixes || [])
  const idx = v6 ? null : S.meta?.files?.prefixes_ip
  if (!idx || !idx.length || start == null || end == null) return all
  const hits = idx.filter(it => it.lo <= end && it.hi >= start).map(it => it.f)
  return hits.length ? hits : all
}

// IRR route 对象明细数据集(meta.files.irr / irr_v6 + v4 区间索引 irr_ip), 同 prefixesFilesForRange 思路。
export function irrFilesForRange(start, end, v6) {
  const all = v6 ? (S.meta?.files?.irr_v6 || []) : (S.meta?.files?.irr || [])
  const idx = v6 ? null : S.meta?.files?.irr_ip
  if (!idx || !idx.length || start == null || end == null) return all
  const hits = idx.filter(it => it.lo <= end && it.hi >= start).map(it => it.f)
  return hits.length ? hits : all
}

// as-set 字符串键文件级索引(数据按键排序 -> 各文件 [lo,hi] 区间不重叠; 字符串字典序与 DuckDB 二进制序一致)。
function _strIdxFiles(allName, idxName, key) {
  const all = S.meta?.files?.[allName] || []
  const idx = S.meta?.files?.[idxName]
  if (!idx || !idx.length || key == null) return all
  const hits = idx.filter(it => it.lo <= key && key <= it.hi).map(it => it.f)
  return hits.length ? hits : []
}
function _numIdxFiles(allName, idxName, key) {
  const all = S.meta?.files?.[allName] || []
  const idx = S.meta?.files?.[idxName]
  if (!idx || !idx.length || key == null) return all
  const hits = idx.filter(it => it.lo != null && it.hi != null && key >= it.lo && key <= it.hi).map(it => it.f)
  return hits.length ? hits : []
}
// ASN 邻接计数(asn_neigh)按 asn 数值区间索引: 完整邻居只读覆盖该 asn 的 1 分片。无覆盖=该 asn 不在邻接表。
export function asnNeighFilesForAsn(asn) {
  const idx = S.meta?.files?.asn_neigh_key
  const all = S.meta?.files?.asn_neigh || []
  if (!idx || !idx.length || asn == null) return all
  const hit = idx.filter(e => e.lo != null && e.hi != null && asn >= e.lo && asn <= e.hi).map(e => e.f)
  return hit.length ? hit : []
}
// Network Policies(asn_policies)按 origin_asn 数值区间索引: 单 ASN 策略只读覆盖该 asn 的 1 分片。
export function asnPoliciesFilesForAsn(asn) {
  const idx = S.meta?.files?.asn_policies_asn
  const all = S.meta?.files?.asn_policies || []
  if (!idx || !idx.length || asn == null) return all
  const hit = idx.filter(e => e.lo != null && e.hi != null && asn >= e.lo && asn <= e.hi).map(e => e.f)
  return hit.length ? hit : []
}

export const assetSetFiles = () => S.meta?.files?.asset_set || []   // 全部(小; 按名查集合时整扫)
export const assetSetFilesForKey = key => _strIdxFiles('asset_set', 'asset_set_key', key)
export const assetMemberFilesForKey = key => _strIdxFiles('asset_member', 'asset_member_key', key)
export const assetMemberOfFilesForKey = m => _strIdxFiles('asset_memberof', 'asset_memberof_key', m)
export const peeringdbFiles = name => S.meta?.files?.[name] || []
export const peeringdbNetFilesForAsn = asn => _numIdxFiles('pdb_net', 'pdb_net_asn', asn)
export const peeringdbNetixlanFilesForAsn = asn => _numIdxFiles('pdb_netixlan_asn', 'pdb_netixlan_asn_key', asn)
export const peeringdbNetixlanFilesForIx = ix => _numIdxFiles('pdb_netixlan_ix', 'pdb_netixlan_ix_key', ix)
export const peeringdbNetfacFilesForAsn = asn => _numIdxFiles('pdb_netfac_asn', 'pdb_netfac_asn_key', asn)
export const peeringdbIxFilesForIx = ix => _numIdxFiles('pdb_ix', 'pdb_ix_key', ix)
export const peeringdbIxlanFilesForIx = ix => _numIdxFiles('pdb_ixlan', 'pdb_ixlan_ix', ix)
export const peeringdbIxfacFilesForIx = ix => _numIdxFiles('pdb_ixfac', 'pdb_ixfac_ix_key', ix)

// 多个 origin ASN -> 覆盖它们的 pathsearch 文件并集(两族)。全都无覆盖才返回 null。
export function pathsearchFilesForOrigins(asns) {
  const idx = _psOriginIdx()
  if (!Array.isArray(asns) || !asns.length || !idx.length) return _psAll()
  const set = new Set()
  for (const a of asns)
    for (const e of idx)
      if (e.lo != null && e.hi != null && a >= e.lo && a <= e.hi) set.add(e.f)
  return set.size ? [...set] : null
}

// byorigin: pathsearch 的精简版(无 paths_blob), 纯 origin 查询(不含 AS_PATH 子串)走这套轻量分片。
// 索引/语义与 pathsearchFilesForOrigin* 完全同构, 只是换 byorigin_origin 索引 + byorigin 文件集。
const _byAll = () => [...(S.meta?.files?.byorigin || []), ...(S.meta?.files?.byorigin_v6 || [])]
const _byOriginIdx = () => [...(S.meta?.files?.byorigin_origin || []), ...(S.meta?.files?.byorigin_origin_v6 || [])]
export function byoriginFilesForOrigin(originAsn) {
  const idx = _byOriginIdx()
  if (originAsn == null || !idx.length) return _byAll()
  const hit = idx.filter(e => e.lo != null && e.hi != null && originAsn >= e.lo && originAsn <= e.hi)
  return hit.length ? hit.map(e => e.f) : null
}
export function byoriginFilesForOrigins(asns) {
  const idx = _byOriginIdx()
  if (!Array.isArray(asns) || !asns.length || !idx.length) return _byAll()
  const set = new Set()
  for (const a of asns)
    for (const e of idx)
      if (e.lo != null && e.hi != null && a >= e.lo && a <= e.hi) set.add(e.f)
  return set.size ? [...set] : null
}
// origin_counts: 每 origin 通告前缀数(v4/v6) 预聚合, 单小文件(按 origin 排序)。
export const originCountsFiles = () => S.meta?.files?.origin_counts || []
