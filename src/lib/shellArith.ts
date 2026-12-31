/** Shell arithmetic: $((...)), ((...)), let, array indices. Integers, as in bash. */
export interface ArithVars { get(name: string, index?: string): string; set(name: string, value: number, index?: string): void }

type LV = { name: string; index?: string }

export function evalArith(src: string, vars: ArithVars, depth = 0): number {
  if (depth > 20) throw new Error('expression recursion level exceeded')
  let i = 0
  const ws = () => { while (/\s/.test(src[i] ?? '')) i++ }
  const eat = (op: string) => { ws(); if (src.startsWith(op, i)) { i += op.length; return true } return false }
  const value = (v: string): number => { const t = v.trim(); if (t === '') return 0; return /^[-+]?\d+$/.test(t) && !/^[-+]?0\d/.test(t) ? parseInt(t, 10) : evalArith(t, vars, depth + 1) }
  // `skip` > 0: parse without side effects (the branch not taken of ?: && ||)
  let skip = 0
  const read = (l: LV) => (skip ? 0 : value(vars.get(l.name, l.index)))
  const write = (l: LV, v: number) => { if (!skip) vars.set(l.name, v, l.index); return v }
  const int = (n: number) => { if (!Number.isFinite(n)) throw new Error('division by 0'); return Math.trunc(n) + 0 }

  const comma = (): number => { let v = assign(); while (eat(',')) v = assign(); return v }
  const lvalue = (): LV | null => {
    ws()
    const m = /^[A-Za-z_]\w*/.exec(src.slice(i))
    if (!m) return null
    i += m[0].length
    if (src[i] !== '[') return { name: m[0] }
    let d = 1, j = i + 1
    for (; j < src.length && d; j++) { if (src[j] === '[') d++; else if (src[j] === ']') d-- }
    const index = src.slice(i + 1, j - 1); i = j
    return { name: m[0], index }
  }
  const assign = (): number => {
    const start = i, l = lvalue()
    if (l) {
      ws()
      const m = /^(=(?!=)|\+=|-=|\*=|\/=|%=|<<=|>>=|&=|\^=|\|=)/.exec(src.slice(i, i + 3))
      if (m) {
        i += m[0].length
        const r = assign()
        if (m[0] === '=') return write(l, r)
        return write(l, apply(m[0].slice(0, -1), read(l), r))
      }
    }
    i = start
    return ternary()
  }
  const ternary = (): number => {
    const c = binary(0)
    if (!eat('?')) return c
    if (!c) skip++
    const a = assign()
    if (!c) skip--
    if (!eat(':')) throw new Error(`syntax error in expression "${src}"`)
    if (c) skip++
    const b = ternary()
    if (c) skip--
    return c ? a : b
  }
  const LEVELS: string[][] = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<=', '>=', '<', '>'], ['<<', '>>'], ['+', '-'], ['*', '/', '%'], ['**']]
  const operator = (lv: number): string | null => {
    ws()
    for (const op of LEVELS[lv]) {
      if (!src.startsWith(op, i)) continue
      const n = src[i + op.length]
      // not a prefix of a longer operator (| of ||, * of **, < of <<, + of +=)
      if (n === '=' && !['==', '!=', '<=', '>='].includes(op)) continue
      if (['|', '&', '<', '>', '*', '+', '-'].includes(op) && n === op && !'+-'.includes(op)) continue
      i += op.length
      return op
    }
    return null
  }
  const apply = (op: string, a: number, b: number): number => {
    switch (op) {
      case '|': return Number(BigInt.asIntN(64, BigInt(a) | BigInt(b)))
      case '^': return Number(BigInt.asIntN(64, BigInt(a) ^ BigInt(b)))
      case '&': return Number(BigInt.asIntN(64, BigInt(a) & BigInt(b)))
      case '==': return +(a === b)
      case '!=': return +(a !== b)
      case '<=': return +(a <= b)
      case '>=': return +(a >= b)
      case '<': return +(a < b)
      case '>': return +(a > b)
      case '<<': return int(a * 2 ** b)
      case '>>': return Math.floor(a / 2 ** b)
      case '+': return a + b
      case '-': return a - b
      case '*': return a * b
      case '/': case '%': if (b === 0) { if (skip) return 0; throw new Error('division by 0') } return op === '/' ? int(a / b) : int(a % b)
      default: return int(a ** b)
    }
  }
  const binary = (lv: number): number => {
    if (lv === LEVELS.length) return unary()
    let a = binary(lv + 1)
    for (;;) {
      const op = operator(lv)
      if (!op) return a
      if (op === '&&' || op === '||') {
        const known = op === '&&' ? !a : !!a
        if (known) skip++
        const b = binary(lv + 1)
        if (known) skip--
        a = op === '&&' ? +(!!a && !!b) : +(!!a || !!b)
      } else a = apply(op, a, op === '**' ? binary(lv) : binary(lv + 1))
    }
  }
  const unary = (): number => {
    ws()
    for (const op of ['++', '--']) if (src.startsWith(op, i)) { const s = i; i += 2; const l = lvalue(); if (l) return write(l, read(l) + (op === '++' ? 1 : -1)); i = s; break }
    if (src[i] === '!' && src[i + 1] !== '=') { i++; return +!unary() }
    if (eat('~')) return ~unary()
    if (eat('-')) return -unary()
    if (eat('+')) return unary()
    if (eat('(')) { const v = comma(); if (!eat(')')) throw new Error(`missing ")" in "${src}"`); return v }
    const m = /^(0[xX][0-9a-fA-F]+|\d+#[0-9a-zA-Z]+|\d+)/.exec(src.slice(i))
    if (m) {
      i += m[0].length
      if (src[i] === '.') throw new Error(`"${src.trim()}": only integers are allowed here`)
      const [b, d] = m[0].split('#')
      return d !== undefined ? parseInt(d, +b) : /^0\d/.test(m[0]) ? parseInt(m[0], 8) : Number(m[0])
    }
    const l = lvalue()
    if (l) {
      ws()
      for (const [op, d] of [['++', 1], ['--', -1]] as const) if (src.startsWith(op, i)) { i += 2; const v = read(l); write(l, v + d); return v }
      return read(l)
    }
    if (src.trim() === '') return 0
    throw new Error(`syntax error in expression "${src.trim()}"`)
  }
  const v = comma()
  ws()
  if (i < src.length) throw new Error(`syntax error in expression "${src.trim()}"`)
  return v
}
