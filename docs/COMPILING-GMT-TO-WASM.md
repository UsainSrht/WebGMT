# Compiling GMT to WebAssembly: what we did, what broke, what fixed it

This documents how WebGMT's `gmt.js` + `gmt.wasm` were produced from the GMT 6.6.0 sources, in the order things actually happened. It is meant for two readers: anyone reproducing the build, and us when we upgrade GMT.

**Result:** GMT 6.6.0 (all **98 core modules** and all **59 official supplements**) running in a browser Web Worker, with full GSHHG coastlines (`-Df` split in two parts), DCW country/state borders, PROJ `proj.db`, OpenJPEG 2.5.3, GDAL raster/vector drivers (GeoTIFF, Shapefile, PNG, JPEG, GIF, OGR_GMT, OGR_CSV, JP2OpenJPEG, netCDF), and C++ exception support (`-fwasm-exceptions`). `gmt.wasm` is **20,608,587 bytes (19.65 MiB)** raw (~6.5 MB gzip), well under Cloudflare Pages' 25 MiB per-file limit, with zero dynamic library dependencies (`dylink: false`).

**Cost:** roughly 20 Docker builds initially, plus incremental rebuilds for supplements, GDAL drivers, and patches. Most issues were not compiler bugs but cross-compilation configuration (type sizes, include paths, musl/32-bit quirks).

---

## 1. What you need

- Docker (we used Docker Desktop on Windows) with at least ~8 GB RAM for its VM. **Cap build parallelism** (`-j4`, see mistake M27) or the VM hangs.
- **`emscripten/emsdk:6.0.13`** (pinned for reproducible `.a` linking and runtime behaviour).
- Everything else is downloaded inside the build. Budget 30+ minutes for a cold build; Docker caches each step, so later iterations on the last steps take under a minute.

Files (all under `docker/`):

| File | Role |
|---|---|
| `Dockerfile.wasm` | Cross-compiles every dependency, GMT's static libraries, and the supplements |
| `build_supplements.sh` | Compiles all 59 official GMT supplements into `libsupplements.a` with CMake-generated glue/moduleinfo |
| `build_wasm.sh` | Final link step: generates the `dlsym` table, links everything into `gmt.js` / `gmt.wasm` (`MAXIMUM_MEMORY=4GB`), splits `binned_GSHHS_f.nc`, and collects all lazy data files |
| `gmt_wasm_wrapper.c` | C entry points JavaScript calls (`_execute_gmt_command`, `_execute_gmt_command_ex`, `_webgmt_setenv`, `_webgmt_unsetenv`, `_webgmt_gdal`) |
| `webgmt_host.cpp` | Wraps `system()`, `popen()`, `pclose()`, `usleep()`, implements libcurl easy API over JS fetch hooks, and dispatches `ogr2ogr`/`gdal_translate` inside the engine |
| `fast_strtod.c` | Exact fast `strtod`/`sscanf("%lf")` replacement (see [ENGINE-PERFORMANCE.md](ENGINE-PERFORMANCE.md)) |
| `gmt-webgmt.patch` | Small targeted patches: default `GMT_CUSTOM_LIBS` to `/gmt-install/lib/supplements.so`, fix `gmtlib_glob_list` reading `gl_pathc` after `globfree()` (musl zeroes it), skip GS version rejection in `psconvert.c`, guard empty input in `psternary.c`, guard `n_COE == 0` in `x2sys_solve.c`, guard missing OGR metadata in `mlconverter.c`, fix `size_t`/`int64_t` in `gmt_gdalread.c` |
| `gmt-formats.patch` | Generated via clang `-Wformat -fixit` to fix mismatched `printf` formats (e.g. `%d` for 64-bit counts) that corrupt arguments on 32-bit wasm32 |

Rebuild and extract:

```bash
docker build --progress=plain -f docker/Dockerfile.wasm -t webgmt-wasm docker
id=$(docker create webgmt-wasm) && docker cp "$id":/out ./wasm-out && docker rm "$id"
cp wasm-out/gmt.js wasm-out/gmt.wasm public/gmt/ && cp wasm-out/data/* public/gmt/data/
node scripts/gen-manifest.mjs
```

---

## 2. The build, step by step

### Dependencies

All dependencies are built static (`-DBUILD_SHARED_LIBS=OFF`) into prefix `/libs`:

| Library | Why | Notes |
|---|---|---|
| zlib 1.3.1 | HDF5, netCDF | |
| PCRE2 10.42 | GMT regex | |
| HDF5 1.14.6 | netCDF-4 (**GSHHG `binned_*.nc` files are NetCDF-4/HDF5**) | `-DFE_INVALID=0` |
| netCDF-C 4.9.2 | GMT grid/coast I/O | explicit wasm32 `SIZEOF_*` macros |
| sqlite3 3.46.0 | PROJ | compiled with `emcc`; host `sqlite3` builds `proj.db` |
| PROJ 9.4.1 | GDAL, EPSG / `+proj=` / `grdproject` | `-DENABLE_TIFF=OFF -DENABLE_CURL=OFF -fwasm-exceptions` |
| OpenJPEG 2.5.3 | JPEG 2000 tiles (`@earth_relief_01m` and finer) | `-DBUILD_CODEC=OFF` |
| GDAL 3.9.3 | GMT requires it; images, GeoTIFF, shapefiles, GIF, CSV, JP2, netCDF | `-fwasm-exceptions`, `PNG`, `JPEG`, `GIF`, `OGR_GMT`, `OGR_CSV`, `JP2OPENJPEG`, `NETCDF` enabled |
| libcurl 8.10.1 | Header-only for GMT compilation | dummy `libcurl.a`; runtime hooks implemented in `webgmt_host.cpp` |
| FFTW 3.3.10 | built in Dockerfile but **not linked** (`GMT_USE_OPTIONAL_LIBS=OFF`) | GMT uses its built-in FFT (GPL FFTW excluded) |

### GMT and supplements

1. Apply `gmt-webgmt.patch` and `gmt-formats.patch` to GMT 6.6.0.
2. Patch `CMakeLists.txt` to set a normal `CMAKE_MODULE_PATH` (M10).
3. Pass wasm32 `SIZEOF_*` defines and `-DNO_SIGHANDLER`.
4. Build `src/libgmt.a` and `src/libpostscriptlight.a` (`-j4 -- -k || true`), copy libraries and headers to `/gmt-install`, and install runtime share files (`-DCMAKE_INSTALL_COMPONENT=Runtime`).
5. Run `build_supplements.sh`: builds all **59 official supplement modules** (plus shared helper sources for `mgd77`, `potential`, `segy`, `seis`, `spotter`, `windbarbs`, `x2sys`) into `/gmt-install/lib/libsupplements.a`, generating `gmt_supplements_glue.c` and `gmt_supplements_moduleinfo.h` with GMT's own CMake templates.

### Final link (`build_wasm.sh`)

- Slim the embedded share dir (move large `spotter/*`, `umdl.CM4`, `Dst_all.wdc`, and `carter.d` to `public/gmt/data/` for lazy loading), keep small `x2sys/*.fmt`, `mgd77_paths.txt`, `F107_mon.plt`, `gmtfile_paths`, and create a placeholder `/gmt-install/lib/supplements.so` file so GMT triggers `dlsym` lookup for the statically linked supplements.
- Generate `dlopen`/`dlsym` table from `llvm-nm` over both `libgmt.a` and `libsupplements.a` (`GMT_*`, `core_*`, `supplements_*`).
- Compile `fast_strtod.c` (`emcc -O2`) and `webgmt_host.cpp` (`em++ -O2 -fwasm-exceptions`).
- Link with `em++ -O2 -fwasm-exceptions`, explicit `.a` paths, `-s INITIAL_MEMORY=134217728 -s STACK_SIZE=8388608 -s MAXIMUM_MEMORY=4GB -s ALLOW_MEMORY_GROWTH=1`, `-s MODULARIZE=1 -s EXPORT_ES6=1 -s ENVIRONMENT=worker`, and linker wraps:
  `-Wl,--allow-multiple-definition -Wl,--wrap=strtod -Wl,--wrap=sscanf -Wl,--wrap=system -Wl,--wrap=popen -Wl,--wrap=pclose -Wl,--wrap=usleep`.
- Export `_malloc`, `_free`, `_execute_gmt_command`, `_execute_gmt_command_ex`, `_webgmt_setenv`, `_webgmt_unsetenv`, `_webgmt_gdal`.
- Fail the build if `gmt.wasm` exceeds 24 MiB or any file in `/out` exceeds 25 MiB (`26,214,400` bytes).
- Collect `public/gmt/data/`: GSHHG 2.3.7 (splitting `binned_GSHHS_f.nc` into 20 MB + 11.9 MB parts `.part0`/`.part1`), DCW-GMT 2.2.0 (`dcw-gmt.nc`, `dcw-*.txt`), `proj.db`, `umdl.CM4`, `Dst_all.wdc`, `carter.d`, and `spotter/*`.

---

## 3. Programs and downloads (synchronous runtime architecture)

Instead of rewriting scripts or faking `psconvert`, the browser worker runs GMT's own `gmt end`, `psconvert`, `movie`, `batch`, and LaTeX paths synchronously on one call stack:

1. **Worker ↔ page RPC (`src/workers/blocking.ts`)**: Because the page is cross-origin isolated (`public/_headers` sends COOP/COEP), `callPage(op, args)` posts a request with a `SharedArrayBuffer` signal and blocks with `Atomics.wait`. `serveWorker()` on the main thread executes the async browser operation (`src/services/pageServices.ts`) and wakes the worker in two steps (byte length first, then packed payload with binary `Uint8Array` blobs transferred without base64).
2. **Host wrappers (`docker/webgmt_host.cpp`)**:
   - `--wrap=system` / `--wrap=popen` / `--wrap=pclose` route into `Module.webgmtSystem(cmd)` and `Module.webgmtPopen(cmd)`, which execute in WebGMT's synchronous TypeScript shell (`src/lib/shell.ts`) and re-enter the GMT engine for nested calls (`movie` / `batch` frame scripts). Returning `127` for `ogr2ogr` / `gdal_translate` lets C call GDAL directly (`_webgmt_gdal`).
   - libcurl easy functions call `Module.webgmtFetch(url, head)` synchronously, returning `{ status, size, data }` so GMT's native `@name` downloader and tile picker work unmodified.
   - `usleep` is a no-op.
   - `_webgmt_setenv` / `_webgmt_unsetenv` keep C's `environ` synchronized with shell environment variables.
3. **Runtime (`src/workers/runtime.ts`)**:
   - **Lazy MEMFS nodes**: `mountPoint()` maps every file in `public/gmt/data/` and `public/gmt/remote/` (excluding `.jp2` tiles, which are handed over via `page.server()` when requested) to MEMFS nodes with a `contents` getter that fetches on first read and concatenates split `.part0`/`.part1` files.
   - **Raw byte I/O**: stdout and stderr replace `FS.getStream(1|2).stream_ops.write` to preserve Latin-1 degree signs (`°`) and binary tables (`-bo`).
   - **Figure catching & on-demand materialization**: at top-level `gmt end` (or one-line `-png map` commands), Ghostscript runs in `gsIdle` mode while the `unlink` hook captures finished `gmt_N.ps-` files for instant SVG viewing. Session files are saved as a pending job; if a later command or VFS read accesses one of its products (e.g. `gmt image map.png`), `gmt end` is re-run for real to write it.
   - **Clean error handling**: `ExitStatus` from GMT's hidden print-and-exit options is caught as a normal exit status rather than poisoning the instance; status 45 (`GMT_NOT_A_VALID_MODULE`) prints a clear message.
4. **Stand-in programs (`src/workers/host.ts`)**:
   - `gs`: handles `bbox` (via `psToSvg(..., { noPageFill: true })`), `svg`, `pdfwrite` (single-page raster PDF via `imagePdf()`), `png16m`/`pngalpha`/`png256`/`pnggray`, `jpeg`/`jpeggray`, `tiff24nc`/`tiffgray`, `bmp16m`/`bmpgray`, and `ppmraw`/`pgmraw`.
   - `gm` / `convert` / `magick`: animated GIF encoding via `gifenc` and simple raster conversions.
   - `ffmpeg` / `ffprobe`: encodes PNG frame sequences to MP4 or WebM via `mediabunny` + WebCodecs (with optional audio track and tempo stretching via `src/lib/stretch.ts`).
   - `latex` / `pdflatex` / `dvips`: delegates math typesetting to `mathjax-full` (`src/services/latex.ts`, loaded dynamically on demand) and emits EPS.
5. **Server data proxy (`functions/gmt-server/[[path]].ts`)**:
   - The public GMT data server sends no CORS headers. A tiny Cloudflare Pages Function validates requests with `isServerPath()` (`src/services/remoteData.ts`), streams only GMT server paths with `Cache-Control` and `cf.cacheEverything`, and is mirrored by Vite's dev proxy during local development. Bundled copies in `public/gmt/remote/` are always checked first.

---

## 4. Everything that went wrong (summary of key fixes)

Process mistakes are marked **(process)**.

| # | Symptom | Cause | Fix |
|---|---|---|---|
| M1–M15 | Wrapper mode, URL/tarball checks, HDF5 `FE_INVALID`, netCDF/GMT wasm32 `SIZEOF_*`, `CMAKE_MODULE_PATH`, `-DNO_SIGHANDLER`, static GDAL vs PIC executable | Cross-compile detection & static linking | Explicit `argc` mode, `curl -fsSL`, full `SIZEOF_*` set, `CMAKE_MODULE_PATH` patch, `-DNO_SIGHANDLER`, link `libgmt.a` + `libsupplements.a` manually |
| M16 | `need to see wasm magic number` | wasm-ld picked up `libz.so` instead of `libz.a` | Link explicit `.a` paths; verify `dylink` is absent in `gmt.wasm` |
| M17–M20 | Memory too small, mangled C++ symbol, `SHAREDIR` not found, heap corruption in `malloc` | 19 MB embedded share, `em++` name mangling, env timing, 64 KB default stack | `INITIAL_MEMORY=134217728`, `extern "C"`, embed at `/gmt-install/share`, `STACK_SIZE=8388608`, `dlsym` table |
| M21 | `gmt.wasm` exceeded 25 MiB | Full share data embedded | Move large `coast`, `dcw`, `proj.db`, `mgd77`, `mgg`, `spotter` data to lazy files in `public/gmt/data/` |
| M22–M30 | `gmt end` empty-arg mode, sticky `stdin` EOF, slow `strtod`, blocking curl timeout | GMT API & Emscripten libc quirks | `GMT_MODULE_CMD`, `clearerr(stdin)`, `fast_strtod.c`, synchronous `webgmtFetch` |
| M31 | Wildcards inside GMT matched nothing; session dirs stayed non-empty | `gmtlib_glob_list` read `results.gl_pathc` after `globfree()` (zeroed by musl) | Saved `n_found = results.gl_pathc` before `globfree()` in `gmt-webgmt.patch` |
| M32 | Garbage numbers in GMT reports/headers (e.g. `fitcircle`) | `%d` format for 64-bit counts on 32-bit wasm32 | Generated `gmt-formats.patch` with clang `-Wformat -fixit` |
| M33 | PROJ/GDAL errors aborted the Wasm instance | No C++ exception handling | Built PROJ, GDAL, `webgmt_host.cpp`, and link step with `-fwasm-exceptions` |
| M34 | `psternary` empty input, `x2sys_solve` 0 COE, `mlconverter` missing OGR crashed | Missing upstream guards | Added targeted guards in `gmt-webgmt.patch` |
| M35 | `grdseamount` tests hit 2 GB memory cap | Default Emscripten 2 GB limit | Raised `-s MAXIMUM_MEMORY=4GB` |

---

## 5. Known gaps

- **Single-threaded (`ENABLE_OPENMP=OFF`) and no LAPACK**: large grids with wide filters and very large `greenspline`/`gpsgridder` inputs run on one CPU core without LAPACK acceleration.
- **Raster PDF**: `psconvert -Tf` embeds a raster image (up to 300 DPI) rather than vector PDF.
- **No standalone `gmt` binary**: `libgmt.a` + `libsupplements.a` are linked directly with `gmt_wasm_wrapper.c`.
- **Fallback without `SharedArrayBuffer`**: when cross-origin isolation is unavailable, synchronous XHR still serves data files without progress UI, but raster, video, and LaTeX stand-ins cannot block on the page.
- **Upstream GMT 6.6.0 quirks**: `share/mgg/carter.d` has 3 comment lines before `5812` while `MGD77_carter_init` skips 4 lines (same in unmodified upstream 6.6.0); `x2sys_merge.c` has an inverted `!access(..., F_OK)` check that rejects existing files.
