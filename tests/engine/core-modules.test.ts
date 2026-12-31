// Offline engine test covering all 98 GMT 6.6.0 core modules.
import { createRuntime, run } from './node'

let failed = 0, total = 0
const check = (name: string, ok: boolean, detail = '') => {
  total++
  if (!ok) { failed++; console.log(`FAIL core-modules: ${name}${detail ? ` -> ${detail}` : ''}`) }
}

const rt = await createRuntime()

// Session and settings (10): begin, end, figure, inset, subplot, clear, defaults, get, set, docs
{
  const r = run(rt, `
gmt defaults > def.conf
gmt get FONT_ANNOT_PRIMARY > font.txt
gmt set FONT_ANNOT_PRIMARY 10p
gmt clear settings
gmt docs basemap
gmt begin sess png
  gmt figure f1 png
  gmt subplot begin 1x2 -Fs4cx4c -M0.5c
    gmt basemap -R0/10/0/10 -Baf -c
    gmt basemap -R0/5/0/5 -Baf -c
  gmt subplot end
  gmt inset begin -DjTR+w2c/1.5c -F+gwhite
    gmt basemap -R0/1/0/1 -B
  gmt inset end
gmt end
`)
  const all = r.logs.map((l) => l.text).join('\n')
  check('session/settings (begin,end,figure,inset,subplot,clear,defaults,get,set,docs)',
    r.ok && !!r.file('def.conf') && r.text('font.txt').trim().length > 0 && /https:\/\/docs\.generic-mapping-tools\.org\//.test(all) && r.figures.length >= 1,
    r.stderr)
}

// Plotting part 1 (11): basemap, coast, clip, colorbar, contour, events, grdcontour, grdimage, grdvector, grdview, histogram
{
  const r = run(rt, `
gmt grdmath -R-2/2/-2/2 -I0.2 X 2 POW Y 2 POW ADD NEG EXP = g.nc
gmt grdmath -R-2/2/-2/2 -I0.2 X 0.1 MUL = u.nc
gmt grdmath -R-2/2/-2/2 -I0.2 Y 0.1 MUL = v.nc
gmt makecpt -Cviridis -T0/1 > c.cpt
printf "0 0 0\\n1 0 0.5\\n0 1 0.8\\n1 1 0.2\\n" > pts.txt
printf "0 0 1\\n1 1 2\\n" > ev.txt
printf "1\\n2\\n2\\n3\\n3\\n3\\n4\\n" > h.txt
gmt begin p1 png
  gmt basemap -R-2/2/-2/2 -JX5c -Baf
  gmt grdimage g.nc -JX5c -Cc.cpt -Ag.png
  gmt grdcontour g.nc -JX5c -C0.2
  gmt grdvector u.nc v.nc -JX5c -Q0.1c+e -S1c -Gblack
  gmt grdview g.nc -JX5c -JZ2c -p135/30 -Qs -Cc.cpt
  gmt contour pts.txt -R0/1/0/1 -JX5c -C0.2 -W0.5p
  gmt events ev.txt -R-1/2/-1/2 -JX5c -T3 -Sc0.2c -Gred
  gmt colorbar -Cc.cpt -Dx0/-0.8c+w5c/0.3c+h
  printf "0 0\\n1 0\\n1 1\\n0 1\\n" | gmt clip -R0/1/0/1 -JX5c
  gmt clip -C
  gmt histogram h.txt -T0/5/1 -JX5c -Ggray -Baf
  gmt coast -R-10/10/35/45 -JM5c -Dc -Gtan -Slightblue
gmt end
gmt begin p1img png
  gmt grdimage g.png -JX5c
gmt end
`)
  check('plotting-1 (basemap,coast,clip,colorbar,contour,events,grdcontour,grdimage+PNG/-A,grdvector,grdview,histogram)',
    r.ok && !!r.file('g.png') && r.figures.length >= 2, r.stderr)
}

// Plotting part 2 (11): image (EPS+PNG+JPG+GIF), legend, logo, mask, plot (-Gp), plot3d, rose, solar, ternary, text (+LaTeX), wiggle
{
  // Minimal valid 1x1 GIF89a (red pixel)
  const gif1x1 = new Uint8Array([
    0x47,0x49,0x46,0x38,0x39,0x61, 0x01,0x00,0x01,0x00, 0x80,0x00,0x00,
    0xff,0x00,0x00, 0x00,0x00,0x00,
    0x2c, 0x00,0x00,0x00,0x00, 0x01,0x00,0x01,0x00, 0x00,
    0x02, 0x02, 0x44,0x01, 0x00, 0x3b,
  ])
  const r = run(rt, `
printf "%%!PS-Adobe-3.0 EPSF-3.0\\n%%%%BoundingBox: 0 0 10 10\\n1 0 0 setrgbcolor 0 0 10 10 rectfill\\n" > box.eps
printf "0 0\\n1 1\\n2 0\\n" > xy.txt
printf "0 0 0\\n1 1 1\\n2 0 2\\n" > xyz.txt
printf "0.2 0.3 0.5\\n0.5 0.2 0.3\\n" > tern.txt
printf "0 0 1\\n1 0 -1\\n2 0 0.5\\n" > wig.txt
printf "1 10\\n2 20\\n1 90\\n3 95\\n2 180\\n" > ang.txt
printf "S 0.1i c 0.15i red 0.25p 0.3i Item\\n" > leg.txt
gmt begin mk png,jpg
  gmt basemap -R0/1/0/1 -JX2c -B+gblue
gmt end
gmt begin p2 png
  gmt basemap -R0/3/0/3 -JX5c -Baf
  gmt image box.eps -Dx0/0+w1c
  gmt image mk.png -Dx1/0+w1c
  gmt image mk.jpg -Dx2/0+w1c
  gmt image dot.gif -Dx0/1+w0.5c
  gmt legend leg.txt -DjTR+w2.5c
  gmt logo -Dx0/2+w1.5c
  gmt mask xy.txt -R0/3/0/3 -JX5c -I0.5 -Glightgray
  gmt mask -C
  printf "0 0\\n2 0\\n2 2\\n0 2\\n" | gmt plot -R0/3/0/3 -JX5c -Gp8+r100 -L -W1p
  gmt plot3d xyz.txt -R0/3/0/3/0/3 -JX5c -JZ2c -p135/30 -Sc0.15c -Gblue
  gmt rose ang.txt -R0/5/0/360 -A30 -JX3c -Gorange -Baf
  gmt solar -R-180/180/-90/90 -JR6c -Td+d2020-06-21T12:00:00 -Gnavy@50
  gmt ternary tern.txt -JX4c -Sc0.2c -Ggreen -Baf
  printf "1 1 @[E=mc^2@[\\n" | gmt text -R0/3/0/3 -JX5c -F+f12p
  gmt wiggle wig.txt -R-1/3/-1/1 -JX5c -Z2 -Gred+p
gmt end
`, { 'dot.gif': gif1x1 })
  check('plotting-2 (image EPS/PNG/JPG/GIF,legend,logo,mask,plot -Gp,plot3d,rose,solar,ternary,text+LaTeX,wiggle)',
    r.ok && r.figures.length >= 2, r.stderr)

  const emptyTern = run(rt, `printf "" | gmt ternary -JX4c -Sc0.2c -ps empty_tern`)
  check('ternary empty input does not crash engine', !emptyTern.dead, emptyTern.stderr)
}

// Tables, filtering and statistics (22)
{
  const r = run(rt, `
printf "0 0 1\\n0.5 0.5 2\\n1 1 3\\n2 1 4\\n3 2 5\\n4 0 6\\n" > t3.txt
printf "0 1\\n1 2\\n2 3\\n3 2\\n4 1\\n5 0\\n6 1\\n7 2\\n" > ts.txt
printf "0 0\\n1 0\\n2 0\\n\\n2 0\\n3 0\\n" > segs.txt
printf "0 0\\n1 0.01\\n2 0.02\\n3 0\\n4 1\\n" > line.txt
gmt binstats t3.txt -R0/4/0/2 -I1 -Ca -S1 > bs.txt
gmt blockmean t3.txt -R0/4/0/2 -I1 > bm.txt
gmt blockmedian t3.txt -R0/4/0/2 -I1 > bmd.txt
gmt blockmode t3.txt -R0/4/0/2 -I1 > bmo.txt
gmt connect segs.txt -T0.1 > conn.txt
printf "# @VGMT1.0 @GPOINT\\n# @Nval\\n# @Tdouble\\n# FEATURE_DATA\\n# @D1\\n0 0\\n# @D2\\n1 1\\n" > conv.gmt
ogr2ogr -f "ESRI Shapefile" conv.shp conv.gmt
gmt convert conv.shp > conv_back.txt
gmt filter1d ts.txt -Fg2 > f1d.txt
gmt fitcircle t3.txt -L2 > fc.txt
gmt info t3.txt > info.txt
gmt math -T0/4/1 T 2 POW = m.txt
gmt project t3.txt -C0/0 -E4/2 -G1 > proj.txt
gmt regress ts.txt -Fp > reg.txt
gmt sample1d ts.txt -T0.5 > s1d.txt
gmt select t3.txt -R0/2/0/2 > sel.txt
gmt simplify line.txt -T0.5 > simp.txt
gmt spatial line.txt -Ie > spat.txt
gmt spectrum1d ts.txt -S8 -D1 -W > spec.txt
printf "0 0 1\\n1 1 2\\n2 2 3\\n10 10 4\\n11 11 5\\n" | gmt split -A45/10 -F0/0 -C5 -Nsplit_%d.txt
gmt trend1d ts.txt -Fxm -Np2 > tr1.txt
gmt trend2d t3.txt -Fxm -N3 > tr2.txt
printf "1 0\\n0 1\\n" | gmt vector -C -Ta90 > vec.txt 2> vec.err || printf "1 0\\n0 1\\n" | gmt vector -C -Tr90 > vec.txt
gmt which t3.txt > wh.txt
`)
  check('tables/stats (all 22 modules + ogr2ogr shapefile)',
    r.ok && !!r.file('conv.shp') && r.text('info.txt').trim().length > 0 && r.text('wh.txt').includes('t3.txt'),
    r.stderr)
}

// Grids (30)
{
  const r = run(rt, `
gmt grdmath -R0/10/0/10 -I1 -fg X Y ADD = a.nc
gmt grdmath -R0/10/0/10 -I1 -fg X 2 MUL = b.nc
gmt grdmath -R10/20/0/10 -I1 -fg X Y ADD = c.nc
gmt dimfilter a.nc -D0 -Fm3 -Gdim.nc
gmt makecpt -Cturbo -T0/20 > mc.cpt
gmt grd2cpt a.nc -Cviridis > g2c.cpt
gmt grd2xyz a.nc > g2x.txt
gmt grdblend a.nc c.nc -R0/20/0/10 -I1 -Gblend.nc
gmt grdclip a.nc -Sb5/0 -Gclip.nc
gmt grdconvert a.nc -Gconv.tif=gd:GTiff
gmt grdcut a.nc -R2/8/2/8 -Gcut.nc
gmt grd2kml cut.nc -Cg2c.cpt -Ngkml -L4
gmt grdedit cut.nc -D+t"Test"
gmt grdfft a.nc -D -Gfft.nc
gmt grdfill a.nc -Ac0 -Gfill.nc
gmt grdfilter a.nc -Fg300k -D1 -Gfilt.nc
gmt grdgdal conv.tif -Ainfo -Ggd_info.txt
gmt grdgradient a.nc -A45 -Ne0.6 -Ggrad.nc
gmt grdhisteq a.nc -D -Ghist.nc
gmt grdinfo a.nc -C > gi.txt
gmt grdinterpolate -Z0,1 a.nc b.nc -T0.5 -Ginterp.nc
gmt grdlandmask -R0/10/0/10 -I1 -Dl -Gland.nc
printf "2 2\\n8 2\\n8 8\\n2 8\\n" | gmt grdmask -R0/10/0/10 -I1 -N0/1/1 -Gmsk.nc
gmt grdmix a.nc b.nc -W0.5 -Gmix.nc
gmt grdpaste a.nc c.nc -Gpaste.nc
gmt grdproject a.nc -JM5c -Gprj.nc
gmt grdsample a.nc -I0.5 -Gsmp.nc
gmt grdselect a.nc -R2/8/2/8 > gsel.txt
printf "2 2\\n5 5\\n" | gmt grdtrack -Ga.nc > trk.txt
gmt grdtrend a.nc -N3 -Ttrd.nc
gmt grdvolume a.nc -C5 > vol.txt
gmt xyz2grd g2x.txt -R0/10/0/10 -I1 -Gx2g.nc
gmt begin mkimg png
  gmt grdimage a.nc -JX4c -Cg2c.cpt
gmt end
gdal_translate -srcwin 0 0 20 20 mkimg.png sub.png
`)
  check('grids (all 30 modules + gdal_translate image cut)',
    r.ok && !!r.file('x2g.nc') && !!r.file('sub.png') && !!r.file('paste.nc') && r.text('gi.txt').includes('a.nc'),
    r.stderr)
}

// Gridding, sphere and projection (9)
{
  const r = run(rt, `
printf "0 0 0\\n1 0 1\\n0 1 1\\n1 1 2\\n0.5 0.5 1\\n" > pts.txt
printf "1 2 1\\n12 3 2\\n4 15 3\\n18 14 4\\n" > sph.txt
printf "0 0 1 0\\n1 0 0 1\\n" > lnm.txt
gmt greenspline pts.txt -R0/1/0/1 -I0.25 -Ggs.nc -Z1
echo "30 40" | gmt mapproject -R0/60/0/60 -JM10c > mp.txt
gmt nearneighbor pts.txt -R0/1/0/1 -I0.25 -S1 -Gnn.nc
gmt sph2grd lnm.txt -R-180/180/-90/90 -I30 -Gsh.nc
gmt sphtriangulate sph.txt -Qv > vor.txt
gmt sphdistance vor.txt -R0/20/0/20 -I5 -Qvor.txt -Gsd.nc
gmt sphinterpolate sph.txt -R0/20/0/20 -I5 -Gsi.nc
gmt sphtriangulate sph.txt -Qv > st.txt
gmt surface pts.txt -R0/1/0/1 -I0.25 -Gsrf.nc
gmt triangulate pts.txt -R0/1/0/1 -I0.25 -Gtri.nc
`)
  check('gridding/sphere/projection (all 9 modules)',
    r.ok && !!r.file('gs.nc') && !!r.file('nn.nc') && !!r.file('sh.nc') && !!r.file('sd.nc') && !!r.file('si.nc') && !!r.file('srf.nc') && !!r.file('tri.nc'),
    r.stderr)
}

// Conversion and animation (5): gmt2kml, kml2gmt, psconvert (png,jpg,pdf,svg,eps,tif,bmp,ppm), batch, movie
{
  const r = run(rt, `
printf "0 0 A\\n1 1 B\\n" > kpts.txt
gmt gmt2kml kpts.txt -Fs > out.kml
gmt kml2gmt out.kml > back.txt
gmt basemap -R0/1/0/1 -JX3c -B+gred -ps fig
gmt psconvert fig.ps -Tg -E72 -Fpc_png
gmt psconvert fig.ps -Tj -E72 -Fpc_jpg
gmt psconvert fig.ps -Tf -E72 -Fpc_pdf
gmt psconvert fig.ps -Ts -Fpc_svg
gmt psconvert fig.ps -Te -Fpc_eps
gmt psconvert fig.ps -Tt -E72 -Fpc_tif
gmt psconvert fig.ps -Tb -E72 -Fpc_bmp
gmt psconvert fig.ps -Tm -E72 -Fpc_ppm
cat << 'E' > bjob.sh
gmt begin \${BATCH_PREFIX}_\${BATCH_ITEM} png
  gmt basemap -R0/1/0/1 -JX2c -Baf
gmt end
E
printf "alpha\\nbeta\\n" > blist.txt
gmt batch bjob.sh -Tblist.txt -Nbout -W
cat << 'E' > anim.sh
gmt begin
  gmt basemap -R0/5/0/5 -X0 -Y0 -JX\${MOVIE_WIDTH} -Bg
  echo 2 \${MOVIE_FRAME} | gmt plot -Sc0.5c -Gred
gmt end
E
gmt movie anim.sh -Nmv -T3 -C4cx4cx25 -D3 -Fmp4 -Fgif -W
`)
  check('convert/anim (gmt2kml,kml2gmt,psconvert all formats,batch,movie mp4+gif)',
    r.ok && !!r.file('out.kml') && !!r.file('back.txt')
      && !!r.file('pc_png.png') && !!r.file('pc_jpg.jpg') && !!r.file('pc_pdf.pdf')
      && !!r.file('pc_svg.svg') && !!r.file('pc_eps.eps') && !!r.file('pc_tif.tif')
      && !!r.file('pc_bmp.bmp') && !!r.file('pc_ppm.ppm')
      && !!r.file('bout_0.png') && !!r.file('bout_1.png')
      && !!r.file('mv.mp4') && !!r.file('mv.gif'),
    r.stderr)
}

console.log(`core-modules: ${total - failed}/${total} checks passed`)
if (failed) process.exit(1)
