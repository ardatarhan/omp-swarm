import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { lstat, mkdtemp, open, readlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { truncate, visibleWidth, wrapChars } from '@oh-my-pi/pi-tui/text/width';
import { clamp, clean, keyPress, movement, paint } from './agent-detail.ts';
import { t, type Language } from './language.ts';

const run = promisify(execFile);
const patchLimit = 512 * 1024;
const tooLarge = { tr: 'Değişiklik görüntüleme sınırını aşıyor.', en: 'The change exceeds the display limit.' };
type Change = { status: string; path: string; committed?: boolean; working?: boolean };
type Changes = { root: string; files: Change[]; committedBase?: string };
export type CopyConflictPreview = {
  status: 'clean' | 'conflict' | 'unavailable';
  conflicts: string[];
  committedCount: number;
  dirtyCount: number;
  reason?: string;
};
export type DiffTarget = {
  label: string;
  cwd: string;
  mainCwd?: string;
  preview?: CopyConflictPreview;
};
const categories = {
  tr: { Committed: 'İşlenmiş', Staged: 'Hazırlanmış', Unstaged: 'Hazırlanmamış', Untracked: 'İzlenmeyen' },
  en: { Committed: 'Committed', Staged: 'Staged', Unstaged: 'Unstaged', Untracked: 'Untracked' },
};
type Section = { label: keyof typeof categories.tr; patch: string };

function display(text: string) {
  return clean(text.replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t'));
}

function gitEnv() {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  return env;
}

type GitRawResult = { ok: true; code: 0; stdout: Buffer; stderr: Buffer }
  | { ok: false; code?: string | number; stdout: Buffer; stderr: Buffer; killed?: boolean };

async function gitRaw(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024, env?: NodeJS.ProcessEnv): Promise<GitRawResult> {
  try {
    const { stdout, stderr } = await run('git', [
      '--no-literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args,
    ], { cwd, env: { ...gitEnv(), ...env }, timeout: 5000, maxBuffer, encoding: 'buffer' });
    return { ok: true, code: 0, stdout, stderr };
  } catch (error) {
    const e = error as Error & { code?: string | number; stdout?: Buffer; stderr?: Buffer; killed?: boolean };
    return { ok: false, code: e.code, stdout: e.stdout ?? Buffer.alloc(0), stderr: e.stderr ?? Buffer.alloc(0), killed: e.killed };
  }
}

async function git(cwd: string, args: string[], lang: Language, maxBuffer = 4 * 1024 * 1024) {
  const result = await gitRaw(cwd, args, maxBuffer);
  if (result.ok) return result.stdout;
  if (result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error(tooLarge[lang]);
  if (result.killed) throw new Error(t(lang, 'Git zaman aşımına uğradı.', 'Git timed out.'));
  if (result.code === 'ENOENT') {
    throw new Error(existsSync(cwd)
      ? t(lang, 'Git kurulu değil.', 'Git is not installed.')
      : t(lang, 'Çalışma dizini bulunamadı.', 'Working directory does not exist.'));
  }
  const message = result.stderr.toString().trim();
  if (message.includes('not a git repository')) throw new Error(t(lang, 'Bu dizin bir Git deposu değil.', 'This directory is not a Git repository.'));
  throw new Error(message || t(lang, 'Git değişiklikleri okunamadı.', 'Could not read Git changes.'));
}

async function gitHead(cwd: string): Promise<{ root: string; head: string } | { error: string }> {
  if (!existsSync(cwd)) return { error: 'missing' };
  const top = await gitRaw(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) {
    const msg = top.stderr.toString().trim();
    return { error: msg.includes('not a git repository') ? 'not-git' : (msg || 'git-error') };
  }
  const root = new TextDecoder('utf-8', { fatal: true }).decode(top.stdout).replace(/\n$/, '');
  const rev = await gitRaw(root, ['rev-parse', '--verify', 'HEAD']);
  if (!rev.ok) return { error: 'unborn' };
  const head = rev.stdout.toString('utf8').trim();
  return head ? { root, head } : { error: 'unborn' };
}

async function worktreeBlob(root: string, path: string): Promise<string | undefined> {
  let stat;
  try { stat = await lstat(join(root, path)); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : undefined;
  }
  if (stat.isSymbolicLink()) return `symlink:${await readlink(join(root, path))}`;
  if (!stat.isFile()) return undefined;
  const res = await gitRaw(root, ['hash-object', '--no-filters', '--', path]);
  if (!res.ok) return undefined;
  const oid = res.stdout.toString('utf8').trim();
  return oid ? `file:${oid}` : undefined;
}

async function commitBlob(root: string, rev: string, path: string): Promise<string | undefined> {
  const res = await gitRaw(root, ['ls-tree', '-z', rev, '--', `:(literal)${path}`]);
  if (!res.ok) return undefined;
  const entry = new TextDecoder('utf-8', { fatal: true }).decode(res.stdout).split('\0')[0];
  if (!entry) return 'missing';
  const match = /^(\d{6}) blob ([0-9a-f]{40,64})\t/i.exec(entry);
  if (!match) return undefined;
  const [, mode, oid] = match;
  if (mode === '120000') {
    const target = await gitRaw(root, ['cat-file', 'blob', oid]);
    return target.ok ? `symlink:${target.stdout.toString('utf8')}` : undefined;
  }
  return `file:${oid}`;
}

function blobsEqual(a: string | undefined, b: string | undefined) {
  return a !== undefined && b !== undefined && a === b;
}

function parseMergeTreeConflicts(stdout: Buffer): string[] | undefined {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
  if (!text) return undefined;
  const parts = text.split('\0');
  if (!/^[0-9a-f]{40,64}$/i.test(parts[0] ?? '')) return undefined;
  const paths: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    if (!parts[i]) break;
    paths.push(parts[i]);
  }
  return paths;
}

export async function previewCopyConflicts(
  mainCwd: string, copyCwd: string, lang: Language = 'tr',
): Promise<CopyConflictPreview> {
  const unavailable = (reason: string, committedCount = 0, dirtyCount = 0): CopyConflictPreview => ({
    status: 'unavailable', conflicts: [], committedCount, dirtyCount, reason,
  });
  const [mainInfo, copyInfo] = await Promise.all([gitHead(mainCwd), gitHead(copyCwd)]);
  if ('error' in mainInfo || 'error' in copyInfo) {
    const code = 'error' in mainInfo ? mainInfo.error : ('error' in copyInfo ? copyInfo.error : 'git-error');
    if (code === 'missing') return unavailable(t(lang, 'Çalışma dizini bulunamadı.', 'Working directory does not exist.'));
    if (code === 'not-git') return unavailable(t(lang, 'Git deposu değil.', 'Not a Git repository.'));
    if (code === 'unborn') return unavailable(t(lang, 'HEAD kaydı yok (henüz commit yok).', 'No HEAD commit yet.'));
    return unavailable(t(lang, 'Git deposu okunamadı.', 'Could not read Git repository.'));
  }

  const baseRes = await gitRaw(copyInfo.root, ['merge-base', mainInfo.head, copyInfo.head]);
  if (!baseRes.ok) {
    return unavailable(t(lang, 'Kopya ve ana depo ortak Git geçmişini paylaşmıyor.', 'Copy and main repository do not share Git history.'));
  }
  const mergeBase = baseRes.stdout.toString('utf8').trim();
  if (!mergeBase) {
    return unavailable(t(lang, 'Ortak ata commit bulunamadı.', 'Could not determine merge base.'));
  }

  let committedCount = 0;
  try {
    const countText = (await git(copyInfo.root, ['rev-list', '--count', `${mainInfo.head}..${copyInfo.head}`], lang)).toString('utf8').trim();
    committedCount = Number.parseInt(countText, 10) || 0;
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : t(lang, 'Commit sayısı okunamadı.', 'Could not count commits.'));
  }

  let mainChanges: Changes, copyChanges: Changes;
  try {
    [mainChanges, copyChanges] = await Promise.all([listChanges(mainInfo.root, lang), listChanges(copyInfo.root, lang)]);
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : t(lang, 'Çalışma ağacı okunamadı.', 'Could not read working tree.'), committedCount);
  }

  const mainDirty = new Set(mainChanges.files.map(f => f.path));
  const copyDirty = new Set(copyChanges.files.map(f => f.path));
  const dirtyCount = copyDirty.size;
  const conflicts = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  // (a) Overlapping dirty paths between main and copy where working-tree contents differ.
  // Fresh copies seed main's dirty files with identical bytes, so identical contents are clean.
  const worktreeCache = new Map<string, Promise<string | undefined>>();
  const cachedWorktreeBlob = (root: string, path: string) => {
    const key = `${root}\0${path}`;
    let pending = worktreeCache.get(key);
    if (!pending) {
      pending = worktreeBlob(root, path);
      worktreeCache.set(key, pending);
    }
    return pending;
  };
  for (const path of copyDirty) {
    if (!mainDirty.has(path)) continue;
    const [mainBlob, copyBlob] = await Promise.all([
      cachedWorktreeBlob(mainInfo.root, path),
      cachedWorktreeBlob(copyInfo.root, path),
    ]);
    if (!blobsEqual(mainBlob, copyBlob)) conflicts.add(path);
  }

  // (b) Commit-vs-commit conflicts via read-only `git merge-tree --write-tree --name-only -z`.
  // Isolate object writes in a temporary object directory and neutralize configured merge drivers,
  // so the preview neither changes either repository's object DB nor runs arbitrary driver commands.
  let mergeTreeReason: string | undefined;
  if (committedCount > 0) {
    let objectDir: string | undefined;
    try {
      const [mainObjectsRes, copyObjectsRes, driversRes] = await Promise.all([
        gitRaw(mainInfo.root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
        gitRaw(copyInfo.root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
        gitRaw(copyInfo.root, ['config', '--name-only', '-z', '--get-regexp', '^merge\\..*\\.driver$']),
      ]);
      if (!mainObjectsRes.ok || !copyObjectsRes.ok || (!driversRes.ok && driversRes.code !== 1)) {
        mergeTreeReason = t(lang, 'Geçici nesne dizini hazırlanamadı.', 'Could not prepare temporary object directory.');
      } else {
        objectDir = await mkdtemp(join(tmpdir(), 'omp-swarm-objects-'));
        const mainObjects = mainObjectsRes.stdout.toString('utf8').trim();
        const copyObjects = copyObjectsRes.stdout.toString('utf8').trim();
        const alternates = mainObjects === copyObjects ? mainObjects : `${mainObjects}${delimiter}${copyObjects}`;
        const driverKeys = driversRes.ok
          ? driversRes.stdout.toString('utf8').split('\0').filter(Boolean)
          : [];
        const mt = await gitRaw(copyInfo.root, [
          ...driverKeys.flatMap(key => ['-c', `${key}=false`]),
          'merge-tree', '--write-tree', '--name-only', '-z', mainInfo.head, copyInfo.head,
        ], undefined, {
          GIT_OBJECT_DIRECTORY: objectDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates,
        });
        if (mt.ok) {
          // Exit 0 -> clean merge.
        } else if (mt.code === 1) {
          const parsed = parseMergeTreeConflicts(mt.stdout);
          if (parsed) {
            for (const path of parsed) conflicts.add(path);
          } else {
            mergeTreeReason = t(lang, 'git merge-tree çıktısı ayrıştırılamadı.', 'Could not parse git merge-tree output.');
          }
        } else {
          const stderr = mt.stderr.toString('utf8').trim();
          if (mt.code === 129 || /unknown option|usage: git merge-tree/i.test(stderr)) {
            mergeTreeReason = t(lang, 'Git sürümü merge-tree --write-tree desteklemiyor.', 'Git version does not support merge-tree --write-tree.');
          } else if (mainInfo.head !== mergeBase) {
            mergeTreeReason = stderr || t(lang, 'git merge-tree çalıştırılamadı.', 'git merge-tree failed.');
          }
        }
      }
    } catch (error) {
      mergeTreeReason = error instanceof Error ? error.message : t(lang, 'Geçici nesne dizini hazırlanamadı.', 'Could not prepare temporary object directory.');
    } finally {
      if (objectDir) await rm(objectDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // (c) Committed copy paths (mergeBase..copyHead) overlapping main dirty paths with differing content.
  if (committedCount > 0 && mainDirty.size > 0) {
    const committedCopy = await gitRaw(copyInfo.root, ['diff', '--name-only', '-z', '--no-renames', `${mergeBase}..${copyInfo.head}`]);
    if (committedCopy.ok) {
      for (const path of decoder.decode(committedCopy.stdout).split('\0')) {
        if (!path || !mainDirty.has(path)) continue;
        const [mainBlob, copyCommittedBlob] = await Promise.all([
          cachedWorktreeBlob(mainInfo.root, path),
          commitBlob(copyInfo.root, copyInfo.head, path),
        ]);
        if (!blobsEqual(mainBlob, copyCommittedBlob)) conflicts.add(path);
      }
    }
  }

  // (d) Committed main paths (mergeBase..mainHead) overlapping copy dirty paths with differing content.
  if (mainInfo.head !== mergeBase && copyDirty.size > 0) {
    const committedMain = await gitRaw(copyInfo.root, ['diff', '--name-only', '-z', '--no-renames', `${mergeBase}..${mainInfo.head}`]);
    if (committedMain.ok) {
      for (const path of decoder.decode(committedMain.stdout).split('\0')) {
        if (!path || !copyDirty.has(path)) continue;
        const [copyBlob, mainCommittedBlob] = await Promise.all([
          cachedWorktreeBlob(copyInfo.root, path),
          commitBlob(copyInfo.root, mainInfo.head, path),
        ]);
        if (!blobsEqual(copyBlob, mainCommittedBlob)) conflicts.add(path);
      }
    }
  }

  const sorted = [...conflicts].sort();
  if (sorted.length) {
    return { status: 'conflict', conflicts: sorted, committedCount, dirtyCount, ...(mergeTreeReason ? { reason: mergeTreeReason } : {}) };
  }
  if (mergeTreeReason && mainInfo.head !== mergeBase) {
    return unavailable(mergeTreeReason, committedCount, dirtyCount);
  }
  return { status: 'clean', conflicts: [], committedCount, dirtyCount };
}

export async function listChanges(cwd: string, lang: Language = 'tr'): Promise<Changes> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const root = decoder.decode(await git(cwd, ['rev-parse', '--show-toplevel'], lang)).replace(/\n$/, '');
  return { root, files: await changesAt(root, [], lang) };
}

export async function listCopyChanges(copyCwd: string, mainCwd: string, lang: Language = 'tr'): Promise<Changes> {
  const working = await listChanges(copyCwd, lang);
  const [mainInfo, copyInfo] = await Promise.all([gitHead(mainCwd), gitHead(working.root)]);
  if ('error' in mainInfo || 'error' in copyInfo) return working;
  const baseRes = await gitRaw(working.root, ['merge-base', mainInfo.head, copyInfo.head]);
  if (!baseRes.ok) return working;
  const mergeBase = baseRes.stdout.toString('utf8').trim();
  if (!mergeBase || mergeBase === copyInfo.head) return working;

  const diffRes = await gitRaw(working.root, ['diff', '--name-status', '-z', '--no-renames', `${mergeBase}..HEAD`]);
  if (!diffRes.ok) return working;
  const tokens = new TextDecoder('utf-8', { fatal: true }).decode(diffRes.stdout).split('\0');
  const files = working.files.map(file => ({ ...file }));
  const byPath = new Map<string, Change[]>();
  for (const file of files) {
    const list = byPath.get(file.path) ?? [];
    list.push(file);
    byPath.set(file.path, list);
  }
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const code = tokens[i];
    const path = tokens[i + 1];
    if (!code || !path) continue;
    const existing = byPath.get(path);
    if (existing) {
      for (const entry of existing) entry.committed = true;
    } else {
      files.push({ status: `${code[0]} `, path, committed: true, working: false });
    }
  }
  return { root: working.root, files, committedBase: mergeBase };
}

async function changesAt(root: string, paths: string[], lang: Language) {
  // No rename detection: exactly one literal path per NUL-delimited record.
  const status = await git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--ignore-submodules=dirty', '-uall', '--', ...paths], lang);
  const files: Change[] = [];
  for (const entry of new TextDecoder('utf-8', { fatal: true }).decode(status).split('\0')) {
    if (entry) files.push({ status: entry.slice(0, 2), path: entry.slice(3) });
  }
  return files;
}

// No temporary index, no /dev/null assumption and no dereferencing new links.
async function untracked(root: string, path: string, lang: Language) {
  const dir = await realpath(dirname(join(root, path)));
  const rel = relative(root, dir);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(t(lang, 'Dosya depo dışında.', 'File is outside the repository.'));
  const file = join(dir, basename(path));
  const stat = await lstat(file);
  if (stat.isSymbolicLink()) return `new file mode 120000\n@@ -0,0 +1 @@\n+${display(await readlink(file))}`;
  if (!stat.isFile()) throw new Error(t(lang, 'Normal dosya veya sembolik bağ değil.', 'Not a regular file or symbolic link.'));
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await fd.stat();
    if (!actual.isFile() || actual.ino !== stat.ino || actual.dev !== stat.dev) throw new Error(t(lang, 'Dosya değişti.', 'File changed.'));
    const buffer = Buffer.allocUnsafe(Math.min(actual.size, patchLimit));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const data = buffer.subarray(0, offset);
    if (data.includes(0)) return t(lang, 'İkili dosya', 'Binary file');
    if (actual.size > patchLimit) throw new Error(tooLarge[lang]);
    if (!offset) return t(lang, 'Boş dosya', 'Empty file');
    const text = data.toString('utf8');
    const rows = text.replace(/\n$/, '').split('\n');
    return `@@ -0,0 +1,${rows.length} @@\n+${rows.join('\n+')}` + (text.endsWith('\n') ? '' : '\n\\ No newline at end of file');
  } finally {
    await fd.close();
  }
}

export async function fileDiff(root: string, file: Change, lang: Language = 'tr', committedBase?: string): Promise<Section[]> {
  // A literal Git pathspec still matches an entire subtree. Exclude that
  // subtree so a file replaced by a directory keeps its own deletion patch.
  const paths = [`:(literal)${file.path}`, `:(exclude,literal)${file.path}/`];
  const sections: Section[] = [];
  const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=dirty', '--submodule=short'];
  if (committedBase) {
    const patch = (await git(root, [...flags, `${committedBase}..HEAD`, '--', ...paths], lang, patchLimit)).toString().replace(/\n$/, '');
    if (patch) sections.push({ label: 'Committed', patch });
  }
  const matches = (await changesAt(root, paths, lang)).filter(entry => entry.path === file.path);
  // `git rm --cached` can leave two entries at the same path (D and ??).
  const current = matches.find(entry => entry.status === file.status) ?? matches[0];
  if (!current) return sections;
  if (current.status === '??') {
    sections.push({ label: 'Untracked', patch: await untracked(root, file.path, lang) });
    return sections;
  }
  for (const [i, label] of (['Staged', 'Unstaged'] as const).entries()) {
    if (current.status[i] === ' ') continue;
    const args = [...flags, ...(i ? [] : ['--cached']), '--', ...paths];
    const patch = (await git(root, args, lang, patchLimit)).toString().replace(/\n$/, '');
    if (patch) sections.push({ label, patch });
  }
  return sections;
}

type CodeRow = { mark: '+' | '-' | ' '; number: number; text: string };
type Note = { text: string };
type Hunk = { gap: number; rows: (CodeRow | Note)[] };

export function parsePatch(patch: string) {
  const parts: (Hunk | Note)[] = [];
  let hunk: Hunk | undefined;
  let oldLine = 0, newLine = 1;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      hunk = undefined;
      newLine = 1;
      continue;
    }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      const start = Number(header[2]) + Number(header[3] === '0');
      hunk = { gap: Math.max(0, start - newLine), rows: [] };
      parts.push(hunk);
      newLine = start;
      continue;
    }
    if (line.startsWith('@@')) hunk = undefined;
    const mark = line[0];
    if (hunk && (mark === '+' || mark === '-' || mark === ' ')) {
      const number = mark === '-' ? oldLine++ : newLine++;
      if (mark === ' ') oldLine++;
      hunk.rows.push({ mark, number, text: clean(line.slice(1)) });
    } else if (hunk && line) hunk.rows.push({ text: clean(line) });
    else if (line && !/^(index |--- |\+\+\+ )/.test(line)) parts.push({ text: clean(line) });
  }
  return parts;
}

function renderPatch(section: Section, width: number, lang: Language) {
  const lines = [paint('accent', categories[lang][section.label])];
  const parts = parsePatch(section.patch);
  let digits = 1;
  for (const part of parts) {
    if ('rows' in part) for (const row of part.rows) if ('number' in row) digits = Math.max(digits, String(row.number).length);
  }
  const room = Math.max(1, width - digits - 3);
  for (const part of parts) {
    if (!('rows' in part)) {
      lines.push(paint('dim', part.text));
      continue;
    }
    if (part.gap) lines.push(paint('blue', `⋯ ${part.gap} ${t(lang, 'satır değişmedi', part.gap === 1 ? 'unchanged line' : 'unchanged lines')}`));
    for (const row of part.rows) {
      if (!('mark' in row)) {
        lines.push(paint('dim', row.text === '\\ No newline at end of file' ? t(lang, '\\ Dosya sonunda yeni satır yok', row.text) : row.text));
        continue;
      }
      const spans = visibleWidth(row.text) <= room ? [row.text] : wrapChars(row.text, room);
      for (const [i, span] of spans.entries()) {
        const gutter = i ? ' '.repeat(digits + 1) : paint('dim', String(row.number).padStart(digits)) + ' ';
        const body = (i ? '  ' : row.mark + ' ') + span;
        if (row.mark === ' ') lines.push(gutter + body);
        else {
          const added = row.mark === '+';
          const bg = added ? '22;54;46' : '59;32;43';
          lines.push(`${gutter}\x1b[48;2;${bg}m${paint(added ? 'mint' : 'red', body)}\x1b[49m`);
        }
      }
    }
  }
  return lines;
}

function previewBanner(preview: CopyConflictPreview, lang: Language) {
  const stats: string[] = [];
  if (preview.committedCount > 0) {
    stats.push(t(lang,
      `${preview.committedCount} commit önde`,
      `${preview.committedCount} ${preview.committedCount === 1 ? 'commit' : 'commits'} ahead`));
  }
  if (preview.dirtyCount > 0) {
    stats.push(t(lang, `${preview.dirtyCount} işlenmemiş`, `${preview.dirtyCount} uncommitted`));
  }
  const suffix = stats.length ? ` · ${stats.join(' · ')}` : '';
  if (preview.status === 'clean') {
    return paint('mint', t(lang, 'Birleştirme önizlemesi: çakışma yok', 'Merge preview: clean')) + paint('dim', suffix);
  }
  if (preview.status === 'conflict') {
    const names = preview.conflicts.map(display).join(', ');
    return paint('red', t(lang,
      `Birleştirme önizlemesi: ${preview.conflicts.length} çakışma`,
      `Merge preview: ${preview.conflicts.length} ${preview.conflicts.length === 1 ? 'conflict' : 'conflicts'}`)) +
      paint('dim', suffix) + paint('red', `: ${names}`);
  }
  const reason = preview.reason ? ` · ${display(preview.reason)}` : '';
  return paint('gold', t(lang, 'Birleştirme önizlemesi kullanılamıyor', 'Merge preview unavailable')) + paint('dim', `${suffix}${reason}`);
}

type DiffViewOptions = { committedBase?: string; label?: string; preview?: CopyConflictPreview };
type Detail = { sections?: Section[]; error?: string; cache?: { width: number; rows: string[] } };
export class DiffView {
  private selected = 0;
  private top = 0;
  private detail?: Detail;
  constructor(private root: string, private files: Change[], private rows: () => number,
    private refresh: () => void, private close: () => void, private lang: Language = 'tr',
    private options?: DiffViewOptions) {}

  private chrome() {
    return this.options?.preview ? 4 : 3;
  }

  private open() {
    const current: Detail = {};
    this.detail = current;
    this.top = 0;
    void fileDiff(this.root, this.files[this.selected], this.lang, this.options?.committedBase).then(
      sections => { current.sections = sections; },
      (e: Error) => { current.error = display(e.message); },
    ).then(() => { if (this.detail === current) this.refresh(); });
  }

  dispose() { this.detail = undefined; }

  handleInput(data: string) {
    const key = keyPress(data);
    if (!key) return;
    if (key === 'q' || key === 'ctrl+c') return this.close();
    if (key === 'escape') {
      if (!this.detail) return this.close();
      this.detail = undefined;
    } else if (this.detail && (key === 'left' || key === 'right')) {
      const next = this.selected + (key === 'left' ? -1 : 1);
      if (next < 0 || next >= this.files.length) return;
      this.selected = next;
      this.open();
    } else if (!this.detail && key === 'enter') this.open();
    else {
      const page = Math.max(1, this.rows() - this.chrome());
      const delta = movement(key, page);
      if (this.detail) this.top = clamp(this.top + delta, (this.detail.cache?.rows.length ?? 0) - page);
      else this.selected = clamp(this.selected + delta, this.files.length - 1);
    }
  }

  render(width: number) {
    const height = this.rows(), page = Math.max(1, height - this.chrome());
    const detail = this.detail;
    const lang = this.lang;
    const labels = categories[lang];
    const targetLabel = this.options?.label ? display(this.options.label) : undefined;
    const prefix = targetLabel ? `${targetLabel} · ` : '';
    const caption = detail ? `${prefix}${this.selected + 1}/${this.files.length}  ${display(this.files[this.selected].path)}`
      : `${prefix}${t(lang, 'Değişiklikler', 'Changes')} · ${this.files.length} ${t(lang, 'dosya', this.files.length === 1 ? 'file' : 'files')}`;
    const subtitle = targetLabel
      ? t(lang, `${targetLabel} kopyası · Salt okunur`, `${targetLabel} copy · Read-only`)
      : t(lang, 'Çalışma dizini · Salt okunur', 'Working directory · Read-only');
    const frame = [paint('accent', caption), paint('dim', subtitle)];
    if (this.options?.preview) frame.push(previewBanner(this.options.preview, lang));
    if (detail) {
      if (detail.error) frame.push(paint('red', detail.error));
      else if (!detail.sections) frame.push(t(lang, 'Yükleniyor…', 'Loading…'));
      else if (!detail.sections.length) frame.push(t(lang, 'Gösterilecek fark yok.', 'No differences to show.'));
      else {
        if (detail.cache?.width !== width) {
          detail.cache = { width, rows: detail.sections.flatMap(section => renderPatch(section, width, lang)) };
        }
        const lines = detail.cache.rows;
        this.top = clamp(this.top, lines.length - page);
        frame.push(...lines.slice(this.top, this.top + page));
      }
    } else {
      const start = clamp(this.selected - Math.floor(page / 2), this.files.length - page);
      for (const [i, file] of this.files.slice(start, start + page).entries()) {
        const parts: string[] = [];
        if (file.committed) parts.push(labels.Committed);
        if (file.working !== false) {
          if (file.status === '??') parts.push(labels.Untracked);
          else {
            if (file.status[0] !== ' ') parts.push(labels.Staged);
            if (file.status[1] !== ' ') parts.push(labels.Unstaged);
          }
        }
        const category = parts.join(' + ');
        const text = `${file.status}  ${display(file.path)}  · ${category}`;
        frame.push(start + i === this.selected ? paint('accent', `› ${text}`) : `  ${text}`);
      }
    }
    while (frame.length < height - 1) frame.push('');
    frame.push(paint('dim', detail ? t(lang, '←→ dosya · ↑↓ kaydır · Esc geri', '←→ file · ↑↓ scroll · Esc back')
      : t(lang, '↑↓ seç · Enter aç · Esc kapat', '↑↓ select · Enter open · Esc close')));
    return frame.slice(0, height).map(line => truncate(line, width, '…'));
  }
}

export async function openDiff(ctx: ExtensionContext, lang: Language = 'tr', target?: DiffTarget): Promise<void> {
  if (ctx.mode !== 'tui') return ctx.ui.notify(t(lang, '/swarm diff için etkileşimli terminal gerekir.', '/swarm diff requires an interactive terminal.'), 'error');
  let changes: Changes;
  try {
    changes = target?.mainCwd ? await listCopyChanges(target.cwd, target.mainCwd, lang)
      : await listChanges(target?.cwd ?? ctx.cwd, lang);
  } catch (error) {
    return ctx.ui.notify(display(error instanceof Error ? error.message : String(error)), 'error');
  }
  if (!changes.files.length) {
    const label = target?.label ? display(target.label) : undefined;
    return ctx.ui.notify(label
      ? t(lang, `${label} kopyasında değişiklik yok.`, `No changes in ${label}'s working copy.`)
      : t(lang, 'Çalışma dizininde değişiklik yok.', 'No changes in the working directory.'), 'info');
  }
  const options: DiffViewOptions | undefined = target
    ? { committedBase: changes.committedBase, label: target.label, preview: target.preview }
    : undefined;
  await ctx.ui.custom<void>((ui, _theme, _keys, done) => new DiffView(changes.root, changes.files,
    () => ui.size().rows, () => ui.requestRender(), done, lang, options), { overlay: true, fullscreen: true });
}
