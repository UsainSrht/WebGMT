/// <reference lib="webworker" />
/** Lets the GMT worker wait for something only the page can do (draw an SVG, encode a video, download with progress).
 *  GMT is a C program that expects an answer before it goes on, so the worker sleeps on shared memory until the page
 *  has one. Shared memory needs a cross-origin isolated page (public/_headers). */

import { formatError } from '../lib/errors'

export type PageCall = { op: string; args: unknown[] }
export type BlockingRequest =
  | { type: 'page-call'; id: number; call: PageCall; signal: SharedArrayBuffer }
  | { type: 'page-read'; id: number; into: SharedArrayBuffer; signal: SharedArrayBuffer }

/** An answer: JSON with the byte arrays taken out and appended, so nothing has to be converted to text. */
export interface Packed { json: string; blobs: Uint8Array[] }

export const pack = (value: unknown): Uint8Array => {
  const blobs: Uint8Array[] = []
  const json = new TextEncoder().encode(JSON.stringify(value, (_k, v) => (v instanceof Uint8Array ? { $bytes: blobs.push(v) - 1, n: v.length } : v)) ?? 'null')
  const out = new Uint8Array(4 + json.length + blobs.reduce((n, b) => n + b.length, 0))
  new DataView(out.buffer).setUint32(0, json.length)
  out.set(json, 4)
  let o = 4 + json.length
  for (const b of blobs) { out.set(b, o); o += b.length }
  return out
}
export const unpack = (b: Uint8Array): unknown => {
  const n = new DataView(b.buffer, b.byteOffset).getUint32(0)
  let o = 4 + n
  return JSON.parse(new TextDecoder().decode(b.slice(4, 4 + n)), (_k, v) => {
    if (v === null || typeof v !== 'object' || !('$bytes' in v)) return v
    const part = b.slice(o, o + v.n)   // the reviver sees the objects in the order they were written
    o += v.n
    return part
  })
}

let next = 1

/** Worker side: sends the call to the page and sleeps until it is answered. Errors on the page are thrown here. */
export function callPage(op: string, args: unknown[]): unknown {
  if (typeof SharedArrayBuffer === 'undefined') throw new Error('this browser does not share memory between the page and its workers (cross-origin isolation is off), so this command is not available')
  const ctx = self as unknown as DedicatedWorkerGlobalScope
  const id = next++
  const signal = new SharedArrayBuffer(8), state = new Int32Array(signal)
  ctx.postMessage({ type: 'page-call', id, call: { op, args }, signal } satisfies BlockingRequest)
  Atomics.wait(state, 0, 0)
  const into = new SharedArrayBuffer(state[1])
  ctx.postMessage({ type: 'page-read', id, into, signal } satisfies BlockingRequest)
  Atomics.wait(state, 0, 1)
  const r = unpack(new Uint8Array(into).slice()) as { value?: unknown; error?: { name: string; message: string } }
  if (r.error) { const e = new Error(r.error.message); e.name = r.error.name; throw e }
  return r.value
}

const answers = new Map<number, Uint8Array>()

/** Page side: runs the call, then hands over the answer in two steps (its size first, so the worker can make room). */
export function serveWorker(m: BlockingRequest, handler: (call: PageCall) => Promise<unknown>): void {
  const state = new Int32Array(m.signal)
  if (m.type === 'page-read') {
    new Uint8Array(m.into).set(answers.get(m.id)!)
    answers.delete(m.id)
    Atomics.store(state, 0, 2)
    Atomics.notify(state, 0)
    return
  }
  const answer = (v: unknown) => {
    const b = pack(v)
    answers.set(m.id, b)
    state[1] = b.length
    Atomics.store(state, 0, 1)
    Atomics.notify(state, 0)
  }
  handler(m.call).then((value) => answer({ value }), (e: unknown) => answer({ error: { name: (e as Error)?.name ?? 'Error', message: formatError(e) } }))
}
