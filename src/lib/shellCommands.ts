/** The programs a GMT script may call besides `gmt`: small versions of the usual Unix tools, enough of each for data
 *  preparation. An option that is not understood is reported, never ignored silently. */

import { gunzipSync, gzipSync, unzipSync } from 'fflate'
import { awk, sprintf, strftime } from './awk'
import { bc } from './shellBc'
import { sed } from './shellSed'
import { qrEps } from './qr'
import { basename, dirname } from './paths'
import { unescapeC } from './shellParser'
import { concat, globRegex, Input, posixClasses, toBytes, toText, type IO, type Shell, type Vfs } from './shell'

export interface Ctx {
  args: string[]
  sh: Shell
  io: IO
  vfs: Vfs
  hasStdin: boolean
  line: number
  /** everything on standard input */
  stdin(): Uint8Array
  text(): string
  out(s: string): void
  bytes(b: Uint8Array): void
  err(s: string): void
  /** Reports an error that makes the script fail; returns status 2. */
  fatal(s: string): number
}
type Program = (c: Ctx) => number

/** Splits arguments into options and operands. `spec` lists the letters, "n:" for those with a value. */
function options(c: Ctx, spec: string): { o: Record<string, string>; rest: string[]; bad?: string } {
  const o: Record<string, string> = {}, rest: string[] = []
  const withValue = new Set([...spec.matchAll(/(\w):/g)].map((m) => m[1])), flags = new Set(spec.replace(/:/g, ''))
  for (let i = 0; i < c.args.length; i++) {
    const a = c.args[i]
    if (a === '--') { rest.push(...c.args.slice(i + 1)); break }
    if (!/^-[^-]/.test(a)) { rest.push(a); continue }
    for (let k = 1; k < a.length; k++) {
      const f = a[k]
      if (!flags.has(f)) return { o, rest, bad: `unknown option -- '${f}'` }
      if (withValue.has(f)) { o[f] = a.slice(k + 1) || c.args[++i] || ''; break }
      o[f] = 'on'
    }
  }
  return { o, rest }
}

/** Contents of the named files, or of standard input ("-" or no names); missing files are reported. */
function inputs(c: Ctx, names: string[]): { name: string; text: string }[] | null {
  if (!names.length) return [{ name: '-', text: c.text() }]
  const out = []
  for (const n of names) {
    if (n === '-') { out.push({ name: n, text: c.text() }); continue }
    const d = c.vfs.read(n)
    if (!d) { c.err(`${n}: ${c.vfs.isDir?.(n) ? 'Is a directory' : 'No such file or directory'}`); continue }
    out.push({ name: n, text: toText(d) })
  }
  return out.length ? out : null
}
const lines = (t: string): string[] => { if (t === '') return []; const l = t.split('\n'); if (l[l.length - 1] === '') l.pop(); return l }
const put = (c: Ctx, l: string[]) => { if (l.length) c.out(l.join('\n') + '\n') }

/** A basic regular expression (grep, sed without -E) in extended syntax. */
export function breToEre(s: string): string {
  let r = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\' && i + 1 < s.length) { const n = s[++i]; r += '(){}|+?'.includes(n) ? n : '\\' + n }
    else if (ch === '[') { let j = i + 1; if (s[j] === '^') j++; if (s[j] === ']') j++; while (j < s.length && s[j] !== ']') { if (s[j] === '[' && s[j + 1] === ':') j = s.indexOf(':]', j) + 1; j++ } r += s.slice(i, j + 1); i = j }
    else if ('(){}|+?'.includes(ch)) r += '\\' + ch
    else if (ch === '*' && (r === '' || r.endsWith('(') || r.endsWith('^'))) r += '\\*'
    else r += ch
  }
  return r
}
export const ereToJs = (s: string) => posixClasses(s).replace(/\\[<>]/g, '\\b').replace(/\[\]/g, '[\\]').replace(/\[\^\]/g, '[^\\]').replace(/(^|[^\\])\{(?!\d+(,\d*)?\}|,\d+\})/g, '$1\\{')

const pad2 = (n: number) => String(n).padStart(2, '0')

/** `date -d`: ISO dates, @seconds, now/today/yesterday/tomorrow, and offsets such as "+3 days" or "2 hours ago". */
function parseDate(s: string, now: Date): Date | null {
  let t = s.trim(), base = new Date(now)
  const at = /^@(-?\d+(\.\d+)?)/.exec(t)
  if (at) return new Date(+at[1] * 1000)
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?)?\s*(?:Z|UTC)?/.exec(t) ?? /^(\d{4})(\d{2})(\d{2})\b/.exec(t)
  if (iso) {
    base = new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3], +(iso[4] ?? 0), +(iso[5] ?? 0), 0, Math.round(+(iso[6] ?? 0) * 1000)))
    if (+iso[1] < 100) base.setUTCFullYear(+iso[1])
    t = t.slice(iso[0].length).trim()
  } else {
    const w = /^(now|today|yesterday|tomorrow)\b/i.exec(t)
    if (w) { t = t.slice(w[0].length).trim(); const d = w[1].toLowerCase(); if (d === 'yesterday') base = new Date(+base - 864e5); if (d === 'tomorrow') base = new Date(+base + 864e5) }
    else if (!/^[-+]?\s*\d+\s*[a-z]/i.test(t) && t) { const d = new Date(/\d:\d/.test(t) || /[a-z]{3}/i.test(t) ? t + (/(UTC|Z|GMT)\s*$/.test(t) ? '' : ' UTC') : t); return Number.isNaN(+d) ? null : d }
  }
  while (t) {
    const m = /^([-+]?)\s*(\d+)?\s*(sec(?:ond)?|min(?:ute)?|hour|day|week|fortnight|month|year)s?\b\s*(ago\b)?\s*/i.exec(t)
    if (!m || (!m[2] && !m[1] && !m[4] && m[0] === '')) return null
    const n = (m[2] ? +m[2] : 1) * (m[1] === '-' ? -1 : 1) * (m[4] ? -1 : 1), u = m[3].toLowerCase()
    if (u === 'month') base.setUTCMonth(base.getUTCMonth() + n)
    else if (u === 'year') base.setUTCFullYear(base.getUTCFullYear() + n)
    else base = new Date(+base + n * (u.startsWith('sec') ? 1e3 : u.startsWith('min') ? 6e4 : u === 'hour' ? 36e5 : u === 'day' ? 864e5 : u === 'week' ? 6048e5 : 12096e5))
    t = t.slice(m[0].length)
  }
  return base
}

/** Lines that differ, as `diff` prints them (longest common subsequence). */
function diffLines(a: string[], b: string[]): string[] {
  let s = 0, ea = a.length, eb = b.length
  while (s < ea && s < eb && a[s] === b[s]) s++
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb-- }
  const A = a.slice(s, ea), B = b.slice(s, eb), out: string[] = []
  const w = B.length + 1, L = A.length * w < 4e7 ? new Uint32Array((A.length + 1) * w) : null
  if (L) for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1])
  let i = 0, j = 0
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) { i++; j++; continue }
    const i0 = i, j0 = j
    while ((i < A.length || j < B.length) && !(i < A.length && j < B.length && A[i] === B[j])) {
      if (i < A.length && (j >= B.length || !L || L[(i + 1) * w + j] >= L[i * w + j + 1])) i++; else j++
    }
    const range = (f: number, t: number) => (t - f <= 1 ? String(s + t) : `${s + f + 1},${s + t}`)
    out.push(`${i > i0 ? range(i0, i) : s + i0}${i > i0 && j > j0 ? 'c' : i > i0 ? 'd' : 'a'}${j > j0 ? range(j0, j) : s + j0}`)
    for (const l of A.slice(i0, i)) out.push('< ' + l)
    if (i > i0 && j > j0) out.push('---')
    for (const l of B.slice(j0, j)) out.push('> ' + l)
  }
  return out
}

/** The members of a tr set: ranges, classes, escapes. */
function trSet(s: string): string[] {
  const out: string[] = []
  const cls: Record<string, string> = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: ' \t\n\r\f\v', blank: ' \t', punct: '!"#$%&\'()*+,./:;<=>?@[\\]^_`{|}~-' }
  s = s.replace(/\[:(\w+):\]/g, (m, c: string) => (cls[c] ? cls[c].replace(/\\/g, '\\\\') : m))
  const ch: string[] = []
  const lit: boolean[] = []
  const re = /\\[0-7]{1,3}|\\.|[\s\S]/gu
  for (const m of s.matchAll(re)) { ch.push(m[0].length > 1 && m[0][0] === '\\' ? unescapeC(m[0]) : m[0]); lit.push(m[0].length > 1 && m[0][0] === '\\') }
  for (let i = 0; i < ch.length; i++) {
    if (ch[i + 1] === '-' && !lit[i + 1] && i + 2 < ch.length) { for (let k = ch[i].codePointAt(0)!; k <= ch[i + 2].codePointAt(0)!; k++) out.push(String.fromCodePoint(k)); i += 2 } else out.push(ch[i])
  }
  return out
}

/** Which fields or characters a cut list selects ("1,3-5,7-"). */
function cutList(s: string): (n: number) => boolean {
  const r = s.split(',').map((p) => { const m = /^(\d*)(-?)(\d*)$/.exec(p); return m ? [m[1] ? +m[1] : 1, m[2] ? (m[3] ? +m[3] : Infinity) : +m[1]] : [0, -1] })
  return (n) => r.some(([a, b]) => n >= a && n <= b)
}

const copy = (c: Ctx, from: string, to: string): boolean => {
  if (c.vfs.isDir?.(from)) {
    c.vfs.mkdir?.(to)
    for (const n of c.vfs.list?.(from) ?? []) copy(c, `${from}/${n}`, `${to}/${n}`)
    return true
  }
  const d = c.vfs.read(from)
  if (!d) { c.err(`cannot stat '${from}': No such file or directory`); return false }
  c.vfs.write(to, d.slice())
  return true
}
const remove = (c: Ctx, n: string) => { if (c.vfs.isDir?.(n)) c.vfs.removeDir?.(n); else c.vfs.remove(n) }

function transfer(c: Ctx, move: boolean): number {
  const { rest } = options(c, 'rRfpavinudTs')
  if (rest.length < 2) return c.fatal('missing file operand')
  const to = rest.pop()!, dir = c.vfs.isDir?.(to)
  let st = 0
  for (const f of rest) {
    const target = dir ? `${to.replace(/\/$/, '')}/${basename(f.replace(/\/$/, ''))}` : to
    if (target === f) continue
    if (!copy(c, f, target)) st = 1
    else if (move) remove(c, f)
  }
  if (st) c.sh.ok = false
  return st
}

const compareNum = (a: string, b: string) => { const x = parseFloat(a) || 0, y = parseFloat(b) || 0; return x < y ? -1 : x > y ? 1 : 0 }
/** Byte order, as in the C locale. */
const compareStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const unavailable = (what: string): Program => (c) => c.fatal(what)
const openUrl: Program = (c) => {
  const url = c.args.find((a) => /^https?:\/\//.test(a))
  if (url) c.sh.rt.log('info', `Documentation: ${url}`, c.line)
  return 0
}

export const COMMANDS: Record<string, Program> = {
  echo(c) {
    let nl = true, esc = false, i = 0
    while (/^-[neE]+$/.test(c.args[i] ?? '')) { const f = c.args[i++]; if (f.includes('n')) nl = false; if (f.includes('e')) esc = true; if (f.includes('E')) esc = false }
    const s = c.args.slice(i).join(' ')
    c.out((esc ? unescapeC(s.replace(/\\c[\s\S]*$/, () => { nl = false; return '' })) : s) + (nl ? '\n' : ''))
    return 0
  },
  printf(c) {
    const a = [...c.args]
    if (a[0] === '-v') { const name = a[1]; const o: string[] = []; const r = COMMANDS.printf({ ...c, args: a.slice(2), out: (s) => { o.push(s) } }); c.sh.set(name, o.join('')); return r }
    if (a[0] === '--') a.shift()
    if (!a.length) return c.fatal('usage: printf format [arguments]')
    const fmt = unescapeC(a.shift()!)
    // the format is used again until all arguments are printed
    const per = (fmt.replace(/%%/g, '').match(/%[-+ 0#']*(\*|\d+)?(\.(\*|\d*))?[a-zA-Z]/g) ?? []).reduce((n, m) => n + 1 + (m.match(/\*/g)?.length ?? 0), 0)
    const num = (s: string): string => (/^\s*[-+]?0[xX]/.test(s) ? String(Number(s)) : /^['"]./.test(s) ? String(s.codePointAt(1)) : s)
    const quoted = fmt.replace(/%q/g, '%s')
    do { c.out(sprintf(quoted, a.splice(0, per || a.length).map((x) => (fmt.includes('%s') || fmt.includes('%c') || fmt.includes('%b') || fmt.includes('%q') ? x : num(x))))) } while (per && a.length)
    return 0
  },
  cat(c) {
    const { o, rest, bad } = options(c, 'nbsvAetEuT')
    if (bad) return c.fatal(bad)
    let st = 0, n = 0
    for (const f of rest.length ? rest : ['-']) {
      const d = f === '-' ? c.stdin() : c.vfs.read(f)
      if (!d) { c.err(`${f}: No such file or directory`); c.sh.ok = false; st = 1; continue }
      if (o.n || o.b) put(c, lines(toText(d)).map((l) => (o.b && !l ? l : `${String(++n).padStart(6)}\t${l}`))); else c.bytes(d)
    }
    return st
  },
  tac(c) { const f = inputs(c, c.args); if (!f) return 1; for (const x of f) put(c, lines(x.text).reverse()); return 0 },
  rev(c) { const f = inputs(c, c.args); if (!f) return 1; for (const x of f) put(c, lines(x.text).map((l) => [...l].reverse().join(''))); return 0 },
  nl(c) { let n = 0; const f = inputs(c, c.args.filter((a) => !a.startsWith('-'))); if (!f) return 1; for (const x of f) put(c, lines(x.text).map((l) => (l ? `${String(++n).padStart(6)}\t${l}` : '       '))); return 0 },

  awk(c) {
    let fs: string | undefined, prog: string | undefined
    const vars: Record<string, string> = {}, rest: string[] = []
    const a = c.args
    for (let i = 0; i < a.length; i++) {
      if (rest.length || (prog !== undefined && !/^-[vF]/.test(a[i]))) { rest.push(a[i]); continue }
      if (a[i] === '--') continue
      if (a[i].startsWith('-F')) fs = a[i].slice(2) || a[++i]
      else if (a[i].startsWith('-v')) { const kv = a[i].slice(2) || a[++i] || ''; const e = kv.indexOf('='); vars[kv.slice(0, e)] = kv.slice(e + 1) }
      else if (a[i].startsWith('-f')) { const f = a[i].slice(2) || a[++i]; const d = c.vfs.read(f); if (!d) return c.fatal(`cannot open ${f}`); prog = (prog ? prog + '\n' : '') + toText(d) }
      else if (/^--(posix|traditional|re-interval)$|^-[Pc]$/.test(a[i])) continue
      else if (a[i].startsWith('-') && a[i].length > 1) return c.fatal(`unknown option ${a[i]}`)
      else rest.push(a[i])
    }
    if (prog === undefined) prog = rest.shift()
    if (prog === undefined) return c.fatal('no program given')
    if (fs === 't') fs = '\t'
    if (fs !== undefined && fs.length > 1) fs = unescapeC(fs)
    const files = rest.map((n) => ({ name: n, read: () => { if (n === '-') return c.text(); const d = c.vfs.read(n); return d && toText(d) } }))
    if (!files.some((f) => !/^[A-Za-z_]\w*=/.test(f.name))) files.push({ name: '-', read: () => c.text() })
    try {
      const r = awk(prog, { fs, vars, inputs: files, env: c.sh.env(), readFile: (n) => { if (n === '/dev/stdin') return c.text(); const d = c.vfs.read(n); return d && toText(d) } })
      c.out(r.out)
      for (const f of r.files) { if (f.name === '/dev/stderr') c.err(f.text.replace(/\n$/, '')); else c.vfs.write(f.name, toBytes(f.text), f.append) }
      for (const p of r.pipes) { c.bytes(new Uint8Array()); c.sh.subshell(() => c.sh.runSource(p.command, { ...c.io, stdin: new Input(toBytes(p.text)) }, c.line)) }
      return r.status
    } catch (e) { return c.fatal((e as Error).message.replace(/^awk: /, '')) }
  },
  sed(c) {
    const { o, rest, bad } = options({ ...c, args: c.args.map((a) => (/^--(quiet|silent)$/.test(a) ? '-n' : /^--(regexp-extended)$/.test(a) ? '-E' : /^-i.+/.test(a) ? '-i' : a)) } as Ctx, 'nEriesufz'.replace('e', '').replace('f', '') + 'e:f:')
    if (bad) return c.fatal(bad)
    // several -e: options() keeps the last, so collect them here
    const scripts: string[] = []
    for (let i = 0; i < c.args.length; i++) { const m = /^-[nEris]*e(.*)$/s.exec(c.args[i]); if (m && !c.args[i].startsWith('--')) scripts.push(m[1] || c.args[++i] || '') }
    if (o.f) { const d = c.vfs.read(o.f); if (!d) return c.fatal(`couldn't open file ${o.f}`); scripts.push(toText(d)) }
    const script = scripts.length ? scripts.join('\n') : rest.shift()
    if (script === undefined) return c.fatal('no script given')
    const opt = { quiet: !!o.n, ere: !!(o.E || o.r) }
    try {
      const write = (n: string, t: string) => c.vfs.write(n, toBytes(t), true)
      if (o.i) { for (const f of rest) { const d = c.vfs.read(f); if (!d) { c.err(`can't read ${f}: No such file or directory`); return 2 } c.vfs.write(f, toBytes(sed(script, toText(d), { ...opt, write }).out, d)) } return 0 }
      const f = inputs(c, rest)
      if (!f) return 2
      const r = sed(script, f.map((x) => x.text).join(''), { ...opt, write })
      c.out(r.out)
      return r.status
    } catch (e) { return c.fatal((e as Error).message) }
  },
  grep(c) {
    const pats: string[] = []
    let ctx = { A: 0, B: 0 }
    const a: string[] = []
    let max = Infinity
    for (let i = 0; i < c.args.length; i++) {
      const x = c.args[i], m = /^-([ABCm])(\d*)$/.exec(x), e = /^-(\w*)e$/.exec(x)
      if (m) { const n = +(m[2] || c.args[++i]); if (m[1] === 'm') max = n; else ctx = m[1] === 'C' ? { A: n, B: n } : { ...ctx, [m[1]]: n } }
      else if (e) { if (e[1]) a.push('-' + e[1]); pats.push(c.args[++i] ?? '') }
      else if (/^--(color|colour)/.test(x)) continue
      else a.push(x)
    }
    const { o, rest, bad } = options({ ...c, args: a } as Ctx, 'EFGPivcnlLqowxhHsraf:')
    if (bad) return c.fatal(bad)
    if (o.f) { const d = c.vfs.read(o.f); if (d) pats.push(...lines(toText(d))) } else if (!pats.length) pats.push(rest.shift() ?? '')
    let re: RegExp
    try {
      const one = pats.flatMap((p) => p.split('\n')).map((p) => (o.F ? p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : o.P ? p : ereToJs(o.E ? p : breToEre(p)))).map((p) => (o.w ? `\\b(?:${p})\\b` : o.x ? `^(?:${p})$` : p)).join('|')
      re = new RegExp(one, 'g' + (o.i ? 'i' : ''))
    } catch (e) { return c.fatal((e as Error).message) }
    const f = inputs(c, rest)
    if (!f) return 2
    let any = false
    const label = (f.length > 1 || o.H) && !o.h
    for (const x of f) {
      const l = lines(x.text), show = new Set<number>(), hits = new Set<number>()
      for (let i = 0; i < l.length && hits.size < max; i++) { re.lastIndex = 0; if (re.test(l[i]) !== !!o.v) hits.add(i) }
      if (hits.size) any = true
      if (o.q) continue
      const pre = label ? x.name + ':' : ''
      if (o.c) { c.out(`${pre}${hits.size}\n`); continue }
      if (o.l) { if (hits.size) c.out(x.name + '\n'); continue }
      if (o.L) { if (!hits.size) c.out(x.name + '\n'); continue }
      if (o.o && !o.v) { for (const i of hits) for (const m of l[i].matchAll(re)) if (m[0]) c.out(`${pre}${o.n ? i + 1 + ':' : ''}${m[0]}\n`); continue }
      for (const i of hits) for (let k = Math.max(0, i - ctx.B); k <= Math.min(l.length - 1, i + ctx.A); k++) show.add(k)
      let last = -1
      const out: string[] = []
      for (const k of [...show].sort((p, q) => p - q)) { if ((ctx.A || ctx.B) && last >= 0 && k > last + 1) out.push('--'); last = k; const s = hits.has(k) ? ':' : '-'; out.push(`${label ? x.name + s : ''}${o.n ? k + 1 + s : ''}${l[k]}`) }
      put(c, out)
    }
    return any ? 0 : 1
  },
  sort(c) {
    const a: string[] = [], keys: string[] = []
    for (let i = 0; i < c.args.length; i++) { const m = /^(-[a-zA-Z]*)k(.*)$/.exec(c.args[i]); if (m && !c.args[i].startsWith('--') && !/^-[a-zA-Z]*[to]/.test(c.args[i])) { if (m[1] !== '-') a.push(m[1]); keys.push(m[2] || c.args[++i] || '1') } else a.push(c.args[i]) }
    const { o, rest, bad } = options({ ...c, args: a } as Ctx, 'nrugfbdiVshcMt:o:')
    if (bad) return c.fatal(bad)
    const f = inputs(c, rest)
    if (!f) return 2
    const l = f.flatMap((x) => lines(x.text)), sep = o.t ? unescapeC(o.t) : ''
    const fields = (s: string) => (sep ? s.split(sep) : s.match(/\s*\S+/g) ?? [''])
    const global = Object.keys(o).join('')
    const specs = (keys.length ? keys : ['']).map((k) => {
      const m = /^(\d+)(?:\.(\d+))?([a-zA-Z]*)(?:,(\d+)(?:\.(\d+))?([a-zA-Z]*))?$/.exec(k)
      const flags = (m?.[3] ?? '') + (m?.[6] ?? '') || global
      const get = m ? (s: string) => { const p = fields(s); let t = p.slice(+m[1] - 1, m[4] ? +m[4] : undefined).join(sep); if (m[2]) t = (flags.includes('b') || !sep ? t.trimStart() : t).slice(+m[2] - 1); return t } : (s: string) => s
      const cmp = /[ngh]/.test(flags) ? compareNum : /V/.test(flags) ? (x: string, y: string) => x.localeCompare(y, 'en', { numeric: true }) : flags.includes('f') ? (x: string, y: string) => compareStr(x.toUpperCase(), y.toUpperCase()) : compareStr
      return { get: flags.includes('b') ? (s: string) => get(s).trimStart() : get, cmp, rev: flags.includes('r') }
    })
    const rows = l.map((s) => ({ s, k: specs.map((x) => x.get(s)) }))
    const cmp = (x: (typeof rows)[0], y: (typeof rows)[0]) => { for (let i = 0; i < specs.length; i++) { const d = specs[i].cmp(x.k[i], y.k[i]); if (d) return specs[i].rev ? -d : d } return 0 }
    if (o.c) return rows.every((r, i) => !i || cmp(rows[i - 1], r) <= 0) ? 0 : 1
    rows.sort((x, y) => cmp(x, y) || (o.s || o.u ? 0 : (o.r ? -1 : 1) * compareStr(x.s, y.s)))
    const res = (o.u ? rows.filter((r, i) => !i || cmp(rows[i - 1], r) !== 0) : rows).map((r) => r.s)
    if (o.o) c.vfs.write(o.o, toBytes(res.length ? res.join('\n') + '\n' : '')); else put(c, res)
    return 0
  },
  uniq(c) {
    const { o, rest, bad } = options(c, 'cduif:s:w:')
    if (bad) return c.fatal(bad)
    const f = inputs(c, rest.slice(0, 1))
    if (!f) return 1
    const key = (s: string) => { let t = o.f ? s.replace(new RegExp(`^(\\s*\\S+){0,${+o.f}}`), '') : s; if (o.s) t = t.slice(+o.s); if (o.w) t = t.slice(0, +o.w); return o.i ? t.toLowerCase() : t }
    const groups: { s: string; n: number }[] = []
    for (const s of lines(f[0].text)) { const g = groups[groups.length - 1]; if (g && key(g.s) === key(s)) g.n++; else groups.push({ s, n: 1 }) }
    put(c, groups.filter((g) => (o.d ? g.n > 1 : o.u ? g.n === 1 : true)).map((g) => (o.c ? `${String(g.n).padStart(7)} ${g.s}` : g.s)))
    return 0
  },
  cut(c) {
    const a = c.args.map((x) => (x === '--complement' ? '-V' : /^--output-delimiter=/.test(x) ? '-O' + x.slice(19) : /^--delimiter=/.test(x) ? '-d' + x.slice(12) : /^--fields=/.test(x) ? '-f' + x.slice(9) : x))
    const { o, rest, bad } = options({ ...c, args: a } as Ctx, 'd:f:c:b:snVO:')
    if (bad) return c.fatal(bad)
    const list = o.f ?? o.c ?? o.b
    if (!list) return c.fatal('you must specify a list of bytes, characters, or fields')
    const f = inputs(c, rest)
    if (!f) return 1
    const pick = cutList(list), keep = (_: string, i: number) => pick(i + 1) !== !!o.V, d = o.d ?? '\t'
    for (const x of f) put(c, lines(x.text).flatMap((l) => { if (!o.f) return [[...l].filter(keep).join('')]; if (!l.includes(d)) return o.s ? [] : [l]; return [l.split(d).filter(keep).join(o.O ?? d)] }))
    return 0
  },
  paste(c) {
    const { o, rest, bad } = options(c, 'd:s')
    if (bad) return c.fatal(bad)
    const d = o.d ? [...unescapeC(o.d)] : ['\t']
    const stdinLines = rest.includes('-') || !rest.length ? lines(c.text()) : []
    const dashes = rest.filter((r) => r === '-').length || 1
    let seen = 0
    const cols: string[][] = []
    for (const n of rest.length ? rest : ['-']) {
      if (n === '-') { const k = seen++; cols.push(o.s ? stdinLines : stdinLines.filter((_, i) => i % dashes === k)); continue }
      const b = c.vfs.read(n)
      if (!b) { c.err(`${n}: No such file or directory`); return 1 }
      cols.push(lines(toText(b)))
    }
    const join = (l: string[]) => l.reduce((s, x, i) => s + (i ? d[(i - 1) % d.length] : '') + x, '')
    if (o.s) put(c, cols.map(join))
    else put(c, Array.from({ length: Math.max(0, ...cols.map((x) => x.length)) }, (_, i) => join(cols.map((x) => x[i] ?? ''))))
    return 0
  },
  join(c) {
    const { o, rest, bad } = options(c, '1:2:t:j:a:')
    if (bad) return c.fatal(bad)
    const f = inputs(c, rest.length === 1 ? [rest[0], '-'] : rest)
    if (!f || f.length < 2) return 1
    const s = o.t ?? '', k1 = +(o['1'] ?? o.j ?? 1) - 1, k2 = +(o['2'] ?? o.j ?? 1) - 1, sp = (l: string) => (s ? l.split(s) : l.trim().split(/\s+/)), rows = lines(f[1].text).map(sp)
    for (const l of lines(f[0].text)) {
      const p = sp(l), m = rows.filter((r) => r[k2] === p[k1])
      for (const r of m) c.out([p[k1], ...p.filter((_, i) => i !== k1), ...r.filter((_, i) => i !== k2)].join(s || ' ') + '\n')
      if (!m.length && o.a === '1') c.out([p[k1], ...p.filter((_, i) => i !== k1)].join(s || ' ') + '\n')
    }
    return 0
  },
  tr(c) {
    const { o, rest, bad } = options(c, 'cCdst')
    if (bad) return c.fatal(bad)
    const from = trSet(rest[0] ?? ''), comp = !!(o.c || o.C), inFrom = new Set(from), hit = (x: string) => inFrom.has(x) !== comp
    const to = rest[1] !== undefined ? trSet(rest[1]) : []
    let s = [...c.text()]
    if (o.d) s = s.filter((x) => !hit(x))
    else if (to.length) { const map = new Map(from.map((x, i) => [x, to[Math.min(i, to.length - 1)]])); s = s.map((x) => (hit(x) ? (comp ? to[to.length - 1] : map.get(x)!) : x)) }
    if (o.s) { const last = rest[1] !== undefined ? new Set(to) : null, sq = (x: string) => (last ? last.has(x) : hit(x)); s = s.filter((x, i) => !i || x !== s[i - 1] || !sq(x)) }
    c.out(s.join(''))
    return 0
  },
  head(c) { return headTail(c, true) },
  tail(c) { return headTail(c, false) },
  wc(c) {
    const { o, rest, bad } = options(c, 'lwcmL')
    if (bad) return c.fatal(bad)
    const f = inputs(c, rest)
    if (!f) return 1
    const all = !Object.keys(o).length, total = [0, 0, 0, 0]
    const show = (n: number[], name: string) => {
      const v = [...(all || o.l ? [n[0]] : []), ...(all || o.w ? [n[1]] : []), ...(o.m ? [n[2]] : []), ...(all || o.c ? [n[3]] : [])]
      c.out((v.length === 1 ? String(v[0]) : v.map((x) => String(x).padStart(7)).join(' ')) + (name === '-' ? '' : ' ' + name) + '\n')
    }
    for (const x of f) { const n = [x.text.split('\n').length - 1, x.text.split(/\s+/).filter(Boolean).length, [...x.text].length, toBytes(x.text).length]; n.forEach((v, i) => { total[i] += v }); show(n, x.name) }
    if (f.length > 1) show(total, 'total')
    return 0
  },
  tee(c) { const append = c.args.includes('-a'); const d = c.stdin(); for (const f of c.args) if (!f.startsWith('-') && f !== '/dev/null') c.vfs.write(f, d.slice(), append); c.bytes(d); return 0 },
  diff(c) {
    const { o, rest, bad } = options(c, 'qbwBius')
    if (bad) return c.fatal(bad)
    const f = inputs(c, rest)
    if (!f || f.length < 2) return 2
    const norm = (l: string) => (o.w ? l.replace(/\s+/g, '') : o.b ? l.replace(/\s+/g, ' ').trimEnd() : o.i ? l.toLowerCase() : l)
    const d = diffLines(lines(f[0].text).map(norm), lines(f[1].text).map(norm))
    if (!d.length) return 0
    if (o.q) c.out(`Files ${rest[0]} and ${rest[1]} differ\n`); else put(c, d)
    return 1
  },
  cmp(c) { const [a, b] = c.args.filter((x) => !x.startsWith('-')).map((n) => c.vfs.read(n)); if (!a || !b) return 2; return a.length === b.length && a.every((v, i) => v === b[i]) ? 0 : 1 },
  comm(c) { const { o, rest } = options(c, '123'); const f = inputs(c, rest); if (!f || f.length < 2) return 1; const a = lines(f[0].text), b = lines(f[1].text); let i = 0, j = 0; const ind = (n: number) => '\t'.repeat([1, 2].slice(0, n).filter((k) => !o[k]).length); while (i < a.length || j < b.length) { if (j >= b.length || (i < a.length && a[i] < b[j])) { if (!o['1']) c.out(a[i] + '\n'); i++ } else if (i >= a.length || b[j] < a[i]) { if (!o['2']) c.out(ind(1) + b[j] + '\n'); j++ } else { if (!o['3']) c.out(ind(2) + a[i] + '\n'); i++; j++ } } return 0 },

  ls(c) {
    const { o, rest, bad } = options(c, '1ladtrFhASsR')
    if (bad) return c.fatal(bad)
    let st = 0
    const files: string[] = [], dirs: string[] = []
    for (const n of rest.length ? rest : ['.']) {
      if (!o.d && c.vfs.isDir?.(n)) dirs.push(n)
      else if (c.sh.exists(n) || (o.d && n === '.')) files.push(n)
      else { c.err(`cannot access '${n}': No such file or directory`); st = 2 }
    }
    const show = (dir: string, names: string[]) => { const l = names.map((n) => { const p = dir ? `${dir}/${n}` : n, isDir = c.vfs.isDir?.(p); const t = n + (o.F && isDir ? '/' : ''); return o.l ? `${isDir ? 'd' : '-'}rw-r--r-- 1 webgmt webgmt ${String(isDir ? 0 : c.vfs.read(p)?.length ?? 0).padStart(9)} Jan  1 00:00 ${t}` : t }); put(c, o.r ? l.reverse() : l) }
    show('', files.sort(compareStr))
    for (const d of dirs) { if (dirs.length > 1 || files.length) c.out(`${files.length || d !== dirs[0] ? '\n' : ''}${d}:\n`); show(d, (c.vfs.list?.(d) ?? []).filter((n) => o.a || o.A || !n.startsWith('.')).sort(compareStr)) }
    return st
  },
  find(c) {
    const a = [...c.args], roots: string[] = []
    while (a.length && !/^[-!(]/.test(a[0])) roots.push(a.shift()!)
    let name: RegExp | null = null, type = '', del = false, min = 0, max = Infinity
    while (a.length) {
      const x = a.shift()!
      if (x === '-name' || x === '-iname') name = new RegExp(globRegex(a.shift() ?? '*').source, x === '-iname' ? 'is' : 's')
      else if (x === '-type') type = a.shift() ?? ''
      else if (x === '-delete') del = true
      else if (x === '-maxdepth') max = +(a.shift() ?? 0)
      else if (x === '-mindepth') min = +(a.shift() ?? 0)
      else if (x !== '-print') return c.fatal(`${x} is not supported`)
    }
    const walk = (p: string, d: number) => {
      const dir = c.vfs.isDir?.(p) === true
      if (dir && d < max) for (const n of (c.vfs.list?.(p) ?? []).sort(compareStr)) if (del) walk(`${p}/${n}`, d + 1)
      if (d >= min && (!name || name.test(basename(p))) && (!type || (type === 'd') === dir)) { if (del) remove(c, p); else c.out(p + '\n') }
      if (dir && d < max && !del) for (const n of (c.vfs.list?.(p) ?? []).sort(compareStr)) walk(`${p}/${n}`, d + 1)
    }
    for (const r of roots.length ? roots : ['.']) walk(r, 0)
    return 0
  },
  rm(c) {
    const { o, rest, bad } = options(c, 'rRfivd')
    if (bad) return c.fatal(bad)
    let st = 0
    for (const f of rest) {
      if (c.vfs.isDir?.(f)) { if (o.r || o.R) c.vfs.removeDir?.(f); else { c.err(`cannot remove '${f}': Is a directory`); st = 1 } }
      else if (!o.f && c.vfs.list && c.vfs.read(f) === undefined) { c.err(`cannot remove '${f}': No such file or directory`); st = 1 } else c.vfs.remove(f)
    }
    return st
  },
  rmdir(c) { for (const f of c.args.filter((a) => !a.startsWith('-'))) { if ((c.vfs.list?.(f) ?? []).length) { c.err(`failed to remove '${f}': Directory not empty`); return 1 } c.vfs.removeDir?.(f) } return 0 },
  mkdir(c) {
    const { o, rest, bad } = options(c, 'pvm:')
    if (bad) return c.fatal(bad)
    let st = 0
    for (const d of rest) { if (!o.p && c.sh.exists(d)) { c.err(`cannot create directory '${d}': File exists`); st = 1; continue } c.vfs.mkdir?.(d) }
    return st
  },
  touch(c) { for (const f of c.args.filter((a) => !a.startsWith('-'))) if (!c.sh.exists(f)) c.vfs.write(f, new Uint8Array()); return 0 },
  mktemp(c) { const dir = c.args.includes('-d'), n = c.args.find((a) => /X{3}/.test(a)) ?? '/tmp/tmp.XXXXXXXXXX'; const p = n.replace(/X{3,}/, (x) => Math.random().toString(36).slice(2).padEnd(x.length, 'a').slice(0, x.length)); if (dir) c.vfs.mkdir?.(p); else c.vfs.write(p, new Uint8Array()); c.out(p + '\n'); return 0 },
  cp: (c) => transfer(c, false),
  mv: (c) => transfer(c, true),
  // no links here: a copy does for what scripts use them for
  ln(c) { const r = c.args.filter((a) => !a.startsWith('-')); if (r.length === 1) r.push('.'); return transfer({ ...c, args: r }, false) },
  basename(c) { const a = c.args.filter((x) => x !== '-a' && x !== '--'); const n = (a[0] ?? '').replace(/\/+$/, ''); let b = basename(n) || '/'; if (a[1] && b !== a[1] && b.endsWith(a[1])) b = b.slice(0, -a[1].length); c.out(b + '\n'); return 0 },
  dirname(c) { for (const a of c.args) { const n = a.replace(/\/+$/, ''); c.out((n.includes('/') ? dirname(n) || '/' : '.') + '\n') } return 0 },
  realpath(c) { const cwd = c.vfs.cwd?.() ?? ''; for (const a of c.args.filter((x) => !x.startsWith('-'))) { const out: string[] = []; for (const s of (a.startsWith('/') ? a : `${cwd}/${a}`).split('/')) { if (s === '..') out.pop(); else if (s && s !== '.') out.push(s) } c.out('/' + out.join('/') + '\n') } return 0 },
  readlink(c) { return COMMANDS.realpath(c) },

  seq(c) {
    const a = [...c.args]
    let sep = '\n', fmt = '', wide = false
    while (/^-[a-zA-Z]/.test(a[0] ?? '')) { const f = a.shift()!; if (f.startsWith('-s')) sep = f.slice(2) || a.shift() || ''; else if (f.startsWith('-f')) fmt = f.slice(2) || a.shift() || ''; else if (f === '-w') wide = true; else return c.fatal(`unknown option ${f}`) }
    const n = a.map(Number)
    const [first, inc, last] = n.length === 1 ? [1, 1, n[0]] : n.length === 2 ? [n[0], 1, n[1]] : [n[0], n[1], n[2]]
    if (!n.length || n.some((v) => Number.isNaN(v)) || !inc) return c.fatal('invalid argument')
    const dec = Math.max(...a.slice(0, a.length === 3 ? 2 : 1).map((s) => (s.split('.')[1] ?? '').length), 0)
    const out: string[] = []
    for (let k = 0; ; k++) { const v = first + k * inc; if (inc > 0 ? v > last + 1e-9 : v < last - 1e-9) break; out.push(fmt ? sprintf(fmt, [v]) : v.toFixed(dec)); if (out.length > 1e6) break }
    const w = wide ? Math.max(...out.map((s) => s.length)) : 0
    if (out.length) c.out(out.map((s) => (s.startsWith('-') ? '-' + s.slice(1).padStart(w - 1, '0') : s.padStart(w, '0'))).join(sep) + '\n')
    return 0
  },
  date(c) {
    let d = c.sh.now(), fmt = '%a %b %e %H:%M:%S UTC %Y'
    for (let i = 0; i < c.args.length; i++) {
      const a = c.args[i], m = /^(?:-d|--date=)(.*)$/s.exec(a)
      if (m) { const s = m[1] || (a === '-d' ? c.args[++i] ?? '' : ''); const p = parseDate(s, d); if (!p) { c.err(`invalid date '${s}'`); return 1 } d = p }
      else if (a.startsWith('+')) fmt = a.slice(1)
      else if (a === '-I') fmt = '%F'
      else if (a === '-r') i++
      else if (a !== '-u' && a !== '--utc') return c.fatal(`${a} is not supported`)
    }
    c.out(strftime(fmt, d) + '\n')
    return 0
  },
  cal(c) { const d = c.sh.now(); c.out(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}\n`); return 0 },
  expr(c) {
    const a = c.args
    let i = 0
    const num = (s: string) => { if (!/^-?\d+$/.test(s)) throw new Error('non-integer argument'); return parseInt(s, 10) }
    const truth = (s: string) => s !== '' && s !== '0'
    const level = (n: number): string => {
      if (n === 5) {
        const t = a[i++]
        if (t === undefined) throw new Error('syntax error')
        if (t === '(') { const v = level(0); i++; return v }
        if (t === 'length') return String([...a[i++]].length)
        if (t === 'substr') { const s = a[i++], p = +a[i++], l = +a[i++]; return s.substr(p - 1, l) }
        if (t === 'index') { const s = a[i++], set = a[i++]; return String([...s].findIndex((x) => set.includes(x)) + 1) }
        return t
      }
      let l = level(n + 1)
      const ops = [['|'], ['&'], ['=', '==', '!=', '<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']][n]
      while (i < a.length && ops.includes(a[i])) {
        const op = a[i++], r = level(n + 1)
        if (op === '|') l = truth(l) ? l : r
        else if (op === '&') l = truth(l) && truth(r) ? l : '0'
        else if (n === 2) { const nn = /^-?\d+$/.test(l) && /^-?\d+$/.test(r), x = nn ? +l : l, y = nn ? +r : r; l = (op === '=' || op === '==' ? x === y : op === '!=' ? x !== y : op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y) ? '1' : '0' }
        else { const x = num(l), y = num(r); if ((op === '/' || op === '%') && !y) throw new Error('division by zero'); l = String(op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : op === '/' ? Math.trunc(x / y) : x % y) }
      }
      if (n === 4) while (a[i] === ':') { i++; const m = new RegExp('^(?:' + ereToJs(breToEre(level(5))) + ')').exec(l); l = m ? m[1] ?? String(m[0].length) : '0' }
      return l
    }
    try { const v = level(0); if (i < a.length) throw new Error('syntax error'); c.out(v + '\n'); return truth(v) ? 0 : 1 } catch (e) { return c.fatal((e as Error).message) }
  },
  bc(c) { try { c.out(bc(c.args.filter((a) => !a.startsWith('-')).map((f) => toText(c.vfs.read(f) ?? new Uint8Array())).join('\n') + '\n' + (c.hasStdin ? c.text() : ''), c.args.some((a) => /^-\w*l/.test(a)))); return 0 } catch (e) { return c.fatal((e as Error).message) } },
  xargs(c) {
    const a = [...c.args]
    let n = Infinity, repl = '', delim: string | null = null
    while (/^-/.test(a[0] ?? '')) { const f = a.shift()!; if (f.startsWith('-n')) n = +(f.slice(2) || a.shift()!); else if (f.startsWith('-I')) repl = f.slice(2) || a.shift()!; else if (f === '-0') delim = '\0'; else if (f.startsWith('-d')) delim = unescapeC(f.slice(2) || a.shift()!); else if (f.startsWith('-P')) { if (f === '-P') a.shift() } else if (f !== '-r' && f !== '-t') return c.fatal(`unknown option ${f}`) }
    const cmd = a.length ? a : ['echo'], text = c.text()
    const items = repl ? lines(text).map((l) => l.trim()).filter(Boolean) : delim !== null ? text.split(delim).filter(Boolean) : [...text.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
    let st = 0
    const run = (argv: string[]) => { const s = c.sh.run(argv[0], argv.slice(1), { ...c.io, stdin: null }); if (s) st = 123 }
    if (repl) for (const it of items) run(cmd.map((x) => x.split(repl).join(it)))
    else for (let i = 0; i < items.length; i += Math.min(n, 1e6)) run([...cmd, ...items.slice(i, i + Math.min(n, 1e6))])
    return st
  },
  env(c) { if (!c.args.length) { put(c, Object.entries(c.sh.env()).map(([k, v]) => `${k}=${v}`)); return 0 } const a = [...c.args]; const set: string[] = []; while (/^\w+=/.test(a[0] ?? '')) set.push(a.shift()!); return (() => { let st = 0; c.sh.subshell(() => { for (const s of set) { const i = s.indexOf('='); c.sh.set(s.slice(0, i), s.slice(i + 1)); c.sh.run('export', [s.slice(0, i)], c.io) } st = a.length ? c.sh.run(a[0], a.slice(1), c.io) : 0; c.sh.status = st }); return st })() },
  printenv(c) { const e = c.sh.env(); if (c.args[0]) { if (e[c.args[0]] === undefined) return 1; c.out(e[c.args[0]] + '\n') } else put(c, Object.entries(e).map(([k, v]) => `${k}=${v}`)); return 0 },
  uname(c) { c.out(c.args.includes('-m') ? 'wasm32\n' : 'Linux\n'); return 0 },
  hostname(c) { c.out('webgmt\n'); return 0 },
  whoami(c) { c.out('webgmt\n'); return 0 },
  nproc(c) { c.out('1\n'); return 0 },
  split(c) {
    const { o, rest, bad } = options(c, 'l:b:a:d')
    if (bad) return c.fatal(bad)
    const name = rest[0] ?? '-', pre = rest[1] ?? 'x', w = +(o.a ?? 2), d = name === '-' ? c.stdin() : c.vfs.read(name)
    if (!d) return c.fatal(`cannot open '${name}'`)
    const suffix = (k: number) => (o.d ? String(k).padStart(w, '0') : Array.from({ length: w }, (_, i) => String.fromCharCode(97 + (Math.floor(k / 26 ** (w - 1 - i)) % 26))).join(''))
    if (o.b) { const m = /^(\d+)([kKmM]?)$/.exec(o.b); const n = +(m?.[1] ?? 1) * (/k/i.test(m?.[2] ?? '') ? 1024 : /m/i.test(m?.[2] ?? '') ? 1048576 : 1); for (let i = 0, k = 0; i < d.length; i += n, k++) c.vfs.write(pre + suffix(k), d.slice(i, i + n)) }
    else { const l = lines(toText(d)), n = +(o.l ?? 1000); for (let i = 0, k = 0; i < l.length; i += n, k++) c.vfs.write(pre + suffix(k), toBytes(l.slice(i, i + n).join('\n') + '\n', d)) }
    return 0
  },
  gunzip(c) {
    const { o, rest, bad } = options(c, 'cfkdqv')
    if (bad) return c.fatal(bad)
    if (!rest.length) { try { c.bytes(gunzipSync(c.stdin())); return 0 } catch { return c.fatal('not in gzip format') } }
    for (const f of rest) {
      const d = c.vfs.read(f)
      if (!d) return c.fatal(`${f}: No such file or directory`)
      try { const u = gunzipSync(d); if (o.c) c.bytes(u); else { c.vfs.write(f.replace(/\.t?gz$/, ''), u); if (!o.k) c.vfs.remove(f) } } catch { return c.fatal(`${f}: not in gzip format`) }
    }
    return 0
  },
  zcat(c) { return COMMANDS.gunzip({ ...c, args: ['-c', ...c.args] }) },
  gzip(c) {
    const { o, rest, bad } = options(c, 'cfkdqv123456789')
    if (bad) return c.fatal(bad)
    if (o.d) return COMMANDS.gunzip({ ...c, args: c.args.map((a) => (/^-\w*d/.test(a) ? a.replace('d', '') || '-f' : a)).filter((a) => a !== '-') })
    if (!rest.length) { c.bytes(gzipSync(c.stdin())); return 0 }
    for (const f of rest) { const d = c.vfs.read(f); if (!d) return c.fatal(`${f}: No such file or directory`); const z = gzipSync(d); if (o.c) c.bytes(z); else { c.vfs.write(f + '.gz', z); if (!o.k) c.vfs.remove(f) } }
    return 0
  },
  unzip(c) {
    const { o, rest, bad } = options(c, 'opqnjd:l')
    if (bad) return c.fatal(bad)
    const d = c.vfs.read(rest[0] ?? '') ?? c.vfs.read((rest[0] ?? '') + '.zip')
    if (!d) return c.fatal(`cannot find ${rest[0]}`)
    const want = rest.slice(1).map((p) => globRegex(p))
    try {
      for (const [n, b] of Object.entries(unzipSync(d))) {
        if (n.endsWith('/') || (want.length && !want.some((r) => r.test(n)))) continue
        if (o.l) c.out(`${String(b.length).padStart(9)}  ${n}\n`); else if (o.p) c.bytes(b); else c.vfs.write((o.d ? o.d.replace(/\/$/, '') + '/' : '') + (o.j ? basename(n) : n), b)
      }
      return 0
    } catch (e) { return c.fatal((e as Error).message) }
  },
  od(c) { const f = c.args.filter((a) => !/^-/.test(a)); const d = f.length ? c.vfs.read(f[f.length - 1]) : c.stdin(); if (!d) return 1; for (let i = 0; i < d.length; i += 16) c.out(`${i.toString(8).padStart(7, '0')} ${Array.from(d.subarray(i, i + 16), (b) => b.toString(16).padStart(2, '0')).join(' ')}\n`); return 0 },
  iconv(c) {
    let from = 'utf-8', to = 'utf-8'
    const rest: string[] = []
    for (let i = 0; i < c.args.length; i++) { const a = c.args[i]; if (a.startsWith('-f')) from = a.slice(2) || c.args[++i]; else if (a.startsWith('-t')) to = a.slice(2) || c.args[++i]; else rest.push(a) }
    const d = rest.length ? c.vfs.read(rest[0]) : c.stdin()
    if (!d) return c.fatal(`cannot open ${rest[0]}`)
    let s: string
    try { s = new TextDecoder(from).decode(d) } catch { return c.fatal(`conversion from ${from} is not supported`) }
    if (/^utf-?8/i.test(to)) c.bytes(new TextEncoder().encode(s)); else c.bytes(Uint8Array.from(s, (x) => (x.charCodeAt(0) < 256 ? x.charCodeAt(0) : 63)))
    return 0
  },
  sleep: () => 0, chmod: () => 0, chown: () => 0, clear: () => 0, stty: () => 0,
  open: openUrl, 'xdg-open': openUrl, gv: () => 0, evince: () => 0, display: () => 0,   // the page shows the figures anyway
  ip: () => 0,   // network interfaces are not visible from a browser
  qrencode(c) {
    let outFile = '', level: 'L' | 'M' | 'Q' | 'H' = 'L', scale = 3, margin = 4
    const words: string[] = []
    for (let i = 0; i < c.args.length; i++) {
      const a = c.args[i]
      if (a === '-o') outFile = c.args[++i]
      else if (a === '-t') i++            // output type: EPS is the only one we emit
      else if (a === '-l') level = (c.args[++i] ?? 'L').toUpperCase() as typeof level
      else if (a === '-s') scale = +c.args[++i] || 3
      else if (a === '-m') margin = +c.args[++i] || 4
      else words.push(a)
    }
    const data = words.join(' ') || c.text().replace(/\n$/, '')
    if (!outFile) { c.err('only "-o file" output is supported'); return 1 }
    try { c.vfs.write(outFile, toBytes(qrEps(data, level, scale, margin))) } catch (e) { c.err((e as Error).message); return 1 }
    return 0
  },
  curl: unavailable('scripts cannot download files in a browser; upload the file to the project (@name files from the GMT server work)'),
  wget: unavailable('scripts cannot download files in a browser; upload the file to the project (@name files from the GMT server work)'),
}
COMMANDS.gawk = COMMANDS.mawk = COMMANDS.nawk = COMMANDS.awk
COMMANDS.egrep = (c) => COMMANDS.grep({ ...c, args: ['-E', ...c.args] })
COMMANDS.fgrep = (c) => COMMANDS.grep({ ...c, args: ['-F', ...c.args] })
COMMANDS.gsed = COMMANDS.sed
COMMANDS.time = (c) => c.sh.run(c.args[0], c.args.slice(1), c.io)
COMMANDS.nice = COMMANDS.nohup = COMMANDS.time

function headTail(c: Ctx, head: boolean): number {
  const a = c.args.map((x, i) => (/^-[nc]$/.test(c.args[i - 1] ?? '') ? x : /^-\d+$/.test(x) ? '-n' + x.slice(1) : !head && /^\+\d+$/.test(x) ? '-n' + x : x.replace(/^--lines=/, '-n').replace(/^--bytes=/, '-c')))
  const { o, rest, bad } = options({ ...c, args: a } as Ctx, 'n:c:qvf')
  if (bad) return c.fatal(bad)
  const spec = o.c ?? o.n ?? '10', n = Math.abs(parseInt(spec, 10)), sign = spec[0]
  const cut = <T,>(l: ArrayLike<T> & { slice(a?: number, b?: number): ArrayLike<T> }) => (head ? (sign === '-' ? l.slice(0, Math.max(0, l.length - n)) : l.slice(0, n)) : sign === '+' ? l.slice(Math.max(0, n - 1)) : n ? l.slice(-n) : l.slice(0, 0))
  if (o.c) {
    if (head && sign !== '-' && rest.length === 1 && /^\/dev\/(u?random|zero)$/.test(rest[0])) {
      const buf = new Uint8Array(n)
      if (rest[0] !== '/dev/zero') for (let i = 0; i < buf.length; i += 65536) globalThis.crypto.getRandomValues(buf.subarray(i, Math.min(i + 65536, buf.length)))
      c.bytes(buf)
      return 0
    }
    const d = rest.length ? concat(rest.map((f) => c.vfs.read(f) ?? new Uint8Array())) : c.stdin()
    c.bytes(cut(d) as Uint8Array)
    return 0
  }
  const f = inputs(c, rest)
  if (!f) return 1
  f.forEach((x, i) => { if (f.length > 1 && !o.q) c.out(`${i ? '\n' : ''}==> ${x.name} <==\n`); put(c, cut(lines(x.text)) as string[]) })
  return 0
}
