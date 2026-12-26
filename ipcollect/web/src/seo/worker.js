// VPS Node SSR. Render the same readable HTML for every visitor. App.svelte
// removes #seo-shell when the requested interactive view is ready.
// Unsupported routes and unavailable datasets fall back to the static SPA.

import { googleTag } from './google-tag.js'
import { render } from 'svelte/server'
import AsnSeo from './AsnSeo.svelte'
import AssetSeo from './AssetSeo.svelte'
import EntrySeo from './EntrySeo.svelte'
import NotFoundSeo from './NotFoundSeo.svelte'
import { BRANDS, navText, notFoundText } from './strings.js'
import { iSpinner } from '../lib/icons.js'   // 复用 app 图标(纯 FA re-export, 零浏览器依赖)

// 加载状态的 spinner: 直接取 app 的 faSpinner 路径, 内联成可旋转 SVG(复用 .boot 观感)。
const [_SPW, _SPH, , , _SPD] = iSpinner.icon
const SPINNER = `<svg viewBox="0 0 ${_SPW} ${_SPH}" fill="currentColor" aria-hidden="true"><path d="${_SPD}"/></svg>`
const TRACE_OG_VERSION = '4'

// ── isolate 级缓存(promise) ──────────────────────────────────────────
let _ctx
const jsonCache = new Map()
const ASSET_SRC_PRIO = ['RIPE', 'APNIC', 'ARIN', 'AFRINIC', 'LACNIC', 'RIPE-NONAUTH', 'RADB', 'DN42']
let _assetBareSrc = null
let _assetBareIdx = null
function setCtx(env, base, host) {
  if (!_ctx || _ctx.version !== env.DATA_VERSION) {
    jsonCache.clear()
    _assetBareSrc = null
    _assetBareIdx = null
    const dataOrigin = host && host.includes('dn42') ? null : (env.DATA_ORIGIN || 'https://data.peer.as')
    _ctx = { env, base, dataOrigin, version: env.DATA_VERSION }
  }
}
function loadJson(path) {
  if (jsonCache.has(path)) return jsonCache.get(path)
  const { env, base, dataOrigin } = _ctx
  const p = dataOrigin ? fetch(`${dataOrigin}${path}`) : env.ASSETS.fetch(new URL(path, base))
  const result = p.then(r => r?.ok ? r.json() : null).catch(() => null).then(data => {
    if (!data && jsonCache.get(path) === result) jsonCache.delete(path)
    return data
  })
  jsonCache.set(path, result)
  return result
}
const asnData = () => loadJson('/data/seo/asn.json')
const asnames = () => loadJson('/data/asnames.json')
const assetData = () => loadJson('/data/seo/asset.json')
const netData = () => loadJson('/data/seo/networks.json')
const ixDirData = () => loadJson('/data/seo/ixps.json')
const metaData = () => loadJson('/data/meta.json')

// og:image 版本号 = 最新采集点快照时刻(同 renderer 用的 snap_ts;缺则 generated_ts)。
// 数据一刷新就变 → og:image URL 变 → Telegram 媒体缓存 / Discord / Twitter / Slack 全部
// 重新拉到新图(治社交平台贴旧图)。renderer 只读 n/k,这个 v 参数它会忽略。
async function ogVersion() {
  try {
    const m = await metaData()
    if (!m) return null
    const cols = m.collectors || []
    const ts = cols.reduce((a, c) => Math.max(a, (c && c.snap_ts) || 0), 0) || m.generated_ts || 0
    return ts || null
  } catch { return null }
}

// 每 ASN top-N 通告前缀(ASN 落地页内链), 按 asn%256 分片 /data/seo/prefixes/<sh>.json = {asn:[[prefix,cc,n_paths],…]}。
// 只按需读命中的那一片, 各片 promise 缓存在 isolate(避免重复拉)。缺片/旧数据 → 空列表(降级, 不列前缀)。
function pfxShard(asn) {
  const sh = (parseInt(asn, 10) || 0) % 256
  return loadJson(`/data/seo/prefixes/${sh}.json`)
}

// ── 小工具 ───────────────────────────────────────────────────────────
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}
function pickLang(url, request) {
  const q = url.searchParams.get('lang')
  if (q === 'zh' || q === 'en') return q
  const ck = request.headers.get('cookie') || ''
  const m = /(?:^|;\s*)ipc-lang=(zh|en)/.exec(ck)
  if (m) return m[1]
  const al = (request.headers.get('accept-language') || '').toLowerCase()
  if (al.includes('zh')) return 'zh'
  return 'en'   // 无信号默认 en(与 sitemap x-default 一致)
}
function brandOf(host) { return host && host.includes('dn42') ? BRANDS.dn42 : BRANDS.peeras }
// canonical/hreflang/og 永远用品牌域(非服务主机) -> *.pages.dev / cn 镜像不会被当独立站收录。
function canonicalHost(host) { return host && host.includes('dn42') ? 'dn42.peer.as' : 'peer.as' }

function matchRoute(pathname) {
  const p = pathname.replace(/\/+$/, '') || '/'
  if (p === '/') return { kind: 'entry', page: 'home' }
  if (p === '/advanced') return { kind: 'entry', page: 'advanced' }
  if (p === '/trace') return { kind: 'entry', page: 'trace' }
  if (p === '/probe') return { kind: 'entry', page: 'probe' }
  let m = /^\/(\d{1,10})$/.exec(p)
  if (m) return { kind: 'asn', asn: m[1] }
  m = /^\/asset\/(.+)$/.exec(p)
  if (m) { try { return { kind: 'asset', key: decodeURIComponent(m[1]) } } catch { return null } }
  return null
}

function tracePlace(h) { return String((h && (h.city || h.cc)) || 'Unknown').trim() }
function tracePlaceKey(h) {
  const lat = Number(h && h.lat), lon = Number(h && h.lon)
  if (Number.isFinite(lat) && Number.isFinite(lon)) return `${lat.toFixed(3)},${lon.toFixed(3)}`
  return tracePlace(h).replace(/[市县区]$/, '').toLowerCase()
}
function traceNodes(hops) {
  const valid = (Array.isArray(hops) ? hops : []).filter(h => h && (tracePlace(h) !== 'Unknown' || Number(h.asn)))
  const out = []; const seen = new Set()
  for (let i = 0; i < valid.length; i++) {
    const h = valid[i]; const key = tracePlaceKey(h)
    if (seen.has(key) && i !== valid.length - 1) continue
    if (out.length && tracePlaceKey(out[out.length - 1]) === key) { out[out.length - 1] = h; continue }
    seen.add(key); out.push(h)
  }
  return out
}
async function traceMeta(traceId) {
  try {
    const r = await fetch(`https://assets.nxtrace.org/tracemap/${encodeURIComponent(traceId)}.json`,
      { signal: AbortSignal.timeout(5000) })
    if (!r.ok) return null
    const obj = await r.json()
    if (!obj || obj.schema !== 'peeras.trace.v1') return null
    const probe = Array.isArray(obj.probes) && obj.probes[0]
    const nodes = traceNodes(probe && probe.hops)
    if (!nodes.length) return null
    const route = nodes.map(h => `${tracePlace(h)}${Number(h.asn) ? ` AS${Number(h.asn)}` : ''}`).join(' → ')
    return { from: tracePlace(nodes[0]), to: tracePlace(nodes[nodes.length - 1]), route }
  } catch { return null }
}

function assetSrcRank(src) {
  const i = ASSET_SRC_PRIO.indexOf(String(src || '').toUpperCase())
  return i < 0 ? 99 : i
}

// 裸名 -> 最佳带源键(如 AS-HURRICANE -> RADB::AS-HURRICANE) 的 O(1) 反查索引, 随 asset.json 缓存一次构建。
// 择优口径与 queries.js pickBestAssetSource 保持一致: 非空(c>0)优先 -> ASSET_SRC_PRIO 优先级 -> 成员数 c 降序。
function getAssetBareIndex(sets) {
  if (_assetBareSrc === sets && _assetBareIdx) return _assetBareIdx
  const idx = new Map()
  for (const k in sets) {
    if (!Object.hasOwn(sets, k)) continue
    const a = sets[k]
    if (!a) continue
    const sep = k.indexOf('::')
    const bare = String(a.n || (sep >= 0 ? k.slice(sep + 2) : k)).toUpperCase()
    if (!bare) continue
    const curKey = idx.get(bare)
    if (!curKey) { idx.set(bare, k); continue }
    const cur = sets[curKey]
    const ac = Number(a.c) || 0, cc = Number(cur?.c) || 0
    if ((ac > 0) !== (cc > 0)) {
      if (ac > 0) idx.set(bare, k)
      continue
    }
    const ar = assetSrcRank(a.s || (sep >= 0 ? k.slice(0, sep) : ''))
    const curSep = curKey.indexOf('::')
    const cr = assetSrcRank(cur?.s || (curSep >= 0 ? curKey.slice(0, curSep) : ''))
    if (ar !== cr) {
      if (ar < cr) idx.set(bare, k)
      continue
    }
    if (ac > cc) idx.set(bare, k)
  }
  _assetBareSrc = sets
  _assetBareIdx = idx
  return idx
}

function resolveAsset(sets, rawKey) {
  const k = String(rawKey || '').trim()
  if (!k) return null
  if (Object.hasOwn(sets, k)) return { key: k, a: sets[k] }
  const up = k.toUpperCase()
  if (up !== k && Object.hasOwn(sets, up)) return { key: up, a: sets[up] }
  if (!up.includes('::')) {
    const bestKey = getAssetBareIndex(sets).get(up)
    if (bestKey && Object.hasOwn(sets, bestKey)) return { key: bestKey, a: sets[bestKey] }
  }
  return null
}

// 渲染一个 SEO 路由的正文 -> {body} 或 null(数据缺失则回退给 SPA)。
async function renderRoute(r, lang, brand, env, base) {
  if (r.kind === 'entry') {
    return { body: render(EntrySeo, { props: { lang, page: r.page, brand } }).body }
  }
  if (r.kind === 'asn') {
    const [counts, names, shard] = await Promise.all([asnData(), asnames(), pfxShard(r.asn)])
    if (!counts || !names) throw new Error('ASN data unavailable')
    const c = counts[r.asn]
    const name = (names && names[r.asn]) || ''
    if (!c && !name) return null   // 未知 ASN -> 交给 SPA(可能是新数据/前缀误配)
    const prefixes = (shard && shard[r.asn]) || []
    const props = { lang, asn: r.asn, name, nameEn: name, v4: (c && c[0]) || 0, v6: (c && c[1]) || 0, peers: (c && c[2]) || 0, prefixes, brand }
    return { props, body: render(AsnSeo, { props }).body }
  }
  if (r.kind === 'asset') {
    const sets = await assetData()
    if (!sets) throw new Error('AS-SET data unavailable')
    const hit = resolveAsset(sets, r.key)
    if (!hit) return null
    const { key, a } = hit
    const props = { lang, setKey: key, source: a.s || '', descr: a.d || '', count: a.c || 0, members: a.m || [], brand }
    return { props, body: render(AssetSeo, { props }).body }
  }
  return null
}

// 注入到 index.html 外壳。tpl=原始 index.html 文本。jsonld=已构建的 schema.org 对象(随路由类型而异)。
// cta=正文上方显示的本地化「正在加载…」文案(各路由自带, 见 strings.js)。
// brand=品牌字; hasNetworks=是否有国家目录(peeras 有、dn42 无) → 决定左 rail 是否带 /networks 内链。
function injectShell(tpl, { body, lang, title, desc, canonical, jsonld, ogImage, cta, brand, hasNetworks }) {
  const htmlLang = lang === 'zh' ? 'zh-CN' : 'en'
  const sep = canonical.includes('?') ? '&' : '?'
  const altZh = esc(canonical + sep + 'lang=zh')
  const altEn = esc(canonical + sep + 'lang=en')
  const ld = jsonld
  // og:image -> 本机 Pillow 渲染器(品牌域 peer.as/og/*),社交平台分享时显示 ASN/AS-SET 大图卡。
  const img = ogImage
    ? `<meta property="og:image" content="${esc(ogImage)}"/>` +
      `<meta property="og:image:width" content="1200"/>` +
      `<meta property="og:image:height" content="630"/>` +
      `<meta property="og:image:type" content="image/png"/>` +
      `<meta name="twitter:image" content="${esc(ogImage)}"/>`
    : ''
  const headExtra =
    `<link rel="alternate" hreflang="zh" href="${altZh}"/>` +
    `<link rel="alternate" hreflang="en" href="${altEn}"/>` +
    `<link rel="alternate" hreflang="x-default" href="${esc(canonical)}"/>` +
    `<meta property="og:title" content="${esc(title)}"/>` +
    `<meta property="og:description" content="${esc(desc)}"/>` +
    `<meta property="og:url" content="${esc(canonical)}"/>` +
    img +
    (ogImage ? `<meta name="twitter:card" content="summary_large_image"/>` : '') +
    `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`

  let out = tpl
  out = out.replace(/<html[^>]*>/i, `<html lang="${htmlLang}">`)
  out = out.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${esc(title)}</title>`)
  out = out.replace(/<meta\s+name=["']description["'][^>]*>/i, () => `<meta name="description" content="${esc(desc)}"/>`)
  if (/<link\s+rel=["']canonical["'][^>]*>/i.test(out))
    out = out.replace(/<link\s+rel=["']canonical["'][^>]*>/i, `<link rel="canonical" href="${esc(canonical)}"/>`)
  else
    out = out.replace(/<\/head>/i, `<link rel="canonical" href="${esc(canonical)}"/></head>`)
  // 外壳静态版 og:* / twitter:card 先删,避免与本页注入的重复。
  out = out.replace(/<meta\s+property=["']og:(title|description|url|image)["'][^>]*>/gi, '')
  if (ogImage) out = out.replace(/<meta\s+name=["']twitter:card["'][^>]*>/gi, '')
  // 外壳静态 hreflang(首页有 zh/en)也先删,避免与本页注入的 hreflang 重复。
  out = out.replace(/<link\s+rel=["']alternate["'][^>]*hreflang=[^>]*>/gi, '')
  out = out.replace(/<\/head>/i, () => `${headExtra}</head>`)
  const n = navText(lang)
  const brandMain = String(brand || '').replace(/\.AS$/i, '')
  const railLinks = hasNetworks
    ? `<nav class="seo-nav"><a href="/networks${n.lq}">${esc(n.networks)}</a></nav>`
    : ''
  const rail = `<aside class="seo-rail">` +
    `<a class="seo-brand" href="/${n.lq}" title="${esc(n.home)}">${esc(brandMain)}<span>.AS</span></a>` +
    railLinks + `</aside>`
  const status = `<div class="seo-load" data-nosnippet hidden>` +
    `<span class="seo-spin">${SPINNER}</span><span role="status">${esc(cta || '')}</span>` +
    `<button type="button" hidden>${lang === 'zh' ? '进入应用' : 'Open app'}</button></div>`
  const shell = `<div id="seo-shell">${SHELL_STYLE}` +
    `<div class="seo-page">${rail}<main class="seo-wrap">${status}${body}</main></div></div>`
  if (/<div id="app"><\/div>/i.test(out))
    out = out.replace(/<div id="app"><\/div>/i, () => `<div id="app"></div>${shell}`)
  else
    out = out.replace(/<body[^>]*>/i, m => `${m}${shell}`)
  return out
}

// #seo-shell 内联样式:不依赖 app.css(异步加载)。主题 token 取自 app.css 同一套(:root 默认亮、
// prefers-color-scheme:dark / [data-theme] 切换), 使首屏与 app 一致, app.css 后到也不跳。
const SHELL_STYLE = `<style>
#seo-shell{position:fixed;inset:0;z-index:50;
--bg:#f6f8fa;--panel:#fff;--alt:#eef2f6;--line:#dce3ea;--line2:#e8edf2;--fg:#10212f;--muted:#5d6b7c;--accent:#0d9488;--link:#0b7285;
--sans:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
--mono:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,"Liberation Mono",monospace}
@media (prefers-color-scheme:dark){html:not([data-theme]) #seo-shell{
--bg:#0a0e15;--panel:#0d131c;--alt:#111a26;--line:#1b2738;--line2:#152030;--fg:#dde6f0;--muted:#7c8aa0;--accent:#2dd4bf;--link:#5eead4}}
html[data-theme=dark] #seo-shell{
--bg:#0a0e15;--panel:#0d131c;--alt:#111a26;--line:#1b2738;--line2:#152030;--fg:#dde6f0;--muted:#7c8aa0;--accent:#2dd4bf;--link:#5eead4}
html[data-theme=ba] #seo-shell{
--bg:#fff;--panel:#fff;--alt:#eef2f6;--line:#c8d9ea;--line2:#dce8f4;--fg:#0b2538;--muted:#5a7187;--accent:#1289f9;--link:#0093c4}
#seo-shell *{box-sizing:border-box}
#seo-shell .seo-page{height:100%;overflow:auto;display:flex;background:var(--bg);color:var(--fg);font:15px/1.6 var(--sans)}
#seo-shell .seo-rail{flex:0 0 232px;display:flex;flex-direction:column;gap:18px;padding:16px;border-right:1px solid var(--line);background:var(--panel)}
#seo-shell .seo-brand{font:800 18px/1 var(--mono);color:var(--fg);text-decoration:none}
#seo-shell .seo-brand span{color:var(--accent)}
#seo-shell .seo-nav{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--line2);padding-top:12px}
#seo-shell .seo-nav a{font:600 12.5px var(--sans);color:var(--muted);text-decoration:none}
#seo-shell .seo-wrap{flex:1;min-width:0;max-width:880px;padding:32px 28px 64px;overflow-wrap:anywhere}
#seo-shell h1{font-size:1.6rem;margin:.1em 0 .4em;font-weight:700}
#seo-shell .seo-sub{opacity:.7;margin:.2em 0;font-size:.95rem}
#seo-shell .seo-lede{margin:1em 0;font-size:1.02rem}
#seo-shell .seo-facts{list-style:none;padding:0;display:flex;gap:10px;flex-wrap:wrap;margin:1.2em 0}
#seo-shell .seo-facts li{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 16px;display:flex;flex-direction:column;gap:2px}
#seo-shell .seo-facts span{opacity:.65;font-size:.8rem}
#seo-shell .seo-facts b{font-size:1.3rem}
#seo-shell .seo-members{display:flex;flex-wrap:wrap;gap:6px 12px;padding:0;list-style:none;margin:.6em 0}
#seo-shell .seo-prefixes{margin:1.6em 0 0}
#seo-shell .seo-prefixes h2{font-size:1.05rem;font-weight:700;margin:0 0 .5em}
#seo-shell .seo-pfxlist{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr));gap:2px 18px}
#seo-shell .seo-pfxlist li{display:flex;justify-content:space-between;gap:10px;padding:3px 0;border-bottom:1px solid var(--line2);font-family:var(--mono);font-size:.86rem;overflow:hidden;white-space:nowrap}
#seo-shell .seo-pfxlist a{text-overflow:ellipsis;overflow:hidden}
#seo-shell .seo-pfxlist .cc{color:var(--muted);font-size:.78rem;flex:0 0 auto}
#seo-shell .seo-more{margin:.9em 0 0;font-size:.9rem}
#seo-shell a{color:var(--link)}
/* 404 正文(nf-seo): 与 SPA NotFound 同隐喻的静态版 */
#seo-shell .nf-eyebrow{font:600 12px var(--mono);letter-spacing:1px;color:var(--accent);margin:0 0 .25em}
#seo-shell .nf-target{font-family:var(--mono);font-size:.9rem;color:var(--muted);margin:.5em 0}
#seo-shell .nf-target code{background:var(--alt);border:1px solid var(--line);border-radius:6px;padding:2px 8px;color:var(--fg)}
#seo-shell .nf-trace{display:flex;flex-direction:column;gap:3px;margin:1.5em 0 0;padding:14px 16px;max-width:430px;
background:var(--panel);border:1px solid var(--line);border-radius:10px;font-family:var(--mono);font-size:.86rem;color:var(--muted)}
#seo-shell .nf-trace .cmd{color:var(--muted);opacity:.8;margin-bottom:4px}
#seo-shell .nf-trace .ok{color:var(--fg)}
#seo-shell .nf-trace .bad{color:#cf5246;border-top:1px dashed var(--line);padding-top:8px;margin-top:5px}
#seo-shell .seo-load:not([hidden]){display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:var(--muted);font:12px var(--mono);margin-bottom:18px}
#seo-shell .seo-load button{color:var(--link);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:5px 10px;cursor:pointer}
@media(max-width:720px){
#seo-shell .seo-page{display:block}
#seo-shell .seo-rail{flex-direction:row;align-items:center;justify-content:space-between;border:0;border-bottom:1px solid var(--line)}
#seo-shell .seo-nav{border:0;padding:0}
#seo-shell .seo-wrap{padding:20px 16px 40px}
#seo-shell h1{font-size:1.3rem}
#seo-shell .seo-facts li{flex:1;padding:8px;min-width:80px}
}
@media(prefers-reduced-motion:reduce){#seo-shell .seo-load svg{animation:none!important}}
#seo-shell .seo-load .seo-spin{display:inline-flex;color:var(--accent)}
#seo-shell .seo-load svg{width:15px;height:15px;animation:seo-spin 1s linear infinite}
@keyframes seo-spin{to{transform:rotate(360deg)}}
</style>`

// ── /networks 国家分流目录(独立 SEO 页, 非 SPA 外壳;给爬虫/用户一条「首页→国家→ASN」内链路径)──
const NET_PER_PAGE = 500
const NET_CSS = `*{box-sizing:border-box}body{margin:0;background:#0a0e15;color:#dde6f0;
font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;line-height:1.55}
a{color:#5b9dff;text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1100px;margin:0 auto;padding:28px 20px 64px}
header.bar{display:flex;align-items:baseline;gap:14px;margin-bottom:8px}
header.bar .brand{font-size:1.5rem;font-weight:700;color:#dde6f0}.brand .hi{color:#5b9dff}
.crumb{font-size:.85rem;color:#8f9eb2;margin:6px 0 18px}.crumb a{color:#8f9eb2}
h1{font-size:1.5rem;margin:.2em 0}.lede{color:#8f9eb2;margin:.2em 0 1.4em}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px}
.grid a{display:flex;justify-content:space-between;gap:10px;background:#121826;border:1px solid #1e2638;
border-radius:10px;padding:11px 14px;color:#dde6f0}.grid a:hover{border-color:#5b9dff;text-decoration:none}
.grid .n{color:#8f9eb2;font-size:.85rem;white-space:nowrap}
ul.asns{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:4px 18px}
ul.asns li{padding:5px 0;border-bottom:1px solid #141b2a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
ul.asns .nm{color:#cdd8e6}ul.asns .pf{color:#8f9eb2;font-size:.8rem}
.pager{display:flex;flex-wrap:wrap;gap:8px;margin:22px 0;align-items:center}
.pager a,.pager span{padding:6px 11px;border:1px solid #1e2638;border-radius:8px;font-size:.9rem}
.pager .cur{background:#1a2336;border-color:#5b9dff;color:#dde6f0}.pager .dis{opacity:.4}
footer{margin-top:34px;color:#8f9eb2;font-size:.85rem}`

function netDoc(lang, title, desc, canonical, bodyInner) {
  const hl = lang === 'zh' ? 'zh-CN' : 'en'
  const sep = canonical.includes('?') ? '&' : '?'
  return `<!doctype html><html lang="${hl}"><head><meta charset="utf-8"/>` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"/>` +
    `<title>${esc(title)}</title><meta name="description" content="${esc(desc)}"/>` +
    `<meta name="robots" content="index,follow"/>` +
    `<link rel="canonical" href="${esc(canonical)}"/>` +
    `<link rel="alternate" hreflang="zh" href="${esc(canonical + sep + 'lang=zh')}"/>` +
    `<link rel="alternate" hreflang="en" href="${esc(canonical + sep + 'lang=en')}"/>` +
    `<link rel="alternate" hreflang="x-default" href="${esc(canonical)}"/>` +
    `<meta property="og:title" content="${esc(title)}"/><meta property="og:description" content="${esc(desc)}"/>` +
    `<meta property="og:url" content="${esc(canonical)}"/>` +
    `${googleTag}<style>${NET_CSS}</style></head><body><div class="wrap">${bodyInner}` +
    `<footer><a href="/${lang === 'en' ? '?lang=en' : ''}">← ${lang === 'zh' ? '回到 PEER.AS 首页' : 'Back to PEER.AS'}</a></footer>` +
    `</div></body></html>`
}

function lq(lang) { return lang === 'en' ? '?lang=en' : '' }

function renderNetHub(net, lang, brand, canonical) {
  const zh = lang === 'zh'
  const title = zh ? `按国家和地区浏览自治系统(ASN) · ${brand}` : `Browse Autonomous Systems (ASN) by country/region · ${brand}`
  const desc = zh
    ? `按国家和地区浏览全球自治系统(ASN):各国家和地区注册的网络、通告前缀与邻居。${brand} BGP/IP/ASN 情报目录。`
    : `Browse Autonomous Systems (ASN) by country/region: networks registered in each country, their prefixes and peers. ${brand} BGP/IP/ASN directory.`
  const items = (net.countries || []).map(c => {
    const name = zh ? (c.zh || c.cc) : (c.en || c.cc)
    return `<a href="/networks/${c.cc}${lq(lang)}"><span>${esc(name)} <span class="n">(${c.cc})</span></span>` +
      `<span class="n">${c.n.toLocaleString()} ASN</span></a>`
  }).join('')
  const body = `<header class="bar"><a class="brand" href="/${lq(lang)}">PEER<span class="hi">.AS</span></a></header>` +
    `<div class="crumb">${zh ? '首页' : 'Home'} / ${zh ? '网络目录' : 'Networks'}</div>` +
    `<h1>${zh ? '按国家和地区浏览自治系统(ASN)' : 'Autonomous Systems by country/region'}</h1>` +
    `<p class="lede">${zh ? `${(net.countries || []).length} 个国家和地区`
      : `${(net.countries || []).length} countries/regions`}</p>` +
    `<div class="grid">${items}</div>`
  return netDoc(lang, title, desc, canonical, body)
}

function renderNetCountry(net, asnNames, asnCounts, cc, page, lang, brand, canonicalBase) {
  const zh = lang === 'zh'
  const all = (net.asns || {})[cc]
  if (!all) return null
  const meta = (net.countries || []).find(c => c.cc === cc) || { cc }
  const cname = zh ? (meta.zh || cc) : (meta.en || cc)
  const pages = Math.max(1, Math.ceil(all.length / NET_PER_PAGE))
  page = Math.min(Math.max(1, page), pages)
  const slice = all.slice((page - 1) * NET_PER_PAGE, page * NET_PER_PAGE)
  const li = slice.map(a => {
    const nm = (asnNames && asnNames[a]) || ''
    const c = asnCounts && asnCounts[a]
    const pf = c ? `${(c[0] + c[1]).toLocaleString()} ${zh ? '前缀' : 'prefixes'}` : ''
    return `<li><a href="/${a}${lq(lang)}">AS${a}</a> <span class="nm">${esc(nm)}</span> <span class="pf">${pf}</span></li>`
  }).join('')
  // 分页(canonicalBase = /networks/<cc>): 第 1 页无 /1 后缀
  const purl = p => canonicalBase + (p > 1 ? '/' + p : '') + lq(lang)
  let pager = ''
  if (pages > 1) {
    const parts = []
    parts.push(page > 1 ? `<a href="${purl(page - 1)}">${zh ? '上一页' : 'Prev'}</a>` : `<span class="dis">${zh ? '上一页' : 'Prev'}</span>`)
    const lo = Math.max(1, page - 2), hi = Math.min(pages, page + 2)
    if (lo > 1) parts.push(`<a href="${purl(1)}">1</a>`, lo > 2 ? '<span class="dis">…</span>' : '')
    for (let p = lo; p <= hi; p++) parts.push(p === page ? `<span class="cur">${p}</span>` : `<a href="${purl(p)}">${p}</a>`)
    if (hi < pages) parts.push(hi < pages - 1 ? '<span class="dis">…</span>' : '', `<a href="${purl(pages)}">${pages}</a>`)
    parts.push(page < pages ? `<a href="${purl(page + 1)}">${zh ? '下一页' : 'Next'}</a>` : `<span class="dis">${zh ? '下一页' : 'Next'}</span>`)
    pager = `<div class="pager">${parts.filter(Boolean).join('')}</div>`
  }
  const pageSuffix = pages > 1 ? (zh ? ` · 第 ${page}/${pages} 页` : ` · page ${page}/${pages}`) : ''
  const title = (zh ? `${cname} 的自治系统(ASN)` : `Autonomous Systems in ${cname}`) + pageSuffix + ` · ${brand}`
  const desc = zh
    ? `${cname}(${cc})注册的 ${all.length.toLocaleString()} 个自治系统(ASN)及其通告前缀。${brand} BGP/IP/ASN 目录。`
    : `${all.length.toLocaleString()} Autonomous Systems (ASN) registered in ${cname} (${cc}) and their announced prefixes. ${brand} BGP/IP/ASN directory.`
  const canonical = `https://peer.as${canonicalBase}${page > 1 ? '/' + page : ''}`
  const body = `<header class="bar"><a class="brand" href="/${lq(lang)}">PEER<span class="hi">.AS</span></a></header>` +
    `<div class="crumb"><a href="/${lq(lang)}">${zh ? '首页' : 'Home'}</a> / <a href="/networks${lq(lang)}">${zh ? '网络目录' : 'Networks'}</a> / ${esc(cname)}</div>` +
    `<h1>${zh ? `${esc(cname)} 的自治系统` : `Autonomous Systems in ${esc(cname)}`}</h1>` +
    `<p class="lede">${all.length.toLocaleString()} ASN${pageSuffix}</p>` +
    `<ul class="asns">${li}</ul>${pager}`
  return netDoc(lang, title, desc, canonical, body)
}

async function renderNetworks(url, request, env) {
  try {
    setCtx(env, url.origin, url.host)
    const lang = pickLang(url, request)
    const brand = brandOf(url.host)
    const net = await netData()
    if (!net || !net.countries) return env.ASSETS.fetch(request)   // 无数据(如 dn42) -> 回退
    const path = url.pathname.replace(/\/+$/, '')
    if (path === '/networks') {
      const html = renderNetHub(net, lang, brand, `https://peer.as/networks`)
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600, stale-while-revalidate=86400', 'x-seo-ssr': 'networks' } })
    }
    const m = /^\/networks\/([A-Za-z]{2})(?:\/(\d{1,4}))?$/.exec(path)
    if (!m) return env.ASSETS.fetch(request)
    const cc = m[1].toUpperCase(), page = m[2] ? parseInt(m[2], 10) : 1
    const [names, counts] = await Promise.all([asnames(), asnData()])
    const html = renderNetCountry(net, names, counts, cc, page, lang, brand, `/networks/${cc}`)
    if (!html) return env.ASSETS.fetch(request)
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600, stale-while-revalidate=86400', 'x-seo-ssr': 'networks-cc' } })
  } catch (e) {
    return env.ASSETS.fetch(request)
  }
}

// ── /ixps IX 目录(独立 SEO 页, 同 /networks 范式; 按国家/地区浏览 PeeringDB 交换中心)──
const IX_PER_PAGE = 500   // 与 ssg.py IX_PER_PAGE 必须一致(分页 URL 对得上)。

function renderIxHub(ixd, lang, brand, canonical) {
  const zh = lang === 'zh'
  const title = zh ? `按国家和地区浏览互联网交换中心(IXP) · ${brand}` : `Browse Internet Exchanges (IXP) by country/region · ${brand}`
  const desc = zh
    ? `按国家和地区浏览全球互联网交换中心(IXP):各地的对等交换点、成员网络与交换网段。${brand} BGP/IP/ASN 情报目录。`
    : `Browse Internet Exchange Points (IXP) by country/region: peering exchanges, their member networks and LAN prefixes. ${brand} BGP/IP/ASN directory.`
  const items = (ixd.countries || []).map(c => {
    const name = zh ? (c.zh || c.cc) : (c.en || c.cc)
    return `<a href="/ixps/${c.cc}${lq(lang)}"><span>${esc(name)} <span class="n">(${c.cc})</span></span>` +
      `<span class="n">${c.n.toLocaleString()} IX</span></a>`
  }).join('')
  const body = `<header class="bar"><a class="brand" href="/${lq(lang)}">PEER<span class="hi">.AS</span></a></header>` +
    `<div class="crumb">${zh ? '首页' : 'Home'} / ${zh ? 'IX 目录' : 'IX Directory'}</div>` +
    `<h1>${zh ? '按国家和地区浏览互联网交换中心(IXP)' : 'Internet Exchanges by country/region'}</h1>` +
    `<p class="lede">${zh ? `${(ixd.countries || []).length} 个国家和地区` : `${(ixd.countries || []).length} countries/regions`}</p>` +
    `<div class="grid">${items}</div>`
  return netDoc(lang, title, desc, canonical, body)
}

function renderIxCountry(ixd, cc, page, lang, brand, canonicalBase) {
  const zh = lang === 'zh'
  const all = (ixd.ixps || {})[cc]
  if (!all) return null
  const meta = (ixd.countries || []).find(c => c.cc === cc) || { cc }
  const cname = zh ? (meta.zh || cc) : (meta.en || cc)
  const pages = Math.max(1, Math.ceil(all.length / IX_PER_PAGE))
  page = Math.min(Math.max(1, page), pages)
  const slice = all.slice((page - 1) * IX_PER_PAGE, page * IX_PER_PAGE)
  // 条目 = [ix_id, name, city, net_count]; 链接指向 SPA 深链 /ixp/<id>。
  const li = slice.map(r => {
    const [id, nm, city, nets] = r
    const loc = city ? `<span class="nm">${esc(city)}</span>` : ''
    const pf = `<span class="pf">${Number(nets || 0).toLocaleString()} ${zh ? '成员' : 'networks'}</span>`
    return `<li><a href="/ixp/${id}${lq(lang)}">${esc(nm)}</a> ${loc} ${pf}</li>`
  }).join('')
  const purl = p => canonicalBase + (p > 1 ? '/' + p : '') + lq(lang)
  let pager = ''
  if (pages > 1) {
    const parts = []
    parts.push(page > 1 ? `<a href="${purl(page - 1)}">${zh ? '上一页' : 'Prev'}</a>` : `<span class="dis">${zh ? '上一页' : 'Prev'}</span>`)
    const lo = Math.max(1, page - 2), hi = Math.min(pages, page + 2)
    if (lo > 1) parts.push(`<a href="${purl(1)}">1</a>`, lo > 2 ? '<span class="dis">…</span>' : '')
    for (let p = lo; p <= hi; p++) parts.push(p === page ? `<span class="cur">${p}</span>` : `<a href="${purl(p)}">${p}</a>`)
    if (hi < pages) parts.push(hi < pages - 1 ? '<span class="dis">…</span>' : '', `<a href="${purl(pages)}">${pages}</a>`)
    parts.push(page < pages ? `<a href="${purl(page + 1)}">${zh ? '下一页' : 'Next'}</a>` : `<span class="dis">${zh ? '下一页' : 'Next'}</span>`)
    pager = `<div class="pager">${parts.filter(Boolean).join('')}</div>`
  }
  const pageSuffix = pages > 1 ? (zh ? ` · 第 ${page}/${pages} 页` : ` · page ${page}/${pages}`) : ''
  const title = (zh ? `${cname} 的互联网交换中心(IXP)` : `Internet Exchanges in ${cname}`) + pageSuffix + ` · ${brand}`
  const desc = zh
    ? `${cname}(${cc})的 ${all.length.toLocaleString()} 个互联网交换中心(IXP)及其成员网络。${brand} BGP/IP/ASN 目录。`
    : `${all.length.toLocaleString()} Internet Exchange Points (IXP) in ${cname} (${cc}) and their member networks. ${brand} BGP/IP/ASN directory.`
  const canonical = `https://peer.as${canonicalBase}${page > 1 ? '/' + page : ''}`
  const body = `<header class="bar"><a class="brand" href="/${lq(lang)}">PEER<span class="hi">.AS</span></a></header>` +
    `<div class="crumb"><a href="/${lq(lang)}">${zh ? '首页' : 'Home'}</a> / <a href="/ixps${lq(lang)}">${zh ? 'IX 目录' : 'IX Directory'}</a> / ${esc(cname)}</div>` +
    `<h1>${zh ? `${esc(cname)} 的互联网交换中心` : `Internet Exchanges in ${esc(cname)}`}</h1>` +
    `<p class="lede">${all.length.toLocaleString()} IXP${pageSuffix}</p>` +
    `<ul class="asns">${li}</ul>${pager}`
  return netDoc(lang, title, desc, canonical, body)
}

async function renderIxps(url, request, env) {
  try {
    setCtx(env, url.origin, url.host)
    const lang = pickLang(url, request)
    const brand = brandOf(url.host)
    const ixd = await ixDirData()
    if (!ixd || !ixd.countries) return env.ASSETS.fetch(request)   // 无数据(如 dn42) -> 回退
    const path = url.pathname.replace(/\/+$/, '')
    if (path === '/ixps') {
      const html = renderIxHub(ixd, lang, brand, `https://peer.as/ixps`)
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600, stale-while-revalidate=86400', 'x-seo-ssr': 'ixps' } })
    }
    const m = /^\/ixps\/([A-Za-z]{2})(?:\/(\d{1,4}))?$/.exec(path)
    if (!m) return env.ASSETS.fetch(request)
    const cc = m[1].toUpperCase(), page = m[2] ? parseInt(m[2], 10) : 1
    const html = renderIxCountry(ixd, cc, page, lang, brand, `/ixps/${cc}`)
    if (!html) return env.ASSETS.fetch(request)
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600, stale-while-revalidate=86400', 'x-seo-ssr': 'ixps-cc' } })
  } catch (e) {
    return env.ASSETS.fetch(request)
  }
}

// 已定义路由(ASN / AS-SET)但库内无该记录 -> 渲染通用 404 落地页(status 404, SEO 正确;
// 加载罩盖住 bot 内容, SPA 启动后照常按 URL 接管)。subject = 显示给用户的请求对象(AS<n> / set 键)。
async function render404(env, base, { url, lang, brand, host, subject }) {
  const x = notFoundText(lang, { brand, target: subject })
  const cHost = canonicalHost(host)
  const canonical = `https://${cHost}${url.pathname}`
  const brandUrl = `https://${cHost}/`
  const htmlLang = lang === 'zh' ? 'zh-CN' : 'en'
  const body = render(NotFoundSeo, { props: { lang, brand, target: subject } }).body
  const jsonld = { '@context': 'https://schema.org', '@type': 'WebPage',
    name: x.title, description: x.desc, url: canonical, inLanguage: htmlLang,
    isPartOf: { '@type': 'WebSite', name: brand, url: brandUrl } }
  const tplRes = await env.ASSETS.fetch(new URL('/index.html', base))
  if (!tplRes || !tplRes.ok) return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  let html = injectShell(await tplRes.text(), {
    body, lang, title: x.title, desc: x.desc, canonical, jsonld, ogImage: null, cta: x.cta,
    brand, hasNetworks: cHost === 'peer.as',
  })
  html = html.replace(/<\/head>/i, `<meta name="robots" content="noindex,follow"/></head>`)   // 404 不应被收录
  return new Response(html, {
    status: 404,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60', 'x-seo-ssr': '404' },
  })
}

export default {
  async fetch(request, env) {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') return env.ASSETS.fetch(request)
      const url = new URL(request.url)
      setCtx(env, url.origin, url.host)   // 选定数据源(peeras -> data.peer.as 跨源; dn42 -> 同源)
      // /networks[/<cc>[/<page>]] = 独立国家分流目录(非 SPA 外壳),自带 try/回退。
      if (url.pathname === '/networks' || url.pathname.startsWith('/networks/')) return renderNetworks(url, request, env)
      // /ixps[/<cc>[/<page>]] = 独立 IX 目录(同上范式),自带 try/回退。
      if (url.pathname === '/ixps' || url.pathname.startsWith('/ixps/')) return renderIxps(url, request, env)
      const r = matchRoute(url.pathname)
      if (!r) return env.ASSETS.fetch(request)

      const lang = pickLang(url, request)
      const host = url.host
      const brand = brandOf(host)
      const base = url.origin

      const rendered = await renderRoute(r, lang, brand, env, base)
      if (!rendered) {
        // entry 永不为 null;到这里必是 ASN/AS-SET 路由但库内无该记录 -> SSR 404。
        const subject = r.kind === 'asn' ? `AS${r.asn}` : (r.kind === 'asset' ? r.key : '')
        return render404(env, base, { url, lang, brand, host, subject })
      }

      // canonical 永远指向**品牌域**(非服务主机),避免 *.pages.dev 与 peer.as 重复收录。
      const cHost = canonicalHost(host)
      const nt = r.kind === 'entry' && r.page === 'trace' ? url.searchParams.get('nt') : null
      const validNt = nt && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(nt) ? nt : null
      const resolvedAssetKey = r.kind === 'asset' ? (rendered.props?.setKey || r.key) : null
      const canonicalPath = (resolvedAssetKey && resolvedAssetKey !== r.key)
        ? `/asset/${encodeURIComponent(resolvedAssetKey)}`
        : url.pathname
      const canonical = `https://${cHost}${canonicalPath}${validNt ? `?nt=${encodeURIComponent(validNt)}` : ''}`
      const brandUrl = `https://${cHost}/`
      const htmlLang = lang === 'zh' ? 'zh-CN' : 'en'

      // 文案(title/desc)与 body 同源:重新按 strings 取(render 不回传)。动态 import 避免顶层循环。
      // 同时收集结构化事实 -> JSON-LD Dataset(参考 ipinfo 的 variableMeasured 做法,助搜索引擎理解实体)。
      const { asnText, assetText, entryText } = await import('./strings.js')
      let title, desc, jsonld, cta
      const site = { '@type': 'WebSite', name: brand, url: brandUrl }
      if (r.kind === 'entry') {
        const x = entryText(lang, r.page, brand); title = x.title; desc = x.desc; cta = x.cta
        if (r.page === 'trace' && validNt) {
          const tm = await traceMeta(validNt)
          if (tm) {
            title = `${tm.from} → ${tm.to} | ${brand} × NextTrace`
            desc = tm.route
          }
        }
        jsonld = { '@context': 'https://schema.org', '@type': 'WebPage',
          name: title, description: desc, url: canonical, inLanguage: htmlLang, isPartOf: site }
      } else if (r.kind === 'asn') {
        const { name, v4, v6, peers } = rendered.props
        const x = asnText(lang, rendered.props)
        title = x.title; desc = x.desc; cta = x.cta
        const vars = [{ '@type': 'PropertyValue', name: 'ASN', value: `AS${r.asn}` }]
        if (name) vars.push({ '@type': 'PropertyValue', name: 'AS Name', value: name })
        vars.push({ '@type': 'PropertyValue', name: 'IPv4 prefixes', value: v4 })
        vars.push({ '@type': 'PropertyValue', name: 'IPv6 prefixes', value: v6 })
        vars.push({ '@type': 'PropertyValue', name: 'Peers', value: peers })
        jsonld = { '@context': 'https://schema.org', '@graph': [site,
          { '@type': 'Dataset', name: `AS${r.asn}${name ? ' ' + name : ''}`, description: desc,
            url: canonical, inLanguage: htmlLang, isPartOf: site, variableMeasured: vars }] }
      } else {
        const { source, count } = rendered.props
        const key = resolvedAssetKey
        const x = assetText(lang, { ...rendered.props, key })
        title = x.title; desc = x.desc; cta = x.cta
        const vars = [{ '@type': 'PropertyValue', name: 'AS-SET', value: key }]
        if (source) vars.push({ '@type': 'PropertyValue', name: 'Source', value: source })
        vars.push({ '@type': 'PropertyValue', name: 'Direct members', value: count })
        jsonld = { '@context': 'https://schema.org', '@graph': [site,
          { '@type': 'Dataset', name: key, description: desc,
            url: canonical, inLanguage: htmlLang, isPartOf: site, variableMeasured: vars }] }
      }

      // og:image -> 本机(CN VPS)的 Pillow 渲染器, 经品牌域 `/og/*`(Caddy 反代 127.0.0.1:8092)。
      // 用 canonical 域(peer.as)而非 cn.peer.as: VPS 现在是唯一源, peer.as/og 经 CF for SaaS 还吃边缘缓存
      // (社交爬虫全球更快; 实测出图 + cf-cache HIT)。peeras only; dn42 无该渲染器 -> 不出图。
      let ogImage = null
      if (cHost === 'peer.as') {
        const OG = `https://${cHost}/og`
        // 数据版本号(snap_ts):数据一刷新 og:image URL 即变 → 绕过社交平台/CDN 媒体缓存拉新图。
        const ver = await ogVersion()
        const vq = ver ? `&v=${ver}` : ''
        if (r.kind === 'asn') ogImage = `${OG}/asn.png?n=${r.asn}${vq}`
        else if (r.kind === 'asset') ogImage = `${OG}/asset.png?k=${encodeURIComponent(resolvedAssetKey)}${vq}`
        else if (r.kind === 'entry' && r.page === 'trace' && validNt)
          ogImage = `${OG}/trace.png?nt=${encodeURIComponent(validNt)}&v=${TRACE_OG_VERSION}`
        else ogImage = `${OG}/home.png${ver ? `?v=${ver}` : ''}`
      }

      const tplRes = await env.ASSETS.fetch(new URL('/index.html', base))
      if (!tplRes || !tplRes.ok) return env.ASSETS.fetch(request)
      const tpl = await tplRes.text()
      // hasNetworks: 国家目录仅 peeras 有(dn42 netData 为 null) → 决定左 rail 是否带 /networks 内链。
      const html = injectShell(tpl, { body: rendered.body, lang, title, desc, canonical, jsonld, ogImage, cta, brand, hasNetworks: cHost === 'peer.as' })

      return new Response(html, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=300, s-maxage=1800, stale-while-revalidate=86400',
          'x-seo-ssr': r.kind,
        },
      })
    } catch (e) {
      try { return env.ASSETS.fetch(request) } catch { return new Response('', { status: 500 }) }
    }
  },
}
