/** Parser for the bash subset of lib/shell.ts: turns a script into a tree of lists, pipelines and commands.
 *  Words keep their quoting (each part knows whether it was quoted), because expansion depends on it. */

export type Part =
  | { k: 'lit'; v: string; q: boolean }
  | { k: 'var'; name: string; q: boolean; op?: string; arg?: Word; index?: Word; len?: boolean }
  | { k: 'sub'; body: List; q: boolean }
  | { k: 'arith'; expr: Word; q: boolean }
export type Word = Part[]

export interface Redir { fd: number; op: '>' | '>>' | '<' | '<<' | '<<<' | '>&'; target: Word; heredoc?: { body: Word } }
export interface Assign { name: string; index?: Word; append: boolean; value: Word; array?: Word[] }

export type Command =
  | { t: 'simple'; assigns: Assign[]; words: Word[]; redirs: Redir[]; line: number }
  | { t: 'if'; clauses: { cond: List; body: List }[]; otherwise?: List; redirs: Redir[]; line: number }
  | { t: 'loop'; until: boolean; cond: List; body: List; redirs: Redir[]; line: number }
  | { t: 'for'; name: string; items: Word[] | null; body: List; redirs: Redir[]; line: number }
  | { t: 'cfor'; init: Word; cond: Word; step: Word; body: List; redirs: Redir[]; line: number }
  | { t: 'case'; subject: Word; items: { patterns: Word[]; body: List; fall: boolean }[]; redirs: Redir[]; line: number }
  | { t: 'group' | 'subshell'; body: List; redirs: Redir[]; line: number }
  | { t: 'func'; name: string; body: Command; redirs: Redir[]; line: number }
  | { t: 'arith'; expr: Word; redirs: Redir[]; line: number }
  | { t: 'cond'; words: Word[]; redirs: Redir[]; line: number }

export interface Pipeline { negate: boolean; commands: Command[]; line: number }
/** One `a && b || c` chain; `op` says how a pipeline depends on the one before it. */
export type AndOr = { op: '' | '&&' | '||'; pipe: Pipeline }[]
export type List = AndOr[]

export class ShellSyntaxError extends Error {
  constructor(message: string, public line: number) { super(message) }
}

type Tok = { t: 'word'; w: Word; raw: string } | { t: 'op'; v: string; fd?: number } | { t: 'nl' } | { t: 'eof' }

const RESERVED = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in', 'function', '{', '}', '!', '[[', ']]', 'time'])
const OPS = ['&>>', '<<<', '<<-', '&&', '||', ';;', '<<', '>>', '>&', '<&', '&>', '>|', ';', '|', '&', '(', ')', '<', '>']

export function parseShell(src: string, line = 1): List {
  const p = new Parser(src.replace(/\r\n?/g, '\n'), line)
  const list = p.parseList([])
  p.expectEnd()
  return list
}

/** Reads a script one complete command line at a time, the way bash does: what stands before a syntax error still runs. */
export class ShellReader {
  private p: Parser
  constructor(src: string, line = 1) { this.p = new Parser(src.replace(/\r\n?/g, '\n'), line) }
  next(): List | null { return this.p.parseLine() }
}

/** `text` parsed like the inside of double quotes: $VAR, ${...}, $(...), `...`, $((...)) and backslash escapes. */
export function parseQuoted(text: string, line = 1): Word {
  return new Parser(text, line).quotedUntil(null)
}

class Parser {
  private i = 0
  private tok: Tok | null = null
  /** heredocs whose bodies start on the next line */
  private pending: { redir: Redir; delim: string; quoted: boolean; strip: boolean }[] = []
  constructor(private s: string, private line: number) {}

  fail(msg: string): never { throw new ShellSyntaxError(msg, this.line) }

  // ------------------------------------------------------------------------------------------ tokens
  private skipBlank() {
    for (;;) {
      const c = this.s[this.i]
      if (c === ' ' || c === '\t') this.i++
      else if (c === '\\' && this.s[this.i + 1] === '\n') { this.i += 2; this.line++ }
      // a backslash followed by trailing blanks: not a continuation in bash, but a very common typo in scripts
      else if (c === '\\' && /^\\[ \t]+\n/.test(this.s.slice(this.i, this.i + 40))) { this.i = this.s.indexOf('\n', this.i) + 1; this.line++ }
      else if (c === '#') { while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++ }
      else return
    }
  }

  peek(): Tok { return (this.tok ??= this.lex()) }
  next(): Tok { const t = this.peek(); this.tok = null; return t }

  private lex(): Tok {
    this.skipBlank()
    if (this.i >= this.s.length) { this.readHeredocs(); return { t: 'eof' } }
    if (this.s[this.i] === '\n') { this.i++; this.line++; this.readHeredocs(); return { t: 'nl' } }
    // "2>file", "2>&1"
    const fd = /^(\d)(?=[<>])/.exec(this.s.slice(this.i, this.i + 2))
    if (fd) this.i++
    for (const op of OPS) if (this.s.startsWith(op, this.i)) { this.i += op.length; return { t: 'op', v: op, fd: fd ? +fd[1] : undefined } }
    const start = this.i
    const w = this.word()
    return { t: 'word', w, raw: this.s.slice(start, this.i) }
  }

  private readHeredocs() {
    for (const h of this.pending.splice(0)) {
      const body: string[] = []
      const from = this.line
      for (;;) {
        if (this.i >= this.s.length) break
        let e = this.s.indexOf('\n', this.i)
        if (e < 0) e = this.s.length
        let l = this.s.slice(this.i, e)
        this.i = e + 1; this.line++
        if (h.strip) l = l.replace(/^\t+/, '')
        // the delimiter must be alone on its line; blanks around it are forgiven
        if (l.trim() === h.delim) break
        body.push(l)
      }
      const text = body.map((l) => l + '\n').join('')
      h.redir.heredoc = { body: h.quoted ? [{ k: 'lit', v: text, q: true }] : new Parser(text, from).quotedUntil(null, true) }
    }
  }

  /** Reads one word starting at the current position. */
  private word(stop = /[\s|&;()<>]/): Word {
    const parts: Word = []
    let lit = ''
    const flush = () => { if (lit) { parts.push({ k: 'lit', v: lit, q: false }); lit = '' } }
    while (this.i < this.s.length) {
      const c = this.s[this.i]
      if (stop.test(c)) break
      if (c === '\\') {
        const n = this.s[this.i + 1]
        if (n === undefined) { lit += '\\'; this.i++; break }
        this.i += 2
        if (n === '\n') { this.line++; continue }
        flush(); parts.push({ k: 'lit', v: n, q: true })
      } else if (c === "'") {
        const j = this.s.indexOf("'", this.i + 1)
        if (j < 0) this.fail("unterminated '...'")
        flush()
        const v = this.s.slice(this.i + 1, j)
        this.line += v.split('\n').length - 1
        parts.push({ k: 'lit', v, q: true }); this.i = j + 1
      } else if (c === '"') {
        flush(); this.i++
        const inner = this.quotedUntil('"')
        parts.push({ k: 'lit', v: '', q: true }, ...inner); this.i++
      } else if (c === '$' && this.s[this.i + 1] === "'") {
        flush()
        let j = this.i + 2
        while (j < this.s.length && this.s[j] !== "'") j += this.s[j] === '\\' ? 2 : 1
        parts.push({ k: 'lit', v: unescapeC(this.s.slice(this.i + 2, j)), q: true }); this.i = j + 1
      } else if (c === '$' || c === '`') {
        const p = this.dollar(false)
        if (p) { flush(); parts.push(p) } else { lit += c; this.i++ }
      } else { lit += c; this.i++ }
    }
    flush()
    return parts
  }

  /** The inside of "..." (up to an unescaped `end`, not consumed), or everything when `end` is null. */
  quotedUntil(end: string | null, heredoc = false): Word {
    const parts: Word = []
    let lit = ''
    const flush = () => { if (lit) { parts.push({ k: 'lit', v: lit, q: true }); lit = '' } }
    while (this.i < this.s.length && this.s[this.i] !== end) {
      const c = this.s[this.i]
      if (c === '\\' && this.i + 1 < this.s.length) {
        const n = this.s[this.i + 1]
        if (n === '\n') this.line++
        else if ('$`\\'.includes(n) || n === '"' && !heredoc) lit += n
        else lit += c + n
        this.i += 2
      } else if (c === '$' || c === '`') {
        const p = this.dollar(true)
        if (p) { flush(); parts.push(p) } else { lit += c; this.i++ }
      } else { if (c === '\n') this.line++; lit += c; this.i++ }
    }
    if (end !== null && this.i >= this.s.length) this.fail(`unterminated ${end}...${end}`)
    flush()
    return parts
  }

  /** An expansion at the current '$' or '`'; null when it is an ordinary character. */
  private dollar(q: boolean): Part | null {
    const s = this.s
    if (s[this.i] === '`') {
      let j = this.i + 1, code = ''
      while (j < s.length && s[j] !== '`') { if (s[j] === '\\' && '$`\\'.includes(s[j + 1] ?? ' ')) j++; code += s[j++] }
      if (j >= s.length) this.fail('unterminated `...`')
      const body = parseShell(code, this.line)
      this.line += code.split('\n').length - 1
      this.i = j + 1
      return { k: 'sub', body, q }
    }
    const n = s[this.i + 1]
    if (n === '(' && s[this.i + 2] === '(') {
      const j = this.matchArith(this.i + 3)
      if (j >= 0) {
        const expr = new Parser(s.slice(this.i + 3, j), this.line).quotedUntil(null)
        this.i = j + 2
        return { k: 'arith', expr, q }
      }
    }
    if (n === '(') {
      const sub = new Parser(s, this.line)
      sub.i = this.i + 2
      const body = sub.parseList([')'])
      const t = sub.next()
      if (t.t !== 'op' || t.v !== ')') this.fail('unterminated $(...)')
      this.i = sub.i; this.line = sub.line
      return { k: 'sub', body, q }
    }
    if (n === '{') return this.braceParam(q)
    const m = /^\$([A-Za-z_]\w*|[0-9?#@*$!-])/.exec(s.slice(this.i, this.i + 80))
    if (!m) return null
    this.i += m[0].length
    return { k: 'var', name: m[1], q }
  }

  /** Index of the "))" that closes an arithmetic expansion whose text starts at i; -1 when it is not one. */
  private matchArith(i: number): number {
    let depth = 0
    for (; i < this.s.length; i++) {
      const c = this.s[i]
      if (c === '(') depth++
      else if (c === ')') { if (depth === 0) return this.s[i + 1] === ')' ? i : -1; depth-- }
    }
    return -1
  }

  /** ${name}, ${#name}, ${name[index]}, ${name:-word}, ${name%pattern}, ${name/pat/rep}, ${name:off:len}, ... */
  private braceParam(q: boolean): Part {
    this.i += 2
    const s = this.s
    let len = false
    if (s[this.i] === '#' && s[this.i + 1] !== '}') { len = true; this.i++ }
    if (s[this.i] === '!') this.i++   // ${!name}: treated as ${name}
    const m = /^([A-Za-z_]\w*|\d+|[?#@*$!-])/.exec(s.slice(this.i, this.i + 80))
    if (!m) this.fail('bad substitution ${')
    this.i += m[0].length
    const part: Part = { k: 'var', name: m[1], q, len: len || undefined }
    if (s[this.i] === '[') {
      this.i++
      part.index = this.untilUnquoted([']']); this.i++
    }
    if (s[this.i] !== '}') {
      const op = /^(:[-=+?]|[-=+?]|%%|%|##|#|\/\/|\/[#%]|\/|:|\^\^|\^|,,|,)/.exec(s.slice(this.i, this.i + 2))
      if (!op) this.fail(`bad substitution \${${m[1]}...`)
      this.i += op[0].length
      part.op = op[0]
      part.arg = this.untilUnquoted(['}'], q)
    }
    if (s[this.i] !== '}') this.fail('unterminated ${...}')
    this.i++
    return part
  }

  private untilUnquoted(end: string[], inDouble = false): Word {
    const parts: Word = []
    let lit = ''
    const flush = () => { if (lit) { parts.push({ k: 'lit', v: lit, q: false }); lit = '' } }
    while (this.i < this.s.length && !end.includes(this.s[this.i])) {
      const c = this.s[this.i]
      if (c === '\\' && this.i + 1 < this.s.length) { flush(); parts.push({ k: 'lit', v: this.s[this.i + 1], q: true }); this.i += 2 }
      else if (c === "'" && !inDouble) { const j = this.s.indexOf("'", this.i + 1); if (j < 0) this.fail("unterminated '...'"); flush(); parts.push({ k: 'lit', v: this.s.slice(this.i + 1, j), q: true }); this.i = j + 1 }
      else if (c === '"') { flush(); this.i++; parts.push({ k: 'lit', v: '', q: true }, ...this.quotedUntil('"')); this.i++ }
      else if (c === '$' || c === '`') { const p = this.dollar(false); if (p) { flush(); parts.push(p) } else { lit += c; this.i++ } }
      else { lit += c; this.i++ }
    }
    flush()
    return parts
  }

  // ------------------------------------------------------------------------------------------ grammar
  /** The token as a reserved word, when it is one (unquoted and alone). */
  private reserved(): string | null {
    const t = this.peek()
    return t.t === 'word' && t.w.length === 1 && t.w[0].k === 'lit' && !t.w[0].q && RESERVED.has(t.raw) ? t.raw : null
  }
  private isOp(v: string) { const t = this.peek(); return t.t === 'op' && t.v === v }
  private skipNl() { while (this.peek().t === 'nl') this.next() }
  private expectWord(w: string) { this.skipNl(); if (this.reserved() !== w) this.fail(`syntax error: expected "${w}"${this.near()}`); this.next() }
  private near() { const t = this.peek(); return t.t === 'eof' ? ' before the end of the script' : t.t === 'nl' ? ' before the end of the line' : ` near "${t.t === 'word' ? t.raw : t.v}"` }

  expectEnd() { this.skipNl(); if (this.peek().t !== 'eof') this.fail(`syntax error${this.near()}`) }

  /** The commands up to the end of the current line (a multi-line construct counts as one), null at the end. */
  parseLine(): List | null {
    while (this.peek().t === 'nl' || this.isOp(';')) this.next()
    if (this.peek().t === 'eof') return null
    const list: List = []
    for (;;) {
      const t = this.peek()
      if (t.t === 'nl' || t.t === 'eof') return list
      list.push(this.parseAndOr())
      const sep = this.peek()
      if (sep.t === 'op' && (sep.v === ';' || sep.v === '&')) this.next()
      else if (sep.t !== 'nl' && sep.t !== 'eof') this.fail(`syntax error${this.near()}`)
    }
  }

  /** Commands up to one of the terminators (reserved words or operators, not consumed). */
  parseList(end: string[]): List {
    const list: List = []
    for (;;) {
      while (this.peek().t === 'nl' || this.isOp(';')) this.next()
      const t = this.peek()
      if (t.t === 'eof') break
      if (t.t === 'op' && end.includes(t.v)) break
      const r = this.reserved()
      if (r && end.includes(r)) break
      if (t.t === 'op' && t.v === ')' ) this.fail('syntax error near ")"')
      list.push(this.parseAndOr())
      const sep = this.peek()
      if (sep.t === 'op' && (sep.v === ';' || sep.v === '&')) this.next()   // background jobs run in the foreground
      else if (sep.t !== 'nl' && sep.t !== 'eof' && !(sep.t === 'op' && end.includes(sep.v)) && !(this.reserved() && end.includes(this.reserved()!))) this.fail(`syntax error${this.near()}`)
    }
    return list
  }

  private parseAndOr(): AndOr {
    const chain: AndOr = [{ op: '', pipe: this.parsePipeline() }]
    while (this.isOp('&&') || this.isOp('||')) {
      const op = (this.next() as { v: '&&' | '||' }).v
      this.skipNl()
      chain.push({ op, pipe: this.parsePipeline() })
    }
    return chain
  }

  private parsePipeline(): Pipeline {
    this.peek()
    const line = this.line
    let negate = false
    while (this.reserved() === '!' || this.reserved() === 'time') { if (this.reserved() === '!') negate = !negate; this.next() }
    const commands = [this.parseCommand()]
    while (this.isOp('|')) {
      this.next()
      if (this.isOp('&')) this.next()   // |&
      this.skipNl()
      commands.push(this.parseCommand())
    }
    return { negate, commands, line }
  }

  private body(...end: string[]): List { return this.parseList(end) }

  private parseCommand(): Command {
    const t = this.peek()
    const line = this.line
    let c: Command
    const r = this.reserved()
    if (t.t === 'op' && t.v === '(') {
      // "((" is arithmetic when it is closed by "))"
      if (this.s[this.i] === '(') {
        const j = this.matchArith(this.i + 1)
        if (j >= 0) {
          const expr = new Parser(this.s.slice(this.i + 1, j), line).quotedUntil(null)
          this.i = j + 2; this.tok = null
          c = { t: 'arith', expr, redirs: [], line }
          c.redirs = this.parseRedirs()
          return c
        }
      }
      this.next()
      const body = this.body(')')
      if (!this.isOp(')')) this.fail('syntax error: missing ")"')
      this.next()
      c = { t: 'subshell', body, redirs: [], line }
    } else if (r === '{') {
      this.next()
      const body = this.body('}')
      this.expectWord('}')
      c = { t: 'group', body, redirs: [], line }
    } else if (r === 'if') {
      this.next()
      const clauses = []
      let otherwise: List | undefined
      let cond = this.body('then')
      this.expectWord('then')
      let body = this.body('elif', 'else', 'fi')
      clauses.push({ cond, body })
      while (this.reserved() === 'elif') {
        this.next()
        cond = this.body('then'); this.expectWord('then')
        body = this.body('elif', 'else', 'fi')
        clauses.push({ cond, body })
      }
      if (this.reserved() === 'else') { this.next(); otherwise = this.body('fi') }
      this.expectWord('fi')
      c = { t: 'if', clauses, otherwise, redirs: [], line }
    } else if (r === 'while' || r === 'until') {
      this.next()
      const cond = this.body('do'); this.expectWord('do')
      const body = this.body('done'); this.expectWord('done')
      c = { t: 'loop', until: r === 'until', cond, body, redirs: [], line }
    } else if (r === 'for') c = this.parseFor(line)
    else if (r === 'case') c = this.parseCase(line)
    else if (r === 'function') {
      this.next()
      const n = this.next()
      if (n.t !== 'word') this.fail('syntax error: function name expected')
      if (this.isOp('(')) { this.next(); if (!this.isOp(')')) this.fail('syntax error: ")" expected'); this.next() }
      this.skipNl()
      return { t: 'func', name: n.raw, body: this.parseCommand(), redirs: [], line }
    } else if (r === '[[') {
      this.next()
      const words: Word[] = []
      for (;;) {
        const w = this.peek()
        if (w.t === 'eof') this.fail('syntax error: missing "]]"')
        if (this.reserved() === ']]') { this.next(); break }
        this.next()
        if (w.t === 'word') {
          words.push(w.w)
          // the right side of =~ is a regular expression: parentheses, | and so on are ordinary characters there
          if (w.raw === '=~') { this.skipBlank(); words.push(this.word(/[\s]/)) }
        } else if (w.t === 'op') words.push([{ k: 'lit', v: w.v, q: false }])
      }
      c = { t: 'cond', words, redirs: [], line }
    } else return this.parseSimple(line)
    c.redirs = this.parseRedirs()
    return c
  }

  private parseFor(line: number): Command {
    this.next()
    const n = this.peek()
    if (n.t === 'op' && n.v === '(') {
      // for (( init; cond; step ))
      if (this.s[this.i] !== '(') this.fail('syntax error in for')
      const j = this.matchArith(this.i + 1)
      if (j < 0) this.fail('syntax error: for (( without ))')
      const [init = '', cond = '', step = ''] = this.s.slice(this.i + 1, j).split(';')
      this.i = j + 2; this.tok = null
      if (this.isOp(';')) this.next()
      const body = this.doBody()
      const w = (t: string) => new Parser(t, line).quotedUntil(null)
      return { t: 'cfor', init: w(init), cond: w(cond), step: w(step), body, redirs: [], line }
    }
    if (n.t !== 'word' || !/^[A-Za-z_]\w*$/.test(n.raw)) this.fail('syntax error: for needs a variable name')
    const name = (this.next() as { raw: string }).raw
    this.skipNl()
    let items: Word[] | null = null
    if (this.reserved() === 'in') {
      this.next()
      items = []
      while (this.peek().t === 'word') items.push((this.next() as { w: Word }).w)
    }
    if (this.isOp(';')) this.next()
    return { t: 'for', name, items, body: this.doBody(), redirs: [], line }
  }
  private doBody(): List {
    this.skipNl()
    if (this.reserved() === '{') { this.next(); const b = this.body('}'); this.expectWord('}'); return b }
    this.expectWord('do')
    const b = this.body('done')
    this.expectWord('done')
    return b
  }

  private parseCase(line: number): Command {
    this.next()
    const s = this.next()
    if (s.t !== 'word') this.fail('syntax error: case needs a word')
    this.expectWord('in')
    const items: { patterns: Word[]; body: List; fall: boolean }[] = []
    for (;;) {
      this.skipNl()
      if (this.reserved() === 'esac') { this.next(); break }
      if (this.isOp('(')) this.next()
      const patterns: Word[] = []
      for (;;) {
        const w = this.next()
        if (w.t !== 'word') this.fail('syntax error in case pattern')
        patterns.push(w.w)
        if (this.isOp('|')) { this.next(); continue }
        break
      }
      if (!this.isOp(')')) this.fail('syntax error: ")" expected in case')
      this.next()
      const body = this.body(';;', 'esac')
      if (this.isOp(';;')) { this.next(); if (this.isOp('&')) this.next() }
      items.push({ patterns, body, fall: false })
    }
    return { t: 'case', subject: s.w, items, redirs: [], line }
  }

  private parseRedirs(): Redir[] {
    const out: Redir[] = []
    while (this.tryRedir(out)) { /* more */ }
    return out
  }

  private tryRedir(out: Redir[]): boolean {
    const t = this.peek()
    if (t.t !== 'op' || !/^(&?>>?|>\||[<>]&|<{1,3}-?)$/.test(t.v)) return false
    this.next()
    const w = this.peek()
    if (w.t !== 'word') this.fail(`syntax error: file name expected after "${t.v}"`)
    this.next()
    const input = t.v[0] === '<'
    const fd = t.fd ?? (input ? 0 : 1)
    if (t.v === '<<' || t.v === '<<-') {
      const r: Redir = { fd, op: '<<', target: w.w }
      const quoted = w.w.some((p) => p.q)
      this.pending.push({ redir: r, delim: w.w.map((p) => (p.k === 'lit' ? p.v : p.k === 'var' ? '$' + p.name : '')).join(''), quoted, strip: t.v === '<<-' })
      out.push(r)
    } else if (t.v === '&>' || t.v === '&>>') {
      out.push({ fd: 1, op: t.v === '&>' ? '>' : '>>', target: w.w }, { fd: 2, op: '>&', target: [{ k: 'lit', v: '1', q: false }] })
    } else if (t.v === '>&' && !/^[\d-]$/.test(w.raw)) {
      out.push({ fd: 1, op: '>', target: w.w }, { fd: 2, op: '>&', target: [{ k: 'lit', v: '1', q: false }] })
    } else out.push({ fd, op: (t.v === '>|' ? '>' : t.v === '<&' ? '>&' : t.v) as Redir['op'], target: w.w })
    return true
  }

  private parseSimple(line: number): Command {
    const assigns: Assign[] = []
    const words: Word[] = []
    const redirs: Redir[] = []
    for (;;) {
      if (this.tryRedir(redirs)) continue
      const t = this.peek()
      if (t.t !== 'word') break
      if (words.length === 0) {
        const first = t.w[0]
        const m = first?.k === 'lit' && !first.q ? /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+?)=/.exec(first.v) : null
        if (m && first.k === 'lit') {
          const index = m[2] ? new Parser(m[2].slice(1, -1), line).quotedUntil(null) : undefined
          const rest = first.v.slice(m[0].length)
          const value: Word = [...(rest ? [{ k: 'lit', v: rest, q: false } as Part] : []), ...t.w.slice(1)]
          const a: Assign = { name: m[1], index, append: m[3] === '+', value }
          // name=( ... ): the "(" directly follows the "="
          if (!value.length && this.s[this.i] === '(') {
            this.next(); this.next()
            a.array = []
            for (;;) {
              this.skipNl()
              const e = this.next()
              if (e.t === 'word') a.array.push(e.w)
              else if (e.t === 'op' && e.v === ')') break
              else this.fail('syntax error in array assignment')
            }
          } else this.next()
          assigns.push(a)
          continue
        }
      }
      this.next()
      // declare/local/export name=( ... )
      if (words.length && /^\w+\+?=$/.test(t.raw) && this.s[this.i] === '(' ) {
        this.next()
        const items: Word[] = []
        for (;;) { this.skipNl(); const e = this.next(); if (e.t === 'word') items.push(e.w); else if (e.t === 'op' && e.v === ')') break; else this.fail('syntax error in array assignment') }
        assigns.push({ name: t.raw.replace(/\+?=$/, ''), append: t.raw.includes('+='), value: [], array: items })
        words.push([{ k: 'lit', v: t.raw.replace(/\+?=$/, ''), q: true }])
        continue
      }
      words.push(t.w)
      // name() { ... }
      if (words.length === 1 && !assigns.length && this.isOp('(') && /^[\w.:-]+$/.test(t.raw)) {
        this.next()
        if (!this.isOp(')')) this.fail(`syntax error near "("`)
        this.next(); this.skipNl()
        return { t: 'func', name: t.raw, body: this.parseCommand(), redirs: [], line }
      }
    }
    if (!words.length && !assigns.length && !redirs.length) this.fail(`syntax error${this.near()}`)
    return { t: 'simple', assigns, words, redirs, line }
  }
}

/** Backslash escapes of $'...', echo -e and printf formats. */
export function unescapeC(s: string): string {
  return s.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|0?([0-7]{1,3})|(.))/gs, (m, x, u, o, c) => {
    if (x) return String.fromCharCode(parseInt(x, 16))
    if (u) return String.fromCharCode(parseInt(u, 16))
    if (o) return String.fromCharCode(parseInt(o, 8))
    return ({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', '\\': '\\', "'": "'", '"': '"' } as Record<string, string>)[c] ?? m
  })
}
