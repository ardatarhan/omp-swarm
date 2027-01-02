// Adapted coordinator (MIT, see LICENSE).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { formatPost, memberTokens, memberTurns, observer, teamTokens, teamTurns, type Board, type BoardEvent, type Member, type Narration, type Post, type Stage } from './board.ts';
import { computeWorkspaceFingerprint, EvidenceError, runCheck as executeCheck, type EvidenceRecord } from './evidence.ts';
import { canonical } from './claims.ts';
import { admit, configured, describeLimits, describeRoles, effectiveTeamCaps, loadConfig, minCap, missing, presetMember as matchPresetMember, resolvePreset, roleConfig, type MemberSettings } from './config.ts';
import { externalTools } from './external.ts';
import { requireSwarmHost, restrictedTools, workerSettings } from './host.ts';
import { restore } from './journal.ts';
import { createMonitor, createNarrator, publishOverview } from './observers.ts';
import { buildOverview, nextStaleAt, overviewDir, setPlan, writeOverview, type Overview } from './overview.ts';
import { observerBrief, t, type Language, type LanguageMode } from './language.ts';
import { WorkerPool, workspaceAccess } from './pool.ts';
import type { Command } from './tools.ts';
import { removeCopy, sweepCopies, workingCopy, type CopyScope } from './workspace.ts';

function evidenceErrorText(error: unknown, lang: Language, target: string): string {
  const code = error instanceof EvidenceError ? error.code : 'unreadable';
  const suffix = error instanceof EvidenceError && error.detail ? ` (${error.detail})` : '';
  if (code === 'not-git') return t(lang, `${target} bir git deposu değil`, `${target} is not a git repository`);
  if (code === 'submodule') return t(lang,
    `${target} submodule (gitlink) içeriyor; güvenli parmak izi için desteklenmiyor`, `${target} contains submodules (gitlinks), which fingerprinting intentionally does not guess`);
  if (code === 'large-file') return t(lang, `${target} içindeki büyük dosya sınırı aşıldı${suffix}`, `a file in ${target} exceeds the size limit${suffix}`);
  return t(lang, `${target} parmak izi okunamadı${suffix}`, `could not read the fingerprint of ${target}${suffix}`);
}

export function canFinish(before: number, now: number, dispatch: Board['dispatch'], busy: number, closed: boolean) {
  return before === now && dispatch === 'assigned' && busy === 0 && !closed;
}

function bundled(role: 'coordinator' | 'pane') {
  return readFileSync(new URL(`../resources/${role}/SKILL.md`, import.meta.url), 'utf8').replace(/^---\n[\s\S]*?\n---\s*/, '');
}

const assigned = 'Assign a worker first: add one or mention a live worker in post_to_board.';
const complete = 'Task complete. Give the user the verified result. The team remains on standby.';
const changed = 'Swarm changed. Review the latest reports before retrying finish.';
const coordinator = 'coordinator';

export class Swarm {
  readonly board: Board;
  allowNarrator = false;
  overviewDir?: string;
  private readonly pool: WorkerPool;
  private readonly sessionId: string;
  private owner?: CopyScope;
  private readonly lifetime = new AbortController();
  private readonly doneReports = new Set<string>();
  private readonly waiters = new Set<(report: Post, hubDelivery: boolean) => void>();
  private readonly states = new Map<string, Member['state']>();
  private readonly monitor;
  private readonly requestNarration;
  private timer?: Timer;
  private staleAt = Infinity;
  private snapshot?: Overview;
  private exportFailed = false;
  private coordinating = false;
  private workVersion = 0;
  private goalVersion = 0;
  private mutation?: Promise<string>;
  private switching?: string;
  private shutdown?: Promise<void>;

  constructor(readonly pi: ExtensionAPI, public ctx: ExtensionContext, languageMode: LanguageMode = 'auto') {
    this.board = restore(pi, ctx);
    this.board.languageMode = languageMode;
    this.sessionId = ctx.sessionManager.getSessionId();
    if (this.board.id) this.owner = { sessionId: this.sessionId, boardId: this.board.id };
    this.pool = new WorkerPool(this);
    this.monitor = createMonitor(this.board, () => {
      this.refresh();
      this.workVersion++;
      this.pool.send(this.member('monitor'), { kind: 'wake', text: 'Check the latest public posts for an unresolved stall. Alert @coordinator once with post IDs and the next step, then wait.' });
    });
    this.requestNarration = createNarrator(this.board, async () => {
      if (!this.active) return;
      this.pool.send(this.member('narrator'), { kind: 'wake', text: 'Review the latest public board and overview. Publish a current summary, then wait.' });
      await this.pool.idle('narrator');
    });
    for (const m of this.board.members.values()) this.states.set(m.name, m.state);
    const save = this.board.save;
    this.board.save = event => {
      if (this.lifetime.signal.aborted) return;
      save(event);
      this.onEvent(event);
    };
    if (this.board.goal) this.refresh();
  }

  get active() {
    return !this.lifetime.signal.aborted && !!this.board.goal && !this.board.done;
  }

  /** Session manager getters can point at a different session by the time shutdown settles. */
  get copyScope(): CopyScope {
    if (!this.owner) throw new Error('Missing swarm identity for working copy.');
    return this.owner;
  }

  private assertActive() {
    if (!this.active) throw new Error('No active swarm or swarm closed');
  }

  private warn(text: string) {
    if (this.ctx.hasUI) this.ctx.ui.notify(text, 'warning');
    else console.error(text);
  }

  private onEvent(event: BoardEvent) {
    if (event.type === 'history' || event.type === 'compact') return;
    let narrate = event.type === 'title' || event.type === 'plan' || (event.type === 'post' && !event.post.final);
    if (event.type === 'member') {
      const { name, state } = event.member;
      const previous = this.states.get(name);
      if (previous === state) return; // Read cursors and tool activity aren't public progress.
      this.states.set(name, state);
      if (!observer(name) && name !== coordinator) {
        if (previous === 'working' && state === 'waiting') this.monitor.progress();
        if (state === 'killed' || state === 'paused') this.workVersion++;
        narrate = state === 'killed';
      }
    }
    if (event.type === 'complete' || event.type === 'finish' ||
        (event.type === 'member' && event.member.state === 'killed' && !this.board.tasks.length)) this.unwatch();
    this.refresh();
    if (narrate) this.narrate();
  }

  private narrate() {
    if (this.switching === 'narrator' || !this.board.members.get('narrator')?.narrator) return;
    void this.requestNarration().catch(() => {
      if (this.active) this.warn(t(this.board.language, 'Swarm anlatıcısı güncellemeyi tamamlayamadı.', 'Swarm narrator could not finish the update.'));
    });
  }

  private watch() {
    if (this.timer !== undefined) return;
    this.timer = this.ctx.setInterval(() => {
      if (!this.active || this.board.completed) return;
      const now = Date.now();
      if (now >= this.staleAt) {
        this.refresh();
        this.board.refresh();
      }
      this.monitor.tick(now, !!this.mutation || (!this.waiters.size && !this.ctx.isIdle()));
    }, 5000);
  }

  private unwatch() {
    if (this.timer !== undefined) {
      this.ctx.clearTimer(this.timer);
      this.timer = undefined;
    }
  }

  setLanguage(mode: LanguageMode) {
    const previous = this.board.language;
    this.board.languageMode = mode;
    if (this.board.language !== previous) {
      this.pool.refreshLanguage();
      this.refresh();
      this.board.refresh();
    }
  }

  overview(): Overview {
    return this.snapshot ??= buildOverview(this.board);
  }

  private refresh() {
    this.snapshot = undefined;
    this.staleAt = nextStaleAt(this.board);
    const file = this.ctx.sessionManager.getSessionFile();
    if (!file || !this.board.id || this.exportFailed) return;
    try {
      const root = join(dirname(file), 'swarm');
      const dir = overviewDir(root, this.sessionId, this.board.id);
      this.snapshot = buildOverview(this.board, { imageRoots: [dir] });
      this.overviewDir = writeOverview(root, this.sessionId, this.board.id, this.snapshot);
    } catch {
      this.snapshot = this.overviewDir = undefined;
      this.exportFailed = true;
      this.warn(t(this.board.language, 'Genel bakış dışa aktarılamadı. Oturum klasörü izinlerini ve özet boyutunu kontrol edin.',
        'Swarm overview export disabled. Check the session directory permissions and overview size.'));
    }
  }

  publishOverview(narration: Narration) {
    this.assertActive();
    return publishOverview(this.board, narration);
  }

  coordinatorPrompt(): string {
    const config = loadConfig(this.ctx);
    // Only schema-constrained role names and numeric limits belong in the system prompt.
    // Project-selected skill names, goal text, posts and member reports are untrusted.
    const roles = Object.fromEntries(Object.keys(config.models).map(name => [name, {}]));
    const checkNames = Object.keys(config.checks);
    let presetLine = '';
    if (this.board.preset) {
      const preset = Object.hasOwn(config.presets, this.board.preset) ? config.presets[this.board.preset] : undefined;
      if (preset) {
        const roster = preset.members.map(m => {
          const flags = [
            ...(m.count && m.count > 1 ? [`count=${m.count}`] : []),
            ...(m.readOnly ? ['readOnly'] : []),
            ...(m.workspace ? [`workspace=${m.workspace}`] : []),
          ];
          return `${m.name}${flags.length ? ` (${flags.join(', ')})` : ''}`;
        }).join(', ');
        const { maxTokens, maxTurns } = effectiveTeamCaps(config, this.board.preset);
        const limits = [
          `maxWorkers=${Math.min(config.maxWorkers, preset.maxWorkers ?? config.maxWorkers)}`,
          ...(maxTokens !== undefined ? [`maxTokens=${maxTokens}`] : []),
          ...(maxTurns !== undefined ? [`maxTurns=${maxTurns}`] : []),
        ];
        presetLine = `Active preset "${this.board.preset}": roster [${roster}]; limits: ${limits.join(', ')}.`;
      } else {
        presetLine = `Active preset "${this.board.preset}".`;
      }
    }
    const requiredLine = this.board.requiredChecks?.length
      ? `Required Swarm-verified checks before finish (must pass via run_check): ${this.board.requiredChecks.join(', ')}.`
      : '';
    return [bundled('coordinator'), bundled('pane'), describeRoles(roles), describeLimits(config),
      `Maximum live workers: ${config.maxWorkers}.`,
      checkNames.length ? `Configured verified checks (run_check): ${checkNames.join(', ')}.` : '',
      presetLine,
      requiredLine,
      this.board.dispatch === 'assigned' ? '' : assigned,
    ].filter(Boolean).join('\n\n');
  }

  private currentModel() {
    const model = this.ctx.model;
    if (!model) throw new Error('Select a model first with /model.');
    return `${model.provider}/${model.id}`;
  }

  private models() {
    return this.ctx.models.list().map(m => `${m.provider}/${m.id}`);
  }

  private access() {
    return { defaultModel: this.currentModel(), models: this.models(), skills: this.ctx.skills.map(s => s.name) };
  }

  private makeMember(name: string, brief: string, settings: MemberSettings): Member {
    // Config validates the same spelling as OMP's string-valued Effort enum.
    const level: `${Member['level']}` = settings.level ?? this.pi.getThinkingLevel() ?? 'off';
    return {
      ...settings, name, brief, level: level as Member['level'], cwd: this.ctx.cwd,
      state: 'waiting', stage: 'waiting', cursor: 0, started: Date.now(), activity: '',
    };
  }

  private member(name: string): Member {
    const m = this.board.members.get(name);
    if (!m || m.state === 'killed') throw new Error(`Unknown or retired member @${name}`);
    return m;
  }

  async start(goal: string, presetName?: string): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    if (!goal.trim()) throw new Error('Provide a swarm goal.');
    const resolved = presetName !== undefined ? resolvePreset(loadConfig(this.ctx), presetName) : undefined;
    const preset = resolved?.name;
    const requiredChecks = resolved?.checks.length ? resolved.checks : undefined;
    const model = this.currentModel();
    this.goalVersion++;
    this.workVersion++;
    this.doneReports.clear();
    if (this.active) {
      for (const m of this.board.members.values()) {
        if (m.interrupted === true) {
          m.interrupted = false;
          this.board.update(m);
        }
      }
      const previous = this.board.language;
      this.board.record({ type: 'evidence' });
      this.board.record({
        type: 'dispatch', state: 'pending', goal,
        ...(preset !== undefined ? { preset } : {}),
        ...(requiredChecks !== undefined ? { requiredChecks } : {}),
      });
      if (this.board.language !== previous) this.pool.refreshLanguage();
      if (this.board.completed) this.board.record({ type: 'resume' });
      const lead = this.member(coordinator);
      Object.assign(lead, { brief: goal, model, stage: 'waiting' });
      this.board.update(lead);
    } else {
      this.states.clear();
      this.owner = { sessionId: this.sessionId, boardId: crypto.randomUUID() };
      this.board.record({
        type: 'start', id: this.owner.boardId, goal, title: goal.replace(/\s+/g, ' ').slice(0, 52),
        ...(preset !== undefined ? { preset } : {}),
        ...(requiredChecks !== undefined ? { requiredChecks } : {}),
      });
      this.board.update(this.makeMember(coordinator, goal, { model }));
    }
  }

  /** The main session owns this activity. A restored branch never starts a turn. */
  coordinatorTurn(running: boolean) {
    this.coordinating = running && this.active && !this.board.completed;
    this.coordinatorState();
  }

  private coordinatorState() {
    const lead = this.board.members.get(coordinator);
    if (!lead || !this.active) return;
    const state = this.coordinating && !this.waiters.size ? 'working' : 'waiting';
    if (lead.state === state) return;
    lead.state = state;
    if (state === 'working') lead.started = Date.now();
    this.board.update(lead);
  }

  /** Conversation can supersede an in-flight result without reopening a completed task. */
  userInput() { this.workVersion++; }

  /** Only parking can follow a done report without superseding it. */
  workerTool(name: string, toolName: string): void {
    if (toolName !== 'swarm_wait' && this.doneReports.delete(name)) this.workVersion++;
  }

  /** Called for Hub steering as well as work dispatched through our own mailbox. */
  hubWork(name: string) {
    this.assertActive();
    this.member(name);
    this.workVersion++;
    this.doneReports.delete(name);
    if (observer(name)) return;
    if (this.board.completed) this.board.record({ type: 'resume' });
    this.monitor.progress();
    this.watch();
  }

  direct(name: string, text: string): boolean {
    const m = this.board.members.get(name);
    if (!this.active || !text.trim() || !m || name === this.switching ||
        name === coordinator || observer(name) || m.state === 'killed' || m.state === 'paused') return false;
    this.hubWork(name);
    this.pool.send(m, { kind: 'private', text });
    return true;
  }

  /** Starts exactly one fresh turn for a still-interrupted member; safe against double approvals. */
  resumeTurn(m: Member, text: string): boolean {
    if (!this.active || !m.interrupted || m.state === 'killed' || m.state === 'paused' ||
        this.board.members.get(m.name) !== m || this.pool.busy(m.name)) return false;
    this.hubWork(m.name);
    m.interrupted = false;
    this.board.update(m);
    this.pool.send(m, { kind: 'wake', text });
    return true;
  }

  /** Extends breached budget caps for a budget-paused worker and resumes it; safe against double-extending team caps. */
  resumeBudget(m: Member, text: string): boolean {
    if (!this.active || !m.budget || m.state !== 'paused' ||
        this.board.members.get(m.name) !== m || this.pool.busy(m.name)) return false;
    const config = loadConfig(this.ctx);
    const role = roleConfig(config.models, m.name);
    const usedTokens = memberTokens(m);
    const usedTurns = memberTurns(m);
    if (m.maxTokens !== undefined && usedTokens >= m.maxTokens) {
      const base = role.maxTokens ?? (m.budget.metric === 'tokens' ? m.budget.limit : m.maxTokens);
      m.maxTokens = Math.max(m.maxTokens, usedTokens) + base;
    }
    if (m.maxTurns !== undefined && usedTurns >= m.maxTurns) {
      const base = role.maxTurns ?? (m.budget.metric === 'turns' ? m.budget.limit : m.maxTurns);
      m.maxTurns = Math.max(m.maxTurns, usedTurns) + base;
    }
    const { maxTokens: teamMaxTokens, maxTurns: teamMaxTurns } = effectiveTeamCaps(config, this.board.preset);
    let teamTokensDelta: number | undefined;
    if (teamMaxTokens !== undefined) {
      const teamCap = teamMaxTokens + (this.board.teamBudgetExtension?.tokens ?? 0);
      const totalTokens = teamTokens(this.board);
      if (totalTokens >= teamCap) {
        teamTokensDelta = Math.min(100_000_000, Math.max(0, totalTokens - teamCap) + teamMaxTokens);
      }
    }
    let teamTurnsDelta: number | undefined;
    if (teamMaxTurns !== undefined) {
      const teamCap = teamMaxTurns + (this.board.teamBudgetExtension?.turns ?? 0);
      const totalTurns = teamTurns(this.board);
      if (totalTurns >= teamCap) {
        teamTurnsDelta = Math.min(1000, Math.max(0, totalTurns - teamCap) + teamMaxTurns);
      }
    }
    if (teamTokensDelta !== undefined || teamTurnsDelta !== undefined) {
      this.board.record({
        type: 'budget',
        ...(teamTokensDelta !== undefined ? { tokens: teamTokensDelta } : {}),
        ...(teamTurnsDelta !== undefined ? { turns: teamTurnsDelta } : {}),
      });
    }
    m.budget = undefined;
    m.error = undefined;
    m.interrupted = false;
    m.state = 'waiting';
    this.board.update(m);
    this.hubWork(m.name);
    this.pool.resumeBudget(m, text);
    return true;
  }

  post(author: string, message: string, stage?: Stage, hubDelivery = true): Post {
    this.assertActive();
    // A model switch closes the old mailbox before opening the replacement.
    // Reject the whole broadcast before journaling; retry must not double-deliver to peers.
    if (this.switching && !observer(this.switching) && this.board.recipients(message.trim()).to.includes(this.switching)) {
      throw new Error(`Wait for @${this.switching} to finish switching models before posting.`);
    }
    const { post, warnings } = this.board.post(author, message, stage);
    if (warnings.length) this.warn(warnings.join(' · '));
    if (stage === 'done') this.doneReports.add(author);
    else this.doneReports.delete(author);
    if (!observer(author)) this.monitor.progress();
    for (const name of post.to) {
      if (name === coordinator) {
        const notify = this.waiters.values().next().value;
        if (notify) {
          this.waiters.delete(notify);
          notify(post, hubDelivery);
        } else if (!hubDelivery) this.wakeCoordinator(post);
      } else if (!observer(name)) {
        const m = this.member(name);
        if (m.state === 'paused') {
          this.warn(m.budget
            ? t(this.board.language, `@${name} bütçe sınırında duraklatıldı. Devam etmek için: /swarm resume ${name}`,
                `@${name} is paused at its budget limit. Continue with: /swarm resume ${name}`)
            : t(this.board.language, `@${name} duraklatıldı. Devam etmek için çalışan bir model seçin.`,
                `@${name} is paused. Select a working model before resuming.`));
          continue;
        }
        this.hubWork(name);
        this.pool.send(m, { kind: 'public', post });
      }
    }
    return post;
  }

  /** A registered Hub turn already wakes its owner. Only pre-registration failures need this. */
  private wakeCoordinator(post: Post) {
    this.pi.sendMessage({ customType: 'swarm-mention', display: false,
      content: `Public report #${post.id} for @coordinator. Use read_board to review it.` },
    { triggerTurn: true, deliverAs: 'aside' });
  }

  private busy() {
    return this.board.roster.filter(m => m.name !== coordinator && m.name !== 'narrator' &&
      (m.state === 'working' || this.pool.busy(m.name)));
  }

  async waitForWorkers(signal?: AbortSignal): Promise<string> {
    this.assertActive();
    const cancel = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    cancel.throwIfAborted();
    const lead = this.member(coordinator);
    for (let i = lead.cursor; i < this.board.posts.length; i++) {
      const post = this.board.posts[i];
      if (post.to.includes(coordinator) && !lead.delivered?.includes(post.id)) return this.board.read(lead);
    }
    const busy = this.busy();
    if (!busy.length) return `Workers parked.\n${this.board.read(lead)}`;
    const report = Promise.withResolvers<Post>();
    const unread = (id: number) => id > lead.cursor && !lead.delivered?.includes(id);
    let fallback: Post | undefined;
    const notify = (post: Post, hubDelivery: boolean) => {
      if (!hubDelivery) fallback = post;
      report.resolve(post);
    };
    const abort = () => {
      this.waiters.delete(notify);
      report.reject(cancel.reason);
    };
    cancel.addEventListener('abort', abort, { once: true });
    this.waiters.add(notify);
    this.coordinatorState();
    try {
      const idle = Promise.all(busy.map(m => this.pool.idle(m.name)));
      const result = await Promise.race([report.promise, idle]);
      cancel.throwIfAborted();
      if (!Array.isArray(result) && unread(result.id)) {
        this.board.delivered(lead, [result.id]);
        return formatPost(result);
      }
      const state = this.busy().length ? 'Worker activity changed.' : 'Workers parked.';
      return `${state}\n${this.board.read(lead)}`;
    } finally {
      this.waiters.delete(notify);
      this.coordinatorState();
      cancel.removeEventListener('abort', abort);
      // A cancelled wait may have been selected but never returned the report.
      if (fallback && this.active && unread(fallback.id)) this.wakeCoordinator(fallback);
    }
  }

  grantedTools(name: string) {
    if (!this.active || this.board.members.get(name)?.state === 'killed') return;
    return name === coordinator ? this.pi.getActiveTools() : this.pool.grantedTools(name);
  }

  private async writable(m: Member, active: readonly string[]) {
    if (m.state === 'killed' || m.state === 'paused') return false;
    const { tools, writer } = workspaceAccess(m, active);
    if (!writer) return false;
    const grants = this.pool.grantedTools(m.name);
    if (grants) return workspaceAccess(m, grants).writer;
    // Admission, opening and replay can precede creation of a live child. Apply the same
    // SDK approval ceiling before advertising write access or provisioning a copy.
    const parent = this.ctx.modelRegistry.mirrorInputs().settings!;
    const scoped = m.cwd === this.ctx.cwd ? parent : await parent.cloneForCwd(m.cwd);
    const { toolNames } = restrictedTools({ tools, parentTools: active, readOnly: false },
      parent, workerSettings(parent, scoped, this.ctx.cwd));
    return workspaceAccess(m, toolNames).writer;
  }

  private async status() {
    const parent = this.pi.getActiveTools();
    const lines = await Promise.all(this.board.roster.map(async m => {
      const scope = await this.writable(m, parent) ? m.paths?.join(', ') || 'shared scope' : 'read-only';
      const copy = m.integrator ? ` · ${m.cwd}${m.branch ? ` (${m.branch})` : ''} → @${m.integrator}` : '';
      return `@${m.name}: ${m.state} / ${m.stage} · ${m.model} · ${scope}${copy}`;
    }));
    if (this.overviewDir) lines.push(`Overview and screenshots: ${this.overviewDir}`);
    return lines.join('\n');
  }

  private setTitle(value?: string) {
    const title = value?.trim();
    if (title && title !== this.board.title) this.board.record({ type: 'title', title });
  }

  async manage(command: Command, signal?: AbortSignal): Promise<string> {
    this.assertActive();
    signal?.throwIfAborted();
    const { action, name = '', title } = command;
    if (action !== 'add') this.setTitle(title);
    if (action === 'status') return this.status();
    if (action === 'models') return this.models().join('\n');
    if (action === 'plan') return setPlan(this.board, command.plan);
    if (action === 'finish') return this.finish(command.summary, signal);
    if (name === coordinator) throw new Error('Cannot manage the coordinator');
    if (this.mutation) throw new Error('Wait for the pending team change to finish.');
    this.workVersion++;
    this.mutation = action === 'add' ? this.add(command, signal) : this.change(command, signal);
    try { return await this.mutation; }
    finally { this.mutation = undefined; }
  }

  private async change({ action, name = '', model }: Command, signal?: AbortSignal) {
    const m = this.member(name);
    if (action === 'kill') {
      m.state = 'killed';
      m.activity = '';
      m.interrupted = false;
      this.board.update(m);
      this.doneReports.delete(name);
      const scope = m.integrator ? this.copyScope : undefined;
      await this.pool.close(name);
      const result = scope && await removeCopy(m.cwd, scope);
      if (result && !result.removed) this.warn(result.note);
      return `Killed @${name}.${result ? ` ${result.note}` : ''}`;
    }
    if (action !== 'model' || !model || m.state === 'working' || this.pool.busy(name)) {
      throw new Error('Specify a model and a waiting or paused member');
    }
    const next = configured(loadConfig(this.ctx).models, name, this.access(), model);
    const goal = this.goalVersion;
    this.switching = name;
    try { await this.pool.close(name, true); }
    finally { this.switching = undefined; }
    this.assertActive();
    signal?.throwIfAborted();
    if (goal !== this.goalVersion || this.member(name) !== m) throw new Error(changed);
    m.model = next.model;
    if (m.limit && m.limit.model !== next.model) m.limit = undefined;
    m.models = next.models;
    m.spread = next.spread;
    m.error = undefined;
    m.state = 'waiting';
    this.board.update(m);
    if (name === 'narrator') this.narrate();
    else if (name === 'monitor') {
      if (!this.board.completed && this.board.tasks.length) this.watch();
    } else {
      this.hubWork(name);
      this.pool.resume(m);
    }
    return this.status();
  }

  private fork(name: string) {
    const source = this.member(name);
    if (observer(name)) throw new Error('Cannot fork an observer.');
    if (name !== coordinator) {
      if (source.state === 'working' || this.pool.busy(name)) throw new Error('Wait for the source worker to park before forking.');
      return this.board.context(name);
    }
    const messages = this.ctx.sessionManager.getBranch().flatMap(entry => entry.type === 'message' ? [entry.message] : [])
      .filter(m => m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult');
    // The coordinator can still be in the middle of the add tool call.
    if (messages.at(-1)?.role === 'assistant') messages.pop();
    return messages;
  }

  private async add(command: Command, signal?: AbortSignal) {
    const { name = '', count, brief, model, fork, readOnly, paths, workspace, integrator } = command;
    if (name === 'monitor') return 'Monitor is assigned automatically with the first worker.';
    const config = loadConfig(this.ctx);
    requireSwarmHost(this.ctx, config, this.board.language);
    const access = this.access();
    if (name === 'narrator') {
      if (!this.allowNarrator) throw new Error('Only an explicit user request can enable the narrator.');
      if (this.board.members.has(name) || Object.keys(command).some(key => key !== 'action' && key !== 'name')) {
        throw new Error('Add the narrator once, with only action and name.');
      }
      const m = this.makeMember(name, observerBrief(this.board.language, name), configured(config.models, name, access));
      m.narrator = true;
      this.board.update(m);
      this.narrate();
      return this.status();
    }
    if (!brief?.trim() || Buffer.byteLength(brief) > 9200) throw new Error('Provide a public brief of 1–9200 bytes.');
    this.board.recipients(brief);
    const activePreset = this.board.preset && Object.hasOwn(config.presets, this.board.preset)
      ? config.presets[this.board.preset]
      : undefined;
    const admitConfig = activePreset?.maxWorkers !== undefined
      ? { ...config, maxWorkers: Math.min(config.maxWorkers, activePreset.maxWorkers) }
      : config;
    const batch = admit(admitConfig, this.board.roster, [{ name, count, model }], access, activePreset ? this.board.preset : undefined);
    let effectiveWorkspace = workspace;
    const presetMembers = batch.workers.map(settings => activePreset ? matchPresetMember(activePreset.members, settings.name, settings.group) : undefined);
    if (activePreset) {
      for (const [i, member] of presetMembers.entries()) {
        if (!member) throw new Error(`Worker @${batch.workers[i].name} is not part of active preset "${this.board.preset}".`);
        if (member.workspace !== undefined) {
          if (workspace !== undefined && workspace !== member.workspace) {
            throw new Error(`Preset "${this.board.preset}" member "${member.name}" requires workspace "${member.workspace}".`);
          }
          if (effectiveWorkspace !== undefined && effectiveWorkspace !== member.workspace) {
            throw new Error(`Preset "${this.board.preset}" requires separate batches for shared and copy members.`);
          }
          effectiveWorkspace = member.workspace;
        }
      }
    }
    const goal = this.goalVersion;
    if (effectiveWorkspace === 'copy') {
      if (!integrator || !await this.writable(this.member(integrator), this.pi.getActiveTools())) {
        throw new Error('Name a live writable integrator for each copy.');
      }
    } else if (integrator) throw new Error('Only a working copy needs an integrator.');
    const history = fork ? this.fork(fork) : undefined;
    const workers = batch.workers.map((settings, index) => {
      const prescribed = presetMembers[index];
      const assignment = prescribed?.brief ? `${prescribed.brief}\n\n${brief}` : brief;
      if (Buffer.byteLength(assignment) > 9200) {
        throw new Error(`Public brief with preset "${this.board.preset}" member brief must be 1–9200 bytes.`);
      }
      const m = this.makeMember(settings.name, assignment, settings);
      m.paths = paths;
      m.readOnly = readOnly;
      m.integrator = integrator;
      m.fork = fork;
      if (prescribed) {
        if (prescribed.readOnly) m.readOnly = true;
        const maxTokens = minCap(m.maxTokens, prescribed.maxTokens);
        if (maxTokens !== undefined) m.maxTokens = maxTokens;
        const maxTurns = minCap(m.maxTurns, prescribed.maxTurns);
        if (maxTurns !== undefined) m.maxTurns = maxTurns;
        if (prescribed.paths?.length && !m.paths) m.paths = [...prescribed.paths];
      }
      return m;
    });
    const parent = this.pi.getActiveTools();
    const unavailable = workers.map(m => {
      const { tools, writer } = workspaceAccess(m, parent);
      for (const extra of externalTools(this.pi, this.ctx, m, !writer, config.extraTools)) tools.push(extra.name);
      return missing(m, { tools, skills: access.skills });
    });
    const scope = effectiveWorkspace === 'copy' ? this.copyScope : undefined;
    const copies: string[] = [];
    const check = () => {
      this.assertActive();
      signal?.throwIfAborted();
      if (goal !== this.goalVersion) throw new Error(changed);
    };
    try {
      for (const m of workers) {
        check();
        if (scope) {
          const copy = await workingCopy(this.ctx.cwd, m.name, scope);
          copies.push(copy.cwd);
          Object.assign(m, copy);
          check();
        }
        // Validate all paths before publishing any worker. Pool resolves them again at execution.
        if (m.paths && (effectiveWorkspace === 'copy' || m === workers[0])) {
          for (const path of m.paths) await canonical(m.cwd, path);
        }
      }
      check();
    } catch (error) {
      if (scope) for (const note of await sweepCopies(copies, scope)) this.warn(note);
      throw error;
    }
    this.setTitle(command.title);
    if (batch.monitor) {
      const brief = observerBrief(this.board.language, 'monitor');
      this.board.update(this.makeMember('monitor', brief, batch.monitor));
    }
    for (const m of workers) {
      m.interrupted = false;
      this.board.update(m);
      if (history?.length) this.board.record({ type: 'history', name: m.name, messages: history });
    }
    const lines: string[] = [];
    for (const [i, m] of workers.entries()) {
      this.hubWork(m.name);
      // Mentions in the brief describe handoffs; do not dispatch them as additional work.
      const { post, warnings } = this.board.post(coordinator, `@${m.name} ${m.brief}`, undefined, 'brief');
      this.pool.send(m, { kind: 'public', post });
      lines.push(`Brief #${post.id} @${m.name}`, ...warnings, ...unavailable[i]);
    }
    return `${lines.join('\n')}\n${await this.status()}`;
  }

  /** Records a worker-declared exit code bound to the workspace fingerprint; Swarm never executes the command. */
  async recordEvidence(name: string, input: { command: string; exitCode: number }): Promise<string> {
    this.assertActive();
    const m = this.member(name);
    const { language } = this.board;
    if (observer(name)) throw new Error(t(language, 'Gözlemciler test kanıtı kaydedemez.', 'Observers cannot record test evidence.'));
    // Heuristic guard (not a universal secret detector): reject obvious credential assignments and credentials in URLs.
    if (/(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*=/i.test(input.command) ||
        /\bBearer\s+\S+/i.test(input.command) || /https?:\/\/[^/\s:@]+:[^/\s@]+@/i.test(input.command)) {
      throw new Error(t(language,
        'Komut sır veya anahtar-değer içeriyor; kaydedilmedi. Komutu sır olmadan, ortam değişkeni adını değer kullanmadan (ör. $API_TOKEN) ve göreli yollarla yazın.',
        'Command looks like it contains a secret or credential; not recorded. Re-run without secrets and write it with relative paths and environment variable names (e.g. $API_TOKEN) rather than values.'));
    }
    if (/[\u0000-\u001f\u007f]/.test(input.command)) {
      throw new Error(t(language,
        'Komut satır sonu veya denetim karakteri içeriyor; kaydedilmedi.',
        'Command contains a line break or control character; not recorded.'));
    }
    const goalVersion = this.goalVersion;
    const rawCommand = input.command.trim();
    // Commands are stored verbatim (leading/trailing whitespace trimmed only): converting
    // absolute paths made two different commands collapse into one record and stale evidence
    // could slip through finish. Every absolute-path form is rejected outright; https:// URLs
    // and worker-relative paths (./src/a.ts, ../src/a.ts) stay accepted. An absolute path
    // *starts* at a delimiter (start, whitespace, quote, backtick, =, (, ), ;, &, |, <, >,
    // comma, bracket, brace, or a colon that is not :// — so a:/x counts, https:// does not)
    // followed by file:/, /, or a ~ home form.
    const pathPattern = /(?:^|[\s"'\x60=();&|<>,[{]|:(?!\/\/))(?:file:\/|\/|~)/i;
    if (pathPattern.test(rawCommand)) {
      throw new Error(t(language,
        'Komut mutlak yol içeriyor; kaydedilmedi. Komutu çalışma dizinine göre göreli yol (veya ortam değişkeni adı) ile yeniden çalıştırıp kaydedin.',
        'Command contains an absolute path; not recorded. Re-run it with a path relative to the working directory (or an environment variable name) and record that.'));
    }
    const command = rawCommand;
    if (!command) throw new Error(t(language, 'Bir komut belirtin.', 'Provide a command.'));
    if (/^check:/i.test(command)) {
      throw new Error(t(language,
        '"check:" öneki Swarm doğrulamalı kontroller için ayrılmıştır; yapılandırılmış kontrolleri run_check ile çalıştırın.',
        'The "check:" prefix is reserved for Swarm-verified checks; run configured presets with run_check.'));
    }
    if (command.length > 300) throw new Error(t(language, 'Komut 300 karakteri aşıyor; kısaltıp yeniden deneyin.', 'Command exceeds 300 characters; shorten it and retry.'));
    // Compute every async value (including scope) before the freshness check so no await remains before recording.
    let fingerprint: string;
    try {
      fingerprint = await computeWorkspaceFingerprint(m.cwd);
    } catch (error) {
      throw new Error(evidenceErrorText(error, language, language === 'tr' ? 'komutun' : 'the command workspace'));
    }
    const scope: EvidenceRecord['scope'] = (await canonical(m.cwd, '.')) === (await canonical(this.ctx.cwd, '.')) ? 'main' : 'copy';
    if (!this.active || goalVersion !== this.goalVersion || this.board.members.get(name) !== m || m.state === 'killed') {
      throw new Error(t(language,
        'Kanıt hesaplanırken görev, üye durumu veya oturum değişti; kayıt iptal edildi.',
        'Task, member state or session changed while computing evidence; recording cancelled.'));
    }
    if (this.board.evidence.some(item => item.command === command && item.source === 'verified')) {
      throw new Error(t(language,
        'Swarm doğrulamalı bir kontrol kaydı worker beyanıyla ezilemez; run_check ile yeniden çalıştırın.',
        'A Swarm-verified check record cannot be overwritten with worker-reported evidence; re-run it with run_check.'));
    }
    if (this.board.evidence.length >= 40 && !this.board.evidence.some(item => item.command === command)) {
      throw new Error(t(language,
        'En fazla 40 farklı komut için kanıt tutulabilir; var olan bir komutu güncelleyin veya yeni görev başlatın.',
        'Evidence is capped at 40 distinct commands; update an existing command or start a new task.'));
    }
    const record: EvidenceRecord = {
      by: name, command, exitCode: input.exitCode, fingerprint, scope, source: 'reported',
    };
    this.board.record({ type: 'evidence', evidence: record });
    return t(language,
      `Kanıt kaydedildi: "${command}" çıkış kodu ${input.exitCode} (worker beyanı; Swarm komutu çalıştırmadı), ${scope === 'main' ? 'ana' : 'kopya'} çalışma alanı parmak izi ${fingerprint.slice(0, 12)}.`,
      `Evidence recorded: "${command}" exit code ${input.exitCode} (worker-reported; Swarm did not run the command), ${scope} workspace fingerprint ${fingerprint.slice(0, 12)}.`);
  }

  /** Executes a configured check preset directly in the worker's workspace and records Swarm-verified evidence. */
  async runCheck(name: string, checkName: string, signal?: AbortSignal): Promise<string> {
    this.assertActive();
    signal?.throwIfAborted();
    const m = this.member(name);
    const { language } = this.board;
    if (observer(name)) throw new Error(t(language, 'Gözlemciler doğrulama komutu çalıştıramaz.', 'Observers cannot run verification checks.'));
    const checks = loadConfig(this.ctx).checks;
    const argv = Object.hasOwn(checks, checkName) ? checks[checkName] : undefined;
    if (!argv) {
      const names = Object.keys(checks);
      if (names.length) {
        throw new Error(t(language,
          `Bilinmeyen doğrulama komutu "${checkName}". Yapılandırılmış komutlar: ${names.join(', ')}.`,
          `Unknown check "${checkName}". Configured checks: ${names.join(', ')}.`));
      }
      throw new Error(t(language,
        `Bilinmeyen doğrulama komutu "${checkName}". Yapılandırılmış doğrulama komutu yok (swarm.json checks).`,
        `Unknown check "${checkName}". No checks are configured (swarm.json checks).`));
    }
    const goalVersion = this.goalVersion;
    const result = await executeCheck(m.cwd, argv, { signal });
    signal?.throwIfAborted();
    let fingerprint: string;
    try {
      fingerprint = await computeWorkspaceFingerprint(m.cwd);
    } catch (error) {
      throw new Error(evidenceErrorText(error, language, language === 'tr' ? 'komutun' : 'the command workspace'));
    }
    const scope: EvidenceRecord['scope'] = (await canonical(m.cwd, '.')) === (await canonical(this.ctx.cwd, '.')) ? 'main' : 'copy';
    signal?.throwIfAborted();
    if (!this.active || goalVersion !== this.goalVersion || this.board.members.get(name) !== m || m.state === 'killed') {
      throw new Error(t(language,
        'Doğrulama komutu çalışırken görev, üye durumu veya oturum değişti; kayıt iptal edildi.',
        'Task, member state or session changed while running check; recording cancelled.'));
    }
    const command = `check:${checkName}`;
    if (this.board.evidence.length >= 40 && !this.board.evidence.some(item => item.command === command)) {
      throw new Error(t(language,
        'En fazla 40 farklı komut için kanıt tutulabilir; var olan bir komutu güncelleyin veya yeni görev başlatın.',
        'Evidence is capped at 40 distinct commands; update an existing command or start a new task.'));
    }
    const record: EvidenceRecord = {
      by: name, command, check: checkName, source: 'verified', exitCode: result.exitCode, fingerprint, scope,
    };
    this.board.record({ type: 'evidence', evidence: record });
    const timeoutNote = result.timedOut ? t(language, ' [zaman aşımı]', ' [timed out]') : '';
    const header = t(language,
      `Doğrulama tamamlandı: "${checkName}" çıkış kodu ${result.exitCode}${timeoutNote} (Swarm tarafından doğrulandı, ${result.durationMs}ms), ${scope === 'main' ? 'ana' : 'kopya'} çalışma alanı parmak izi ${fingerprint.slice(0, 12)}.`,
      `Check finished: "${checkName}" exit code ${result.exitCode}${timeoutNote} (verified by Swarm, ${result.durationMs}ms), ${scope} workspace fingerprint ${fingerprint.slice(0, 12)}.`);
    const excerpt = result.output.trim();
    return excerpt ? `${header}\n${excerpt}` : header;
  }

  private async checkEvidence(): Promise<string | undefined> {
    const records = this.board.evidence;
    const required = this.board.requiredChecks ?? [];
    if (!records.length && !required.length) return undefined;
    const lang = this.board.language;
    let current: string;
    try { current = await computeWorkspaceFingerprint(this.ctx.cwd); }
    catch (error) {
      return t(lang, 'Çalışma alanı parmak izi hesaplanamadığı için finish reddedildi: ', 'Finish rejected because the main workspace fingerprint could not be computed: ')
        + evidenceErrorText(error, lang, lang === 'tr' ? 'ana çalışma alanı' : 'main workspace');
    }
    const problems: string[] = [];
    for (const record of records) {
      const reasons: string[] = [];
      const provenance = record.source === 'verified'
        ? t(lang, 'Swarm doğrulamalı', 'Swarm-verified')
        : t(lang, 'worker beyanı', 'worker-reported');
      if (record.exitCode !== 0) {
        reasons.push(t(lang, `çıkış kodu 0 değil: ${record.exitCode} (${provenance})`, `exit code is not 0: ${record.exitCode} (${provenance})`));
      }
      if (record.fingerprint !== current) {
        reasons.push(t(lang,
          `eski kanıt: çalışma ağacı içeriği kayıt anıyla eşleşmiyor${record.scope === 'copy' ? ' (kopyada alınmış kanıt ana ağaç içeriğiyle aynı değil)' : ''}`,
          `stale evidence: working tree content no longer matches the recorded fingerprint${record.scope === 'copy' ? ' (evidence recorded in the copy does not match the main tree)' : ''}`));
      }
      if (reasons.length) problems.push(`"${record.command}" (${t(lang, 'kaydeden', 'by')} @${record.by}, ${provenance}): ${reasons.join('; ')}`);
    }
    for (const checkName of required) {
      const verified = records.find(record => record.command === `check:${checkName}` && record.source === 'verified');
      if (!verified) {
        problems.push(t(lang,
          `zorunlu doğrulama eksik: "${checkName}" (Swarm doğrulamalı run_check çalıştırılmadı)`,
          `missing required check: "${checkName}" (no Swarm-verified run_check record)`));
      }
    }
    if (!problems.length) return undefined;
    const hasReported = records.some(record => record.source !== 'verified');
    const header = hasReported
      ? t(lang,
          'Kanıt kontrolü başarısız; finish reddedildi (worker beyanı çıkış kodları işçi bildirimidir; Swarm doğrulamalı kontroller doğrudan çalıştırılır):\n- ',
          'Evidence check failed; finish rejected (worker-reported exit codes are self-declared; Swarm-verified checks are executed directly):\n- ')
      : t(lang,
          'Kanıt kontrolü başarısız; finish reddedildi (Swarm doğrulamalı):\n- ',
          'Evidence check failed; finish rejected (Swarm-verified):\n- ');
    return header
      + problems.join('\n- ')
      + t(lang,
        ' Komutu güncel ağaçta yeniden çalıştırıp record_test_evidence veya run_check ile yeniden kaydedin.',
        ' Re-run the command on the current tree and record it again with record_test_evidence or run_check.');
  }

  private async finish(summary?: string, signal?: AbortSignal) {
    if (this.board.dispatch !== 'assigned') throw new Error(assigned);
    if (!summary?.trim()) throw new Error('Provide a public summary.');
    if (this.mutation) throw new Error(changed);
    if (this.board.completed) return complete;
    const before = this.workVersion;
    const seq = this.board.posts.length;
    const busy = this.busy();
    // A worker can post its done report immediately before parking. Never wait for unrelated work.
    if (busy.length && busy.every(m => this.doneReports.has(m.name))) {
      const timer = new AbortController();
      const cancel = AbortSignal.any([timer.signal, this.lifetime.signal, ...(signal ? [signal] : [])]);
      try {
        await Promise.race([Promise.all(busy.map(m => this.pool.idle(m.name))), delay(3000, undefined, { signal: cancel })]);
        cancel.throwIfAborted();
      } finally { timer.abort(); }
      if (this.board.completed) return complete;
    }
    const remaining = this.busy().length;
    // Fingerprint check awaits; the seq and workVersion checks below still guard concurrent board changes.
    if (this.board.evidence.length || this.board.requiredChecks?.length) {
      const evidenceIssue = await this.checkEvidence();
      if (evidenceIssue) throw new Error(evidenceIssue);
    }
    if (seq !== this.board.posts.length || busy.some(m => m.state !== 'waiting' && m.state !== 'working')) throw new Error(changed);
    if (!canFinish(before, this.workVersion, this.board.dispatch, remaining, !this.active)) {
      if (remaining) throw new Error('Workers are still working. Wait for the reports, then retry finish.');
      throw new Error(changed);
    }
    this.board.post(coordinator, summary, 'done', 'final');
    this.coordinatorTurn(false);
    this.board.record({ type: 'complete' });
    return complete;
  }

  stop(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    if (this.active) this.board.record({ type: 'finish' });
    return this.shutdown = this.close(true);
  }

  dispose(): Promise<void> {
    return this.shutdown ??= this.close(false);
  }

  private async close(cleanup: boolean) {
    this.coordinatorTurn(false);
    this.lifetime.abort();
    this.unwatch();
    const scope = this.owner;
    const pending = this.mutation && Promise.allSettled([this.mutation]);
    await Promise.all([this.pool.close(), pending]);
    if (!cleanup || !scope) return;
    const copies = this.board.tasks.filter(m => m.integrator).map(m => m.cwd);
    for (const note of await sweepCopies(copies, scope)) this.warn(note);
  }
}
