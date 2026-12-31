/** Stand-ins for the programs GMT starts with system() and popen(): Ghostscript, FFmpeg, GraphicsMagick and LaTeX.
 *  They understand the command lines GMT writes (and simple ones of the same kind in a script), not the programs' full
 *  range of options. Everything else GMT calls (rm, mv, bash frame scripts, ...) runs in our own shell. */

import { basename, dirname } from '../lib/paths'
import type { Result, Vfs } from '../lib/shell'
import { GIFEncoder, applyPalette, quantize } from 'gifenc'
import { bmpEncode, pngEncode, ppmEncode, tiffEncode } from './psImage'
import { psToSvg } from './psInterpreter'

export interface Pixels { width: number; height: number; rgba: Uint8Array }

/** What only the page (main thread) can do. Every call blocks the worker until the answer is there; see blocking.ts. */
export interface Page {
  /** One of our own data files; null when it is not deployed. */
  data(dir: 'data' | 'remote', file: string): Uint8Array | null
  /** A file of the GMT data server, through the proxy. `status` 0: no connection. */
  server(path: string, head: boolean): { status: number; size: number; data?: Uint8Array }
  /** Draws an SVG on a canvas. 'raw' returns the RGBA pixels. */
  raster(svg: string, width: number, height: number, type: 'image/png' | 'image/jpeg' | 'raw', quality: number): Uint8Array
  /** The pixels of an image file. */
  decode(image: Uint8Array): Pixels
  /** Encodes PNG frames. The sound track is a whole audio file; `tempo` speeds it up or slows it down. */
  video(kind: 'mp4' | 'webm', frames: Uint8Array[], fps: number, opts: { alpha: boolean; crf?: number; audio?: Uint8Array; tempo?: number }): Uint8Array
  /** Length of an audio file in seconds. */
  duration(audio: Uint8Array): number
  /** Typesets a line of LaTeX text (math between dollar signs) and returns it as EPS. */
  latex(source: string, family: string): Uint8Array
}

export interface Host {
  vfs: Vfs
  page: Page
  log(stream: 'info' | 'stderr', text: string): void
  /** While the page only wants the figures of a `gmt end`, Ghostscript has nothing to do: see GmtRuntime.end(). */
  gsIdle: boolean
}

const enc = new TextEncoder()
const none = new Uint8Array()
const done = (text = ''): Result => ({ status: 0, stdout: text ? enc.encode(text) : none, unread: true })

/** Runs one of the programs, or returns null when there is no such program. Problems are thrown. */
export function runProgram(host: Host, name: string, args: string[], stdin: Uint8Array | null): { result: Result; stderr?: string } | null {
  switch (basename(name)) {
    case 'gs': case 'gswin64c': case 'gswin32c': return ghostscript(host, args, stdin)
    case 'gm': return { result: graphicsMagick(host, args) }
    case 'convert': case 'magick': return { result: toGif(host, args) }
    case 'ffmpeg': return { result: ffmpeg(host, args) }
    case 'ffprobe': return { result: ffprobe(host, args) }
    case 'latex': case 'pdflatex': return { result: latex(host, args) }
    case 'dvips': return { result: dvips(host, args) }
    default: return null
  }
}

const need = (host: Host, name: string): Uint8Array => {
  const d = host.vfs.read(name)
  if (!d) throw new Error(`${name}: No such file or directory`)
  return d
}

// ------------------------------------------------------------------------------------------------ Ghostscript
/** The PDF GMT makes on the way to a raster image of a transparent figure: we keep the PostScript instead. */
const intermediate = new Map<string, Uint8Array>()

function ghostscript(host: Host, args: string[], stdin: Uint8Array | null): { result: Result; stderr?: string } {
  if (args.includes('--version')) return { result: done('10.02.1\n') }
  if (args.includes('--help') || args.includes('-h')) return { result: done('GPL Ghostscript (WebGMT stand-in)\n') }
  const opt = (re: RegExp) => { for (const a of args) { const m = re.exec(a); if (m) return m.slice(1) } return null }
  const device = opt(/^-sDEVICE=(.*)$/)?.[0] ?? ''
  const out = opt(/^-sOutputFile=(.*)$/)?.[0] ?? opt(/^-o(.+)$/)?.[0] ?? ''
  const files = args.filter((a) => a === '-' || (!a.startsWith('-') && !a.startsWith('@')))
  if (!files.length) throw new Error('gs: no input file')
  if (host.gsIdle) return device === 'bbox' ? { result: done(), stderr: '%%BoundingBox: 0 0 100 100\n%%HiResBoundingBox: 0 0 100 100\n' } : { result: done() }

  const input = files[files.length - 1]
  const ps = input === '-' ? stdin ?? none : intermediate.get(input) ?? need(host, input)
  if (device === 'bbox') {
    const { bbox } = psToSvg(buffer(ps), { noPageFill: true })
    const [x0, y0, x1, y1] = bbox ?? [0, 0, 0, 0]
    return { result: done(), stderr: `%%BoundingBox: ${Math.floor(x0)} ${Math.floor(y0)} ${Math.ceil(x1)} ${Math.ceil(y1)}\n%%HiResBoundingBox: ${[x0, y0, x1, y1].map((v) => v.toFixed(6)).join(' ')}\n` }
  }
  if (!out) throw new Error('gs: no output file')

  // -g is in pixels of the internal resolution -r, which -dDownScaleFactor reduces afterwards
  const factor = +(opt(/^-dDownScaleFactor=(\d+)$/)?.[0] ?? 1)
  const res = opt(/^-r([\d.]+)(?:x([\d.]+))?$/)
  const dpi = res ? +res[0] : 72, dpiY = res?.[1] ? +res[1] : dpi
  const size = opt(/^-g(\d+)x(\d+)$/)
  const media = /%%HiResBoundingBox:\s*0\s+0\s+([\d.]+)\s+([\d.]+)/.exec(latin(ps.subarray(0, 4096))) ?? /%%BoundingBox:\s*0\s+0\s+(\d+)\s+(\d+)/.exec(latin(ps.subarray(0, 4096)))
  const page = size ? { w: (+size[0] * 72) / dpi, h: (+size[1] * 72) / dpiY } : media ? { w: +media[1], h: +media[2] } : { w: 612, h: 792 }
  const w = Math.max(1, Math.round((page.w * dpi) / 72 / factor)), h = Math.max(1, Math.round((page.h * dpiY) / 72 / factor))

  if (device === 'pdfwrite') {
    if (/_intermediate\.pdf$/.test(out)) { intermediate.clear(); intermediate.set(out, ps.slice()); host.vfs.write(out, enc.encode('%PDF-1.4\n')); return { result: done() } }
    const { svg } = psToSvg(buffer(ps), { page })
    const k = Math.min(dpi, 300) / 72   // the page is an image: more than 300 dpi only makes the file large
    const pw = Math.max(1, Math.round(page.w * k)), ph = Math.max(1, Math.round(page.h * k))
    host.vfs.write(out, imagePdf(host.page.raster(svg, pw, ph, 'image/jpeg', 0.95), pw, ph, page.w, page.h))
    return { result: done() }
  }
  if (device === 'svg') { host.vfs.write(out, enc.encode(psToSvg(buffer(ps), { page, background: null }).svg)); return { result: done() } }

  const clear = device === 'pngalpha'
  const { svg } = psToSvg(buffer(ps), { page, background: clear ? null : 'white' })
  const raw = (): Pixels => ({ width: w, height: h, rgba: host.page.raster(svg, w, h, 'raw', 1) })
  const quality = +(opt(/^-dJPEGQ=(\d+)$/)?.[0] ?? 90) / 100
  let data: Uint8Array
  if (/^png(16m|alpha|256)$/.test(device)) data = host.page.raster(svg, w, h, 'image/png', 1)
  else if (/^pnggray$/.test(device)) { const p = gray(raw()); data = pngEncode(rgbOf(p), w, h) }
  else if (device === 'jpeg') data = host.page.raster(svg, w, h, 'image/jpeg', quality)
  else if (device === 'jpeggray') data = host.page.raster(svg.replace('<defs>', '<style>svg{filter:grayscale(1)}</style><defs>'), w, h, 'image/jpeg', quality)
  else if (/^tiff(24nc|gray)$/.test(device)) data = tiffEncode(device === 'tiffgray' ? gray(raw()) : raw(), dpi)
  else if (/^bmp(16m|gray)$/.test(device)) data = bmpEncode(device === 'bmpgray' ? gray(raw()) : raw(), dpi)
  else if (/^p[pg]mraw$/.test(device)) data = ppmEncode(raw())
  else throw new Error(`gs: output device ${device || '(none)'} is not available in WebGMT`)
  host.vfs.write(out, data)
  return { result: done() }
}

const buffer = (b: Uint8Array) => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer) as ArrayBuffer
const latin = (b: Uint8Array) => new TextDecoder('latin1').decode(b)
const gray = (p: Pixels): Pixels => {
  const d = p.rgba.slice()
  for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])
  return { ...p, rgba: d }
}
const rgbOf = (p: Pixels) => { const d = new Uint8Array(p.width * p.height * 3); for (let i = 0, o = 0; i < p.rgba.length; i += 4) { d[o++] = p.rgba[i]; d[o++] = p.rgba[i + 1]; d[o++] = p.rgba[i + 2] } return d }

/** A one-page PDF that shows a JPEG image over the whole page (w x h points). */
export function imagePdf(jpeg: Uint8Array, px: number, py: number, w: number, h: number): Uint8Array {
  const parts: Uint8Array[] = []
  const offsets: number[] = []
  let len = 0
  const add = (p: Uint8Array | string) => { const b = typeof p === 'string' ? enc.encode(p) : p; parts.push(b); len += b.length }
  const obj = (n: number, body: string) => { offsets[n] = len; add(`${n} 0 obj\n${body}\nendobj\n`) }
  add('%PDF-1.4\n')
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>')
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`)
  const content = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} 0 0 cm /Im0 Do Q`
  obj(4, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
  offsets[5] = len
  add(`5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${px} /Height ${py} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`)
  add(jpeg)
  add('\nendstream\nendobj\n')
  const xref = len
  add(`xref\n0 6\n0000000000 65535 f \n${[1, 2, 3, 4, 5].map((n) => String(offsets[n]).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`)
  const out = new Uint8Array(len)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

// ------------------------------------------------------------------------------------------------ animations
/** The files that match `dir/name_*.png` or `dir/name_[05].png` (GMT's stride patterns), in order. */
function expand(host: Host, pattern: string): string[] {
  if (!/[*?[]/.test(pattern)) return [pattern]
  const dir = dirname(pattern)
  const re = new RegExp('^' + basename(pattern).replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
  return (host.vfs.list?.(dir || '.') ?? []).filter((n) => re.test(n)).sort().map((n) => (dir ? `${dir}/${n}` : n))
}

function graphicsMagick(host: Host, args: string[]): Result {
  if (args[0] === 'version') return done('GraphicsMagick 1.3.42 (WebGMT stand-in) http://www.GraphicsMagick.org/\n')
  if (args[0] === 'convert') return toGif(host, args.slice(1))
  throw new Error(`gm ${args[0] ?? ''}: only "gm convert" to a GIF is available in WebGMT`)
}

/** convert -delay N -loop N frames... out.gif (also: one image to another raster format) */
function toGif(host: Host, args: string[]): Result {
  let delay = 10, loop = 0
  const files: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-delay') delay = parseFloat(args[++i])
    else if (args[i] === '-loop') loop = parseInt(args[++i])
    else if (/^[-+](dither|coalesce|strip)$/.test(args[i])) continue
    else if (/^[-+]\D/.test(args[i])) throw new Error(`convert: option ${args[i]} is not available in WebGMT`)
    else files.push(args[i])
  }
  const out = files.pop()
  const frames = files.flatMap((f) => expand(host, f))
  if (!out || !frames.length) throw new Error('convert: no images found')
  if (!/\.gif$/i.test(out)) {
    const p = host.page.decode(need(host, frames[0]))
    if (/\.tiff?$/i.test(out)) host.vfs.write(out, tiffEncode(p, 72))
    else if (/\.bmp$/i.test(out)) host.vfs.write(out, bmpEncode(p, 72))
    else if (/\.ppm$/i.test(out)) host.vfs.write(out, ppmEncode(p))
    else if (/\.png$/i.test(out)) host.vfs.write(out, pngEncode(p.rgba, p.width, p.height, 4))
    else throw new Error(`convert: cannot write ${out}`)
    return done()
  }
  const gif = GIFEncoder()
  for (const f of frames) {
    const p = host.page.decode(need(host, f))
    const palette = quantize(p.rgba, 256)
    gif.writeFrame(applyPalette(p.rgba, palette), p.width, p.height, { palette, delay: delay * 10, repeat: loop })
  }
  gif.finish()
  host.vfs.write(out, gif.bytes())
  return done()
}

/** ffmpeg ... -framerate R -i "dir/name_%05d.png" [-i sound [-af atempo=X]] -vcodec CODEC ... out.mp4|webm|gif */
function ffmpeg(host: Host, args: string[]): Result {
  if (args.includes('-version')) return done('ffmpeg version 6.0 (WebGMT stand-in) Copyright (c) the FFmpeg developers\n')
  const out = args[args.length - 1]
  const after = (o: string) => { const i = args.lastIndexOf(o); return i >= 0 ? args[i + 1] : undefined }
  const inputs = args.flatMap((a, i) => (args[i - 1] === '-i' ? [a] : []))
  const images = inputs.find((f) => /%0?\d*d|[*?[]/.test(f))
  if (!images) throw new Error('ffmpeg: only a series of images can be turned into a video in WebGMT')
  const fps = parseFloat(after('-framerate') ?? after('-r') ?? '25')
  const frames: Uint8Array[] = []
  const num = /%0?(\d*)d/.exec(images)
  if (num) {
    const name = (n: number) => images.replace(num[0], String(n).padStart(+(num[1] || 0), '0'))
    let n = +(after('-start_number') ?? 0)
    while (n < 5 && !host.vfs.read(name(n))) n++   // like FFmpeg: the series may start at 0 to 4
    for (let d = host.vfs.read(name(n)); d; d = host.vfs.read(name(++n))) frames.push(d)
  } else for (const f of expand(host, images)) frames.push(need(host, f))
  if (!frames.length) throw new Error(`ffmpeg: ${images}: no such images`)
  const sound = inputs.find((f) => f !== images)
  const tempo = /atempo=([\d.]+)/.exec(after('-af') ?? '')?.[1]
  const kind = /\.(mp4|m4v|mov)$/i.test(out) ? 'mp4' : /\.webm$/i.test(out) ? 'webm' : null
  if (!kind) throw new Error(`ffmpeg: ${out}: only .mp4 and .webm can be written in WebGMT`)
  host.log('info', `Encoding ${frames.length} frames as ${basename(out)}`)
  host.vfs.write(out, host.page.video(kind, frames, fps, {
    alpha: /yuva/.test(after('-pix_fmt') ?? ''), crf: after('-crf') ? +after('-crf')! : undefined,
    audio: sound ? need(host, sound) : undefined, tempo: tempo ? +tempo : undefined,
  }))
  return done()
}

function ffprobe(host: Host, args: string[]): Result {
  const i = args.indexOf('-i')
  const file = i >= 0 ? args[i + 1] : args[args.length - 1]
  return done(host.page.duration(need(host, file)).toFixed(6) + '\n')
}

// ------------------------------------------------------------------------------------------------ LaTeX
function latex(host: Host, args: string[]): Result {
  if (args.includes('--version')) return done('pdfTeX 3.14 (WebGMT stand-in: MathJax)\n')
  const file = args[args.length - 1]
  host.vfs.write(file.replace(/\.tex$/, '') + '.dvi', need(host, file))   // dvips does the work
  return done()
}

function dvips(host: Host, args: string[]): Result {
  if (args.includes('--version')) return done('dvips(k) 5.997 (WebGMT stand-in)\n')
  const o = args.indexOf('-o')
  const src = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-o')
  if (!src || o < 0) throw new Error('dvips: usage: dvips file.dvi -o file.eps')
  const tex = latin(need(host, src.endsWith('.dvi') ? src : src + '.dvi'))
  const utf8 = new TextDecoder().decode(need(host, src.endsWith('.dvi') ? src : src + '.dvi'))
  const body = /\\begin\{document\}([\s\S]*)\\end\{document\}/.exec(utf8)?.[1] ?? utf8
  const family = /\\fontfamily\{(\w+)\}/.exec(tex)?.[1] ?? ''
  host.vfs.write(args[o + 1], host.page.latex(body.replace(/\\thispagestyle\{\w+\}|\\fontfamily\{\w+\}|\\selectfont/g, '').trim(), family))
  return done()
}
