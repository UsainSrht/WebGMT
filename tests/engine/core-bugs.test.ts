// Offline engine regression tests for bugs B1–B6 and core browser/runtime fixes.
import { createRuntime, run } from './node'

let failed = 0, total = 0
const check = (name: string, ok: boolean, detail = '') => {
  total++
  if (!ok) { failed++; console.log(`FAIL core-bugs: ${name}${detail ? ` -> ${detail}` : ''}`) }
}

const rt = await createRuntime()

// B1: classic mode degree sign (Latin-1 byte 0xB0) and binary stdout (-bo1f)
{
  const r = run(rt, `gmt pscoast -R0/10/0/10 -JM5c -Baf -Gtan > map.ps`)
  const ps = r.file('map.ps')
  const latin = ps ? new TextDecoder('latin1').decode(ps) : ''
  check('B1 classic pscoast succeeds and writes map.ps', r.ok && !!ps && ps.length > 5000, r.stderr)
  check('B1 classic pscoast preserves degree sign (0xB0)', latin.includes('\xb0') || /\\260/.test(latin), 'missing degree byte')
  const bin = run(rt, `gmt math -T0/2/1 T = -o0 -bo1f > floats.bin`)
  const f = bin.file('floats.bin')
  const vals = f && f.length === 12 ? [0, 4, 8].map((o) => new DataView(f.buffer, f.byteOffset).getFloat32(o, true)) : []
  check('B1 binary stdout (-bo1f) preserves raw IEEE-754 bytes', bin.ok && vals.join(',') === '0,1,2', `${f?.length} bytes [${vals}] ${bin.stderr}`)
}

// B2: proj.db enables grdproject, GeoTIFF export, EPSG:, and +proj=
{
  const r = run(rt, `
gmt grdmath -R0/4/0/4 -I1 X Y ADD = z.nc
gmt grdproject z.nc -JM5c -Gproj.nc
gmt grdconvert z.nc -Gout.tif=gd:GTiff
echo "30 40" | gmt mapproject -JEPSG:3857 > epsg.txt
echo "33 39" | gmt mapproject -J"+proj=utm +zone=36 +datum=WGS84" > utm.txt
`)
  check('B2 grdproject + GeoTIFF + EPSG + +proj succeed', r.ok && !!r.file('proj.nc') && !!r.file('out.tif') && r.text('epsg.txt').trim().length > 0 && r.text('utm.txt').trim().length > 0, r.stderr)
}

// B3: grd2kml writes PNG tiles via GDAL PNG driver
{
  const r = run(rt, `
gmt grdmath -R0/4/0/4 -I1 -fg X Y ADD = z.nc
gmt makecpt -Cviridis -T0/8 > c.cpt
gmt grd2kml z.nc -Cc.cpt -Nkmlout -L1
`)
  const pngs = r.outputs.filter((o) => /\.(png|jpg)$/i.test(o.name))
  check('B3 grd2kml creates image tiles', r.ok && pngs.length > 0, `${pngs.length} tiles; ${r.stderr}`)
}

// B4: DCW country fills (-ETR+gyellow)
{
  const r = run(rt, `gmt begin tr png
gmt coast -R25/45/35/43 -JM8c -ETR+gyellow -Baf
gmt end`)
  check('B4 coast -ETR+gyellow renders Turkey', r.ok && r.figures.length === 1 && (r.figures[0].ps?.byteLength ?? 0) > 2000, r.stderr)
}

// B5: unknown module reports status 45 as unknown GMT module
{
  const r = run(rt, `gmt nosuchmod_xyz`)
  check('B5 status 45 translated to unknown GMT module', !r.ok && /status 45/.test(r.stderr) && /unknown GMT module/i.test(r.stderr), r.stderr)
}

// B6: pscoast, grdlandmask, select -N, and true full-res -Df (no fallback note)
{
  const r = run(rt, `
gmt grdlandmask -R28/30/40/42 -I10m -Df -Gmask.nc
printf "29 41\\n28.5 40.5\\n" | gmt select -Ns/k -Df > sel.txt
gmt begin dfmap png
gmt coast -R28/30/40/42 -JM6c -Df -Ggray -Slightblue -Baf
gmt end
`)
  const notes = r.logs.map((l) => l.text).join('\n')
  check('B6 grdlandmask, select -N, and coast -Df succeed', r.ok && !!r.file('mask.nc') && r.figures.length === 1, r.stderr)
  check('B6 true -Df used without high-res fallback note', !/high-resolution|falling back/i.test(notes), notes)
}

// gmt docs prints link via openUrl handler
{
  const r = run(rt, `gmt docs coast`)
  const all = r.logs.map((l) => l.text).join('\n')
  check('gmt docs coast logs documentation URL', r.ok && /Documentation:\s+https:\/\/docs\.generic-mapping-tools\.org\//.test(all), all)
}

// /dev/urandom + gmt convert byte-swap round-trip
{
  const r = run(rt, `
head -c 64 /dev/urandom > data.b
gmt convert -bi1H -bo1Hw data.b | gmt convert -bi1Hw -bo1H > out.u
`)
  const a = r.file('data.b'), b = r.file('out.u')
  check('/dev/urandom + gmt convert byteswap round-trip',
    r.ok && !!a && !!b && a.length === 64 && b.length === 64 && a.every((v, i) => v === b[i]),
    r.stderr)
}

// Consecutive runs inside nested subfolders on the same runtime (must not hit EBUSY)
{
  const s = `gmt begin f png\ngmt basemap -R0/1/0/1 -JX2c -Baf\ngmt end`
  const r1 = run(rt, s, { 'examples/a.sh': s }, 'examples')
  const r2 = run(rt, s, { 'examples/a.sh': s }, 'examples')
  const r3 = run(rt, s, { 'examples/gmt-tutorial/t.sh': s }, 'examples/gmt-tutorial')
  const r4 = run(rt, s, { 'root.sh': s }, '')
  check('consecutive subfolder runs succeed without EBUSY',
    r1.ok && r2.ok && r3.ok && r4.ok,
    [r1.stderr, r2.stderr, r3.stderr, r4.stderr].filter(Boolean).join(' | '))
}

console.log(`core-bugs: ${total - failed}/${total} checks passed`)
if (failed) process.exit(1)
