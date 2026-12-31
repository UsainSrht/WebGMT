// npm run test:browser [-- --only name] [--headed] [--online]
// Runs scripts in the built website (npm run build) in headless Chrome, the way a visitor does: files in the project,
// the Run button, the result. It covers what the Node tests cannot: the worker waiting for the page, images, video,
// LaTeX, downloads. --online also reads from the GMT data server.
import { mkdirSync, writeFileSync } from 'node:fs'
import { preview } from 'vite'
import { openChrome } from '../scripts/chrome.mjs'

const opt = (n) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] ?? true : undefined }
const only = opt('only'), online = process.argv.includes('--online'), keep = opt('keep')

const FRAME = `cat << 'E' > main.sh
gmt begin
  gmt basemap -R0/10/0/10 -X0 -Y0 -JX\${MOVIE_WIDTH} -Bg
  echo 5 \${MOVIE_FRAME} | gmt plot -Sc1c -Gred
gmt end
E
`
/** `check` runs in the page with r (the RenderResult), log (console text) and px(bytes) -> {w,h,at(x,y)}. */
const CASES = [
  { name: 'map', script: `gmt begin map png,pdf
gmt coast -R25/45/35/43 -JM10c -Df -Gtan -Slightblue -Baf -ETR+gyellow
echo 30 40 10 45 60 -90 6 | gmt meca -Sa1c -Gred
gmt end show`, check: `r.ok && r.figures.length === 1 && r.figures[0].svg.length > 1e5` },
  { name: 'raster', script: `gmt begin red png,jpg,tif,bmp,ppm,PNG E100
gmt basemap -R0/1/0/1 -JX5c -Bnesw+gred
gmt end
ls -l red.* > list.txt
gmt grdinfo red.png -C`, check: `(async () => { const f = Object.fromEntries(r.outputs.map((o) => [o.name, new Uint8Array(o.data)])); const p = await px(f['red.png']); const c = p.at(p.w >> 1, p.h >> 1);
    return r.ok && f['red.png'] && f['red.jpg'] && f['red.tif'] && f['red.bmp'] && f['red.ppm'] && c[0] === 255 && c[1] === 0 && Math.abs(p.w - 197) < 8 ? true : JSON.stringify([r.ok, Object.keys(f), p.w, p.h, c]) })()` },
  { name: 'image', script: `gmt begin a png
gmt basemap -R0/1/0/1 -JX5c -B+gblue
gmt end
gmt begin b png
gmt image a.png -Dx0/0+w5c
gmt end`, check: `r.ok && r.figures.length === 2 && /<image/.test(r.figures[1].svg)` },
  { name: 'movie', script: FRAME + `gmt movie main.sh -Nanim -T12 -C6cx6cx40 -D10 -Fmp4 -Fgif -Lf -Pc -M5,png`, check: `(async () => {
    const f = Object.fromEntries(r.figures.map((x) => [x.name, x.media])); if (!f['anim.mp4'] || !f['anim.gif']) return 'figures: ' + Object.keys(f)
    const v = document.createElement('video'); v.muted = true; v.src = URL.createObjectURL(new Blob([f['anim.mp4'].data], { type: 'video/mp4' }))
    await new Promise((a, b) => { v.onloadeddata = a; v.onerror = () => b(new Error('video does not play')) })
    const g = await px(new Uint8Array(f['anim.gif'].data))
    return v.videoWidth === 240 && Math.abs(v.duration - 1.2) < 0.05 && g.w === 240 ? true : [v.videoWidth, v.videoHeight, v.duration, g.w].join() })()` },
  { name: 'webm', script: FRAME + `gmt movie main.sh -Nanim -T5 -C6cx6cx40 -D10 -Fwebm`, check: `r.ok && r.figures[0].media.mime === 'video/webm'` },
  { name: 'latex', script: `gmt begin tex png
gmt basemap -R0/10/0/10 -JX8c -Bxaf+l'@[\\\\Delta g = \\\\frac{2\\\\pi G}{r^2}@[' -Byaf
gmt end`, check: `r.ok && r.figures[0].svg.length > 1000` },
  { name: 'relief', script: `gmt grdimage @earth_relief_05m -R25/45/35/43 -JM10c -ps relief`, check: `r.ok && r.figures.length === 1 && /<image/.test(r.figures[0].svg)` },
  { name: 'online', online: true, script: `gmt grdcut @earth_relief_01m -R30/32/38/40 -Gcut.nc
gmt grdinfo cut.nc -C
gmt which -Gl @hotspots.txt
gmt info hotspots.txt`, check: `r.ok && /cut.nc\\t30\\t32\\t38\\t40/.test(log)` },
  { name: 'missing', script: `gmt info @no_such_file_here.txt`, check: `!r.ok && /HINT.*@no_such_file_here.txt/.test(log)` },
]

const server = await preview({ preview: { port: 0, host: '127.0.0.1' }, logLevel: 'error' })
const url = `http://127.0.0.1:${server.httpServer.address().port}/`
const chrome = await openChrome({ headed: process.argv.includes('--headed') })
const { ev, until, send } = chrome
let failed = 0
const say = (ok, name, info = '') => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${info ? `  ${info}` : ''}`) }
const open = async () => { await send('Page.navigate', { url }); await until(`!!document.querySelector('.monaco-editor .view-lines')`, 30) }
const HELPERS = `window.px = async (b) => { const m = await createImageBitmap(new Blob([b])); const c = document.createElement('canvas'); c.width = m.width; c.height = m.height; const x = c.getContext('2d'); x.drawImage(m, 0, 0); return { w: m.width, h: m.height, at: (i, j) => [...x.getImageData(i, j, 1, 1).data] } }
window.project = (script, folder) => new Promise((done, bad) => { const q = indexedDB.open('webgmt'); q.onerror = () => bad(q.error); q.onsuccess = () => { const db = q.result, t = db.transaction(['nodes', 'blobs'], 'readwrite'); const data = new TextEncoder().encode(script).buffer
  t.objectStore('nodes').clear(); t.objectStore('blobs').clear()
  if (folder) t.objectStore('nodes').put({ id: 2, parentId: 0, name: folder, kind: 'folder', size: 0, createdAt: 1, updatedAt: Date.now() })
  t.objectStore('nodes').put({ id: 1, parentId: folder ? 2 : 0, name: 'test.sh', kind: 'file', size: data.byteLength, createdAt: 1, updatedAt: Date.now() }); t.objectStore('blobs').put({ id: 1, data })
  t.oncomplete = () => { db.close(); localStorage.removeItem('webgmt-tabs'); done(true) }; t.onerror = () => bad(t.error) } })`
const button = (label) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '${label}' && !b.disabled)`

try {
  await open()
  say(await ev('crossOriginIsolated'), 'page is cross-origin isolated')
  for (const c of CASES) {
    if (only ? !String(only).split(',').includes(c.name) : c.online && !online) continue
    const t0 = Date.now()
    try {
      await ev(HELPERS); await ev(`project(${JSON.stringify(c.script)})`)
      await open(); await ev(HELPERS)
      await until(`!!${button('Run')}`)
      await ev(`delete window.__webgmtLast; ${button('Run')}.click()`)
      await until('!!window.__webgmtLast', 90)
      await until(`!!${button('Run')}`)
      const log = await ev(`window.log = window.__webgmtLog.map((l) => l.stream + ' ' + l.text).join('\\n')`)
      const got = await ev(`(async () => { const r = window.__webgmtLast; return await (${c.check}) })()`).catch((e) => e.message)
      say(got === true, c.name, `${Date.now() - t0} ms${got === true ? '' : `\n${got}\n${log}`}`)
      if (keep) {
        mkdirSync(keep, { recursive: true })
        for (const o of JSON.parse(await ev(`(async () => { const r = window.__webgmtLast, all = [...r.outputs, ...r.figures.map((f, i) => ({ name: 'figure' + i + '.svg', data: new TextEncoder().encode(f.svg ?? '') }))]; const b64 = (d) => new Promise((ok) => { const x = new FileReader(); x.onload = () => ok(x.result.split(',')[1] ?? ''); x.readAsDataURL(new Blob([d])) }); return JSON.stringify(await Promise.all(all.map(async (o) => [o.name, await b64(o.data)]))) })()`))) writeFileSync(`${keep}/${c.name}-${o[0].replace(/\//g, '_')}`, Buffer.from(o[1], 'base64'))
        writeFileSync(`${keep}/${c.name}.png`, Buffer.from((await send('Page.captureScreenshot')).result.data, 'base64'))
      }
    } catch (e) { say(false, c.name, e.message) }
  }
  if (!only || only === 'subfolder') {
    const t0 = Date.now()
    await ev(HELPERS); await ev(`project(${JSON.stringify('gmt begin sub png\ngmt basemap -R0/1/0/1 -JX2c -Baf\ngmt end')}, 'examples')`)
    await open(); await ev(HELPERS)
    await until(`!!${button('Run')}`)
    await ev(`delete window.__webgmtLast; ${button('Run')}.click()`)
    await until('!!window.__webgmtLast', 30); await until(`!!${button('Run')}`)
    const ok1 = await ev('window.__webgmtLast.ok')
    await ev(`delete window.__webgmtLast; ${button('Run')}.click()`)
    await until('!!window.__webgmtLast', 30); await until(`!!${button('Run')}`)
    const ok2 = await ev('window.__webgmtLast.ok')
    const log2 = await ev(`window.__webgmtLog.map((l) => l.stream + ' ' + l.text).join('\\n')`)
    say(ok1 && ok2, 'subfolder (repeated run)', `${Date.now() - t0} ms${ok1 && ok2 ? '' : `\n${log2}`}`)
  }
  if (!only || only === 'stop') {
    await ev(`project(${JSON.stringify('while true; do gmt math -T0/1/1 T = > /dev/null; done')})`)
    await open(); await until(`!!${button('Run')}`)
    await ev(`delete window.__webgmtLast; ${button('Run')}.click()`)
    await until(`!!${button('Stop')}`); await new Promise((r) => setTimeout(r, 1000))
    await ev(`${button('Stop')}.click()`)
    await until('!!window.__webgmtLast', 10)
    say(await ev('!window.__webgmtLast.ok'), 'stop')
  }
  say(!chrome.errors.length, 'no errors on the page', chrome.errors.slice(0, 3).join('\n'))
} finally { chrome.close(); await server.close() }
console.log(failed ? `${failed} browser check(s) failed` : 'browser: all checks passed')
process.exit(failed ? 1 : 0)
