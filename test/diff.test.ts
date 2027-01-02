import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters as plain } from 'node:util';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import { DiffView, fileDiff, listChanges, listCopyChanges, openDiff, parsePatch, previewCopyConflicts } from '../src/diff.ts';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function temp() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'omp-diff-')));
  dirs.push(cwd);
  return cwd;
}
async function repo() {
  const cwd = await temp();
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=disabled-hooks', ...args,
  ], { cwd, encoding: 'utf8' });
  git('init', '-q');
  return { cwd, git, write: (file: string, body: string) => writeFile(join(cwd, file), body) };
}
async function snapshotDir(root: string) {
  const entries: [string, string][] = [];
  async function walk(dir: string, rel: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(full, key);
      else if (entry.isSymbolicLink()) entries.push([key, `link:${await readlink(full)}`]);
      else entries.push([key, (await readFile(full)).toString('base64')]);
    }
  }
  await walk(root, '');
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

test('hunks count each side independently, preserve gaps and do not count the newline marker', () => {
  const patch = ['diff --git a/a b/a', 'index 123..456', '--- a/a', '+++ b/a', '@@ -5,3 +5,4 @@',
    '  setup', '-old', '+new', '+extra', '  finish', '@@ -12 +13 @@', '-tail', '+last', '\\ No newline at end of file'].join('\n');
  expect(parsePatch(patch)).toEqual([
    { gap: 4, rows: [
      { mark: ' ', number: 5, text: ' setup' }, { mark: '-', number: 6, text: 'old' },
      { mark: '+', number: 6, text: 'new' }, { mark: '+', number: 7, text: 'extra' },
      { mark: ' ', number: 8, text: ' finish' },
    ] },
    { gap: 4, rows: [{ mark: '-', number: 12, text: 'tail' }, { mark: '+', number: 13, text: 'last' },
      { text: '\\ No newline at end of file' }] },
  ]);
  expect(parsePatch('@@ -0,0 +1 @@\n+first\n@@ -10 +9,0 @@\n-last')).toEqual([
    { gap: 0, rows: [{ mark: '+', number: 1, text: 'first' }] },
    { gap: 8, rows: [{ mark: '-', number: 10, text: 'last' }] },
  ]);
});

test('Git root, literal paths and staged/unstaged/untracked patches leave the index byte-identical', async () => {
  const { cwd, git, write } = await repo();
  const tracked = ':(glob)* ödeme\nnot';
  await write(tracked, 'base\n');
  await write('deleted', 'gone\n');
  await write('.gitignore', 'ignored\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('config', 'diff.external', 'external-diff-must-not-run');
  await mkdir(join(cwd, 'sub'));
  await write(tracked, 'staged\n');
  git('--literal-pathspecs', 'add', '--', tracked);
  await write(tracked, 'base\n');
  await rm(join(cwd, 'deleted'));
  await write('ignored', 'unseen');
  await write('- yeni\nşey', 'özel\n');
  await write('binary', '\0hidden bytes');
  await symlink('sub', join(cwd, 'link'));
  const index = join(cwd, '.git', 'index');
  const before = await readFile(index);
  const { root, files } = await listChanges(join(cwd, 'sub'));
  expect(root).toBe(cwd);
  expect(new Map(files.map(f => [f.path, f.status]))).toEqual(new Map([
    ['deleted', ' D'], [tracked, 'MM'], ['- yeni\nşey', '??'], ['binary', '??'], ['link', '??'],
  ]));
  const read = (name: string) => fileDiff(root, files.find(f => f.path === name)!);
  const sections = await read(tracked);
  expect(sections.map(s => s.label)).toEqual(['Staged', 'Unstaged']);
  expect(sections[0].patch).toContain('-base\n+staged');
  expect(sections[1].patch).toContain('-staged\n+base');
  expect((await read('deleted'))[0].patch).toContain('-gone');
  expect((await read('- yeni\nşey'))[0]).toMatchObject({ label: 'Untracked', patch: expect.stringContaining('+özel') });
  expect((await read('link'))[0].patch).toContain('+sub');
  const binary = (await read('binary'))[0].patch;
  expect(binary).toContain('İkili dosya');
  expect(binary).not.toContain('hidden bytes');
  expect(await readFile(index)).toEqual(before);
});

test('a replaced untracked directory cannot redirect a local diff outside the repository', async () => {
  const { cwd, write } = await repo();
  const outside = await temp();
  await mkdir(join(cwd, 'work'));
  await write('work/file', 'inside');
  const { root, files } = await listChanges(cwd);
  await writeFile(join(outside, 'file'), 'outside');
  await rm(join(cwd, 'work'), { recursive: true });
  await symlink(outside, join(cwd, 'work'));
  // The path disappeared from Git's refreshed list, so no patch is read.
  expect(await fileDiff(root, files[0])).toEqual([]);
});

test('opening a listed file follows unstaged, staged and mixed changes made after listing', async () => {
  const { cwd, git, write } = await repo();
  await write('file', 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  await write('file', 'staged\n');
  const listed = (await listChanges(cwd)).files[0];
  git('add', 'file');
  const staged = await fileDiff(cwd, listed);
  expect(staged.map(section => section.label)).toEqual(['Staged']);
  expect(staged[0].patch).toContain('+staged');
  const listedAgain = (await listChanges(cwd)).files[0];
  await write('file', 'unstaged\n');
  const mixed = await fileDiff(cwd, listedAgain);
  expect(mixed.map(section => section.label)).toEqual(['Staged', 'Unstaged']);
  expect(mixed[1].patch).toContain('-staged\n+unstaged');
  await write('new', 'added later\n');
  const fresh = (await listChanges(cwd)).files.find(file => file.path === 'new')!;
  git('add', 'new');
  expect((await fileDiff(cwd, fresh))[0].label).toBe('Staged');
});

test('literal pathspec does not include children after a staged file-to-directory transition', async () => {
  const { cwd, git, write } = await repo();
  const parent = ':(glob)*[a]';
  await write(parent, 'old file\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  await rm(join(cwd, parent));
  await mkdir(join(cwd, parent));
  await write(`${parent}/new`, 'nested content\n');
  git('add', '-A');
  const { files } = await listChanges(cwd);
  const [removed] = await fileDiff(cwd, files.find(file => file.path === parent)!);
  expect(removed.patch).toContain('-old file');
  expect(removed.patch).not.toContain('nested content');
  const [added] = await fileDiff(cwd, files.find(file => file.path === `${parent}/new`)!);
  expect(added.patch).toContain('+nested content');
});

test('symlink conversion starts a fresh hunk instead of counting diff headers as source', async () => {
  const { cwd, git, write } = await repo();
  await write('item', 'plain text\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  await rm(join(cwd, 'item'));
  await symlink('target', join(cwd, 'item'));
  git('add', 'item');
  const { files } = await listChanges(cwd);
  const [section] = await fileDiff(cwd, files[0]);
  const rows = parsePatch(section.patch).flatMap(part => 'rows' in part ? part.rows.filter(row => 'mark' in row) : []);
  expect(rows).toEqual([
    { mark: '-', number: 1, text: 'plain text' }, { mark: '+', number: 1, text: 'target' },
  ]);
});

test('unborn Git branch works and the user sees a useful message outside Git', async () => {
  const { cwd, git, write } = await repo();
  expect((await listChanges(cwd)).files).toEqual([]);
  await write('name*[1]', 'first\n');
  git('add', '.');
  const { files } = await listChanges(cwd);
  expect(files).toEqual([{ path: 'name*[1]', status: 'A ' }]);
  expect((await fileDiff(cwd, files[0]))[0].patch).toContain('+first');
  let message = '';
  await openDiff({ mode: 'tui', cwd: await temp(), ui: { notify: (text: string) => { message = text; } } } as unknown as Parameters<typeof openDiff>[0]);
  expect(message).toMatch(/Git.*(depo|dizin)/i);
});

test('English Git errors and file labels preserve the original path and contents', async () => {
  let message = '';
  const ctx = { mode: 'tui', cwd: await temp(), ui: { notify: (text: string) => { message = text; } } } as unknown as Parameters<typeof openDiff>[0];
  await openDiff(ctx, 'en');
  expect(message).toContain('not a Git repository');
  const { cwd, write } = await repo();
  await write('örnek', 'Boş dosya\n');
  const { files } = await listChanges(cwd);
  const ready = Promise.withResolvers<void>();
  const view = new DiffView(cwd, files, () => 10, () => ready.resolve(), () => {}, 'en');
  const screen = () => plain(view.render(44).join('\n'));
  expect(screen()).toContain('Changes · 1 file\n');
  expect(screen()).toContain('örnek  · Untracked');
  view.handleInput('\r');
  await ready.promise;
  expect(screen()).toContain('+ Boş dosya');
  expect(screen()).toContain('Esc back');
});

test('diff navigation pages between files and back without emitting user control bytes', async () => {
  const { cwd, write } = await repo();
  await write('a\n\x1b[2J', 'ilk\x1b]0;bad\x07\u202e\n');
  await write('b', 'ikinci\n');
  const { files } = await listChanges(cwd);
  let closed = false;
  let ready = Promise.withResolvers<void>();
  const view = new DiffView(cwd, files, () => 12, () => ready.resolve(), () => { closed = true; });
  const screen = () => {
    const rows = view.render(44);
    for (const row of rows) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(44);
      expect(row.replace(/\x1b\[[\d;]*m/g, '')).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202e]/);
    }
    return plain(rows.join('\n'));
  };
  expect(screen()).toContain('a\\n');
  view.handleInput('\r');
  await ready.promise;
  expect(screen()).toMatch(/1\s+\+ ilk/);
  ready = Promise.withResolvers<void>();
  view.handleInput('\x1b[C');
  await ready.promise;
  expect(screen()).toContain('ikinci');
  view.handleInput('\x1b');
  expect(screen()).toContain('a\\n');
  expect(closed).toBe(false);
  view.handleInput('\x1b');
  expect(closed).toBe(true);
});

async function worktreeFixture() {
  const main = await repo();
  await main.write('base.txt', 'base\n');
  await main.write('shared.txt', 'line 1\n');
  await main.write('main-commit.txt', 'v1\n');
  await main.write('copy-commit.txt', 'v1\n');
  main.git('add', '.');
  main.git('commit', '-qm', 'init');
  const copyCwd = join(await temp(), 'copy-wt');
  main.git('worktree', 'add', '-q', '-b', 'worker-copy', copyCwd, 'HEAD');
  const copyGit = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=disabled-hooks', ...args,
  ], { cwd: copyCwd, encoding: 'utf8' });
  const copyWrite = (file: string, body: string) => writeFile(join(copyCwd, file), body);
  return { main, copyCwd, copyGit, copyWrite };
}

test('previewCopyConflicts and listCopyChanges detect clean copies, committed-only patches, and leave indexes byte-identical', async () => {
  const { main, copyCwd, copyGit, copyWrite } = await worktreeFixture();
  await main.write('main-only.txt', 'main commit\n');
  main.git('add', 'main-only.txt');
  main.git('commit', '-qm', 'main commit');
  await main.write('main-dirty.txt', 'main dirty\n');

  await copyWrite('copy-committed.txt', 'from copy commit\n');
  copyGit('add', 'copy-committed.txt');
  copyGit('commit', '-qm', 'copy commit');
  await copyWrite('copy-dirty.txt', 'from copy dirty\n');

  const mainIndex = join(main.cwd, '.git', 'index');
  const copyIndex = copyGit('rev-parse', '--path-format=absolute', '--git-path', 'index').trim();
  const mainObjects = main.git('rev-parse', '--path-format=absolute', '--git-path', 'objects').trim();
  const copyObjects = copyGit('rev-parse', '--path-format=absolute', '--git-path', 'objects').trim();
  const mainBefore = await readFile(mainIndex);
  const copyBefore = await readFile(copyIndex);
  const mainObjectsBefore = await snapshotDir(mainObjects);
  const copyObjectsBefore = await snapshotDir(copyObjects);

  const preview = await previewCopyConflicts(main.cwd, copyCwd, 'en');
  expect(preview).toEqual({ status: 'clean', conflicts: [], committedCount: 1, dirtyCount: 1 });
  expect(await readFile(mainIndex)).toEqual(mainBefore);
  expect(await readFile(copyIndex)).toEqual(copyBefore);
  expect(await snapshotDir(mainObjects)).toEqual(mainObjectsBefore);
  expect(await snapshotDir(copyObjects)).toEqual(copyObjectsBefore);

  const changes = await listCopyChanges(copyCwd, main.cwd, 'en');
  expect(changes.committedBase).toMatch(/^[0-9a-f]{40,64}$/);
  expect(changes.files.map(f => f.path).sort()).toEqual(['copy-committed.txt', 'copy-dirty.txt']);

  // Committed-only file still emits a Committed patch even though working tree is clean for it.
  const committedOnly = changes.files.find(f => f.path === 'copy-committed.txt')!;
  const committedSections = await fileDiff(changes.root, committedOnly, 'en', changes.committedBase);
  expect(committedSections.map(s => s.label)).toEqual(['Committed']);
  expect(committedSections[0].patch).toContain('+from copy commit');

  // When a committed file is also modified in the working tree, listCopyChanges deduplicates it
  // and fileDiff emits both Committed and Unstaged sections.
  await copyWrite('copy-committed.txt', 'from copy commit\nplus unstaged\n');
  const both = await listCopyChanges(copyCwd, main.cwd, 'en');
  expect(both.files.filter(f => f.path === 'copy-committed.txt')).toHaveLength(1);
  const bothSections = await fileDiff(both.root, both.files.find(f => f.path === 'copy-committed.txt')!, 'en', both.committedBase);
  expect(bothSections.map(s => s.label)).toEqual(['Committed', 'Unstaged']);
  expect(bothSections[0].patch).toContain('+from copy commit');
  expect(bothSections[1].patch).toContain('+plus unstaged');
});

test('previewCopyConflicts isolates merge-tree object writes and never runs configured merge drivers', async () => {
  const main = await repo();
  await main.write('conflict.txt', 'base\n');
  main.git('add', '.');
  main.git('commit', '-qm', 'base');
  const copyCwd = join(await temp(), 'copy-wt');
  main.git('worktree', 'add', '-q', '-b', 'worker-copy', copyCwd, 'HEAD');
  const copyGit = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=disabled-hooks', ...args,
  ], { cwd: copyCwd, encoding: 'utf8' });

  await main.write('conflict.txt', 'main\n');
  await main.write('.gitattributes', 'conflict.txt merge=pwn\n');
  main.git('add', 'conflict.txt', '.gitattributes');
  main.git('commit', '-qm', 'main conflict');
  await writeFile(join(copyCwd, 'conflict.txt'), 'copy\n');
  await writeFile(join(copyCwd, '.gitattributes'), 'conflict.txt merge=pwn\n');
  copyGit('add', 'conflict.txt', '.gitattributes');
  copyGit('commit', '-qm', 'copy conflict');

  const marker = join(await temp(), 'driver-ran');
  main.git('config', 'merge.pwn.name', 'Pwn');
  main.git('config', 'merge.pwn.driver', `sh -c 'touch ${marker}; exit 1'`);

  const mainObjects = main.git('rev-parse', '--path-format=absolute', '--git-path', 'objects').trim();
  const copyObjects = copyGit('rev-parse', '--path-format=absolute', '--git-path', 'objects').trim();
  const mainIndex = join(main.cwd, '.git', 'index');
  const copyIndex = copyGit('rev-parse', '--path-format=absolute', '--git-path', 'index').trim();

  // Control: unisolated merge-tree would execute the configured driver (and write into the object store).
  const controlObjects = await temp();
  try {
    execFileSync('git', ['merge-tree', '--write-tree', '--name-only', '-z', main.git('rev-parse', 'HEAD').trim(), copyGit('rev-parse', 'HEAD').trim()], {
      cwd: copyCwd,
      env: { ...process.env, GIT_OBJECT_DIRECTORY: controlObjects, GIT_ALTERNATE_OBJECT_DIRECTORIES: mainObjects },
    });
  } catch {}
  expect(existsSync(marker)).toBe(true);
  await rm(marker, { force: true });

  const mainObjectsBefore = await snapshotDir(mainObjects);
  const copyObjectsBefore = await snapshotDir(copyObjects);
  const indexBefore = [(await readFile(mainIndex)).toString('base64'), (await readFile(copyIndex)).toString('base64')];

  const preview = await previewCopyConflicts(main.cwd, copyCwd, 'en');
  expect(preview.status).toBe('conflict');
  expect(preview.conflicts).toEqual(['conflict.txt']);
  expect(existsSync(marker)).toBe(false);
  expect(await snapshotDir(mainObjects)).toEqual(mainObjectsBefore);
  expect(await snapshotDir(copyObjects)).toEqual(copyObjectsBefore);
  expect([(await readFile(mainIndex)).toString('base64'), (await readFile(copyIndex)).toString('base64')]).toEqual(indexBefore);
});

test('previewCopyConflicts detects all four conflict sources (dirty overlap, merge-tree, committed-vs-dirty) read-only', async () => {
  const { main, copyCwd, copyGit, copyWrite } = await worktreeFixture();
  // (b) Commit-vs-commit conflict on shared.txt + (d) main commits main-commit.txt while copy dirties it.
  await main.write('shared.txt', 'main version\n');
  await main.write('main-commit.txt', 'main committed change\n');
  main.git('add', 'shared.txt', 'main-commit.txt');
  main.git('commit', '-qm', 'main edits');

  // (b) Copy commits conflicting shared.txt + (c) copy commits copy-commit.txt while main dirties it.
  await copyWrite('shared.txt', 'copy version\n');
  await copyWrite('copy-commit.txt', 'copy committed change\n');
  copyGit('add', 'shared.txt', 'copy-commit.txt');
  copyGit('commit', '-qm', 'copy edits');

  // (a) Both dirty base.txt; (c) main dirties copy-commit.txt; (d) copy dirties main-commit.txt.
  await main.write('base.txt', 'main dirty base\n');
  await main.write('copy-commit.txt', 'main dirty on copy-committed file\n');
  await copyWrite('base.txt', 'copy dirty base\n');
  await copyWrite('main-commit.txt', 'copy dirty on main-committed file\n');

  const mainIndex = join(main.cwd, '.git', 'index');
  const copyIndex = copyGit('rev-parse', '--path-format=absolute', '--git-path', 'index').trim();
  const mainBefore = await readFile(mainIndex);
  const copyBefore = await readFile(copyIndex);

  const preview = await previewCopyConflicts(main.cwd, copyCwd, 'en');
  expect(preview.status).toBe('conflict');
  expect(preview.committedCount).toBe(1);
  expect(preview.dirtyCount).toBe(2);
  expect(preview.conflicts).toEqual(['base.txt', 'copy-commit.txt', 'main-commit.txt', 'shared.txt']);
  expect(await readFile(mainIndex)).toEqual(mainBefore);
  expect(await readFile(copyIndex)).toEqual(copyBefore);
});

test('previewCopyConflicts treats identical seeded dirty bytes, mutual deletions, and identical committed blobs as clean', async () => {
  const { main, copyCwd, copyGit, copyWrite } = await worktreeFixture();

  // (a) Main has a dirty file and the copy has identical bytes (as seeded by workingCopy) -> clean.
  await main.write('base.txt', 'seeded dirty bytes\n');
  await copyWrite('base.txt', 'seeded dirty bytes\n');
  // Mutual deletion on both sides -> clean.
  await rm(join(main.cwd, 'shared.txt'));
  await rm(join(copyCwd, 'shared.txt'));
  expect(await previewCopyConflicts(main.cwd, copyCwd, 'en')).toEqual({
    status: 'clean', conflicts: [], committedCount: 0, dirtyCount: 2,
  });

  // (c) Copy commits the seeded file unchanged while main still has the same dirty bytes -> clean.
  copyGit('add', 'base.txt');
  copyGit('commit', '-qm', 'commit seeded file unchanged');
  expect(await previewCopyConflicts(main.cwd, copyCwd, 'en')).toEqual({
    status: 'clean', conflicts: [], committedCount: 1, dirtyCount: 1,
  });

  // Once the copy edits that file differently -> conflict.
  await copyWrite('base.txt', 'diverged in copy\n');
  const diverged = await previewCopyConflicts(main.cwd, copyCwd, 'en');
  expect(diverged.status).toBe('conflict');
  expect(diverged.conflicts).toEqual(['base.txt']);

  // Deleting on only one side (restoring main's shared.txt while copy keeps it deleted) -> conflict.
  await main.write('shared.txt', 'restored on main\n');
  const oneSideDeleted = await previewCopyConflicts(main.cwd, copyCwd, 'en');
  expect(oneSideDeleted.status).toBe('conflict');
  expect(oneSideDeleted.conflicts).toEqual(['base.txt', 'shared.txt']);
});

test('previewCopyConflicts degrades cleanly to unavailable for non-git, missing, unborn and unrelated repos', async () => {
  const { main } = await worktreeFixture();
  const plainDir = await temp();
  const missingDir = join(plainDir, 'removed-copy');
  const unborn = await repo();
  const unrelated = await repo();
  await unrelated.write('other.txt', 'hi\n');
  unrelated.git('add', '.');
  unrelated.git('commit', '-qm', 'unrelated');

  for (const target of [plainDir, missingDir, unborn.cwd, unrelated.cwd]) {
    const res = await previewCopyConflicts(main.cwd, target, 'en');
    expect(res.status).toBe('unavailable');
    expect(res.conflicts).toEqual([]);
    expect(res.reason).toBeTruthy();
  }
});

test('DiffView and openDiff render copy target label, conflict preview banner, and committed patches in TR and EN', async () => {
  const { main, copyCwd, copyGit, copyWrite } = await worktreeFixture();
  await copyWrite('only-committed.txt', 'hello copy\n');
  copyGit('add', 'only-committed.txt');
  copyGit('commit', '-qm', 'copy commit');

  const changes = await listCopyChanges(copyCwd, main.cwd, 'en');
  const cleanPreview = await previewCopyConflicts(main.cwd, copyCwd, 'en');
  let ready = Promise.withResolvers<void>();
  const view = new DiffView(changes.root, changes.files, () => 12, () => ready.resolve(), () => {}, 'en', {
    committedBase: changes.committedBase, label: '@dev', preview: cleanPreview,
  });
  const enList = plain(view.render(80).join('\n'));
  expect(enList).toContain('@dev · Changes · 1 file');
  expect(enList).toContain('@dev copy · Read-only');
  expect(enList).toContain('Merge preview: clean · 1 commit ahead');
  expect(enList).toContain('only-committed.txt  · Committed');

  view.handleInput('\r');
  await ready.promise;
  const enDetail = plain(view.render(80).join('\n'));
  expect(enDetail).toContain('Committed');
  expect(enDetail).toContain('+ hello copy');

  const conflictView = new DiffView(changes.root, changes.files, () => 12, () => {}, () => {}, 'tr', {
    committedBase: changes.committedBase,
    label: '@dev',
    preview: { status: 'conflict', conflicts: ['shared.txt'], committedCount: 2, dirtyCount: 1 },
  });
  const trLines = conflictView.render(90);
  expect(trLines).toHaveLength(12);
  const trScreen = plain(trLines.join('\n'));
  expect(trScreen).toContain('@dev · Değişiklikler · 1 dosya');
  expect(trScreen).toContain('Birleştirme önizlemesi: 1 çakışma · 2 commit önde · 1 işlenmemiş: shared.txt');
  expect(trScreen).toContain('only-committed.txt  · İşlenmiş');

  // openDiff opens the custom overlay for committed-only copy changes.
  let opened = false;
  const ctx = {
    mode: 'tui',
    cwd: main.cwd,
    ui: {
      notify() {},
      async custom(factory: (ui: { size(): { rows: number }; requestRender(): void }, t: unknown, k: unknown, done: () => void) => DiffView) {
        const instance = factory({ size: () => ({ rows: 12 }), requestRender() {} }, {}, {}, () => {});
        expect(plain(instance.render(80).join('\n'))).toContain('@dev');
        opened = true;
      },
    },
  } as unknown as Parameters<typeof openDiff>[0];
  await openDiff(ctx, 'en', { label: '@dev', cwd: copyCwd, mainCwd: main.cwd, preview: cleanPreview });
  expect(opened).toBe(true);
});
