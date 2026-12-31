/// <reference lib="webworker" />
import { formatError } from '../lib/errors'
import { runShell, type ShellRuntime } from '../lib/shell'
import { relative, resolveFrom } from '../lib/paths'
import { PROXY } from '../services/remoteData'
import type { LogEntry, WorkerRequest, WorkerResponse } from '../types'
import { callPage } from './blocking'
import type { Page } from './host'
import { createMock } from './mockEngine'
import { GmtRuntime } from './runtime'
import { DownloadCancelled, cancelDownload, manifest, setDownloadSink, sizeOf, trackedFetch, wasCancelled } from './trackedFetch'

const ctx = self as unknown as DedicatedWorkerGlobalScope

let runtime: GmtRuntime | null = null
// one load in flight at a time: the warm-up and a first Run share it
let loading: Promise<GmtRuntime | null> | null = null
setDownloadSink((ev) => ctx.postMessage({ type: 'download', ...ev } satisfies WorkerResponse))

/** The engine, or null when none is deployed (then the mock engine is used). Throws DownloadCancelled if the user
 *  cancelled the download; the next call tries again. */
function loadEngine(): Promise<GmtRuntime | null> {
  loading ??= doLoad().catch((e) => { loading = null; throw e })
  return loading
}

async function doLoad(): Promise<GmtRuntime | null> {
  try {
    const probe = await fetch('/gmt/gmt.js', { method: 'HEAD' })
    const type = probe.headers.get('content-type') ?? ''
    if (!probe.ok || type.includes('text/html')) return null
    const url = '/gmt/gmt.js'
    const mod = await import(/* @vite-ignore */ url)
    let failLoad: (e: unknown) => void = () => {}
    const failed = new Promise<never>((_, reject) => { failLoad = reject })
    const cfg = {
      stdin: () => runtime?.readStdin() ?? null,
      locateFile: (p: string) => `/gmt/${p}`,
      // download the wasm ourselves: compiles while it streams in, and the page shows progress / can cancel it
      instantiateWasm: (imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) => {
        void (async () => {
          try {
            const res = await trackedFetch('engine', 'GMT engine (gmt.wasm)', '/gmt/gmt.wasm', await sizeOf('gmt.wasm'))
            if (!res) throw new Error('gmt.wasm is not deployed')
            const r = await WebAssembly.instantiateStreaming(res, imports)
            done(r.instance, r.module)
          } catch (e) { failLoad(wasCancelled('engine') ? new DownloadCancelled('GMT engine (gmt.wasm)') : e) }
        })()
        return {}
      },
    }
    const engine = await Promise.race([mod.default(cfg), failed])
    runtime = new GmtRuntime(engine, page, await manifest())
  } catch (e) {
    runtime = null
    if (e instanceof DownloadCancelled) throw e
    ctx.postMessage({
      type: 'log',
      id: -1,
      entry: { stream: 'info', text: `GMT Wasm unavailable (${formatError(e)}); using mock engine` },
    } satisfies WorkerResponse)
  }
  return runtime
}

// ---------------------------------------------------------------------------------------- the page's services
/** Without shared memory (an old browser, or a server that does not send the isolation headers) the worker cannot wait
 *  for the page. Files can still be read, without a progress display; figures are shown, but images, video and LaTeX
 *  are not available. */
function readNow(url: string, method: 'GET' | 'HEAD'): { status: number; size: number; data?: Uint8Array } {
  const x = new XMLHttpRequest()
  try {
    x.open(method, url, false)
    x.responseType = 'arraybuffer'
    x.send()
  } catch { return { status: 0, size: 0 } }
  if ((x.getResponseHeader('content-type') ?? '').includes('text/html')) return { status: 0, size: 0 }
  const data = new Uint8Array((x.response as ArrayBuffer | null) ?? new ArrayBuffer(0))
  return { status: x.status, size: +(x.getResponseHeader('content-length') ?? data.length), data }
}

const waits = typeof SharedArrayBuffer !== 'undefined'
const ask = (op: keyof Page) => (...args: unknown[]) => callPage(op, args) as never
const page: Page = {
  data: waits ? ask('data') : (dir, file) => { const r = readNow(`/gmt/${dir}/${file}`, 'GET'); return r.status === 200 ? r.data! : null },
  server: waits ? ask('server') : (path, head) => readNow(/^\w+:\/\//.test(path) ? path : PROXY + path, head ? 'HEAD' : 'GET'),
  raster: ask('raster'), decode: ask('decode'), video: ask('video'), duration: ask('duration'), latex: ask('latex'),
}

// ---------------------------------------------------------------------------------------- runs
type Run = Extract<WorkerRequest, { type: 'run' }>
type Result = Extract<WorkerResponse, { type: 'result' }>

async function run(req: Run) {
  const t0 = performance.now()
  const log = (entry: LogEntry) => ctx.postMessage({ type: 'log', id: req.id, entry } satisfies WorkerResponse)
  const post = (r: Pick<Result, 'ok' | 'engine' | 'figures' | 'outputs'>) => {
    const transfer = [...r.figures.flatMap((f) => [f.ps, f.media?.data]), ...r.outputs.map((o) => o.data)].filter((b): b is ArrayBuffer => !!b)
    ctx.postMessage({ type: 'result', id: req.id, durationMs: performance.now() - t0, ...r } satisfies WorkerResponse, transfer)
  }
  try {
    const gmt = await loadEngine()
    if (!gmt) return post(runMock(req, log))
    const r = gmt.run(req, log)
    if (r.dead) { runtime = null; loading = null }   // the next run starts a fresh engine
    if (!r.figures.length && r.ok) log({ stream: 'info', text: 'No figure was produced (no gmt begin ... gmt end block); the text output is above.' })
    post({ ok: r.ok, engine: 'wasm', figures: r.figures, outputs: r.outputs })
  } catch (e) {
    // a cancelled download ends the run
    log({ stream: 'stderr', text: `[ERROR]: ${formatError(e)}` })
    post({ ok: false, engine: 'wasm', figures: [], outputs: [] })
  }
}

function runMock(req: Run, log: (e: LogEntry) => void): Pick<Result, 'ok' | 'engine' | 'figures' | 'outputs'> {
  // keys are paths as seen from the script's folder ("data.dat", "../shared/x.dat")
  const files = new Map<string, Uint8Array>()
  for (const f of req.files) files.set(relative(req.cwd, f.name), new Uint8Array(f.data))
  const key = (n: string) => relative('', resolveFrom('', n))
  const figures: Result['figures'] = []
  let ok = true
  log({ stream: 'info', text: 'Engine: built-in mock (no gmt.wasm found in /gmt/)' })
  const mock = createMock(files, (stream, text, line) => { if (stream === 'stderr') ok = false; log({ stream, text, line }) })
  const rt: ShellRuntime = {
    vfs: {
      read: (n) => files.get(key(n)),
      write: (n, d, append) => { const k = key(n); const o = files.get(k); files.set(k, append && o ? new Uint8Array([...o, ...d]) : d) },
      remove: (n) => { files.delete(key(n)) },
    },
    log: (stream, text, line) => { if (stream === 'stderr' && !text.startsWith('[WARNING]')) ok = false; log({ stream, text, line }) },
    gmt(module, args, stdin, line) {
      const svg = mock.exec({ line, module, args }, stdin ? new TextDecoder().decode(stdin) : undefined)
      if (svg) figures.push({ name: `figure ${figures.length + 1}`, svg })
      return { status: 0, stdout: new Uint8Array() }
    },
  }
  ok = runShell(req.script, rt).ok && ok
  if (!figures.length) { const svg = mock.finish(); if (svg) figures.push({ name: 'figure 1', svg }) }
  return { ok, engine: 'mock', figures, outputs: [] }
}

ctx.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const m = e.data
  if (m.type === 'run') void run(m)
  else if (m.type === 'cancel-download') cancelDownload(m.id)
  else if (m.type === 'warmup') void loadEngine().catch(() => { /* cancelled: the first Run asks again */ })
}
