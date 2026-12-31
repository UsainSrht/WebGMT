// Offline engine tests for supplements: seis (7), geodesy (3), windbarbs (2).
import { createRuntime, run } from './node'

let failed = 0, total = 0
const check = (name: string, ok: boolean, detail = '') => {
  total++
  if (!ok) { failed++; console.log(`FAIL supp-seis-geodesy-wind: ${name}${detail ? ` -> ${detail}` : ''}`) }
}

/** Builds a minimal valid 632-byte SAC binary header + n float32 samples (little-endian). */
function makeSac(n = 50): Uint8Array {
  const buf = new ArrayBuffer(632 + n * 4)
  const dv = new DataView(buf)
  for (let i = 0; i < 70; i++) dv.setFloat32(i * 4, -12345.0, true)
  for (let i = 70; i < 110; i++) dv.setInt32(i * 4, -12345, true)
  const enc = new TextEncoder()
  for (let i = 0; i < 24; i++) {
    const s = i === 1 ? '-12345          ' : '-12345  '
    new Uint8Array(buf).set(enc.encode(s.slice(0, i === 1 ? 16 : 8)), 440 + i * 8)
  }
  dv.setFloat32(0, 0.1, true)        // delta
  dv.setFloat32(5 * 4, 0, true)      // b
  dv.setFloat32(6 * 4, (n - 1) * 0.1, true) // e
  dv.setFloat32(31 * 4, 39.0, true)  // stla
  dv.setFloat32(32 * 4, 32.0, true)  // stlo
  dv.setFloat32(35 * 4, 38.0, true)  // evla
  dv.setFloat32(36 * 4, 30.0, true)  // evlo
  dv.setInt32(76 * 4, 6, true)       // nvhdr = 6
  dv.setInt32(79 * 4, n, true)       // npts
  dv.setInt32(85 * 4, 1, true)       // iftype = ITIME
  dv.setInt32(105 * 4, 1, true)      // leven = true
  for (let i = 0; i < n; i++) dv.setFloat32(632 + i * 4, Math.sin(i * 0.3), true)
  return new Uint8Array(buf)
}

const rt = await createRuntime()

// seis (7): meca, coupe, polar, sac, gmtisf, grdshake, grdvs30
{
  const isf = `DATA_TYPE BULLETIN ISF2.0:short
   Date       Time        Err   RMS Latitude Longitude  Smaj  Smin  Az Depth   Err Ndef Nsta Gap  mdist  Mdist Qual   Author      OrigID
2020/01/01 12:00:00.00   0.50  0.40  39.0000   32.0000   2.0   1.0  45  10.0   1.0   10    5  90   0.50   5.00 m i uk TEST         100001
Magnitude  Err Nsta Author      OrigID
ML    4.5 0.2    5 TEST         100001
`
  const r = run(rt, `
printf "30 40 10 45 60 -90 6 0 0 Mw6\\n" > mech.txt
gmt psmeca mech.txt -R25/35/35/45 -JM6c -Sa1c -Gred -Baf -P > meca_classic.ps
printf "29 39 10 30 45 -90 5 0 0\\n" > polar.txt
printf "120 45 +\\n210 60 -\\n" > pol.txt
gmt grdmath -R28/32/38/42 -I15m -fg 500 = topo.nc
gmt grdshake topo.nc -S30/40 -M6 -D30/40 -Gshake.nc
gmt grdvs30 topo.nc -C0.5 -Gvs30.nc
gmt gmtisf ev.isf > isf.out
gmt begin seis png
  gmt meca mech.txt -R25/35/35/45 -JM6c -Sa1c -Gred -Baf
  gmt coupe mech.txt -Aa28/40/32/40+w200+z50 -JX6c/3c -Sa1c -Gblue -Baf
  gmt polar polar.txt -R0/10/0/10 -JX4c -D5/5 -M3c -Sa0.3c -Tpol.txt -Gblack
  gmt sac test.sac -JX6c/3c -R0/5/-2/2 -Baf -M1c -W1p
gmt end
`, { 'test.sac': makeSac(), 'ev.isf': isf })
  check('seis (meca modern+classic, coupe, polar, sac, gmtisf, grdshake, grdvs30)',
    r.ok && !!r.file('meca_classic.ps') && !!r.file('shake.nc') && !!r.file('vs30.nc') && r.figures.length >= 1,
    r.stderr)
}

// geodesy (3): velo, earthtide, gpsgridder
{
  const r = run(rt, `
printf "30 40 2 1 0.5 0.5 0 STA1\\n31 40 -1 2 0.4 0.4 0 STA2\\n30 41 1 -1 0.4 0.4 0 STA3\\n31 41 0 1 0.3 0.3 0 STA4\\n" > gps.txt
gmt earthtide -T2020-01-01T00:00:00/2020-01-01T06:00:00/1h -L30/40 > tide.txt
gmt gpsgridder gps.txt -R29/32/39/42 -I0.5 -Ggps_%s.nc -S0.5
gmt begin geo png
  gmt velo gps.txt -R29/32/39/42 -JM6c -Se0.5c/0.95/8p -Gblue -Baf
gmt end
`)
  check('geodesy (velo, earthtide, gpsgridder)',
    r.ok && r.text('tide.txt').trim().length > 0 && !!r.file('gps_u.nc') && !!r.file('gps_v.nc') && r.figures.length >= 1,
    r.stderr)
}

// windbarbs (2): barb, grdbarb
{
  const r = run(rt, `
printf "0 0 45 25\\n1 1 225 15\\n" > wb.txt
gmt grdmath -R0/4/0/4 -I1 10 = wu.nc
gmt grdmath -R0/4/0/4 -I1 5 = wv.nc
gmt begin wind png
  gmt barb wb.txt -R-1/2/-1/2 -JX5c -Q0.5c -W1p -Baf
  gmt grdbarb wu.nc wv.nc -JX5c -Q0.5c -W1p -Baf
gmt end
`)
  check('windbarbs (barb, grdbarb)', r.ok && r.figures.length >= 1, r.stderr)
}

console.log(`supplements-seis-geodesy-wind: ${total - failed}/${total} checks passed`)
if (failed) process.exit(1)
