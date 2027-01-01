import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { truncate, wrapChars } from '@oh-my-pi/pi-tui/text/width';
import { clamp, clean, keyPress, movement, paint } from './agent-detail.ts';
import {
  memberTokens, memberTurns, observer, teamTokens, teamTurns,
  type Board, type BudgetHit, type Member,
} from './board.ts';
import { listChanges } from './diff.ts';
import { computeWorkspaceFingerprint } from './evidence.ts';
import { t, type Language } from './language.ts';
import { budgetStatusText, buildOverview, overviewDir } from './overview.ts';

export type ExportFormat = 'md' | 'json';

export type ReportChangedFile = { status: string; path: string };
export type ReportEvidence = {
  by: string;
  command: string;
  source: 'verified' | 'reported';
  check?: string;
  exitCode: number;
  fingerprint: string;
  scope: 'main' | 'copy';
  status: 'pass' | 'fail' | 'stale' | 'unknown';
};
export type ReportMemberUsage = {
  name: string;
  state: Member['state'];
  tokens: number;
  byModel: Record<string, number>;
  turns: number;
  maxTokens?: number;
  maxTurns?: number;
  budget?: BudgetHit;
};
export type ReportBlocker = {
  member: string;
  kind: 'failure' | 'review' | 'stuck';
  severity: 'high' | 'med';
  why: string;
  seq?: number;
};
export type SwarmReport = {
  version: 1;
  generatedAt: string;
  language: Language;
  status: 'active' | 'completed' | 'stopped';
  goal: { title: string; line: string };
  summary: string;
  threads: { id: string; title: string; goal: string; now: string; workstreams: string[] }[];
  workstreams: { id: string; title: string; owners: string[]; state: string; note: string; stale: boolean }[];
  changedFiles: { files: ReportChangedFile[]; totalCount: number; truncatedCount: number };
  evidence: ReportEvidence[];
  usage: {
    members: ReportMemberUsage[];
    totals: { tokens: number; turns: number };
    note: string;
  };
  blockers: ReportBlocker[];
};

export type BuildReportOptions = {
  now?: number;
  language?: Language;
  changedFiles?: readonly ReportChangedFile[];
  currentFingerprint?: string;
};

const MAX_CHANGED_FILES = 100;
const MAX_SUMMARY_CHARS = 4000;
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

// Mirrors src/web.ts textProjection: strips ANSI/control chars, fenced blocks, shell lines,
// screenshot paths, and file/workspace paths from public prose.
function sanitizeProse(language: Language) {
  const screenshot = t(language, '[Görüntü]', '[Screenshot]');
  return (text: string) => text
    .replace(ANSI_ESCAPE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[\p{Cf}\p{Cc}]/gu, c => c === '\n' ? c : '')
    .replace(/```[\s\S]*?(?:```|$)/g, '[…]')
    .replace(/@coordinator\s+Paused:[\s\S]*/i, '@coordinator Paused')
    .replace(/Screenshot:[^\n]*/gi, screenshot)
    .replace(/^ *(?:\$ |(?:bash|sh|cmd|powershell) ).*/gim, '[…]')
    .replace(/([`"'])(?:[a-z][\w+.-]*:\/\/|file:|[a-z]:[\\/]|\\\\|\.{1,2}[\\/]|~?\/)[^\n]*?\1/gi, '[…]')
    .replace(/\b(?:[a-z][\w+.-]*:\/\/|file:|[a-z][\w+.-]*%3a%2f)[^\n]*/gi, '[…]')
    .replace(/(?<![\w./])(?:-[a-z]+)?(?:[a-z]:[\\/]|\\\\|\.{1,2}[\\/]|~?\/|%2f|%5c)(?=\S)[^\n]*/gi, '[…]')
    .trim();
}

function sanitizeLine(language: Language, text: string) {
  return sanitizeProse(language)(text).replace(/\n+/g, ' ').trim();
}

// Keep repo-relative evidence commands intact while stripping ANSI/control bytes,
// absolute paths, and obvious secrets.
function sanitizeCommand(text: string) {
  return text
    .replace(ANSI_ESCAPE, '')
    .replace(/[\p{Cf}\p{Cc}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*=\S+/gi, '[…]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer […]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://[…]@')
    .replace(/(?:^|[\s"'`=();&|<>,[{]|:(?!\/\/))(?:file:\/|\/|~)\S*/gi, m => `${m[0] === '/' || m[0] === '~' || /^file:/i.test(m) ? '' : m[0]}[…]`)
    .trim();
}

function sanitizeRelativePath(path: string): string | undefined {
  const cleaned = path.replace(ANSI_ESCAPE, '').replace(/[\p{Cf}\p{Cc}]/gu, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || isAbsolute(cleaned) || cleaned.startsWith('~') || /^[a-z]:[\\/]/i.test(cleaned) || cleaned.startsWith('\\\\')) {
    return undefined;
  }
  return cleaned;
}

function sanitizeStatus(status: string) {
  return status.replace(ANSI_ESCAPE, '').replace(/[\p{Cf}\p{Cc}]/gu, '').slice(0, 4) || '?';
}

export function buildReport(board: Board, options: BuildReportOptions = {}): SwarmReport {
  const now = options.now ?? Date.now();
  const language = options.language ?? board.language;
  const prose = sanitizeProse(language);
  const line = (text: string) => sanitizeLine(language, text);
  const { view } = buildOverview(board, { now });
  const status: SwarmReport['status'] = board.done ? 'stopped' : board.completed ? 'completed' : 'active';

  let finalPostBody: string | undefined;
  for (let i = board.posts.length - 1; i >= 0; i--) {
    const post = board.posts[i];
    if (post.id <= board.taskAfter) break;
    if (post.final) {
      finalPostBody = post.body;
      break;
    }
  }
  const rawSummary = finalPostBody !== undefined ? prose(finalPostBody) : prose(view.running_summary);
  const summary = rawSummary.length > MAX_SUMMARY_CHARS
    ? rawSummary.slice(0, MAX_SUMMARY_CHARS).replace(/[\ud800-\udbff]$/, '') + '…'
    : rawSummary;

  const threads = view.threads.map(({ id, title, goal, now: threadNow, workstreams }) => ({
    id: line(id),
    title: line(title),
    goal: line(goal),
    now: line(threadNow),
    workstreams: workstreams.map(line),
  }));

  const workstreams = view.workstreams.map(({ id, title, owners, state, note, stale }) => ({
    id: line(id),
    title: line(title),
    owners: owners.map(line),
    state,
    note: line(note),
    stale,
  }));

  const validFiles: ReportChangedFile[] = [];
  for (const file of options.changedFiles ?? []) {
    const rel = sanitizeRelativePath(file.path);
    if (rel) validFiles.push({ status: sanitizeStatus(file.status), path: rel });
  }
  const changedFiles = {
    files: validFiles.slice(0, MAX_CHANGED_FILES),
    totalCount: validFiles.length,
    truncatedCount: Math.max(0, validFiles.length - MAX_CHANGED_FILES),
  };

  const evidence: ReportEvidence[] = board.evidence.map(record => {
    const evStatus: ReportEvidence['status'] = record.exitCode !== 0
      ? 'fail'
      : options.currentFingerprint === undefined
        ? 'unknown'
        : record.fingerprint === options.currentFingerprint
          ? 'pass'
          : 'stale';
    return {
      by: line(record.by),
      command: sanitizeCommand(record.command),
      source: record.source === 'verified' ? 'verified' : 'reported',
      ...(record.check ? { check: line(record.check) } : {}),
      exitCode: record.exitCode,
      fingerprint: record.fingerprint.slice(0, 12),
      scope: record.scope,
      status: evStatus,
    };
  });

  const members: ReportMemberUsage[] = board.roster
    .filter(m => m.name !== 'coordinator' && !observer(m.name))
    .map(m => {
      const byModel: Record<string, number> = {};
      for (const [model, count] of Object.entries(m.tokens ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        if (Number.isFinite(count) && count > 0) byModel[line(model)] = count;
      }
      return {
        name: line(m.name),
        state: m.state,
        tokens: memberTokens(m),
        byModel,
        turns: memberTurns(m),
        ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
        ...(m.maxTurns !== undefined ? { maxTurns: m.maxTurns } : {}),
        ...(m.budget ? {
          budget: {
            scope: m.budget.scope,
            metric: m.budget.metric,
            used: m.budget.used,
            limit: m.budget.limit,
          },
        } : {}),
      };
    });

  const blockers: ReportBlocker[] = view.attention.map(item => ({
    member: line(item.refs.find(ref => ref.member)?.member ?? ''),
    kind: item.kind,
    severity: item.severity,
    why: line(item.why),
    ...(item.refs.find(ref => ref.seq !== undefined)?.seq !== undefined
      ? { seq: item.refs.find(ref => ref.seq !== undefined)!.seq }
      : {}),
  }));

  return {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    language,
    status,
    goal: { title: line(view.goal.title), line: line(view.goal.line) },
    summary,
    threads,
    workstreams,
    changedFiles,
    evidence,
    usage: {
      members,
      totals: { tokens: teamTokens(board), turns: teamTurns(board) },
      note: t(language,
        'Özel (@isim) turlar kullanım sayılarına ve bu rapora dahil değildir.',
        'Private (@name) turns are excluded from usage figures and this report.'),
    },
    blockers,
  };
}

function mdText(text: string): string {
  return text.replace(/</g, '&lt;');
}

function mdCell(text: string): string {
  return mdText(text).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function mdCode(text: string, inTable = false): string {
  const safe = inTable ? text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|') : text.replace(/\r?\n/g, ' ');
  let longest = 0;
  for (const run of safe.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = '`'.repeat(longest + 1);
  const padded = safe.startsWith('`') || safe.endsWith('`') || (safe.startsWith(' ') && safe.endsWith(' ') && safe.trim().length > 0)
    ? ` ${safe} `
    : safe;
  return `${fence}${padded}${fence}`;
}

export function formatMarkdown(report: SwarmReport): string {
  const lang = report.language;
  const statusLabel = report.status === 'completed'
    ? t(lang, 'Tamamlandı', 'Completed')
    : report.status === 'stopped'
      ? t(lang, 'Durduruldu', 'Stopped')
      : t(lang, 'Etkin', 'Active');
  const lines: string[] = [
    `# ${mdText(report.goal.title || 'Swarm')}`,
    '',
    `> **${t(lang, 'Durum', 'Status')}:** ${statusLabel} · **${t(lang, 'Oluşturulma', 'Generated')}:** ${report.generatedAt}`,
  ];
  if (report.goal.line && report.goal.line !== report.goal.title) {
    lines.push('', mdText(report.goal.line));
  }

  lines.push('', `## ${t(lang, 'Özet', 'Summary')}`, '', report.summary ? mdText(report.summary) : t(lang, 'Özet yok.', 'No summary yet.'));

  lines.push('', `## ${t(lang, 'Plan ve İş Akışları', 'Plan & Workstreams')}`, '');
  if (!report.workstreams.length) {
    lines.push(t(lang, '_Henüz iş akışı yok._', '_No workstreams recorded._'));
  } else {
    const byId = new Map(report.workstreams.map(w => [w.id, w]));
    if (report.threads.length > 1) {
      for (const thread of report.threads) {
        lines.push(`### ${mdText(thread.title)} (${mdText(thread.now)})`, '');
        for (const wsId of thread.workstreams) {
          const w = byId.get(wsId);
          if (!w) continue;
          const owners = w.owners.map(o => `@${mdText(o)}`).join(', ');
          lines.push(`- **${mdText(w.title)}** (${owners}) — \`${w.state}\`${w.stale ? ` (${t(lang, 'güncel değil', 'stale')})` : ''}${w.note ? `: ${mdText(w.note)}` : ''}`);
        }
        lines.push('');
      }
    } else {
      for (const w of report.workstreams) {
        const owners = w.owners.map(o => `@${mdText(o)}`).join(', ');
        lines.push(`- **${mdText(w.title)}** (${owners}) — \`${w.state}\`${w.stale ? ` (${t(lang, 'güncel değil', 'stale')})` : ''}${w.note ? `: ${mdText(w.note)}` : ''}`);
      }
    }
  }

  lines.push('', `## ${t(lang, 'Değişen Dosyalar', 'Changed Files')}`, '');
  if (!report.changedFiles.files.length) {
    lines.push(t(lang, '_Çalışma ağacında dosya değişikliği yok veya Git kullanılamıyor._', '_No working-tree changes detected or Git unavailable._'));
  } else {
    for (const file of report.changedFiles.files) {
      lines.push(`- ${mdCode(file.status)} ${mdCode(file.path)}`);
    }
    if (report.changedFiles.truncatedCount > 0) {
      lines.push(`- _${t(lang,
        `… ve ${report.changedFiles.truncatedCount} dosya daha (toplam ${report.changedFiles.totalCount})`,
        `… and ${report.changedFiles.truncatedCount} more files (${report.changedFiles.totalCount} total)`)}_`);
    }
  }

  lines.push('', `## ${t(lang, 'Test Kanıtları', 'Test Evidence')}`, '');
  if (!report.evidence.length) {
    lines.push(t(lang, '_Kayıtlı test kanıtı yok._', '_No test evidence recorded._'));
  } else {
    lines.push(
      lang === 'tr'
        ? '| Komut | Kaynak | Kaydeden | Kapsam | Çıkış | Parmak izi | Durum |'
        : '| Command | Source | By | Scope | Exit | Fingerprint | Status |',
      '| --- | --- | --- | --- | ---: | --- | --- |',
    );
    for (const ev of report.evidence) {
      const source = ev.source === 'verified'
        ? t(lang, 'Swarm doğrulamalı', 'Swarm-verified')
        : t(lang, 'worker beyanı', 'worker-reported');
      lines.push(`| ${mdCode(ev.command, true)} | ${mdCell(source)} | @${mdCell(ev.by)} | ${mdCell(ev.scope)} | ${ev.exitCode} | ${mdCode(ev.fingerprint, true)} | ${mdCell(ev.status)} |`);
    }
  }

  lines.push('', `## ${t(lang, 'Kullanım ve Bütçeler', 'Usage & Budgets')}`, '');
  if (!report.usage.members.length) {
    lines.push(t(lang, '_Kayıtlı işçi kullanımı yok._', '_No worker usage recorded._'));
  } else {
    lines.push(
      lang === 'tr'
        ? '| İşçi | Durum | Token | Tur | Bütçe |'
        : '| Worker | State | Tokens | Turns | Budget |',
      '| --- | --- | ---: | ---: | --- |',
    );
    for (const m of report.usage.members) {
      const caps: string[] = [];
      if (m.maxTokens !== undefined) caps.push(`${t(lang, 'token', 'tokens')} ${m.tokens}/${m.maxTokens}`);
      if (m.maxTurns !== undefined) caps.push(`${t(lang, 'tur', 'turns')} ${m.turns}/${m.maxTurns}`);
      if (m.budget) caps.push(budgetStatusText(m.budget, lang));
      const budgetCol = caps.length ? mdCell(caps.join(' · ')) : '—';
      lines.push(`| @${mdCell(m.name)} | ${mdCell(m.state)} | ${m.tokens} | ${m.turns} | ${budgetCol} |`);
    }
    lines.push(`| **${t(lang, 'Toplam', 'Total')}** | — | **${report.usage.totals.tokens}** | **${report.usage.totals.turns}** | — |`);
  }
  lines.push('', `_${mdText(report.usage.note)}_`);

  if (report.blockers.length) {
    lines.push('', `## ${t(lang, 'Engeller ve Dikkat Gerektirenler', 'Blockers & Attention')}`, '');
    for (const b of report.blockers) {
      const seq = b.seq !== undefined ? ` (#${b.seq})` : '';
      lines.push(`- **@${mdText(b.member)}** [${b.kind}/${b.severity}]${seq}: ${mdText(b.why)}`);
    }
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

export function formatJson(report: SwarmReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700))) {
    throw new Error('Expected a private export directory');
  }
}

function saveReport(ctx: ExtensionContext, board: Board, format: ExportFormat, content: string): string | undefined {
  const sessionFile = ctx.sessionManager?.getSessionFile?.();
  const sessionId = ctx.sessionManager?.getSessionId?.();
  if (!sessionFile || !sessionId || !board.id) return undefined;
  try {
    const root = join(dirname(sessionFile), 'swarm');
    const dir = overviewDir(root, sessionId, board.id);
    privateDir(root);
    privateDir(dirname(dir));
    privateDir(dir);
    const target = join(dir, format === 'json' ? 'report.json' : 'report.md');
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
      renameSync(temp, target);
      return target;
    } finally {
      rmSync(temp, { force: true });
    }
  } catch {
    return undefined;
  }
}

export async function exportCommand(
  ctx: ExtensionContext,
  board: Board,
  format: ExportFormat,
  lang?: Language,
): Promise<string | undefined> {
  const language = lang ?? board.language;
  if (!board.goal) {
    ctx.ui.notify(t(language, 'Kayıtlı ekip yok. /swarm <görev>', 'No saved team. /swarm <goal>'), 'info');
    return undefined;
  }
  const [changesRes, fpRes] = await Promise.allSettled([
    listChanges(ctx.cwd, language),
    computeWorkspaceFingerprint(ctx.cwd),
  ]);
  const changedFiles = changesRes.status === 'fulfilled' ? changesRes.value.files : [];
  const currentFingerprint = fpRes.status === 'fulfilled' ? fpRes.value : undefined;
  const report = buildReport(board, { language, changedFiles, currentFingerprint });
  const formatted = format === 'json' ? formatJson(report) : formatMarkdown(report);
  const savedPath = saveReport(ctx, board, format, formatted);

  if (ctx.mode !== 'tui') {
    const header = savedPath
      ? `${t(language, 'Rapor kaydedildi', 'Report saved')}: ${savedPath}\n\n`
      : '';
    ctx.ui.notify(`${header}${formatted}`, 'info');
    return formatted;
  }

  const title = t(language, `Swarm dışa aktarma (${format})`, `Swarm export (${format})`);
  const subtitle = savedPath
    ? `${t(language, 'Kaydedildi', 'Saved')}: ${clean(savedPath)}`
    : t(language, 'Salt okunur önizleme', 'Read-only preview');
  const rawLines = formatted.replace(/\n$/, '').split('\n').map(line => clean(line));

  await ctx.ui.custom<void>((ui, _theme, _keys, done) => {
    let top = 0;
    let columns = 0;
    let rows: string[] = [];
    const page = () => Math.max(1, ui.size().rows - 4);
    return {
      handleInput(data: string) {
        const key = keyPress(data);
        if (!key) return;
        if (key === 'q' || key === 'escape' || key === 'ctrl+c') return done();
        top = clamp(top + movement(key, page()), rows.length - page());
        ui.requestRender();
      },
      render(width: number) {
        if (columns !== width) {
          columns = width;
          rows = rawLines.flatMap(line => line ? wrapChars(line, Math.max(1, width)) : ['']);
        }
        const height = ui.size().rows;
        const size = page();
        top = clamp(top, rows.length - size);
        const frame = [
          paint('accent', title),
          paint('dim', subtitle),
          ...rows.slice(top, top + size),
        ];
        while (frame.length < height - 1) frame.push('');
        frame.push(paint('dim', t(language, '↑↓ kaydır · PageUp/PageDown · Esc kapat', '↑↓ scroll · PageUp/PageDown · Esc close')));
        return frame.slice(0, height).map(line => truncate(line, width, '…'));
      },
    };
  }, { overlay: true, fullscreen: true });

  return formatted;
}
