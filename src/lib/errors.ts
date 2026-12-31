const ERRNO_MESSAGES: Record<number, string> = {
  1: 'operation not permitted (EPERM)',
  2: 'no such file or directory (ENOENT)',
  5: 'I/O error (EIO)',
  9: 'bad file descriptor (EBADF)',
  10: 'device or resource busy (EBUSY)',
  12: 'out of memory (ENOMEM)',
  13: 'permission denied (EACCES)',
  17: 'file exists (EEXIST)',
  20: 'not a directory (ENOTDIR)',
  21: 'is a directory (EISDIR)',
  22: 'invalid argument (EINVAL)',
  28: 'no space left on device (ENOSPC)',
  30: 'read-only file system (EROFS)',
  36: 'file name too long (ENAMETOOLONG)',
  39: 'directory not empty (ENOTEMPTY)',
}

/** Turns any thrown value (including Emscripten ErrnoError objects, which lack `.message`) into a readable string. */
export function formatError(e: unknown): string {
  if (typeof e === 'string' && e.trim()) return e
  if (e && typeof e === 'object') {
    const o = e as { message?: unknown; errno?: unknown; name?: unknown }
    if (typeof o.message === 'string' && o.message.trim()) return o.message
    if (typeof o.errno === 'number') {
      const desc = ERRNO_MESSAGES[o.errno]
      return desc ? `Filesystem error: ${desc} (errno ${o.errno})` : `Filesystem error (errno ${o.errno})`
    }
    if (typeof o.name === 'string' && o.name.trim()) return o.name
    try {
      const json = JSON.stringify(e)
      if (json && json !== '{}') return json
    } catch { /* fall through */ }
  }
  const s = String(e)
  return s && s !== 'undefined' && s !== 'null' && s !== '[object Object]' ? s : 'unknown error'
}
