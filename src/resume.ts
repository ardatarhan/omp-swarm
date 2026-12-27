import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { observer, type Board, type Member } from './board.ts';
import { anchorOf } from './context.ts';
import { t, type Language } from './language.ts';
import { currentAssignment } from './overview.ts';
import type { Swarm } from './swarm.ts';

export function lastCheckpoint(board: Board, name: string) {
  const log = board.history.get(name) ?? [];
  for (let i = log.length - 1; i >= 0; i--) {
    if ('swarmPrivate' in log[i]) continue;
    const anchor = anchorOf(log[i]);
    if (anchor) return anchor;
  }
  return undefined;
}

/** User-initiated /swarm resume handler: never starts a turn without explicit UI confirmation. */
export async function resumeCommand(
  ctx: ExtensionContext,
  swarm: Swarm,
  name: string | undefined,
  lang: Language,
): Promise<void> {
  if (ctx.agent.kind !== 'main') return;
  const usage = t(lang, 'Kullanım: /swarm resume [isim]', 'Usage: /swarm resume [name]');
  if (!ctx.hasUI || !ctx.ui || typeof ctx.ui.confirm !== 'function') {
    ctx.ui?.notify(`${t(lang, 'Kesilen iş için kullanıcı onayı gerekli.', 'User approval is required for interrupted work.')} ${usage}`, 'info');
    return;
  }
  const candidates = swarm.board.roster.filter(m => m.interrupted && m.state !== 'killed' && m.state !== 'paused' &&
    m.name !== 'coordinator' && !observer(m.name));
  const targets = name ? candidates.filter(m => m.name === name.toLowerCase()) : candidates;
  if (!targets.length) {
    ctx.ui.notify(`${t(lang, 'Bu adla kesilen işçi yok.', 'No interrupted worker with that name.')} ${usage}`, 'info');
    return;
  }
  const list = targets.map(m => {
    const checkpoint = lastCheckpoint(swarm.board, m.name);
    return `@${m.name}${checkpoint ? ` (${checkpoint.name})` : ''}`;
  }).join(', ');
  const ok = await ctx.ui.confirm(
    t(lang, 'Kesilen işi sürdür?', 'Resume interrupted work?'),
    t(lang, 'Seçilen kesilen işçiler için birer yeni tur açılacak: ', 'One fresh turn will be opened for each selected interrupted worker: ') + list,
  );
  if (!ok) return;
  const instruction = t(lang,
    'İş yarıda kesildi. Önce çalışma alanındaki kısmi değişiklikleri ve son checkpoint\'i incele; tamamlandığı kanıtlanmayan adımı yapılmış sayma, eski araç çağrılarını körlemesine tekrarlama.',
    'Work was cut off mid-turn. First inspect the partial changes in your workspace and the last checkpoint; do not count a step whose completion is unproven as done, and do not blindly repeat old tool calls.');
  for (const m of targets) {
    const assignment = currentAssignment(swarm.board, m);
    const checkpoint = lastCheckpoint(swarm.board, m.name);
    const summary = checkpoint
      ? `\n${t(lang, 'Son checkpoint', 'Last checkpoint')} "${checkpoint.name}": ${checkpoint.summary}`
      : '';
    swarm.resumeTurn(m, `${assignment}\n\n${instruction}${summary}`);
  }
}
