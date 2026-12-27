import type { Stats } from 'node:fs';
import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

export function localPath(path: string): string {
  if (!path.trim() || /^[~@]/.test(path) || /[\x00-\x1f\\:]/.test(path) || path.startsWith('//') || path.split('/').includes('..')) {
    throw new Error('Use a local workspace path without traversal');
  }
  return path;
}

export function contains(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

// An empty directory cannot be probed without a write. Keep its conservative
// choice after the first child appears, so an outstanding claim still matches.
const unprobed = new Set<string>();

async function claimName(directory: string, name: string, info?: Stats): Promise<string> {
  const folded = name.normalize('NFD').toLowerCase();
  if (folded === name || unprobed.has(directory)) return folded;
  let probe = name;
  if (!info) {
    for await (const entry of await opendir(directory)) {
      if (!/\p{Cased}/u.test(entry.name)) continue;
      probe = entry.name;
      info = await lstat(join(directory, probe));
      break;
    }
    if (!info) {
      unprobed.add(directory);
      return folded;
    }
  }
  const variant = probe.replace(/\p{Cased}/u, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
  try {
    const other = await lstat(join(directory, variant));
    return info.dev === other.dev && info.ino === other.ino ? folded : name;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return name;
    throw error;
  }
}

/** A reservation key, not a path to use for I/O. Missing descendants inherit the volume's case rules. */
export async function canonical(root: string, path: string): Promise<string> {
  const base = resolve(root);
  const target = resolve(base, localPath(path));
  const project = await realpath(base);
  const prefix = contains(base, target) ? base : project;
  if (!contains(prefix, target)) throw new Error('Outside worker workspace');
  let current = project;
  let key = project;
  if (!(await stat(project)).isDirectory()) throw new Error('Workspace is not a directory');
  const parts = target.slice(prefix.length).split(sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const next = join(current, parts[i]);
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const suffix = parts.slice(i).join(sep);
      return join(key, await claimName(current, suffix));
    }
    // realpath must succeed for a link, even when the requested leaf is new.
    if (info.isSymbolicLink()) {
      const destination = await realpath(next);
      if (!contains(project, destination)) throw new Error('Outside worker workspace');
      // Replay the real components: each component's lookup uses its own parent,
      // not necessarily the same case policy as the link's directory.
      const physical = relative(project, destination);
      parts.splice(0, i + 1, ...(physical ? physical.split(sep) : []));
      current = key = project;
      i = -1;
      continue;
    }
    if (!info.isDirectory()) {
      if (i + 1 < parts.length) throw new Error('A path ancestor is not a directory');
      if (info.nlink !== 1) throw new Error('Cannot reserve a file with hard links');
    }
    const name = parts[i];
    key = join(key, await claimName(current, name, info));
    current = next;
  }
  return key;
}

export function conflict(a: string[], b: string[]): boolean {
  return !a.length || !b.length || a.some(x => b.some(y => contains(x, y) || contains(y, x)));
}

type Reservation = { paths: string[]; start?: () => void };

export class Claims {
  // Active and waiting reservations keep their arrival order. A later grant can
  // never overlap an earlier waiter, so only earlier entries can block a start.
  private readonly queue = new Set<Reservation>();

  acquire(paths: string[], signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers<() => void>();
    const release = () => {
      if (this.queue.delete(entry)) this.advance();
    };
    const cancel = () => {
      release();
      reject(signal.reason);
    };
    const entry: Reservation = {
      paths: paths.slice(),
      start: () => {
        signal.removeEventListener('abort', cancel);
        // Another abort listener on this signal may already be advancing the queue.
        if (signal.aborted) {
          this.queue.delete(entry);
          reject(signal.reason);
          return;
        }
        entry.start = undefined;
        resolve(release);
      },
    };
    signal.addEventListener('abort', cancel, { once: true });
    this.queue.add(entry);
    this.advance();
    return promise;
  }

  private advance() {
    next: for (const entry of this.queue) {
      if (!entry.start) continue;
      for (const earlier of this.queue) {
        if (earlier === entry) break;
        if (conflict(earlier.paths, entry.paths)) continue next;
      }
      entry.start();
    }
  }
}
