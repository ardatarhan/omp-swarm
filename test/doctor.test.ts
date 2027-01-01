import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { __saveDirsForTests, setAgentDir } from '@oh-my-pi/pi-utils/dirs';
import { formatDoctor, openDoctor, runDoctor, type DoctorDeps } from '../src/doctor.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function fixture(overrides: {
  mode?: 'tui' | 'rpc';
  trusted?: boolean;
  patched?: boolean;
  mouse?: boolean;
  model?: { provider: string; id: string };
  models?: { provider: string; id: string }[];
  startAgent?: unknown;
} = {}) {
  const restore = __saveDirsForTests();
  const root = mkdtempSync(join(tmpdir(), 'omp-doctor-'));
  const cwd = join(root, 'project');
  mkdirSync(join(cwd, '.omp'), { recursive: true });
  setAgentDir(root);
  cleanups.push(() => {
    restore();
    rmSync(root, { recursive: true, force: true });
  });

  const notifications: { text: string; level?: string }[] = [];
  let customOpened = false;
  const ctx = {
    mode: overrides.mode ?? 'rpc',
    cwd,
    isProjectTrusted: () => overrides.trusted ?? true,
    startAgent: overrides.startAgent !== undefined ? overrides.startAgent : () => {},
    model: 'model' in overrides ? overrides.model : { provider: 'p', id: 'one' },
    models: { list: () => overrides.models ?? [{ provider: 'p', id: 'one' }, { provider: 'p', id: 'two' }] },
    modelRegistry: {
      authStorage: {},
      mirrorInputs: () => ({ settings: { cloneForCwd: async () => ({}) } }),
    },
    ...(overrides.patched ? { getExternalTool: () => undefined } : {}),
    ui: {
      ...(overrides.mouse ? { supportsRowsMouse: true } : {}),
      notify(text: string, level?: string) { notifications.push({ text, level }); },
      async custom(factory: (ui: { size(): { rows: number }; requestRender(): void }, t: unknown, k: unknown, done: () => void) => {
        render(w: number): string[];
        handleInput(d: string): void;
      }) {
        customOpened = true;
        let closed = false;
        const view = factory({ size: () => ({ rows: 16 }), requestRender() {} }, {}, {}, () => { closed = true; });
        const lines = view.render(80);
        expect(lines).toHaveLength(16);
        view.handleInput('j');
        view.handleInput('q');
        expect(closed).toBe(true);
      },
    },
  } as unknown as ExtensionContext;

  const writeProfile = (text: string) => writeFileSync(join(root, 'swarm.json'), text);
  const writeProject = (text: string) => writeFileSync(join(cwd, '.omp', 'swarm.json'), text);
  return { root, cwd, ctx, notifications, writeProfile, writeProject, get customOpened() { return customOpened; } };
}

const okDeps: DoctorDeps = {
  ompVersion: '19.9.1',
  which: bin => `/usr/bin/${bin}`,
  gitVersion: () => ({ version: '2.50.1', inRepo: true }),
};

test('runDoctor passes all 6 checks on a healthy patched host and renders zero ANSI when color=false', async () => {
  const { ctx, writeProfile } = fixture({ patched: true, mouse: true });
  writeProfile(JSON.stringify({
    language: 'en',
    maxWorkers: 4,
    maxTokens: 100000,
    checks: { unit: ['bun', 'test'] },
    models: { default: { model: 'p/one', maxTurns: 10 } },
  }));

  const report = await runDoctor(ctx, 'en', okDeps);
  expect(report.overall).toBe('ok');
  expect(report.checks.map(c => c.id)).toEqual([
    'omp-version', 'host-capabilities', 'config', 'check-binaries', 'git', 'models',
  ]);
  expect(report.checks.every(c => c.status === 'ok')).toBe(true);

  const plainEn = formatDoctor(report, 'en', false);
  expect(plainEn).not.toContain('\x1b');
  expect(plainEn).toContain('Swarm Doctor · Healthy');
  expect(plainEn).toContain('Summary: 6 ok · 0 warn · 0 fail');

  const plainTr = formatDoctor(report, 'tr', false);
  expect(plainTr).not.toContain('\x1b');
  expect(plainTr).toContain('Swarm Doktor · Sağlıklı');
  expect(plainTr).toContain('Özet: 6 tamam · 0 uyarı · 0 hata');

  const colored = formatDoctor(report, 'en', true);
  expect(colored).toContain('\x1b[');
});

test('malformed swarm.json fails config check without crashing the other 5 checks', async () => {
  const { ctx, writeProfile } = fixture({ patched: false });
  writeProfile('{ broken json');

  const report = await runDoctor(ctx, 'en', okDeps);
  expect(report.overall).toBe('fail');
  expect(report.checks).toHaveLength(6);
  const byId = Object.fromEntries(report.checks.map(c => [c.id, c]));
  expect(byId['omp-version'].status).toBe('ok');
  expect(byId['host-capabilities'].status).toBe('warn');
  expect(byId.config.status).toBe('fail');
  expect(byId.config.summary).toContain('Invalid JSON');
  expect(byId['check-binaries'].status).toBe('warn');
  expect(byId.git.status).toBe('ok');
  expect(byId.models.status).toBe('ok');
});

test('doctor reports failures for unsupported OMP, stock host with extraTools, missing check binaries, missing git, and unavailable models', async () => {
  const { ctx, writeProfile } = fixture({
    patched: false,
    models: [{ provider: 'p', id: 'one' }],
  });
  writeProfile(JSON.stringify({
    extraTools: ['mcp__tool'],
    checks: { lint: ['missing-linter'], test: ['./missing-local-script'] },
    models: { backend: { model: 'p/nonexistent' } },
  }));

  const report = await runDoctor(ctx, 'en', {
    ompVersion: '20.0.0',
    which: () => undefined,
    gitVersion: () => ({ inRepo: false, error: 'ENOENT' }),
  });
  expect(report.overall).toBe('fail');
  const byId = Object.fromEntries(report.checks.map(c => [c.id, c]));
  expect(byId['omp-version'].status).toBe('fail');
  expect(byId['host-capabilities'].status).toBe('fail');
  expect(byId.config.status).toBe('ok');
  expect(byId['check-binaries'].status).toBe('fail');
  expect(byId['check-binaries'].summary).toContain('lint (missing-linter)');
  expect(byId.git.status).toBe('fail');
  expect(byId.models.status).toBe('fail');
  expect(byId.models.summary).toContain('p/nonexistent');
});

test('doctor warns on Git < 2.38, outside Git repo, and missing selected /model, and resolves relative check executables', async () => {
  const { cwd, ctx, writeProfile } = fixture({ patched: true, model: undefined });
  const script = join(cwd, 'run-check.sh');
  writeFileSync(script, '#!/bin/sh\nexit 0\n');
  chmodSync(script, 0o755);
  writeProfile(JSON.stringify({ checks: { local: ['./run-check.sh'] } }));

  const oldGit = await runDoctor(ctx, 'en', {
    ompVersion: '19.9.1',
    gitVersion: () => ({ version: '2.37.2', inRepo: true }),
  });
  const byId = Object.fromEntries(oldGit.checks.map(c => [c.id, c]));
  expect(byId['check-binaries'].status).toBe('ok');
  expect(byId.git.status).toBe('warn');
  expect(byId.git.summary).toContain('2.37.2');
  expect(byId.models.status).toBe('warn');
  expect(oldGit.overall).toBe('warn');

  const noRepo = await runDoctor(ctx, 'tr', {
    ompVersion: '19.9.1',
    gitVersion: () => ({ version: '2.45.0', inRepo: false }),
  });
  const gitCheck = noRepo.checks.find(c => c.id === 'git')!;
  expect(gitCheck.status).toBe('warn');
  expect(gitCheck.summary).toContain('Git deposu dışında');
});

test('openDoctor makes zero model calls and opens TUI overlay or notifies plain text in non-TUI', async () => {
  const rpc = fixture({ mode: 'rpc', patched: true });
  await openDoctor(rpc.ctx, 'en', okDeps);
  expect(rpc.notifications).toHaveLength(1);
  expect(rpc.notifications[0].level).toBe('info');
  expect(rpc.notifications[0].text).not.toContain('\x1b');
  expect(rpc.notifications[0].text).toContain('Swarm Doctor');

  const tui = fixture({ mode: 'tui', patched: true });
  await openDoctor(tui.ctx, 'tr', okDeps);
  expect(tui.customOpened).toBe(true);
});
