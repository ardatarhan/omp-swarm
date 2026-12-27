import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { truncate, visibleWidth, wrapChars } from '@oh-my-pi/pi-tui/text/width';
import { clamp, clean, keyPress, movement, paint } from './agent-detail.ts';
import { t, type Language } from './language.ts';

const run = promisify(execFile);
const patchLimit = 512 * 1024;
const tooLarge = { tr: 'Değişiklik görüntüleme sınırını aşıyor.', en: 'The change exceeds the display limit.' };
type Change = { status: string; path: string };
type Changes = { root: string; files: Change[] };
const categories = {
  tr: { Staged: 'Hazırlanmış', Unstaged: 'Hazırlanmamış', Untracked: 'İzlenmeyen' },
  en: { Staged: 'Staged', Unstaged: 'Unstaged', Untracked: 'Untracked' },
};
type Section = { label: keyof typeof categories.tr; patch: string };

function display(text: string) {
  return clean(text.replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t'));
}

async function git(cwd: string, args: string[], lang: Language, maxBuffer = 4 * 1024 * 1024) {
  try {
    const { stdout } = await run('git', [
      '--no-literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args,
    ], { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, timeout: 5000, maxBuffer, encoding: 'buffer' });
    return stdout;
  } catch (error) {
    const e = error as Error & { code?: string | number; stderr?: Buffer; killed?: boolean };
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error(tooLarge[lang]);
    if (e.killed) throw new Error(t(lang, 'Git zaman aşımına uğradı.', 'Git timed out.'));
    if (e.code === 'ENOENT') throw new Error(t(lang, 'Git kurulu değil.', 'Git is not installed.'));
    const message = e.stderr?.toString().trim();
    if (message?.includes('not a git repository')) throw new Error(t(lang, 'Bu dizin bir Git deposu değil.', 'This directory is not a Git repository.'));
    throw new Error(message || t(lang, 'Git değişiklikleri okunamadı.', 'Could not read Git changes.'));
  }
}

export async function listChanges(cwd: string, lang: Language = 'tr'): Promise<Changes> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const root = decoder.decode(await git(cwd, ['rev-parse', '--show-toplevel'], lang)).replace(/\n$/, '');
  return { root, files: await changesAt(root, [], lang) };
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

export async function fileDiff(root: string, file: Change, lang: Language = 'tr'): Promise<Section[]> {
  // A literal Git pathspec still matches an entire subtree. Exclude that
  // subtree so a file replaced by a directory keeps its own deletion patch.
  const paths = [`:(literal)${file.path}`, `:(exclude,literal)${file.path}/`];
  const matches = (await changesAt(root, paths, lang)).filter(entry => entry.path === file.path);
  // `git rm --cached` can leave two entries at the same path (D and ??).
  const current = matches.find(entry => entry.status === file.status) ?? matches[0];
  if (!current) return [];
  if (current.status === '??') return [{ label: 'Untracked', patch: await untracked(root, file.path, lang) }];
  const sections: Section[] = [];
  const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=dirty', '--submodule=short'];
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

type Detail = { sections?: Section[]; error?: string; cache?: { width: number; rows: string[] } };
export class DiffView {
  private selected = 0;
  private top = 0;
  private detail?: Detail;
  constructor(private root: string, private files: Change[], private rows: () => number,
    private refresh: () => void, private close: () => void, private lang: Language = 'tr') {}

  private open() {
    const current: Detail = {};
    this.detail = current;
    this.top = 0;
    void fileDiff(this.root, this.files[this.selected], this.lang).then(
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
      const page = Math.max(1, this.rows() - 3);
      const delta = movement(key, page);
      if (this.detail) this.top = clamp(this.top + delta, (this.detail.cache?.rows.length ?? 0) - page);
      else this.selected = clamp(this.selected + delta, this.files.length - 1);
    }
  }

  render(width: number) {
    const height = this.rows(), page = Math.max(1, height - 3);
    const detail = this.detail;
    const lang = this.lang;
    const labels = categories[lang];
    const caption = detail ? `${this.selected + 1}/${this.files.length}  ${display(this.files[this.selected].path)}`
      : `${t(lang, 'Değişiklikler', 'Changes')} · ${this.files.length} ${t(lang, 'dosya', this.files.length === 1 ? 'file' : 'files')}`;
    const frame = [paint('accent', caption), paint('dim', t(lang, 'Çalışma dizini · Salt okunur', 'Working directory · Read-only'))];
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
        const category = file.status === '??' ? labels.Untracked : file.status[0] === ' ' ? labels.Unstaged
          : file.status[1] === ' ' ? labels.Staged : `${labels.Staged} + ${labels.Unstaged}`;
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

export async function openDiff(ctx: ExtensionContext, lang: Language = 'tr'): Promise<void> {
  if (ctx.mode !== 'tui') return ctx.ui.notify(t(lang, '/swarm diff için etkileşimli terminal gerekir.', '/swarm diff requires an interactive terminal.'), 'error');
  let changes: Changes;
  try {
    changes = await listChanges(ctx.cwd, lang);
  } catch (error) {
    return ctx.ui.notify(display(error instanceof Error ? error.message : String(error)), 'error');
  }
  if (!changes.files.length) return ctx.ui.notify(t(lang, 'Çalışma dizininde değişiklik yok.', 'No changes in the working directory.'), 'info');
  await ctx.ui.custom<void>((ui, _theme, _keys, done) => new DiffView(changes.root, changes.files,
    () => ui.size().rows, () => ui.requestRender(), done, lang), { overlay: true, fullscreen: true });
}
