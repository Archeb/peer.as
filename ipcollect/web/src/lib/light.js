import { S } from './store.svelte.js'
import { DATA, dv, fetchParquetBuf } from './db.js'

let worker, seq = 0
const pending = new Map()
const inflight = new Map()

function startWorker() {
  const w = new Worker(new URL('./parquet.worker.js', import.meta.url), { type: 'module' })
  w.onmessage = async ({ data: { id, url, rows, error, partial, done, total } }) => {
    if (url) {
      try {
        const file = await fetchParquetBuf(url)
        w.postMessage({ url, file }, [file])
      } catch (e) { w.postMessage({ url, error: String(e) }) }
      return
    }
    const task = pending.get(id)
    if (!task) return
    if (partial) {
      for (const fn of task.partials) fn(rows, done, total)
      return
    }
    pending.delete(id)
    if (error) task.reject(Error(error))
    else task.resolve(rows)
  }
  w.onerror = w.onmessageerror = () => {
    w.terminate()
    worker = null
    for (const task of pending.values()) task.reject(Error('Parquet worker failed'))
    pending.clear()
  }
  return w
}

export async function read(files, spec = {}, onPartial) {
  if (!files.length) return []
  if (files.length > 8) throw Error('Large multi-shard scan')
  const urls = files.map(f => DATA + '/parquet/' + f + dv())
  const key = JSON.stringify([urls, spec], (_, v) => typeof v === 'bigint' ? String(v) : v)
  let entry = inflight.get(key)
  if (!entry) {
    worker ??= startWorker()
    const id = ++seq
    const partials = new Set()
    const job = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, partials })
      worker.postMessage({ id, urls, spec, stream: !!onPartial && urls.length > 1 })
    }).finally(() => inflight.delete(key))
    entry = { job, partials }
    inflight.set(key, entry)
  }
  if (onPartial) entry.partials.add(onPartial)
  try {
    return (await entry.job).slice()
  } finally {
    if (onPartial) entry.partials.delete(onPartial)
  }
}

// A format/worker failure retries the same operation through the existing SQL.
// Once DuckDB is running, keep using its connection and registered file cache.
export async function lookup(light, sql, stale) {
  if (stale?.()) return []
  if (!S.ready) {
    try { return await light() }
    catch (e) { console.warn('Parquet lookup failed, retrying with DuckDB', e) }
  }
  return stale?.() ? [] : sql()
}

// Single-column lookups use the same manifest-selected shards as SQL.
export const keyed = (files, key, value, columns, onPartial) => read(files, { key, value, columns }, onPartial)

// Cache only small result sets, not whole decoded tables. Sharing the promise
// also coalesces simultaneous globe and probe requests for the same prefix.
const recent = new Map()
function remember(key, load) {
  key = dv() + ':' + key
  if (!recent.has(key)) {
    const job = load().then(rows => {
      if (rows.length > 512) recent.delete(key)
      return rows
    }).catch(e => { recent.delete(key); throw e })
    if (recent.size >= 32) recent.delete(recent.keys().next().value)
    recent.set(key, job)
  }
  return recent.get(key)
}

export function matchingPrefixes(files, start, end, onPartial) {
  const columns = ['pid', 'prefix', 'plen', 'ip_start', 'ip_end', 'cc', 'province', 'city', 'origin_asn', 'n_origins', 'n_paths']
  if (S.meta.has_moas) columns.push('origin_asns', 'origin_npaths')
  if (S.meta.has_rpki) columns.push('rpki', 'origin_rpki')
  if (S.meta.has_irr) columns.push('irr', 'origin_irr')
  return remember(`prefix:${typeof start}:${start}:${end}`, async () => {
    const rows = await read(files, { range: { start, end }, columns }, onPartial && ((chunk, done, total) => {
      onPartial(chunk.slice().sort((a, b) => b.plen - a.plen || Number(a.ip_start - b.ip_start)), done, total)
    }))
    return rows.sort((a, b) => b.plen - a.plen || Number(a.ip_start - b.ip_start))
  })
}

export function matchingPaths(files, pid) {
  return remember('pid:' + pid, () => keyed(files, 'pid', pid,
    ['path_arr', 'path_arr_raw', 'path_len', 'n_peers', 'is_best']))
}

// PeeringDB presence is descriptive only. Preserve the SQL left joins even
// when a self-reported record references an absent exchange, LAN or facility.
export async function presence(asn, netFiles, ixFiles, facFiles, ixAll, ixlanAll, facAll) {
  const index = async (files, key) => new Map((await read(files)).map(r => [r[key], r]))
  const withIx = ixFiles.length && ixAll.length && ixlanAll.length
  const withFac = facFiles.length && facAll.length
  const [nets, ports, sites, exchanges, lans, facilities] = await Promise.all([
    keyed(netFiles, 'asn', asn),
    withIx ? keyed(ixFiles, 'asn', asn) : [],
    withFac ? keyed(facFiles, 'asn', asn) : [],
    withIx && index(ixAll, 'ix_id'),
    withIx && index(ixlanAll, 'ixlan_id'),
    withFac && index(facAll, 'fac_id'),
  ])
  const ix = ports.map(r => {
    const x = exchanges.get(r.ix_id) || {}, l = lans.get(r.ixlan_id) || {}
    return { ...r, ix_name: x.name, ix_city: x.city, ix_country: x.country, ix_region: x.region_continent,
      ix_website: x.website, ix_stats: x.url_stats, lan_name: l.name, rs_asn: l.rs_asn }
  })
  const fac = sites.map(r => {
    const f = facilities.get(r.fac_id) || {}
    return { ...r, fac_name: f.name, org_name: f.org_name, region_continent: f.region_continent,
      state: f.state, net_count: f.net_count, ix_count: f.ix_count, carrier_count: f.carrier_count,
      latitude: f.latitude, longitude: f.longitude, fac_website: f.website }
  })
  if (!nets.length && !ix.length && !fac.length) return null
  const byName = (a, b) => a === b ? 0 : a == null || (b != null && a > b) ? 1 : -1
  ix.sort((a, b) => b.operational - a.operational || b.speed - a.speed || byName(a.ix_name, b.ix_name))
  fac.sort((a, b) => (b.net_count ?? -1) - (a.net_count ?? -1) || byName(a.fac_name, b.fac_name))
  return { net: nets[0] || null, ix: ix.slice(0, 800), fac: fac.slice(0, 300) }
}
