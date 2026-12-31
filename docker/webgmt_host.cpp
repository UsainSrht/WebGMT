/* The operating-system services GMT expects and a browser does not have: running other programs, HTTP downloads and
 * sleeping. Linked into gmt.wasm in place of system(), popen(), libcurl's "easy" functions and usleep().
 *
 *  - system("ogr2ogr ..."), system("gdal_translate ...") run GDAL's own translate functions, which are in the engine.
 *  - every other command goes to the page (Module.webgmtSystem / Module.webgmtPopen, see src/workers/host.ts), which
 *    plays the part of rm, mv, Ghostscript, FFmpeg, GraphicsMagick, LaTeX and the shell.
 *  - curl_easy_perform() asks the page for the file (Module.webgmtFetch).
 * See docs/COMPILING-GMT-TO-WASM.md, "Programs and downloads". */
#include <emscripten.h>
#include <curl/curl.h>
#include <gdal.h>
#include <gdal_utils.h>
#include <cpl_string.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <string>
#include <vector>

/* ------------------------------------------------------------------ calls into the page */

EM_JS(int, webgmt_js_system, (const char *cmd), {
  return Module['webgmtSystem'] ? Module['webgmtSystem'](UTF8ToString(cmd)) | 0 : 127;
});

/* Writes what the command prints to `out` (a file); returns 0 when the command exists. */
EM_JS(int, webgmt_js_popen, (const char *cmd, const char *out), {
  const text = Module['webgmtPopen'] ? Module['webgmtPopen'](UTF8ToString(cmd)) : null;
  if (text === null || text === undefined) return 127;
  FS.writeFile(UTF8ToString(out), text);
  return 0;
});

/* Returns the HTTP status (0 = no connection). The body is copied to malloc'ed memory at *data. */
EM_JS(int, webgmt_js_fetch, (const char *url, int head, uint8_t **data, double *size), {
  const r = Module['webgmtFetch'] ? Module['webgmtFetch'](UTF8ToString(url), !!head) : null;
  if (!r) return 0;
  HEAPF64[size >>> 3] = r.size;
  if (r.data) {
    const p = _malloc(r.data.length || 1) >>> 0;
    HEAPU8.set(r.data, p);
    HEAPU32[data >>> 2] = p;
  }
  return r.status | 0;
});

/* ------------------------------------------------------------------ system() and popen() */

/* Splits a command line the way sh does for the simple commands GMT writes: blanks, "..." and '...'. */
static std::vector<std::string> split_command(const char *s) {
  std::vector<std::string> out;
  std::string word;
  bool have = false;
  for (char quote = 0; *s; s++) {
    if (quote) {
      if (*s == quote) quote = 0;
      else word += *s;
    } else if (*s == '"' || *s == '\'') { quote = *s; have = true; }
    else if (*s == ' ' || *s == '\t' || *s == '\n') {
      if (have || !word.empty()) out.push_back(word);
      word.clear(); have = false;
    } else word += *s;
  }
  if (have || !word.empty()) out.push_back(word);
  return out;
}

/* ogr2ogr [options] dst src [layers] / gdal_translate [options] src dst. The two file names are the only words that
 * are neither options nor option values; GDAL's parsers cannot tell them apart from values, so they are found with the
 * list of options GMT uses. */
static int run_gdal(const std::vector<std::string> &argv) {
  const bool vector = argv[0] == "ogr2ogr";
  /* number of values that follow each option */
  static const struct { const char *opt; int n; } with_value[] = {
    {"-f", 1}, {"-of", 1}, {"-co", 1}, {"-lco", 1}, {"-dsco", 1}, {"-oo", 1}, {"-mo", 1}, {"-b", 1}, {"-a_srs", 1},
    {"-s_srs", 1}, {"-t_srs", 1}, {"-a_nodata", 1}, {"-projwin", 4}, {"-projwin_srs", 1}, {"-srcwin", 4}, {"-outsize", 2},
    {"-tr", 2}, {"-r", 1}, {"-ot", 1}, {"-expand", 1}, {"-a_ullr", 4}, {"-mapFieldType", 1}, {"-sql", 1}, {"-where", 1},
    {"-select", 1}, {"-nln", 1}, {"-nlt", 1}, {"-spat", 4}, {"-dialect", 1}, {"-simplify", 1}, {"-gcp", 4}, {"-a_scale", 1},
    {"-a_offset", 1}, {"-colorinterp", 1}, {"-mask", 1}, {"-limit", 1}, {"-clipsrc", 4}, {"-fid", 1}, {"-explodecollections", 0}, {0, 0}};
  char **opts = nullptr;
  std::vector<std::string> files;
  for (size_t i = 1; i < argv.size(); i++) {
    if (argv[i][0] == '-' && argv[i].size() > 1 && !(argv[i][1] >= '0' && argv[i][1] <= '9')) {
      int n = 0;
      for (int k = 0; with_value[k].opt; k++) if (argv[i] == with_value[k].opt) n = with_value[k].n;
      if (argv[i] == "-quiet" || argv[i] == "-q") continue;
      opts = CSLAddString(opts, argv[i].c_str());
      while (n-- > 0 && i + 1 < argv.size()) opts = CSLAddString(opts, argv[++i].c_str());
    } else files.push_back(argv[i]);
  }
  if (files.size() < 2) { CSLDestroy(opts); return 1; }
  const std::string src = vector ? files[1] : files[0], dst = vector ? files[0] : files[1];
  if (vector) for (size_t i = 2; i < files.size(); i++) opts = CSLAddString(opts, files[i].c_str());
  GDALAllRegister();
  int err = 0;
  GDALDatasetH in = GDALOpenEx(src.c_str(), vector ? GDAL_OF_VECTOR : GDAL_OF_RASTER, nullptr, nullptr, nullptr), out = nullptr;
  if (in) {
    if (vector) {
      GDALVectorTranslateOptions *o = GDALVectorTranslateOptionsNew(opts, nullptr);
      if (o) out = GDALVectorTranslate(dst.c_str(), nullptr, 1, &in, o, &err);
      GDALVectorTranslateOptionsFree(o);
    } else {
      GDALTranslateOptions *o = GDALTranslateOptionsNew(opts, nullptr);
      if (o) out = GDALTranslate(dst.c_str(), in, o, &err);
      GDALTranslateOptionsFree(o);
    }
  }
  if (!in || !out) fprintf(stderr, "%s [ERROR]: %s\n", argv[0].c_str(), CPLGetLastErrorMsg());
  const int status = (in && out && !err) ? 0 : 1;
  if (out) GDALClose(out);
  if (in) GDALClose(in);
  CSLDestroy(opts);
  return status;
}

extern "C" {

int __wrap_system(const char *cmd) {
  if (!cmd) return 1;
  const std::vector<std::string> argv = split_command(cmd);
  if (argv.empty()) return 0;
  fflush(stdout); /* the command may run GMT again, which prints to the same stream */
  if (argv[0] == "ogr2ogr" || argv[0] == "gdal_translate") {
    const int status = webgmt_js_system(cmd); /* the page may know better (an input that is not written yet) */
    return status == 127 ? run_gdal(argv) : status;
  }
  return webgmt_js_system(cmd);
}

FILE *__wrap_popen(const char *cmd, const char *mode) {
  if (!cmd || !mode || mode[0] != 'r') return NULL;
  fflush(stdout);
  static int n = 0;
  char name[64];
  snprintf(name, sizeof name, "/tmp/webgmt_popen_%d", n++);
  if (webgmt_js_popen(cmd, name)) return NULL;
  FILE *fp = fopen(name, "r");
  unlink(name); /* stays readable until it is closed */
  return fp;
}

int __wrap_pclose(FILE *fp) { return fp ? fclose(fp) : -1; }

/* GMT sleeps while it waits for programs it started in the background; here they are done when system() returns. */
int __wrap_usleep(useconds_t) { return 0; }

/* ogr2ogr and gdal_translate typed in a script. */
EMSCRIPTEN_KEEPALIVE int webgmt_gdal(const char *cmd) { return run_gdal(split_command(cmd)); }

/* The shell's `export NAME=value`: GMT reads GMT_SESSION_NAME, X2SYS_HOME, MGD77_HOME, ... with getenv(). */
EMSCRIPTEN_KEEPALIVE int webgmt_setenv(const char *name, const char *value) { return setenv(name, value, 1); }
EMSCRIPTEN_KEEPALIVE int webgmt_unsetenv(const char *name) { return unsetenv(name); }

/* ------------------------------------------------------------------ libcurl's "easy" interface, as far as GMT uses it */

typedef size_t (*webgmt_write)(void *, size_t, size_t, void *);
struct webgmt_curl { std::string url; bool nobody = false; webgmt_write write = nullptr; void *user = nullptr; double size = -1; };

CURLcode curl_global_init(long) { return CURLE_OK; }
void curl_global_cleanup(void) {}
CURL *curl_easy_init(void) { return (CURL *)new webgmt_curl; }
void curl_easy_cleanup(CURL *h) { delete (webgmt_curl *)h; }

#undef curl_easy_setopt
CURLcode curl_easy_setopt(CURL *h, CURLoption option, ...) {
  webgmt_curl *c = (webgmt_curl *)h;
  va_list ap;
  va_start(ap, option);
  switch (option) {
    case CURLOPT_URL: c->url = va_arg(ap, const char *); break;
    case CURLOPT_NOBODY: c->nobody = va_arg(ap, long) != 0; break;
    case CURLOPT_WRITEFUNCTION: c->write = va_arg(ap, webgmt_write); break;
    case CURLOPT_WRITEDATA: c->user = va_arg(ap, void *); break;
    default: break; /* time-outs, user agent, redirects: the browser's business */
  }
  va_end(ap);
  return CURLE_OK;
}

CURLcode curl_easy_perform(CURL *h) {
  webgmt_curl *c = (webgmt_curl *)h;
  uint8_t *data = nullptr;
  double size = 0;
  const int status = webgmt_js_fetch(c->url.c_str(), c->nobody, &data, &size);
  c->size = size;
  CURLcode rc = CURLE_OK;
  if (status == 0) rc = CURLE_COULDNT_CONNECT;
  else if (status >= 400) rc = CURLE_HTTP_RETURNED_ERROR;
  else if (data && c->write && size > 0 && c->write(data, 1, (size_t)size, c->user) != (size_t)size) rc = CURLE_WRITE_ERROR;
  free(data);
  return rc;
}

#undef curl_easy_getinfo
CURLcode curl_easy_getinfo(CURL *h, CURLINFO info, ...) {
  webgmt_curl *c = (webgmt_curl *)h;
  va_list ap;
  va_start(ap, info);
  CURLcode rc = CURLE_UNKNOWN_OPTION;
  if (info == CURLINFO_CONTENT_LENGTH_DOWNLOAD_T) { *va_arg(ap, curl_off_t *) = (curl_off_t)c->size; rc = CURLE_OK; }
  va_end(ap);
  return rc;
}

const char *curl_easy_strerror(CURLcode code) {
  switch (code) {
    case CURLE_COULDNT_CONNECT: return "The GMT data server could not be reached";
    case CURLE_HTTP_RETURNED_ERROR: return "The GMT data server does not have this file";
    default: return "Download failed";
  }
}

} /* extern "C" */
