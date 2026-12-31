// A file system in memory with folders and a current directory, for the shell tests.
import { normalize } from '../src/lib/paths'
import type { Vfs } from '../src/lib/shell'

export function memoryVfs(files: Record<string, string> = {}): Vfs & { files: Map<string, Uint8Array> } {
  const data = new Map<string, Uint8Array>(), dirs = new Set([''])
  let cwd = 'work'
  const at = (n: string) => (n.startsWith('/') ? normalize(n) : normalize(`${cwd}/${n}`))
  const parents = (p: string) => { const s = p.split('/'); for (let i = 1; i < s.length; i++) dirs.add(s.slice(0, i).join('/')) }
  const vfs = {
    files: data,
    read: (n: string) => data.get(at(n)),
    write: (n: string, d: Uint8Array, append?: boolean) => { const p = at(n), o = data.get(p); parents(p); data.set(p, append && o ? new Uint8Array([...o, ...d]) : d) },
    remove: (n: string) => { data.delete(at(n)) },
    isDir: (n: string) => dirs.has(at(n)),
    list: (n: string) => { const p = at(n), pre = p ? p + '/' : ''; if (!dirs.has(p)) return undefined; return [...new Set([...data.keys(), ...dirs].filter((k) => k !== p && k.startsWith(pre)).map((k) => k.slice(pre.length).split('/')[0]))] },
    mkdir: (n: string) => { const p = at(n); parents(p); dirs.add(p) },
    removeDir: (n: string) => { const p = at(n); for (const k of [...data.keys()]) if (k.startsWith(p + '/')) data.delete(k); for (const k of [...dirs]) if (k === p || k.startsWith(p + '/')) dirs.delete(k) },
    chdir: (n: string) => { const p = at(n); if (!dirs.has(p)) return false; cwd = p; return true },
    cwd: () => '/' + cwd,
  }
  dirs.add('work')
  for (const [n, t] of Object.entries(files)) vfs.write(n, new TextEncoder().encode(t))
  return vfs
}
