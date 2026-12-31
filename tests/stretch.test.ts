// Changing the speed of a sound track: the length changes, the pitch does not.
import { stretch } from '../src/lib/stretch'

let failed = 0, total = 0
const check = (name: string, ok: boolean, info = '') => { total++; if (!ok) { failed++; console.log(`FAIL ${name} ${info}`) } }
const rate = 48000
const tone = Float32Array.from({ length: rate * 2 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / rate))
const pitch = (x: Float32Array) => { let n = 0; for (let i = 1; i < x.length; i++) if (x[i - 1] < 0 && x[i] >= 0) n++; return (n * rate) / x.length }
const level = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length)

for (const tempo of [0.5, 0.8, 1.25, 2]) {
  const [out, right] = stretch([tone, tone], tempo, rate)
  check(`tempo ${tempo}: length`, Math.abs(out.length - tone.length / tempo) <= 1, String(out.length))
  check(`tempo ${tempo}: pitch`, Math.abs(pitch(out) - 440) < 8, String(pitch(out)))
  check(`tempo ${tempo}: loudness`, Math.abs(level(out) - level(tone)) < 0.05, String(level(out)))
  check(`tempo ${tempo}: both channels alike`, out.every((v, i) => v === right[i]))
}
if (failed) { console.error(`${failed}/${total} failed`); process.exit(1) }
console.log(`stretch: ${total} checks passed`)
