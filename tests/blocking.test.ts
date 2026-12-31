// The packing used between the page and the worker (the waiting itself is tested in the browser).
import { pack, unpack } from '../src/workers/blocking'

let failed = 0, total = 0
const check = (name: string, ok: boolean) => { total++; if (!ok) { failed++; console.log(`FAIL ${name}`) } }
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

check('plain values', eq(unpack(pack({ value: [1, 'ü', null, true] })), { value: [1, 'ü', null, true] }))
const r = unpack(pack({ value: { status: 200, data: new Uint8Array([0, 255, 7]) } })) as any
check('bytes come back as bytes', r.value.data instanceof Uint8Array && eq([...r.value.data], [0, 255, 7]) && r.value.status === 200)
const two = unpack(pack({ a: new Uint8Array([1]), b: [new Uint8Array([2, 3]), new Uint8Array(0)], c: { d: new Uint8Array([4]) } })) as any
check('several byte arrays keep their places', eq([...two.a], [1]) && eq([...two.b[0]], [2, 3]) && two.b[1].length === 0 && eq([...two.c.d], [4]))
check('no value', eq(unpack(pack({ value: undefined })), {}))

if (failed) { console.error(`${failed}/${total} failed`); process.exit(1) }
console.log(`blocking: ${total} checks passed`)
