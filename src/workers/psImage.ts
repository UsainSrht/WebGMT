/** Image support for the PostScript renderer: GMT embeds grdimage/colorbar/EPS pictures as
 *  `<< /ImageType 1 ... /DataSource currentfile /ASCII85Decode filter /FlateDecode filter >> image` followed by the
 *  encoded samples in the PostScript stream itself. */
import { unzlibSync, zlibSync } from 'fflate'

/** Pull inline image data (after `image` or `imagemask`) out of the source (so the tokenizer never sees it) and leave a marker in its place. */
export function extractImageData(src: string): { src: string; images: string[] } {
  const images: string[] = []
  const out = src.replace(/\/DataSource\s+currentfile([\s\S]{0,200}?)>>\s*(image|imagemask)[ \t]*\r?\n([\s\S]*?~>)/g, (_m, filters: string, op: string, data: string) => {
    images.push(data)
    return `/DataSource (@@IMG${images.length - 1}@@)${filters}>> ${op}\n`
  })
  return { src: out, images }
}

export function ascii85Decode(text: string): Uint8Array {
  const out: number[] = []
  let group: number[] = []
  const flush = (n: number) => {
    let v = 0
    for (let i = 0; i < 5; i++) v = v * 85 + (group[i] ?? 84)
    for (let i = 0; i < n - 1; i++) out.push((v >>> (24 - 8 * i)) & 255)
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 126) break                         // '~' ends the data ('~>')
    if (c <= 32) continue
    if (c === 122 && group.length === 0) { out.push(0, 0, 0, 0); continue } // 'z' = four zero bytes
    group.push(c - 33)
    if (group.length === 5) { flush(5); group = [] }
  }
  if (group.length > 1) flush(group.length)
  return Uint8Array.from(out)
}

export function asciiHexDecode(text: string): Uint8Array {
  const h = text.replace(/[^0-9a-fA-F]/g, '')
  const out = new Uint8Array(Math.floor(h.length / 2))
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16)
  return out
}

export function runLengthDecode(data: Uint8Array): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < data.length;) {
    const n = data[i++]
    if (n === 128) break
    if (n < 128) { for (let k = 0; k <= n && i < data.length; k++) out.push(data[i++]) }
    else { const b = data[i++]; for (let k = 0; k < 257 - n; k++) out.push(b) }
  }
  return Uint8Array.from(out)
}

export function applyFilters(raw: string | Uint8Array, chain: string[]): Uint8Array {
  let data: Uint8Array | null = typeof raw === 'string' ? null : raw
  let text = typeof raw === 'string' ? raw : ''
  for (const f of chain) {
    if (f === 'ASCII85Decode') data = ascii85Decode(text)
    else if (f === 'ASCIIHexDecode') data = asciiHexDecode(text)
    else if (f === 'FlateDecode') data = unzlibSync(data ?? new Uint8Array())
    else if (f === 'RunLengthDecode') data = runLengthDecode(data ?? new Uint8Array())
    else throw new Error(`unsupported image filter ${f}`)
    text = ''
  }
  return data ?? new Uint8Array()
}

let crcTable: Uint32Array | null = null
function crc32(buf: Uint8Array): number {
  if (!crcTable) { crcTable = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0 } }
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Encode 8-bit RGB (3 channels) or RGBA (4) pixels as a PNG file. */
export function pngEncode(px: Uint8Array, width: number, height: number, channels: 3 | 4 = 3): Uint8Array {
  const row = width * channels
  const raw = new Uint8Array((row + 1) * height)
  for (let y = 0; y < height; y++) raw.set(px.subarray(y * row, (y + 1) * row), y * (row + 1) + 1)
  const idat = zlibSync(raw, { level: 6 })
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, data.length)
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
    out.set(data, 8)
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
    return out
  }
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = channels === 4 ? 6 : 2
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array())]
  const total = parts.reduce((n, p) => n + p.length, 0)
  const png = new Uint8Array(total)
  let o = 0
  for (const p of parts) { png.set(p, o); o += p.length }
  return png
}

export function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[])
  return btoa(s)
}

export type ColorSpace = { kind: 'gray' } | { kind: 'rgb' } | { kind: 'cmyk' } | { kind: 'indexed'; base: 'rgb' | 'gray' | 'cmyk'; hival: number; lookup: Uint8Array }

/** Convert packed image samples to 8-bit RGB, or to RGBA when `hide` gives the sample values of a transparent colour
 *  (PostScript's /MaskColor). */
export function samplesToRgb(data: Uint8Array, w: number, h: number, bpc: number, cs: ColorSpace, decode: number[], hide?: number[]): Uint8Array {
  const ncomp = cs.kind === 'rgb' ? 3 : cs.kind === 'cmyk' ? 4 : 1
  const rowBytes = Math.ceil((w * ncomp * bpc) / 8)
  const maxv = (1 << bpc) - 1
  const nout = hide ? 4 : 3
  const out = new Uint8Array(w * h * nout)
  const sample = (row: number, idx: number): number => {
    if (bpc === 8) return data[row * rowBytes + idx] ?? 0
    if (bpc === 16) return data[row * rowBytes + idx * 2] ?? 0
    const bit = idx * bpc
    const byte = data[row * rowBytes + (bit >> 3)] ?? 0
    return (byte >> (8 - bpc - (bit & 7))) & maxv
  }
  const dec = (v: number, c: number) => {
    const lo = decode[c * 2] ?? 0, hi = decode[c * 2 + 1] ?? 1
    return lo + (v * (hi - lo)) / (bpc === 16 ? 255 : maxv)
  }
  const cmyk = (c: number, m: number, y: number, k: number) => [255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k)]
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0
      if (cs.kind === 'rgb') {
        r = dec(sample(y, x * 3), 0) * 255; g = dec(sample(y, x * 3 + 1), 1) * 255; b = dec(sample(y, x * 3 + 2), 2) * 255
      } else if (cs.kind === 'cmyk') {
        [r, g, b] = cmyk(dec(sample(y, x * 4), 0), dec(sample(y, x * 4 + 1), 1), dec(sample(y, x * 4 + 2), 2), dec(sample(y, x * 4 + 3), 3))
      } else if (cs.kind === 'gray') {
        r = g = b = dec(sample(y, x), 0) * 255
      } else {
        const idx = Math.max(0, Math.min(cs.hival, Math.round(dec(sample(y, x), 0)))), t = cs.lookup
        if (cs.base === 'rgb') { r = t[idx * 3] ?? 0; g = t[idx * 3 + 1] ?? 0; b = t[idx * 3 + 2] ?? 0 }
        else if (cs.base === 'cmyk') [r, g, b] = cmyk(...([0, 1, 2, 3].map((i) => (t[idx * 4 + i] ?? 0) / 255) as [number, number, number, number]))
        else r = g = b = t[idx] ?? 0
      }
      const o = (y * w + x) * nout
      out[o] = r; out[o + 1] = g; out[o + 2] = b
      if (hide) out[o + 3] = hide.every((v, c) => sample(y, x * ncomp + c) === v) ? 0 : 255
    }
  }
  return out
}

/** imagemask: the pixels to paint in the given colour, the others transparent (RGBA). */
export function samplesToMask(data: Uint8Array, w: number, h: number, paintOnes: boolean, rgb: number[]): Uint8Array {
  const rowBytes = Math.ceil(w / 8)
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const bit = ((data[y * rowBytes + (x >> 3)] ?? 0) >> (7 - (x & 7))) & 1
    const o = (y * w + x) * 4
    out[o] = rgb[0]; out[o + 1] = rgb[1]; out[o + 2] = rgb[2]
    out[o + 3] = (bit === 1) === paintOnes ? 255 : 0
  }
  return out
}

type Rgba = { width: number; height: number; rgba: Uint8Array }

/** Uncompressed 24-bit Windows bitmap. */
export function bmpEncode({ width: w, height: h, rgba }: Rgba, dpi: number): Uint8Array {
  const row = (w * 3 + 3) & ~3
  const out = new Uint8Array(54 + row * h), dv = new DataView(out.buffer)
  out[0] = 66; out[1] = 77
  dv.setUint32(2, out.length, true); dv.setUint32(10, 54, true); dv.setUint32(14, 40, true)
  dv.setInt32(18, w, true); dv.setInt32(22, h, true); dv.setUint16(26, 1, true); dv.setUint16(28, 24, true)
  dv.setUint32(34, row * h, true); dv.setUint32(38, Math.round(dpi / 0.0254), true); dv.setUint32(42, Math.round(dpi / 0.0254), true)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, o = 54 + (h - 1 - y) * row + x * 3
    out[o] = rgba[i + 2]; out[o + 1] = rgba[i + 1]; out[o + 2] = rgba[i]
  }
  return out
}

/** Binary PPM (P6). */
export function ppmEncode({ width: w, height: h, rgba }: Rgba): Uint8Array {
  const head = new TextEncoder().encode(`P6\n${w} ${h}\n255\n`)
  const out = new Uint8Array(head.length + w * h * 3)
  out.set(head)
  for (let i = 0, o = head.length; i < rgba.length; i += 4) { out[o++] = rgba[i]; out[o++] = rgba[i + 1]; out[o++] = rgba[i + 2] }
  return out
}

/** RGB TIFF with Deflate compression, one strip. */
export function tiffEncode({ width: w, height: h, rgba }: Rgba, dpi: number): Uint8Array {
  const rgb = new Uint8Array(w * h * 3)
  for (let i = 0, o = 0; i < rgba.length; i += 4) { rgb[o++] = rgba[i]; rgb[o++] = rgba[i + 1]; rgb[o++] = rgba[i + 2] }
  const data = zlibSync(rgb)
  const SHORT = 3, LONG = 4, RATIONAL = 5, tags = 12
  const extra = 8 + 2 + tags * 12 + 4   // header, directory; then bits per sample (6 bytes + 2), resolution (8), pixels
  const start = extra + 16
  const out = new Uint8Array(start + data.length), dv = new DataView(out.buffer)
  out[0] = out[1] = 73; dv.setUint16(2, 42, true); dv.setUint32(4, 8, true); dv.setUint16(8, tags, true)
  let o = 10
  const tag = (id: number, type: number, n: number, v: number) => {
    dv.setUint16(o, id, true); dv.setUint16(o + 2, type, true); dv.setUint32(o + 4, n, true)
    if (type === SHORT && n === 1) dv.setUint16(o + 8, v, true); else dv.setUint32(o + 8, v, true)
    o += 12
  }
  tag(256, LONG, 1, w); tag(257, LONG, 1, h); tag(258, SHORT, 3, extra); tag(259, SHORT, 1, 8); tag(262, SHORT, 1, 2)
  tag(273, LONG, 1, start); tag(277, SHORT, 1, 3); tag(278, LONG, 1, h); tag(279, LONG, 1, data.length)
  tag(282, RATIONAL, 1, extra + 8); tag(283, RATIONAL, 1, extra + 8); tag(296, SHORT, 1, 2)
  for (let i = 0; i < 3; i++) dv.setUint16(extra + i * 2, 8, true)
  dv.setUint32(extra + 8, Math.round(dpi * 1000), true); dv.setUint32(extra + 12, 1000, true)
  out.set(data, start)
  return out
}
