// What the GMT worker asks the page for while it waits (see workers/blocking.ts): files, with progress and a cancel
// button, and the browser's canvas, video, audio and typesetting, which stand in for Ghostscript, FFmpeg and LaTeX.
import type { PageCall } from '../workers/blocking'
import type { Page, Pixels } from '../workers/host'
import { DownloadCancelled, sizeOf, trackedFetch, wasCancelled } from '../workers/trackedFetch'
import { stretch } from '../lib/stretch'
import { loadDataFile } from './dataCacheService'
import { PROXY } from './remoteData'

const blob = (d: Uint8Array, type = '') => new Blob([d], { type })
const basename = (p: string) => p.replace(/^.*\//, '')

/** A file of the GMT data server (its path there), or any other URL a script names. */
async function server(path: string, head: boolean): Promise<ReturnType<Page['server']>> {
  const web = /^\w+:\/\//.test(path)
  const name = basename(path)
  // a copy that comes with WebGMT saves the trip
  const size = web ? 0 : await sizeOf(`remote/${name}`)
  if (size) {
    if (head) return { status: 200, size }
    const data = await loadDataFile(name, 'remote')
    if (data) return { status: 200, size: data.length, data }
  }
  const url = web ? path : PROXY + path
  try {
    const res = await fetch(url, { method: 'HEAD' })
    // without the proxy the site answers with its start page
    if (!web && res.ok && (res.headers.get('content-type') ?? '').includes('text/html')) return { status: 0, size: 0 }
    if (!res.ok && res.status !== 405) return { status: res.status, size: 0 }
    const total = +(res.headers.get('content-length') ?? 0)
    if (head) return { status: 200, size: total }
    const got = await trackedFetch(url, `Download: ${name}`, url, total)
    if (!got) return { status: 502, size: 0 }
    const data = new Uint8Array(await got.arrayBuffer())
    return { status: 200, size: data.length, data }
  } catch (e) {
    if (e instanceof DownloadCancelled) throw e
    if (wasCancelled(url)) throw new DownloadCancelled(name)
    return { status: 0, size: 0 }
  }
}

function canvas(w: number, h: number) {
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })
  if (!ctx || c.width !== w || c.height !== h) throw new Error(`an image of ${w} x ${h} pixels is too large for this browser; use a lower resolution`)
  return { c, ctx }
}
const encode = (c: HTMLCanvasElement, type: string, quality: number) => new Promise<Uint8Array>((ok, bad) => c.toBlob(
  (b) => (b ? b.arrayBuffer().then((a) => ok(new Uint8Array(a)), bad) : bad(new Error(`the browser could not make an image of ${c.width} x ${c.height} pixels; use a lower resolution`))), type, quality))

async function raster(svg: string, w: number, h: number, type: string, quality: number): Promise<Uint8Array> {
  const { c, ctx } = canvas(w, h)
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
  try {
    const img = new Image()
    img.src = url
    await img.decode().catch(() => { throw new Error('the figure could not be drawn') })
    if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h) }
    ctx.drawImage(img, 0, 0, w, h)
  } finally { URL.revokeObjectURL(url) }
  if (type !== 'raw') return encode(c, type, quality)
  return new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer)
}

async function decode(image: Uint8Array): Promise<Pixels> {
  let bmp: ImageBitmap
  try { bmp = await createImageBitmap(blob(image)) } catch { throw new Error('the browser cannot read this image') }
  const { ctx } = canvas(bmp.width, bmp.height)
  ctx.drawImage(bmp, 0, 0)
  const { width, height } = bmp
  bmp.close()
  return { width, height, rgba: new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer) }
}

async function sound(audio: Uint8Array): Promise<AudioBuffer> {
  try { return await new OfflineAudioContext(2, 1, 48000).decodeAudioData(audio.slice().buffer) } catch { throw new Error('the browser cannot read this audio file') }
}

async function video(kind: 'mp4' | 'webm', frames: Uint8Array[], fps: number, opts: Parameters<Page['video']>[3]): Promise<Uint8Array> {
  if (typeof VideoEncoder === 'undefined') throw new Error('this browser cannot encode video. Use an animated GIF (-Fgif) or a recent version of Chrome, Edge, Firefox or Safari')
  const mb = await import('mediabunny')
  const first = await createImageBitmap(blob(frames[0]))
  // H.264 only stores even sizes
  const w = first.width + (first.width % 2), h = first.height + (first.height % 2)
  first.close()
  const { c, ctx } = canvas(w, h)
  const codec = await mb.getFirstEncodableVideoCodec(kind === 'mp4' ? ['avc', 'hevc', 'av1', 'vp9'] : ['vp9', 'vp8', 'av1'], { width: w, height: h })
  if (!codec) throw new Error(`this browser has no encoder for a ${kind} video of ${w} x ${h} pixels. Try a smaller size (-C) or an animated GIF (-Fgif)`)
  const alpha = opts.alpha && kind === 'webm' && codec !== 'av1'
  const crf = opts.crf ?? 25
  const target = new mb.BufferTarget()
  const out = new mb.Output({ format: kind === 'mp4' ? new mb.Mp4OutputFormat({ fastStart: 'in-memory' }) : new mb.WebMOutputFormat(), target })
  const source = new mb.CanvasSource(c, { codec, quality: crf <= 25 ? mb.QUALITY_VERY_HIGH : crf <= 32 ? mb.QUALITY_HIGH : mb.QUALITY_MEDIUM, alpha: alpha ? 'keep' : 'discard' })
  out.addVideoTrack(source, { frameRate: fps })
  let track: { add(): Promise<void> } | null = null
  if (opts.audio) {
    let buf = await sound(opts.audio)
    const ac = await mb.getFirstEncodableAudioCodec(kind === 'mp4' ? ['aac', 'opus', 'mp3'] : ['opus', 'vorbis'], { numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate })
    if (!ac) throw new Error('this browser cannot encode the sound track')
    if (opts.tempo && opts.tempo !== 1) {
      const data = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i))
      const slow = stretch(data, opts.tempo, buf.sampleRate)
      buf = new AudioBuffer({ numberOfChannels: slow.length, length: slow[0].length, sampleRate: buf.sampleRate })
      slow.forEach((d, i) => buf.copyToChannel(d, i))
    }
    const src = new mb.AudioBufferSource({ codec: ac, bitrate: 128000 })
    out.addAudioTrack(src)
    track = { add: () => src.add(buf) }
  }
  await out.start()
  await track?.add()
  for (let i = 0; i < frames.length; i++) {
    const bmp = await createImageBitmap(blob(frames[i]))
    if (alpha) ctx.clearRect(0, 0, w, h)
    else { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h) }
    ctx.drawImage(bmp, 0, 0)
    bmp.close()
    await source.add(i / fps, 1 / fps)
  }
  await out.finalize()
  return new Uint8Array(target.buffer!)
}

/** Answers one call of the worker. */
export async function answerWorker({ op, args }: PageCall): Promise<unknown> {
  const a = args as never[]
  switch (op as keyof Page) {
    case 'data': return loadDataFile(a[1], a[0])
    case 'server': return server(a[0], a[1])
    case 'raster': return raster(a[0], a[1], a[2], a[3], a[4])
    case 'decode': return decode(a[0])
    case 'video': return video(a[0], a[1], a[2], a[3])
    case 'duration': return (await sound(a[0])).duration
    case 'latex': return (await import('./latex')).latexToEps(a[0], a[1])
    default: throw new Error(`unknown request ${op}`)
  }
}
