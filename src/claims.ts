import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

export function localPath(path: string): string {
  if (!path.trim() || /^[~@]/.test(path) || /[\x00-\x1f\\:]/.test(path) || path.startsWith('//') || path.split('/').includes('..')) {
    throw new Error('Use a local workspace path without traversal');
  }
  return path;
}

export function contains(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

// Probe an existing name rather than assuming every volume uses the OS default.
async function caseInsensitive(path: string): Promise<boolean> {
  for (let p = path; p !== dirname(p); p = dirname(p)) {
    const name = basename(p);
    const variant = name.replace(/[a-z]/i, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
    if (variant === name) continue;
    try {
      const a = await lstat(p);
      const b = await lstat(join(dirname(p), variant));
      return a.dev === b.dev && a.ino === b.ino;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
}

/** A reservation key, not a path to use for I/O. Missing descendants inherit the volume's case rules. */
export async function canonical(root: string, path: string): Promise<string> {
  const base = resolve(root);
  const target = resolve(base, localPath(path));
  const project = await realpath(base);
  const prefix = contains(base, target) ? base : project;
  if (!contains(prefix, target)) throw new Error('Outside worker workspace');
  let current = project;
  let parent = project;
  if (!(await stat(project)).isDirectory()) throw new Error('Workspace is not a directory');
  const parts = target.slice(prefix.length).split(sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const next = join(current, parts[i]);
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      current = join(current, ...parts.slice(i));
      break;
    }
    // realpath must succeed for a link, even when the requested leaf is new.
    if (info.isSymbolicLink()) {
      current = await realpath(next);
      if (!contains(project, current)) throw new Error('Outside worker workspace');
      info = await stat(current);
    } else {
      current = next;
    }
    if (info.isDirectory()) parent = current;
    else if (i + 1 < parts.length) throw new Error('A path ancestor is not a directory');
  }
  return await caseInsensitive(parent) ? current.normalize('NFD').toLowerCase() : current;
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
