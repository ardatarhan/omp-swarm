import { resolve } from 'node:path';
import {
  AgentRegistry, createAgentSession, SessionManager, VERSION,
  type AgentSession, type AgentSessionEvent, type ExtensionAgentMessage,
  type ExtensionAgentRunContext, type ExtensionAgentStarted, type ExtensionContext, type Settings,
} from '@oh-my-pi/pi-coding-agent';
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from '@oh-my-pi/pi-coding-agent/tools/approval';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';

export type Options = NonNullable<Parameters<typeof createAgentSession>[0]>;
type Assistant = Extract<ExtensionAgentMessage, {role: 'assistant'}>;
type Message = Extract<AgentSessionEvent, {type: 'message_end'}>['message'];
type Release = () => void;

type ToolOptions = Pick<Options, 'customTools'> & {
  tools: readonly string[];
  parentTools?: readonly string[] | (() => readonly string[]);
  readOnly?: boolean;
  /** Root-scoped replacements, never unrestricted SDK file tools. */
  guardedTools?: Options['customTools'];
};

export type WorkerOptions = ToolOptions & Pick<Options,
  'cwd' | 'model' | 'settings' | 'thinkingLevel' | 'skills' | 'contextFiles' | 'deadline' | 'costGate'
> & {
  name: string;
  brief: string;
  onOperator(text: string): void;
  onPeer?(text: string, from: string): void;
  /** Local history only: messages and errors may contain private content. */
  onMessage?(message: Message, direct: boolean): void;
  onText?(text: string, direct: boolean): void;
  onUsage?(usage: Assistant['usage'], direct: boolean): void;
  onError?(error: Error, direct: boolean): void;
  beforeTurn?(direct: boolean, signal: AbortSignal): void | Release | Promise<void | Release>;
  shouldPark?(): boolean;
};

export interface Worker {
  readonly session: AgentSession;
  readonly hubId: string | undefined;
  readonly direct: boolean | undefined;
  permits(name: string): boolean;
  /** Undefined continues the caller's prepared context, without replaying a failed batch via retry(). */
  run(text: string | undefined, direct: boolean): Promise<void>;
  aside(text: string): Promise<void>;
  close(): Promise<void>;
}

const reads = ['read', 'grep', 'find'];
const builtin = [...reads, 'edit', 'write', 'bash'];
const board = ['read_board', 'post_to_board', 'swarm_wait', 'checkpoint', 'read_overview', 'publish_overview', 'batch'];
const publishes = ['post_to_board', 'publish_overview', 'checkpoint'];

export function allowed(requested: readonly string[], parent: readonly string[], readOnly: boolean) {
  const safe = readOnly ? reads : builtin;
  return [...new Set(requested)].filter(name => safe.includes(name) && parent.includes(name));
}

function approved(settings: Settings, name: string) {
  const {approvalMode, userPolicies} = resolveApprovalFromContext({settings});
  const approval = reads.includes(name) ? 'read' : name === 'bash' ? 'exec' : 'write';
  const decision = resolveApproval({name, approval}, {}, approvalMode, userPolicies);
  // File reads in cached mode need a target grant. No parent grant is transferable.
  return decision.policy === 'allow' && !(approvalMode === 'always-ask-cached' && decision.source === 'mode');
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
  const customTools = (options.customTools ?? []).filter(tool => board.includes(tool.name));
  const requested = allowed(options.tools, active, readOnly);
  const sameInterceptor = !requested.length || samePolicy(parent, settings, ['toolInterceptor.enabled', 'toolInterceptor.rules']);
  const toolNames = requested.filter(name => {
    if (!sameInterceptor || !approved(parent, name) || !approved(settings, name)) return false;
    if (name === 'bash' && !samePolicy(parent, settings, [
      'bash.patterns', 'bash.allowCompoundCommands', 'bash.gitGuard', 'bashInterceptor.enabled', 'bashInterceptor.patterns',
    ])) return false;
    if (!readOnly) return true;
    const guarded = options.guardedTools?.find(tool => tool.name === name);
    if (!guarded) return false;
    if (!guarded.approvalCacheTargets &&
        (approvalRestrictions(parent, undefined) || approvalRestrictions(settings, undefined))) return false;
    customTools.push(guarded);
    return true;
  });
  for (const {name} of customTools) if (!toolNames.includes(name)) toolNames.push(name);
  return {toolNames, customTools};
}

export function compatible(ctx: ExtensionContext): string | undefined {
  // restrictToolNames and allowRestrictedCustomTools are SDK options, not runtime feature flags.
  if (VERSION !== '19.8.14' || typeof createAgentSession !== 'function') {
    return 'Kısıtlı işçi araçları için OMP 19.8.14 gerekir.';
  }
  if (typeof ctx.startAgent !== 'function') return 'Agent Hub başlatılamıyor: ctx.startAgent yok.';
  if (typeof AgentRegistry !== 'function' || typeof SessionManager?.inMemory !== 'function') {
    return 'OMP yalıtılmış işçi kaydını desteklemiyor.';
  }
  if (!ctx.modelRegistry?.authStorage || typeof ctx.modelRegistry.mirrorInputs?.().settings?.cloneForCwd !== 'function') {
    return 'Ana oturumun model, kimlik veya izin ayarları devralınamıyor.';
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

function cancelled() {
  return new DOMException('İşçi turu iptal edildi.', 'AbortError');
}

export async function openWorker(ctx: ExtensionContext, options: WorkerOptions): Promise<Worker> {
  const reason = compatible(ctx);
  if (reason) throw new Error(reason);
  const cwd = options.cwd ?? ctx.cwd;
  const model = options.model ?? ctx.model;
  if (!model) throw new Error('İşçi için model seçilmedi.');
  const parent = ctx.modelRegistry.mirrorInputs().settings!;
  const scoped = await (options.settings ?? parent).cloneForCwd(cwd);
  const folders = approvalRestrictions(parent, undefined)?.restrictedFolders;
  // Native checkpoint would force-enable rewind, even in a restricted session.
  const overrides: Record<string, unknown> = {'checkpoint.enabled': false};
  if (folders) {
    const inherited = folders.map(path => path.startsWith('~') ? path : resolve(ctx.cwd, path));
    overrides['tools.restrictedFolders'] = [...new Set([
      ...inherited, ...(approvalRestrictions(scoped, undefined)?.restrictedFolders ?? []),
    ])];
  }
  const settings = scoped.overlay(overrides, {derived: true});
  const {toolNames, customTools} = restrictedTools(options, parent, settings);
  const {session} = await createAgentSession({
    cwd, model, settings, modelRegistry: ctx.modelRegistry, authStorage: ctx.modelRegistry.authStorage,
    credentialSourceSessionId: ctx.sessionManager.getSessionId(),
    sessionManager: SessionManager.inMemory(cwd), agentRegistry: new AgentRegistry(), bindProcessState: false,
    disableExtensionDiscovery: true, restrictToolNames: true, allowRestrictedCustomTools: true,
    toolNames, customTools, requireYieldTool: false, enableMCP: false, enableIrc: false, enableLsp: false,
    skipPythonPreflight: true, disableModelFallback: true, disableServerSideFallback: true,
    suppressAutoPrewalk: true, cacheWarming: 'off', waitShellJobs: true, strictJobScope: true,
    appendSystemPrompt: options.brief, thinkingLevel: options.thinkingLevel, skills: options.skills ?? [],
    noContextFiles: true, contextFiles: options.contextFiles, rules: [], promptTemplates: [], slashCommands: [],
    deadline: options.deadline, costGate: options.costGate,
  });

  function checkTools(names: string[]) {
    const enabled = session.getEnabledToolNames();
    if (enabled.some(name => !names.includes(name)) ||
        session.getActiveToolNames().some(name => !names.includes(name)) ||
        session.getMountedToolCommandNames().length ||
        customTools.some(tool => names.includes(tool.name) &&
          (!enabled.includes(tool.name) || session.hasBuiltInTool(tool.name)))) {
      throw new Error('OMP işçi araçlarını izin verilen listeyle sınırlayamadı.');
    }
  }
  try {
    checkTools(toolNames);
    if (session.model?.id !== model.id || session.model.provider !== model.provider) {
      throw new Error('OMP istenen işçi modelini kullanamadı.');
    }
  } catch (error) {
    await session.dispose();
    throw error;
  }

  const lifetime = new AbortController();
  let hub: ExtensionAgentStarted | undefined;
  let active: ExtensionAgentRunContext | undefined;
  let direct: boolean | undefined;
  let closing: Promise<void> | undefined;
  let settled = Promise.resolve();
  let queue = Promise.resolve();
  const removeGate = session.agent.addBeforeModelCall(() => {
    if (options.shouldPark?.()) return {stop: true};
  });

  function permits(name: string) {
    if (lifetime.signal.aborted || active?.signal.aborted || !toolNames.includes(name) ||
        !session.getEnabledToolNames().includes(name)) return false;
    if (direct && publishes.includes(name)) return false;
    return restrictedTools(options, parent, settings).toolNames.includes(name);
  }

  async function aside(text: string) {
    if (lifetime.signal.aborted || active?.signal.aborted || direct !== false || !session.isStreaming || options.shouldPark?.()) {
      throw new Error('İşçi ortak iletiye hazır değil.');
    }
    await session.sendUserMessage(text, {deliverAs: 'aside', attribution: 'agent'});
  }

  async function execute(turn: ExtensionAgentRunContext, text: string | undefined, privateTurn: boolean) {
    const signal = AbortSignal.any([turn.signal, lifetime.signal]);
    let release: void | Release = undefined;
    let aborting: Promise<void> | undefined;
    let last: Assistant | undefined;
    let result = '';
    const abort = () => { aborting = session.abort(); };
    signal.addEventListener('abort', abort, {once: true});
    active = turn;
    direct = privateTurn;
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'tool_execution_start') {
        turn.setActivity(privateTurn ? 'Özel tur' : 'Araç çalışıyor');
      }
      if (event.type !== 'message_end') return;
      const {message} = event;
      options.onMessage?.(message, privateTurn);
      if (message.role !== 'assistant') return;
      last = message;
      const row = hubMessage(message, privateTurn);
      turn.append(row);
      options.onUsage?.(message.usage, privateTurn);
      result = privateTurn ? visible(message) : row.content[0]?.type === 'text' ? row.content[0].text : '';
      if (result) options.onText?.(result, privateTurn);
    });
    try {
      if (signal.aborted) throw cancelled();
      turn.setActivity(privateTurn ? 'Özel tur' : 'Çalışıyor');
      release = await options.beforeTurn?.(privateTurn, signal);
      const permitted = restrictedTools(options, parent, settings).toolNames.filter(name =>
        toolNames.includes(name) && !(privateTurn && publishes.includes(name)));
      const enabled = session.getEnabledToolNames();
      if (enabled.length !== permitted.length || enabled.some(name => !permitted.includes(name))) {
        await session.setActiveToolsByName(permitted, {modeSwitch: true});
      }
      checkTools(permitted);
      if (signal.aborted) throw cancelled();
      if (text === undefined) {
        await session.agent.continue(signal);
      } else {
        if (!privateTurn) turn.append({role: 'user', content: text, attribution: 'agent', timestamp: Date.now()});
        await session.prompt(text, {
          attribution: privateTurn ? 'user' : 'agent', userInitiated: privateTurn,
          runCommands: false, expandPromptTemplates: false, throwOnDrop: true,
        });
      }
      await session.waitForRunEnd();
      if (signal.aborted || last?.stopReason === 'aborted') throw cancelled();
      if (last?.stopReason === 'error') throw new Error(last.errorMessage || 'Model yanıtı başarısız.');
      return privateTurn ? 'Özel tur tamamlandı.' : result || 'Tur tamamlandı.';
    } catch (cause) {
      const error = signal.aborted ? cancelled() : cause instanceof Error ? cause : new Error(String(cause));
      options.onError?.(error, privateTurn);
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      unsubscribe();
      active = undefined;
      direct = undefined;
      try { await aborting; } finally { release?.(); }
    }
  }

  // Hub jobs report only safe failures. The scheduler still receives the actual local error.
  function start(turn: ExtensionAgentRunContext, text: string | undefined, privateTurn: boolean) {
    const work = execute(turn, text, privateTurn);
    settled = work.then(() => {}, () => {});
    return work;
  }
  function publish(work: Promise<string>) {
    return work.catch(() => { throw new Error('İşçi turu tamamlanamadı.'); });
  }

  async function detach() {
    const previous = hub;
    hub = undefined;
    await previous?.close();
  }

  async function register(text: string | undefined, privateTurn: boolean) {
    await settled;
    if (lifetime.signal.aborted) throw cancelled();
    await detach();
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
        return publish(start(turn, message.text, message.operator === true));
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
    session, permits, aside,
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
