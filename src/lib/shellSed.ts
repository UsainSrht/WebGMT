/** sed: addresses, s with flags, d p q y a i c = n N D P g G h H x l, blocks and branches. */
import { breToEre, ereToJs } from './shellCommands'

interface Addr { t: 'line' | 'last' | 're' | 'step' | 'plus'; n?: number; m?: number; re?: RegExp | null }
interface Cmd { a1?: Addr; a2?: Addr; neg: boolean; c: string; re?: RegExp | null; rep?: string; flags?: string; text?: string; label?: string; end?: number; on: boolean; until: number; from?: string[]; to?: string[] }

export function sed(script: string, input: string, opt: { quiet: boolean; ere: boolean; write: (name: string, text: string) => void }): { out: string; status: number } {
  const cmds = parse(script, opt)
  const labels = new Map(cmds.map((c, i): [string, number] => [c.c === ':' ? c.label! : '\0' + i, i]))
  const noEol = input !== '' && !input.endsWith('\n')
  const l = input.split('\n')
  if (l[l.length - 1] === '') l.pop()
  const out: string[] = []
  let status = 0, i = 0, pat = '', hold = '', lastRe: RegExp | null = null
  let quit = false, after: string[] = []
  const use = (re: RegExp | null | undefined) => { const r = re ?? lastRe; if (!r) throw new Error('no previous regular expression'); lastRe = r; r.lastIndex = 0; return r }
  const hit = (a: Addr) => (a.t === 'line' ? i === a.n : a.t === 'last' ? i === l.length : a.t === 'step' ? (a.m ? i >= a.n! && (i - a.n!) % a.m === 0 : i === a.n) : a.t === 're' && use(a.re).test(pat))
  const selected = (c: Cmd): boolean => {
    let s: boolean
    if (!c.a1) s = true
    else if (!c.a2) s = hit(c.a1)
    else if (c.on) {
      if (c.a2.t === 'line' || c.a2.t === 'plus') { s = i <= c.until; if (i >= c.until) c.on = false } else { s = true; if (hit(c.a2)) c.on = false }
    } else {
      s = hit(c.a1)
      if (s) { c.until = c.a2.t === 'plus' ? i + c.a2.n! : c.a2.n ?? 0; c.on = c.a2.t === 'line' || c.a2.t === 'plus' ? c.until > i : i < l.length }
    }
    return s !== c.neg
  }
  const flushAfter = () => { out.push(...after); after = [] }
  while (i < l.length && !quit) {
    pat = l[i++]
    let del = false, sub = false
    for (let k = 0; k < cmds.length; k++) {
      const c = cmds[k]
      if (c.c === ':' || c.c === '}') continue
      if (!selected(c)) { if (c.c === '{') k = c.end!; continue }
      let stop = false
      switch (c.c) {
        case '{': break
        case 's': {
          const re = use(c.re), g = c.flags!.includes('g'), nth = +(/\d+/.exec(c.flags!)?.[0] ?? 0)
          let n = 0, did = false
          pat = pat.replace(new RegExp(re.source, [...new Set(re.flags + 'g' + (/[iI]/.test(c.flags!) ? 'i' : ''))].join('')), (...m) => {
            n++
            if (nth ? (g ? n < nth : n !== nth) : !g && n > 1) return m[0] as string
            did = true
            return replacement(c.rep!, m as (string | undefined)[])
          })
          if (did) { sub = true; if (c.flags!.includes('p')) out.push(pat); if (c.text) opt.write(c.text, pat + '\n') }
          break
        }
        case 'y': pat = [...pat].map((ch) => { const x = c.from!.indexOf(ch); return x < 0 ? ch : c.to![x] }).join(''); break
        case 'd': del = true; stop = true; break
        case 'D': if (pat.includes('\n')) { pat = pat.slice(pat.indexOf('\n') + 1); flushAfter(); k = -1; continue } del = true; stop = true; break
        case 'p': out.push(pat); break
        case 'P': out.push(pat.split('\n')[0]); break
        case '=': out.push(String(i)); break
        case 'l': out.push(JSON.stringify(pat).slice(1, -1) + '$'); break
        case 'q': case 'Q': quit = true; status = +(c.text || 0); if (c.c === 'Q') del = true; stop = true; break
        case 'n': if (i >= l.length) { stop = true; break } if (!opt.quiet) out.push(pat); flushAfter(); pat = l[i++]; break
        case 'N': if (i >= l.length) { stop = true; quit = true; break } pat += '\n' + l[i++]; break
        case 'g': pat = hold; break
        case 'G': pat += '\n' + hold; break
        case 'h': hold = pat; break
        case 'H': hold += '\n' + pat; break
        case 'x': [pat, hold] = [hold, pat]; break
        case 'a': after.push(c.text!); break
        case 'i': out.push(c.text!); break
        case 'c': if (!c.a2 || c.neg || !c.on) out.push(c.text!); del = true; stop = true; break
        case 'w': opt.write(c.text!, pat + '\n'); break
        case 'b': case 't': case 'T':
          if (c.c === 'b' || (c.c === 't') === sub) { if (c.c === 't') sub = false; if (!c.label) stop = true; else { const to = labels.get(c.label); if (to === undefined) throw new Error(`can't find label for jump to \`${c.label}'`); k = to } }
          break
      }
      if (stop) break
    }
    if (!del && !opt.quiet) out.push(pat)
    flushAfter()
  }
  return { out: out.length ? out.join('\n') + (noEol && !quit ? '' : '\n') : '', status }
}

function replacement(rep: string, m: (string | undefined)[]): string {
  let up: '' | 'U' | 'L' = '', once: '' | 'u' | 'l' = '', s = ''
  const add = (t: string) => { if (up) t = up === 'U' ? t.toUpperCase() : t.toLowerCase(); if (once && t) { t = (once === 'u' ? t[0].toUpperCase() : t[0].toLowerCase()) + t.slice(1); once = '' } s += t }
  for (let i = 0; i < rep.length; i++) {
    if (rep[i] === '&') add(m[0]!)
    else if (rep[i] === '\\' && i + 1 < rep.length) {
      const c = rep[++i]
      if (/\d/.test(c)) add(typeof m[+c] === 'string' && +c < m.length - 2 ? m[+c]! : '')
      else if (c === 'U' || c === 'L') up = c
      else if (c === 'E') up = ''
      else if (c === 'u' || c === 'l') once = c
      else add(c === 'n' ? '\n' : c === 't' ? '\t' : c)
    } else add(rep[i])
  }
  return s
}

function parse(s: string, opt: { ere: boolean }): Cmd[] {
  const cmds: Cmd[] = [], open: number[] = []
  let i = 0
  const ws = () => { while (/[ \t]/.test(s[i] ?? '')) i++ }
  const regex = (src: string, flags = '') => (src === '' ? null : new RegExp(ereToJs(opt.ere ? src : breToEre(src)).replace(/\\n/g, '\\n'), flags))
  /** Text up to an unescaped delimiter; `\delim` becomes the delimiter itself. */
  const until = (d: string, re: boolean): string => {
    let t = '', cls = false
    while (i < s.length && (s[i] !== d || cls)) {
      if (s[i] === '\\' && i + 1 < s.length) { if (s[i + 1] === d) t += d === '&' ? '\\&' : d; else t += s[i] + s[i + 1]; i += 2; continue }
      if (re && s[i] === '[' && !cls) { cls = true; t += s[i++]; if (s[i] === '^') t += s[i++]; if (s[i] === ']') t += s[i++]; continue }
      if (re && s[i] === ']') cls = false
      t += s[i++]
    }
    if (i >= s.length) throw new Error(`unterminated command "${s}"`)
    i++
    return t
  }
  const addr = (): Addr | undefined => {
    ws()
    const m = /^(\d+)(?:~(\d+))?/.exec(s.slice(i))
    if (m) { i += m[0].length; return m[2] !== undefined ? { t: 'step', n: +m[1], m: +m[2] } : { t: 'line', n: +m[1] } }
    if (s[i] === '$') { i++; return { t: 'last' } }
    if (s[i] === '/' || (s[i] === '\\' && s[i + 1])) { if (s[i] === '\\') i++; const d = s[i++]; const src = until(d, true); let f = ''; while (s[i] === 'I') { f = 'i'; i++ } return { t: 're', re: regex(src, f) } }
    return undefined
  }
  while (i < s.length) {
    while (/[\s;]/.test(s[i] ?? '')) i++
    if (i >= s.length) break
    if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue }
    const c: Cmd = { neg: false, c: '', on: false, until: 0 }
    c.a1 = addr(); ws()
    if (c.a1 && s[i] === ',') { i++; ws(); if (s[i] === '+') { i++; const m = /^\d+/.exec(s.slice(i)); i += m?.[0].length ?? 0; c.a2 = { t: 'plus', n: +(m?.[0] ?? 0) } } else c.a2 = addr(); if (!c.a2) throw new Error("unexpected `,'") }
    ws()
    while (s[i] === '!') { c.neg = true; i++; ws() }
    c.c = s[i++]
    switch (c.c) {
      case '{': open.push(cmds.length); break
      case '}': { const o = open.pop(); if (o === undefined) throw new Error("unexpected `}'"); cmds[o].end = cmds.length; break }
      case 's': { const d = s[i++]; const src = until(d, true); c.rep = until(d, false); const m = /^[gpiIeMm0-9]*/.exec(s.slice(i))!; c.flags = m[0]; i += m[0].length; if (s[i] === 'w') { i++; ws(); const e = s.indexOf('\n', i); c.text = s.slice(i, e < 0 ? undefined : e).trim(); i = e < 0 ? s.length : e } c.re = regex(src, /[mM]/.test(c.flags) ? 'm' : ''); break }
      case 'y': { const d = s[i++]; const un = (t: string) => [...t.replace(/\\n/g, '\n').replace(/\\\\/g, '\\')]; c.from = un(until(d, false)); c.to = un(until(d, false)); if (c.from.length !== c.to.length) throw new Error("strings for `y' command are different lengths"); break }
      case 'a': case 'i': case 'c': {
        ws()
        if (s[i] === '\\') { i++; ws(); if (s[i] === '\n') i++ }
        let t = ''
        while (i < s.length && s[i] !== '\n') { if (s[i] === '\\' && i + 1 < s.length) { t += s[i + 1]; i += 2 } else t += s[i++] }
        c.text = t; break
      }
      case ':': case 'b': case 't': case 'T': { ws(); const m = /^[^\s;}]*/.exec(s.slice(i))!; c.label = m[0]; i += m[0].length; break }
      case 'w': { ws(); const e = s.indexOf('\n', i); c.text = s.slice(i, e < 0 ? undefined : e).trim(); i = e < 0 ? s.length : e; break }
      case 'q': case 'Q': { ws(); const m = /^\d*/.exec(s.slice(i))!; c.text = m[0]; i += m[0].length; break }
      case 'd': case 'D': case 'p': case 'P': case '=': case 'l': case 'n': case 'N': case 'g': case 'G': case 'h': case 'H': case 'x': break
      default: throw new Error(`unknown command: \`${c.c ?? ''}'`)
    }
    cmds.push(c)
  }
  if (open.length) throw new Error("unmatched `{'")
  return cmds
}
