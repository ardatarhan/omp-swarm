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
    ctx.ui?.notify(`${t(lang, 'Kesilen veya bütçede duraklatılan iş için kullanıcı onayı gerekli.', 'User approval is required to resume interrupted or budget-paused work.')} ${usage}`, 'info');
    return;
  }
  const isInterrupted = (m: Member) => m.interrupted && m.state !== 'killed' && m.state !== 'paused';
  const isBudgetPaused = (m: Member) => !!m.budget && m.state === 'paused';
  const candidates = swarm.board.roster.filter(m =>
    m.name !== 'coordinator' && !observer(m.name) && (isInterrupted(m) || isBudgetPaused(m)));
  const targets = name ? candidates.filter(m => m.name === name.toLowerCase()) : candidates;
  if (!targets.length) {
    ctx.ui.notify(`${t(lang, 'Bu adla kesilen veya bütçede duraklatılan işçi yok.', 'No interrupted or budget-paused worker with that name.')} ${usage}`, 'info');
    return;
  }
  const hasBudget = targets.some(isBudgetPaused);
  const hasInterrupted = targets.some(isInterrupted);
  const list = targets.map(m => {
    const checkpoint = lastCheckpoint(swarm.board, m.name);
    const details: string[] = [];
    if (isBudgetPaused(m) && m.budget) {
      const scope = m.budget.scope === 'role' ? t(lang, 'rol', 'role') : t(lang, 'ekip', 'team');
      const metric = m.budget.metric === 'tokens' ? 'token' : t(lang, 'tur', 'turns');
      details.push(`${scope} ${metric} ${m.budget.used}/${m.budget.limit}`);
    } else {
      details.push(t(lang, 'kesildi', 'interrupted'));
    }
    if (checkpoint) details.push(checkpoint.name);
    return `@${m.name} (${details.join(', ')})`;
  }).join(', ');
  const title = hasBudget && !hasInterrupted
    ? t(lang, 'Bütçe duraklatmasını sürdür?', 'Resume budget-paused work?')
    : hasBudget
      ? t(lang, 'Kesilen ve bütçede duraklatılan işi sürdür?', 'Resume interrupted and budget-paused work?')
      : t(lang, 'Kesilen işi sürdür?', 'Resume interrupted work?');
  const budgetNote = hasBudget
    ? t(lang, ' Bütçe sınırındaki işçiler için ek bütçe tanımlanacaktır.', ' Extra budget allowance will be granted for budget-paused workers.')
    : '';
  const ok = await ctx.ui.confirm(
    title,
    t(lang, 'Seçilen işçiler için devam edilecek: ', 'Selected workers will be resumed: ') + list + budgetNote,
  );
  if (!ok) return;
  const interruptedInstruction = t(lang,
    'İş yarıda kesildi. Önce çalışma alanındaki kısmi değişiklikleri ve son checkpoint\'i incele; tamamlandığı kanıtlanmayan adımı yapılmış sayma, eski araç çağrılarını körlemesine tekrarlama.',
    'Work was cut off mid-turn. First inspect the partial changes in your workspace and the last checkpoint; do not count a step whose completion is unproven as done, and do not blindly repeat old tool calls.');
  const budgetInstruction = t(lang,
    'Bütçe sınırında duraklatılmıştın; kullanıcı ek bütçeyle devam onayı verdi. Kaldığın yerden devam et ve tamamlanmış araç çağrılarını tekrarlama.',
    'You were paused at a budget limit; the user granted extra budget to continue. Resume from where you left off without repeating completed tool calls.');
  for (const m of targets) {
    const assignment = currentAssignment(swarm.board, m);
    const checkpoint = lastCheckpoint(swarm.board, m.name);
    const summary = checkpoint
      ? `\n${t(lang, 'Son checkpoint', 'Last checkpoint')} "${checkpoint.name}": ${checkpoint.summary}`
      : '';
    if (isBudgetPaused(m)) {
      swarm.resumeBudget(m, `${assignment}\n\n${budgetInstruction}${summary}`);
    } else {
      swarm.resumeTurn(m, `${assignment}\n\n${interruptedInstruction}${summary}`);
    }
  }
}
