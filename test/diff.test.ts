import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters as plain } from 'node:util';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import { DiffView, fileDiff, listChanges, openDiff, parsePatch } from '../src/diff.ts';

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
