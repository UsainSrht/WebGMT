// Runs tests/*.test.ts side by side: each file is bundled with esbuild (already a dependency of vite) and run with node.
// `node scripts/test.mjs engine` runs tests/engine/*.test.ts instead: the real engine (public/gmt) in Node.
// More words select files by name: `node scripts/test.mjs engine meca`.
import { build } from 'esbuild'
import { readdirSync, mkdirSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import path from 'node:path'

const [set, ...only] = process.argv.slice(2)
const engine = set === 'engine'
const dir = engine ? 'tests/engine' : 'tests'
const words = engine ? only : [set, ...only].filter(Boolean)
const files = readdirSync(dir).filter((n) => n.endsWith('.test.ts') && (!words.length || words.some((w) => n.includes(w))))
const out = path.resolve(`node_modules/.cache/webgmt-tests${engine ? '-engine' : ''}`)
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
await build({ entryPoints: files.map((f) => path.join(dir, f)), bundle: true, platform: 'node', format: 'esm', outdir: out, outExtension: { '.js': '.mjs' }, logLevel: 'error', define: { 'import.meta.env': '{}' } })

const run = (f) => new Promise((done) => {
  const p = spawn(process.execPath, [path.join(out, f.replace(/\.ts$/, '.mjs'))])
  const chunks = []
  p.stdout.on('data', (d) => chunks.push(d)); p.stderr.on('data', (d) => chunks.push(d))
  p.on('close', (code) => { process.stdout.write(Buffer.concat(chunks)); if (code !== 0) console.error(`${f}: exit code ${code}`); done(code === 0) })
})
// an engine takes a few hundred MB of memory
const queue = [...files], slots = Math.min(engine ? 4 : 8, availableParallelism())
let failed = 0
await Promise.all(Array.from({ length: slots }, async () => { for (let f = queue.shift(); f; f = queue.shift()) if (!(await run(f))) failed++ }))
if (failed) { console.error(`${failed} test file(s) failed`); process.exit(1) }
console.log('all tests passed')
