import { resolve } from 'node:path';
import {
  AGENT_KILL_LABEL, AgentRegistry, createAgentSession, SessionManager, VERSION,
  type AgentSession, type AgentSessionEvent, type ExtensionAgentMessage,
  type ExtensionAgentRunContext, type ExtensionAgentStarted, type ExtensionContext, type Settings,
} from '@oh-my-pi/pi-coding-agent';
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from '@oh-my-pi/pi-coding-agent/tools/approval';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { observer } from './board.ts';
import type { SwarmConfig } from './config.ts';
import type { ExternalTool } from './external.ts';
import type { AgentToolContext } from '@oh-my-pi/pi-agent-core';
import { t, type Language } from './language.ts';

export type Options = NonNullable<Parameters<typeof createAgentSession>[0]>;
type Assistant = Extract<ExtensionAgentMessage, {role: 'assistant'}>;
type Message = Extract<AgentSessionEvent, {type: 'message_end'}>['message'];
type Release = () => void;
type FollowUp = { from: string; text: string };
type Admission = void | Release | 'queued';

type ToolOptions = Pick<Options, 'customTools'> & {
  tools: readonly string[];
  parentTools?: readonly string[] | (() => readonly string[]);
  readOnly?: boolean;
  /** Root-scoped replacements, never unrestricted SDK file tools. */
  guardedTools?: Options['customTools'];
  /** Parent-backed adapters, never ambient MCP or extension discovery in the worker. */
  externalTools?: readonly ExternalTool[];
  policy?: () => { tools?: string[]; codemode?: boolean; extraTools: string[] };
};

export type WorkerOptions = ToolOptions & Pick<Options,
  'cwd' | 'model' | 'settings' | 'thinkingLevel' | 'skills' | 'contextFiles' | 'deadline' | 'costGate'
> & {
  name: string;
  brief: string;
  compactionModels?: readonly string[];
  language?: () => Language;
  onOperator(text: string): void;
  onPeer?(text: string, from: string): void;
  /** Local history only: messages and errors may contain private content. */
  onMessage?(message: Message, direct: boolean): void;
  onText?(text: string, direct: boolean): void;
  onUsage?(usage: Assistant['usage'], direct: boolean): void;
  onError?(error: Error, direct: boolean): void;
  /** Only a fresh Hub follow-up supplies its message. A queued admission must not run or publish here. */
  beforeTurn?(direct: boolean, signal: AbortSignal, followUp?: FollowUp): Admission | Promise<Admission>;
  shouldPark?(): boolean;
};

type WorkerSession = AgentSession & {
  getProgrammaticToolContext?(): AgentToolContext | undefined;
  setCompactionModelOrder?(ids: readonly string[]): void;
  requestCheckpointCompaction?(): void;
};

export interface Worker {
  readonly session: WorkerSession;
  readonly hubId: string | undefined;
  readonly direct: boolean | undefined;
  refreshLanguage?(): void;
  permits(name: string): boolean;
  grantedTools(): string[];
  /** Undefined continues the caller's prepared context, without replaying a failed batch via retry(). */
  run(text: string | undefined, direct: boolean): Promise<void>;
  aside(text: string): Promise<void>;
  close(): Promise<void>;
}

const reads = ['read', 'grep', 'find'];
const mutations = ['edit', 'write', 'bash'];
const builtin = [...reads, ...mutations];
const board = ['read_board', 'post_to_board', 'swarm_wait', 'checkpoint', 'read_overview', 'publish_overview', 'codemode', 'record_test_evidence', 'run_check'];
const publishes = ['post_to_board', 'publish_overview', 'checkpoint', 'record_test_evidence', 'run_check'];

export function allowed(requested: readonly string[], parent: readonly string[], readOnly: boolean) {
  const safe = readOnly ? reads : builtin;
  return [...new Set(requested)].filter(name => safe.includes(name) && parent.includes(name));
}

const modes = ['always-ask-cached', 'always-ask', 'write', 'yolo'] as const;

// Admission only decides which names are exposed. The SDK evaluates actual arguments
// (a read can require exec) under the stricter mode and without copy-only grants.
export function workerSettings(parent: Settings, scoped: Settings, cwd = parent.getCwd(), external: ToolOptions['externalTools'] = []) {
  const source = resolveApprovalFromContext({settings: parent});
  const target = resolveApprovalFromContext({settings: scoped});
  const mode = modes[Math.min(modes.indexOf(source.approvalMode), modes.indexOf(target.approvalMode))];
  const policies: Record<string, string> = {};
  for (const name of [...builtin, ...board]) {
    const tool = {name, approval: 'read' as const};
    const from = resolveApproval(tool, {}, source.approvalMode, source.userPolicies);
    const to = resolveApproval(tool, {}, target.approvalMode, target.userPolicies);
    if (from.policy === 'deny' || to.policy === 'deny') policies[name] = 'deny';
    else if (from.policy === 'prompt' || to.policy === 'prompt' ||
      (to.source === 'user' && from.source !== 'user' && source.approvalMode !== 'yolo')) {
      policies[name] = 'prompt';
    }
  }
  // The adapter always goes back through the live parent gate. A headless child cannot
  // answer its prompts, but it must not override an additional restriction in a copy.
  for (const { name, approval } of external) {
    if (builtin.includes(name) || board.includes(name)) continue;
    const from = resolveApproval({ name, approval }, {}, source.approvalMode, source.userPolicies);
    const to = resolveApproval({ name, approval }, {}, target.approvalMode, target.userPolicies);
    policies[name] = from.policy === 'deny' || to.policy === 'deny' ||
      (to.policy === 'prompt' && from.policy !== 'prompt') ? 'deny' : 'allow';
  }
  const overrides: Record<string, unknown> = {
    'tools.approvalMode': mode, 'tools.approval': policies, includeWorkspaceTree: false,
    // Native checkpoint would force-enable rewind, even in a restricted session.
    'checkpoint.enabled': false,
  };
  const folders = approvalRestrictions(parent, undefined)?.restrictedFolders;
  if (folders) {
    const inherited = folders.map(path => path.startsWith('~') ? path : resolve(cwd, path));
    overrides['tools.restrictedFolders'] = [...new Set([
      ...inherited, ...(approvalRestrictions(scoped, undefined)?.restrictedFolders ?? []),
    ])];
  }
  return scoped.overlay(overrides, {derived: true});
}

function approved(settings: Settings, name: string, approval: 'read' | 'write' | 'exec') {
  const {approvalMode, userPolicies} = resolveApprovalFromContext({settings});
  const decision = resolveApproval({name, approval}, {}, approvalMode, userPolicies);
  // File reads in cached mode need a target grant. No parent grant is transferable.
  return decision.policy === 'allow' &&
    !(reads.includes(name) && approvalMode === 'always-ask-cached' && decision.source === 'mode');
}

// Do not trade one set of argument-dependent rules for a different set in a working copy.
function samePolicy(parent: Settings, settings: Settings, keys: string[]) {
  return parent === settings || keys.every(key => {
    const rule = lookup(key);
    return rule && Bun.deepEquals(rule.get(parent), rule.get(settings));
  });
}

export function restrictedTools(options: ToolOptions, parent: Settings, settings = parent) {
  const active = typeof options.parentTools === 'function' ? options.parentTools() : options.parentTools ?? [];
  const readOnly = options.readOnly ?? true;
  const policy = options.policy?.();
  const sameInterceptor = samePolicy(parent, settings, ['toolInterceptor.enabled', 'toolInterceptor.rules']);
  const customTools = (options.customTools ?? []).filter(({name, approval}) => {
    if (!board.includes(name) || !sameInterceptor) return false;
    if (name === 'codemode' && policy?.codemode === false) return false;
    const tier = typeof approval === 'string' ? approval : typeof approval === 'object' ? approval.tier : 'exec';
    return approved(parent, name, tier) && approved(settings, name, tier);
  });
  const approvedNames = allowed(options.tools, active, readOnly).filter(name => {
    if (policy?.tools && !policy.tools.includes(name)) return false;
    const tier = reads.includes(name) ? 'read' : name === 'bash' ? 'exec' : 'write';
    if (!sameInterceptor || !approved(parent, name, tier) || !approved(settings, name, tier)) return false;
    if (name === 'bash' && !samePolicy(parent, settings, [
      'bash.patterns', 'bash.allowCompoundCommands', 'bash.gitGuard', 'bashInterceptor.enabled', 'bashInterceptor.patterns',
    ])) return false;
    return true;
  });
  const canWrite = approvedNames.some(name => mutations.includes(name));
  const toolNames = canWrite ? approvedNames : approvedNames.filter(name => {
    const guarded = options.guardedTools?.find(tool => tool.name === name);
    if (!guarded) return false;
    if (!guarded.approvalCacheTargets &&
        (approvalRestrictions(parent, undefined) || approvalRestrictions(settings, undefined))) return false;
    customTools.push(guarded);
    return true;
  });
  if (sameInterceptor) {
    for (const tool of options.externalTools ?? []) {
      if (builtin.includes(tool.name) || board.includes(tool.name)) continue;
      if (!canWrite && tool.approval !== 'read') continue;
      if (policy && (!policy.extraTools.includes(tool.name) || (policy.tools && !policy.tools.includes(tool.name)))) continue;
      if (!tool.available() || !approved(settings, tool.name, tool.approval)) continue;
      const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings: parent });
      if (resolveApproval(tool, {}, approvalMode, userPolicies).policy !== 'deny') customTools.push(tool);
    }
  }
  for (const {name} of customTools) if (!toolNames.includes(name)) toolNames.push(name);
  return {toolNames, customTools};
}

/** Both capabilities ship in the same versioned host. Catch mismatches before dispatch. */
export function requireSwarmHost(ctx: ExtensionContext, config: SwarmConfig, lang: Language) {
  if (!config.compactionConfigured && !config.extraTools.length) return;
  if ('getExternalTool' in ctx && typeof ctx.getExternalTool === 'function') return;
  throw new Error(t(lang, 'extraTools ve compaction.model için omp-swarm komutunu kullanın.',
    'Use the omp-swarm launcher for extraTools or compaction.model.'));
}

export function supportedVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4];
  return major === 19 && (minor > 8 || (minor === 8 && (patch > 14 || (patch === 14 && !prerelease))));
}

export function compatible(ctx: ExtensionContext, language: Language = 'tr'): string | undefined {
  // restrictToolNames and allowRestrictedCustomTools are SDK options, not runtime feature flags.
  if (!supportedVersion(VERSION) || typeof createAgentSession !== 'function') {
    return t(language, 'Kısıtlı işçi araçları için OMP 19.8.14+ (19.x) gerekir.',
      'Restricted worker tools require OMP 19.8.14+ (19.x).');
  }
  if (typeof ctx.startAgent !== 'function') return t(language,
    'Agent Hub başlatılamıyor: ctx.startAgent yok.', 'Cannot start Agent Hub: ctx.startAgent is unavailable.');
  if (typeof AgentRegistry !== 'function' || typeof SessionManager?.inMemory !== 'function') {
    return t(language, 'OMP yalıtılmış işçi kaydını desteklemiyor.', 'OMP does not support isolated worker registration.');
  }
  if (!ctx.modelRegistry?.authStorage || typeof ctx.modelRegistry.mirrorInputs?.().settings?.cloneForCwd !== 'function') {
    return t(language, 'Ana oturumun model, kimlik veya izin ayarları devralınamıyor.',
      'Cannot inherit model, authentication or permission settings from the main session.');
  }
}

function visible(message: Assistant) {
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return '';
  let text = '';
  for (const block of message.content) if (block.type === 'text') text += block.text;
  return text;
}

/** Construct a fresh transcript row; provider metadata and tool payloads are local. */
export function hubMessage(message: Assistant, direct: boolean): Assistant {
  const {role, api, provider, model, usage, stopReason, timestamp} = message;
  const text = direct ? '' : visible(message);
  return {role, api, provider, model, usage, stopReason, timestamp, content: text ? [{type: 'text', text}] : []};
}

/** OMP persists every completed job's result, including a handoff to the mailbox. */
export function hubResult(state: 'queued' | 'private' | 'public', text = '', language: Language = 'tr') {
  if (state === 'queued') return t(language, 'İleti sıraya alındı. İşlenmeyi bekliyor.', 'Message queued. Awaiting processing.');
  if (state === 'private') return t(language, 'Özel tur tamamlandı.', 'Private turn completed.');
  return text || t(language, 'Tur tamamlandı.', 'Turn completed.');
}

export function turnActivity(language: Language, direct: boolean, tool = false) {
  if (direct) return t(language, 'Özel tur', 'Private turn');
  return tool ? t(language, 'Araç çalışıyor', 'Running tool') : t(language, 'Çalışıyor', 'Working');
}

export function turnLimit(previous: AgentSession['costCapRefusal'], current: AgentSession['costCapRefusal'],
  deadline: number | undefined, parked: boolean, language: Language = 'tr') {
  if (current && current !== previous) return new Error(current.message);
  if (!parked && deadline !== undefined && Date.now() >= deadline) {
    return new DOMException(t(language, 'İşçi turunun süresi doldu.', 'Worker turn timed out.'), 'TimeoutError');
  }
}

/** A Hub wake can replace the observed promise before its await resumes.
 * Claim the handle synchronously after the last admitted turn, with no await gap. */
export async function retireWhenIdle(latest: () => Promise<void>, detach: () => Promise<void>) {
  let observed;
  do {
    observed = latest();
    await observed;
  } while (observed !== latest());
  await detach();
}

export async function openWorker(ctx: ExtensionContext, options: WorkerOptions): Promise<Worker> {
  const { language = (): Language => 'tr' } = options;
  function cancelled() {
    return new DOMException(t(language(), 'İşçi turu iptal edildi.', 'Worker turn cancelled.'), 'AbortError');
  }
  const reason = compatible(ctx, language());
  if (reason) throw new Error(reason);
  const cwd = options.cwd ?? ctx.cwd;
  const model = options.model ?? ctx.model;
  if (!model) throw new Error(t(language(), 'İşçi için model seçilmedi.', 'No model selected for the worker.'));
  const parent = ctx.modelRegistry.mirrorInputs().settings!;
  const scoped = await (options.settings ?? parent).cloneForCwd(cwd);
  const settings = workerSettings(parent, scoped, ctx.cwd, options.externalTools);
  const observing = observer(options.name);
  const {toolNames, customTools} = restrictedTools(options, parent, settings);
  const {session} = await createAgentSession({
    cwd, model, settings, modelRegistry: ctx.modelRegistry, authStorage: ctx.modelRegistry.authStorage,
    credentialSourceSessionId: ctx.sessionManager.getSessionId(),
    sessionManager: SessionManager.inMemory(cwd), agentRegistry: new AgentRegistry(), bindProcessState: false,
    disableExtensionDiscovery: true, restrictToolNames: true, allowRestrictedCustomTools: true,
    toolNames, customTools, requireYieldTool: false, enableMCP: false, enableIrc: false, enableLsp: false,
    skipPythonPreflight: true, disableModelFallback: true, disableServerSideFallback: true,
    suppressAutoPrewalk: true, cacheWarming: 'off', waitShellJobs: true, strictJobScope: true,
    ...(observing ? {systemPrompt: options.brief, skills: []}
      : {appendSystemPrompt: options.brief, skills: options.skills ?? [], contextFiles: options.contextFiles}),
    thinkingLevel: options.thinkingLevel, noContextFiles: true, rules: [], promptTemplates: [], slashCommands: [],
    deadline: options.deadline, costGate: options.costGate,
  });

  function checkTools(names: string[]) {
    const enabled = session.getEnabledToolNames();
    if (enabled.some(name => !names.includes(name)) ||
        session.getActiveToolNames().some(name => !names.includes(name)) ||
        session.getMountedToolCommandNames().length ||
        (!enabled.some(name => mutations.includes(name)) &&
          enabled.some(name => reads.includes(name) && session.hasBuiltInTool(name))) ||
        customTools.some(tool => names.includes(tool.name) &&
          (!enabled.includes(tool.name) || session.hasBuiltInTool(tool.name)))) {
      throw new Error(t(language(), 'OMP işçi araçlarını izin verilen listeyle sınırlayamadı.',
        'OMP could not restrict worker tools to the allowed list.'));
    }
  }
  try {
    if (options.compactionModels !== undefined) {
      const workerSession: WorkerSession = session;
      if (!workerSession.setCompactionModelOrder) throw new Error(t(language(),
        'compaction.model için omp-swarm komutunu kullanın.', 'Use the omp-swarm launcher for compaction.model.'));
      workerSession.setCompactionModelOrder(options.compactionModels);
    }
    checkTools(toolNames);
    if (session.model?.id !== model.id || session.model.provider !== model.provider) {
      throw new Error(t(language(), 'OMP istenen işçi modelini kullanamadı.', 'OMP could not use the requested worker model.'));
    }
  } catch (error) {
    await session.dispose();
    throw error;
  }

  const lifetime = new AbortController();
  let hub: ExtensionAgentStarted | undefined;
  let active: ExtensionAgentRunContext | undefined;
  let direct: boolean | undefined;
  let runningTool = false;
  function refreshLanguage() {
    if (active && direct !== undefined) active.setActivity(turnActivity(language(), direct, runningTool));
  }
  let turnNames: string[] | undefined;
  let closing: Promise<void> | undefined;
  let settled = Promise.resolve();
  let queue = Promise.resolve();
  const removeGate = session.agent.addBeforeModelCall(() => {
    if (!active || active.signal.aborted || lifetime.signal.aborted || options.shouldPark?.()) return {stop: true};
  });

  function currentTools() {
    const current = restrictedTools(options, parent, settings);
    return current.toolNames.filter(name => {
      if (!toolNames.includes(name) || (direct && publishes.includes(name))) return false;
      // The SDK's implementation for a name is fixed at session creation. A
      // newly required root guard cannot be supplied by a native reader.
      return !reads.includes(name) || !session.hasBuiltInTool(name) ||
        !current.customTools.some(tool => tool.name === name);
    });
  }

  function permits(name: string) {
    if (lifetime.signal.aborted || active?.signal.aborted ||
        !(turnNames ?? session.getEnabledToolNames()).includes(name)) return false;
    return currentTools().includes(name);
  }

  async function aside(text: string) {
    if (lifetime.signal.aborted || active?.signal.aborted || direct !== false || !session.isStreaming || options.shouldPark?.()) {
      throw new Error(t(language(), 'İşçi ortak iletiye hazır değil.', 'The worker is not ready for a public message.'));
    }
    // Streaming + agent attribution goes straight to the literal aside queue. Idle
    // sendUserMessage would instead run prompt() and auto-attach @file references.
    await session.sendUserMessage(text, {deliverAs: 'aside', attribution: 'agent'});
  }

  async function execute(turn: ExtensionAgentRunContext, text: string | undefined, privateTurn: boolean, followUp?: FollowUp) {
    const signal = AbortSignal.any([turn.signal, lifetime.signal]);
    let release: void | Release = undefined;
    let aborting: Promise<void> | undefined;
    let last: Assistant | undefined;
    let result = '';
    const previousRefusal = session.costCapRefusal;
    const abort = () => { aborting = session.abort({reason: AGENT_KILL_LABEL}); };
    signal.addEventListener('abort', abort, {once: true});
    active = turn;
    direct = privateTurn;
    runningTool = false;
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'tool_execution_start') {
        runningTool = true;
        refreshLanguage();
      }
      if (event.type !== 'message_end') return;
      const {message} = event;
      options.onMessage?.(message, privateTurn);
      if (message.role !== 'assistant') return;
      last = message;
      const row = hubMessage(message, privateTurn);
      turn.append(row);
      // Auto-retry emits message_end for the failed attempt before retrying; its partial usage must not double count.
      if (message.stopReason !== 'error' && message.stopReason !== 'aborted') options.onUsage?.(message.usage, privateTurn);
      result = privateTurn ? visible(message) : row.content[0]?.type === 'text' ? row.content[0].text : '';
      if (result) options.onText?.(result, privateTurn);
    });
    try {
      if (signal.aborted) throw cancelled();
      refreshLanguage();
      // Claims use the same ceiling as dispatch. Waiting for a claim may
      // remove permissions, but must never add a previously unclaimed write.
      const admitted = currentTools();
      turnNames = admitted;
      const admission = await options.beforeTurn?.(privateTurn, signal, followUp);
      if (admission === 'queued') return hubResult(admission, '', language());
      release = admission;
      const permitted = currentTools().filter(name => admitted.includes(name));
      turnNames = permitted;
      const enabled = session.getEnabledToolNames();
      if (enabled.length !== permitted.length || enabled.some(name => !permitted.includes(name))) {
        await session.setActiveToolsByName(permitted, {modeSwitch: true});
      }
      checkTools(permitted);
      if (signal.aborted) throw cancelled();
      const expired = turnLimit(previousRefusal, session.costCapRefusal, options.deadline, false, language());
      if (expired) throw expired;
      if (text === undefined) {
        await session.agent.continue(signal);
      } else {
        // Session.prompt expands @file even with templates and commands disabled.
        // Submit an attributed, already-prepared message to the same SDK agent loop.
        const message: ExtensionAgentMessage = {
          role: 'user', content: text, attribution: privateTurn ? 'user' : 'agent', timestamp: Date.now(),
        };
        if (!privateTurn) turn.append(message);
        await session.agent.prompt(message);
      }
      await session.waitForRunEnd();
      if (signal.aborted) throw cancelled();
      const limit = turnLimit(previousRefusal, session.costCapRefusal, options.deadline, options.shouldPark?.() === true, language());
      if (limit) throw limit;
      if (last?.stopReason === 'aborted') throw cancelled();
      if (last?.stopReason === 'error') throw new Error(last.errorMessage || t(language(), 'Model yanıtı başarısız.', 'Model response failed.'));
      return hubResult(privateTurn ? 'private' : 'public', result, language());
    } catch (cause) {
      const error = signal.aborted ? cancelled() : cause instanceof Error ? cause : new Error(String(cause));
      options.onError?.(error, privateTurn);
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      unsubscribe();
      active = undefined;
      direct = undefined;
      turnNames = undefined;
      try { await aborting; } finally { release?.(); }
    }
  }

  // Hub jobs report only safe failures. The scheduler still receives the actual local error.
  function start(turn: ExtensionAgentRunContext, text: string | undefined, privateTurn: boolean, followUp?: FollowUp) {
    const work = execute(turn, text, privateTurn, followUp);
    settled = work.then(() => {}, () => {});
    return work;
  }
  function publish(work: Promise<string>) {
    return work.catch(() => { throw new Error(t(language(), 'İşçi turu tamamlanamadı.', 'Worker turn could not be completed.')); });
  }

  async function detach() {
    const previous = hub;
    hub = undefined;
    await previous?.close();
  }

  async function register(text: string | undefined, privateTurn: boolean) {
    if (lifetime.signal.aborted) throw cancelled();
    await retireWhenIdle(() => settled, detach);
    if (lifetime.signal.aborted) throw cancelled();
    // startAgent registers the task synchronously with its job manager, not the model.
    let first!: Promise<string>;
    hub = await ctx.startAgent!({
      name: options.name, agent: 'swarm', description: options.name, model: session.model?.id,
      recordOperatorMessages: false,
      onMessage(message) {
        if (lifetime.signal.aborted) throw cancelled();
        if (message.operator) return options.onOperator(message.text);
        if (options.onPeer) return options.onPeer(message.text, message.from);
        return aside(message.text);
      },
      onFollowUp(message, turn) {
        if (lifetime.signal.aborted || hub?.id !== turn.id) return Promise.reject(cancelled());
        return publish(start(turn, message.text, message.operator === true, message));
      },
    }, turn => {
      first = start(turn, text, privateTurn);
      return publish(first);
    });
    await first;
  }

  async function dispose() {
    lifetime.abort();
    try {
      await detach();
      await queue;
      // A startAgent call already in flight may just have delivered its handle.
      if (hub) await detach();
      await settled;
    } finally {
      removeGate();
      await session.dispose();
    }
  }

  return {
    session, permits, aside, refreshLanguage,
    grantedTools() {
      if (lifetime.signal.aborted || active?.signal.aborted) return [];
      const enabled = turnNames ?? session.getEnabledToolNames();
      return currentTools().filter(name => enabled.includes(name));
    },
    get hubId() { return active?.id ?? hub?.id; },
    get direct() { return direct; },
    run(text, privateTurn) {
      const work = queue.then(() => register(text, privateTurn));
      queue = work.catch(() => {});
      return work;
    },
    close() { return closing ??= dispose(); },
  };
}
