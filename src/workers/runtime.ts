/** Runs a script with the GMT engine: the file system, the environment, the figures and the programs around GMT.
 *  Independent of the browser (the page's services come in through `Page`), so the module tests use it in Node too.
 *
 *  Everything here is synchronous. GMT calls other programs with system() and waits for them, and `gmt movie` runs
 *  whole scripts that call GMT again; so the shell, the stand-ins (host.ts) and nested GMT calls run on one stack. */

import { formatError } from '../lib/errors'
import { basename, dirname } from '../lib/paths'
import { runShell, toText, type Result, type RunOptions, type ShellRuntime, type Vfs } from '../lib/shell'
import { serverHint } from '../services/remoteData'
import type { LogEntry, Media, WorkerFile } from '../types'
import { runProgram, type Host, type Page } from './host'

export const WORKSPACE = '/workspace'
const HOME = '/home/web_user'
const SESSIONS = `${HOME}/.gmt/sessions`
const BASE_ENV: Record<string, string> = { HOME, GMT_SESSION_NAME: 'webgmt', TMPDIR: '/tmp', X2SYS_HOME: `${HOME}/x2sys`, LANG: 'C.UTF-8' }

export interface Figure { name: string; ps?: ArrayBuffer; svg?: string; media?: Media }
export interface Outcome {
  ok: boolean
  figures: Figure[]
  /** files the script created or changed, by project path */
  outputs: { name: string; data: ArrayBuffer }[]
  /** the engine is not usable any more (a WebAssembly trap leaves it in an undefined state) */
  dead: boolean
}

/** Where our data files appear in the engine. The files are read on first use. */
export function mountPoint(dir: 'data' | 'remote', file: string): string | null {
  if (dir === 'remote') {
    if (file.endsWith('.jp2')) return null   // a tile: handed over when GMT asks the server for it (page.server)
    const relief = /^earth_relief_\w+_[gp]\.grd$/.test(file)
    return /^gmt_(data|hash)_server\.txt$/.test(file) ? `${HOME}/.gmt/${file}` : relief ? `${HOME}/.gmt/server/earth/earth_relief/${file}` : `${HOME}/.gmt/cache/${file}`
  }
  const share = '/gmt-install/share'
  if (/^binned_/.test(file)) return `${share}/coast/${file.replace(/\.part\d+$/, '')}`
  if (/^dcw-/.test(file)) return `${share}/dcw/${file}`
  if (file === 'proj.db') return '/libs/share/proj/proj.db'
  if (file === 'carter.d') return `${share}/mgg/${file}`
  if (file === 'umdl.CM4' || file === 'Dst_all.wdc') return `${share}/mgd77/${file}`
  if (/^(Global_|Muller)/.test(file)) return `${share}/spotter/${file}`
  return null
}

class EngineDead extends Error {}

interface Frame { stdin: Uint8Array | null; pos: number; out: Uint8Array[]; err: (line: string) => void; partial: string }
/** A figure that is on the page already; its image files are only made when a later command wants them. */
interface Pending { products: string[]; dir: string; make: () => void }

const MIME: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', gif: 'image/gif', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml' }
const FORMATS = /^(bmp|eps|jpe?g|pdf|png|PNG|ppm|ps|svg|tiff?|view)(\+.*)?$/
/** What psconvert says when it finds no image after its (idle) Ghostscript has run. */
const IDLE_NOISE = /Could not create .*Maybe input file does not fulfill|Failed to rename file from|GMT PS format detected but file is not finalized/
const PAPER_GUESS = /\[WARNING\]: (Changing to PostScript landscape orientation|Use PS_MEDIA and\/or PS_PAGE_ORIENTATION)/
const MAX_OUTPUTS = 300

const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)

export class GmtRuntime {
  private FS: any
  private frames: Frame[] = []
  private env: Record<string, string> = {}
  /** > 0 inside a command that GMT itself started */
  private nested = 0
  private dead = false
  private log: (e: LogEntry) => void = () => {}
  private line: number | undefined
  private figures: Figure[] = []
  private pending: Pending[] = []
  /** finished PostScript of the figures while a `gmt end` runs, by figure number */
  private caught: Map<number, Uint8Array> | null = null
  private lastFrameNote = 0
  private hints = new Set<string>()
  /** set by a cancelled download: stops the run */
  private stop: Error | null = null
  private host: Host

  /** @param sizes size of every file under /gmt (manifest.json), e.g. "data/proj.db" */
  constructor(private engine: any, private page: Page, sizes: Record<string, number>) {
    this.FS = engine.FS
    const FS = this.FS
    for (const d of [WORKSPACE, '/tmp', SESSIONS, `${HOME}/.gmt/cache`, `${HOME}/x2sys`]) this.mkdirs(d)
    engine.webgmtSystem = (cmd: string) => this.system(cmd)
    engine.webgmtPopen = (cmd: string) => this.popen(cmd)
    engine.webgmtFetch = (url: string, head: boolean) => this.fetch(url, head)
    // Standard output and error as bytes: a table can be binary, and GMT's PostScript is Latin-1.
    this.redirect(1, (b) => { const f = this.top(); if (f) f.out.push(b); else this.print('stdout', toText(b)) })
    this.redirect(2, (b) => { const f = this.top(); if (f) this.errors(f, toText(b)); else this.print('stderr', toText(b)) })
    // Figures are read at the moment GMT deletes them, see end().
    const dirOps = FS.lookupPath('/tmp').node.node_ops, unlink = dirOps.unlink
    dirOps.unlink = (parent: any, name: string) => {
      const n = this.caught && /^gmt_(\d+)\.ps[-+]$/.exec(name)
      if (n && !this.caught!.has(+n[1])) { const node = parent.contents[name]; if (node?.usedBytes) this.caught!.set(+n[1], node.contents.slice(0, node.usedBytes)) }
      return unlink(parent, name)
    }
    this.mountData(sizes)
    this.host = { vfs: this.vfs, page, gsIdle: false, log: (stream, text) => this.log({ stream, text, line: this.line }) }
  }

  /** Connects the engine's stdin; pass as `stdin` in the Emscripten module configuration. */
  readStdin = (): number | null => { const f = this.top(); return f?.stdin && f.pos < f.stdin.length ? f.stdin[f.pos++] : null }

  private top(): Frame | undefined { return this.frames[this.frames.length - 1] }
  private print(stream: 'stdout' | 'stderr', text: string) { for (const l of text.replace(/\n$/, '').split('\n')) this.log({ stream, text: l, line: this.line }) }
  private errors(f: Frame, text: string) {
    const lines = (f.partial + text).split('\n')
    f.partial = lines.pop()!
    for (const l of lines) f.err(l)
  }
  private redirect(fd: number, sink: (b: Uint8Array) => void) {
    const stream = this.FS.getStream(fd)
    stream.stream_ops = { ...stream.stream_ops, write: (_s: unknown, buf: Uint8Array, off: number, len: number) => { sink(new Uint8Array(buf.slice(off, off + len))); return len } }
  }

  // ---------------------------------------------------------------------------------------- data files
  private mountData(sizes: Record<string, number>) {
    const parts = new Map<string, { key: string; size: number }[]>()
    for (const [key, size] of Object.entries(sizes)) {
      const m = /^(data|remote)\/([^/]+)$/.exec(key)
      const at = m && mountPoint(m[1] as 'data' | 'remote', m[2])
      if (at) parts.set(at, [...(parts.get(at) ?? []), { key, size }])
    }
    for (const [at, list] of parts) {
      list.sort((a, b) => (a.key < b.key ? -1 : 1))
      this.lazy(at, list.reduce((n, p) => n + p.size, 0), () => {
        const got = list.map((p) => this.page.data(...(p.key.split('/') as ['data' | 'remote', string])))
        if (got.some((g) => !g)) { this.log({ stream: 'stderr', text: `[ERROR]: the data file ${basename(at)} could not be loaded`, line: this.line }); return null }
        if (got.length === 1) return got[0]
        const all = new Uint8Array(got.reduce((n, g) => n + g!.length, 0))
        let o = 0
        for (const g of got) { all.set(g!, o); o += g!.length }
        return all
      })
    }
  }

  /** A file that is there (with its size) but is only loaded when something reads it. */
  private lazy(path: string, size: number, load: () => Uint8Array | null) {
    const FS = this.FS
    this.mkdirs(dirname(path))
    FS.writeFile(path, new Uint8Array(0))
    const node = FS.lookupPath(path).node
    const set = (value: Uint8Array) => Object.defineProperty(node, 'contents', { value, writable: true, configurable: true, enumerable: true })
    node.usedBytes = size
    Object.defineProperty(node, 'contents', {
      configurable: true, enumerable: true, set,
      get: () => {
        let d: Uint8Array | null = null
        try { d = load() } catch (e) { this.stop = e as Error }   // cancelled: GMT sees a damaged file, then the run ends
        if (!d) return new Uint8Array(size)
        node.usedBytes = d.length
        set(d)
        return d
      },
    })
  }

  private fetch(url: string, head: boolean) {
    const m = /^https?:\/\/[\w.-]*generic-mapping-tools\.org\/(.*)$/.exec(url)
    let r: { status: number; size: number; data?: Uint8Array }
    try { r = this.page.server(m ? m[1] : url, head) } catch (e) { this.stop = e as Error; return null }
    if (!head && (r.status === 0 || r.status >= 400)) {
      for (const h of m ? serverHint(m[1], r.status) : [`${url} could not be downloaded: ${r.status ? `the server answered ${r.status}` : 'web pages may only read from servers that allow it (CORS)'}. Download it yourself and drag it into the file explorer.`]) {
        if (!this.hints.has(h)) { this.hints.add(h); this.log({ stream: 'info', text: `[HINT]: ${h}`, line: this.line }) }
      }
    }
    return r.status ? r : null
  }

  // ---------------------------------------------------------------------------------------- files
  private exists(p: string): boolean { return this.FS.analyzePath(p).exists }
  private isDir(p: string): boolean { try { return this.FS.isDir(this.FS.stat(p).mode) } catch { return false } }
  private mkdirs(p: string) { try { this.FS.mkdirTree(p) } catch { /* exists */ } }
  private names(p: string): string[] { return (this.FS.readdir(p) as string[]).filter((n) => n !== '.' && n !== '..') }
  private rmTree(p: string, keepRoot = false) {
    if (!this.exists(p)) return
    if (!this.isDir(p)) { this.FS.unlink(p); return }
    const cwd = this.FS.cwd() as string
    if (cwd === p || cwd.startsWith(p + '/')) this.FS.chdir(keepRoot ? p : '/')
    for (const n of this.names(p)) this.rmTree(`${p}/${n}`)
    if (!keepRoot) this.FS.rmdir(p)
  }
  /** Path in the engine. Absolute names outside the engine's own folders start at the project root. */
  private at(n: string): string {
    const abs = n.startsWith('/') ? (/^\/(workspace|tmp|home|gmt-install|libs|dev)(\/|$)/.test(n) ? n : WORKSPACE + n) : `${this.FS.cwd()}/${n}`
    const out: string[] = []
    for (const s of abs.split('/')) { if (s === '..') out.pop(); else if (s && s !== '.') out.push(s) }
    return '/' + out.join('/')
  }

  private vfs: Vfs = {
    read: (n) => { const p = this.at(n); this.produce(p); return this.exists(p) && !this.isDir(p) ? (this.FS.readFile(p) as Uint8Array) : undefined },
    exists: (n) => { const p = this.at(n); this.produce(p); return this.exists(p) },
    write: (n, d, append) => {
      const p = this.at(n), FS = this.FS
      this.mkdirs(dirname(p))
      if (append && this.exists(p)) { const s = FS.open(p, 'a'); FS.write(s, d, 0, d.length); FS.close(s) } else FS.writeFile(p, d)
    },
    remove: (n) => { try { this.FS.unlink(this.at(n)) } catch { /* not there */ } },
    list: (n) => { const p = this.at(n); this.produce(p); return this.isDir(p) ? this.names(p) : undefined },
    isDir: (n) => this.isDir(this.at(n)),
    mkdir: (n) => { this.mkdirs(this.at(n)) },
    removeDir: (n) => { this.rmTree(this.at(n)) },
    chdir: (n) => { const p = this.at(n); if (!this.isDir(p)) return false; this.FS.chdir(p); return true },
    cwd: () => this.FS.cwd(),
  }

  // ---------------------------------------------------------------------------------------- programs GMT starts
  private shellRuntime: ShellRuntime = {
    vfs: this.vfs,
    log: (stream, text, line) => this.log({ stream, text, line: this.nested ? this.line : line }),
    gmt: (module, args, stdin, line, opts) => this.gmt(module, args, stdin, line, opts),
    external: (name, args, stdin, line, opts) => this.external(name, args, stdin, line, opts),
  }

  private external(name: string, args: string[], stdin: Uint8Array | null, line: number, opts: RunOptions): Result | null {
    const say = (t: string) => { for (const l of t.replace(/\n$/, '').split('\n')) if (opts.stderr) opts.stderr(l); else this.log({ stream: 'stderr', text: l, line: this.nested ? this.line : line }) }
    if (!this.nested) for (const a of args) this.produceNamed(a)
    if (name === 'ogr2ogr' || name === 'gdal_translate') {
      const f = this.push(null, say)
      try { return { status: this.engine.ccall('webgmt_gdal', 'number', ['string'], [[name, ...args].map(quote).join(' ')]), stdout: join(f.out) } } finally { this.pop(f) }
    }
    try {
      const r = runProgram(this.host, name, args, stdin)
      if (r?.stderr) say(r.stderr)
      return r && r.result
    } catch (e) {
      if (e instanceof EngineDead) throw e
      say(`[ERROR]: ${formatError(e)}`)
      return { status: 1, stdout: new Uint8Array() }
    }
  }

  private sub(cmd: string): number {
    const FS = this.FS, cwd = FS.cwd(), env = { ...this.env }
    this.nested++
    try {
      return runShell(cmd, this.shellRuntime, { env, onStdout: (b) => { this.top()?.out.push(b.slice()) } }).status
    } catch (e) {
      if (e instanceof EngineDead) throw e
      this.log({ stream: 'stderr', text: `[ERROR]: ${formatError(e)}`, line: this.line })
      return 1
    } finally {
      this.nested--
      if (this.exists(cwd)) FS.chdir(cwd)
      if (!this.dead) this.setEnv(env)
    }
  }

  private system(cmd: string): number {
    if (/^\s*(ogr2ogr|gdal_translate)\s/.test(cmd)) return this.host.gsIdle ? 0 : 127   // done by the engine
    const frame = /^(?:bash|sh) \S*movie_(\w+)\.sh (\d+)/.exec(cmd) ?? /^(?:bash|sh) \S*(batch)\w*\.sh (\d+)/.exec(cmd)
    if (frame && performance.now() - this.lastFrameNote > 1000) {
      this.lastFrameNote = performance.now()
      this.log({ stream: 'info', text: `${frame[1] === 'batch' ? 'batch: job' : 'movie: frame'} ${frame[2]}`, line: this.line })
    }
    return this.sub(cmd)
  }

  private popen(cmd: string): string | null {
    const f = this.push(null, () => {})
    try { const st = this.sub(cmd); return st === 127 ? null : toText(join(f.out)) } finally { this.pop(f) }
  }

  // ---------------------------------------------------------------------------------------- calling GMT
  private push(stdin: Uint8Array | null, err: (l: string) => void): Frame { const f: Frame = { stdin, pos: 0, out: [], err, partial: '' }; this.frames.push(f); return f }
  private pop(f: Frame) { if (f.partial) f.err(f.partial); f.partial = ''; const i = this.frames.lastIndexOf(f); if (i >= 0) this.frames.length = i }

  private setEnv(env: Record<string, string>) {
    const want = { ...BASE_ENV, ...env }
    for (const k of Object.keys(this.env)) if (!(k in want)) this.engine.ccall('webgmt_unsetenv', 'number', ['string'], [k])
    for (const [k, v] of Object.entries(want)) if (this.env[k] !== v) this.engine.ccall('webgmt_setenv', 'number', ['string', 'string'], [k, v])
    this.env = want
  }

  /** One module, straight into the engine. */
  private call(module: string, args: string[]): number {
    const e = this.engine
    const alloc = (s: string) => { const n = e.lengthBytesUTF8(s) + 1, p = e._malloc(n); e.stringToUTF8(s, p, n); return p }
    const argv = e._malloc(4 * Math.max(1, args.length)), ptrs = args.map(alloc), mod = alloc(module)
    ptrs.forEach((p, i) => e.setValue(argv + 4 * i, p, 'i32'))
    try {
      return e._execute_gmt_command(mod, args.length, argv)
    } catch (err) {
      // GMT called exit(): the engine goes on
      if ((err as Error)?.name === 'ExitStatus') return (err as { status: number }).status
      this.dead = true
      throw err instanceof EngineDead ? err : new EngineDead(`GMT crashed in ${module}: ${formatError(err)}`)
    } finally {
      if (!this.dead) { ptrs.forEach((p) => e._free(p)); e._free(mod); e._free(argv) }
    }
  }

  private gmt(module: string, args: string[], stdin: Uint8Array | null, line: number, opts?: RunOptions): Result {
    if (this.dead) throw new EngineDead('GMT is not running any more')
    this.setEnv(opts?.env ?? {})
    const top = this.nested === 0
    if (top) {
      this.line = line
      for (const a of args) this.produceNamed(a)
      this.log({ stream: 'info', text: `$ gmt ${module} ${args.join(' ')}`, line })
    }
    const say = (l: string) => { if (opts?.stderr) opts.stderr(l); else this.log({ stream: 'stderr', text: l, line: this.line }) }
    const oneliner = top && module !== 'begin' && module !== 'figure' ? args.findIndex((a) => a.startsWith('-') && a.slice(1).split(',').every((f) => FORMATS.test(f))) : -1
    const start = performance.now()
    const f = this.push(stdin, say)
    let status: number
    try {
      status = top && (module === 'end' || oneliner >= 0) ? this.draw(module, args, stdin, f, args[oneliner + 1]) : this.call(module, args)
    } finally { this.pop(f) }
    if (this.stop) {
      if (!top) return { status: 1, stdout: new Uint8Array() }   // the command around this one ends the run
      const e = this.stop
      this.stop = null
      throw e
    }
    const ms = performance.now() - start
    if (top && ms > 1000) this.log({ stream: 'info', text: `(gmt ${module} took ${(ms / 1000).toFixed(1)} s)`, line })
    if (status !== 0) say(`[ERROR]: ${module} exited with status ${status}${status === 45 ? ' (unknown GMT module)' : ''}`)
    return { status, stdout: join(f.out), unread: f.pos === 0 }
  }

  /** `gmt end` (or a one-line command such as `gmt coast ... -png map`). The page shows the figures from their
   *  PostScript, so the image files the script asked for are only made when a later command wants to read them. */
  private draw(module: string, args: string[], stdin: Uint8Array | null, f: Frame, name?: string): number {
    const FS = this.FS, dir = FS.cwd() as string
    const session = `${SESSIONS}/gmt_session.${this.env.GMT_SESSION_NAME}`
    const text = (n: string) => (this.exists(`${session}/${n}`) ? toText(FS.readFile(`${session}/${n}`)).split('\n').filter(Boolean) : [])
    // gmt.session: "name formats"; gmt.figures: "number<tab>name<tab>formats<tab>options"
    const names = new Map<number, string>(), formats = new Map<number, string[]>()
    if (module === 'end') {
      const [n = 'figure', fmt = 'pdf'] = (text('gmt.session')[0] ?? '').split(/[\t ]+/)
      names.set(0, n === 'gmtsession' ? 'figure' : n); formats.set(0, fmt.split(','))
      for (const l of text('gmt.figures')) { const c = l.split('\t'); names.set(+c[0], c[1]); formats.set(+c[0], (c[2] || 'pdf').split(',')) }
    } else { names.set(0, name ?? 'figure'); formats.set(0, (args.find((a) => FORMATS.test(a.slice(1).split(',')[0])) ?? '-ps').slice(1).split(',')) }

    const saved = module === 'end' && this.exists(session) ? this.names(session).filter((n) => !this.isDir(`${session}/${n}`)).map((n) => [n, FS.readFile(`${session}/${n}`) as Uint8Array] as const) : []
    const env = this.env, products: string[] = []
    const files = (n: number) => (formats.get(n) ?? []).map((x) => x.replace(/\+.*$/, '')).map((x) => `${names.get(n)}.${x === 'PNG' ? 'png' : x}`)

    const caught = (this.caught = new Map<number, Uint8Array>())
    const err = f.err
    this.host.gsIdle = true
    f.err = (l) => { if (!IDLE_NOISE.test(l)) err(l) }
    let status: number
    try { status = this.call(module, args) } finally { this.host.gsIdle = false; this.caught = null; f.err = err }
    if (this.exists(session) && module === 'end') this.rmTree(session)

    for (const [n, ps] of [...caught].sort((a, b) => a[0] - b[0])) {
      const title = names.get(n) ?? 'figure'
      if (title !== '-') this.figures.push({ name: title, ps: finished(ps) })
      for (const p of files(n)) { products.push(p); if (p.endsWith('.ps')) this.vfs.remove(p) }   // GMT writes .ps files itself
    }
    if (caught.size) {
      this.pending.push({
        products, dir,
        make: () => {
          const cwd = FS.cwd(), active = this.exists(session) ? `${session}.waiting` : null
          if (active) FS.rename(session, active)
          FS.chdir(dir)
          if (saved.length) { this.mkdirs(session); for (const [n, d] of saved) FS.writeFile(`${session}/${n}`, d) }
          const keep = this.env, g = this.push(stdin, (l) => this.log({ stream: 'stderr', text: l, line: this.line }))
          this.nested++
          try { this.setEnv(env); this.call(module, args.filter((a) => a !== 'show')) } finally {
            this.nested--
            this.pop(g)
            if (!this.dead) this.setEnv(keep)
            this.rmTree(session)
            if (active) FS.rename(active, session)
            FS.chdir(cwd)
          }
        },
      })
    }
    return status
  }

  /** Makes the image files of an earlier figure when `path` is one of them, or the folder they belong in. */
  private produce(path: string) {
    if (!this.pending.length || this.nested || this.dead) return
    const hit = this.pending.filter((p) => path === p.dir || p.products.some((n) => (n.startsWith('/') ? n : `${p.dir}/${n}`) === path))
    if (!hit.length) return
    this.pending = this.pending.filter((p) => !hit.includes(p))
    for (const p of hit) p.make()
  }
  /** The same for a command argument that may contain the file name (`map.png+w3c`, `-Imap.png`). */
  private produceNamed(arg: string) {
    for (const p of this.pending) for (const n of p.products) if (arg.includes(basename(n))) { this.produce(n.startsWith('/') ? n : `${p.dir}/${n}`); return }
  }

  // ---------------------------------------------------------------------------------------- running a script
  run(req: { script: string; cwd: string; files: WorkerFile[] }, log: (e: LogEntry) => void): Outcome {
    const FS = this.FS
    // GMT guesses the paper orientation of wide figures and says so; WebGMT has no paper, the figure is cropped
    const paper = /PS_MEDIA|PS_PAGE_ORIENTATION/.test(req.script)
    this.log = (e) => { if (paper || !PAPER_GUESS.test(e.text)) log(e) }
    this.figures = []; this.pending = []; this.frames = []; this.nested = 0; this.stop = null; this.line = undefined
    this.hints.clear()
    FS.chdir('/')
    for (const d of [WORKSPACE, SESSIONS, '/tmp', `${HOME}/x2sys`]) this.rmTree(d, true)
    const before = new Map<string, Uint8Array>()
    for (const f of req.files) {
      const p = `${WORKSPACE}/${f.name}`, d = new Uint8Array(f.data)
      this.mkdirs(dirname(p))
      FS.writeFile(p, d)
      before.set(p, d)
    }
    const cwd = req.cwd ? `${WORKSPACE}/${req.cwd}` : WORKSPACE
    this.mkdirs(cwd)
    FS.chdir(cwd)

    let ok = false
    try {
      ok = runShell(req.script, this.shellRuntime, { env: { ...BASE_ENV } }).ok
    } catch (e) {
      if ((e as Error).name === 'DownloadCancelled') throw e
      this.log({ stream: 'stderr', text: `[ERROR]: ${formatError(e)}` })
    }
    if (this.dead) return { ok: false, figures: this.figures, outputs: [], dead: true }

    const outputs = this.changed(before)
    // Animations are shown as well as saved. Without `gmt begin ... gmt end` (classic mode) the PostScript files are
    // the figures, and without those the images the script made.
    for (const o of outputs) if (/\.(mp4|webm|gif)$/i.test(o.name)) this.figures.push(media(o))
    if (!this.figures.length) {
      const here = (re: RegExp) => outputs.filter((o) => re.test(o.name) && dirname(o.name) === req.cwd)
      for (const o of here(/\.ps$/i)) this.figures.push({ name: basename(o.name), ps: o.data.slice(0) })
      if (!this.figures.length) for (const o of here(/\.(png|jpe?g|svg)$/i)) this.figures.push(media(o))
    }
    return { ok, figures: this.figures, outputs, dead: false }
  }

  private changed(before: Map<string, Uint8Array>): { name: string; data: ArrayBuffer }[] {
    const out: { name: string; data: ArrayBuffer }[] = []
    let skipped = 0
    const walk = (dir: string) => {
      for (const n of this.names(dir)) {
        const p = `${dir}/${n}`
        if (this.isDir(p)) { walk(p); continue }
        if (n === 'gmt.history') continue   // GMT's memory of the last -R and -J
        const d = this.FS.readFile(p) as Uint8Array, old = before.get(p)
        if (old && old.length === d.length && old.every((v, i) => v === d[i])) continue
        if (out.length >= MAX_OUTPUTS) { skipped++; continue }
        out.push({ name: p.slice(WORKSPACE.length + 1), data: d.slice().buffer as ArrayBuffer })
      }
    }
    walk(WORKSPACE)
    if (skipped) this.log({ stream: 'info', text: `[NOTE]: the script made more than ${MAX_OUTPUTS} files; ${skipped} of them were not saved to the project` })
    return out
  }
}

const media = (o: { name: string; data: ArrayBuffer }): Figure => ({ name: basename(o.name), media: { mime: MIME[o.name.replace(/^.*\./, '').toLowerCase()] ?? 'application/octet-stream', data: o.data.slice(0) } })

function join(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let o = 0
  for (const c of chunks) { out.set(c, o); o += c.length }
  return out
}

/** GMT adds the end of the file (showpage ...) when it converts a figure; add it for the .ps export. */
function finished(ps: Uint8Array): ArrayBuffer {
  const tail = toText(ps.slice(-400))
  if (/%%EOF|showpage/.test(tail)) return ps.slice().buffer as ArrayBuffer
  const end = new TextEncoder().encode('grestore\nPSL_movie_label_completion /PSL_movie_label_completion {} def\nPSL_movie_prog_indicator_completion /PSL_movie_prog_indicator_completion {} def\n%PSL_Begin_Trailer\n%%PageTrailer\nU\nshowpage\n\n%%Trailer\n\nend\n%%EOF\n')
  const out = new Uint8Array(ps.length + end.length)
  out.set(ps); out.set(end, ps.length)
  return out.buffer as ArrayBuffer
}
