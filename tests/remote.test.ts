// GMT's server files: what the proxy lets through, what the user is told when a file is missing, and the proxy itself.
import { isServerPath, serverHint } from '../src/services/remoteData'
import { mountPoint } from '../src/workers/runtime'
import { onRequest } from '../functions/gmt-server/[[path]]'

let failed = 0, total = 0
const eq = (name: string, got: unknown, want: unknown) => {
  total++
  if (JSON.stringify(got) !== JSON.stringify(want)) { failed++; console.log(`FAIL ${name}\n  got : ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`) }
}

for (const p of [
  'gmt_hash_server.txt', 'gmt_data_server.txt', 'cache/topo.8.4.img', 'cache/FR+IT.nc', 'cache/earth_age.cpt',
  'server/earth/earth_relief/earth_relief_06m_p.grd', 'server/earth/earth_relief/earth_relief_01m_p/N30E030.earth_relief_01m_p.jp2',
  'server/moon/moon_relief/moon_relief_06m_p.grd', 'server/earth/earth_day/earth_day_01d_p.tif',
]) eq(`allowed: ${p}`, isServerPath(p), true)
for (const p of [
  '', 'index.html', 'cache/', 'cache/../secret', 'cache/a/b', 'server/../x/y/z', 'server/earth/earth_relief/../../x', 'cache//x', 'cache/a%2e', 'cache/a?b', 'cache/a\\b',
  'https://example.org/x', '//example.org/x', 'other/file.txt', '/cache/x',
]) eq(`refused: ${p}`, isServerPath(p), false)

const has = (path: string, status: number, text: string) => serverHint(path, status).some((l) => l.includes(text))
eq('unknown cache file', has('cache/nonexistent.txt', 404, "@nonexistent.txt: GMT's data server does not have it"), true)
eq('cache file, server down: link and name', has('cache/topo.8.4.img', 0, 'https://oceania.generic-mapping-tools.org/cache/topo.8.4.img') && has('cache/topo.8.4.img', 0, 'write topo.8.4.img instead of @topo.8.4.img'), true)
eq('tile: how to cut the region', has('server/earth/earth_relief/earth_relief_01m_p/N30E030.earth_relief_01m_p.jp2', 0, 'gmt grdcut @earth_relief_01m_p -R<west>/<east>/<south>/<north> -Gregion.nc'), true)
eq('index file', has('gmt_data_server.txt', 0, 'The list of remote datasets could not be loaded'), true)

// where our own files appear in the engine
eq('coastlines', mountPoint('data', 'binned_GSHHS_h.nc'), '/gmt-install/share/coast/binned_GSHHS_h.nc')
eq('a file in two parts', mountPoint('data', 'binned_GSHHS_f.nc.part1'), '/gmt-install/share/coast/binned_GSHHS_f.nc')
eq('country borders', mountPoint('data', 'dcw-gmt.nc'), '/gmt-install/share/dcw/dcw-gmt.nc')
eq('relief', mountPoint('remote', 'earth_relief_10m_p.grd'), '/home/web_user/.gmt/server/earth/earth_relief/earth_relief_10m_p.grd')
eq('tutorial data', mountPoint('remote', 'tut_data.txt'), '/home/web_user/.gmt/cache/tut_data.txt')
eq('list of datasets', mountPoint('remote', 'gmt_data_server.txt'), '/home/web_user/.gmt/gmt_data_server.txt')
eq('tiles are handed over by the page', mountPoint('remote', 'S90E000.earth_relief_05m_p.jp2'), null)
eq('notes for people are not mounted', mountPoint('data', 'README.txt'), null)

// ------------------------------------------------------------------------------------------------ the proxy
const asked: { url: string; init: any }[] = []
let answer = () => new Response('data', { status: 200, headers: { 'content-length': '4', 'set-cookie': 'x=1' } })
globalThis.fetch = (async (url: string, init: any) => { asked.push({ url, init }); return answer() }) as typeof fetch
const call = (path: string[], init: RequestInit & { headers?: Record<string, string> } = {}) =>
  onRequest({ request: new Request('https://webgmt.example/gmt-server/' + path.join('/'), init), params: { path } })
{
  const r = await call(['cache', 'topo.8.4.img'])
  eq('proxy: passes the file on', [r.status, await r.text(), asked.at(-1)!.url], [200, 'data', 'https://oceania.generic-mapping-tools.org/cache/topo.8.4.img'])
  eq('proxy: keeps the size, sets its own caching, drops other headers', [r.headers.get('content-length'), r.headers.get('cache-control'), r.headers.get('set-cookie')], ['4', 'public, max-age=86400', null])
  eq('proxy: sends nothing about the visitor', Object.keys(asked.at(-1)!.init.headers), ['user-agent'])
}
{
  const n = asked.length
  eq('proxy: refuses other paths, methods and sites', [(await call(['etc', 'passwd'])).status, (await call(['cache', 'x'], { method: 'POST' })).status, (await call([])).status], [404, 405, 404])
  eq('proxy: ... without asking the server', asked.length, n)
  const other = { url: 'https://webgmt.example/gmt-server/cache/x', method: 'GET', headers: { get: () => 'cross-site' } } as unknown as Request
  eq('proxy: not for other sites', (await onRequest({ request: other, params: { path: ['cache', 'x'] } })).status, 403)
}
answer = () => new Response('nope', { status: 404 })
eq('proxy: missing file', (await call(['cache', 'x'])).status, 404)
answer = () => { throw new Error('offline') }
eq('proxy: server down', (await call(['cache', 'x'])).status, 502)

if (failed) { console.error(`${failed}/${total} failed`); process.exit(1) }
console.log(`remote: ${total} checks passed`)
