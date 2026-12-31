/** Plays sound `tempo` times as fast without changing its pitch (what FFmpeg's atempo filter does): short pieces are
 *  laid over each other, each one taken from where it fits the sound so far best (WSOLA). */
export function stretch(channels: Float32Array[], tempo: number, rate: number): Float32Array[] {
  const size = Math.round(rate * 0.04), hop = size >> 1, search = Math.round(rate * 0.01)
  const len = channels[0].length
  const out = channels.map(() => new Float32Array(Math.max(1, Math.round(len / tempo))))
  const window = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size))
  const x = channels[0]
  let last = 0
  for (let at = 0; at < out[0].length; at += hop) {
    let from = Math.round(at * tempo)
    if (at > 0) {
      // the natural continuation of the piece before; take the place near `from` that looks most like it
      const want = last + hop
      let best = -Infinity, found = from
      for (let s = Math.max(0, from - search); s <= from + search; s += 4) {
        let sum = 0
        for (let i = 0; i < hop; i += 8) sum += (x[want + i] ?? 0) * (x[s + i] ?? 0)
        if (sum > best) { best = sum; found = s }
      }
      from = found
    }
    channels.forEach((c, k) => { for (let i = 0; i < size && at + i < out[k].length; i++) out[k][at + i] += (c[from + i] ?? 0) * (at === 0 && i < hop ? 1 : window[i]) })
    last = from
  }
  return out
}
