// GMT's "@name" remote files. GMT itself decides which files a script needs and asks for them; the worker takes them
// from the copies WebGMT ships (/gmt/remote) or from the GMT data server through our proxy (functions/gmt-server).
// This module is the pure logic: the paths the proxy accepts, and what to tell the user when a file cannot be had.

export const SERVER = 'https://oceania.generic-mapping-tools.org'
/** Where the proxy lives on our own site. */
export const PROXY = '/gmt-server/'

/** The parts of the server GMT reads: its two index files, the example data and the datasets. */
export function isServerPath(path: string): boolean {
  if (/(^|\/)\.\.?(\/|$)|[\\%?#\0]|\/\//.test(path)) return false
  return /^gmt_(hash|data)_server\.txt$/.test(path) || /^cache\/[\w.+-]+$/.test(path) || /^server\/[a-z]+\/[\w-]+\/[\w./+-]+$/.test(path)
}

/** What to do about a file that did not arrive. `status` 0: the server or our proxy could not be reached. */
export function serverHint(path: string, status: number): string[] {
  const url = `${SERVER}/${path}`
  const why = status === 0 ? "GMT's data server cannot be reached right now" : status === 404 ? "GMT's data server does not have it" : status === 429 ? 'too many downloads today' : `GMT's data server answered ${status}`
  if (/^gmt_(hash|data)_server\.txt$/.test(path)) return [`The list of remote datasets could not be loaded: ${why}. "@" files that are not part of WebGMT are unavailable.`]
  // a tile of a dataset: server/earth/earth_relief/earth_relief_01m_p/N30E030.earth_relief_01m_p.jp2
  const tile = /^server\/\w+\/\w+\/(\w+?)\/[^/]+$/.exec(path)
  if (tile) return [`@${tile[1]}: ${why}. Try again later, use a coarser resolution that WebGMT includes (@earth_relief_10m, @earth_relief_30m, @earth_relief_01d), or cut the region on a computer with GMT installed (gmt grdcut @${tile[1]} -R<west>/<east>/<south>/<north> -Gregion.nc) and drag region.nc into the file explorer.`]
  const file = path.replace(/^.*\//, '')
  if (status === 404) return [`@${file}: ${why}.`]
  return [`@${file}: ${why}. You can download ${url} yourself, drag it into the file explorer (next to your script) and write ${file} instead of @${file} in the script.`]
}
