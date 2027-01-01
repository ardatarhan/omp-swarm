import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { truncate, wrapChars } from '@oh-my-pi/pi-tui/text/width';
import { clamp, flat, keyPress, movement, paint } from './agent-detail.ts';
import { defaultProfile, loadSettings } from './config.ts';
import { t, type Language } from './language.ts';
import { editProfile, formatProfile } from './profile.ts';

export function configError(ctx: ExtensionContext, error: unknown) {
  ctx.ui.notify(`${flat(error instanceof Error ? error.message : String(error))} · /swarm config edit`, 'error');
}

export async function showConfig(ctx: ExtensionContext, settings: ReturnType<typeof loadSettings>, lang: Language) {
  const { path, projectPath, config, language } = settings;
  const title = t(lang, 'Swarm ayarları', 'Swarm configuration');
  const rootCaps = [
    ...(config.maxTokens !== undefined ? [`maxTokens: ${config.maxTokens}`] : []),
    ...(config.maxTurns !== undefined ? [`maxTurns: ${config.maxTurns}`] : []),
  ];
  const content = [
    `${t(lang, 'Profil', 'Profile')}  ${flat(path)}`,
    ...(projectPath ? [`${t(lang, 'Proje', 'Project')}  ${flat(projectPath)}`] : []),
    '', `language: ${language}     maxWorkers: ${config.maxWorkers}`,
    ...(rootCaps.length ? [rootCaps.join('     ')] : []),
    `extraTools: ${JSON.stringify(config.extraTools)}`,
    '', t(lang, 'Etkin roller', 'Effective roles'),
  ];
  for (const [name, role] of Object.entries(config.models)) {
    const fields = Object.entries(role).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
    content.push(flat(`${name}  ·  ${fields.join('  ·  ') || '—'}`));
  }
  if (!Object.keys(config.models).length) content.push(t(lang, 'Koordinatörün modeli', 'Coordinator model'));
  if (config.profileLimits) {
    content.push('', t(lang, 'Ortak profil sınırları', 'Shared profile limits'));
    for (const [name, role] of Object.entries(config.profileLimits)) if (role.max) content.push(`${name} · max: ${role.max}`);
  }
  if (config.compactionConfigured) {
    const requirement = t(lang, 'omp-swarm gerekir', 'requires omp-swarm');
    content.push('', `compaction.model (${requirement}): ${flat(JSON.stringify(config.compactionModels))}`);
  }
  if (Object.keys(config.checks).length) {
    content.push('', t(lang, 'Doğrulama komutları (checks)', 'Verified checks (checks)'));
    for (const [name, argv] of Object.entries(config.checks)) {
      content.push(flat(`${name}  ·  ${JSON.stringify(argv)}`));
    }
  }
  if (Object.keys(config.presets).length) {
    content.push('', t(lang, 'Ekip şablonları (presets)', 'Team presets (presets)'));
    for (const [name, preset] of Object.entries(config.presets)) {
      const roster = preset.members.map(m =>
        `${m.name}${m.count && m.count > 1 ? `×${m.count}` : ''}${m.readOnly ? ' [ro]' : ''}`).join(', ');
      const caps = [
        ...(preset.maxWorkers !== undefined ? [`maxWorkers: ${preset.maxWorkers}`] : []),
        ...(preset.maxTokens !== undefined ? [`maxTokens: ${preset.maxTokens}`] : []),
        ...(preset.maxTurns !== undefined ? [`maxTurns: ${preset.maxTurns}`] : []),
      ];
      const checks = preset.checks?.length ? `checks: ${preset.checks.join(', ')}` : '';
      content.push(flat([name, roster, ...caps, ...(checks ? [checks] : [])].join('  ·  ')));
    }
  }
  if (ctx.mode !== 'tui') return ctx.ui.notify([title, ...content].join('\n'), 'info');
  await ctx.ui.custom<void>((ui, _theme, _keys, done) => {
    let top = 0, columns = 0;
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
          rows = content.flatMap(line => line ? wrapChars(line, Math.max(1, width)) : ['']);
        }
        top = clamp(top, rows.length - page());
        const keys = t(lang, 'Esc kapat', 'Esc close') + '  ·  ↑↓  ·  /swarm config edit  ·  /swarm config reset';
        return [paint('accent', truncate(title, width, '…')), '', ...rows.slice(top, top + page()), paint('dim', truncate(keys, width, '…'))];
      },
    };
  }, { overlay: true, fullscreen: true });
}

export async function changeConfig(ctx: ExtensionContext, profile: string, action: string, lang: Language) {
  if (action !== 'edit' && action !== 'reset') {
    ctx.ui.notify(t(lang, 'Kullanım: ', 'Usage: ') + '/swarm config [edit|reset]', 'warning');
    return;
  }
  if (!ctx.hasUI) {
    ctx.ui.notify(t(lang, 'Ayarları değiştirmek için etkileşimli oturum gerekir.', 'Changing settings requires an interactive session.'), 'error');
    return;
  }
  return editProfile(profile, async text => {
    if (action === 'edit') return ctx.ui.editor(t(lang, 'swarm.json düzenle', 'Edit swarm.json') + ` · ${flat(profile)}`, text);
    const confirmed = await ctx.ui.confirm(t(lang, 'Swarm ayarları sıfırlansın mı?', 'Reset Swarm configuration?'),
      t(lang, 'Tüm projeler için profil ayarları değişecek. Proje dosyaları korunacak.',
        'Replace your profile settings for all projects? Project files will not change.') + `\n${flat(profile)}/swarm.json`);
    return confirmed ? formatProfile(defaultProfile()) : undefined;
  });
}
