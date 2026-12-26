import { readRows } from './parquet-reader.js'

// Keep compressed files in the worker. The parent owns mirror selection and
// validation, and transfers the buffer only once even for concurrent lookups.
const cache = new Map()
const pending = new Map()
let bytes = 0
function getFile(url) {
  if (cache.has(url)) {
    const file = cache.get(url)
    cache.delete(url)
    cache.set(url, file)
    return file
  }
  if (!pending.has(url)) {
    const promise = new Promise((resolve, reject) => {
      pending.set(url, { resolve, reject })
      postMessage({ url })
    })
    pending.get(url).promise = promise
  }
  return pending.get(url).promise
}

self.onmessage = async ({ data }) => {
  const { url, file, error, id, urls, spec } = data
  if (url) {
    const task = pending.get(url)
    pending.delete(url)
    if (error) return task.reject(Error(error))
    cache.set(url, file)
    bytes += file.byteLength
    while (bytes > 32 * 1024 * 1024) {
      const oldest = cache.keys().next().value
      bytes -= cache.get(oldest).byteLength
      cache.delete(oldest)
    }
    task.resolve(file)
    return
  }
  try {
    const parts = await Promise.all(urls.map(async u => readRows(await getFile(u), spec)))
    postMessage({ id, rows: parts.flat() })
  } catch (e) {
    postMessage({ id, error: String(e) })
  }
}
