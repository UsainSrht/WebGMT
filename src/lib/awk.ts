/** An AWK interpreter: the POSIX language (user functions, all loops, getline, printf, arrays, output to files and
 *  commands) plus the gawk functions scripts use most (strftime, systime, gensub, tolower ...).
 *  Not supported: `"command" | getline` and system(), which would have to wait for the shell. */

type Val = number | string | { s: string; n: number }   // {s,n} = "strnum" (input that looks numeric)

const NUM_RE = /^\s*[-+]?(\d+\.?\d*([eE][-+]?\d+)?|\.\d+([eE][-+]?\d+)?|inf|nan)\s*$/i

const isStrnum = (v: Val): v is { s: string; n: number } => typeof v === 'object'
function toNum(v: Val): number {
  if (typeof v === 'number') return v
  if (isStrnum(v)) return v.n
  const m = /^\s*[-+]?(\d+\.?\d*([eE][-+]?\d+)?|\.\d+([eE][-+]?\d+)?)/.exec(v)
  return m ? parseFloat(m[0]) : /^\s*[-+](nan|inf)/i.test(v) ? (/nan/i.test(v) ? NaN : v.trim()[0] === '-' ? -Infinity : Infinity) : 0
}
const special = (n: number) => (Number.isNaN(n) ? 'nan' : n > 0 ? 'inf' : '-inf')
function numToStr(n: number, fmt = '%.6g'): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return String(n === 0 ? 0 : n)
  return Number.isFinite(n) ? sprintf(fmt, [n]) : special(n)
}
const toStr = (v: Val): string => (typeof v === 'string' ? v : typeof v === 'number' ? numToStr(v) : v.s)
const toBool = (v: Val): boolean => (typeof v === 'number' ? v !== 0 : isStrnum(v) ? v.n !== 0 : v !== '')
const mkField = (s: string): Val => (NUM_RE.test(s) ? { s, n: /[a-z]/i.test(s.replace(/e/i, '')) ? toNum(s.trim().replace(/^(?![-+])/, '+')) : parseFloat(s) } : s)

export function sprintf(fmt: string, args: (Val | undefined)[]): string {
  let ai = 0
  return fmt.replace(/%([-+ 0#']*)(\*|\d+)?(?:\.(\*|\d*))?[hlLqjzt]*([diouxXeEfFgGcsb%])/g, (_m, flags0: string, w: string, p: string, conv: string) => {
    if (conv === '%') return '%'
    let flags = flags0
    const next = (): Val => args[ai++] ?? ''
    let width = w === '*' ? toNum(next()) : w ? +w : 0
    if (width < 0) { flags += '-'; width = -width }
    const prec = p === '*' ? toNum(next()) : p !== undefined ? +p : undefined
    let s: string
    const v = next()
    const signed = (n: number, t: string) => ((n >= 0 && !Object.is(n, -0)) && flags.includes('+') ? '+' + t : (n >= 0 && !Object.is(n, -0)) && flags.includes(' ') ? ' ' + t : t)
    const n = conv === 's' || conv === 'c' || conv === 'b' ? 0 : toNum(v)
    if (!Number.isFinite(n)) s = signed(Number.isNaN(n) ? 0 : n, special(n))
    else switch (conv) {
      case 'd': case 'i': { const t = Math.trunc(n); let d = Math.abs(t) < 1e21 ? String(Math.abs(t)) : BigInt(Math.abs(t)).toString(); if (prec !== undefined) d = d.padStart(prec, '0'); s = signed(t < 0 ? t : 0, (t < 0 ? '-' : '') + d); break }
      case 'o': s = (Math.trunc(n) >>> 0).toString(8); break
      case 'u': s = String(Math.trunc(n) < 0 ? BigInt.asUintN(64, BigInt(Math.trunc(n))) : Math.trunc(n)); break
      case 'x': s = BigInt.asUintN(64, BigInt(Math.trunc(n))).toString(16); if (flags.includes('#') && n) s = '0x' + s; break
      case 'X': s = BigInt.asUintN(64, BigInt(Math.trunc(n))).toString(16).toUpperCase(); break
      case 'e': case 'E': s = signed(n, expo(n, prec ?? 6)); if (conv === 'E') s = s.toUpperCase(); break
      case 'f': case 'F': s = signed(n, fixed(n, prec ?? 6)); break
      case 'g': case 'G': {
        const P = prec === 0 ? 1 : prec ?? 6
        if (n === 0) s = Object.is(n, -0) ? '-0' : '0'
        else {
          const exp = +n.toExponential(P - 1).split('e')[1]   // the exponent after rounding
          const trim = (t: string) => (flags.includes('#') || !t.includes('.') ? t : t.replace(/\.?0+$/, ''))
          if (exp < -4 || exp >= P) { const [m, x] = expo(n, P - 1).split('e'); s = trim(m) + 'e' + x } else s = trim(fixed(n, P - 1 - exp))
        }
        s = signed(n, conv === 'G' ? s.toUpperCase() : s)
        break
      }
      case 'c': s = typeof v === 'number' ? String.fromCharCode(v) : toStr(v).charAt(0); break
      default: s = toStr(v); if (prec !== undefined) s = s.slice(0, prec)
    }
    if (s.length < width) {
      if (flags.includes('-')) s = s.padEnd(width)
      else if (flags.includes('0') && conv !== 's' && conv !== 'c' && Number.isFinite(n) && !(prec !== undefined && /[dioux]/i.test(conv))) { const sign = /^[-+ ]/.test(s) ? s[0] : ''; s = sign + s.slice(sign.length).padStart(width - sign.length, '0') }
      else s = s.padStart(width)
    }
    return s
  })
}
const expo = (n: number, p: number) => n.toExponential(Math.min(100, p)).replace(/e([+-])(\d)$/, 'e$10$2')
/** toFixed that rounds the exact binary value (as C does) and works beyond 1e21. */
function fixed(n: number, p: number): string {
  if (Math.abs(n) >= 1e21) return BigInt(n).toString() + (p ? '.' + '0'.repeat(p) : '')
  const s = Math.min(100, p) === p ? n.toFixed(p) : n.toFixed(100).padEnd(p, '0')
  return n < 0 || Object.is(n, -0) ? (s.startsWith('-') ? s : '-' + s) : s
}

// ---------------------------------------------------------------- lexer
interface Tok { t: 'num' | 'str' | 're' | 'id' | 'func' | 'op' | 'nl' | 'eof'; v: string; n?: number; sp?: boolean }

const KEYWORDS = new Set(['BEGIN', 'END', 'function', 'func', 'if', 'else', 'while', 'for', 'do', 'break', 'continue', 'next', 'nextfile', 'exit', 'return', 'delete', 'in', 'getline', 'print', 'printf'])
const BUILTIN = new Set(['length', 'substr', 'index', 'split', 'sub', 'gsub', 'gensub', 'match', 'sprintf', 'sin', 'cos', 'atan2', 'exp', 'log', 'sqrt', 'int', 'rand', 'srand', 'tolower', 'toupper', 'system', 'close', 'fflush', 'systime', 'strftime', 'mktime', 'and', 'or', 'xor', 'lshift', 'rshift', 'asort', 'asorti'])

function lex(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  let prev: Tok | null = null
  const push = (t: Tok) => { out.push(t); prev = t }
  const regexAllowed = () => !prev || prev.t === 'nl' || (prev.t === 'op' && !/^([)\]$]|\+\+|--)$/.test(prev.v)) || (prev.t === 'id' && KEYWORDS.has(prev.v))
  while (i < src.length) {
    const c = src[i]
    if (c === '\n') { push({ t: 'nl', v: '\n' }); i++; continue }
    if (/[ \t\r]/.test(c)) { i++; continue }
    if (c === '\\' && /^\\\r?\n/.test(src.slice(i, i + 3))) { i = src.indexOf('\n', i) + 1; continue }
    if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (/\d/.test(c) || (c === '.' && /\d/.test(src[i + 1] ?? ''))) {
      const m = /^(0[xX][0-9a-fA-F]+|\d+\.?\d*([eE][-+]?\d+)?|\.\d+([eE][-+]?\d+)?)/.exec(src.slice(i))!
      push({ t: 'num', v: m[0], n: Number(m[0]) }); i += m[0].length; continue
    }
    if (c === '"') {
      let s = ''; i++
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\') {
          const n = src[++i], oct = /^[0-7]{1,3}/.exec(src.slice(i, i + 3))
          if (oct) { s += String.fromCharCode(parseInt(oct[0], 8)); i += oct[0].length - 1 } else s += n === '\n' ? '' : ({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '"': '"', '\\': '\\', '/': '/' } as Record<string, string>)[n] ?? '\\' + n
        } else s += src[i]
        i++
      }
      if (i >= src.length) throw new Error('awk: unterminated string')
      i++; push({ t: 'str', v: s }); continue
    }
    if (c === '/' && regexAllowed()) {
      let s = '', cls = false; i++
      while (i < src.length && (src[i] !== '/' || cls)) {
        if (src[i] === '\n') throw new Error('awk: unterminated regular expression')
        if (src[i] === '\\') { s += src[i + 1] === '/' ? '/' : src[i] + src[i + 1]; i += 2; continue }
        if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false
        s += src[i++]
      }
      i++; push({ t: 're', v: s }); continue
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_]\w*/.exec(src.slice(i))![0]
      i += m.length
      // a user function's name is directly followed by "("; `a (b)` is a concatenation
      push({ t: !KEYWORDS.has(m) && !BUILTIN.has(m) && src[i] === '(' ? 'func' : 'id', v: m === 'func' ? 'function' : m }); continue
    }
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2)
    if (three === '**=') { push({ t: 'op', v: '^=' }); i += 3; continue }
    if (['&&', '||', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '%=', '^=', '++', '--', '!~', '**', '>>'].includes(two)) { push({ t: 'op', v: two === '**' ? '^' : two }); i += 2; continue }
    push({ t: 'op', v: c }); i++
  }
  out.push({ t: 'eof', v: '' })
  return out
}

const reCache = new Map<string, RegExp>()
const CLASSES: Record<string, string> = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', blank: ' \\t', punct: '!-\\/:-@\\[-`{-~', xdigit: '0-9A-Fa-f', print: ' -~', graph: '!-~', cntrl: '\\x00-\\x1f' }
/** An extended regular expression as a JavaScript one. */
function regex(src: string, flags = ''): RegExp {
  const key = flags + '/' + src
  let r = reCache.get(key)
  if (!r) {
    const js = src.replace(/\[:(\w+):\]/g, (m, c: string) => CLASSES[c] ?? m).replace(/\[\]/g, '[\\]').replace(/\[\^\]/g, '[^\\]').replace(/\\[<>y]/g, '\\b')
      .replace(/(^|[^\\])\{(?!\d+(,\d*)?\})/g, '$1\\{')
    r = new RegExp(js, flags)
    reCache.set(key, r)
  }
  r.lastIndex = 0
  return r
}

// ---------------------------------------------------------------- runtime
type Arr = Map<string, Val>
/** Where a variable lives: a global slot, or a slot of the function call in progress. */
interface Cell { v: Val | undefined; a: Arr | undefined }
interface Env {
  globals: Cell[]
  frame: Cell[]
  fields: string[]       // fields[0] is $0
  io: AwkIO
}
type Expr = (e: Env) => Val
type Stmt = (e: Env) => void
interface LV { get: Expr; set: (e: Env, v: Val) => void }

const BREAK = Symbol('break'), CONTINUE = Symbol('continue'), NEXT = Symbol('next'), NEXTFILE = Symbol('nextfile')
class Exit { constructor(public status: number) {} }
class Return { constructor(public v: Val) {} }

/** The output and input side of a running program. */
interface AwkIO {
  out(s: string): void
  redirect(kind: '>' | '>>' | '|', target: string, s: string): void
  close(name: string): number
  /** the next line of the main input */
  mainLine(): string | null
  fileLine(name: string): string | null | undefined
}

interface Func { params: string[]; body: Stmt; name: string }

class Parser {
  p = 0
  globals = new Map<string, number>()
  funcs = new Map<string, Func>()
  private locals: Map<string, number> | null = null
  constructor(private toks: Tok[]) {}

  slot(name: string): number { let i = this.globals.get(name); if (i === undefined) { i = this.globals.size; this.globals.set(name, i) } return i }
  private cell(name: string): (e: Env) => Cell {
    const l = this.locals?.get(name)
    if (l !== undefined) return (e) => e.frame[l]
    const g = this.slot(name)
    return (e) => (e.globals[g] ??= { v: undefined, a: undefined })
  }
  private arr(name: string): (e: Env) => Arr { const c = this.cell(name); return (e) => (c(e).a ??= new Map()) }

  peek() { return this.toks[this.p] }
  isOp(v: string) { const t = this.peek(); return t.t === 'op' && t.v === v }
  isId(v: string) { const t = this.peek(); return t.t === 'id' && t.v === v }
  eatOp(v: string) { if (this.isOp(v)) { this.p++; return true } return false }
  expectOp(v: string) { if (!this.eatOp(v)) throw new Error(`awk: syntax error, expected '${v}' near '${this.near()}'`) }
  near() { const t = this.peek(); return t.t === 'nl' ? 'end of line' : t.v || 'end of program' }
  skipNl() { while (this.peek().t === 'nl') this.p++ }
  skipEnd() { while (this.peek().t === 'nl' || this.isOp(';')) this.p++ }

  parseProgram() {
    const begin: Stmt[] = [], end: Stmt[] = [], rules: { pat: Expr | null; to: Expr | null; act: Stmt | null; on: boolean }[] = []
    this.skipEnd()
    while (this.peek().t !== 'eof') {
      if (this.isId('BEGIN')) { this.p++; this.skipNl(); begin.push(this.block()) }
      else if (this.isId('END')) { this.p++; this.skipNl(); end.push(this.block()) }
      else if (this.isId('function')) {
        this.p++
        const name = this.toks[this.p++].v
        this.expectOp('(')
        const params: string[] = []
        while (!this.isOp(')')) { this.skipNl(); params.push(this.toks[this.p++].v); this.eatOp(','); this.skipNl() }
        this.expectOp(')'); this.skipNl()
        const f: Func = { params, body: () => {}, name }
        this.funcs.set(name, f)
        this.locals = new Map(params.map((p, i) => [p, i]))
        f.body = this.block()
        this.locals = null
      } else {
        const pat = this.isOp('{') ? null : this.expr()
        let to: Expr | null = null
        if (pat && this.eatOp(',')) { this.skipNl(); to = this.expr() }
        rules.push({ pat, to, act: this.isOp('{') ? this.block() : null, on: false })
      }
      this.skipEnd()
    }
    return { begin, end, rules }
  }
  block(): Stmt {
    this.expectOp('{')
    const stmts: Stmt[] = []
    this.skipEnd()
    while (!this.isOp('}')) {
      if (this.peek().t === 'eof') throw new Error('awk: missing }')
      stmts.push(this.stmt()); this.skipEnd()
    }
    this.p++
    if (stmts.length === 1) return stmts[0]
    return (e) => { for (let i = 0; i < stmts.length; i++) stmts[i](e) }
  }
  /** The body of if/while/for: a block, one statement, or nothing (";"). */
  body(): Stmt {
    this.skipNl()
    if (this.eatOp(';')) return () => {}
    return this.isOp('{') ? this.block() : this.stmt()
  }
  private paren(): Expr { this.expectOp('('); this.skipNl(); const c = this.expr(); this.skipNl(); this.expectOp(')'); return c }
  private stop() { return this.peek().t === 'nl' || this.peek().t === 'eof' || this.isOp(';') || this.isOp('}') }

  stmt(): Stmt {
    const t = this.peek()
    if (this.isOp('{')) return this.block()
    if (t.t === 'id') switch (t.v) {
      case 'print': case 'printf': return this.print(t.v)
      case 'if': {
        this.p++
        const c = this.paren(), th = this.body()
        const save = this.p
        this.skipEnd()
        if (this.isId('else')) { this.p++; const el = this.body(); return (e) => (toBool(c(e)) ? th(e) : el(e)) }
        this.p = save
        return (e) => { if (toBool(c(e))) th(e) }
      }
      case 'while': { this.p++; const c = this.paren(); if (this.eatOp(';')) return loop(c, () => {}); return loop(c, this.body()) }
      case 'do': {
        this.p++
        const body = this.body()
        this.skipEnd()
        if (!this.isId('while')) throw new Error("awk: 'while' expected after do")
        this.p++
        const c = this.paren()
        return (e) => { let first = true; loop((x) => (first ? ((first = false), 1) : c(x)), body)(e) }
      }
      case 'for': {
        this.p++; this.expectOp('(')
        const [k, inn, arr, close] = this.toks.slice(this.p, this.p + 4)
        if (k.t === 'id' && inn.t === 'id' && inn.v === 'in' && arr.t === 'id' && close.t === 'op' && close.v === ')') {
          this.p += 4
          const v = this.cell(k.v), a = this.arr(arr.v), body = this.body()
          return (e) => { const keys = [...a(e).keys()]; for (const key of keys) { v(e).v = mkField(key); try { body(e) } catch (x) { if (x === CONTINUE) continue; if (x === BREAK) break; throw x } } }
        }
        const init = this.isOp(';') ? null : this.simple(); this.expectOp(';'); this.skipNl()
        const cond = this.isOp(';') ? null : this.expr(); this.expectOp(';'); this.skipNl()
        const inc = this.isOp(')') ? null : this.simple(); this.expectOp(')')
        const run = loop(cond, this.body(), inc)
        return init ? (e) => { init(e); run(e) } : run
      }
      case 'break': this.p++; return () => { throw BREAK }
      case 'continue': this.p++; return () => { throw CONTINUE }
      case 'next': this.p++; return () => { throw NEXT }
      case 'nextfile': this.p++; return () => { throw NEXTFILE }
      case 'exit': { this.p++; const c = this.stop() ? null : this.expr(); return (e) => { throw new Exit(c ? Math.trunc(toNum(c(e))) & 255 : -1) } }
      case 'return': { this.p++; const x = this.stop() ? null : this.expr(); return (e) => { throw new Return(x ? x(e) : '') } }
      case 'delete': return this.simple()
    }
    return this.simple()
  }
  /** An expression, `delete` or print used as a statement. */
  private simple(): Stmt {
    if (this.isId('delete')) {
      this.p++
      const a = this.arr(this.toks[this.p++].v)
      if (this.eatOp('[')) { const k = this.subscript(); return (e) => { a(e).delete(k(e)) } }
      return (e) => { a(e).clear() }
    }
    if (this.isId('print') || this.isId('printf')) return this.print(this.peek().v)
    const x = this.expr()
    return (e) => { x(e) }
  }
  private print(kind: string): Stmt {
    this.p++
    let args: Expr[] = []
    const isEnd = () => this.stop() || this.isOp('>') || this.isOp('>>') || this.isOp('|')
    if (!isEnd()) {
      // print (a, b) > "file": the parentheses belong to the statement when nothing but a redirection follows
      const save = this.p
      if (this.eatOp('(')) {
        this.skipNl()
        do { this.skipNl(); args.push(this.expr()) } while (this.eatOp(','))
        this.skipNl()
        if (!this.eatOp(')') || !isEnd()) { this.p = save; args = [] }
      }
      if (!args.length) do { this.skipNl(); args.push(this.expr(true)) } while (this.eatOp(','))
    }
    let kindOut: '>' | '>>' | '|' | null = null, target: Expr | null = null
    for (const op of ['>', '>>', '|'] as const) if (this.eatOp(op)) { kindOut = op; target = this.concat(true); break }
    const ofs = this.slot('OFS'), ors = this.slot('ORS'), ofmt = this.slot('OFMT')
    const text = (e: Env): string => {
      if (kind === 'printf') { const [f, ...rest] = args.map((a) => a(e)); return sprintf(toStr(f ?? ''), rest) }
      const end = toStr(e.globals[ors]?.v ?? '\n')
      if (!args.length) return e.fields[0] + end
      const show = (v: Val) => (typeof v === 'number' ? numToStr(v, toStr(e.globals[ofmt]?.v ?? '%.6g')) : toStr(v))
      let s = show(args[0](e))
      for (let i = 1; i < args.length; i++) s += toStr(e.globals[ofs]?.v ?? ' ') + show(args[i](e))
      return s + end
    }
    return kindOut && target ? (e) => { const s = text(e); e.io.redirect(kindOut!, toStr(target!(e)), s) } : (e) => { e.io.out(text(e)) }
  }

  // ---- expressions; noGt: inside print, where > is a redirection
  lastLv: LV | null = null
  expr(noGt = false): Expr { return this.ternary(noGt) }
  private ternary(noGt: boolean): Expr {
    const c = this.or(noGt)
    if (this.isOp('?')) { this.p++; this.skipNl(); const a = this.ternary(noGt); this.skipNl(); this.expectOp(':'); this.skipNl(); const b = this.ternary(noGt); this.lastLv = null; return (e) => (toBool(c(e)) ? a(e) : b(e)) }
    return this.assignment(c, noGt)
  }
  private assignment(c: Expr, noGt: boolean): Expr {
    const t = this.peek(), lv = this.lastLv
    if (t.t !== 'op' || !lv || !/^(=|\+=|-=|\*=|\/=|%=|\^=)$/.test(t.v)) return c
    this.p++; this.skipNl()
    const rhs = this.ternary(noGt), op = t.v
    this.lastLv = null
    if (op === '=') return (e) => { const v = rhs(e); lv.set(e, v); return v }
    return (e) => { const r = toNum(rhs(e)), v = arith(op[0], toNum(lv.get(e)), r); lv.set(e, v); return v }
  }
  private or(noGt: boolean): Expr { let l = this.and(noGt); while (this.isOp('||')) { this.p++; this.skipNl(); const a = l, r = this.and(noGt); l = (e) => (toBool(a(e)) || toBool(r(e)) ? 1 : 0) } return l }
  private and(noGt: boolean): Expr { let l = this.inArr(noGt); while (this.isOp('&&')) { this.p++; this.skipNl(); const a = l, r = this.inArr(noGt); l = (e) => (toBool(a(e)) && toBool(r(e)) ? 1 : 0) } return l }
  private inArr(noGt: boolean): Expr {
    let l = this.match(noGt)
    while (this.isId('in')) { this.p++; const k = l, a = this.arr(this.toks[this.p++].v); this.lastLv = null; l = (e) => (a(e).has(toStr(k(e))) ? 1 : 0) }
    return l
  }
  private match(noGt: boolean): Expr {
    let l = this.cmp(noGt)
    while (this.isOp('~') || this.isOp('!~')) {
      const neg = this.peek().v === '!~'
      this.p++
      const a = l, t = this.peek(), lit = t.t === 're' ? t.v : null
      const r = this.cmp(noGt)
      this.lastLv = null
      l = (e) => { const s = toStr(a(e)); return regex(lit ?? toStr(r(e))).test(s) !== neg ? 1 : 0 }
    }
    return l
  }
  private cmp(noGt: boolean): Expr {
    const l = this.concat(noGt)
    const t = this.peek()
    if (t.t === 'op' && ['<', '<=', '==', '!=', '>=', '>'].includes(t.v) && !(noGt && t.v === '>')) {
      this.p++
      const r = this.concat(noGt), op = t.v
      this.lastLv = null
      return (e) => {
        const a = l(e), b = r(e)
        const numeric = typeof a !== 'string' && typeof b !== 'string'
        // a variable that was never set compares as 0 with numbers
        const x: number | string = numeric || (UNSET === a && typeof b !== 'string') ? toNum(a) : toStr(a), y: number | string = numeric || (UNSET === b && typeof a !== 'string') ? toNum(b) : toStr(b)
        return (op === '<' ? x < y : op === '<=' ? x <= y : op === '==' ? x === y : op === '!=' ? x !== y : op === '>=' ? x >= y : x > y) ? 1 : 0
      }
    }
    return l
  }
  private startsOperand() {
    const t = this.peek()
    if (t.t === 'num' || t.t === 'str' || t.t === 're' || t.t === 'func') return true
    if (t.t === 'id') return !KEYWORDS.has(t.v)
    return t.t === 'op' && ['$', '(', '!', '-', '+', '++', '--'].includes(t.v)
  }
  private concat(noGt: boolean): Expr {
    let l = this.add(noGt)
    while (this.startsOperand()) { const a = l, r = this.add(noGt); this.lastLv = null; l = (e) => { const s = toStr(a(e)); return s + toStr(r(e)) } }
    return l
  }
  private add(noGt: boolean): Expr {
    let l = this.mul(noGt)
    while (this.isOp('+') || this.isOp('-')) { const op = this.toks[this.p++].v, a = l, r = this.mul(noGt); this.lastLv = null; l = op === '+' ? (e) => { const x = toNum(a(e)); return x + toNum(r(e)) } : (e) => { const x = toNum(a(e)); return x - toNum(r(e)) } }
    return l
  }
  private mul(noGt: boolean): Expr {
    let l = this.unary(noGt)
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) { const op = this.toks[this.p++].v, a = l, r = this.unary(noGt); this.lastLv = null; l = (e) => { const x = toNum(a(e)); return arith(op, x, toNum(r(e))) } }
    return l
  }
  private unary(noGt: boolean): Expr {
    for (const op of ['!', '-', '+']) {
      if (!this.eatOp(op)) continue
      const x = this.unary(noGt)
      this.lastLv = null
      return op === '!' ? (e) => (toBool(x(e)) ? 0 : 1) : op === '-' ? (e) => -toNum(x(e)) : (e) => toNum(x(e))
    }
    return this.pow(noGt)
  }
  private pow(noGt: boolean): Expr {
    const base = this.post(noGt)
    if (!this.eatOp('^')) return base
    const ex = this.unary(noGt)
    this.lastLv = null
    return (e) => toNum(base(e)) ** toNum(ex(e))
  }
  private post(noGt: boolean): Expr {
    this.lastLv = null
    let x = this.primary(noGt)
    const lv = this.lastLv as LV | null
    if (lv && (this.isOp('++') || this.isOp('--'))) {
      const inc = this.toks[this.p++].v === '++' ? 1 : -1
      this.lastLv = null
      return (e) => { const o = toNum(lv.get(e)); lv.set(e, o + inc); return o }
    }
    if (this.isOp('|') && this.toks[this.p + 1].t === 'id' && this.toks[this.p + 1].v === 'getline') throw new Error('awk: "command" | getline is not supported here; use a shell pipeline instead')
    this.lastLv = lv
    void (x = x)
    return x
  }
  /** One or more comma-separated subscripts up to "]", joined with SUBSEP. */
  private subscript(): (e: Env) => string {
    const ks: Expr[] = []
    do { ks.push(this.expr()) } while (this.eatOp(','))
    this.expectOp(']')
    this.lastLv = null
    if (ks.length === 1) return (e) => toStr(ks[0](e))
    const sep = this.slot('SUBSEP')
    return (e) => ks.map((k) => toStr(k(e))).join(toStr(e.globals[sep]?.v ?? '\x1c'))
  }
  private primary(noGt: boolean): Expr {
    const t = this.peek()
    this.lastLv = null
    if (t.t === 'num') { this.p++; const n = t.n!; return () => n }
    if (t.t === 'str') { this.p++; const s = t.v; return () => s }
    if (t.t === 're') { this.p++; const s = t.v; return (e) => (regex(s).test(e.fields[0]) ? 1 : 0) }
    if (t.t === 'op') {
      if (t.v === '(') {
        this.p++; this.skipNl()
        const x = this.expr()
        this.skipNl()
        if (this.isOp(',')) {   // (i, j) in array
          const ks = [x]
          while (this.eatOp(',')) { this.skipNl(); ks.push(this.expr()) }
          this.expectOp(')')
          const sep = this.slot('SUBSEP')
          return (e) => ks.map((k) => toStr(k(e))).join(toStr(e.globals[sep]?.v ?? '\x1c'))
        }
        this.expectOp(')'); this.lastLv = null
        return x
      }
      if (t.v === '$') {
        this.p++
        const idx = this.isOp('++') || this.isOp('--') || this.isOp('-') ? this.unary(noGt) : this.primary(noGt)
        const at = (e: Env) => { const i = Math.trunc(toNum(idx(e))); if (i < 0) throw new Error('awk: attempt to access field ' + i); return i }
        const get: Expr = (e) => { const s = e.fields[at(e)]; return s === undefined ? '' : mkField(s) }
        this.lastLv = { get, set: (e, v) => this.setField(e, at(e), toStr(v)) }
        return get
      }
      if (t.v === '++' || t.v === '--') {
        this.p++
        const inc = t.v === '++' ? 1 : -1
        this.primary(noGt)
        const lv = this.lastLv as LV | null
        if (!lv) throw new Error('awk: ++/-- needs a variable')
        this.lastLv = null
        return (e) => { const n = toNum(lv.get(e)) + inc; lv.set(e, n); return n }
      }
      if (t.v === '-' || t.v === '+' || t.v === '!') return this.unary(noGt)
    }
    if (t.t === 'func') { this.p++; return this.userCall(t.v) }
    if (t.t === 'id') {
      this.p++
      if (t.v === 'getline') return this.getline()
      if (BUILTIN.has(t.v)) return this.call(t.v)
      if (KEYWORDS.has(t.v)) throw new Error(`awk: syntax error near '${t.v}'`)
      if (this.isOp('[')) {
        this.p++
        const arr = this.arr(t.v), k = this.subscript()
        const get: Expr = (e) => { const a = arr(e), key = k(e); const v = a.get(key); if (v === undefined) { a.set(key, UNSET); return UNSET } return v }
        this.lastLv = { get, set: (e, v) => { arr(e).set(k(e), v) } }
        return get
      }
      const c = this.cell(t.v), name = t.v
      if (name === 'NF' && !this.locals?.has('NF')) {
        const get: Expr = (e) => e.fields.length - 1
        this.lastLv = { get, set: (e, v) => { const n = Math.max(0, Math.trunc(toNum(v))); while (e.fields.length - 1 < n) e.fields.push(''); e.fields.length = n + 1; this.join(e) } }
        return get
      }
      const get: Expr = (e) => c(e).v ?? UNSET
      this.lastLv = { get, set: (e, v) => { c(e).v = v } }
      return get
    }
    throw new Error(`awk: syntax error near '${this.near()}'`)
  }
  /** getline, getline var, getline < file, getline var < file: 1, 0 at the end, -1 when the file is missing. */
  private getline(): Expr {
    let lv: LV | null = null
    if ((this.peek().t === 'id' && !KEYWORDS.has(this.peek().v)) || this.isOp('$')) { this.primary(true); lv = this.lastLv }
    const file = this.eatOp('<') ? this.primary(true) : null
    this.lastLv = null
    const nr = this.slot('NR'), fnr = this.slot('FNR')
    return (e) => {
      const l = file ? e.io.fileLine(toStr(file(e))) : e.io.mainLine()
      if (l === undefined) return -1
      if (l === null) return 0
      if (!file) for (const s of [nr, fnr]) { const c = (e.globals[s] ??= { v: 0, a: undefined }); c.v = toNum(c.v ?? 0) + 1 }
      if (lv) lv.set(e, mkField(l)); else this.record(e, l)
      return 1
    }
  }
  private userCall(name: string): Expr {
    this.expectOp('(')
    const args: { x: Expr; ref: ((e: Env) => Cell) | null }[] = []
    this.skipNl()
    while (!this.isOp(')')) {
      const t = this.peek(), after = this.toks[this.p + 1]
      // a bare name may be an array: pass its cell
      const ref = t.t === 'id' && !KEYWORDS.has(t.v) && !BUILTIN.has(t.v) && after.t === 'op' && (after.v === ',' || after.v === ')') ? this.cell(t.v) : null
      args.push({ x: this.expr(), ref })
      this.skipNl()
      if (!this.eatOp(',')) break
      this.skipNl()
    }
    this.expectOp(')')
    this.lastLv = null
    let depth = 0
    return (e) => {
      const f = this.funcs.get(name)
      if (!f) throw new Error(`awk: function ${name} is not defined`)
      if (++depth > 2000) throw new Error(`awk: ${name}: too much recursion`)
      const frame = f.params.map((_, i): Cell => {
        const a = args[i]
        if (!a) return { v: undefined, a: undefined }
        if (a.ref) { const c = a.ref(e); if (c.a || c.v === undefined) { c.a ??= new Map(); return { v: undefined, a: c.a } } return { v: c.v, a: undefined } }
        return { v: a.x(e), a: undefined }
      })
      const saved = e.frame
      e.frame = frame
      try { f.body(e); return UNSET } catch (x) { if (x instanceof Return) return x.v; throw x } finally { e.frame = saved; depth-- }
    }
  }
  private call(name: string): Expr {
    // `length` without parentheses
    if (!this.isOp('(')) { if (name === 'length') return (e) => [...e.fields[0]].length; throw new Error(`awk: '(' expected after ${name}`) }
    this.p++
    const args: Expr[] = [], lvs: (LV | null)[] = [], res: (string | null)[] = [], names: string[] = []
    this.skipNl()
    while (!this.isOp(')')) {
      const t = this.peek(), after = this.toks[this.p + 1]
      const alone = after.t === 'op' && (after.v === ',' || after.v === ')')
      res.push(t.t === 're' && alone ? t.v : null)
      names.push(t.t === 'id' && alone ? t.v : '')
      args.push(this.expr()); lvs.push(this.lastLv)
      this.skipNl()
      if (!this.eatOp(',')) break
      this.skipNl()
    }
    this.expectOp(')')
    this.lastLv = null
    const S = (i: number) => (e: Env) => toStr(args[i](e)), N = (i: number) => (e: Env) => toNum(args[i](e))
    const math = (f: (x: number) => number): Expr => { const x = N(0); return (e) => f(x(e)) }
    const fs = this.slot('FS')
    const re = (i: number) => (e: Env) => res[i] ?? toStr(args[i](e))
    const need = (n: number) => { if (args.length < n) throw new Error(`awk: ${name} needs ${n} arguments`) }
    switch (name) {
      case 'length': {
        if (!args.length) return (e) => [...e.fields[0]].length
        const c = names[0] ? this.cell(names[0]) : null, s = S(0)
        return (e) => { const a = c?.(e); return a?.a ? a.a.size : [...s(e)].length }
      }
      case 'substr': {
        need(2)
        return (e) => {
          const s = toStr(args[0](e)), m = toNum(args[1](e)), len = args[2] ? toNum(args[2](e)) : Infinity
          const from = Math.max(1, roundEven(m)), to = len === Infinity ? s.length + 1 : roundEven(m) + roundEven(len)
          return to > from ? s.slice(from - 1, to - 1) : ''
        }
      }
      case 'index': need(2); return (e) => toStr(args[0](e)).indexOf(toStr(args[1](e))) + 1
      case 'sqrt': return math(Math.sqrt)
      case 'sin': return math(Math.sin)
      case 'cos': return math(Math.cos)
      case 'exp': return math(Math.exp)
      case 'log': return math(Math.log)
      case 'int': return math(Math.trunc)
      case 'atan2': need(2); return (e) => { const y = toNum(args[0](e)); return Math.atan2(y, toNum(args[1](e))) }
      case 'rand': return () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; let t = seed; t ^= t >>> 15; t = Math.imul(t, 0x2c1b3c6d); t ^= t >>> 12; t = Math.imul(t, 0x297a2d39); t ^= t >>> 15; return (t >>> 0) / 4294967296 }
      case 'srand': return (e) => { const o = lastSeed; lastSeed = args.length ? toNum(args[0](e)) : Math.floor(Date.now() / 1000); seed = lastSeed >>> 0; return o }
      case 'tolower': { const s = S(0); return (e) => s(e).toLowerCase() }
      case 'toupper': { const s = S(0); return (e) => s(e).toUpperCase() }
      case 'sprintf': return (e) => { const [f, ...r] = args.map((a) => a(e)); return sprintf(toStr(f ?? ''), r) }
      case 'close': { const s = S(0); return (e) => e.io.close(s(e)) }
      case 'fflush': return () => 0
      case 'system': throw new Error('awk: system() is not supported; run the command from the script instead')
      case 'systime': return () => Math.floor(Date.now() / 1000)
      case 'mktime': { const s = S(0); return (e) => { const [y, mo, d, h, mi, se] = s(e).trim().split(/\s+/).map(Number); return Math.floor(Date.UTC(y, mo - 1, d, h, mi, se) / 1000) } }
      case 'strftime': return (e) => strftime(args[0] ? toStr(args[0](e)) : '%a %b %e %H:%M:%S UTC %Y', args[1] ? new Date(toNum(args[1](e)) * 1000) : new Date())
      case 'and': case 'or': case 'xor': return (e) => { const [a, b] = args.map((x) => BigInt(Math.trunc(toNum(x(e))))); return Number(name === 'and' ? a & b : name === 'or' ? a | b : a ^ b) }
      case 'lshift': return (e) => Math.trunc(toNum(args[0](e))) * 2 ** toNum(args[1](e))
      case 'rshift': return (e) => Math.floor(Math.trunc(toNum(args[0](e))) / 2 ** toNum(args[1](e)))
      case 'split': {
        need(2)
        const a = this.arr(names[1])
        return (e) => {
          const s = toStr(args[0](e)), parts = splitFields(s, args[2] ? re(2)(e) : toStr(e.globals[fs]?.v ?? ' '), res[2] !== null && res[2] !== undefined), m = a(e)
          m.clear()
          parts.forEach((p, i) => m.set(String(i + 1), mkField(p)))
          return parts.length
        }
      }
      case 'asort': case 'asorti': {
        const a = this.arr(names[0]), d = names[1] ? this.arr(names[1]) : a
        return (e) => {
          const v = name === 'asort' ? [...a(e).values()] : [...a(e).keys()] as Val[]
          v.sort((x, y) => (typeof x !== 'string' && typeof y !== 'string' ? toNum(x) - toNum(y) : typeof x !== 'string' ? -1 : typeof y !== 'string' ? 1 : x < y ? -1 : x > y ? 1 : 0))
          const m = d(e); m.clear(); v.forEach((x, i) => m.set(String(i + 1), x)); return v.length
        }
      }
      case 'match': {
        need(2)
        const st = this.slot('RSTART'), ln = this.slot('RLENGTH'), r = re(1), groups = names[2] ? this.arr(names[2]) : null
        return (e) => {
          const m = regex(r(e)).exec(toStr(args[0](e)))
          e.globals[st] = { v: m ? m.index + 1 : 0, a: undefined }; e.globals[ln] = { v: m ? m[0].length : -1, a: undefined }
          if (groups) { const g = groups(e); g.clear(); m?.forEach((x, i) => { if (x !== undefined) g.set(String(i), mkField(x)) }) }
          return m ? m.index + 1 : 0
        }
      }
      case 'sub': case 'gsub': {
        need(2)
        const r = re(0), lv: LV = lvs[2] ?? { get: (e) => e.fields[0], set: (e, v) => this.setField(e, 0, toStr(v)) }
        if (args[2] && !lvs[2]) throw new Error(`awk: the third argument of ${name} must be a variable or field`)
        return (e) => {
          const src = r(e), rep = toStr(args[1](e)), target = toStr(lv.get(e))
          let n = 0
          const next = target.replace(regex(src, name === 'gsub' ? 'g' : ''), (m) => { n++; return rep.replace(/\\\\&|\\&|&/g, (x) => (x === '&' ? m : x === '\\&' ? '&' : '\\' + m)) })
          if (n) lv.set(e, next)
          return n
        }
      }
      case 'gensub': {
        need(3)
        const r = re(0)
        return (e) => {
          const src = r(e), rep = toStr(args[1](e)), how = toStr(args[2](e)), target = args[3] ? toStr(args[3](e)) : e.fields[0]
          let k = 0
          return target.replace(regex(src, 'g'), (...m) => { k++; if (!/^[gG]/.test(how) && k !== +how) return m[0] as string; return rep.replace(/\\(\d)|\\\\|\\&|&/g, (x, d) => (d !== undefined ? (typeof m[+d] === 'string' ? (m[+d] as string) : '') : x === '&' ? (m[0] as string) : x.slice(1))) })
        }
      }
    }
    throw new Error(`awk: function ${name} is not supported`)
  }

  // ---- records and fields
  private fsSlot = -1
  record(e: Env, line: string) {
    if (this.fsSlot < 0) this.fsSlot = this.slot('FS')
    const f = splitFields(line, toStr(e.globals[this.fsSlot]?.v ?? ' '))
    f.unshift(line)
    e.fields = f
  }
  private join(e: Env) { const s = this.globals.get('OFS'); e.fields[0] = e.fields.slice(1).join(s === undefined ? ' ' : toStr(e.globals[s]?.v ?? ' ')) }
  setField(e: Env, i: number, s: string) {
    if (i === 0) { this.record(e, s); return }
    while (e.fields.length <= i) e.fields.push('')
    e.fields[i] = s
    this.join(e)
  }
}

/** The value of a variable that was never set: "" and 0 at the same time. */
const UNSET: Val = { s: '', n: 0 }
let seed = 0, lastSeed = 0
const roundEven = (x: number) => { const r = Math.round(x); return Math.abs(x % 1) === 0.5 && r % 2 ? r - 1 : r }

function arith(op: string, x: number, y: number): number {
  switch (op) {
    case '+': return x + y
    case '-': return x - y
    case '*': return x * y
    case '/': if (y === 0) throw new Error('awk: division by zero'); return x / y
    case '%': if (y === 0) throw new Error('awk: division by zero in %'); return x % y
    default: return x ** y
  }
}

function loop(cond: Expr | null, body: Stmt, inc: Stmt | null = null): Stmt {
  return (e) => {
    let n = 0
    while (!cond || toBool(cond(e))) {
      if (++n > 1e9) throw new Error('awk: loop limit exceeded')
      try { body(e) } catch (x) { if (x === BREAK) return; if (x !== CONTINUE) throw x }
      if (inc) inc(e)
    }
  }
}

function splitFields(line: string, fs: string, isRe = false): string[] {
  if (fs === ' ' && !isRe) { const t = line.trim(); return t === '' ? [] : t.split(/\s+/) }
  if (line === '') return []
  if (fs === '') return [...line]
  if (fs.length === 1 && fs !== '\\' && !isRe) return line.split(fs)
  return line.split(regex(fs.replace(/\((?!\?)/g, '(?:')))
}

export function strftime(fmt: string, d: Date): string {
  const p2 = (n: number) => String(n).padStart(2, '0')
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], mons = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  const h = d.getUTCHours(), doy = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 864e5) + 1
  const map: Record<string, () => string> = {
    a: () => days[d.getUTCDay()].slice(0, 3), A: () => days[d.getUTCDay()], b: () => mons[d.getUTCMonth()].slice(0, 3), B: () => mons[d.getUTCMonth()], h: () => mons[d.getUTCMonth()].slice(0, 3),
    d: () => p2(d.getUTCDate()), e: () => String(d.getUTCDate()).padStart(2), H: () => p2(h), I: () => p2(h % 12 || 12), k: () => String(h).padStart(2), M: () => p2(d.getUTCMinutes()), S: () => p2(d.getUTCSeconds()), p: () => (h < 12 ? 'AM' : 'PM'),
    Y: () => String(d.getUTCFullYear()), y: () => p2(d.getUTCFullYear() % 100), C: () => p2(Math.floor(d.getUTCFullYear() / 100)), m: () => p2(d.getUTCMonth() + 1), j: () => String(doy).padStart(3, '0'), u: () => String(d.getUTCDay() || 7), w: () => String(d.getUTCDay()),
    Z: () => 'UTC', z: () => '+0000', s: () => String(Math.floor(d.getTime() / 1000)), N: () => String(d.getUTCMilliseconds()).padStart(3, '0') + '000000', n: () => '\n', t: () => '\t', '%': () => '%',
    F: () => `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`, T: () => `${p2(h)}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`, R: () => `${p2(h)}:${p2(d.getUTCMinutes())}`, D: () => `${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())}/${p2(d.getUTCFullYear() % 100)}`,
  }
  return fmt.replace(/%([-_0]?)(.)/g, (m, f: string, c: string) => { const v = map[c]?.(); return v === undefined ? m : f === '-' ? v.replace(/^[0 ]+(?=.)/, '') : v })
}

export interface AwkOptions { fs?: string; vars?: Record<string, string> }
export interface AwkRun extends AwkOptions {
  /** main input: named files (null: standard input), read in order; `name=value` operands set variables */
  inputs: { name: string; read: () => string | undefined }[]
  env?: Record<string, string>
  readFile?: (name: string) => string | undefined
}
export interface AwkResult { out: string; status: number; files: { name: string; text: string; append: boolean }[]; pipes: { command: string; text: string }[] }

/** Runs a program; what it prints to files and commands is returned, not written. */
export function awk(program: string, run: AwkRun): AwkResult {
  const parser = new Parser(lex(program))
  const prog = parser.parseProgram()
  const out: string[] = []
  const files = new Map<string, { text: string[]; append: boolean }>(), pipes = new Map<string, string[]>()
  const reading = new Map<string, string[]>()
  let lines: string[] | null = null, pos = 0, input = 0
  const set = (n: string, v: Val) => { env.globals[parser.slot(n)] = { v, a: undefined } }
  const get = (n: string) => env.globals[parser.slot(n)]?.v
  const splitRecords = (t: string): string[] => {
    const rs = toStr(get('RS') ?? '\n')
    if (rs === '') return t.replace(/^\n+/, '').split(/\n{2,}/).filter((r) => r !== '')
    const r = rs === '\n' ? t.split('\n') : rs.length === 1 ? t.split(rs) : t.split(regex(rs))
    if (r[r.length - 1] === '' || (rs !== '\n' && r[r.length - 1] === '\n')) r.pop()
    return rs === '\n' && t.includes('\r') ? r.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)) : r
  }
  const mainLine = (): string | null => {
    for (;;) {
      if (lines && pos < lines.length) return lines[pos++]
      const src = run.inputs[input++]
      if (!src) return null
      const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(src.name)
      if (m) { set(m[1], mkField(m[2])); continue }
      const t = src.read()
      if (t === undefined) throw new Error(`awk: cannot open ${src.name} (No such file or directory)`)
      lines = splitRecords(t); pos = 0
      set('FILENAME', src.name === '-' ? '' : src.name); set('FNR', 0)
    }
  }
  const env: Env = {
    globals: [], frame: [], fields: [''],
    io: {
      out: (s) => { out.push(s) },
      redirect: (kind, target, s) => {
        if (kind === '|') { const p = pipes.get(target); if (p) p.push(s); else pipes.set(target, [s]); return }
        if (target === '/dev/stdout' || target === '-') { out.push(s); return }
        const f = files.get(target)
        if (f) f.text.push(s); else files.set(target, { text: [s], append: kind === '>>' })
      },
      close: (n) => (reading.delete(n) || files.has(n) || pipes.has(n) ? 0 : -1),
      mainLine,
      fileLine: (n) => {
        let l = reading.get(n)
        if (!l) {
          const written = files.get(n)
          const t = written && !written.append ? written.text.join('') : n === '-' ? undefined : run.readFile?.(n)
          if (t === undefined) return undefined
          l = splitRecords(t).reverse(); reading.set(n, l)
        }
        return l.length ? l.pop()! : null
      },
    },
  }
  for (const [n, v] of Object.entries({ FS: ' ', OFS: ' ', ORS: '\n', RS: '\n', SUBSEP: '\x1c', CONVFMT: '%.6g', OFMT: '%.6g' })) set(n, v)
  set('NR', 0); set('FNR', 0)
  if (run.fs !== undefined) set('FS', run.fs)
  for (const [k, v] of Object.entries(run.vars ?? {})) set(k, mkField(v.replace(/\\([nt\\])/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : '\\'))))
  env.globals[parser.slot('ENVIRON')] = { v: undefined, a: new Map(Object.entries(run.env ?? {}).map(([k, v]) => [k, mkField(v)])) }
  const operands = run.inputs.filter((i) => i.name !== '-').map((i) => i.name)
  env.globals[parser.slot('ARGV')] = { v: undefined, a: new Map([['0', 'awk' as Val], ...operands.map((n, i): [string, Val] => [String(i + 1), mkField(n)])]) }
  set('ARGC', operands.length + 1)

  let status = 0
  const guard = (f: () => void): boolean => { try { f(); return false } catch (x) { if (x instanceof Exit) { if (x.status >= 0) status = x.status; return true } if (x === NEXT || x === BREAK || x === CONTINUE) return false; throw x } }
  let done = prog.begin.some((b) => guard(() => b(env)))
  if (!done && (prog.rules.length || prog.end.length)) {
    const nr = parser.slot('NR'), fnr = parser.slot('FNR')
    done = guard(() => {
      for (;;) {
        const l = mainLine()
        if (l === null) return
        const a = env.globals[nr], b = env.globals[fnr]
        a.v = toNum(a.v ?? 0) + 1; b.v = toNum(b.v ?? 0) + 1
        parser.record(env, l)
        try {
          for (const r of prog.rules) {
            if (r.to) {
              if (!r.on) { if (!toBool(r.pat!(env))) continue; r.on = true }
              if (toBool(r.to(env))) r.on = false
            } else if (r.pat && !toBool(r.pat(env))) continue
            if (r.act) r.act(env); else out.push(env.fields[0] + '\n')
          }
        } catch (x) { if (x === NEXTFILE) lines = null; else if (x !== NEXT) throw x }
      }
    })
  }
  if (!done || prog.end.length) { let stopped = false; for (const b of prog.end) if (!stopped) stopped = guard(() => b(env)) }
  return {
    out: out.join(''), status,
    files: [...files].map(([name, f]) => ({ name, text: f.text.join(''), append: f.append })),
    pipes: [...pipes].map(([command, t]) => ({ command, text: t.join('') })),
  }
}

/** Run an AWK program over `input` and return its output. Throws Error with an awk-style message. */
export function runAwk(program: string, input: string, opts: AwkOptions = {}): string {
  const r = awk(program, { ...opts, inputs: [{ name: '-', read: () => input }] })
  if (r.files.length || r.pipes.length) throw new Error('awk: output redirection is not supported here')
  return r.out
}
