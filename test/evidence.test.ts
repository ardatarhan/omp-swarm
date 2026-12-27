import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeWorkspaceFingerprint, EvidenceError } from '../src/evidence.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tempDir(name = 'evidence-repo') {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
}

function initRepo() {
  const dir = tempDir();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'one\n');
  writeFileSync(join(dir, 'tracked.ts'), 'tracked\n');
  writeFileSync(join(dir, '.gitignore'), 'ignored.log\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

test('content fingerprint covers tracked and non-ignored untracked files, modes and symlinks, ignoring gitignore and staging', async () => {
  const dir = initRepo();
  writeFileSync(join(dir, 'staged.txt'), 'stage me');
  writeFileSync(join(dir, 'untracked.txt'), 'untracked');
  writeFileSync(join(dir, 'ignored.log'), 'ignored v1');
  const base = await computeWorkspaceFingerprint(dir);
  git(dir, 'add', 'staged.txt');
  expect(await computeWorkspaceFingerprint(dir)).toBe(base);
  writeFileSync(join(dir, 'ignored.log'), 'ignored v2');
  expect(await computeWorkspaceFingerprint(dir)).toBe(base);

  // Commit alone must not change the fingerprint.
  git(dir, 'commit', '-qam', 'add staged');
  expect(await computeWorkspaceFingerprint(dir)).toBe(base);

  writeFileSync(join(dir, 'untracked.txt'), 'changed content');
  expect(await computeWorkspaceFingerprint(dir)).not.toBe(base);

  const modeDir = initRepo();
  writeFileSync(join(modeDir, 'script.sh'), '#!/bin/sh\n');
  const modeBase = await computeWorkspaceFingerprint(modeDir);
  chmodSync(join(modeDir, 'script.sh'), 0o755);
  expect(await computeWorkspaceFingerprint(modeDir)).not.toBe(modeBase);

  symlinkSync('tracked.ts', join(modeDir, 'link'));
  const linked = await computeWorkspaceFingerprint(modeDir);
  unlinkSync(join(modeDir, 'link'));
  symlinkSync('src/a.ts', join(modeDir, 'link'));
  expect(await computeWorkspaceFingerprint(modeDir)).not.toBe(linked);
});

test('addition, deletion and rename each change the fingerprint', async () => {
  const dir = initRepo();
  const base = await computeWorkspaceFingerprint(dir);
  writeFileSync(join(dir, 'new.txt'), 'new');
  const added = await computeWorkspaceFingerprint(dir);
  expect(added).not.toBe(base);
  rmSync(join(dir, 'new.txt'));
  expect(await computeWorkspaceFingerprint(dir)).toBe(base);
  unlinkSync(join(dir, 'tracked.ts'));
  expect(await computeWorkspaceFingerprint(dir)).not.toBe(base);

  const renameDir = initRepo();
  const before = await computeWorkspaceFingerprint(renameDir);
  renameSync(join(renameDir, 'tracked.ts'), join(renameDir, 'renamed.ts'));
  expect(await computeWorkspaceFingerprint(renameDir)).not.toBe(before);
});

test('unborn HEAD repos are fingerprinted from the working tree and survive the first commit unchanged', async () => {
  const dir = tempDir('evidence-unborn');
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'first.txt'), 'initial\n');
  const unborn = await computeWorkspaceFingerprint(dir);
  git(dir, 'add', 'first.txt');
  expect(await computeWorkspaceFingerprint(dir)).toBe(unborn);
});

test('fingerprinting from a subdirectory matches the repository root and notices sibling/root changes', async () => {
  const dir = initRepo();
  mkdirSync(join(dir, 'sub', 'deep'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'name ü.ts'), 'uni\n');
  git(dir, 'add', 'sub');
  git(dir, 'commit', '-qm', 'add sub');
  writeFileSync(join(dir, 'outside.txt'), 'v1');
  const fromRoot = await computeWorkspaceFingerprint(dir);
  const fromSub = await computeWorkspaceFingerprint(join(dir, 'sub', 'deep'));
  expect(fromSub).toBe(fromRoot);
  writeFileSync(join(dir, 'outside.txt'), 'v2');
  expect(await computeWorkspaceFingerprint(join(dir, 'sub', 'deep'))).not.toBe(fromSub);
});

test('non-git directories, submodule repos and oversized files fail closed instead of reporting green', async () => {
  const plain = tempDir('evidence-nongit');
  writeFileSync(join(plain, 'a.txt'), 'x');
  await expect(computeWorkspaceFingerprint(plain)).rejects.toBeInstanceOf(EvidenceError);
  await expect(computeWorkspaceFingerprint(plain)).rejects.toMatchObject({ code: 'not-git' });

  const big = initRepo();
  writeFileSync(join(big, 'big.bin'), '01234567890123456789');
  await expect(computeWorkspaceFingerprint(big, 10)).rejects.toMatchObject({ code: 'large-file' });

  const child = initRepo();
  const parent = initRepo();
  git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child, 'sub');
  await expect(computeWorkspaceFingerprint(parent)).rejects.toMatchObject({ code: 'submodule' });
});
