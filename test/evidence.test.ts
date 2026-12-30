import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeWorkspaceFingerprint, EvidenceError, runCheck } from '../src/evidence.ts';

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

test('runCheck captures exit code, combined cleaned output, truncation, timeout, abort, ENOENT and avoids shell expansion', async () => {
  const dir = tempDir('run-check');
  const ok = await runCheck(dir, [process.execPath, '-e', 'console.log("\\x1b[32mok\\x1b[0m\\x07"); console.error("warn\\r\\nline2");']);
  expect(ok.exitCode).toBe(0);
  expect(ok.timedOut).toBe(false);
  expect(ok.durationMs).toBeGreaterThanOrEqual(0);
  expect(ok.output).toBe('ok\nwarn\nline2\n');

  const fail = await runCheck(dir, [process.execPath, '-e', 'console.log("step"); console.error("boom"); process.exit(3);']);
  expect(fail.exitCode).toBe(3);
  expect(fail.timedOut).toBe(false);
  expect(fail.output).toContain('step');
  expect(fail.output).toContain('boom');

  // shell: false must pass metacharacters literally rather than interpreting them.
  const literal = await runCheck(dir, [process.execPath, '-e', 'console.log(process.argv[1])', '$HOME; echo pwn']);
  expect(literal.exitCode).toBe(0);
  expect(literal.output.trim()).toBe('$HOME; echo pwn');

  // Output exceeding 4000 characters is capped to the tail with an ellipsis prefix, stripping split surrogates.
  const long = await runCheck(dir, [process.execPath, '-e', 'process.stdout.write("A".repeat(4500) + "TAIL")']);
  expect(long.exitCode).toBe(0);
  expect(long.output.startsWith('…\n')).toBe(true);
  expect(long.output.length).toBeLessThanOrEqual(4000);
  expect(long.output.endsWith('TAIL')).toBe(true);

  const surrogate = await runCheck(dir, [process.execPath, '-e', 'process.stdout.write("a" + "\\u{1f600}".repeat(2100))']);
  expect(surrogate.exitCode).toBe(0);
  expect(surrogate.output.startsWith('…\n')).toBe(true);
  expect(surrogate.output.slice(2)).not.toMatch(/^[\udc00-\udfff]/);

  // maxBuffer overflow rejects rather than being misclassified as timeout 124.
  await expect(runCheck(dir, [process.execPath, '-e', 'process.stdout.write("x".repeat(2000))'], { maxOutputBytes: 200 }))
    .rejects.toThrow(/maxBuffer/i);

  const timed = await runCheck(dir, [process.execPath, '-e', 'console.log("slow"); setTimeout(() => {}, 10_000);'], { timeoutMs: 80 });
  expect(timed.exitCode).toBe(124);
  expect(timed.timedOut).toBe(true);

  const ac = new AbortController();
  setTimeout(() => ac.abort(new DOMException('cancelled', 'AbortError')), 40);
  await expect(runCheck(dir, [process.execPath, '-e', 'setTimeout(() => {}, 10_000);'], { signal: ac.signal }))
    .rejects.toThrow();

  await expect(runCheck(dir, ['no-such-swarm-check-bin-9999'])).rejects.toThrow(/no-such-swarm-check-bin-9999/);
});
