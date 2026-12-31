// Offline engine tests for supplements: potential (10), spotter (10).
import { createRuntime, run } from './node'

let failed = 0, total = 0
const check = (name: string, ok: boolean, detail = '') => {
  total++
  if (!ok) { failed++; console.log(`FAIL supp-potential-spotter: ${name}${detail ? ` -> ${detail}` : ''}`) }
}

const rt = await createRuntime()

// potential (10): flexure, gravfft, gravmag3d, gravprisms, grdflexure, grdgravmag3d, grdredpol, grdseamount, talwani2d, talwani3d
{
  const r = run(rt, `
printf "-20 0\\n-10 0\\n0 1000\\n10 0\\n20 0\\n" > load1d.txt
printf "0 0 10 5\\n" > sm.txt
gmt grdmath -R-16/16/-16/16 -I2 X 2 POW Y 2 POW ADD 20 DIV NEG EXP 100 MUL = top.nc
gmt flexure -D2700/3300/1030 -E20k -Qtload1d.txt -Mx > flx1d.txt
gmt gravfft top.nc -D1700 -Ggvfft.nc
gmt gravmag3d -R-15/15/-15/15 -I1 -H10/60/10/-10/40 -M+sprism,1/1/1/-5 -Ggm3d.nc
printf "0 0 10 10 0 5 1000\\n" | gmt gravprisms -R-20/20/-20/20 -I10 -D1000 -Gpr.nc
gmt grdflexure top.nc -D3300/2700/2400/1000 -E20k -Ggrdf.nc
gmt grdgravmag3d top.nc -C100 -Gggm3d.nc
gmt grdredpol top.nc -F33/33 -Gredp.nc -T1990
gmt grdseamount -R-20/20/-20/20 -I2 sm.txt -Gsea.nc
printf "-10 -5\\n10 -5\\n10 -10\\n-10 -10\\n" > body2d.txt
gmt talwani2d body2d.txt -D100 -T-20/20/5 -Z0 > t2d.txt
printf "> -Z100 -L-5 -U-10\\n-5 -5\\n5 -5\\n5 5\\n-5 5\\n" > body3d.txt
gmt talwani3d body3d.txt -R-10/10/-10/10 -I5 -Gt3d.nc
`)
  check('potential (all 10 modules)',
    r.ok && r.text('flx1d.txt').trim().length > 0 && !!r.file('gvfft.nc') && !!r.file('grdf.nc') && !!r.file('sea.nc') && !!r.file('t3d.nc'),
    r.stderr)
}

// spotter (10): backtracker, grdpmodeler, grdrotater, grdspotter, hotspotter, originater, pmodeler, polespotter, rotconverter, rotsmoother
{
  const r = run(rt, `
printf "180 20 10 1 1\\n190 25 20 1 1\\n" > sm_pts.txt
printf "200 10 1 10 50\\n210 15 1 20 50\\n" > hs_pts.txt
printf "180 20 10 1\\n" > pm_pts.txt
printf "0 90 10 10\\n0 90 20 20\\n" > rot.txt
printf "10 0\\n10 10\\n10 20\\n" > fz.txt
gmt grdmath -R175/185/15/25 -I2 10 = age.nc
gmt backtracker sm_pts.txt -Erot.txt -Df > bt.txt
gmt grdpmodeler age.nc -Erot.txt -Ssd -Gpm_%s.nc
gmt grdrotater age.nc -Erot.txt -T10 -Ggrot.nc
gmt grdspotter age.nc -R170/220/0/30 -I5 -Erot.txt -Ggsp.nc -N140 -Tt
gmt hotspotter hs_pts.txt -R170/220/0/30 -I5 -Erot.txt -Ghs.nc
gmt originater sm_pts.txt -Erot.txt -Fhs_pts.txt -D100 -S1 > orig.txt
gmt pmodeler pm_pts.txt -Erot.txt -Ssd > pm.txt
gmt polespotter -R0/360/-90/90 -I10 -Ffz.txt -Gps.nc
gmt rotconverter 0/90/10/10 + 0/90/20/10 > rc.txt
printf "0 90 10 1\\n1 89 10 1\\n2 88 10 1\\n3 87 10 1\\n" > rsm_in.txt
gmt rotsmoother rsm_in.txt -N > rsm.txt
`)
  check('spotter (all 10 modules)',
    r.ok && r.text('bt.txt').trim().length > 0 && !!r.file('grot.nc') && !!r.file('gsp.nc') && !!r.file('hs.nc') && r.text('rc.txt').trim().length > 0,
    r.stderr)
}

console.log(`supplements-potential-spotter: ${total - failed}/${total} checks passed`)
if (failed) process.exit(1)
