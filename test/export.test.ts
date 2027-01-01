import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters as plain } from 'node:util';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { Board, type Member } from '../src/board.ts';
import { buildReport, exportCommand, formatJson, formatMarkdown } from '../src/export.ts';
import { overviewDir } from '../src/overview.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'omp-export-'));
  dirs.push(dir);
  return dir;
}

function makeMember(name: string, overrides: Partial<Member> = {}): Member {
  return {
    name,
    brief: `Brief for ${name}`,
    model: 'p/one',
    level: 'off',
    cwd: '/PRIVATE/WORKSPACE/CWD',
    state: 'waiting',
    stage: 'waiting',
    cursor: 0,
    started: 1,
    activity: 'PRIVATE-ACTIVITY',
    error: 'PRIVATE-ERROR-MARKER',
    paths: ['/PRIVATE/ROLE/PATH'],
    skills: ['/PRIVATE/SKILL/PATH'],
    ...overrides,
  };
}

function sampleBoard(lang: 'tr' | 'en' = 'en') {
  const board = new Board();
  board.languageMode = lang;
  board.record({ type: 'start', id: 'team-1', title: 'Checkout fix\x1b[2J', goal: 'Prevent double charge /private/secret-path' });
  board.update(makeMember('coordinator', { tokens: { 'p/one': 999 }, turns: 5 }));
  board.update(makeMember('monitor', { tokens: { 'p/one': 500 }, turns: 3 }));
  board.update(makeMember('dev', {
    tokens: { 'p/one': 1200, 'p/two': 300 },
    turns: 2,
    maxTokens: 5000,
    maxTurns: 4,
  }));
  board.update(makeMember('qa', {
    state: 'paused',
    tokens: { 'p/one': 4000 },
    turns: 4,
    maxTokens: 4000,
    budget: { scope: 'role', metric: 'tokens', used: 4000, limit: 4000 },
  }));
  board.history.set('dev', [
    { role: 'user', content: 'PRIVATE-TRANSCRIPT-SECRET', timestamp: 1, swarmPrivate: true } as never,
    { role: 'toolResult', toolName: 'read', toolCallId: '1', isError: false, timestamp: 2,
      content: [{ type: 'text', text: 'PRIVATE-TOOL-OUTPUT' }] } as never,
  ]);
  board.post('coordinator', '@dev Implement checkout guard', undefined, 'brief');
  board.post('dev', 'Implemented guard in checkout', 'done');
  board.post('coordinator', 'Verified and shipped.\n```sh\nsecret-code\n```\nScreenshot: /private/shot.png | cap', 'done', 'final');
  board.record({ type: 'complete' });
  board.record({
    type: 'evidence',
    evidence: {
      by: 'dev',
      command: 'check:unit',
      check: 'unit',
      source: 'verified',
      exitCode: 0,
      fingerprint: 'abcdef1234567890abcdef',
      scope: 'main',
    },
  });
  board.record({
    type: 'evidence',
    evidence: {
      by: 'dev',
      command: 'bun test | grep `foo`',
      source: 'reported',
      exitCode: 1,
      fingerprint: '1111222233334444555566',
      scope: 'copy',
    },
  });
  return board;
}

test('buildReport enforces strict privacy boundary, caps changedFiles at 100, and evaluates evidence status', () => {
  const board = sampleBoard('en');
  const changedFiles = [
    ...Array.from({ length: 105 }, (_, i) => ({ status: ' M', path: `src/file-${i}.ts` })),
    { status: '??', path: '/etc/passwd' },
    { status: '??', path: '~/secret.txt' },
  ];
  const report = buildReport(board, {
    now: Date.UTC(2026, 0, 1, 12, 0, 0),
    changedFiles,
    currentFingerprint: 'abcdef1234567890abcdef',
  });

  const serialized = JSON.stringify(report);
  expect(serialized).not.toMatch(/PRIVATE-TRANSCRIPT-SECRET|PRIVATE-TOOL-OUTPUT|PRIVATE-ERROR-MARKER|PRIVATE-ACTIVITY|\/PRIVATE\/|secret-path|secret-code|\/etc\/passwd|~\/secret/);
  expect(serialized).not.toContain('\x1b');

  expect(report.version).toBe(1);
  expect(report.status).toBe('completed');
  expect(report.summary).toContain('Verified and shipped.');
  expect(report.changedFiles.files).toHaveLength(100);
  expect(report.changedFiles.totalCount).toBe(105);
  expect(report.changedFiles.truncatedCount).toBe(5);

  // Evidence: 12-char fingerprint prefix; verified pass vs exitCode != 0 fail.
  expect(report.evidence[0]).toMatchObject({
    by: 'dev',
    command: 'check:unit',
    source: 'verified',
    check: 'unit',
    exitCode: 0,
    fingerprint: 'abcdef123456',
    scope: 'main',
    status: 'pass',
  });
  expect(report.evidence[1]).toMatchObject({
    by: 'dev',
    source: 'reported',
    exitCode: 1,
    fingerprint: '111122223333',
    scope: 'copy',
    status: 'fail',
  });

  // Stale vs unknown fingerprint handling.
  const stale = buildReport(board, { currentFingerprint: 'different-fingerprint' });
  expect(stale.evidence[0].status).toBe('stale');
  expect(stale.evidence[1].status).toBe('fail');
  const unknown = buildReport(board, { currentFingerprint: undefined });
  expect(unknown.evidence[0].status).toBe('unknown');
  expect(unknown.evidence[1].status).toBe('fail');

  // Usage excludes coordinator and observers.
  expect(report.usage.members.map(m => m.name)).toEqual(['dev', 'qa']);
  expect(report.usage.totals).toEqual({ tokens: 5500, turns: 6 });
  expect(report.blockers).toHaveLength(1);
  expect(report.blockers[0]).toMatchObject({ member: 'qa', kind: 'failure' });
});

test('formatMarkdown escapes GFM table pipes/backticks and localizes in TR and EN', () => {
  const enReport = buildReport(sampleBoard('en'), {
    changedFiles: [{ status: ' M', path: 'src/a.ts' }],
    currentFingerprint: 'abcdef1234567890abcdef',
  });
  const enMd = formatMarkdown(enReport);
  expect(enMd).toContain('## Summary');
  expect(enMd).toContain('## Test Evidence');
  expect(enMd).toContain('## Usage & Budgets');
  expect(enMd).toContain('## Blockers & Attention');
  expect(enMd).toContain('Swarm-verified');
  expect(enMd).toContain('worker-reported');
  // Command with pipe and backticks must be safely escaped inside table cell.
  expect(enMd).toContain('`` bun test \\| grep `foo` ``');
  expect(enMd).toContain('Private (@name) turns are excluded');

  // Raw HTML tags in prose are escaped as &lt; so non-GitHub renderers cannot interpret them.
  const htmlBoard = sampleBoard('en');
  htmlBoard.post('coordinator', 'Done <img onerror=alert(1)> safely.', 'done', 'final');
  const htmlMd = formatMarkdown(buildReport(htmlBoard));
  expect(htmlMd).toContain('&lt;img onerror=alert(1)>');
  expect(htmlMd).not.toContain('<img');

  // Relative evidence paths stay intact while any imported absolute path or secret is redacted.
  const b2 = sampleBoard('en');
  b2.record({
    type: 'evidence',
    evidence: {
      by: 'dev',
      command: 'API_TOKEN=topsecret bun test ./src/a.ts /etc/passwd',
      source: 'reported',
      exitCode: 0,
      fingerprint: 'abcdef1234567890abcdef',
      scope: 'main',
    },
  });
  const r2 = buildReport(b2);
  const cmd = r2.evidence.at(-1)!.command;
  expect(cmd).toContain('./src/a.ts');
  expect(cmd).not.toContain('topsecret');
  expect(cmd).not.toContain('/etc/passwd');

  const trReport = buildReport(sampleBoard('tr'), {
    changedFiles: [{ status: ' M', path: 'src/a.ts' }],
    currentFingerprint: 'abcdef1234567890abcdef',
  });
  const trMd = formatMarkdown(trReport);
  expect(trMd).toContain('## Özet');
  expect(trMd).toContain('## Test Kanıtları');
  expect(trMd).toContain('## Kullanım ve Bütçeler');
  expect(trMd).toContain('Swarm doğrulamalı');
  expect(trMd).toContain('worker beyanı');
  expect(trMd).toContain('Özel (@isim) turlar kullanım sayılarına');

  const json = formatJson(enReport);
  expect(JSON.parse(json)).toEqual(enReport);
});

test('exportCommand handles missing team, saves atomically (0o600), and renders TUI/non-TUI cleanly', async () => {
  const root = tempDir();
  const repoDir = join(root, 'repo');
  const sessionDir = join(root, 'sessions');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'a.ts'), 'export const x = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'a.ts'), 'export const x = 2;\n');

  const notes: string[] = [];
  const makeCtx = (mode: 'tui' | 'rpc') => ({
    mode,
    cwd: repoDir,
    sessionManager: {
      getSessionFile: () => join(sessionDir, 'sess.jsonl'),
      getSessionId: () => 'sess-1',
    },
    ui: {
      notify(text: string) { notes.push(text); },
      async custom(factory: (ui: { size(): { rows: number }; requestRender(): void }, t: unknown, k: unknown, done: () => void) => {
        render(w: number): string[];
        handleInput(d: string): void;
      }) {
        let closed = false;
        const view = factory({ size: () => ({ rows: 14 }), requestRender() {} }, {}, {}, () => { closed = true; });
        const frame = plain(view.render(80).join('\n'));
        expect(frame).toContain('Swarm export (md)');
        view.handleInput('j');
        view.handleInput('q');
        expect(closed).toBe(true);
      },
    },
  }) as unknown as ExtensionContext;

  // Empty board -> notifies and returns undefined.
  const empty = new Board();
  expect(await exportCommand(makeCtx('rpc'), empty, 'md', 'en')).toBeUndefined();
  expect(notes.at(-1)).toContain('No saved team');

  const board = sampleBoard('en');
  const md = await exportCommand(makeCtx('tui'), board, 'md', 'en');
  expect(md).toContain('# Checkout fix');
  expect(md).toContain('`a.ts`');
  const savedMd = join(overviewDir(join(sessionDir, 'swarm'), 'sess-1', 'team-1'), 'report.md');
  expect(existsSync(savedMd)).toBe(true);
  expect(statSync(savedMd).mode & 0o777).toBe(0o600);
  expect(readFileSync(savedMd, 'utf8')).toBe(md!);

  const json = await exportCommand(makeCtx('rpc'), board, 'json', 'en');
  const savedJson = join(overviewDir(join(sessionDir, 'swarm'), 'sess-1', 'team-1'), 'report.json');
  expect(existsSync(savedJson)).toBe(true);
  expect(statSync(savedJson).mode & 0o777).toBe(0o600);
  expect(JSON.parse(json!).changedFiles.files).toEqual([{ status: ' M', path: 'a.ts' }]);
  expect(notes.at(-1)).toContain(savedJson);

  // Non-git cwd still exports cleanly without throwing.
  const plainDir = tempDir();
  const nonGitCtx = { ...makeCtx('rpc'), cwd: plainDir } as unknown as ExtensionContext;
  const nonGitJson = await exportCommand(nonGitCtx, board, 'json', 'en');
  expect(JSON.parse(nonGitJson!).changedFiles.files).toEqual([]);
});
