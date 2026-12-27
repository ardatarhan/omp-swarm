import { lstat, realpath, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

export function localPath(path: string): string {
  if (!path.trim() || /^[~@]/.test(path) || /[\x00-\x1f\\:]/.test(path) || path.startsWith('//') || path.split('/').includes('..')) {
    throw new Error('Use a local workspace path without traversal');
  }
  return path;
}

export function contains(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** A reservation key, not a path to use for I/O. */
export async function canonical(root: string, path: string): Promise<string> {
  const base = resolve(root);
  const target = resolve(base, localPath(path));
  const project = await realpath(base);
  const prefix = contains(base, target) ? base : project;
  if (!contains(prefix, target)) throw new Error('Outside worker workspace');
  let current = project;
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
    if (!info.isDirectory()) {
      if (i + 1 < parts.length) throw new Error('A path ancestor is not a directory');
      if (info.nlink !== 1) throw new Error('Cannot reserve a file with hard links');
    }
  }
  // A directory can be missing at grant time and populated by the next lookup.
  // Fold the complete key identically in both cases, even on case-sensitive
  // volumes. The upper-case pass also expands multi-letter folds such as ß.
  return current.normalize('NFD').toLowerCase().toUpperCase().toLowerCase();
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
