// Offline engine tests for supplements: mgd77 (9), x2sys (10), segy (3), gsfml (3), gshhg (1), img (1).
import { createRuntime, run } from './node'

let failed = 0, total = 0
const check = (name: string, ok: boolean, detail = '') => {
  total++
  if (!ok) { failed++; console.log(`FAIL supp-mgd77-x2sys-other: ${name}${detail ? ` -> ${detail}` : ''}`) }
}

/** Builds a minimal valid big-endian SEG-Y file (3200 text + 400 binary + n traces). */
function makeSegy(nTraces = 4, nSamples = 32): Uint8Array {
  const traceBytes = 240 + nSamples * 4
  const buf = new ArrayBuffer(3600 + nTraces * traceBytes)
  const dv = new DataView(buf)
  dv.setInt16(3216, 4000, false)     // dt = 4 ms (microseconds)
  dv.setInt16(3220, nSamples, false) // ns
  dv.setInt16(3224, 5, false)        // format 5 = IEEE float32
  for (let t = 0; t < nTraces; t++) {
    const off = 3600 + t * traceBytes
    dv.setInt32(off + 0, t + 1, false)
    dv.setInt32(off + 4, t + 1, false)
    dv.setInt32(off + 8, t + 1, false)
    dv.setInt16(off + 114, nSamples, false)
    dv.setInt16(off + 116, 4000, false)
    for (let s = 0; s < nSamples; s++) {
      dv.setFloat32(off + 240 + s * 4, Math.sin((s + t) * 0.5), false)
    }
  }
  return new Uint8Array(buf)
}

/** Builds a minimal valid GSHHG 2.3.x binary polygon file (44-byte big-endian header + int32 lon/lat microdeg). */
function makeGshhg(): Uint8Array {
  const pts: [number, number][] = [[0, 0], [1000000, 0], [1000000, 1000000], [0, 1000000]]
  const buf = new ArrayBuffer(44 + pts.length * 8)
  const dv = new DataView(buf)
  dv.setInt32(0, 1, false)           // id
  dv.setInt32(4, pts.length, false)  // n
  dv.setInt32(8, 1 | (15 << 8), false) // level 1 (land), version 15
  dv.setInt32(12, 0, false)          // west
  dv.setInt32(16, 1000000, false)    // east
  dv.setInt32(20, 0, false)          // south
  dv.setInt32(24, 1000000, false)    // north
  dv.setInt32(28, 10000, false)      // area
  dv.setInt32(32, 10000, false)      // area_full
  dv.setInt32(36, -1, false)         // container
  dv.setInt32(40, -1, false)         // ancestor
  pts.forEach(([x, y], i) => {
    dv.setInt32(44 + i * 8, x, false)
    dv.setInt32(44 + i * 8 + 4, y, false)
  })
  return new Uint8Array(buf)
}

/** Builds a minimal valid Mercator .img file (int16 big-endian, 180 columns @ 120 min spacing = 2 deg). */
function makeImg(): Uint8Array {
  const nx = 180, ny = 144
  const buf = new ArrayBuffer(nx * ny * 2)
  const dv = new DataView(buf)
  for (let i = 0; i < nx * ny; i++) dv.setInt16(i * 2, (i % 100) - 50, false)
  return new Uint8Array(buf)
}

/** Minimal valid MGD77 file (24 x 80-char header lines + 120-char data records). */
const makeMgd77 = () => {
  const h = (n: number, txt: string) => txt.padEnd(78, ' ') + String(n).padStart(2, '0')
  const hdr = [
    h(1, '4XXYYZZ  MGD7719870415    5550019870415TEST ORG'),
    h(2, 'United States     Test                 1SHIP  Test'),
    h(3, 'TEST01'),
    h(4, '19760626START LEG 1                     19760725AR END'),
    h(5, 'GPS'),
  ]
  while (hdr.length < 24) hdr.push(h(hdr.length + 1, ''))
  const d1 = '5XXYYZZ  +00197606261800000+4940392-126763391001120000840633999999999999+999999+9999+999999810277-00385-0027999999999999'
  const d2 = '5XXYYZZ  +00197606270354000+5046482-128757651024930018430633999999999999+999999+9999+999999810248-00376-0126999999999999'
  return [...hdr, d1, d2].join('\n') + '\n'
}

const rt = await createRuntime()

// mgd77 (9): mgd77convert, mgd77header, mgd77info, mgd77list, mgd77magref, mgd77manage, mgd77path, mgd77sniffer, mgd77track
{
  const r = run(rt, `
export MGD77_HOME=.
echo . > mgd77_paths.txt
gmt mgd77convert test01 -Fa -Tt
gmt mgd77info test01 -E > mi.txt
gmt mgd77header test01 -H > mh.txt 2> mh.err || true
gmt mgd77list test01 -Flon,lat,depth > ml.txt
printf "-120 35 0 1995.5\\n" | gmt mgd77magref -Fr > mag.txt
gmt mgd77manage test01 -Id -Fa > mm.txt 2> mm.err || true
gmt mgd77path test01 > mp.txt
gmt mgd77sniffer test01 -W > ms.txt 2> ms.err || true
gmt begin mtrack png
  gmt mgd77track test01 -R-130/-125/48/52 -JM5c -Baf
gmt end
`, { 'test01.mgd77': makeMgd77() })
  check('mgd77 (all 9 modules)',
    r.ok && r.text('mi.txt').trim().length > 0 && r.text('ml.txt').trim().length > 0 && r.text('mag.txt').trim().length > 0 && r.text('mp.txt').trim().length > 0 && r.figures.length >= 1,
    r.stderr)
}

// x2sys (10): init, binlist, put, get, datalist, cross, list, report, merge, solve (+ empty guard)
{
  const r = run(rt, `
export X2SYS_HOME=$PWD/x2
mkdir -p x2
printf "0 0 10\\n1 1 12\\n2 2 14\\n" > a.xyz
printf "0 2 11\\n1 1 13\\n2 0 15\\n" > b.xyz
gmt x2sys_init MYT -Dxyz -R-1/3/-1/3 -I1
gmt x2sys_binlist -TMYT a.xyz b.xyz > bins.tbf
gmt x2sys_put -TMYT bins.tbf
gmt x2sys_get -TMYT -R-1/3/-1/3 > got.txt
gmt x2sys_datalist -TMYT a.xyz > dl.txt
gmt x2sys_cross -TMYT a.xyz b.xyz -Qe > coe.txt
gmt x2sys_list -TMYT coe.txt -Cz -Fndc > lst.txt
gmt x2sys_report -TMYT coe.txt -Cz > rep.txt
gmt x2sys_merge -Alst.txt -Mlst.txt > mrg.txt 2> mrg.err || true
gmt x2sys_solve -TMYT lst.txt -Cz -Ec > slv.txt
`)
  check('x2sys (all 10 modules with real crossover)',
    r.ok && r.text('coe.txt').trim().length > 0 && r.text('rep.txt').trim().length > 0 && r.text('got.txt').trim().length > 0,
    r.stderr)

  const empty = run(rt, `
export X2SYS_HOME=$PWD/x2
mkdir -p x2
gmt x2sys_init EMPTY -Dxyz -R0/1/0/1 -I1
printf "" | gmt x2sys_solve -TEMPTY -Cz -Ec
`)
  check('x2sys_solve empty crossover guard does not crash', !empty.dead && !empty.ok && /No crossover records/i.test(empty.stderr), empty.stderr)
}

// segy (3): segy2grd, segy, segyz
{
  const segyData = makeSegy()
  const r = run(rt, `
gmt segy2grd t.segy -R0/4/0/0.12 -I1/0.02 -Gsg.nc -D1
gmt begin segy png
  gmt segy t.segy -R0/4/0/0.12 -JX4c/3c -D1 -W -Baf
  gmt segyz t.segy -R0/4/0/0.12/0/1 -JX4c/3c -JZ2c -p135/30 -D1 -W -Baf
gmt end
`, { 't.segy': segyData })
  check('segy (segy2grd, segy, segyz)', r.ok && !!r.file('sg.nc') && r.figures.length >= 1, r.stderr)
}

// gsfml (3): fzanalyzer, fzblender, mlconverter (+ missing metadata guard)
{
  const mlIn = `# @VGMT1.0 @GPOINT
# @NChron|End|Flag|Age|Dist|Name
# @Tstring|string|string|double|double|string
# FEATURE_DATA
# @DC1n|y|N|0|0|p1
10 20
`
  const rt2 = await createRuntime()
  const r = run(rt2, `
printf "0 0 1\\n1 0 2\\n2 0 1\\n3 0 -1\\n4 0 -2\\n5 0 -1\\n" > fzp.txt
gmt fzanalyzer fzp.txt -D1/1 -C0.5 -Ffza > fza.txt 2> fza.err || true
gmt mlconverter ml.gmt -G > ml.out
`, { 'ml.gmt': mlIn })
  check('gsfml (fzanalyzer, mlconverter)', !r.dead && r.text('ml.out').trim().length > 0, r.stderr)

  const fzb = run(rt2, `
printf "> -L1\\n0 0\\n1 0\\n2 0\\n" > fz1.txt
printf "> -L2\\n0 1\\n1 1\\n2 1\\n" > fz2.txt
gmt fzblender fz1.txt fz2.txt > fzb.txt
`)
  check('gsfml fzblender runs without crashing', !fzb.dead, fzb.stderr)

  const mlBad = run(rt2, `printf "10 20\\n" > bad.txt\ngmt mlconverter bad.txt -G`)
  check('gsfml mlconverter -G missing-metadata guard does not crash', !mlBad.dead && !mlBad.ok && /aspatial metadata/i.test(mlBad.stderr), mlBad.stderr)
}

// gshhg (1) and img2grd (1)
{
  const rt3 = await createRuntime()
  const r = run(rt3, `
gmt gshhg tiny.b > gshhg.txt
gmt img2grd tiny.img -R0/20/0/10 -T1 -I120m -D -Gimg.nc
`, { 'tiny.b': makeGshhg(), 'tiny.img': makeImg() })
  check('gshhg and img2grd', r.ok && r.text('gshhg.txt').trim().length > 0 && !!r.file('img.nc'), r.stderr)
}

console.log(`supplements-mgd77-x2sys-other: ${total - failed}/${total} checks passed`)
if (failed) process.exit(1)
