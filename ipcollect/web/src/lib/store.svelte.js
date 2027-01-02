// 全局响应式状态 (Svelte 5 runes)。各组件 import { S } 读写。
// 大体量整块替换字段(meta / asnNames / asnOrg / rows)用 $state.raw 避免深层 Proxy 包装开销,
// 写入方始终替换引用而非原地修改; 其余交互字段保留 $state 深层响应。
class Store {
  meta = $state.raw(null)
  cities = $state.raw(null)            // 国家 -> 城市列表(新数据按需拉 /cities.json?v=, 旧数据回退 meta.cities)
  asnNames = $state.raw({})            // 全量 ASN -> 名(APNIC autnums + 注册表覆盖); 开机 fetch asnames.json
  asnOrg = $state.raw({})              // ASN -> organization(GeoLite2-ASN); 开机后台 fetch asnorg.json
  showIxRs = $state(false)             // 全局路由图开关，App.onMount 恢复浏览器偏好
  graphMode = $state('snapshot')       // 前缀路由图模式: 'snapshot' | 'live' (localStorage 记忆, 默认 snapshot)
  ready = $state(false)                // DuckDB-WASM 就绪
  edge = $state('cf')                  // 'cf' | 'cn'：数据/wasm 宿主(configure 选定)；cn=正用中国优化 VPS
  lang = $state('zh')
  theme = $state('auto')               // auto | light | dark
  loading = $state(true)
  fatal = $state('')                   // 致命错误文案(meta.json / DuckDB 引擎加载失败); 仅路由分析视图显示, 不阻断 WHOIS 视图
  notFound = $state(null)              // { target } —— 路径无法解析为任何已知路由/对象时置(404); App 渲染 NotFound, applyRoute/goHome 清空
  msg = $state('')
  scanStatus = $state('')              // 独立于引擎初始化/详情消息，显示 AS_PATH 扫描进度
  streaming = $state(false)            // 分片流式载入中: 结果表灰显且不可点击，扫完恢复可交互
  dataStale = $state(false)            // 服务端数据版本已更新但当前左侧结果表仍来自旧快照
  busy = $state(false)                 // 慢查询进行中(进度条可见)
  prog = $state(0)                     // 进度 0..1
  rows = $state.raw([])                // 当前结果行
  // 顶层视图: 'routing'(BGP 路由分析: 主查询页 + 详情面板) | 'whois'(WHOIS·RDAP 独立查询视图)
  // | 'trace'(全球路由跟踪: globalping MTR + 自有 IP 库, 3D 地球可视化)。
  // 侧栏/移动菜单切换; URL /whois[/<q>] 进 whois, /trace[/<target>] 进 trace, 其余回 routing(见 queries.applyRoute)。
  // dn42 站经 features.whoisView=false / features.routeTrace=false 关掉整条视图(no-op), 此字段恒为 'routing'。
  view = $state('routing')
  // 全球路由跟踪视图载荷: target=当前跟踪目标(IP/域名); ntraceId=NextTrace traceMap JSON 深链。
  // 实际 MTR/traceMap 模型在 RouteTraceView 本地态(从流式事件/JSON 重建)。
  trace = $state({ target: '' })
  // PeeringDB/IXP 浏览器(mode==='ixp'): 左侧 IX 列表 + 右侧详情/成员。
  ixp = $state({ rows: [], query: '', selected: null, detail: null, loading: false, error: '' })
  // WHOIS·RDAP 独立视图载荷: input=用户原始输入串; kind/key=解析后传给 Whois 组件
  // (kind: 'autnum'|'ip'|'domain'; key=ASN号/IP·前缀串/可注册域名); err=识别失败的 i18n 键(空=正常)。
  whois = $state({ input: '', kind: null, key: null, err: '' })
  // 「高级搜索」开关(localStorage 记忆, App.onMount 初始化): 勾上后首页搜索框任何查询都直接进路由分析(/advanced), 不出简洁 WHOIS。
  advWhois = $state(false)
  // 首页「你的接入」卡片堆是否已"发牌"摊开成网格(SelfProbe 内的箭头切换; 出结果/回首页时复位)。
  probeExpanded = $state(false)
  // 首页是否默认显示「你的接入」探测卡片(侧栏 IP 探测旁的图钉钮切换, localStorage 记忆, App.onMount 初始化)。
  // 关掉后首页只留字标 + 查询框(仍居中); 仍可经侧栏「IP 探测」进完整探测视图。
  probePinned = $state(true)
  mode = $state('prompt')              // prompt | country | global | subnet | dns | asset | ixp
  // DNS 解析视图载荷(mode==='dns' 时主内容区改渲染 DnsView): { domain, loading, error, status, a:[], aaaa:[], others:[] }
  // a/aaaa 行已富集前缀+origin asn(由 queries.runDns 查 prefixes 得到); others = 其它记录类型分组。
  dns = $state(null)
  // as-set 嵌套列表载荷(mode==='asset' 时主内容区改渲染 AsSetView): { key, name, source, descr, n_members, loading, error, candidates }
  // 树的子层由 AsSetTree 组件经 loadAsSetMembers(setKey) 懒加载(点一层查一层 + 环检测)。
  asset = $state(null)
  filters = $state({ cc: '', city: '', person: '', path: '', origin: '', ip: '', limit: 500, incllow: true, fam: 'all' })
  selectedPid = $state(null)           // 选中行(高亮 + 展开本段)
  // ── 右侧详情面板 ──────────────────────────────────────────────
  // detailKind: 当前面板视图 'prefix' | 'asn' | 'domain' | 'policy' | null(关闭)。
  detailKind = $state(null)
  insight = $state(null)               // { prefix, loc, origin_asn, n_paths, lowvis, paths:[{asns,peers,is_best}], sup:[], sub:[], loading }
  asnView = $state(null)               // { asn, name, loading, error, count4, count6, prefixes:[], policies:[], rel:{up,peer,down}, neigh:null|{up,peer,down,scanned} } ; 组员 {asn,n,d,u,ev}
  domainView = $state(null)            // { domain } —— 域名详情面板载荷; WHOIS/RDAP 由 Whois.svelte(kind='domain') 自取。
  policyView = $state(null)            // { asn, name, policy } —— 策略聚合详情面板载荷(含聚合路由图 + 上游比例/Prepend)
  // 单 ASN 左侧策略分组视图开关(默认平铺, localStorage 记忆)与当前策略上下文
  policyMode = $state(false)
  policyAllExpanded = $state(false)
  policyExpandReq = $state({ seq: 0, expand: false })
  policies = $state.raw(null)          // { asn, cc, city, items:[...], totalPrefixes, loading } | null
  exportOverride = $state(null)        // 策略组导出覆盖上下文: { title, rows?, query? } | null
  // 主体上下文: 精确框是 ASN/域名 时 = {kind:'asn'|'domain', id}; 用于「关闭子页时先返回主体」语义。其它输入则 null。
  subject = $state(null)
  // 面板前进/后退 = 浏览器历史驱动(pushState/popstate)。idx=当前历史序号, max=已达最大序号(决定能否前进)。
  nav = $state({ idx: 0, max: 0 })
  about = $state(false)
  changelog = $state(false)
  pathHelp = $state(false)             // AS_PATH 语法帮助弹窗
  menu = $state(false)                 // 移动端下拉菜单开关
  side = $state(false)                 // 桌面左侧栏抽屉开关(默认收起, 顶部左上 menubtn 切换)
  sortKey = $state('n_paths')
  sortDir = $state(-1)
  // ── 结果表分页 + 导出(仅 global/country/subnet 表格模式)──
  page = $state(0)                     // 0-based 当前页; 翻页按 offset=page*limit 重查。新搜索归 0。
  more = $state(false)                 // 当前页之后是否还有更多(取 limit+1 判断)
  exportOpen = $state(false)           // 数据导出浮窗开关
  detailW = $state(42)                 // 详情栏宽度 %
}

export const S = new Store()
