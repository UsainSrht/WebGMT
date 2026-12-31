// Tests for the bash-like script runner, using a recording runtime in place of GMT.
import { runShell, type ShellRuntime } from '../src/lib/shell'

interface Call { module: string; args: string[]; stdin: string | null; line: number; env?: Record<string, string> }

async function run(script: string, files: Record<string, string> = {}, extra: Partial<ShellRuntime> = {}) {
  const store = new Map<string, Uint8Array>(Object.entries(files).map(([k, v]) => [k, new TextEncoder().encode(v)]))
  const calls: Call[] = []
  const logs: string[] = []
  const rt: ShellRuntime = {
    vfs: {
      read: (n) => store.get(n),
      write: (n, d, append) => { const o = store.get(n); store.set(n, append && o ? new Uint8Array([...o, ...d]) : d) },
      remove: (n) => { store.delete(n) },
    },
    gmt(module, args, stdin, line, opts) {
      calls.push({ module, args, stdin: stdin ? new TextDecoder().decode(stdin) : null, line, env: opts?.env })
      if (args.includes('--stderr')) opts?.stderr?.('gmt warning line')
      return { status: args.includes('--fail') ? 72 : 0, stdout: new Uint8Array(), unread: args.includes('--unread') }
    },
    log: (s, t) => { logs.push(`${s}: ${t}`) },
    now: () => new Date(Date.UTC(2026, 10, 1, 1, 30, 5)),
    ...extra,
  }
  const r = await runShell(script, rt)
  return { ...r, calls, logs, store }
}

let failed = 0, total = 0
const check = (name: string, cond: boolean, detail = '') => { total++; if (!cond) { failed++; console.log(`FAIL ${name} ${detail}`) } }
const eq = (name: string, got: unknown, want: unknown) => check(name, JSON.stringify(got) === JSON.stringify(want), `\n  got : ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`)

{
  const r = await run(`R=-R0/10/0/10\nJ=-JX5c\ngmt basemap $R $J -Bafg\n`)
  eq('variables expand', r.calls[0].args, ['-R0/10/0/10', '-JX5c', '-Bafg'])
}
{
  const r = await run(`gmt basemap -Bxa90g30+u'@.'+l"Angle (deg)" -BWS+t"A & B"`)
  eq('quotes keep spaces and GMT escapes', r.calls[0].args, ['-Bxa90g30+u@.+lAngle (deg)', '-BWS+tA & B'])
}
{
  const r = await run(`echo "3 4 hello" | gmt text -F+f12p`)
  eq('echo | gmt passes stdin', [r.calls[0].module, r.calls[0].stdin], ['text', '3 4 hello\n'])
}
{
  const r = await run(`gmt plot -Sc0.2c << COR\n-115 30\n-108 42\nCOR\n`)
  eq('heredoc as stdin', r.calls[0].stdin, '-115 30\n-108 42\n')
}
{
  const r = await run(`cat > pts.txt << EOF\n1 2\n3 4\nEOF\ngmt plot pts.txt`, {})
  eq('heredoc to file', new TextDecoder().decode(r.store.get('pts.txt')), '1 2\n3 4\n')
}
{
  const r = await run(`N=$(echo 7)\nT=\`date +%Y\`\ngmt basemap -R0/$N/0/$N --title=$T`)
  eq('command substitution ($() and backticks)', r.calls[0].args, ['-R0/7/0/7', '--title=2026'])
}
{
  const r = await run(`awk -F, '$2>1 {print $1, $2*10}' d.csv | gmt plot -Sc0.1c`, { 'd.csv': 'a,1\nb,2\nc,3\n' })
  eq('awk | gmt', r.calls[0].stdin, 'b 20\nc 30\n')
}
{
  const r = await run(`gmt plot missing.txt --fail\ngmt basemap -R0/1/0/1\n`)
  eq('continues after a failing gmt command', r.calls.map((c) => c.module), ['plot', 'basemap'])
  check('...and reports the script as failed', r.ok === false)
}
{
  const r = await run(`ip a | grep link/ether\necho done`)
  check('grep with no match is not a script failure', r.ok === true)
}
{
  const r = await run(`nosuchcmd\n`)
  check('unknown command fails the script and is reported', r.ok === false && r.logs.some((l) => l.includes('command not found')))
}
{
  const r = await run(`for i in 1 2 3; do gmt basemap -R0/$i/0/$i; done`)
  eq('for loop (one line)', r.calls.map((c) => c.args[0]), ['-R0/1/0/1', '-R0/2/0/2', '-R0/3/0/3'])
}
{
  const r = await run(`for f in a b\ndo\n  for k in $(seq 1 2); do gmt basemap -B$f$k; done\ndone\ngmt end`)
  eq('nested multi-line for loops with seq', r.calls.map((c) => c.args[0] ?? c.module), ['-Ba1', '-Ba2', '-Bb1', '-Bb2', 'end'])
}
{
  const r = await run(`qrencode "hello world" -t EPS -o qr.eps\ngmt image qr.eps -Dx0/0+w3c`)
  const eps = new TextDecoder().decode(r.store.get('qr.eps'))
  check('qrencode writes an EPS the script can use', eps.startsWith('%!PS-Adobe') && eps.includes('%%BoundingBox'))
}
{
  const r = await run(`echo $(echo a b) | cat`)
  check('pipelines inside substitution', r.ok)
}
{
  const r = await run(`export FOO=bar\nBAZ=qux gmt set FONT_ANNOT 10p\ngmt get FONT_ANNOT`)
  check('exported env reaches gmt opts.env', r.calls[0].env?.FOO === 'bar' && r.calls[1].env?.FOO === 'bar')
  check('inline assignment reaches gmt opts.env', r.calls[0].env?.BAZ === 'qux' && r.calls[1].env?.BAZ === undefined)
}
{
  const r = await run(`gmt info --stderr 2> err.txt\ngmt info --stderr > both.txt 2>&1`)
  eq('stderr redirect 2> captures stderr', new TextDecoder().decode(r.store.get('err.txt')), 'gmt warning line\n')
  eq('stderr redirect 2>&1 merges into stdout', new TextDecoder().decode(r.store.get('both.txt')), 'gmt warning line\n')
}
{
  const seen: string[] = []
  const r = await run(`mytool a b`, {}, {
    external(name, args) { seen.push(`${name}:${args.join(',')}`); return { status: 0, stdout: new TextEncoder().encode('ext-out\n') } },
  })
  eq('external hook called', seen, ['mytool:a,b'])
  check('external stdout forwarded', r.logs.includes('stdout: ext-out'))
}
{
  const r = await run(`printf "one\\ntwo\\nthree\\n" > in.txt\nwhile read line; do gmt info --unread "$line"; done < in.txt`)
  eq('unread stdin preserves remaining lines for while read', r.calls.map((c) => c.args[1]), ['one', 'two', 'three'])
}
{
  const r = await run(`head -c 32 /dev/urandom > rnd.bin\nhead -c 16 /dev/zero > zero.bin`)
  const rnd = r.store.get('rnd.bin'), zero = r.store.get('zero.bin')
  check('head -c handles /dev/urandom and /dev/zero', r.ok && rnd?.length === 32 && rnd.some((b) => b !== 0) && zero?.length === 16 && zero.every((b) => b === 0))
}

console.log(`shell: ${total - failed}/${total} checks passed`)
if (failed) process.exit(1)
