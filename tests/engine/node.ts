// Runs GMT scripts in Node with the real engine (public/gmt) and the real runtime. What needs a browser is replaced:
// images are blank but have the right size, videos are a list of their frames.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { unzlibSync } from 'fflate'
import { GmtRuntime, type Outcome } from '../../src/workers/runtime'
import { pngEncode } from '../../src/workers/psImage'
import type { Page } from '../../src/workers/host'
import { latexToEps } from '../../src/services/latex'
import type { LogEntry } from '../../src/types'

const root = path.resolve('public/gmt')
/** another build of the engine to try */
const engineDir = path.resolve(process.env.WEBGMT_ENGINE ?? root)
export const svgs: string[] = []

function decodePng(png: Uint8Array) {
  const dv = new DataView(png.buffer, png.byteOffset)
  const width = dv.getUint32(16), height = dv.getUint32(20)
  return { width, height, rgba: new Uint8Array(width * height * 4).fill(255) }
}

export const page: Page = {
  data: (dir, file) => { const p = path.join(root, dir, file); return existsSync(p) ? new Uint8Array(readFileSync(p)) : null },
  server(p, head) {
    const own = path.join(root, 'remote', path.basename(p))
    if (existsSync(own)) { const data = new Uint8Array(readFileSync(own)); return { status: 200, size: data.length, data: head ? undefined : data } }
    // WEBGMT_ONLINE names a folder for downloads from the real server; without it the engine is offline
    const store = process.env.WEBGMT_ONLINE
    if (!store) return { status: 0, size: 0 }
    const kept = path.join(store, p.replace(/^https?:\/\//, ''))
    if (existsSync(kept)) { const data = new Uint8Array(readFileSync(kept)); return { status: 200, size: data.length, data: head ? undefined : data } }
    const r = spawnSync('curl', ['-s', '-m', '60', '-w', '%{stderr}%{http_code}', ...(head ? ['-I'] : []), /^https?:/.test(p) ? p : `https://oceania.generic-mapping-tools.org/${p}`], { maxBuffer: 1 << 30 })
    const status = +r.stderr.toString()
    if (status === 200 && !head) { mkdirSync(path.dirname(kept), { recursive: true }); writeFileSync(kept, r.stdout) }
    return { status, size: r.stdout.length, data: head ? undefined : new Uint8Array(r.stdout) }
  },
  raster(svg, w, h, type) {
    svgs.push(svg)
    if (type === 'raw') return new Uint8Array(w * h * 4).fill(255)
    return pngEncode(new Uint8Array(w * h * 3).fill(255), w, h)
  },
  decode: decodePng,
  video: (kind, frames, fps) => new TextEncoder().encode(`${kind} ${frames.length} frames ${fps} fps ${decodePng(frames[0]).width}x${decodePng(frames[0]).height}`),
  duration: () => 10,
  latex: latexToEps,
}

export const isPng = (b: Uint8Array) => b[0] === 137 && b[1] === 80
export { unzlibSync }

let compiled: Promise<WebAssembly.Module> | null = null
export async function createRuntime(): Promise<GmtRuntime> {
  const g = globalThis as any
  g.WorkerGlobalScope ??= class {}
  g.self ??= globalThis
  g.location ??= { href: pathToFileURL(engineDir + '/gmt.js').href }
  compiled ??= WebAssembly.compile(readFileSync(engineDir + '/gmt.wasm'))
  const wasm = await compiled
  const make = (await import(pathToFileURL(engineDir + '/gmt.js').href)).default
  let rt: GmtRuntime | null = null
  const engine = await make({
    stdin: () => rt?.readStdin() ?? null,
    instantiateWasm: (imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) => { void WebAssembly.instantiate(wasm, imports).then((i) => done(i, wasm)); return {} },
  })
  const sizes = JSON.parse(readFileSync(root + '/manifest.json', 'utf8')) as Record<string, number>
  rt = new GmtRuntime(engine, page, sizes)
  return rt
}

export interface Ran extends Outcome { logs: LogEntry[]; stdout: string; stderr: string; file(name: string): Uint8Array | undefined; text(name: string): string }
export function run(rt: GmtRuntime, script: string, files: Record<string, string | Uint8Array> = {}, cwd = ''): Ran {
  const logs: LogEntry[] = []
  const r = rt.run({ script, cwd, files: Object.entries(files).map(([name, d]) => ({ name, data: (typeof d === 'string' ? new TextEncoder().encode(d) : d).slice().buffer as ArrayBuffer })) }, (e) => logs.push(e))
  const of = (s: string) => logs.filter((l) => l.stream === s).map((l) => l.text).join('\n')
  const file = (n: string) => { const o = r.outputs.find((x) => x.name === n); return o && new Uint8Array(o.data) }
  return { ...r, logs, stdout: of('stdout'), stderr: of('stderr'), file, text: (n) => new TextDecoder('latin1').decode(file(n) ?? new Uint8Array()) }
}
