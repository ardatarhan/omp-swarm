import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { getAgentDir } from '@oh-my-pi/pi-utils/dirs';
import { languageModes, resolveLanguage, t, type LanguageMode } from './src/language.ts';
import { loadSettings } from './src/config.ts';
import { changeConfig, configError, showConfig } from './src/config-ui.ts';
import { initializeProfile, setProfileLanguage } from './src/profile.ts';
import { address, completions, parse, toolDelta } from './src/commands.ts';
import { dispatchBlock, mountControls } from './src/controls.ts';
import { Dashboard, openBrowser } from './src/dashboard.ts';
import { openDiff } from './src/diff.ts';
import { compatible, requireSwarmHost } from './src/host.ts';
import { branchWriter } from './src/journal.ts';
import { Swarm } from './src/swarm.ts';
import { coordinatorTools } from './src/tools.ts';
import { openBoard } from './src/ui.ts';

export default function activate(pi: ExtensionAPI) {
  let current: Swarm | undefined;
  let dashboard: Dashboard | undefined;
  let unsubscribe: (() => void) | undefined;
  let boardDialog: AbortController | undefined;
  let childView = false;
  let generation = 0;
  let outgoing: string | undefined;
  let persist: Swarm['board']['save'] | undefined;
  let closing = Promise.resolve();
  let owned: string[] = [];
  let changing = Promise.resolve();
  const profile = getAgentDir();
  let languageMode: LanguageMode = 'en';
  const language = () => current?.board.language ?? resolveLanguage(languageMode, '');
  function applyLanguage(mode: LanguageMode) {
    languageMode = mode;
    current?.setLanguage(mode);
  }

  const tools = coordinatorTools(pi, () => {
    if (!current?.active || current.board.completed) throw new Error(t(language(),
      'Önce /swarm <görev> ile bir görev başlatın.', 'Start a task with /swarm <goal> first.'));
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

  async function showBoard(ctx: ExtensionContext, swarm: Swarm, focus?: 'agents') {
    if (boardDialog) return;
    const dialog = boardDialog = new AbortController();
    try {
      await openBoard(ctx, swarm, focus, dialog.signal);
    } catch (error) {
      if (!dialog.signal.aborted) throw error;
    } finally {
      if (boardDialog === dialog) boardDialog = undefined;
    }
  }

  function detach() {
    unsubscribe?.();
    unsubscribe = undefined;
    boardDialog?.abort();
    boardDialog = undefined;
  }

  function attach(swarm: Swarm) {
    const { ctx, board } = swarm;
    persist = board.save;
    dashboard = new Dashboard(swarm);
    let completed = board.completed;
    detach();
    const watch = board.subscribe(() => {
      const resumed = completed && !board.completed;
      completed = board.completed;
      // @worker and Agent Hub follow-ups can resume without a slash command.
      if (resumed && swarm.active && current === swarm && !compatible(swarm.ctx)) {
        void setTools(true).catch(() => ctx.ui.notify(t(board.language, 'Ekip araçları etkinleştirilemedi.', 'Could not enable team tools.'), 'error'));
      }
    });
    const controls = ctx.mode === 'tui' && swarm.active
      ? mountControls(board, ctx.ui, pi.getShortcutConflict,
        () => !childView && !boardDialog && current === swarm && swarm.active,
        () => { void showBoard(ctx, swarm).catch(() => ctx.ui.notify(t(board.language,
          'Swarm panosu açılamadı.', 'Could not open the Swarm board.'), 'error')); })
      : undefined;
    unsubscribe = () => {
      watch();
      controls?.();
    };
  }

  function beforeNavigation(_: unknown, ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main' || !current || !persist) return;
    outgoing = identity(current);
    current.board.save = branchWriter(ctx.sessionManager, persist);
  }

  async function release(reloadKey?: string) {
    const old = current;
    const server = dashboard;
    detach();
    current = dashboard = undefined;
    outgoing = persist = undefined;
    if (!old) return closing;
    old.board.save = () => {};
    const id = old.active ? reloadKey : undefined;
    closing = Promise.all([closing, server?.close(id), old.dispose()]).then(() => undefined);
    return closing;
  }

  async function bind(ctx: ExtensionContext, reload = false) {
    if (ctx.agent.kind !== 'main') return;
    const ticket = ++generation;
    childView = false;
    const sameTip = reload && current && outgoing === identity(current);
    await release(sameTip ? outgoing : undefined);
    if (ticket !== generation) return;
    try {
      languageMode = initializeProfile(profile);
    } catch (error) {
      // Keep the editor available even when the profile is malformed.
      configError(ctx, error);
    }
    const swarm = current = new Swarm(pi, ctx, languageMode);
    attach(swarm);
    const enabled = swarm.active && !swarm.board.completed && !compatible(ctx);
    if (enabled || owned.length) await setTools(enabled);
    if (current !== swarm || !swarm.active) return;
    const url = await dashboard?.resume(identity(swarm));
    if (url && current === swarm) ctx.ui.notify(url, 'info');
  }

  pi.on('session_start', (_e, ctx) => bind(ctx));
  pi.on('agent_view_changed', (event, ctx) => {
    if (ctx.agent.kind === 'main') childView = event.agentId !== undefined;
  });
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
    description: 'Swarm · <goal> · board · agents · diff · web · web stop · config [edit|reset] · lang tr|en|auto · stop',
    getArgumentCompletions: completions,
    async handler(args, ctx) {
      if (ctx.agent.kind !== 'main') return;
      const request = parse(args);
      try {
        if (request.action === 'config' && request.value) {
          const mode = await changeConfig(ctx, profile, request.value, language());
          if (!mode) return;
          applyLanguage(mode);
          return ctx.ui.notify(request.value === 'reset'
            ? t(language(), 'Swarm ayarları sıfırlandı.', 'Swarm configuration reset.')
            : t(language(), 'Swarm ayarları kaydedildi.', 'Swarm configuration saved.'), 'info');
        }
        if (request.action === 'lang') {
          if (request.value) {
            const mode = languageModes.find(value => value === request.value);
            if (!mode) return ctx.ui.notify(t(language(), 'Kullanım: ', 'Usage: ') + '/swarm lang tr|en|auto', 'warning');
            setProfileLanguage(profile, mode);
            applyLanguage(mode);
          } else applyLanguage(initializeProfile(profile));
          const label = languageMode === 'auto' ? `auto (${language()})` : languageMode;
          return ctx.ui.notify(`${t(language(), 'Swarm dili', 'Swarm language')}: ${label} · /swarm lang tr|en|auto`, 'info');
        }
        if (request.action === 'config' || request.action === 'start') {
          // Validate both layers before activating tools or sending a billable goal.
          const settings = loadSettings(ctx);
          applyLanguage(settings.language);
          if (request.action === 'config') return await showConfig(ctx, settings, language());
          requireSwarmHost(ctx, settings.config, language());
        }
      } catch (error) {
        return configError(ctx, error);
      }
      const lang = request.action === 'start' ? resolveLanguage(languageMode, request.goal) : language();
      if (request.action === 'prompt') {
        if (ctx.mode === 'tui') ctx.ui.setEditorText('/swarm ');
        else ctx.ui.notify(t(lang, '/swarm <görev>', '/swarm <goal>'), 'info');
        return;
      }
      if (request.action === 'diff') return openDiff(ctx, lang);
      if (!current) await bind(ctx);
      let swarm = current;
      if (!swarm) return;
      switch (request.action) {
        case 'board': case 'agents':
          if (!swarm.board.goal) return ctx.ui.notify(t(lang, 'Kayıtlı ekip yok. /swarm <görev>', 'No saved team. /swarm <goal>'), 'info');
          return showBoard(ctx, swarm, request.action === 'agents' ? 'agents' : undefined);
        case 'web stop':
          await dashboard?.close();
          return ctx.ui.notify(t(lang, 'Web paneli kapalı.', 'Web dashboard closed.'), 'info');
        case 'web': {
          if (!swarm.active) return ctx.ui.notify(t(lang, 'Önce /swarm <görev> ile ekip başlatın.', 'Start a team with /swarm <goal> first.'), 'info');
          const url = await dashboard?.open();
          if (url && current === swarm) {
            ctx.ui.notify(url, 'info');
            if (ctx.mode === 'tui') openBrowser(url);
          }
          return;
        }
        case 'stop': {
          if (!swarm.active) return ctx.ui.notify(t(lang, 'Etkin ekip yok.', 'No active team.'), 'info');
          if (ctx.hasUI && !await ctx.ui.confirm(t(lang, 'Ekibi durdur?', 'Stop the team?'),
            t(lang, 'Çalışan ajanlar duracak. Geçmiş ve dosya değişiklikleri korunacak.',
              'Running agents will stop. History and file changes will be kept.'))) return;
          if (current !== swarm) return;
          detach();
          await Promise.all([dashboard?.close(), swarm.stop(), setTools(false)]);
          return ctx.ui.notify(t(lang, 'Ekip durdu. Geçmiş: /swarm board', 'Team stopped. History: /swarm board'), 'info');
        }
        case 'start': {
          const problem = compatible(ctx, lang);
          if (problem) return ctx.ui.notify(problem, 'error');
          if (!ctx.model) return ctx.ui.notify(t(lang, 'Önce /model ile bir model seçin.', 'Choose a model with /model first.'), 'error');
          if (!swarm.active && !ctx.isIdle()) return ctx.ui.notify(t(lang, 'Önce mevcut turu tamamlayın.', 'Wait for the current turn to finish.'), 'warning');
          const registered = new Set(pi.getAllTools().map(t => t.name));
          const disabled = names.filter(n => !registered.has(n));
          if (disabled.length) return ctx.ui.notify(t(lang, 'Bu profilde kapalı araçlar: ', 'Tools disabled in this profile: ') + disabled.join(', '), 'error');
          if (swarm.board.done) {
            await release();
            swarm = current = new Swarm(pi, ctx, languageMode);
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
            await pi.sendUserMessage(`${t(lang, 'Swarm görevi', 'Swarm task')}: ${request.goal}`, { deliverAs: 'steer' });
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
    const lang = current.board.language;
    if (event.images?.length) ctx.ui.notify(t(lang, 'Özel mesajda yalnızca metin gönderilebilir.', 'Private messages support text only.'), 'warning');
    else if (current.direct(to.name, to.text)) ctx.ui.notify(t(lang,
      `@${to.name} için özel ileti sıraya alındı.`, `Private message queued for @${to.name}.`), 'info');
    else ctx.ui.notify(t(lang, `@${to.name} bu mesajı alamıyor.`, `@${to.name} cannot receive this message.`), 'warning');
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
  pi.on('tool_call', (event, ctx) => {
    if (!current?.active) return;
    const block = dispatchBlock(current.board, names, ctx.agent.kind, event);
    if (block && !compatible(ctx)) return block;
  });
  pi.on('session_stop', (event, ctx) => {
    if (ctx.agent.kind !== 'main' || !current?.active || current.board.completed || event.signal.aborted) return;
    if (current.board.dispatch !== 'pending' || event.stop_hook_active || compatible(ctx)) return;
    current.board.record({ type: 'dispatch', state: 'warned' });
    return { continue: true, additionalContext: t(current.board.language,
      'Henüz işçi atanmadı. swarm add ile bir işçi ata ya da mevcut işçiye post_to_board aracında @isim ile görev ver.',
      'No worker assigned yet. Use swarm add or assign an existing worker with @name in post_to_board.') };
  });
  pi.on('agent_end', async (_event, ctx) => {
    if (ctx.agent.kind !== 'main' || !current?.active) return;
    current.coordinatorTurn(false);
    if (current.board.completed && owned.length) await setTools(false);
  });
}
