// Cloudflare Pages Function: hands files of the public GMT data server to the page. The server sends no CORS headers, so
// a web page cannot read it directly. Only the paths GMT itself asks for are passed on (isServerPath), and answers are
// kept in Cloudflare's cache, so one popular file is fetched from the GMT server about once a day per data centre.
import { SERVER, isServerPath } from '../../src/services/remoteData'

interface Context { request: Request; params: { path?: string | string[] } }

const DAY = 86400

export async function onRequest({ request, params }: Context): Promise<Response> {
  const no = (status: number, text: string) => new Response(text + '\n', { status, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } })
  if (request.method !== 'GET' && request.method !== 'HEAD') return no(405, 'only GET and HEAD')
  // for WebGMT's own pages, not a public mirror (browsers send this header; it cannot be set by a script on a page)
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') return no(403, 'only for WebGMT')
  const path = Array.isArray(params.path) ? params.path.join('/') : params.path ?? ''
  if (!isServerPath(path)) return no(404, 'not a file of the GMT data server')
  const age = /^gmt_(hash|data)_server\.txt$/.test(path) ? 3600 : DAY
  let res: Response
  try {
    res = await fetch(`${SERVER}/${path}`, {
      method: request.method,
      headers: { 'user-agent': 'WebGMT-proxy' },
      cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': age, '404': 300, '500-599': 0 } },
    } as RequestInit)
  } catch { return no(502, 'the GMT data server cannot be reached') }
  if (!res.ok) return no(res.status, `the GMT data server answered ${res.status}`)
  const headers = new Headers({ 'content-type': 'application/octet-stream', 'cache-control': `public, max-age=${age}`, 'x-content-type-options': 'nosniff' })
  const size = res.headers.get('content-length')
  if (size) headers.set('content-length', size)
  return new Response(request.method === 'HEAD' ? null : res.body, { status: 200, headers })
}
