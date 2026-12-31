# WebGMT

Source: https://github.com/UsainSrht/WebGMT · Live: https://webgmt.pages.dev

A serverless, client-side IDE for [GMT](https://www.generic-mapping-tools.org/) scripts. React 19 + TypeScript + Vite + Tailwind, Monaco editor, Dexie (IndexedDB) storage, GMT running in a Web Worker. Deployable to Cloudflare Pages.

```bash
npm install
npm run dev          # http://localhost:5173
npm run build        # -> dist/
npm run verify:dist  # checks dist/, COOP/COEP headers, 25 MiB limit, and Pages Function
```

## Engines

| Engine | When | What it does |
|---|---|---|
| **GMT Wasm** (deployed) | `public/gmt/gmt.js` + `gmt.wasm` exist | Real GMT 6.6.0 with all **98 core modules** and all **59 official supplements** (`seis`, `geodesy`, `windbarbs`, `potential`, `spotter`, `mgd77`, `x2sys`, `segy`, `gsfml`, `gshhg`, `img`), full GSHHG coastlines (crude to full resolution `-Df`, borders and rivers), DCW country/state borders, PROJ `proj.db`, OpenJPEG 2.5.3, and GDAL (GeoTIFF, Shapefile, PNG, JPEG, GIF, OGR_GMT, OGR_CSV, JP2OpenJPEG, netCDF). Output is PostScript, converted to SVG in the browser by `src/workers/psInterpreter.ts` |
| **Mock** (fallback) | no Wasm build present | Draws SVG directly for a **subset** of GMT (`basemap`, `coast` with crude hand-made outlines, `plot`, `text`, `makecpt`, `colorbar`, `contour`). It is not GMT and its output differs |

How the Wasm build works:
- **All 157 modules run in the browser**: GMT's own `gmt end`, `psconvert`, `movie`, `batch`, and LaTeX paths execute without rewriting script formats. Under cross-origin isolation (`public/_headers`), the worker blocks synchronously on the main thread via `SharedArrayBuffer` + `Atomics.wait` (`src/workers/blocking.ts`) for capabilities only the page provides: canvas rasterization, image decoding, video encoding (`mediabunny` + WebCodecs MP4/WebM, `gifenc` GIF), WebAudio duration/stretching, MathJax LaTeX typesetting, and downloads with progress and cancellation (`src/services/pageServices.ts`).
- **Browser stand-ins (`src/workers/host.ts`)**: `gs`, `gm`, `convert`, `ffmpeg`, `ffprobe`, `latex`, and `dvips` are handled directly inside the runtime; `ogr2ogr` and `gdal_translate` run in-engine through GDAL (`_webgmt_gdal`).
- **Figures on demand**: at top-level `gmt end` (or one-line `-png map` commands), the runtime runs with Ghostscript idle, catches the raw PostScript (`gmt_N.ps-`) for fast SVG display, and saves session state. If a later command or VFS access reads a materialized product (e.g. `gmt image map.png`), `gmt end` is re-run for real to write it.
- **Exact binary & Latin-1 stdout**: stdout and stderr are captured as raw bytes, so classic-mode PostScript degree signs (`°`) and binary output (`-bo`) are preserved unchanged.
- **Reading text tables is as fast as native**: the engine links a fast, exact number parser in place of Emscripten's slow `strtod` / `sscanf("%lf")` (`docker/fast_strtod.c`, [docs/ENGINE-PERFORMANCE.md](docs/ENGINE-PERFORMANCE.md)).
- **Lazy data files (`public/gmt/data/`)**: mounted as MEMFS nodes whose contents are downloaded on first read and cached (~103 MB total): GSHHG shorelines (`binned_GSHHS_f.nc` split into `.part0` and `.part1` to stay under the 25 MiB limit), borders and rivers, DCW (`dcw-gmt.nc` + 3 text tables), PROJ `proj.db`, CM4 geomagnetic tables (`umdl.CM4`, `Dst_all.wdc`), `carter.d`, and `spotter` plate rotation files.
- **`psInterpreter.ts`** renders GMT's PostScript to SVG: paths, real font metrics, clipping, images, `imagemask`, `-Gp` patterns (`makepattern`/`setpattern`), transparency and blend modes (`-t`), CMYK, ASCII85 strings (`<~...~>`), landscape rotation, clip-aware tight bounding boxes, and fixed page mode for `psconvert`.

Known remaining limits:
- **Single-threaded, no LAPACK**: `ENABLE_OPENMP=OFF`, so wide filters on large grids and very large `greenspline`/`gpsgridder` problems run on one thread without LAPACK.
- **PDF export is raster**: `psconvert -Tf` and the viewer's PDF export embed a raster image (up to 300 DPI) rather than vector PDF.
- **Without `SharedArrayBuffer`** (missing COOP/COEP headers or older browsers), synchronous XHR fallback still loads data files without progress UI, but raster, video, and LaTeX stand-ins are unavailable.
- **No direct browser access to external non-CORS servers**: non-GMT URLs are fetched directly and require CORS; GMT server datasets go through `/gmt-server/`.

## Remote data

GMT's native `@name` resolution runs unchanged inside the engine. Bundled files in `public/gmt/remote/` (~44 MB total, fetched lazily and cached) are served locally first:
- server index files (`gmt_data_server.txt`, `gmt_hash_server.txt`);
- tutorial datasets (`tut_data.txt`, `tut_quakes.ngdc`, `tut_ship.xyz`, `tut_bathy.nc`, `tut_relief.nc`, `otemp.anal1deg.nc`);
- global relief grids (`earth_relief_01d`, `30m`, `10m` in both `_p` and `_g`, `earth_relief_05m_p.grd`) and two `05m` JPEG 2000 tiles (`S90W180.earth_relief_05m_p.jp2`, `S90E000.earth_relief_05m_p.jp2`).

Any other GMT server file or tile (e.g. `@earth_relief_01m`, `@earth_day`, `@hotspots.txt`) is fetched on demand through the Cloudflare Pages Function proxy `functions/gmt-server/[[path]].ts` (allow-listed to GMT server paths via `isServerPath` in `src/services/remoteData.ts`, cached at Cloudflare's edge, and mirrored by Vite's dev proxy in `vite.config.ts`). If the proxy or server cannot be reached, `[HINT]` lines explain how to download or cut the file locally and drop it into the file explorer.

## Rebuilding the Wasm engine

```bash
docker build -f docker/Dockerfile.wasm -t webgmt-wasm docker      # ~30+ min cold, cached afterwards
id=$(docker create webgmt-wasm) && docker cp "$id":/out ./wasm-out && docker rm "$id"
cp wasm-out/gmt.js wasm-out/gmt.wasm public/gmt/ && cp wasm-out/data/* public/gmt/data/
node scripts/gen-manifest.mjs
```

Needs Docker with ~8 GB RAM available to the VM; parallel build steps are capped at `-j4`. The pipeline cross-compiles zlib, PCRE2, HDF5, netCDF-C, sqlite3, PROJ (`-fwasm-exceptions`), OpenJPEG 2.5.3, GDAL (`-fwasm-exceptions`, PNG/JPEG/GIF/OGR_GMT/OGR_CSV/JP2OpenJPEG/netCDF), GMT 6.6.0 (with `docker/gmt-webgmt.patch` and `docker/gmt-formats.patch`), and all 59 supplements (`docker/build_supplements.sh`), then links them with `docker/gmt_wasm_wrapper.c`, `docker/fast_strtod.c`, and `docker/webgmt_host.cpp`. See [docs/COMPILING-GMT-TO-WASM.md](docs/COMPILING-GMT-TO-WASM.md).

## Features

- Monaco with a `gmt` language (highlighting, module/flag completion, heredocs, `$VAR`), diagnostics from stderr via `errorParser.ts`
- **File explorer** (left panel): one project tree for scripts and data, stored in IndexedDB (`nodes` + `blobs` tables; `history` kept). Create files and folders, rename (F2 or context menu), delete (Del), download (a file as stored, a folder as a `.zip`), and move items by drag and drop. Files and folders can be dropped from the desktop or uploaded. Databases from versions before 1.0.0 are migrated automatically.
- **Editor tabs**: dirty dot, middle-click to close, restored on reload. Text files open in Monaco (`.sh`/`.bash`/`.zsh`/`.ksh` or shell shebangs get GMT highlighting), images and videos (`png`, `jpg`, `gif`, `webp`, `svg`, `mp4`, `webm`, etc.) open as previews, binary files show size and a binary notice.
- **Running & outputs**: Run saves the active script and executes it from its own folder, using unsaved edits in other open tabs. Files a script creates or changes (up to 300 files, excluding `gmt.history`) are saved back into the project. A **Stop** button terminates the worker and restarts it immediately.
- **Loading**: the page shell loads immediately, then `gmt.wasm` (~20.6 MB raw / 19.65 MiB, ~6.5 MB compressed) warms up in the background (skipped when `saveData` is on). Data files download lazily when a script first needs them and are cached in CacheStorage.
- **Phones and tablets**: from 1200 px wide up, the three-column desktop layout is unchanged. Narrower screens get a compact navigation bar (*Files*, *Editor*, *Map*; *Code & map* from 768 px wide), touch menus, larger tap targets, and pinch-to-zoom/pan.
- **Download indicator** (header): shows combined progress, `loaded / total`, ETA, and cancel buttons for active downloads using exact raw sizes from `public/gmt/manifest.json` (`scripts/gen-manifest.mjs`).
- **Version and credits**: injected at build time from `package.json` (`src/lib/version.ts`) with links to GMT, WebGMT, author, and the license dialog.
- **Bash-like script runner** (`src/lib/shell.ts`, `shellParser.ts`, `shellArith.ts`, `shellSed.ts`, `shellBc.ts`, `shellCommands.ts`, `awk.ts`): variables, arrays, quoting, parameter expansion, `$(...)` and backticks, `$((...))`, pipelines, `&&`/`||`/`!`, redirects and heredocs, `if`/`for`/`while`/`until`/`case`, functions, subshells, `source`/`bash`, globbing, `set -e`. Built-ins include `awk`, `sed`, `bc`, `grep`, `sort`, `cut`, `paste`, `tr`, `wc`, `diff`, `head`, `tail`, `uniq`, `ls`, `pwd`, `cp`, `mv`, `rm`, `ln`, `touch`, `mkdir`, `cd`, `cat`, `echo`, `printf`, `date`, `seq`, `gzip`, `gunzip`, `unzip`, `qrencode`, `iconv`, and `open`/`xdg-open` (which prints `gmt docs` links in the console).
- **Several figures and animations**: every `gmt begin ... gmt end` block, classic `.ps` output, or `.mp4`/`.webm`/`.gif` output appears in the viewer's dropdown with media playback and export.
- Pan/zoom viewer, vector/raster toggle, export to PNG (300 DPI), SVG, PDF (single-page raster), PostScript, media download, `.sh`.
- Light/dark theme, resizable panes, `Ctrl+Enter` run, `Ctrl+S` save.

## Deployment

`public/_headers` sets COOP/COEP (`same-origin` / `require-corp`, required for `SharedArrayBuffer`) and caches `/assets/*` (immutable, 1 year) and `/gmt/data/*`, `/gmt/remote/*` (1 week); `gmt.js`, `gmt.wasm`, and `manifest.json` revalidate on every visit. `functions/gmt-server/[[path]].ts` is deployed automatically by Cloudflare Pages alongside `dist/`. `.github/workflows/deploy-pages.yml` runs `typecheck`, `test`, `build`, `verify:dist` (including a 25 MiB per-file check and Pages Function check), and deploys with Wrangler. Configure `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets.

## Tests

- `npm test`: unit tests in `tests/` (`awk`, `bash`, `blocking`, `console`, `downloads`, `files`, `ps`, `remote`, `shell`, `stretch`). Note: `awk` and `bash` compare against system binaries and skip when none are installed.
- `npm run test:engine`: offline engine tests in `tests/engine/` covering bugs B1–B6 and all **157 GMT modules** (98 core + 59 supplements) against the real `public/gmt/gmt.wasm` in Node.
- `npm run test:browser`: end-to-end headless Chrome tests (`tests/browser.mjs`) driving the built `dist/` site through Monaco, the Run/Stop buttons, worker IPC, raster/image/PDF outputs, MP4/WebM/GIF movies, LaTeX labels, and bundled relief tiles. Pass `-- --online` to also exercise the `/gmt-server/` proxy against the live GMT data server.

## Benchmark

`bench/` compares WebGMT with the native GMT 6.6.0 CLI (run in Docker with supplements enabled) on the same scripts: `npm run bench`. Nothing in `bench/` is imported by `src/` or shipped in `dist/` (`npm run verify:dist` enforces this). See [bench/README.md](bench/README.md).

## License

WebGMT is MIT licensed (see [LICENSE](LICENSE)), made by [UsainSrht](https://github.com/UsainSrht). It bundles GMT (LGPL-3.0-or-later) and other third-party code and data; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). WebGMT is not affiliated with the GMT project.

## Not implemented

`pdfjs-dist` and `d3-zoom` from the original spec are not used (CSS transforms and an SVG pipeline instead). Vector PDF export, multi-threading (OpenMP), and LAPACK are not included.
