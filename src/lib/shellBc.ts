/** bc, for the sums in scripts (`echo "scale=3; 10/4" | bc -l`): numbers, variables, scale, comparisons and the functions
 *  of -l. Computed in double precision and cut to `scale` digits, so results have at most about 15 correct digits. */

export function bc(src: string, mathlib = false): string {
  const vars = new Map<string, { v: number; s: number }>()
  let scale = mathlib ? 20 : 0
  const out: string[] = []
  type V = { v: number; s: number; assigned?: boolean }
  const cut = (v: number, s: number): number => { if (s >= 16 || !Number.isFinite(v)) return v; const k = 10 ** s, t = Math.trunc(Number((v * k).toPrecision(15))); return t / k }
  const show = (x: V): string => {
    const digits = Math.max(0, 16 - Math.max(0, Math.floor(Math.log10(Math.abs(x.v) || 1)) + 1))
    let t = Math.abs(x.v) >= 1e21 ? BigInt(Math.trunc(x.v)).toString() : x.v.toFixed(Math.min(x.s, digits, 100))
    if (x.s > digits && t.includes('.')) t = t.padEnd(t.indexOf('.') + 1 + x.s, '0')
    return /^-?0*\.?0*$/.test(t) ? '0' : t.replace(/^(-?)0\./, '$1.')
  }
  const text = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/#.*$/gm, '').replace(/\\\n/g, '')
  for (const st0 of text.split(/[\n;]/)) {
    const st = st0.trim()
    if (!st) continue
    if (st === 'quit' || st === 'halt') break
    const str = /^(?:print\s+)?"([^"]*)"$/.exec(st)
    if (str) { out.push(str[1].replace(/\\n/g, '\n')); continue }
    let i = 0
    const ws = () => { while (/\s/.test(st[i] ?? '')) i++ }
    const eat = (o: string) => { ws(); if (st.startsWith(o, i)) { i += o.length; return true } return false }
    const rel = (): V => { let a = add(); for (;;) { ws(); const m = /^(==|!=|<=|>=|<|>)/.exec(st.slice(i, i + 2)); if (!m) return a; i += m[0].length; const b = add(), x = a.v, y = b.v, o = m[0]; a = { v: +(o === '==' ? x === y : o === '!=' ? x !== y : o === '<=' ? x <= y : o === '>=' ? x >= y : o === '<' ? x < y : x > y), s: 0 } } }
    const add = (): V => { let a = mul(); for (;;) { ws(); if (st[i] === '+' && st[i + 1] !== '=') { i++; const b = mul(); a = { v: a.v + b.v, s: Math.max(a.s, b.s) } } else if (st[i] === '-' && st[i + 1] !== '=') { i++; const b = mul(); a = { v: a.v - b.v, s: Math.max(a.s, b.s) } } else return a } }
    const mul = (): V => {
      let a = pow()
      for (;;) {
        ws()
        const o = st[i]
        if (o !== '*' && o !== '/' && o !== '%') return a
        i++
        const b = pow()
        if (o === '*') { const s = Math.min(a.s + b.s, Math.max(scale, a.s, b.s)); a = { v: cut(a.v * b.v, s), s } }
        else {
          if (b.v === 0) throw new Error('divide by zero')
          const q = cut(a.v / b.v, scale)
          a = o === '/' ? { v: q, s: scale } : { v: a.v - q * b.v, s: Math.max(scale + b.s, a.s) }
        }
      }
    }
    const pow = (): V => { const a = unary(); if (!eat('^')) return a; const b = pow(); const n = Math.trunc(b.v); return { v: cut(a.v ** n, n < 0 ? scale : Math.min(a.s * n, Math.max(scale, a.s))), s: n < 0 ? scale : Math.min(a.s * n, Math.max(scale, a.s)) } }
    const unary = (): V => { if (eat('-')) { const a = unary(); return { v: -a.v, s: a.s } } return prim() }
    const prim = (): V => {
      ws()
      if (eat('(')) { const v = rel(); if (!eat(')')) throw new Error('syntax error'); return { v: v.v, s: v.s } }
      const n = /^(\d+\.?\d*|\.\d+)/.exec(st.slice(i))
      if (n) { i += n[0].length; return { v: +n[0], s: (n[0].split('.')[1] ?? '').length } }
      const id = /^[a-z]\w*/.exec(st.slice(i))
      if (!id) throw new Error(`syntax error near "${st.slice(i)}"`)
      i += id[0].length
      if (eat('(')) {
        const a = rel()
        if (!eat(')')) throw new Error('syntax error')
        const f: Record<string, (x: number) => number> = { s: Math.sin, c: Math.cos, a: Math.atan, l: Math.log, e: Math.exp }
        if (id[0] === 'sqrt') { const s = Math.max(scale, a.s); return { v: cut(Math.sqrt(a.v), s), s } }
        if (id[0] === 'scale') return { v: a.s, s: 0 }
        if (id[0] === 'length') return { v: show(a).replace(/[-.]/g, '').length, s: 0 }
        if (f[id[0]] && mathlib) return { v: cut(f[id[0]](a.v), scale), s: scale }
        throw new Error(`function ${id[0]} is not defined`)
      }
      const get = (): V => (id[0] === 'scale' ? { v: scale, s: 0 } : vars.get(id[0]) ?? { v: 0, s: 0 })
      const set = (x: V): V => { if (id[0] === 'scale') scale = x.v; else vars.set(id[0], { v: x.v, s: x.s }); return { ...x, assigned: true } }
      ws()
      const as = /^(=(?!=)|\+=|-=|\*=|\/=|\^=)/.exec(st.slice(i, i + 2))
      if (as) {
        i += as[0].length
        const r = rel(), c = get()
        if (as[0] === '=') return set(r)
        const o = as[0][0]
        return set(o === '+' ? { v: c.v + r.v, s: Math.max(c.s, r.s) } : o === '-' ? { v: c.v - r.v, s: Math.max(c.s, r.s) } : o === '*' ? { v: c.v * r.v, s: Math.max(c.s, r.s, scale) } : o === '/' ? { v: cut(c.v / r.v, scale), s: scale } : { v: c.v ** r.v, s: Math.max(c.s, scale) })
      }
      if (st.startsWith('++', i)) { i += 2; const c = get(); set({ v: c.v + 1, s: c.s }); return c }
      return get()
    }
    const v = rel()
    ws()
    if (i < st.length) throw new Error(`syntax error near "${st.slice(i)}"`)
    if (!v.assigned) out.push(show(v) + '\n')
  }
  return out.join('')
}
