# Module support plan: all of GMT 6.6 in WebGMT

Goal: every GMT 6.6.0 core module (98) and supplement module (59) works in the browser, hosted on Cloudflare's free tier with no server.

**Verdict:** 155 of the 157 modules can be supported. The other two, `docs` and `psconvert`, get a browser replacement that does the same job. Everything fits the free tier.

> **Implementation status (WP0–WP8 complete):**
> - **Engine:** clean reproducible Docker build of `public/gmt/gmt.wasm` is **20,608,587 bytes (19.65 MiB)** raw (~6.5 MB gzip), with all **98 core modules**, all **59 official supplements**, OpenJPEG 2.5.3, GDAL (`PNG`, `JPEG`, `GIF`, `OGR_GMT`, `OGR_CSV`, `JP2OpenJPEG`, `netCDF`), `-fwasm-exceptions`, `MAXIMUM_MEMORY=4GB`, `gmt-webgmt.patch`, `gmt-formats.patch`, and `dylink: false`.
> - **Runtime & browser stand-ins:** synchronous `SharedArrayBuffer` + `Atomics.wait` bridge (`src/workers/blocking.ts`, `src/services/pageServices.ts`), full bash-like synchronous shell (`src/lib/shell*.ts`, including `head -c` for `/dev/urandom` and `/dev/zero`), `gs`/`gm`/`ffmpeg`/`ffprobe`/`latex`/`dvips` stand-ins (`src/workers/host.ts`), in-engine `ogr2ogr`/`gdal_translate` (`_webgmt_gdal`), upgraded `psInterpreter.ts` (transparency, `-Gp` patterns, `imagemask`, CMYK, ASCII85, clip-aware bbox, page mode), Cloudflare Pages Function proxy (`functions/gmt-server/[[path]].ts`), Stop button, and script outputs saved into the project.
> - **Tests & native parity:** all **157/157** modules pass offline in `npm run test:engine` (`tests/engine/*.test.ts`); unit tests pass (`npm test`); `npm run bench:check` passes **14/14** against native GMT 6.6.0 (including exact 17-digit 82,970-line `parse-text` and `parse-geo`); end-to-end headless Chrome tests pass (`npm run test:browser` offline + `--online` live proxy). Earlier upstream GMT test suite sweep matched **947 / 1,016** against native GMT (4 timeouts: `gpsgridder1/2`, `grdview_texture2_classic/modern`; remaining diffs were primarily offline/corrupt downloads in the native container such as `grdimage_marbles`, `blockmode_gmode`, `psxy_categorical`; MathJax vs TeX EPS; 1-ULP floating-point rounding; or fixed afterwards via `/dev/urandom`, GDAL `GIF`/`CSV`, and `mlconverter.c`).
> - **Notes & follow-ups:** repository grew by ~91 MB net of lazy-loaded data files (`public/gmt/data/` ~103.5 MB, `public/gmt/remote/` ~44.4 MB). Coordinate with the GMT team about the `/gmt-server/` proxy (or enabling CORS on `oceania.generic-mapping-tools.org`). Upstream GMT 6.6.0 quirks observed unchanged: `share/mgg/carter.d` has 3 header lines while `MGD77_carter_init` skips 4 (`Incorrect correction key (0), should be 5812`), and `x2sys_merge.c` has an inverted `!access(..., F_OK)` check.

Contents: 1. What was measured · 2. Cloudflare budget · 3. Bugs on the live site · 4. Work packages · 5. Core modules one by one · 6. Supplements one by one · 7. What we will not do · 8. Order of work · 9. Risks

---

## 1. What was measured

A trial engine was built from the cached Docker image and run in Node with WebGMT's own shell and PostScript renderer. Nothing in `public/` was changed.

| Engine | Raw | Gzip | Change |
|---|---|---|---|
| Deployed today | 17.49 MB | 5.87 MB | |
| + all 59 supplements | 18.84 MB | 6.36 MB | +1.34 MB raw, +0.49 MB gzip |
| + PNG and JPEG, OGR_GMT driver | 19.13 MB | 6.46 MB | +0.29 MB raw, +0.09 MB gzip |
| Limit per file (25 MiB) | 26.21 MB | | about 7 MB still free |

- All supplement sources compile without changes (6 s). Linking takes 20 s and rebuilding GDAL 3 min.
- No GMT patch is needed to load them. GMT accepts extra libraries through `GMT_CUSTOM_LIBS`, and our `dlopen`/`dlsym` table already answers any lookup.
- Beach balls, velocity wedges, wind barbs, plate tracks and gravity profiles were rendered and checked by eye. They were **not** compared with native GMT output, because the native benchmark image has no supplements either.

Status words used in sections 5 and 6:

- **Ran**: executed with real input and finished without errors.
- **Loads**: compiled and found by GMT, but not yet run on proper data.

## 2. Cloudflare budget

WebGMT computes everything in the visitor's browser, so more modules cost no server time. Only hosting limits matter.

| Free-tier limit | Today | After this plan |
|---|---|---|
| 25 MiB per file | 17.5 MB engine | 19 to 20 MB engine; largest data file 25.7 MB (`dcw-gmt.nc`, 0.48 MiB below the limit) |
| 20,000 files per site | 41 in `public/`, plus the app's own | about 12 more |
| Static file requests | free, unlimited | same |
| Function requests: 100,000 per day | 0 | only for GMT server data (WP7), one per tile or file |
| Function CPU: 10 ms per request | 0 | the function only passes a stream through |

New data files, about 83 MB in total. Each is downloaded only when a script needs it, then cached:

| File | Size | Needed by |
|---|---|---|
| `proj.db` | 9.2 MB (1.7 MB gzip) | `grdproject`, GeoTIFF output, `-JEPSG:`, `+proj=` |
| `dcw-gmt.nc` + 3 text files | 25.7 MB | `coast -E`, `-R<country code>` |
| `binned_GSHHS_f.nc`, split in two | 31.9 MB | `coast -Df`, `grdvs30` |
| CM4 magnetic model (3 files) | 12.3 MB (3.7 MB gzip) | `mgd77magref` with CM4 |
| Plate rotation files | 3.4 MB (0.45 MB gzip) | `spotter` modules with the built-in GPlates model |
| `carter.d` | 0.2 MB | `mgd77sniffer`, `mgd77list` |

**Decision: one engine, not two.** A separate "supplements" engine would save each new visitor 0.5 MB, but would double the builds, the tests and the ways to break.

## 3. Bugs on the live site, found while measuring

These affect users now and come first.

| # | Bug | Cause | Fix |
|---|---|---|---|
| B1 | **Classic-mode scripts** (`gmt pscoast ... > map.ps`) lose most of the figure when the axes show degrees | stdout is captured as UTF-8 text; GMT writes the degree sign as one Latin-1 byte, which breaks the PostScript | capture stdout as bytes (tested: the missing content returns). Binary output (`-bo`) goes through the same path |
| B2 | `grdproject`, writing GeoTIFF, `-JEPSG:...` and `+proj=...` **crash the engine** | `proj.db` is not shipped, and PROJ's C++ error aborts the program | ship `proj.db` (tested on today's engine: all of these work, no rebuild) |
| B3 | `grd2kml` reports success but writes no images | no PNG support | WP2 |
| B4 | `coast -E` (country fills) fails | DCW data is not shipped | ship the DCW files |
| B5 | A missing module only says "exited with status 45" | GMT prints nothing | translate status 45 into a clear message |
| B6 | Classic `gmt pscoast` finds no coastlines, unless a `coast` command ran earlier | the worker loads coastline files only for the exact name `coast` (read in `gmt.worker.ts`, not run in the browser) | load them for `pscoast`, `grdlandmask`, `select -N` and `grdvs30` too |

B1 and B6 matter most for beach balls: many published `psmeca` examples are classic-mode scripts.

## 4. Work packages

| WP | What | Engine rebuild | Download cost |
|---|---|---|---|
| **WP0** | Fix B1, B2, B4, B5, B6; full-resolution coastlines in two parts | no | data on demand |
| **WP1** | Add all supplements to the engine | yes | +0.49 MB |
| **WP2** | PNG and JPEG; `ogr2ogr` / `gdal_translate` run inside the engine; memory cap from 2 GB to 4 GB | yes | +0.09 MB, more for WP2b |
| **WP3** | Renderer: pattern fills (`-Gp`) and `imagemask` | no | about 0 |
| **WP4** | Shell: `sed sort cut paste ls pwd ln touch wc diff`, wildcards, `$(( ))`, `if`, `while`, functions, `( )`, `source` | no | small |
| **WP5** | `psconvert` replacement in the browser | no | small |
| **WP6** | `movie` and `batch` | no | small video/GIF library |
| **WP7** | GMT server data (`@earth_relief_01m`, `@earth_day`, ...) through a small proxy | yes | JPEG 2000 decoder, size not measured |
| **WP8** | LaTeX labels (`@[...@[`) | small | a maths library, loaded only when used |

How the less obvious ones work:

- **WP2, shapefiles.** GMT runs the external program `ogr2ogr`. The same function is already inside our GDAL, so we catch the `system()` call and run it directly. *Design only, not tested.*
- **WP2b, C++ errors.** GDAL and PROJ errors currently abort the engine. Building them with exception support would turn a crash into an error message. *The size cost is not measured; do it only if the engine stays under 22 MB.*
- **WP5, `psconvert`.** Our renderer already turns GMT's PostScript into SVG. `psconvert` becomes a JavaScript command that writes PNG, JPG, PDF, SVG or EPS into the project files. PDF stays a raster image at first.
- **WP6, `movie`.** `gmt movie -Qs` writes all frame scripts without running them, and this works in our engine today. Our shell then runs each frame, the renderer draws it, and the browser encodes MP4 (WebCodecs) or GIF. It needs `source` and `$1` from WP4, and the raster output from WP5.
- **WP7, server data.** GMT's downloader is replaced by a synchronous request from the worker to a Cloudflare Function on our domain, which streams the file from the GMT server. Only GMT data paths are allowed, and answers are cached. GMT then picks tiles itself, so every `@` dataset works. *Design only, not tested.* **Ask the GMT team first**: if they enable CORS on their server, no proxy is needed.

## 5. Core modules, one by one (98)

Decision: **Keep** = works, only add a test. **Fix** = supportable, needs the work named. **Replace** = same job done in the browser.

### Session and settings

| Module | Today | Work | Decision |
|---|---|---|---|
| `begin` | Ran | formats other than PS come with WP5 | Keep |
| `end` | Ran | `show` is the viewer | Keep |
| `figure` | Ran | same as `begin` | Keep |
| `inset` | Ran | | Keep |
| `subplot` | Ran | | Keep |
| `clear` | Ran for `settings` | deleting folders uses `system("rm")`; route it to our file system (WP2) | Fix |
| `defaults`, `get`, `set` | Ran | | Keep |
| `docs` | Fails: tries to start a browser | open the docs page in a new tab | Replace (WP0) |

### Plotting

| Module | Today | Work | Decision |
|---|---|---|---|
| `basemap` | Ran | | Keep |
| `coast` | Ran; `-E` and true `-Df` missing | ship DCW and full-resolution files | Fix (WP0) |
| `clip` | Ran | | Keep |
| `colorbar` | Ran | | Keep |
| `contour` | Ran | | Keep |
| `events` | Ran | most useful together with `movie` | Keep |
| `grdcontour` | Ran | | Keep |
| `grdimage` | Ran; PNG/JPEG input and `-A` output missing | WP2 (tested in the trial engine) | Fix |
| `grdvector` | Ran | | Keep |
| `grdview` | Ran | | Keep |
| `histogram` | Ran | | Keep |
| `image` | EPS ran; PNG and JPEG fail | WP2 (tested in the trial engine) | Fix |
| `legend` | Ran | | Keep |
| `logo` | Ran | | Keep |
| `mask` | Ran | | Keep |
| `plot` | Ran; `-Gp` patterns not drawn | WP3 | Fix |
| `plot3d` | Ran | patterns: WP3 | Keep |
| `rose` | Ran | | Keep |
| `solar` | Ran | | Keep |
| `ternary` | Ran; crashes on empty input | check for empty input before the call | Keep |
| `text` | Ran; LaTeX labels fail | WP8 | Keep, LaTeX last |
| `wiggle` | Ran | | Keep |

### Tables, filtering and statistics

| Module | Today | Work | Decision |
|---|---|---|---|
| `binstats` | Ran | | Keep |
| `blockmean`, `blockmedian`, `blockmode` | Ran | | Keep |
| `connect` | Ran | | Keep |
| `convert` | Ran; shapefiles fail | WP2 | Fix |
| `filter1d` | Ran | | Keep |
| `fitcircle` | Ran | the header line showed garbage characters; compare with native | Keep, check |
| `info` | Ran | | Keep |
| `math` | Ran | | Keep |
| `project` | Ran | | Keep |
| `regress` | Ran | | Keep |
| `sample1d` | Ran | | Keep |
| `select` | Ran | | Keep |
| `simplify` | Ran | | Keep |
| `spatial` | Ran | shapefile input: WP2 | Keep |
| `spectrum1d` | Ran | | Keep |
| `split` | Loads | my test used wrong options; write a proper test | Keep, test |
| `trend1d`, `trend2d` | Ran | | Keep |
| `vector` | Ran | | Keep |
| `which` | Ran | `-G` download needs WP7 | Keep |

### Grids

| Module | Today | Work | Decision |
|---|---|---|---|
| `dimfilter` | Ran | | Keep |
| `grd2cpt` | Ran | | Keep |
| `grd2kml` | No images written (B3) | WP2, then check the tiles | Fix |
| `grd2xyz` | Ran | binary output: B1 | Keep |
| `grdblend` | Ran | | Keep |
| `grdclip` | Ran | | Keep |
| `grdconvert` | Ran; GeoTIFF output crashes | B2 | Fix (WP0) |
| `grdcut` | Ran | cutting images calls `gdal_translate`: WP2 | Keep |
| `grdedit` | Ran | | Keep |
| `grdfft` | Ran | uses GMT's built-in FFT; fast enough | Keep |
| `grdfill` | Ran | | Keep |
| `grdfilter` | Ran | single thread, slow for wide filters on large grids | Keep |
| `grdgdal` | Ran on GeoTIFF; cannot open netCDF grids | adding GDAL's netCDF driver is optional | Keep, limited |
| `grdgradient` | Ran | | Keep |
| `grdhisteq` | Ran | | Keep |
| `grdinfo` | Ran | | Keep |
| `grdinterpolate` | Ran | | Keep |
| `grdlandmask` | Ran | the worker loads coastlines only for `coast`; do it here too | Fix (WP0) |
| `grdmask` | Ran | | Keep |
| `grdmath` | Ran | `LDISTG` and similar need coastlines, as above | Keep |
| `grdmix` | Loads; needs image input | WP2 | Fix |
| `grdpaste` | Ran | | Keep |
| `grdproject` | **Crashes** | B2 (tested) | Fix (WP0) |
| `grdsample` | Ran | | Keep |
| `grdselect` | Ran | | Keep |
| `grdtrack` | Ran | | Keep |
| `grdtrend` | Ran | | Keep |
| `grdvolume` | Ran | | Keep |
| `makecpt` | Ran | | Keep |
| `xyz2grd` | Ran | | Keep |

### Gridding, sphere and projection

| Module | Today | Work | Decision |
|---|---|---|---|
| `greenspline` | Ran | slow for thousands of points (no LAPACK) | Keep |
| `mapproject` | Ran; `EPSG:` and `+proj=` crash | B2 (tested) | Fix (WP0) |
| `nearneighbor` | Ran | | Keep |
| `sph2grd` | Ran | | Keep |
| `sphdistance`, `sphinterpolate`, `sphtriangulate` | Ran | | Keep |
| `surface` | Ran | | Keep |
| `triangulate` | Ran | | Keep |

### Conversion and animation

| Module | Today | Work | Decision |
|---|---|---|---|
| `gmt2kml`, `kml2gmt` | Ran | | Keep |
| `psconvert` | Fails: needs Ghostscript | WP5. Ghostscript itself is ruled out: large, and AGPL-licensed | Replace |
| `batch` | Writes its scripts, cannot run them | WP4 + WP6 | Fix |
| `movie` | Writes its scripts, cannot run them | WP4 + WP5 + WP6. Long movies are slow, since frames run one at a time | Fix |

## 6. Supplement modules, one by one (59)

None are in the deployed engine. **WP1 adds all 59 together**, because leaving some out would save almost nothing. "Trial" is the result in the trial engine; "Extra" is what each needs beyond WP1.

### Seismology (`seis`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `meca` | Ran, looks right | B1 for classic scripts | **Yes, first** |
| `coupe` | Ran | compare the figure with native | **Yes, first** |
| `polar` | Ran | compare the figure with native | Yes |
| `sac` | Loads | needs a SAC sample file | Yes |
| `gmtisf` | Ran on a minimal file | test with a real ISF bulletin | Yes |
| `grdshake` | Ran | | Yes |
| `grdvs30` | Loads; stops without full-resolution coastlines | WP0 | Yes |

### Geodesy (`geodesy`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `velo` | Ran, looks right | | **Yes, first** |
| `earthtide` | Ran | | Yes |
| `gpsgridder` | Ran up to 300 points in under 0.1 s | GMT's own large tests did not finish in 55 s; show a "large input" note | Yes, with a note |

### Wind barbs (`windbarbs`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `barb` | Ran | | Yes |
| `grdbarb` | Ran, looks right | | Yes |

### Gravity, magnetics and flexure (`potential`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `flexure` | Ran | | Yes |
| `gravfft` | Ran | | Yes |
| `gravmag3d` | Ran | | Yes |
| `gravprisms` | Ran | | Yes |
| `grdflexure` | Ran | the slowest tests took about 7 s | Yes |
| `grdgravmag3d` | Ran | single thread | Yes |
| `grdredpol` | Ran | | Yes |
| `grdseamount` | Ran; two GMT tests ran out of memory | they ask for 2.7 GB: raise the cap to 4 GB (WP2) and find out why | Yes |
| `talwani2d`, `talwani3d` | Ran | | Yes |

### Plate tectonics (`spotter`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `backtracker` | Ran, looks right | rotation files on demand | Yes |
| `grdpmodeler` | Ran | | Yes |
| `grdrotater` | Ran | | Yes |
| `grdspotter` | Ran | | Yes |
| `hotspotter` | Ran | | Yes |
| `originater` | Ran | | Yes |
| `pmodeler` | Ran | | Yes |
| `polespotter` | Ran | | Yes |
| `rotconverter` | Ran | rotation files on demand | Yes |
| `rotsmoother` | Loads; my input gave no result | write a proper test | Yes |

### Marine geophysics (`mgd77`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `mgd77convert` | Ran | | Yes |
| `mgd77header` | Loads | write a proper test | Yes |
| `mgd77info` | Ran | | Yes |
| `mgd77list` | Ran | `carter.d` on demand | Yes |
| `mgd77magref` | Ran | CM4 files on demand | Yes |
| `mgd77manage` | Loads | write a proper test | Yes |
| `mgd77path` | Ran | set `MGD77_HOME` to the project folder | Yes |
| `mgd77sniffer` | Ran, without its correction table | `carter.d` on demand | Yes |
| `mgd77track` | Ran | | Yes |

### Track crossovers (`x2sys`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `x2sys_init` | Ran | set `X2SYS_HOME` to the project folder | Yes |
| `x2sys_binlist`, `x2sys_put`, `x2sys_get` | Ran | the database lives only during one Run unless we save it to the project | Yes |
| `x2sys_datalist` | Ran | | Yes |
| `x2sys_cross` | Ran | | Yes |
| `x2sys_list`, `x2sys_report` | Ran | | Yes |
| `x2sys_merge` | Loads | write a proper test | Yes |
| `x2sys_solve` | **Crashed** on my very small input, inside its matrix solver | test with real data; guard against an empty system | Yes, after the fix |

### Seismic reflection (`segy`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `segy2grd` | Ran | | Yes |
| `segy`, `segyz` | Ran, but the traces are not drawn | `imagemask` in the renderer (WP3) | Yes |

### Fracture zones (`gsfml`), coastline tables (`gshhg`) and images (`img`)

| Module | Trial | Extra | Decision |
|---|---|---|---|
| `fzanalyzer`, `fzblender` | Loads | need sample data | Yes, low priority |
| `mlconverter` | **Crashed** on one of my inputs | find out whether native crashes too | Yes, after the fix |
| `gshhg` | Loads | the user supplies the `.b` file | Yes, low priority |
| `img2grd` | Loads | the user drops in the `.img` file (34 MB or more, too big to host); with WP7 `@topo.8.4.img` works directly | Yes |

## 7. What we will not do

| Not doing | Why |
|---|---|
| Ghostscript, LaTeX or GraphicsMagick in the browser | heavy; WP5, WP6 and WP8 replace what they are used for |
| Running GMT on a server | free Workers get 10 ms of CPU per request, and it would end the serverless design |
| Copying GMT's data server to our hosting | many GB; WP7 fetches only what a script needs |
| Multi-threading and LAPACK | larger, more fragile build; helps only a few modules on large inputs |
| The GSFML shell scripts (`fzinformer`, `fzmapper`, `fzmodeler`, `fzprofiler`) | they are Bash scripts, not modules; reconsider after WP4 |

## 8. Order of work

| Phase | Contains | Result | Done when |
|---|---|---|---|
| **1** | WP0 | live bugs fixed, country fills, true full-resolution coastlines | classic-mode degree-axis map, `grdproject`, `coast -ETR` and `-Df` match native GMT |
| **2** | WP1, WP2, WP3 | beach balls and all supplements, PNG/JPEG, shapefiles, patterns | every module in section 6 has one passing test |
| **3** | WP4, WP5 | GMT's own test scripts run unmodified; `psconvert` works | the supplement test scripts pass |
| **4** | WP6 | `movie` and `batch` | GMT example `anim01` produces an MP4 |
| **5** | WP7, WP8 | any `@` dataset; LaTeX labels | `@earth_relief_01m` over Turkey matches native GMT |

Each phase can be deployed on its own. For real correctness checks, the native benchmark image must be rebuilt **with** supplements in phase 2.

## 9. Risks

| Risk | Answer |
|---|---|
| Engine grows past 25 MiB | fail the build above 24 MiB; about 7 MB is free after WP2 |
| `dcw-gmt.nc` grows past the limit in a future release | use the same two-part loader as the full coastlines |
| Heavy use exceeds 100,000 function requests per day | only server datasets stop until midnight UTC; bundled data, coastlines and all modules keep working |
| The GMT server is overloaded through our site | cache answers, and agree on it with the GMT team first |
| Slow or memory-hungry jobs on phones | the engine runs in a worker, so the page stays usable; add a warning for large inputs |
| Video encoding differs between browsers | fall back to GIF, or to a ZIP of PNG frames |
| Wrong but plausible figures | compare each plotting module with native GMT, not only "it ran" |
