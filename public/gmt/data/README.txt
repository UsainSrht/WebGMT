Data files served lazily to the in-browser GMT Wasm engine (fetched on first read and cached):

GSHHG 2.3.7 coastlines, borders and rivers:
  binned_GSHHS_{c,l,i,h}.nc
  binned_GSHHS_f.nc.part0, binned_GSHHS_f.nc.part1   (split to stay under Cloudflare Pages' 25 MiB limit; joined on load)
  binned_border_{c,l,i,h,f}.nc
  binned_river_{c,l,i,h,f}.nc

DCW-GMT 2.2.0 country and state borders:
  dcw-gmt.nc   dcw-countries.txt   dcw-states.txt   dcw-collections.txt

PROJ 9.4.1 coordinate reference system database:
  proj.db

GMT 6.6.0 supplement tables:
  umdl.CM4   Dst_all.wdc                                           (mgd77 CM4 geomagnetic model)
  carter.d                                                         (mgg/mgd77 Carter depth correction table)
  Global_250-0Ma_Rotations_2019_v2.rot                             (spotter plate rotation model)
  Global_EarthByte_Plate_ID_Table.txt                              (spotter plate ID table)
  Muller2019-Young2019-Cao2020_CombinedRotations.rot               (spotter combined rotations)

docker/build_wasm.sh populates this folder. Without gmt.wasm in public/gmt/, WebGMT falls back to its built-in mock engine.
