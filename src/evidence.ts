import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

export const MAX_FILE_BYTES = 32 * 1024 * 1024;

export type EvidenceErrorCode = 'not-git' | 'submodule' | 'large-file' | 'unreadable';

export class EvidenceError extends Error {
  constructor(readonly code: EvidenceErrorCode, readonly detail?: string) {
    super(code);
    this.name = 'EvidenceError';
  }
}

export type EvidenceRecord = {
  by: string;
  command: string;
  exitCode: number;
  fingerprint: string;
  scope: 'main' | 'copy';
};

export async function repoRoot(cwd: string): Promise<string> {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  return realpath(root);
}

const runFile = promisify(execFile);

function git(cwd: string, args: string[]): Promise<string> {
  return runFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .then(({ stdout }) => stdout);
}

/**
 * Pure content fingerprint of the working tree (tracked + non-ignored untracked files).
 * Index state and HEAD commits are never read as content and never written to: staging or committing
 * does not change the hash, while content, mode, symlink target, additions, deletions and renames do.
 */
export async function computeWorkspaceFingerprint(cwd: string, maxFileBytes = MAX_FILE_BYTES): Promise<string> {
  let root: string;
  try {
    if ((await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() !== 'true') throw new EvidenceError('not-git');
    // Anchor every listing and read at the canonical repo root, not the worker's (possibly nested) cwd.
    root = await realpath((await git(cwd, ['rev-parse', '--show-toplevel'])).trim());
  } catch (error) {
    if (error instanceof EvidenceError) throw error;
    throw new EvidenceError('not-git');
  }
  let stage: string;
  let listed: string;
  try {
    [stage, listed] = await Promise.all([
      git(root, ['ls-files', '-s', '-z']),
      git(root, ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard']),
    ]);
  } catch {
    throw new EvidenceError('unreadable');
  }
  // Gitlink (160000) entries are submodules: their inner working tree is not hashed here, so fail closed.
  for (const row of stage.split('\0')) {
    if (row.startsWith('160000 ')) throw new EvidenceError('submodule');
  }

  const paths = [...new Set(listed.split('\0').filter(Boolean))].sort();
  const outer = createHash('sha256');
  for (const rel of paths) {
    const full = join(root, rel);
    let info;
    try {
      info = await lstat(full);
    } catch (error) {
      // A deleted path simply leaves the working tree set; omitting it keeps commit-after-delete hash-neutral.
      if (error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new EvidenceError('unreadable', rel);
    }
    let kind: 'F' | 'X' | 'L';
    let digest: string;
    if (info.isSymbolicLink()) {
      kind = 'L';
      try { digest = createHash('sha256').update(await readlink(full), 'utf8').digest('hex'); }
      catch { throw new EvidenceError('unreadable', rel); }
    } else if (info.isFile()) {
      if (info.size > maxFileBytes) throw new EvidenceError('large-file', rel);
      try {
        const content = await readFile(full);
        if (content.byteLength > maxFileBytes) throw new EvidenceError('large-file', rel);
        kind = (info.mode & 0o111) !== 0 ? 'X' : 'F';
        digest = createHash('sha256').update(content).digest('hex');
      } catch (error) {
        if (error instanceof EvidenceError) throw error;
        throw new EvidenceError('unreadable', rel);
      }
    } else {
      throw new EvidenceError('unreadable', rel);
    }
    outer.update(rel);
    outer.update('\0');
    outer.update(kind);
    outer.update('\0');
    outer.update(digest);
    outer.update('\0');
  }
  return outer.digest('hex');
}
