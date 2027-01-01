import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { VERSION, type ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { truncate, wrapChars } from '@oh-my-pi/pi-tui/text/width';
import { clamp, flat, keyPress, movement, paint } from './agent-detail.ts';
import { loadSettings, type SwarmConfig } from './config.ts';
import { compatible, supportedVersion } from './host.ts';
import { t, type Language } from './language.ts';

const runFile = promisify(execFile);

export type DoctorStatus = 'ok' | 'warn' | 'fail';
export type DoctorCheck = {
  id: string;
  label: string;
  status: DoctorStatus;
  summary: string;
  detail?: string;
  fix?: string;
};
export type DoctorReport = {
  version: 1;
  generatedAt: string;
  language: Language;
  overall: DoctorStatus;
  checks: DoctorCheck[];
};
export type GitInfo = {
  version?: string;
  inRepo: boolean;
  error?: string;
};
export type DoctorDeps = {
  which?: (bin: string) => Promise<string | undefined> | string | undefined;
  gitVersion?: (cwd: string) => Promise<GitInfo> | GitInfo;
  ompVersion?: string;
};

function parseGitVersion(raw: string): { major: number; minor: number; patch: number; text: string } | undefined {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  return { major, minor, patch, text: match[0] };
}

function defaultWhich(cwd: string, bin: string): string | undefined {
  if (bin.includes('/') || bin.includes('\\')) {
    const target = resolve(cwd, bin);
    try {
      accessSync(target, constants.X_OK);
      return target;
    } catch {
      return undefined;
    }
  }
  return Bun.which(bin) ?? undefined;
}

async function defaultGitVersion(cwd: string): Promise<GitInfo> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  let version: string | undefined;
  try {
    const { stdout } = await runFile('git', ['--version'], { cwd, env, timeout: 5000, encoding: 'utf8' });
    version = parseGitVersion(stdout)?.text ?? stdout.trim();
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    return { inRepo: false, error: e.code === 'ENOENT' ? 'ENOENT' : (e.message || 'git error') };
  }
  try {
    const { stdout } = await runFile('git', ['rev-parse', '--is-inside-work-tree'], { cwd, env, timeout: 5000, encoding: 'utf8' });
    return { version, inRepo: stdout.trim() === 'true' };
  } catch {
    return { version, inRepo: false };
  }
}

function modelAvailable(id: string, available: readonly string[]): boolean {
  if (available.includes(id)) return true;
  if (!id.includes('/')) {
    return available.filter(item => item.slice(item.indexOf('/') + 1) === id).length === 1;
  }
  return false;
}

function configuredModelIds(config: SwarmConfig): string[] {
  const ids = new Set<string>();
  for (const role of Object.values(config.models)) {
    if (typeof role.model === 'string') ids.add(role.model);
    else if (Array.isArray(role.model)) for (const id of role.model) ids.add(id);
  }
  for (const id of config.compactionModels) ids.add(id);
  return [...ids];
}

function countBudgets(config: SwarmConfig): number {
  let count = Number(config.maxTokens !== undefined) + Number(config.maxTurns !== undefined);
  for (const role of Object.values(config.models)) {
    if (role.maxTokens !== undefined || role.maxTurns !== undefined) count++;
  }
  return count;
}

function countPresets(config: SwarmConfig): number {
  const presets = (config as SwarmConfig & { presets?: Record<string, unknown> }).presets;
  return presets && typeof presets === 'object' ? Object.keys(presets).length : 0;
}

export async function runDoctor(
  ctx: ExtensionContext,
  lang: Language = 'en',
  deps?: DoctorDeps,
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  // 1. omp-version
  const ompVer = deps?.ompVersion ?? VERSION;
  const verOk = supportedVersion(ompVer);
  const compatError = verOk ? compatible(ctx, lang) : undefined;
  if (!verOk) {
    checks.push({
      id: 'omp-version',
      label: t(lang, 'OMP sürümü', 'OMP version'),
      status: 'fail',
      summary: t(lang, `Desteklenmeyen OMP sürümü: ${flat(ompVer)} (19.8.14+ / 19.x gerekir).`, `Unsupported OMP version: ${flat(ompVer)} (requires 19.8.14+ / 19.x).`),
      fix: t(lang, 'Oh My Pi 19.8.14+ (19.x) sürümüne güncelleyin.', 'Upgrade Oh My Pi to 19.8.14+ (19.x).'),
    });
  } else if (compatError) {
    checks.push({
      id: 'omp-version',
      label: t(lang, 'OMP sürümü', 'OMP version'),
      status: 'fail',
      summary: flat(compatError),
      fix: t(lang, 'OMP 19.8.14+ (19.x) oturum ortamını kontrol edin.', 'Verify your OMP 19.8.14+ (19.x) session environment.'),
    });
  } else {
    checks.push({
      id: 'omp-version',
      label: t(lang, 'OMP sürümü', 'OMP version'),
      status: 'ok',
      summary: `OMP ${flat(ompVer)} (19.x)`,
    });
  }

  // Load config safely once so malformed swarm.json never aborts remaining checks.
  let settings: ReturnType<typeof loadSettings> | undefined;
  let configErr: string | undefined;
  try {
    settings = loadSettings(ctx);
  } catch (error) {
    configErr = flat(error instanceof Error ? error.message : String(error));
  }

  // 2. host-capabilities
  const hasExternal = 'getExternalTool' in ctx && typeof (ctx as { getExternalTool?: unknown }).getExternalTool === 'function';
  const hasMouse = Boolean(ctx.ui && 'supportsRowsMouse' in ctx.ui && (ctx.ui as { supportsRowsMouse?: unknown }).supportsRowsMouse);
  const needsPatched = Boolean(settings && (settings.config.extraTools.length > 0 || settings.config.compactionConfigured));
  if (hasExternal) {
    checks.push({
      id: 'host-capabilities',
      label: t(lang, 'Host yetenekleri', 'Host capabilities'),
      status: 'ok',
      summary: t(lang,
        `Yamalı omp-swarm host etkin (harici araç köprüsü${hasMouse ? ', tekerlek desteği' : ''}).`,
        `Patched omp-swarm host active (external tool bridge${hasMouse ? ', mouse wheel support' : ''}).`),
    });
  } else if (needsPatched) {
    checks.push({
      id: 'host-capabilities',
      label: t(lang, 'Host yetenekleri', 'Host capabilities'),
      status: 'fail',
      summary: t(lang,
        'extraTools veya compaction.model yapılandırılmış, ancak stok OMP çalışıyor.',
        'extraTools or compaction.model is configured, but stock OMP is running.'),
      fix: t(lang, 'omp-swarm başlatıcısı ile çalıştırın (tam kurulum).', 'Launch with omp-swarm (full installation).'),
    });
  } else {
    checks.push({
      id: 'host-capabilities',
      label: t(lang, 'Host yetenekleri', 'Host capabilities'),
      status: 'warn',
      summary: t(lang,
        'Stok OMP host (eklenti çalışır; extraTools, compaction.model ve fare tekerleği için omp-swarm gerekir).',
        'Stock OMP host (standard plugin works; extraTools, compaction.model, and mouse wheel require omp-swarm).'),
    });
  }

  // 3. config
  const trusted = typeof ctx.isProjectTrusted === 'function' ? ctx.isProjectTrusted() : false;
  if (settings) {
    const { config, path, projectPath } = settings;
    const roleCount = Object.keys(config.models).length;
    const checkCount = Object.keys(config.checks).length;
    const presetCount = countPresets(config);
    const budgetCount = countBudgets(config);
    const trustLabel = trusted ? t(lang, 'güvenilir', 'trusted') : t(lang, 'güvenilmeyen', 'untrusted');
    const details = [`${t(lang, 'Profil', 'Profile')}: ${flat(path)}`];
    if (projectPath) details.push(`${t(lang, 'Proje', 'Project')}: ${flat(projectPath)} (${trustLabel})`);
    else details.push(`${t(lang, 'Proje', 'Project')}: ${trustLabel}`);
    checks.push({
      id: 'config',
      label: t(lang, 'Yapılandırma', 'Configuration'),
      status: 'ok',
      summary: t(lang,
        `maxWorkers=${config.maxWorkers}, ${roleCount} rol, ${checkCount} kontrol, ${presetCount} preset, ${budgetCount} bütçe`,
        `maxWorkers=${config.maxWorkers}, ${roleCount} roles, ${checkCount} checks, ${presetCount} presets, ${budgetCount} budgets`),
      detail: details.join(' · '),
    });
  } else {
    checks.push({
      id: 'config',
      label: t(lang, 'Yapılandırma', 'Configuration'),
      status: 'fail',
      summary: configErr || t(lang, 'swarm.json okunamadı.', 'Could not load swarm.json.'),
      fix: '/swarm config edit',
    });
  }

  // 4. check-binaries
  if (!settings) {
    checks.push({
      id: 'check-binaries',
      label: t(lang, 'Kontrol ikilileri', 'Check binaries'),
      status: 'warn',
      summary: t(lang, 'Yapılandırma geçersiz olduğu için atlandı.', 'Skipped because configuration is invalid.'),
    });
  } else {
    const entries = Object.entries(settings.config.checks);
    if (!entries.length) {
      checks.push({
        id: 'check-binaries',
        label: t(lang, 'Kontrol ikilileri', 'Check binaries'),
        status: 'ok',
        summary: t(lang, 'Yapılandırılmış kontrol komutu yok.', 'No check presets configured.'),
      });
    } else {
      const missing: string[] = [];
      const seenMissing = new Set<string>();
      for (const [name, argv] of entries) {
        const bin = argv[0];
        const found = deps?.which ? await deps.which(bin) : defaultWhich(ctx.cwd, bin);
        if (!found) {
          const label = `${name} (${bin})`;
          if (!seenMissing.has(label)) {
            seenMissing.add(label);
            missing.push(label);
          }
        }
      }
      if (missing.length) {
        checks.push({
          id: 'check-binaries',
          label: t(lang, 'Kontrol ikilileri', 'Check binaries'),
          status: 'fail',
          summary: t(lang,
            `Eksik ikililer: ${flat(missing.join(', '))}`,
            `Missing binaries: ${flat(missing.join(', '))}`),
          fix: t(lang, 'Eksik araçları kurun veya swarm.json checks ayarını güncelleyin.', 'Install the missing tools or update checks in swarm.json.'),
        });
      } else {
        checks.push({
          id: 'check-binaries',
          label: t(lang, 'Kontrol ikilileri', 'Check binaries'),
          status: 'ok',
          summary: t(lang,
            `${entries.length} yapılandırılmış kontrol ikilisi bulundu.`,
            `All ${entries.length} configured check binaries found.`),
        });
      }
    }
  }

  // 5. git
  const gitInfo = deps?.gitVersion ? await deps.gitVersion(ctx.cwd) : await defaultGitVersion(ctx.cwd);
  const parsedGit = gitInfo.version ? parseGitVersion(gitInfo.version) : undefined;
  if (!gitInfo.version || gitInfo.error === 'ENOENT') {
    checks.push({
      id: 'git',
      label: 'Git',
      status: 'fail',
      summary: t(lang, 'Git kurulu değil veya çalıştırılamıyor.', 'Git is not installed or could not be executed.'),
      fix: t(lang, 'Git 2.38+ kurun.', 'Install Git 2.38+.'),
    });
  } else {
    const mergeTreeOk = parsedGit ? (parsedGit.major > 2 || (parsedGit.major === 2 && parsedGit.minor >= 38)) : false;
    const verLabel = `Git ${flat(parsedGit?.text ?? gitInfo.version)}`;
    if (!mergeTreeOk) {
      checks.push({
        id: 'git',
        label: 'Git',
        status: 'warn',
        summary: t(lang,
          `${verLabel} (< 2.38; merge-tree çakışma önizlemesi kullanılamaz${gitInfo.inRepo ? '' : ', Git deposu dışında'}).`,
          `${verLabel} (< 2.38; merge-tree conflict preview unavailable${gitInfo.inRepo ? '' : ', outside Git repo'}).`),
        fix: t(lang, 'Çakışma önizlemesi için Git 2.38+ sürümüne güncelleyin.', 'Upgrade to Git 2.38+ for merge-tree conflict preview.'),
      });
    } else if (!gitInfo.inRepo) {
      checks.push({
        id: 'git',
        label: 'Git',
        status: 'warn',
        summary: t(lang,
          `${verLabel} · Git deposu dışında (/swarm diff ve kanıt parmak izi kullanılamaz).`,
          `${verLabel} · Outside a Git repository (/swarm diff and workspace fingerprinting unavailable).`),
      });
    } else {
      checks.push({
        id: 'git',
        label: 'Git',
        status: 'ok',
        summary: t(lang,
          `${verLabel} · Git deposu içinde (merge-tree --write-tree destekli).`,
          `${verLabel} · Inside Git repository (merge-tree --write-tree supported).`),
      });
    }
  }

  // 6. models
  const selected = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const available = (ctx.models?.list?.() ?? []).map(m => `${m.provider}/${m.id}`);
  const configuredIds = settings ? configuredModelIds(settings.config) : [];
  const missingModels = configuredIds.filter(id => !modelAvailable(id, available));
  if (missingModels.length) {
    checks.push({
      id: 'models',
      label: t(lang, 'Modeller', 'Models'),
      status: 'fail',
      summary: t(lang,
        `Yapılandırılmış ancak erişilemeyen modeller: ${flat(missingModels.join(', '))}`,
        `Configured models unavailable: ${flat(missingModels.join(', '))}`),
      detail: t(lang,
        `Seçili: ${selected ?? 'yok'} · Kullanılabilir: ${available.length}`,
        `Selected: ${selected ?? 'none'} · Available: ${available.length}`),
      fix: t(lang, '/swarm config edit ile modelleri güncelleyin veya sağlayıcı kimlik bilgilerini kontrol edin.',
        'Update models with /swarm config edit or check provider credentials.'),
    });
  } else if (!selected) {
    checks.push({
      id: 'models',
      label: t(lang, 'Modeller', 'Models'),
      status: 'warn',
      summary: t(lang,
        `Seçili model yok (${available.length} model kullanılabilir).`,
        `No model selected (${available.length} available).`),
      fix: '/model',
    });
  } else {
    checks.push({
      id: 'models',
      label: t(lang, 'Modeller', 'Models'),
      status: 'ok',
      summary: t(lang,
        `Seçili: ${flat(selected)} (${available.length} model kullanılabilir).`,
        `Selected: ${flat(selected)} (${available.length} available).`),
    });
  }

  const overall: DoctorStatus = checks.some(c => c.status === 'fail')
    ? 'fail'
    : checks.some(c => c.status === 'warn')
      ? 'warn'
      : 'ok';

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    language: lang,
    overall,
    checks,
  };
}

export function formatDoctor(report: DoctorReport, lang: Language = report.language, color = false): string {
  const style = (tone: Parameters<typeof paint>[0], text: string) => (color ? paint(tone, text) : text);
  const badge = (status: DoctorStatus) => {
    if (status === 'ok') return style('mint', '[OK]');
    if (status === 'warn') return style('gold', '[WARN]');
    return style('red', '[FAIL]');
  };
  const overallLabel = report.overall === 'ok'
    ? t(lang, 'Sağlıklı', 'Healthy')
    : report.overall === 'warn'
      ? t(lang, 'Uyarılar var', 'Warnings')
      : t(lang, 'Sorunlar bulundu', 'Issues found');

  const lines: string[] = [
    style('accent', `${t(lang, 'Swarm Doktor', 'Swarm Doctor')} · ${overallLabel}`),
    '',
  ];
  for (const check of report.checks) {
    lines.push(`${badge(check.status)} ${check.label} — ${check.summary}`);
    if (check.detail) lines.push(`       ${style('dim', check.detail)}`);
    if (check.fix) lines.push(`       ${style('blue', `${t(lang, 'Öneri', 'Fix')}: ${check.fix}`)}`);
  }
  const okCount = report.checks.filter(c => c.status === 'ok').length;
  const warnCount = report.checks.filter(c => c.status === 'warn').length;
  const failCount = report.checks.filter(c => c.status === 'fail').length;
  lines.push('', style('dim', t(lang,
    `Özet: ${okCount} tamam · ${warnCount} uyarı · ${failCount} hata`,
    `Summary: ${okCount} ok · ${warnCount} warn · ${failCount} fail`)));
  return lines.join('\n');
}

export async function openDoctor(
  ctx: ExtensionContext,
  lang: Language = 'en',
  deps?: DoctorDeps,
): Promise<DoctorReport> {
  const report = await runDoctor(ctx, lang, deps);
  if (ctx.mode !== 'tui') {
    const level = report.overall === 'fail' ? 'error' : report.overall === 'warn' ? 'warning' : 'info';
    ctx.ui.notify(formatDoctor(report, lang, false), level);
    return report;
  }

  const rawLines = formatDoctor(report, lang, true).split('\n');
  const header = rawLines[0] ?? paint('accent', t(lang, 'Swarm Doktor', 'Swarm Doctor'));
  const bodyLines = rawLines.slice(2);
  await ctx.ui.custom<void>((ui, _theme, _keys, done) => {
    let top = 0;
    let columns = 0;
    let rows: string[] = [];
    const page = () => Math.max(1, ui.size().rows - 3);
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
          rows = bodyLines.flatMap(line => line ? wrapChars(line, Math.max(1, width)) : ['']);
        }
        const height = ui.size().rows;
        const size = page();
        top = clamp(top, rows.length - size);
        const frame = [
          header,
          '',
          ...rows.slice(top, top + size),
        ];
        while (frame.length < height - 1) frame.push('');
        frame.push(paint('dim', t(lang, '↑↓ kaydır · PageUp/PageDown · Esc kapat', '↑↓ scroll · PageUp/PageDown · Esc close')));
        return frame.slice(0, height).map(line => truncate(line, width, '…'));
      },
    };
  }, { overlay: true, fullscreen: true });

  return report;
}
