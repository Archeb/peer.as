// Pure reader used by the worker. Read only the index columns first, then
// materialize matching row groups. Keep IPv6 addresses out of Number results.
import { parquetMetadata, parquetRead, parquetReadObjects } from 'hyparquet'
import { decompress } from 'fzstd'
import { ip6Range } from './ip.js'

const compressors = { ZSTD: input => decompress(input) }

export async function readRows(file, { key, value, range, columns }) {
  const metadata = parquetMetadata(file)
  const options = { file, metadata, compressors }
  const n = Number(metadata.num_rows)
  const hits = new Uint8Array(n)
  const start = Number(range?.start), end = Number(range?.end)
  // Name and person searches can match several numeric origin ASNs.
  const keys = Array.isArray(value) ? new Set(value) : null
  if (key || range) {
    await parquetRead({
      ...options, columns: key ? [key] : ['ip_start', 'ip_end'],
      onChunk({ columnName, columnData, rowStart }) {
        const test = keys ? x => x != null && keys.has(Number(x))
          : key ? (typeof value === 'string' ? x => x === value : x => x != null && Number(x) === value)
          : columnName === 'ip_start' ? x => x <= end : x => x >= start
        for (let i = 0; i < columnData.length; i++) {
          if (test(columnData[i])) hits[rowStart + i]++
        }
      },
    })
  } else hits.fill(1)
  const target = range ? 2 : 1
  // Very broad subnets belong in SQL. Do not transfer a full table of JS
  // objects to the UI only to display one page of it.
  if (range || keys) {
    let count = 0
    for (const hit of hits) if (hit === target && ++count > 20000) throw Error('Large result set')
  }
  const out = []
  let offset = 0
  for (const group of metadata.row_groups) {
    const stop = offset + Number(group.num_rows)
    const mask = hits.subarray(offset, stop)
    const first = mask.indexOf(target)
    if (first >= 0) {
      const rowStart = offset + first, rowEnd = offset + mask.lastIndexOf(target) + 1
      const rows = await parquetReadObjects({ ...options, columns, rowStart, rowEnd })
      for (let i = 0; i < rows.length; i++) {
        if (hits[rowStart + i] !== target) continue
        const row = rows[i]
        for (const k of Object.keys(row)) {
          if (typeof row[k] === 'bigint') row[k] = Number(row[k])
        }
        if (range && typeof range.start === 'bigint') {
          // UHUGEINT is exported as DOUBLE. Use the CIDR to resolve rounded boundaries.
          const exact = ip6Range(row.prefix)
          if (!exact) throw Error('Invalid IPv6 prefix')
          if (exact.start > range.end || exact.end < range.start) continue
          row.ip_start = exact.start
          row.ip_end = exact.end
        }
        out.push(row)
      }
    }
    offset = stop
  }
  return out
}
