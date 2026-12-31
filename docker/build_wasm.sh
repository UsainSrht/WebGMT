#!/usr/bin/env bash
# Links libgmt, the supplements and the wrapper into gmt.js / gmt.wasm (ES module, MODULARIZE) and collects the data
# files the site serves next to them.
set -euo pipefail
OUT=/out
rm -rf "$OUT"; mkdir -p "$OUT/data"

# Directory holding GMT's runtime data (conf/, cpt/, ...) after install
SHARE=$(dirname "$(find /gmt-install -type d -name cpt | head -1)")
echo "GMT share dir: $SHARE"
# Embedded in the wasm: everything small. The large tables of the supplements (rotation poles, geomagnetic models) are
# served as separate files (see the end of this script) and appear in GMT's share directory when a module opens them.
SLIM=/tmp/share-slim; rm -rf "$SLIM"; cp -r "$SHARE" "$SLIM"
rm -rf "$SLIM"/tools "$SLIM"/spotter "$SLIM"/mgd77/umdl.CM4 "$SLIM"/mgd77/Dst_all.wdc "$SLIM"/mgg/carter.d
SRCSHARE=/src/gmt-6.6.0/share
mkdir -p "$SLIM"/x2sys "$SLIM"/mgd77 "$SLIM"/mgg
cp "$SRCSHARE"/x2sys/*.fmt "$SLIM"/x2sys/
cp "$SRCSHARE"/mgd77/mgd77_paths.txt "$SRCSHARE"/mgd77/F107_mon.plt "$SLIM"/mgd77/
cp "$SRCSHARE"/mgg/gmtfile_paths "$SLIM"/mgg/
# GMT wants to see a file by this name before it asks dlsym() for the supplements
mkdir -p /tmp/plugins; echo "linked into gmt.wasm" > /tmp/plugins/supplements.so

# GMT finds its modules with dlopen(NULL)/dlsym(name), which Emscripten does not provide in a static build.
# Generate a replacement dlopen/dlsym backed by a table of the exported GMT_* / core_* / supplements_* functions.
for a in /gmt-install/lib/libgmt.a /gmt-install/lib/libsupplements.a; do
  /emsdk/upstream/bin/llvm-nm -g --defined-only "$a" 2>/dev/null
done | awk 'NF==3 && $2=="T" && ($3 ~ /^GMT_/ || $3 ~ /^core_/ || $3 ~ /^supplements_/) {print $3}' | sort -u > /tmp/gmt_syms.txt
echo "dlsym table entries: $(wc -l < /tmp/gmt_syms.txt)"
{
  echo '#include <string.h>'
  echo 'extern "C" {'
  sed 's/.*/void &(void);/' /tmp/gmt_syms.txt
  echo '}'
  echo 'static const struct { const char *n; void *p; } gmt_symtab[] = {'
  sed 's/.*/  {"&", (void *)\&&},/' /tmp/gmt_syms.txt
  echo '  {0, 0}};'
  cat <<'DLEOF'
extern "C" {
void *dlopen(const char *file, int flags) { (void)file; (void)flags; return (void *)1; }
void *dlsym(void *handle, const char *name) {
  (void)handle;
  for (int i = 0; gmt_symtab[i].n; i++) if (strcmp(gmt_symtab[i].n, name) == 0) return gmt_symtab[i].p;
  return 0;
}
char *dlerror(void) { return 0; }
int dlclose(void *handle) { (void)handle; return 0; }
}
DLEOF
} > /tmp/gmt_dl.cpp

# GMT reads the numbers of a text table with strtod (and the coordinates of geographic data with sscanf "%lf"), and Emscripten's libc does that in software 128-bit floating
# point (about 650 ns per number, 14x slower than glibc). fast_strtod.c converts the common case exactly in one
# operation and hands everything else to the original; --wrap routes the calls there. See docs/ENGINE-PERFORMANCE.md.
emcc -O2 -c /src/fast_strtod.c -o /tmp/fast_strtod.o
# running programs, downloads and sleeping, which GMT does through system(), popen(), libcurl and usleep()
em++ -O2 -fwasm-exceptions -I/libs/include -c /src/webgmt_host.cpp -o /tmp/webgmt_host.o

# em++ because libgdal/libproj are C++. -fwasm-exceptions: PROJ reports a missing or invalid coordinate system by
# throwing, which would otherwise end the engine.
em++ /src/gmt_wasm_wrapper.c /tmp/gmt_dl.cpp /tmp/fast_strtod.o /tmp/webgmt_host.o -O2 -fwasm-exceptions ${WEBGMT_LINK_FLAGS:-} \
  -I/gmt-install/include/gmt -I/libs/include \
  /gmt-install/lib/libsupplements.a /gmt-install/lib/libgmt.a /gmt-install/lib/libpostscriptlight.a \
  /libs/lib/libgdal.a /libs/lib/libproj.a /libs/lib/libsqlite3.a /libs/lib/libopenjp2.a \
  /libs/lib/libnetcdf.a /libs/lib/libhdf5_hl.a /libs/lib/libhdf5.a /libs/lib/libpcre2-8.a /libs/lib/libz.a \
  -s WASM=1 -s ALLOW_MEMORY_GROWTH=1 -s INITIAL_MEMORY=134217728 -s STACK_SIZE=8388608 -s MAXIMUM_MEMORY=4GB -s FORCE_FILESYSTEM=1 \
  -s MODULARIZE=1 -s EXPORT_ES6=1 -s EXPORT_NAME=createGMT -s ENVIRONMENT=worker \
  -s EXPORTED_FUNCTIONS='["_malloc","_free","_execute_gmt_command","_execute_gmt_command_ex","_webgmt_setenv","_webgmt_unsetenv","_webgmt_gdal"]' \
  -s EXPORTED_RUNTIME_METHODS='["FS","ENV","ccall","cwrap","setValue","stringToUTF8","lengthBytesUTF8"]' \
  -Wl,--allow-multiple-definition -Wl,--wrap=strtod -Wl,--wrap=sscanf \
  -Wl,--wrap=system -Wl,--wrap=popen -Wl,--wrap=pclose -Wl,--wrap=usleep \
  --embed-file "$SLIM"@/gmt-install/share --embed-file /tmp/plugins@/gmt-install/lib \
  -o "$OUT/gmt.js"

# Cloudflare Pages refuses files over 25 MiB; stop here rather than at the deployment.
size=$(stat -c %s "$OUT/gmt.wasm")
echo "gmt.wasm: $size bytes"
if [ "$size" -gt $((24 * 1024 * 1024)) ]; then echo "gmt.wasm is over 24 MiB" >&2; exit 1; fi

# --- data files served next to the engine ---
# GSHHG coastlines (netCDF binned files). Full-resolution shorelines are 31.9 MB, so they are served in two parts.
curl -fsSL https://github.com/GenericMappingTools/gshhg-gmt/releases/download/2.3.7/gshhg-gmt-2.3.7.tar.gz | tar xz -C /tmp
for f in /tmp/gshhg-gmt-2.3.7/binned_*.nc; do
  case "$f" in
    *binned_GSHHS_f.nc) split -b 20000000 -d -a 1 "$f" "$OUT/data/binned_GSHHS_f.nc.part" ;;
    *) cp "$f" "$OUT/data/" ;;
  esac
done
# Digital Chart of the World: country and state borders for `coast -E`, `-R<code>`, `select -F`
curl -fsSL https://github.com/GenericMappingTools/dcw-gmt/releases/download/2.2.0/dcw-gmt-2.2.0.tar.gz | tar xz -C /tmp
cp /tmp/dcw-gmt-2.2.0/dcw-gmt.nc /tmp/dcw-gmt-2.2.0/dcw-countries.txt /tmp/dcw-gmt-2.2.0/dcw-states.txt /tmp/dcw-gmt-2.2.0/dcw-collections.txt "$OUT/data/"
# PROJ's database of coordinate systems (EPSG codes, GeoTIFF, grdproject), rotation poles and geomagnetic models
cp /libs/share/proj/proj.db "$OUT/data/"
cp "$SRCSHARE"/spotter/* "$SRCSHARE"/mgd77/umdl.CM4 "$SRCSHARE"/mgd77/Dst_all.wdc "$SRCSHARE"/mgg/carter.d "$OUT/data/"
ls -la "$OUT" "$OUT/data"
if find "$OUT" -size +26214400c | grep .; then echo "file over Cloudflare Pages' 25 MiB limit" >&2; exit 1; fi
