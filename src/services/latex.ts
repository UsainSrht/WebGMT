/** LaTeX labels (GMT's @[...@[ and <math>...</math>): MathJax typesets the line, and its glyph outlines become a small
 *  EPS file, which GMT places like the one a real LaTeX would have made. Loaded only when a script uses LaTeX. */
import { mathjax } from 'mathjax-full/js/mathjax.js'
import { TeX } from 'mathjax-full/js/input/tex.js'
import { SVG } from 'mathjax-full/js/output/svg.js'
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js'
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js'
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js'
import { psToSvg } from '../workers/psInterpreter'

const adaptor = liteAdaptor()
RegisterHTMLHandler(adaptor)
const packages = [...AllPackages.filter((p) => !/^(noerrors|noundefined|bussproofs)$/.test(p)), 'textmacros']
const doc = mathjax.document('', { InputJax: new TeX({ packages }), OutputJax: new SVG({ fontCache: 'none' }) })

/** LaTeX's default size: 10 points to the em. */
const EM = 10
const enc = new TextEncoder()

/** @param source a line of LaTeX text, with formulas between dollar signs
 *  @param family the LaTeX font family GMT chose for the text around them (phv: Helvetica, pcr: Courier, ...) */
export function latexToEps(source: string, family = ''): Uint8Array {
  const text = /^(phv|pag)$/.test(family) ? `\\textsf{${source}}` : family === 'pcr' ? `\\texttt{${source}}` : source
  const node = doc.convert(`\\text{${text}}`, { display: false, em: EM, ex: EM / 2, containerWidth: 1e5 })
  const html = adaptor.outerHTML(node)
  const bad = /data-mjx-error="([^"]*)"/.exec(html)
  if (bad) throw new Error(`LaTeX: ${bad[1]} in: ${source}`)
  const out: string[] = []
  const root = (adaptor.tags(node, 'svg') as Node[])[0]
  walk(root, out, true)
  const body = `gsave ${EM / 1000} dup scale\n${out.join('\n')}\ngrestore\n`
  // the box of the ink, as `dvips -E` finds it
  const measure = `%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: -5000 -5000 5000 5000\n${body}`
  const b = psToSvg(enc.encode(measure).buffer as ArrayBuffer).bbox ?? [0, 0, 1, 1]
  const n = (v: number) => v.toFixed(4)
  return enc.encode(`%!PS-Adobe-3.0 EPSF-3.0
%%Creator: WebGMT with MathJax
%%BoundingBox: ${Math.floor(b[0])} ${Math.floor(b[1])} ${Math.ceil(b[2])} ${Math.ceil(b[3])}
%%HiResBoundingBox: ${b.map(n).join(' ')}
%%EndComments
${body}showpage
%%EOF
`)
}

type Node = any
const attr = (n: Node, k: string) => adaptor.getAttribute(n, k) as string | undefined

function walk(n: Node, out: string[], root = false): void {
  const kind = adaptor.kind(n)
  if (kind === '#text' || kind === '#comment' || kind === 'style' || kind === 'title') return
  const kids = () => { for (const c of adaptor.childNodes(n) as Node[]) walk(c, out) }
  const t = transform(attr(n, 'transform') ?? '')
  switch (kind) {
    case 'svg': {
      // The formula has y up inside its first <g transform="scale(1,-1)">; an <svg> inside it (stretched symbols) is a
      // window on its own coordinates.
      if (root) { out.push('gsave 1 -1 scale'); kids(); out.push('grestore'); return }
      const v = (attr(n, 'viewBox') ?? '').split(/[\s,]+/).map(Number), num = (k: string) => parseFloat(attr(n, k) ?? '0')
      const [x, y, w, h] = [num('x'), num('y'), num('width'), num('height')]
      out.push('gsave', `${x} ${y} translate`)
      if (v.length === 4 && v[2] && v[3]) out.push(`newpath 0 0 moveto ${w} 0 lineto ${w} ${h} lineto 0 ${h} lineto closepath clip newpath`, `${w / v[2]} ${h / v[3]} scale ${-v[0]} ${-v[1]} translate`)
      kids(); out.push('grestore')
      return
    }
    case 'path': out.push(`gsave ${t} newpath`, path(attr(n, 'd') ?? ''), 'fill grestore'); return
    case 'rect': {
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((k) => parseFloat(attr(n, k) ?? '0'))
      if (w && h) out.push(attr(n, 'fill') === 'none' ? `gsave ${t} newpath ${x} ${y} moveto ${w} 0 rlineto 0 ${h} rlineto ${-w} 0 rlineto closepath 60 setlinewidth stroke grestore` : `gsave ${t} newpath ${x} ${y} moveto ${w} 0 rlineto 0 ${h} rlineto ${-w} 0 rlineto closepath fill grestore`)
      return
    }
    case 'line': out.push(`gsave ${t} newpath ${attr(n, 'x1')} ${attr(n, 'y1')} moveto ${attr(n, 'x2')} ${attr(n, 'y2')} lineto 60 setlinewidth stroke grestore`); return
    case 'text': { // a character MathJax has no outline for
      const s = adaptor.textContent(n).replace(/[()\\]/g, '\\$&')
      out.push(`gsave ${t} /Times-Roman findfont 1000 scalefont setfont 0 0 moveto (${s}) show grestore`)
      return
    }
    default: {
      const colour = attr(n, 'fill'), rgb = /^#([0-9a-f]{6})$/i.exec(colour ?? '')?.[1] ?? NAMED[colour ?? '']
      out.push(`gsave ${t}`)
      if (rgb) out.push([0, 2, 4].map((i) => (parseInt(rgb.slice(i, i + 2), 16) / 255).toFixed(3)).join(' ') + ' setrgbcolor')
      kids()
      out.push('grestore')
    }
  }
}
const NAMED: Record<string, string> = { red: 'ff0000', green: '008000', blue: '0000ff', black: '000000', white: 'ffffff', gray: '808080', orange: 'ffa500', purple: '800080', brown: 'a52a2a', cyan: '00ffff', magenta: 'ff00ff', yellow: 'ffff00' }

function transform(t: string): string {
  return [...t.matchAll(/(translate|scale|rotate|matrix)\(([^)]*)\)/g)].map(([, op, a]) => {
    const v = a.split(/[\s,]+/).filter(Boolean).map(Number)
    if (op === 'translate') return `${v[0]} ${v[1] ?? 0} translate`
    if (op === 'scale') return `${v[0]} ${v[1] ?? v[0]} scale`
    if (op === 'rotate') return `${v[0]} rotate`
    return `[${v.join(' ')}] concat`
  }).join(' ')
}

/** SVG path data (absolute commands, as MathJax writes it) as PostScript. */
function path(d: string): string {
  const out: string[] = []
  let x = 0, y = 0, sx = 0, sy = 0, qx = 0, qy = 0, last = ''
  const quad = (cx: number, cy: number, ex: number, ey: number) => {
    out.push([x + (2 * (cx - x)) / 3, y + (2 * (cy - y)) / 3, ex + (2 * (cx - ex)) / 3, ey + (2 * (cy - ey)) / 3, ex, ey].map((v) => +v.toFixed(2)).join(' ') + ' curveto')
    qx = cx; qy = cy; x = ex; y = ey
  }
  for (const [, op, args] of d.matchAll(/([MLHVQTCSZ])([^A-Za-z]*)/g)) {
    const v = (args.match(/-?\d*\.?\d+(?:e-?\d+)?/g) ?? []).map(Number)
    if (op === 'Z') { out.push('closepath'); x = sx; y = sy; last = op; continue }
    const size = { M: 2, L: 2, H: 1, V: 1, Q: 4, T: 2, C: 6, S: 4 }[op]!
    for (let i = 0; i + size <= v.length; i += size) {
      const a = v.slice(i, i + size)
      if (op === 'M' && i === 0) { [x, y] = a; sx = x; sy = y; out.push(`${x} ${y} moveto`) }
      else if (op === 'M' || op === 'L') { [x, y] = a; out.push(`${x} ${y} lineto`) }
      else if (op === 'H') { x = a[0]; out.push(`${x} ${y} lineto`) }
      else if (op === 'V') { y = a[0]; out.push(`${x} ${y} lineto`) }
      else if (op === 'Q') quad(a[0], a[1], a[2], a[3])
      else if (op === 'T') quad(/[QT]/.test(last) ? 2 * x - qx : x, /[QT]/.test(last) ? 2 * y - qy : y, a[0], a[1])
      else if (op === 'C') { out.push(a.join(' ') + ' curveto'); qx = a[2]; qy = a[3]; x = a[4]; y = a[5] }
      else { const c = /[CS]/.test(last) ? [2 * x - qx, 2 * y - qy] : [x, y]; out.push([...c, ...a].join(' ') + ' curveto'); qx = a[0]; qy = a[1]; x = a[2]; y = a[3] }
      last = op
    }
  }
  return out.join('\n')
}
