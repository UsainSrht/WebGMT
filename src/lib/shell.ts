/** A bash-like interpreter for GMT scripts.
 *
 *  The language: variables, arrays, quoting, ${name%pattern} and friends, $(...), $((...)), pipelines, && || !, redirects
 *  and heredocs, if/for/while/until/case, functions, subshells, `source`, `bash script args`, globbing, set -e.
 *  The programs (cat, awk, sed, sort, cut, ...) are in shellCommands.ts; `gmt` and a few others go to the runtime.
 *  Differences from bash: `cmd &` runs in the foreground, the stages of a pipeline run one after the other, and there
 *  are no signals or job control. */

import { evalArith } from './shellArith'
import { COMMANDS } from './shellCommands'
import { parseQuoted, ShellReader, ShellSyntaxError, type AndOr, type Assign, type Command, type List, type Part, type Pipeline, type Redir, type Word } from './shellParser'

/** The files a script sees. Names are as typed in the script: relative ones are relative to the current folder. */
export interface Vfs {
  read(name: string): Uint8Array | undefined
  /** Like read() !== undefined, without loading the file. */
  exists?(name: string): boolean
  write(name: string, data: Uint8Array, append?: boolean): void
  remove(name: string): void
  /** The rest is optional; without it there are only plain files (used by the tests). */
  list?(dir: string): string[] | undefined
  isDir?(name: string): boolean
  mkdir?(name: string): void
  /** Removes a folder and everything in it. */
  removeDir?(name: string): void
  /** Changes the current folder; false when there is no such folder. */
  chdir?(name: string): boolean
  cwd?(): string
}

export interface RunOptions {
  /** exported variables */
  env: Record<string, string>
  /** set when the script redirects stderr; otherwise messages go to the log */
  stderr?: (text: string) => void
}
export interface Result {
  status: number
  stdout: Uint8Array
  /** the program did not read its standard input: it is still there for the next command (`while read ...` loops) */
  unread?: boolean
}

export interface ShellRuntime {
  vfs: Vfs
  /** Run one GMT module. stdin is null when the command has no piped/redirected input. */
  gmt(module: string, args: string[], stdin: Uint8Array | null, line: number, opts?: RunOptions): Result
  /** Run a program the shell does not know (ffmpeg, gs, ...); null when there is no such program. */
  external?(name: string, args: string[], stdin: Uint8Array | null, line: number, opts: RunOptions): Result | null
  log(stream: 'stdout' | 'stderr' | 'info', text: string, line?: number): void
  now?: () => Date
}

export interface ShellOptions { args?: string[]; name?: string; env?: Record<string, string>
  /** receives standard output as it is; without it the text goes to the log line by line */
  onStdout?: (b: Uint8Array) => void }

const enc = new TextEncoder()
const utf8 = new TextDecoder('utf-8', { fatal: true })
const latin1 = new TextDecoder('latin1')
/** Bytes that are not UTF-8 (GMT's Latin-1 PostScript, binary tables) become one character per byte, see toBytes. */
export function toText(b: Uint8Array): string {
  try { return utf8.decode(b) } catch { return Array.from({ length: Math.ceil(b.length / 8192) }, (_, i) => String.fromCharCode(...b.subarray(i * 8192, (i + 1) * 8192))).join('') || latin1.decode(b) }
}
export function toBytes(s: string, like?: Uint8Array | null): Uint8Array {
  if (like && !isUtf8(like)) return Uint8Array.from(s, (c) => c.charCodeAt(0) & 255)
  return enc.encode(s)
}
const isUtf8 = (b: Uint8Array) => { try { utf8.decode(b); return true } catch { return false } }
export function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let p = 0
  for (const c of chunks) { out.set(c, p); p += c.length }
  return out
}

// ------------------------------------------------------------------------------------------ input and output
/** A stream of input shared by the commands of a loop body: `while read x; do ...; done < file`. */
export class Input {
  private pos = 0
  constructor(private data: Uint8Array) {}
  /** What is left, without reading it. */
  peek(): Uint8Array { return this.data.subarray(this.pos) }
  rest(): Uint8Array { const r = this.peek(); this.pos = this.data.length; return r }
  /** One line without its newline; null at the end. */
  line(delim = 10): { bytes: Uint8Array; complete: boolean } | null {
    if (this.pos >= this.data.length) return null
    const e = this.data.indexOf(delim, this.pos)
    const bytes = this.data.subarray(this.pos, e < 0 ? this.data.length : e)
    this.pos = e < 0 ? this.data.length : e + 1
    return { bytes, complete: e >= 0 }
  }
}
export interface Sink { write(b: Uint8Array): void }
class Capture implements Sink { chunks: Uint8Array[] = []; write(b: Uint8Array) { if (b.length) this.chunks.push(b) } bytes() { return this.chunks.length ? concat(this.chunks) : new Uint8Array() } }

export interface IO { stdin: Input | null; stdout: Sink; stderr: Sink | null }

type Value = string | Map<string, string>
interface Vars { vars: Map<string, Value>; exported: Set<string>; assoc: Set<string> }

class ExitScript extends Error { constructor(public status: number) { super('exit') } }
class Return extends Error { constructor(public status: number) { super('return') } }
class Loop extends Error { constructor(public kind: 'break' | 'continue', public n: number) { super(kind) } }

const MAX_LOOPS = 1_000_000

export function runShell(src: string, rt: ShellRuntime, opts: ShellOptions = {}): { ok: boolean; status: number } {
  const sh = new Shell(rt, opts)
  const lines = new LineSink((l) => rt.log('stdout', l, sh.line))
  const status = sh.runScript(src, { stdin: null, stdout: opts.onStdout ? { write: opts.onStdout } : lines, stderr: null })
  lines.flush()
  return { ok: sh.ok, status }
}

class LineSink implements Sink {
  private buf: Uint8Array[] = []
  constructor(private line: (l: string) => void) {}
  write(b: Uint8Array) {
    const e = b.lastIndexOf(10)
    if (e < 0) { this.buf.push(b.slice()); return }
    const text = toText(concat([...this.buf, b.subarray(0, e)]))
    this.buf = e + 1 < b.length ? [b.slice(e + 1)] : []
    for (const l of text.split('\n')) this.line(l)
  }
  flush() { if (this.buf.length) { this.line(toText(concat(this.buf))); this.buf = [] } }
}

let nextPid = 42

export class Shell {
  ok = true
  line = 1
  status = 0
  private state: Vars = { vars: new Map(), exported: new Set(), assoc: new Set() }
  functions = new Map<string, Command>()
  params: string[] = []
  private name = 'script'
  private locals: Map<string, Value | undefined>[] = []
  private opt = { e: false, u: false, f: false, pipefail: false, nullglob: false }
  /** > 0 while the status of a command is being tested (if, &&, !): then set -e and "the script failed" do not apply */
  private testing = 0
  private traps = new Map<string, string>()
  private pid = nextPid++
  private started: number
  private depth = 0

  constructor(public rt: ShellRuntime, opts: ShellOptions = {}) {
    this.started = this.now().getTime()
    this.name = opts.name ?? 'script'
    this.params = opts.args ?? []
    for (const [k, v] of Object.entries({ HOME: '/home/web_user', USER: 'webgmt', SHELL: '/bin/bash', PATH: '/usr/bin', LANG: 'en_US.UTF-8', TMPDIR: '/tmp', ...opts.env })) { this.state.vars.set(k, v); this.state.exported.add(k) }
    this.state.vars.set('IFS', ' \t\n')
  }

  now(): Date { return (this.rt.now ?? (() => new Date()))() }
  get vfs() { return this.rt.vfs }

  // ---------------------------------------------------------------------------------------- running scripts
  runScript(src: string, io: IO): number {
    try { this.runSource(src, io) } catch (e) {
      if (e instanceof ExitScript) this.status = e.status
      else if (e instanceof Return) this.status = e.status
      else if (!(e instanceof Loop)) throw e
    }
    const trap = this.traps.get('EXIT') ?? this.traps.get('0')
    if (trap) { this.traps.clear(); const st = this.status; try { this.runSource(trap, io) } catch (e) { if (!(e instanceof ExitScript)) throw e } this.status = st }
    return this.status
  }

  /** Runs a piece of script in this shell (the main script, `source`, `eval`, a trap). */
  runSource(src: string, io: IO, line = 1): void {
    if (/^#!.*\b(python|perl|csh|tcsh|ruby)/.test(src)) { this.fail(`only bash scripts can run here (this one starts with "${src.split('\n')[0]}")`, io, 1); this.status = 126; return }
    const reader = new ShellReader(src, line)
    for (;;) {
      let list: List | null
      try { list = reader.next() } catch (e) {
        if (!(e instanceof ShellSyntaxError)) throw e
        this.fail(`line ${e.line}: ${e.message}`, io, e.line)
        this.status = 2
        return
      }
      if (!list) return
      this.list(list, io)
    }
  }

  /** A message on stderr that also marks the script as failed. */
  fail(text: string, io: IO, line = this.line) { this.complain(text, io, line); if (!this.testing) this.ok = false }
  complain(text: string, io: IO, line = this.line) {
    if (io.stderr) io.stderr.write(enc.encode(text + '\n'))
    else this.rt.log('stderr', text, line)
  }

  list(list: List, io: IO): void { for (const a of list) this.andOr(a, io) }

  private andOr(chain: AndOr, io: IO): void {
    for (let i = 0; i < chain.length; i++) {
      const { op, pipe } = chain[i]
      if (op === '&&' && this.status !== 0) continue
      if (op === '||' && this.status === 0) continue
      const last = i === chain.length - 1
      if (!last) this.testing++
      try { this.pipeline(pipe, io) } finally { if (!last) this.testing-- }
      if (last && this.opt.e && !this.testing && !pipe.negate && this.status !== 0) throw new ExitScript(this.status)
    }
  }

  private pipeline(p: Pipeline, io: IO): void {
    if (p.negate) this.testing++
    try {
      if (p.commands.length === 1) this.command(p.commands[0], io)
      else {
        let stdin = io.stdin
        const statuses: number[] = []
        for (let i = 0; i < p.commands.length; i++) {
          const last = i === p.commands.length - 1
          const out = last ? null : new Capture()
          this.subshell(() => this.command(p.commands[i], { stdin, stdout: out ?? io.stdout, stderr: io.stderr }))
          statuses.push(this.status)
          if (out) stdin = new Input(out.bytes())
        }
        this.state.vars.set('PIPESTATUS', new Map(statuses.map((s, i) => [String(i), String(s)])))
        if (this.opt.pipefail) this.status = statuses.reduce((a, s) => s || a, 0)
      }
    } finally { if (p.negate) this.testing-- }
    if (p.negate) this.status = this.status === 0 ? 1 : 0
  }

  /** Runs `body` with a copy of the variables, functions, options and folder; changes to them end with it. */
  subshell(body: () => void): void {
    const saved = { state: this.state, functions: this.functions, params: this.params, opt: this.opt, traps: this.traps, cwd: this.vfs.cwd?.() }
    this.state = { vars: new Map([...this.state.vars].map(([k, v]) => [k, typeof v === 'string' ? v : new Map(v)])), exported: new Set(this.state.exported), assoc: new Set(this.state.assoc) }
    this.functions = new Map(this.functions); this.opt = { ...this.opt }; this.traps = new Map()
    try { body() } catch (e) {
      if (e instanceof ExitScript) this.status = e.status
      else if (!(e instanceof Loop)) throw e
    } finally {
      Object.assign(this, { state: saved.state, functions: saved.functions, params: saved.params, opt: saved.opt, traps: saved.traps })
      if (saved.cwd !== undefined && this.vfs.cwd?.() !== saved.cwd) this.vfs.chdir?.(saved.cwd)
    }
  }

  /** `bash script args`, `./script`: a new shell that sees only the exported variables. */
  child(src: string, name: string, args: string[], io: IO): number {
    const c = new Shell(this.rt, { name, args, env: this.env() })
    const cwd = this.vfs.cwd?.()
    c.testing = this.testing
    this.status = c.runScript(src, io)
    if (cwd !== undefined && this.vfs.cwd?.() !== cwd) this.vfs.chdir?.(cwd)
    if (!c.ok) this.ok = false
    return this.status
  }

  // ---------------------------------------------------------------------------------------- commands
  private command(c: Command, io0: IO): void {
    this.line = c.line
    if (c.t === 'simple') return this.simple(c, io0)
    if (c.t === 'func') { this.functions.set(c.name, c.body); this.status = 0; return }
    const io = this.redirect(c.redirs, io0)
    if (!io) return
    switch (c.t) {
      case 'group': this.list(c.body, io); if (!c.body.length) this.status = 0; return
      case 'subshell': this.subshell(() => this.list(c.body, io)); return
      case 'if':
        for (const cl of c.clauses) {
          if (this.test(cl.cond, io)) { this.status = 0; return this.list(cl.body, io) }
        }
        this.status = 0
        if (c.otherwise) this.list(c.otherwise, io)
        return
      case 'loop': {
        let st = 0
        for (let n = 0; ; n++) {
          if (n > MAX_LOOPS) { this.fail(`loop stopped after ${MAX_LOOPS} rounds`, io, c.line); break }
          if ((this.test(c.cond, io)) === c.until) break
          this.status = 0
          if (this.body(c.body, io)) { st = this.status; break }
          st = this.status
        }
        this.status = st
        return
      }
      case 'for': {
        const items = c.items ? this.words(c.items, io) : [...this.params]
        this.status = 0
        for (const item of items) { this.set(c.name, item); if (this.body(c.body, io)) break }
        return
      }
      case 'cfor': {
        const ev = (w: Word) => { const t = this.one(w, io); return t.trim() ? this.arith(t) : 1 }
        ev(c.init)
        this.status = 0
        for (let n = 0; ev(c.cond); n++) {
          if (n > MAX_LOOPS) { this.fail(`loop stopped after ${MAX_LOOPS} rounds`, io, c.line); break }
          if (this.body(c.body, io)) break
          ev(c.step)
        }
        return
      }
      case 'case': {
        const subject = this.one(c.subject, io)
        this.status = 0
        for (const it of c.items) for (const p of it.patterns) if (globRegex(this.pattern(p, io)).test(subject)) return this.list(it.body, io)
        return
      }
      case 'arith': {
        try { this.status = this.arith(this.one(c.expr, io)) !== 0 ? 0 : 1 } catch (e) { this.fail(`((: ${(e as Error).message}`, io); this.status = 1 }
        return
      }
      case 'cond': this.status = (this.condition(c.words, io)) ? 0 : 1
    }
  }

  private test(cond: List, io: IO): boolean {
    this.testing++
    try { this.list(cond, io) } finally { this.testing-- }
    return this.status === 0
  }

  /** Runs a loop body; true when the loop must end. */
  private body(b: List, io: IO): boolean {
    try { this.list(b, io) } catch (e) {
      if (!(e instanceof Loop)) throw e
      if (e.n > 1) { e.n--; throw e }
      return e.kind === 'break'
    }
    return false
  }

  /** Applies redirections; null (with status 1) when an input file is missing. */
  private redirect(redirs: Redir[], io0: IO): IO | null {
    if (!redirs.length) return io0
    const io = { ...io0 }
    const extra = new Map<number, Sink | null>()
    for (const r of redirs) {
      if (r.op === '<<') { io.stdin = new Input(enc.encode(this.one(r.heredoc!.body, io))); continue }
      const target = (this.words([r.target], io, true)).join(' ')
      if (r.op === '<<<') io.stdin = new Input(enc.encode(target + '\n'))
      else if (r.op === '<') {
        const d = target === '/dev/null' ? new Uint8Array() : this.vfs.read(target)
        if (!d) { this.complain(`${target}: No such file or directory`, io); this.status = 1; if (!this.testing) this.ok = false; return null }
        io.stdin = new Input(d)
      } else {
        let sink: Sink | null
        if (r.op === '>&') {
          if (target === '1') sink = io.stdout
          else if (target === '2') sink = io.stderr ?? { write: (b) => this.logErr(b) }
          else if (target === '-') sink = NOWHERE
          else sink = extra.get(+target) ?? NOWHERE
        } else sink = this.fileSink(target, r.op === '>>')
        if (r.fd === 1) io.stdout = sink!
        else if (r.fd === 2) io.stderr = sink
        else extra.set(r.fd, sink)
      }
    }
    return io
  }
  private logErr(b: Uint8Array) { for (const l of toText(b).replace(/\n$/, '').split('\n')) this.rt.log('stderr', l, this.line) }

  fileSink(name: string, append: boolean): Sink {
    if (name === '/dev/null') return NOWHERE
    if (name === '/dev/stderr') return { write: (b) => this.logErr(b) }
    const vfs = this.vfs
    if (!append || !vfs.read(name)) vfs.write(name, new Uint8Array())
    let first = !append
    return { write: (b) => { vfs.write(name, b, !first); first = false } }
  }

  private simple(c: Extract<Command, { t: 'simple' }>, io0: IO): void {
    const before = this.status
    this.lastSub = -1
    const argv = this.words(c.words, io0)
    if (!argv.length) {
      const io = this.redirect(c.redirs, io0)
      if (!io) return
      for (const a of c.assigns) this.assign(a, io)
      this.status = this.lastSub >= 0 ? this.lastSub : 0
      return
    }
    // NAME=value cmd: for this command only (NAME=(...) after declare stays)
    const own = /^(declare|typeset|local|export|readonly)$/.test(argv[0])
    const saved: [string, Value | undefined, boolean][] = []
    if (own) { /* handled below: the builtin first declares the name */ }
    else for (const a of c.assigns) {
      saved.push([a.name, this.state.vars.get(a.name), this.state.exported.has(a.name)])
      this.assign(a, io0); this.state.exported.add(a.name)
    }
    const io = this.redirect(c.redirs, io0)
    if (!io) return
    this.line = c.line
    this.status = before
    try {
      this.status = this.run(argv[0], argv.slice(1), io)
      if (own) for (const a of c.assigns) this.assign(a, io)
    } finally {
      for (const [n, v, ex] of saved) { if (v === undefined) this.state.vars.delete(n); else this.state.vars.set(n, v); if (!ex) this.state.exported.delete(n) }
    }
  }
  private lastSub = -1

  /** Runs a command by name: function, builtin, `gmt`, a program from shellCommands.ts, a script file, or the runtime. */
  run(cmd: string, args: string[], io: IO): number {
    const line = this.line
    const fn = this.functions.get(cmd)
    if (fn) {
      if (++this.depth > 200) { this.depth = 0; throw new Error(`${cmd}: too many nested function calls`) }
      const params = this.params
      this.params = args
      this.locals.push(new Map())
      try { this.command(fn, io); return this.status } catch (e) { if (e instanceof Return) return e.status; throw e } finally {
        this.depth--
        this.params = params
        for (const [k, v] of this.locals.pop()!) if (v === undefined) this.state.vars.delete(k); else this.state.vars.set(k, v)
      }
    }
    const b = this.builtin(cmd, args, io)
    if (b !== null) return b
    if (cmd === 'gmt') return this.gmt(args, io, line)
    const program = COMMANDS[cmd] ?? COMMANDS[cmd.replace(/^.*\/(?=[^/]+$)/, '')]
    if (program && (!cmd.includes('/') || /^\/(usr\/)?(local\/)?s?bin\//.test(cmd))) {
      const input = io.stdin
      let read: Uint8Array | null = null
      const stdin = () => (read ??= input ? input.rest() : new Uint8Array())
      let out: string[] = []
      const flush = () => { if (out.length) { io.stdout.write(toBytes(out.join(''), read)); out = [] } }
      const st = program({
        args, sh: this, io, vfs: this.vfs, hasStdin: !!input, line,
        stdin, text: () => toText(stdin()),
        out: (s) => { out.push(s) }, bytes: (d) => { flush(); io.stdout.write(d) },
        err: (s) => this.complain(`${cmd}: ${s}`, io, line),
        fatal: (s) => { this.fail(`${cmd}: ${s}`, io, line); return 2 },
      })
      flush()
      return st
    }
    if (cmd.includes('/')) {
      const f = this.vfs.read(cmd)
      if (f) return this.child(toText(f), cmd, args, io)
    }
    const ext = this.rt.external?.(cmd, args, io.stdin ? io.stdin.peek() : null, line, this.runOptions(io))
    if (ext) { if (!ext.unread) io.stdin?.rest(); io.stdout.write(ext.stdout); if (ext.status && !this.testing) this.ok = false; return ext.status }
    this.fail(`${cmd}: command not found`, io, line)
    return 127
  }

  runOptions(io: IO): RunOptions { return { env: this.env(), stderr: io.stderr ? (t) => io.stderr!.write(enc.encode(t + '\n')) : undefined } }

  private gmt(args: string[], io: IO, line: number): number {
    const say = (s: string) => { io.stdout.write(enc.encode(s + '\n')); return 0 }
    if (args.length === 0) return 0
    switch (args[0]) {
      case '--version': return say('6.6.0')
      case '--show-sharedir': return say('/gmt-install/share')
      case '--show-datadir': case '--show-userdir': return say('/home/web_user/.gmt')
      case '--show-bindir': return say('/usr/bin')
      case '--show-cores': return say('1')
      case '--show-plugindir': return say('/gmt-install/lib')
      case '--show-library': return say('/gmt-install/lib/libgmt.so')
      case '--show-citation': return say('https://doi.org/10.1029/2019GC008515')
      case '--show-doi': return say('https://doi.org/10.5281/zenodo.3407865')
      case '--show-dataserver': return say('https://oceania.generic-mapping-tools.org')
    }
    const r = this.rt.gmt(args[0], args.slice(1), io.stdin ? io.stdin.peek() : null, line, this.runOptions(io))
    if (!r.unread) io.stdin?.rest()
    if (r.stdout.length) io.stdout.write(r.stdout)
    if (r.status !== 0 && !this.testing) this.ok = false   // only GMT failures (not e.g. grep's "no match") fail the script
    return r.status
  }

  // ---------------------------------------------------------------------------------------- builtins
  private builtin(cmd: string, args: string[], io: IO): number | null {
    switch (cmd) {
      case ':': case 'true': return 0
      case 'false': return 1
      case 'wait': case 'ulimit': case 'umask': case 'hash': case 'disown': case 'bg': case 'fg': case 'jobs': case 'sync': return 0
      case 'exit': throw new ExitScript(args.length ? (+args[0] || 0) & 255 : this.status)
      case 'return': throw new Return(args.length ? (+args[0] || 0) & 255 : this.status)
      case 'break': case 'continue': throw new Loop(cmd, Math.max(1, +(args[0] ?? 1) || 1))
      case 'shift': { const n = +(args[0] ?? 1); if (n > this.params.length) return 1; this.params = this.params.slice(n); return 0 }
      case 'cd': case 'pushd': {
        const dir = args.filter((a) => a !== '-L' && a !== '-P' && a !== '--')[0] ?? this.get('HOME')
        const to = dir === '-' ? this.get('OLDPWD') : dir
        const old = this.vfs.cwd?.() ?? ''
        if (this.vfs.chdir) { if (!this.vfs.chdir(to)) { this.fail(`cd: ${to}: No such file or directory`, io); return 1 } }
        else return 0
        this.set('OLDPWD', old)
        if (cmd === 'pushd') this.dirs.push(old)
        return 0
      }
      case 'popd': { const d = this.dirs.pop(); return d !== undefined && this.vfs.chdir?.(d) ? 0 : 1 }
      case 'export': case 'readonly': case 'declare': case 'typeset': case 'local': {
        const flags = args.filter((a) => /^[-+]\w+$/.test(a)).join('')
        for (const a of args.filter((x) => !/^[-+]\w+$/.test(x))) {
          const m = /^([A-Za-z_]\w*)(\+?)(?:=([\s\S]*))?$/.exec(a)
          if (!m) { this.fail(`${cmd}: \`${a}': not a valid identifier`, io); return 1 }
          if (cmd !== 'export' && cmd !== 'readonly' && this.locals.length && !flags.includes('g')) {
            const scope = this.locals[this.locals.length - 1]
            if (!scope.has(m[1])) { scope.set(m[1], this.state.vars.get(m[1])); if (m[3] === undefined) this.state.vars.delete(m[1]) }
          }
          if (flags.includes('A')) { this.state.assoc.add(m[1]); if (!(this.state.vars.get(m[1]) instanceof Map)) this.state.vars.set(m[1], new Map()) }
          if (flags.includes('a') && !(this.state.vars.get(m[1]) instanceof Map)) this.state.vars.set(m[1], new Map())
          if (m[3] !== undefined) this.set(m[1], (m[2] ? this.get(m[1]) : '') + (flags.includes('i') ? String(this.arith(m[3])) : m[3]))
          if (cmd === 'export' && flags.includes('n')) this.state.exported.delete(m[1])
          else if (cmd === 'export' || flags.includes('x')) this.state.exported.add(m[1])
        }
        return 0
      }
      case 'unset':
        for (const a of args) {
          if (a === '-f' || a === '-v') continue
          const m = /^(\w+)\[(.*)\]$/.exec(a)
          const v = m && this.state.vars.get(m[1])
          if (m && v instanceof Map) v.delete(this.key(m[1], m[2]))
          else { this.state.vars.delete(a); this.state.exported.delete(a); this.functions.delete(a) }
        }
        return 0
      case 'set': return this.setOptions(args, io)
      case 'shopt': { const on = args.includes('-s'); if (args.includes('nullglob')) this.opt.nullglob = on; return 0 }
      case 'trap': {
        if (args.length < 2) return 0
        for (const s of args.slice(1)) if (args[0] === '-' || args[0] === '') this.traps.delete(s); else this.traps.set(s, args[0])
        return 0
      }
      case 'eval': this.runSource(args.join(' '), io, this.line); return this.status
      case 'exec': if (!args.length) return 0; throw new ExitScript(this.run(args[0], args.slice(1), io))
      case 'command': case 'builtin': {
        if (args[0] === '-v' || args[0] === '-V') return this.which(args.slice(1), io, false)
        const [c, ...rest] = args.filter((a, i) => !(i === 0 && a === '-p'))
        if (!c) return 0
        const fn = this.functions.get(c)
        this.functions.delete(c)
        try { return this.run(c, rest, io) } finally { if (fn) this.functions.set(c, fn) }
      }
      case 'type': case 'which': return this.which(args.filter((a) => !a.startsWith('-')), io, cmd === 'type')
      case 'source': case '.': {
        const f = this.vfs.read(args[0] ?? '')
        if (!f) { this.fail(`${args[0] ?? 'source'}: No such file or directory`, io); return 1 }
        const params = this.params
        if (args.length > 1) this.params = args.slice(1)
        this.status = 0
        try { this.runSource(toText(f), io) } catch (e) { if (!(e instanceof Return)) throw e; this.status = e.status } finally { this.params = params }
        return this.status
      }
      case 'bash': case 'sh': case 'dash': case 'zsh': case 'ksh': {
        const a = [...args]
        while (a.length && /^-[a-z]+$/.test(a[0]) && !a[0].includes('c')) a.shift()
        if (a[0]?.startsWith('-') && a[0].includes('c')) return this.child(a[1] ?? '', a[2] ?? cmd, a.slice(3), io)
        if (!a.length) return io.stdin ? this.child(toText(io.stdin.rest()), cmd, [], io) : 0
        const f = this.vfs.read(a[0])
        if (!f) { this.fail(`${cmd}: ${a[0]}: No such file or directory`, io); return 127 }
        return this.child(toText(f), a[0], a.slice(1), io)
      }
      case 'let': { let v = 0; for (const a of args) v = this.arith(a); return v !== 0 ? 0 : 1 }
      case 'test': return (this.testArgs(args, io)) ? 0 : 1
      case '[':
        if (args[args.length - 1] !== ']') { this.fail("[: missing `]'", io); return 2 }
        return (this.testArgs(args.slice(0, -1), io)) ? 0 : 1
      case 'read': return this.read(args, io)
      case 'mapfile': case 'readarray': {
        const rest = args.filter((a) => !/^-t$/.test(a))
        const m = new Map<string, string>()
        const lines = toText(io.stdin?.rest() ?? new Uint8Array()).split('\n')
        if (lines[lines.length - 1] === '') lines.pop()
        lines.forEach((l, i) => m.set(String(i), args.includes('-t') ? l : l + '\n'))
        this.state.vars.set(rest[0] ?? 'MAPFILE', m)
        return 0
      }
      case 'getopts': return this.getopts(args)
      case 'pwd': io.stdout.write(enc.encode((this.vfs.cwd?.() ?? '/') + '\n')); return 0
      default: return null
    }
  }
  private dirs: string[] = []

  private setOptions(args: string[], io: IO): number {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '--') { this.params = args.slice(i + 1); return 0 }
      if (!/^[-+]/.test(a)) { this.params = args.slice(i); return 0 }
      const on = a[0] === '-'
      if (a.slice(1) === 'o') { const o = args[++i]; if (o === 'pipefail') this.opt.pipefail = on; else if (o === 'errexit') this.opt.e = on; else if (o === 'nounset') this.opt.u = on; continue }
      for (const f of a.slice(1)) {
        if (f === 'e') this.opt.e = on
        else if (f === 'u') this.opt.u = on
        else if (f === 'f') this.opt.f = on
        else if (f === 'o' && args[i + 1]) { const o = args[++i]; if (o === 'pipefail') this.opt.pipefail = on; else if (o === 'errexit') this.opt.e = on; else if (o === 'nounset') this.opt.u = on }
      }
    }
    void io
    return 0
  }

  private which(names: string[], io: IO, verbose: boolean): number {
    let st = 0
    for (const n of names) {
      const known = this.functions.has(n) ? 'function' : n === 'gmt' || COMMANDS[n] ? '/usr/bin/' + n : /^(cd|echo|export|read|set|test|\[|source|\.|eval|exec|exit|let|local|printf|pwd|return|shift|trap|true|false|unset|bash|sh)$/.test(n) ? n : null
      if (!known) st = 1
      else io.stdout.write(enc.encode((verbose ? `${n} is ${known}` : known === 'function' ? n : known) + '\n'))
    }
    return st
  }

  private read(args: string[], io: IO): number {
    let raw = false, array = '', delim = 10
    const names: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (/^-[a-z]*r[a-z]*$/.test(a)) raw = true
      if (/^-[a-z]*a$/.test(a)) array = args[++i] ?? ''
      else if (a === '-d') { const d = args[++i] ?? ''; delim = d ? d.charCodeAt(0) : 0 }
      else if (/^-[pntu]$/.test(a)) i++
      else if (!a.startsWith('-')) names.push(a)
    }
    const l = io.stdin?.line(delim)
    if (!l) { for (const n of names) this.set(n, ''); return 1 }
    let text = toText(l.bytes)
    if (!raw) {
      while (/(^|[^\\])(\\\\)*\\$/.test(text)) { const more = io.stdin!.line(delim); text = text.slice(0, -1) + (more ? toText(more.bytes) : ''); if (!more) break }
      text = text.replace(/\\(.)/g, '$1')
    }
    const ifs = this.get('IFS')
    if (array) {
      this.state.vars.set(array, new Map(splitIfs(text, ifs).map((v, i) => [String(i), v])))
    } else if (!names.length) this.set('REPLY', text)
    else {
      const ws = [...ifs].filter((c) => /\s/.test(c)).join(''), all = ifs.replace(/[\]\\^-]/g, '\\$&')
      let rest = ws ? text.replace(new RegExp(`^[${ws}]+|[${ws}]+$`, 'g'), '') : text
      names.forEach((n, i) => {
        if (i === names.length - 1 || !ifs) { this.set(n, rest); rest = ''; return }
        const m = new RegExp(ws ? `[${ws}]*[${all}][${ws}]*` : `[${all}]`).exec(rest)
        this.set(n, m ? rest.slice(0, m.index) : rest)
        rest = m ? rest.slice(m.index + m[0].length) : ''
      })
    }
    return l.complete ? 0 : 1
  }

  private getopts(args: string[]): number {
    const [spec = '', name = 'opt'] = args
    const list = args.length > 2 ? args.slice(2) : this.params
    let ind = +(this.get('OPTIND') || 1), sub = +(this.get('__optpos') || 1)
    const a = list[ind - 1]
    if (!a || !/^-./.test(a) || a === '--') { if (a === '--') this.set('OPTIND', String(ind + 1)); this.set(name, '?'); return 1 }
    const c = a[sub], i = spec.indexOf(c)
    const next = () => { ind++; sub = 1 }
    if (i < 0 || c === ':') { this.set(name, '?'); this.set('OPTARG', c); if (++sub >= a.length) next() }
    else if (spec[i + 1] === ':') {
      if (sub + 1 < a.length) this.set('OPTARG', a.slice(sub + 1))
      else { ind++; this.set('OPTARG', list[ind - 1] ?? '') }
      next(); this.set(name, c)
    } else { this.set(name, c); if (++sub >= a.length) next() }
    this.set('OPTIND', String(ind)); this.set('__optpos', String(sub))
    return 0
  }

  // ---------------------------------------------------------------------------------------- test, [ ], [[ ]]
  exists(f: string) { return this.vfs.isDir?.(f) === true || (this.vfs.exists ? this.vfs.exists(f) : this.vfs.read(f) !== undefined) }

  private unary(op: string, v: string): boolean {
    switch (op) {
      case '-n': return v !== ''
      case '-z': return v === ''
      case '-e': case '-a': return this.exists(v)
      case '-f': return !this.vfs.isDir?.(v) && this.exists(v)
      case '-r': case '-w': return this.exists(v)
      case '-x': return this.exists(v)
      case '-d': return this.vfs.isDir?.(v) === true
      case '-s': return (this.vfs.read(v)?.length ?? 0) > 0
      case '-v': return this.state.vars.has(v)
      case '-t': case '-h': case '-L': case '-p': case '-b': case '-c': return false
      default: throw new Error(`unknown test ${op}`)
    }
  }
  private binary(a: string, op: string, b: string): boolean {
    const n = (s: string) => { if (!/^\s*[-+]?\d+\s*$/.test(s)) throw new Error(`${s}: integer expression expected`); return parseInt(s, 10) }
    switch (op) {
      case '=': case '==': return a === b
      case '!=': return a !== b
      case '<': return a < b
      case '>': return a > b
      case '-eq': return n(a) === n(b)
      case '-ne': return n(a) !== n(b)
      case '-lt': return n(a) < n(b)
      case '-le': return n(a) <= n(b)
      case '-gt': return n(a) > n(b)
      case '-ge': return n(a) >= n(b)
      case '-nt': case '-ot': case '-ef': return false
      default: throw new Error(`${op}: binary operator expected`)
    }
  }

  private testArgs(args: string[], io: IO): boolean {
    let i = 0
    const or = (): boolean => { let v = and(); while (args[i] === '-o') { i++; const r = and(); v = v || r } return v }
    const and = (): boolean => { let v = not(); while (args[i] === '-a') { i++; const r = not(); v = v && r } return v }
    const not = (): boolean => (args[i] === '!' && args.length - i > 1 ? (i++, !not()) : prim())
    const prim = (): boolean => {
      const a = args[i]
      if (a === undefined) return false
      if (a === '(' && args.length - i > 2) { i++; const v = or(); i++; return v }
      const op = args[i + 1]
      if (op !== undefined && args[i + 2] !== undefined && /^(=|==|!=|<|>|-(eq|ne|lt|le|gt|ge|nt|ot|ef))$/.test(op)) { i += 3; return this.binary(a, op, args[i - 1]) }
      if (/^-[a-zA-Z]$/.test(a) && op !== undefined && !/^-[ao]$/.test(op)) { i += 2; return this.unary(a, op) }
      i++
      return a !== ''
    }
    try {
      const v = or()
      if (i < args.length) throw new Error('too many arguments')
      return v
    } catch (e) { this.complain(`[: ${(e as Error).message}`, io); this.status = 2; return false }
  }

  private condition(words: Word[], io: IO): boolean {
    let i = 0
    const raw = (w?: Word) => (w && w.length === 1 && w[0].k === 'lit' && !w[0].q ? w[0].v : null)
    const or = (): boolean => { let v = and(); while (raw(words[i]) === '||') { i++; const r = and(); v = v || r } return v }
    const and = (): boolean => { let v = not(); while (raw(words[i]) === '&&') { i++; const r = not(); v = v && r } return v }
    const not = (): boolean => { if (raw(words[i]) === '!') { i++; return !(not()) } return prim() }
    const prim = (): boolean => {
      const r = raw(words[i])
      if (r === '(') { i++; const v = or(); i++; return v }
      const op = raw(words[i + 1])
      if (op && /^(=|==|!=|=~|<|>|-(eq|ne|lt|le|gt|ge|nt|ot|ef))$/.test(op)) {
        const a = this.one(words[i], io), w = words[i + 2] ?? []
        i += 3
        if (op === '=~') {
          const re = (w.map((p) => { const t = this.one([p], io); return p.k === 'lit' && p.q ? t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : t })).join('')
          const m = new RegExp(posixClasses(re)).exec(a)
          this.state.vars.set('BASH_REMATCH', new Map((m ?? []).map((g, k) => [String(k), g ?? ''])))
          return !!m
        }
        if (op === '=' || op === '==' || op === '!=') return globRegex(this.pattern(w, io)).test(a) === (op !== '!=')
        const b = this.one(w, io)
        return op[0] === '-' && !/^-(nt|ot|ef)$/.test(op) ? this.binary(String(this.arith(a)), op, String(this.arith(b))) : this.binary(a, op, b)
      }
      if (r && /^-[a-zA-Z]$/.test(r) && words[i + 1]) { i += 2; return this.unary(r, this.one(words[i - 1], io)) }
      return (this.one(words[i++] ?? [], io)) !== ''
    }
    try { return or() } catch (e) { this.fail(`[[: ${(e as Error).message}`, io); return false }
  }

  // ---------------------------------------------------------------------------------------- variables
  get(name: string): string { const v = this.state.vars.get(name); return v === undefined ? '' : typeof v === 'string' ? v : v.get('0') ?? '' }
  set(name: string, value: string) { const v = this.state.vars.get(name); if (v instanceof Map) v.set('0', value); else this.state.vars.set(name, value) }
  env(): Record<string, string> { const e: Record<string, string> = {}; for (const n of this.state.exported) if (this.state.vars.has(n)) e[n] = this.get(n); return e }
  arith(expr: string): number {
    return evalArith(expr, {
      get: (n, idx) => { const v = this.state.vars.get(n); return idx !== undefined ? (v instanceof Map ? v.get(this.key(n, idx)) ?? '' : idx === '0' ? this.get(n) : '') : this.special(n) ?? this.get(n) },
      set: (n, v, idx) => { if (idx === undefined) this.set(n, String(v)); else this.array(n).set(this.key(n, idx), String(v)) },
    })
  }
  private array(name: string): Map<string, string> {
    let v = this.state.vars.get(name)
    if (!(v instanceof Map)) { v = new Map(typeof v === 'string' ? [['0', v]] : []); this.state.vars.set(name, v) }
    return v
  }
  /** Key of an element: the text itself for `declare -A` arrays, a number (negative: from the end) otherwise. */
  private key(name: string, idx: string): string {
    if (this.state.assoc.has(name)) return idx
    let n = this.arith(idx)
    if (n < 0) { const v = this.state.vars.get(name); n += v instanceof Map ? Math.max(-1, ...[...v.keys()].map(Number)) + 1 : 1 }
    return String(n)
  }
  private values(name: string): string[] {
    const v = this.state.vars.get(name)
    if (v === undefined) return []
    if (typeof v === 'string') return [v]
    return this.state.assoc.has(name) ? [...v.values()] : [...v].sort((a, b) => +a[0] - +b[0]).map((e) => e[1])
  }

  private assign(a: Assign, io: IO): void {
    if (a.array) {
      const m = a.append ? this.array(a.name) : new Map<string, string>()
      if (!a.append) this.state.vars.set(a.name, m)
      let n = a.append && !this.state.assoc.has(a.name) ? Math.max(-1, ...[...m.keys()].map(Number)) + 1 : 0
      for (const w of a.array) {
        const first = w[0]
        const k = first?.k === 'lit' && !first.q ? /^\[([^\]]*)\]=/.exec(first.v) : null
        if (k && first.k === 'lit') { const key = this.key(a.name, k[1]); m.set(key, this.one([{ ...first, v: first.v.slice(k[0].length) }, ...w.slice(1)], io)); if (!this.state.assoc.has(a.name)) n = +key + 1 }
        else for (const v of this.words([w], io)) m.set(String(n++), v)
      }
      return
    }
    const v = this.one(tilde(a.value), io)
    if (a.index) {
      const m = this.array(a.name), k = this.key(a.name, this.one(a.index, io))
      m.set(k, a.append ? (m.get(k) ?? '') + v : v)
    } else this.set(a.name, a.append ? this.get(a.name) + v : v)
  }

  private special(name: string): string | null {
    switch (name) {
      case '?': return String(this.status)
      case '#': return String(this.params.length)
      case '$': return String(this.pid)
      case '!': return String(this.pid + 1)
      case '-': return 'hB'
      case '0': return this.name
      case '@': case '*': return this.params.join(name === '*' ? this.get('IFS').charAt(0) : ' ')
      case 'RANDOM': return String(Math.floor(Math.random() * 32768))
      case 'SECONDS': return String(Math.floor((this.now().getTime() - this.started) / 1000))
      case 'LINENO': return String(this.line)
      case 'PWD': return this.vfs.cwd?.() ?? '/'
      case 'BASH_SOURCE': return this.name
      case 'FUNCNAME': return ''
    }
    return /^\d+$/.test(name) ? this.params[+name - 1] ?? '' : null
  }

  // ---------------------------------------------------------------------------------------- expansion
  /** Expands words to arguments: braces, variables, command substitution, splitting, file names. */
  words(words: Word[], io: IO, noSplit = false): string[] {
    const out: string[] = []
    for (const w of words) {
      for (const b of noSplit ? [w] : braces(w)) {
        // fields: the text, and the same text as a file name pattern (quoted characters escaped)
        let text = '', pat = '', any = false
        const push = () => { if (any) out.push(...(noSplit ? [text] : this.glob(text, pat))); text = ''; pat = ''; any = false }
        for (const p of tilde(b, this.get('HOME'))) {
          if (p.k === 'lit') { text += p.v; pat += p.q ? escapeGlob(p.v) : p.v; any = any || p.q || p.v !== ''; continue }
          const vals = this.expand(p, io)
          if (p.q) {
            vals.forEach((v, i) => { if (i) { push() } text += v; pat += escapeGlob(v); any = true })
            continue
          }
          const ifs = this.get('IFS')
          vals.forEach((v, i) => {
            if (i) push()
            if (noSplit) { text += v; any = true; return }
            const f = splitIfs(v, ifs, true)
            f.forEach((s, k) => { if (k) push(); if (s !== '') { text += s; pat += s; any = true } else if (k > 0 && k < f.length - 1) any = true })
          })
        }
        push()
      }
    }
    return out
  }

  /** A word that stays one argument (assignments, heredocs, redirect targets, case subjects). */
  one(w: Word, io: IO): string {
    let s = ''
    for (const p of w) s += p.k === 'lit' ? p.v : (this.expand(p, io)).join(' ')
    return s
  }
  /** A word as a glob pattern: quoted parts match literally. */
  pattern(w: Word, io: IO): string {
    let s = ''
    for (const p of w) { const t = p.k === 'lit' ? p.v : (this.expand(p, io)).join(' '); s += p.q ? escapeGlob(t) : t }
    return s
  }

  /** The value(s) of one expansion: several for "$@" and "${a[@]}". */
  private expand(p: Exclude<Part, { k: 'lit' }>, io: IO): string[] {
    if (p.k === 'arith') { try { return [String(this.arith(this.one(p.expr, io)))] } catch (e) { this.fail(`$((: ${(e as Error).message}`, io); return ['0'] } }
    if (p.k === 'sub') {
      const cap = new Capture()
      this.subshell(() => this.list(p.body, { stdin: io.stdin, stdout: cap, stderr: io.stderr }))
      this.lastSub = this.status
      return [toText(cap.bytes()).replace(/\n+$/, '')]
    }
    // ---- variables
    let vals: string[], isSet = true
    const all = p.index && p.index.length === 1 && p.index[0].k === 'lit' && /^[@*]$/.test(p.index[0].v) ? p.index[0].v : null
    if (all) { vals = this.values(p.name); isSet = vals.length > 0 }
    else if (p.name === '@' || p.name === '*') { vals = [...this.params]; isSet = vals.length > 0 }
    else if (p.index) {
      const idx = this.one(p.index, io), v = this.state.vars.get(p.name)
      const e = v instanceof Map ? v.get(this.key(p.name, idx)) : idx === '0' ? v : undefined
      isSet = e !== undefined; vals = [e ?? '']
    } else {
      const s = this.special(p.name)
      if (s !== null) { vals = [s]; isSet = !/^\d+$/.test(p.name) || +p.name <= this.params.length || p.name === '0' }
      else { isSet = this.state.vars.has(p.name); vals = [this.get(p.name)] }
    }
    const many = all === '@' || p.name === '@'
    if (p.len) return [String(all || p.name === '@' || p.name === '*' ? vals.length : [...vals[0]].length)]
    if ((all === '*' || p.name === '*') && p.q) vals = [vals.join(this.get('IFS').charAt(0))]
    if (!isSet && this.opt.u && !p.op && !many && !all) { this.fail(`${p.name}: unbound variable`, io); throw new ExitScript(1) }
    if (!p.op) return many && !vals.length ? (p.q ? [] : []) : vals
    const empty = !isSet || (p.op[0] === ':' && vals.join('') === '')
    const arg = p.arg ?? []
    switch (p.op) {
      case ':-': case '-': return empty ? [this.one(arg, io)] : vals
      case ':+': case '+': return empty ? [''] : [this.one(arg, io)]
      case ':=': case '=': if (empty) { const v = this.one(arg, io); this.set(p.name, v); return [v] } return vals
      case ':?': case '?': if (empty) { this.fail(`${p.name}: ${(this.one(arg, io)) || 'parameter null or not set'}`, io); throw new ExitScript(1) } return vals
      case ':': {
        const [o, l] = splitTop(this.one(arg, io))
        const off = this.arith(o || '0')
        if (all || p.name === '@' || p.name === '*') { const from = p.name === '@' && off > 0 ? off - 1 : off; const v = from < 0 ? vals.slice(from) : vals.slice(from); return l === undefined ? v : v.slice(0, this.arith(l)) }
        const s = [...vals[0]], start = off < 0 ? Math.max(0, s.length + off) : off
        const n = l === undefined ? undefined : this.arith(l)
        return [s.slice(start, n === undefined ? undefined : n < 0 ? s.length + n : start + n).join('')]
      }
      case '#': case '##': case '%': case '%%': { const g = this.pattern(arg, io); return vals.map((v) => strip(v, g, p.op!)) }
      case '/': case '//': case '/#': case '/%': {
        const cut = arg.findIndex((a) => a.k === 'lit' && !a.q && a.v.includes('/'))
        let from = arg, to: Word = []
        if (cut >= 0) { const a = arg[cut] as Extract<Part, { k: 'lit' }>, i = a.v.indexOf('/'); from = [...arg.slice(0, cut), { ...a, v: a.v.slice(0, i) }]; to = [{ ...a, v: a.v.slice(i + 1) }, ...arg.slice(cut + 1)] }
        const src = globSource(this.pattern(from, io)), rep = this.one(to, io)
        if (!src) return vals
        const re = new RegExp(p.op === '/#' ? `^(?:${src})` : p.op === '/%' ? `(?:${src})$` : src, p.op === '//' ? 'gs' : 's')
        return vals.map((v) => v.replace(re, () => rep))
      }
      case '^^': return vals.map((v) => v.toUpperCase())
      case ',,': return vals.map((v) => v.toLowerCase())
      case '^': return vals.map((v) => v.charAt(0).toUpperCase() + v.slice(1))
      case ',': return vals.map((v) => v.charAt(0).toLowerCase() + v.slice(1))
    }
    return vals
  }

  /** File names matching a pattern; the text itself when nothing matches (as in bash). */
  private glob(text: string, pat: string): string[] {
    if (this.opt.f || !this.vfs.list || !/(^|[^\\])[*?[]/.test(pat)) return [text]
    const found = this.files(pat)
    return found.length ? found : this.opt.nullglob ? [] : [text]
  }
  files(pat: string): string[] {
    const abs = pat.startsWith('/')
    let dirs = [abs ? '/' : '']
    const segs = pat.split('/').filter((s) => s !== '')
    segs.forEach((seg, k) => {
      const next: string[] = [], last = k === segs.length - 1
      const wild = /(^|[^\\])[*?[]/.test(seg), re = wild ? globRegex(seg) : null, plain = seg.replace(/\\(.)/g, '$1')
      for (const d of dirs) {
        const at = (n: string) => (d === '' ? n : d.endsWith('/') ? d + n : `${d}/${n}`)
        if (!re) { const n = at(plain); if (last ? this.exists(n) : plain === '.' || plain === '..' || this.vfs.isDir?.(n)) next.push(n); continue }
        for (const n of (this.vfs.list!(d === '' ? '.' : d) ?? []).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
          if (n.startsWith('.') && !seg.startsWith('.')) continue
          if (re.test(n) && (last || this.vfs.isDir?.(at(n)))) next.push(at(n))
        }
      }
      dirs = next
    })
    return dirs
  }
}

const NOWHERE: Sink = { write() { /* /dev/null */ } }

// ------------------------------------------------------------------------------------------ text helpers
/** Splits like bash: runs of blanks count once, every other IFS character separates. `edges` keeps empty first and
 *  last pieces, which decide whether the text joins its neighbours in the word. */
function splitIfs(s: string, ifs: string, edges = false): string[] {
  if (s === '') return edges ? [''] : []
  if (ifs === '') return [s]
  if (ifs === ' \t\n') { const f = s.split(/[ \t\n]+/); return edges ? f : f.filter((x) => x !== '') }
  const ws = [...ifs].filter((c) => /\s/.test(c)).join(''), other = [...ifs].filter((c) => !/\s/.test(c)).join('').replace(/[\]\\^-]/g, '\\$&')
  const re = new RegExp([other && `[${ws}]*[${other}][${ws}]*`.replace(/\[\]\*/g, ''), ws && `[${ws}]+`].filter(Boolean).join('|'))
  const f = s.split(re)
  if (f[f.length - 1] === '' && !edges) f.pop()
  return f
}

const escapeGlob = (s: string) => s.replace(/[\\*?[\]]/g, '\\$&')

function globSource(p: string): string {
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '\\' && i + 1 < p.length) re += p[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    else if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      let j = i + 1
      if (p[j] === '!' || p[j] === '^') j++
      if (p[j] === ']') j++
      while (j < p.length && p[j] !== ']') { if (p[j] === '[' && p[j + 1] === ':') j = p.indexOf(':]', j) + 1; j++ }
      if (j >= p.length) { re += '\\['; continue }
      re += posixClasses(p.slice(i, j + 1).replace(/^\[!/, '[^')); i = j
    } else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  }
  return re
}
export const globRegex = (p: string) => new RegExp(`^(?:${globSource(p)})$`, 's')

const CLASSES: Record<string, string> = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', blank: ' \\t', punct: '!-\\/:-@\\[-`{-~', xdigit: '0-9A-Fa-f', print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f' }
export const posixClasses = (re: string) => re.replace(/\[:(\w+):\]/g, (m, c: string) => CLASSES[c] ?? m)

function strip(v: string, glob: string, op: string): string {
  const src = globSource(glob)
  const re = new RegExp(`^(?:${src})$`, 's')
  const n = v.length
  if (op[0] === '#') {
    for (let k = 0; k <= n; k++) { const i = op === '#' ? k : n - k; if (re.test(v.slice(0, i))) return v.slice(i) }
  } else for (let k = 0; k <= n; k++) { const i = op === '%' ? n - k : k; if (re.test(v.slice(i))) return v.slice(0, i) }
  return v
}

/** "offset:length" split at the first ':' outside parentheses. */
function splitTop(s: string): [string, string | undefined] {
  let depth = 0
  for (let i = 0; i < s.length; i++) { if (s[i] === '(') depth++; else if (s[i] === ')') depth--; else if (s[i] === ':' && !depth && !/\?/.test(s.slice(0, i))) return [s.slice(0, i), s.slice(i + 1)] }
  return [s, undefined]
}

function tilde(w: Word, home = '/home/web_user'): Word {
  const f = w[0]
  return f?.k === 'lit' && !f.q && /^~(\/|$)/.test(f.v) ? [{ ...f, v: home + f.v.slice(1) }, ...w.slice(1)] : w
}

/** {a,b} and {1..5} in the unquoted text of a word. */
function braces(w: Word): Word[] {
  if (!w.some((p) => p.k === 'lit' && !p.q && p.v.includes('{'))) return [w]
  type Atom = Part | string
  const atoms: Atom[] = w.flatMap((p): Atom[] => (p.k === 'lit' && !p.q ? [...p.v] : [p]))
  const join = (a: Atom[]): Word => {
    const out: Word = []
    for (const x of a) { const l = out[out.length - 1]; if (typeof x !== 'string') out.push(x); else if (l?.k === 'lit' && !l.q) l.v += x; else out.push({ k: 'lit', v: x, q: false }) }
    return out
  }
  const go = (a: Atom[]): Atom[][] => {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== '{') continue
      let depth = 1, j = i + 1
      const commas: number[] = []
      for (; j < a.length && depth; j++) { if (a[j] === '{') depth++; else if (a[j] === '}') depth--; else if (a[j] === ',' && depth === 1) commas.push(j) }
      if (depth) continue
      const end = j - 1, inner = a.slice(i + 1, end)
      let options: Atom[][] | null = null
      if (commas.length) { const cut = [i, ...commas, end]; options = cut.slice(1).flatMap((c, k) => go(a.slice(cut[k] + 1, c))) }
      else if (inner.every((x) => typeof x === 'string')) {
        const m = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(inner.join(''))
        if (m) {
          const num = /\d/.test(m[1]) && /\d/.test(m[2])
          if (num || !(/\d/.test(m[1]) || /\d/.test(m[2]))) {
            const f = num ? +m[1] : m[1].charCodeAt(0), t = num ? +m[2] : m[2].charCodeAt(0), step = Math.max(1, Math.abs(+(m[3] ?? 1))) * (t < f ? -1 : 1)
            const pad = num && /^-?0\d/.test(m[1] + ' ') || num && /^-?0\d/.test(m[2]) ? Math.max(m[1].length, m[2].length) : 0
            options = []
            for (let v = f; step > 0 ? v <= t : v >= t; v += step) options.push([...(num ? (v < 0 ? '-' : '') + String(Math.abs(v)).padStart(pad - (v < 0 ? 1 : 0), '0') : String.fromCharCode(v))])
          }
        }
      }
      if (!options) continue
      const rest = go(a.slice(end + 1))
      return options.flatMap((o) => rest.map((r) => [...a.slice(0, i), ...o, ...r]))
    }
    return [a]
  }
  return go(atoms).map(join)
}

export { parseQuoted }
