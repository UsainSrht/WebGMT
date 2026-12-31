#!/usr/bin/env bash
# Compiles GMT's official supplements into /gmt-install/lib/libsupplements.a.
# GMT's own build makes them a plug-in library (dlopen); that does not exist here, so they are linked into the engine:
# build_wasm.sh puts their entry points in the dlsym table, and gmt-webgmt.patch tells GMT to look there.
set -euo pipefail
G=/src/gmt-6.6.0
B=$G/build/src
O=/tmp/supplements
rm -rf "$O"; mkdir -p "$O/gen" "$O/obj"
cd "$G/src"

DIRS="geodesy gsfml gshhg img mgd77 potential segy seis spotter windbarbs x2sys"
# the modules (each has a GMT_<name> function and one line in the module table) ...
PROGS=$(ls geodesy/{gpsgridder,earthtide,psvelo}.c gsfml/{fzanalyzer,fzblender,mlconverter}.c gshhg/gshhg.c img/img2grd.c \
  mgd77/mgd77{convert,header,info,list,magref,manage,path,sniffer,track}.c \
  potential/{grdredpol,gmtgravmag3d,gmtflexure,gravfft,gravprisms,grdflexure,grdgravmag3d,grdseamount,talwani2d,talwani3d}.c \
  segy/{segy2grd,pssegy,pssegyz}.c seis/{psmeca,pspolar,pscoupe,pssac,grdshake,grdvs30,gmtisf}.c \
  spotter/{backtracker,gmtpmodeler,grdpmodeler,grdrotater,polespotter,grdspotter,hotspotter,originater,rotconverter,rotsmoother}.c \
  windbarbs/{grdbarb,psbarb}.c x2sys/x2sys_{init,put,get,binlist,datalist,cross,list,report,solve,merge}.c)
# ... and the code they share
LIBS="mgd77/mgd77.c mgd77/mgd77_functions.c mgd77/cm4_functions.c potential/okbfuns.c segy/segy_io.c seis/utilmeca.c
  seis/sacio.c spotter/spotter.c windbarbs/windbarb.c x2sys/x2sys.c"
test "$(wc -w <<< "$PROGS")" = 59

# the module table and the lookup functions, made with GMT's own CMake templates
cat > "$O/glue.cmake" <<C
set (SHARED_LIB_NAME supplements)
set (SHARED_LIB_PURPOSE "GMT supplements: The official supplements to the Generic Mapping Tools")
configure_file ($G/src/gmt_glue.c.in $O/gen/gmt_supplements_glue.c)
C
cmake -P "$O/glue.cmake"
(cd "$O/gen" && cmake -D GENERATE_COMMAND=gen_gmt_moduleinfo_h -D OUTPUT_HEADER_FILE=gmt_supplements_moduleinfo.h \
  "-DPROGS_SRCS=$(tr '\n' ';' <<< "$PROGS" | sed 's/;*$//')" -D GMT_SRC="$G" -D CMAKE_MODULE_PATH="$G/cmake/modules" \
  -P "$G/cmake/modules/GmtGenExtraHeaders.cmake")

INC="-I$O/gen -I$B -I$G/src -isystem /libs/include"
for d in $DIRS; do INC="$INC -I$G/src/$d -I$G/src/$d/longopt"; done
FLAGS="-std=gnu99 -DNO_SIGHANDLER -DSIZEOF_OFF_T=8 -DSIZEOF_INT=4 -DSIZEOF_LONG=4 -DSIZEOF_LONG_LONG=8 -DSIZEOF_SIZE_T=4 -DSIZEOF_VOID_P=4 -DSIZEOF_MODE_T=4 -DSIZEOF_WCHAR_T=4 -O3 -DNDEBUG -w"
export INC FLAGS O
printf '%s\n' $PROGS $LIBS "$O/gen/gmt_supplements_glue.c" \
  | xargs -P4 -I{} bash -c 'n=$(echo {} | tr "/" "_"); emcc $FLAGS $INC -c {} -o "$O/obj/${n%.c}.o"'
rm -f /gmt-install/lib/libsupplements.a
emar rcs /gmt-install/lib/libsupplements.a "$O"/obj/*.o
ls -la /gmt-install/lib/libsupplements.a
