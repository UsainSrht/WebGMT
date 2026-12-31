import { DownloadCancelled, sizeOf, trackedFetch, wasCancelled } from '../workers/trackedFetch'

/** Data files are kept in CacheStorage after the first download. A file never changes under the same cache name, so
 *  raise the number when one is replaced. */
const CACHE_NAME = 'webgmt-data-v2'
const OLD_CACHES = ['webgmt-gshhg-v1']
for (const name of OLD_CACHES) try { void caches.delete(name).catch(() => {}) } catch { /* no CacheStorage */ }

/** What the download indicator calls a file. */
function label(dir: 'data' | 'remote', name: string): string {
  if (dir === 'remote') return `Dataset: ${name}`
  if (name.startsWith('binned_')) return `Coastline data: ${name}`
  if (name.startsWith('dcw-')) return `Country borders: ${name}`
  return `GMT data: ${name}`
}

/** One of our own files, from the cache or /gmt/<dir>/; null when it is not deployed. A download the user cancelled
 *  rejects with DownloadCancelled. */
export async function loadDataFile(name: string, dir: 'data' | 'remote' = 'data'): Promise<Uint8Array | null> {
  const url = `/gmt/${dir}/${name}`
  try {
    let cache: Cache | null = null
    try { cache = await caches.open(CACHE_NAME) } catch { /* CacheStorage can be unavailable (private mode, blocked storage) */ }
    const hit = cache ? await cache.match(url) : undefined
    if (hit) return new Uint8Array(await hit.arrayBuffer()) // already downloaded earlier: no progress to show
    const res = await trackedFetch(url, label(dir, name), url, await sizeOf(`${dir}/${name}`))
    if (!res) return null
    const data = new Uint8Array(await res.arrayBuffer())
    if (cache) { try { await cache.put(url, new Response(data)) } catch { /* caching is best effort */ } }
    return data
  } catch (e) {
    if (e instanceof DownloadCancelled) throw e
    if (wasCancelled(url)) throw new DownloadCancelled(name)
    return null // network error: reported by the caller
  }
}
