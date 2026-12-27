import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { address, completions, parse, toolDelta } from './src/commands.ts';
import { Dashboard, openBrowser } from './src/dashboard.ts';
import { openDiff } from './src/diff.ts';
import { compatible } from './src/host.ts';
import { branchWriter } from './src/journal.ts';
import { Swarm } from './src/swarm.ts';
import { coordinatorTools } from './src/tools.ts';
import { openBoard, widget } from './src/ui.ts';

const tray = 'omp-swarm';

export default function activate(pi: ExtensionAPI) {
  let current: Swarm | undefined;
  let dashboard: Dashboard | undefined;
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  let outgoing: string | undefined;
  let persist: Swarm['board']['save'] | undefined;
  let closing = Promise.resolve();
  let owned: string[] = [];
  let changing = Promise.resolve();

  const tools = coordinatorTools(pi, () => {
    if (!current?.active || current.board.completed) throw new Error('Önce /swarm <görev> ile bir görev başlatın.');
    return current;
  });
  const names = tools.map(t => t.name);
  for (const tool of tools) pi.registerTool(tool);

  function setTools(enable: boolean) {
    const apply = async () => {
      const before = pi.getActiveTools();
      const next = toolDelta(before, names, enable, owned);
      if (next.active.length !== before.length) await pi.setActiveTools(next.active);
      owned = next.owned;
    };
    changing = changing.then(apply, apply);
    return changing;
  }

  function identity(swarm: Swarm) {
    const manager = swarm.ctx.sessionManager;
    return JSON.stringify([manager.getSessionId(), swarm.board.id, manager.getLeafId()]);
  }

  function attach(swarm: Swarm) {
    const { ctx, board } = swarm;
    persist = board.save;
    dashboard = new Dashboard(swarm);
    let completed = board.completed;
    unsubscribe?.();
    unsubscribe = board.subscribe(() => {
      const resumed = completed && !board.completed;
      completed = board.completed;
      // @worker and Agent Hub follow-ups can resume without a slash command.
      if (resumed && swarm.active && current === swarm && !compatible(swarm.ctx)) {
        void setTools(true).catch(() => ctx.ui.notify('Ekip araçları etkinleştirilemedi.', 'error'));
      }
    });
    if (ctx.mode === 'tui' && swarm.active) {
      ctx.ui.setWidget(tray, ui => {
        const dispose = board.subscribe(() => ui.requestRender());
        return { render: (width: number) => [widget(board, width)], dispose };
      }, { placement: 'belowEditor' });
    }
  }

  function beforeNavigation(_: unknown, ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main' || !current || !persist) return;
    outgoing = identity(current);
    current.board.save = branchWriter(ctx.sessionManager, persist);
  }

  async function release(reloadKey?: string) {
    const old = current;
    const server = dashboard;
    unsubscribe?.();
    unsubscribe = undefined;
    current = dashboard = undefined;
    outgoing = persist = undefined;
    if (!old) return closing;
    old.board.save = () => {};
    if (old.ctx.mode === 'tui') old.ctx.ui.setWidget(tray, undefined);
    const id = old.active ? reloadKey : undefined;
    closing = Promise.all([closing, server?.close(id), old.dispose()]).then(() => undefined);
    return closing;
  }

  async function bind(ctx: ExtensionContext, reload = false) {
    if (ctx.agent.kind !== 'main') return;
    const ticket = ++generation;
    const sameTip = reload && current && outgoing === identity(current);
    await release(sameTip ? outgoing : undefined);
    if (ticket !== generation) return;
    const swarm = current = new Swarm(pi, ctx);
    attach(swarm);
    const enabled = swarm.active && !swarm.board.completed && !compatible(ctx);
    if (enabled || owned.length) await setTools(enabled);
    if (current !== swarm || !swarm.active) return;
    const url = await dashboard?.resume(identity(swarm));
    if (url && current === swarm) ctx.ui.notify(url, 'info');
  }

  pi.on('session_start', (_e, ctx) => bind(ctx));
  pi.on('session_before_switch', beforeNavigation);
  pi.on('session_before_tree', beforeNavigation);
  pi.on('session_before_branch', beforeNavigation);
  pi.on('session_switch', (e, ctx) => bind(ctx, e.reason === 'resume' && !!e.previousSessionFile &&
    e.previousSessionFile === ctx.sessionManager.getSessionFile()));
  pi.on('session_tree', (_e, ctx) => bind(ctx));
  pi.on('session_branch', (_e, ctx) => bind(ctx));
  pi.on('session_clear', (_e, ctx) => bind(ctx));
  pi.on('session_shutdown', async (_e, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    generation++;
    await release(current && identity(current));
  });

  pi.registerCommand('swarm', {
    description: 'Bir ekip başlat veya yönet: <görev> · board · agents · diff · web · web stop · stop',
    getArgumentCompletions: completions,
    async handler(args, ctx) {
      if (ctx.agent.kind !== 'main') return;
      const request = parse(args);
      if (request.action === 'prompt') {
        if (ctx.mode === 'tui') ctx.ui.setEditorText('/swarm ');
        else ctx.ui.notify('/swarm <görev>', 'info');
        return;
      }
      if (request.action === 'diff') return openDiff(ctx);
      if (!current) await bind(ctx);
      let swarm = current;
      if (!swarm) return;
      switch (request.action) {
        case 'board': case 'agents':
          if (!swarm.board.goal) return ctx.ui.notify('Kayıtlı ekip yok. /swarm <görev>', 'info');
          return openBoard(ctx, swarm, request.action === 'agents' ? 'agents' : undefined);
        case 'web stop':
          await dashboard?.close();
          return ctx.ui.notify('Web paneli kapalı.', 'info');
        case 'web': {
          if (!swarm.active) return ctx.ui.notify('Önce /swarm <görev> ile ekip başlatın.', 'info');
          const url = await dashboard?.open();
          if (url && current === swarm) {
            ctx.ui.notify(url, 'info');
            if (ctx.mode === 'tui') openBrowser(url);
          }
          return;
        }
        case 'stop': {
          if (!swarm.active) return ctx.ui.notify('Etkin ekip yok.', 'info');
          if (ctx.hasUI && !await ctx.ui.confirm('Ekibi durdur?', 'Çalışan ajanlar duracak. Geçmiş ve dosya değişiklikleri korunacak.')) return;
          if (current !== swarm) return;
          if (ctx.mode === 'tui') ctx.ui.setWidget(tray, undefined);
          await Promise.all([dashboard?.close(), swarm.stop(), setTools(false)]);
          return ctx.ui.notify('Ekip durdu. Geçmiş: /swarm board', 'info');
        }
        case 'start': {
          const problem = compatible(ctx);
          if (problem) return ctx.ui.notify(problem, 'error');
          if (!ctx.model) return ctx.ui.notify('Önce /model ile bir model seçin.', 'error');
          if (!swarm.active && !ctx.isIdle()) return ctx.ui.notify('Önce mevcut turu tamamlayın.', 'warning');
          const registered = new Set(pi.getAllTools().map(t => t.name));
          const disabled = names.filter(n => !registered.has(n));
          if (disabled.length) return ctx.ui.notify(`Bu profilde kapalı araçlar: ${disabled.join(', ')}`, 'error');
          if (swarm.board.done) {
            await release();
            swarm = current = new Swarm(pi, ctx);
          }
          const fresh = !swarm.active;
          swarm.ctx = ctx;
          swarm.allowNarrator = /(?:^|[\s"'`“‘(])@?narrator(?![\p{L}\p{N}_-])/iu.test(request.goal);
          await setTools(true);
          if (current !== swarm) return;
          try {
            await swarm.start(request.goal);
            if (current !== swarm) return;
            if (fresh) attach(swarm);
            await pi.sendUserMessage(`Swarm görevi: ${request.goal}`, { deliverAs: 'steer' });
          } catch (error) {
            if (current === swarm && !swarm.active) await setTools(false);
            throw error;
          }
        }
      }
    },
  });

  pi.on('input', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !current?.active || event.source === 'extension') return;
    const to = address(event.text);
    if (!to || !current.board.members.has(to.name)) {
      if (!event.text.startsWith('/')) current.userInput();
      return;
    }
    if (event.images?.length) ctx.ui.notify('Özel mesajda yalnızca metin gönderilebilir.', 'warning');
    else if (current.direct(to.name, to.text)) ctx.ui.notify(`@${to.name} için özel ileti sıraya alındı.`, 'info');
    else ctx.ui.notify(`@${to.name} bu mesajı alamıyor.`, 'warning');
    return { handled: true };
  });

  pi.on('agent_start', (_event, ctx) => {
    if (ctx.agent.kind === 'main') current?.coordinatorTurn(true);
  });
  pi.on('before_agent_start', async (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !current?.active || current.board.completed || compatible(ctx)) return;
    const owner = current;
    await changing;
    if (current !== owner || !owner.active || owner.board.completed) return;
    current.ctx = ctx;
    const prompt = current.coordinatorPrompt();
    if (!event.systemPrompt.includes(prompt)) return { systemPrompt: [...event.systemPrompt, prompt] };
  });
  pi.on('session_stop', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !current?.active || current.board.completed || event.signal.aborted) return;
    if (current.board.dispatch !== 'pending' || event.stop_hook_active || compatible(ctx)) return;
    current.board.record({ type: 'dispatch', state: 'warned' });
    return { continue: true, additionalContext: 'Henüz işçi atanmadı. swarm add ile bir işçi ata ya da mevcut işçiye post_to_board aracında @isim ile görev ver.' };
  });
  pi.on('agent_end', async (_event, ctx) => {
    if (ctx.agent.kind !== 'main' || !current?.active) return;
    current.coordinatorTurn(false);
    if (current.board.completed && owned.length) await setTools(false);
  });
}
