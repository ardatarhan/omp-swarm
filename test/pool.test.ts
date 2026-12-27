import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { __saveDirsForTests, setAgentDir } from '@oh-my-pi/pi-utils/dirs';
import * as zod from '@oh-my-pi/omptype/zod';
import type { AgentContext, AgentMessage } from '@oh-my-pi/pi-agent-core';
import type { AssistantMessage } from '@oh-my-pi/pi-ai';
import { SessionManager, Settings, type AgentSessionEvent, type CustomTool } from '@oh-my-pi/pi-coding-agent';
import { Board, type Member } from '../src/board.ts';
import { restrictedTools, type openWorker, type Worker, type WorkerOptions } from '../src/host.ts';
import { WorkerPool } from '../src/pool.ts';
import { Swarm } from '../src/swarm.ts';

let restoreProfile: () => void;
beforeEach(() => {
  const reset = __saveDirsForTests();
  const dir = mkdtempSync(join(tmpdir(), 'swarm-pool-'));
  setAgentDir(dir);
  writeFileSync(join(dir, 'swarm.json'), JSON.stringify({ models: { default: { codemode: true } } }));
  restoreProfile = () => { reset(); rmSync(dir, { recursive: true, force: true }); };
});
afterEach(() => restoreProfile());

type Request = {
  name: string; direct: boolean; text?: string; model: string; messages: AgentMessage[]; signal: AbortSignal;
  invoke(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  emit(message: AgentMessage): void;
  event(event: AgentSessionEvent): void;
  beforeModel(dispatched?: boolean): Promise<AgentMessage[]>;
};
function reply(text: string, failed = false): AssistantMessage {
  return {
    role: 'assistant', api: 'openai-completions', provider: 'p', model: 'one', timestamp: 1,
    stopReason: failed ? 'error' : 'stop', errorMessage: failed ? text : undefined,
    content: failed ? [] : [{ type: 'text', text }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

// Stand in for the external Hub/model only. Use the actual mailbox, tools, claims and board.
function team(step: (request: Request) => Promise<void>) {
  const board = new Board();
  board.record({ type: 'start', goal: 'Paylaşılan proje', title: 'Proje' });
  type Host = Worker & { followUp(text: string, operator: boolean): Promise<void> };
  const hosts = new Map<string, Host>();
  const options = new Map<string, WorkerOptions>();
  const requests: Request[] = [];
  const hubWork: string[] = [];
  const executed: string[] = [];
  let compactions = 0;
  const models = ['one', 'two'].map(id => ({ provider: 'p', id, contextWindow: 100000 }));
  const swarm = {
    board, active: true,
    ctx: { cwd: process.cwd(), skills: [], isProjectTrusted: () => false, models: { list: () => models }, model: models[0] },
    pi: { zod, getActiveTools: () => ['read', 'edit', 'bash'] },
    post: (...args: Parameters<Swarm['post']>) => board.post(args[0], args[1], args[2]).post,
    hubWork(name: string) { hubWork.push(name); },
    overview: () => ({ plan: {}, view: { as_of_seq: 1, reel: { frames: [{ path: '/private/file' }] } } }),
  };
  const open: typeof openWorker = async (_, opts) => {
    const stop = new AbortController();
    const name = opts.name;
    let messages: AgentMessage[] = [];
    let model = opts.model!;
    let direct: boolean | undefined;
    let notify: ((event: AgentSessionEvent) => void) | undefined;
    let beforeModel: ((signal: AbortSignal | undefined, context: AgentContext) => void | Promise<void>) | undefined;
    const sessionManager = SessionManager.inMemory(opts.cwd);
    const session = {
      get model() { return model; },
      agent: {
        state: { get messages() { return messages; } },
        replaceMessages(next: AgentMessage[]) { messages = next; },
        appendMessage(message: AgentMessage) { messages.push(message); },
        addBeforeModelCallHook(hook: typeof beforeModel) { beforeModel = hook; return () => { beforeModel = undefined; }; },
      },
      sessionManager,
      buildDisplaySessionContext() { return sessionManager.buildSessionContext(); },
      replaceMessagesFromSessionContext(next: AgentMessage[]) { messages = next; },
      subscribe(listener: typeof notify) { notify = listener; return () => { notify = undefined; }; },
      async setModelTemporary(next: typeof model) { model = next; },
      async compact() { compactions++; return { summary: 'prior', firstKeptEntryId: 'k', tokensBefore: 50000 }; },
      requestCheckpointCompaction() { compactions++; },
      getActiveToolNames: () => opts.tools,
      getEvalBridgeToolNames: () => ['read', 'bash'],
      getToolForEvalBridge(tool: string) {
        return { name: tool, parameters: zod.object({ path: zod.string() }),
          async execute(_id: string, args: { path: string }, _signal: AbortSignal, _update: unknown, ctx?: { toolNames: string[] }) {
            if (tool === 'bash' && ctx?.toolNames?.includes('read')) throw new Error('Use read instead');
            executed.push(`${tool}:${args.path}`);
            return { content: [{ type: 'text', text: args.path }], details: {} };
          } };
      },
    } as unknown as Worker['session'];
    const worker: Host = {
      session, hubId: name, get direct() { return direct; }, permits: tool => opts.tools.includes(tool),
      grantedTools: () => [...new Set([...opts.tools, ...(opts.customTools ?? []).map(t => t.name)])],
      run: (text, direct) => execute(text, direct),
      followUp: (text, operator) => execute(text, operator, { text, from: operator ? 'user' : 'peer', operator: operator ? true : undefined }),
      async aside(text) {
        // OMP accepts an aside even when the next step will be a parked boundary.
        messages.push({ role: 'user', content: text, attribution: 'agent', timestamp: 1 });
      },
      async close() { stop.abort(); },
    };
    async function execute(text: string | undefined, privateTurn: boolean, followUp?: { text: string; from: string; operator?: true }) {
      direct = privateTurn;
      const release = await opts.beforeTurn?.(privateTurn, stop.signal, followUp);
      if (release === 'queued') { direct = undefined; return; }
      function emit(message: AgentMessage) {
        messages.push(message);
        if (message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult') sessionManager.appendMessage(message);
        notify?.({ type: 'message_end', message });
        opts.onMessage?.(message, privateTurn);
      }
      try {
        if (text) emit({ role: 'user', content: text, timestamp: 1 });
        const request: Request = { name, text, direct: privateTurn, signal: stop.signal, model: model.id, messages: [], emit,
          event(event) { notify?.(event); },
          async beforeModel(dispatched = true) {
            const context: AgentContext = { systemPrompt: [], messages: messages.slice() };
            await beforeModel?.(stop.signal, context);
            if (dispatched && !opts.shouldPark?.()) notify?.({ type: 'message_start', message: reply('') });
            return context.messages;
          },
          async invoke(toolName, args = {}, signal = stop.signal) {
            const tool = opts.customTools?.find(t => t.name === toolName) as CustomTool | undefined;
            if (!tool) throw new Error(`Unavailable: ${toolName}`);
            const ctx = swarm.ctx as unknown as Parameters<CustomTool['execute']>[3];
            const result = await tool.execute('t', args, () => {}, ctx, signal);
            emit({ role: 'toolResult', toolName, toolCallId: 't', timestamp: 2, isError: false, ...result });
            return result.content.map(part => part.type === 'text' ? part.text : '').join('');
          },
        };
        request.messages = await request.beforeModel();
        requests.push(request);
        await step(request);
      } catch (error) {
        opts.onError?.(error as Error, privateTurn);
        throw error;
      } finally { direct = undefined; release?.(); }
    }
    hosts.set(name, worker);
    options.set(name, opts);
    return worker;
  };
  const pool = new WorkerPool(swarm as unknown as Swarm, open);
  function add(name: string, fields: Partial<Member> = {}) {
    const member: Member = { name, brief: 'work', model: 'p/one', level: 'off', cwd: process.cwd(), state: 'waiting',
      stage: 'working', started: 0, activity: '', cursor: 0, ...fields };
    board.update(member);
    return member;
  }
  add('coordinator');
  function send(m: Member, body = 'work') {
    const { post } = board.post('coordinator', `@${m.name} ${body}`);
    pool.send(m, { kind: 'public', post });
    return post;
  }
  return { board, pool, send, add, hosts, options, requests, executed, hubWork, swarm, open, get compactions() { return compactions; } };
}

for (const boundary of ['swarm_wait', 'post_to_board', 'model', 'read_board', 'retry'] as const) {
  test(`pending mention is delivered exactly once across ${boundary}`, async () => {
    const modelInputs: string[] = [];
    const t = team(async r => {
      modelInputs.push(r.text!);
      if (t.requests.length > 1) return;
      t.send(m, 'next-42');
      await Promise.resolve();
      await Promise.resolve();
      if (m.delivered?.includes(2)) throw new Error('A queued input is not a receipt');
      if (boundary === 'post_to_board') await r.invoke(boundary, { message: 'ready', wait: true });
      else if (boundary === 'swarm_wait') await r.invoke(boundary);
      else if (boundary === 'read_board') await r.invoke(boundary);
      else if (boundary === 'retry') await r.beforeModel(false);
      const context = await r.beforeModel();
      if (!t.options.get('ui')!.shouldPark?.()) modelInputs.push(JSON.stringify(context));
    });
    const m = t.add('ui');
    t.send(m);
    await t.pool.idle(m.name);
    expect(m.state).toBe('waiting');
    expect(modelInputs.join(' ').match(/next-42/g)).toHaveLength(1);
    expect(JSON.stringify(t.board.history.get('ui')).match(/next-42/g)).toHaveLength(1);
    expect(t.requests.length).toBe(boundary === 'swarm_wait' || boundary === 'post_to_board' ? 2 : 1);
    expect(t.board.read(m)).not.toContain('next-42');
    await t.pool.close();
  });
}

test('open workers use the new language on later turns, including safe quota notifications', async () => {
  const activities: string[] = [];
  const errors: string[] = [];
  const t = team(async r => {
    activities.push(m.activity);
    try { await r.invoke('checkpoint', { name: 'Özet' }); }
    catch (error) { errors.push((error as Error).message); }
    if (t.requests.length === 2) throw new Error('Usage limit reached RAW');
  });
  const m = t.add('ui');
  t.board.languageMode = 'tr';
  t.send(m);
  await t.pool.idle(m.name);
  t.board.languageMode = 'en';
  t.send(m, 'Çalışıyor');
  await t.pool.idle(m.name);
  expect(activities).toEqual(['Çalışıyor', 'Working']);
  expect(errors[0]).toMatch(/bulunamadı: Özet/);
  expect(errors[1]).toMatch(/not found: Özet/i);
  expect(t.requests[1].text).toContain('Çalışıyor');
  expect(t.board.posts.at(-1)?.body).toMatch(/@coordinator .*quota/);
  expect(JSON.stringify(t.board.posts)).not.toContain('RAW');
  await t.pool.close();
});

test('a fallback that fails after a language change reports only the current safe quota message', async () => {
  const t = team(async () => {
    t.hosts.get('ui')!.session.setModelTemporary = async () => {
      t.board.languageMode = 'en';
      t.pool.refreshLanguage();
      throw new Error('private model details');
    };
    throw new Error('Usage limit reached RAW');
  });
  const m = t.add('ui', { models: ['p/one', 'p/two'] });
  t.board.languageMode = 'tr';
  t.send(m);
  await t.pool.idle(m.name);
  expect(t.board.posts.at(-1)?.body).toMatch(/@coordinator .*quota/);
  expect(JSON.stringify(t.board.posts)).not.toMatch(/RAW|private model details/);
  await t.pool.close();
});

test('a language refresh changes live private activity, without journaling or revealing input', async () => {
  const activities: string[] = [];
  let saved = 0;
  let refreshWrites = 0;
  const t = team(async () => {
    const prior = saved;
    activities.push(m.activity);
    t.board.languageMode = 'en';
    t.pool.refreshLanguage();
    activities.push(m.activity);
    refreshWrites = saved - prior;
  });
  t.board.save = () => { saved++; };
  const m = t.add('ui');
  t.board.languageMode = 'tr';
  t.pool.send(m, { kind: 'private', text: 'gizli' });
  await t.pool.idle(m.name);
  expect(activities).toEqual(['Özel tur', 'Private turn']);
  expect(refreshWrites).toBe(0);
  expect(t.board.posts).toEqual([]);
  await t.pool.close();
});

test('a public Hub followup may read a post while the mailbox waits for its release', async () => {
  let page = '';
  const t = team(async r => {
    if (r.text !== 'peer') return;
    t.send(m, 'already read');
    page = await r.invoke('read_board');
  });
  const m = t.add('ui');
  t.send(m);
  await t.pool.idle(m.name);
  await t.hosts.get(m.name)!.followUp('peer', false);
  await t.pool.idle(m.name);
  expect(page).toContain('already read');
  expect(t.requests).toHaveLength(2);
  await t.pool.close();
});

test('a reopened worker has a real SDK branch for compaction and restores it after a private turn', async () => {
  const t = team(async r => { r.emit(reply(r.direct ? 'private response' : 'complete')); });
  const m = t.add('ui');
  t.board.record({ type: 'history', name: m.name, messages: [
    { role: 'user', content: 'original assignment', timestamp: 0 },
    reply('previous work'),
  ] });
  t.pool.send(m, { kind: 'private', text: 'private question' });
  await t.pool.idle(m.name);
  const { session } = t.hosts.get(m.name)!;
  const branch = JSON.stringify(session.sessionManager.getBranch());
  expect(branch).toContain('original assignment');
  expect(branch).toContain('previous work');
  expect(branch).not.toContain('private');
  t.send(m);
  await t.pool.idle(m.name);
  expect(JSON.stringify(t.requests[1].messages)).toContain('previous work');
  expect(JSON.stringify(t.requests[1].messages)).not.toContain('private');
  await t.pool.close();
});

test('private read_board pages advance independently from the shared member cursor', async () => {
  const pages: string[] = [];
  const t = team(async r => {
    pages.push(await r.invoke('read_board', { limit: 1 }), await r.invoke('read_board', { limit: 1 }));
  });
  const m = t.add('ui');
  t.board.post('coordinator', 'first-1');
  t.board.post('coordinator', 'second-2');
  t.pool.send(m, { kind: 'private', text: 'inspect' });
  await t.pool.idle(m.name);
  expect(pages[0]).toContain('first-1');
  expect(pages[1]).toContain('second-2');
  expect(t.board.read(m)).toContain('first-1');
  await t.pool.close();
});

test('codemode keeps the child tool context needed by bash interception', async () => {
  let error = '';
  const t = team(async r => {
    try { await r.invoke('codemode', { code: `return tool('bash', {path:'cat file'})` }); }
    catch (e) { error = (e as Error).message; }
  });
  t.send(t.add('api', { codemode: true, tools: ['read', 'bash'] }));
  await t.pool.idle('api');
  expect(error).toBe('Use read instead');
  expect(t.executed).toEqual([]);
  await t.pool.close();
});

test('policy removal of every mutation leaves only guarded inspection and no writer reservation', async () => {
  const denied = Settings.isolated({ 'tools.approval': { edit: 'deny' } });
  let error = '';
  const t = team(async r => {
    try { await r.invoke('read', { path: '../outside' }); }
    catch (e) { error = (e as Error).message; }
  });
  const m = t.add('ui', { tools: ['read', 'edit'], paths: ['../invalid-claim'] });
  const pool = new WorkerPool(t.swarm as unknown as Swarm, (ctx, options) => {
    const effective = restrictedTools(options, denied);
    return t.open(ctx, { ...options, tools: effective.toolNames, customTools: effective.customTools });
  });
  pool.send(m, { kind: 'wake', text: 'inspect' });
  await pool.idle(m.name);
  expect(m.state).toBe('waiting');
  expect(error).toMatch(/workspace.*traversal/i);
  expect(pool.grantedTools(m.name)).toContain('read');
  expect(pool.grantedTools(m.name)).not.toContain('edit');
  await pool.close();
});

test('a private Hub wake racing old-handle retirement cannot leak into either public prompt', async () => {
  const t = team(async r => {
    r.emit(reply(r.direct ? 'private-42 reply' : 'public reply'));
  });
  const m = t.add('ui');
  t.send(m, 'first');
  await t.pool.idle(m.name);
  const host = t.hosts.get(m.name)!;
  const dispatch = host.run;
  // onFollowUp wins the last await in retireWhenIdle, after the mailbox already reserved 'second'.
  host.run = async (text, direct) => {
    host.run = dispatch;
    await host.followUp('private-42 question', true);
    await dispatch(text, direct);
  };
  t.send(m, 'second');
  await t.pool.idle(m.name);
  t.send(m, 'third');
  await t.pool.idle(m.name);
  expect(t.requests.filter(r => r.direct).map(r => r.text)).toEqual(['private-42 question']);
  expect(JSON.stringify(t.requests.filter(r => !r.direct).map(r => r.messages))).not.toContain('private-42');
  expect(t.requests.map(r => r.direct)).toEqual([false, false, true, false]);
  expect(t.board.posts.map(p => p.body)).toEqual(['@ui first', '@ui second', '@ui third']);
  expect(t.hubWork).toEqual(['ui']);
  expect(m.state).toBe('waiting');
  await t.pool.close();
});

test('a peer Hub wake racing private fallback is delivered once after private rollback', async () => {
  const t = team(async r => {
    if (r.direct && r.model === 'one') {
      r.emit(reply('quota exceeded', true));
      throw new Error('quota exceeded');
    }
    if (r.direct) r.emit(reply('private-63 reply'));
  });
  const m = t.add('ui', { models: ['p/one', 'p/two'] });
  t.send(m);
  await t.pool.idle(m.name);
  const host = t.hosts.get(m.name)!;
  const dispatch = host.run;
  host.run = async (text, direct) => {
    host.run = dispatch;
    await host.followUp('shared question', false);
    await dispatch(text, direct);
  };
  await expect(host.followUp('private-63 question', true)).rejects.toThrow('quota');
  await t.pool.idle(m.name);
  expect(t.requests.map(r => r.direct)).toEqual([false, true, true, false]);
  expect(t.requests.at(-1)!.text).toBe('From peer: shared question');
  expect(JSON.stringify(t.requests.at(-1)!.messages)).not.toContain('private-63');
  expect(t.board.posts.map(p => p.body)).toEqual(['@ui work']);
  expect(m.state).toBe('waiting');
  await t.pool.close();
});

test('an already admitted idle Hub turn restores the public leaf before the mailbox proceeds', async () => {
  const t = team(async r => {
    if (r.direct) {
      t.send(m, 'next');
      r.emit(reply('private-77 reply'));
    }
  });
  const m = t.add('ui');
  t.send(m);
  await t.pool.idle(m.name);
  await t.hosts.get(m.name)!.followUp('private-77 question', true);
  await t.pool.idle(m.name);
  expect(t.requests.map(r => r.direct)).toEqual([false, true, false]);
  expect(JSON.stringify(t.requests.at(-1)!.messages)).not.toContain('private-77');
  expect(t.hubWork).toEqual(['ui']);
  await t.pool.close();
});

test('a large public checkpoint with a final post requests maintenance without waking the worker', async () => {
  const t = team(async r => {
    const message = reply('');
    message.usage.totalTokens = 210_000;
    message.stopReason = 'toolUse';
    message.content = [{ type: 'toolCall', name: 'post_to_board', id: 't', arguments: {} }];
    r.emit(message);
    await r.invoke('post_to_board', { message: 'Ready', status: 'done', wait: true,
      checkpoint: { name: 'build', summary: 'All checks passed' } });
  });
  const m = t.add('build');
  t.send(m);
  await t.pool.idle(m.name);
  expect(t.compactions).toBe(1);
  expect(t.requests).toHaveLength(1);
  expect(m).toMatchObject({ state: 'waiting', stage: 'done' });
  expect(JSON.stringify(t.board.history.get(m.name))).toContain('All checks passed');
  await t.pool.close();
});

test('a private turn cannot publish, consume a queued call, or leak into a later public context', async () => {
  const blocked: string[] = [];
  const t = team(async r => {
    if (r.direct) {
      const post = t.send(m, 'public');
      t.pool.send(m, { kind: 'public', post });
      try { await r.invoke('post_to_board', { message: '@coordinator secret', status: 'done' }); }
      catch { blocked.push('post'); }
      await r.invoke('read_board');
      r.emit(reply('secret reply'));
    } else {
      await r.invoke('post_to_board', { message: '@coordinator result', status: 'blocked', wait: true,
        checkpoint: { name: 'a', summary: 'complete' } });
    }
  });
  const m = t.add('ui');
  t.pool.send(m, { kind: 'private', text: 'secret prompt' });
  expect(m.state).toBe('working');
  await t.pool.idle(m.name);
  expect(t.requests.map(r => r.direct)).toEqual([true, false]);
  expect(blocked).toEqual(['post']);
  expect(JSON.stringify(t.requests[1].messages)).not.toContain('secret');
  expect(t.board.posts.map(p => p.body)).toEqual(['@ui public', '@coordinator result']);
  expect(m).toMatchObject({ stage: 'blocked', state: 'waiting' });
  expect(JSON.stringify(t.board.history.get('ui'))).toContain('complete');
  await t.pool.close();
});

test('Hub followups hold overlapping writer claims, while unrelated work proceeds; close joins cancellation', async () => {
  const entered = Promise.withResolvers<void>();
  const t = team(async r => {
    if (r.text === 'hub') {
      entered.resolve();
      const abort = Promise.withResolvers<void>();
      r.signal.addEventListener('abort', () => abort.resolve(), { once: true });
      await abort.promise;
      r.emit(reply('after close'));
    }
  });
  const a = t.add('a', { paths: ['src'] });
  t.send(a);
  await t.pool.idle('a');
  const follow = t.hosts.get('a')!.followUp('hub', true);
  await entered.promise;
  expect(t.pool.busy('a')).toBe(true);
  expect(t.hubWork).toEqual(['a']);
  const b = t.add('b', { paths: ['src/other.ts'] });
  t.send(b);
  t.send(t.add('c', { paths: ['test'] }));
  await t.pool.idle('c');
  expect(t.pool.busy('b')).toBe(true);
  expect(t.requests.map(r => r.name)).toEqual(['a', 'a', 'c']);
  await t.pool.close('a');
  await follow;
  await t.pool.idle('b');
  expect(t.requests.at(-1)?.name).toBe('b');
  expect(JSON.stringify(t.board.history.get('a'))).not.toContain('after close');
  await t.pool.close();
});

test('an explicit model switch resumes only unsubmitted mail in FIFO order after quota pause', async () => {
  const t = team(async r => {
    if (r.model === 'one') {
      swarm.post('coordinator', '@ui public-next');
      swarm.direct('ui', 'private-next');
      swarm.post('coordinator', '@ui public-last');
      await Promise.resolve();
      r.emit(reply('quota exceeded', true));
      throw new Error('quota exceeded');
    }
    r.emit(reply(r.direct ? 'private-response' : 'ack'));
  });
  const pi = { ...t.swarm.pi, appendEntry() {} } as unknown as Swarm['pi'];
  const ctx = { ...t.swarm.ctx, isProjectTrusted: () => false, setInterval, clearTimer: clearInterval,
    modelRegistry: { mirrorInputs: () => ({ settings: Settings.isolated() }) },
    sessionManager: { getBranch: () => [], getSessionId: () => 'pool', getSessionFile: () => undefined },
  } as unknown as Swarm['ctx'];
  const swarm = new Swarm(pi, ctx);
  const pool = new WorkerPool(swarm, t.open);
  Object.assign(swarm, { pool });
  const { board } = swarm;
  board.record({ type: 'start', goal: 'work', title: 'work' });
  board.update(t.add('coordinator'));
  const m = t.add('ui');
  board.update(m);
  try {
    swarm.post('coordinator', '@ui consumed');
    await pool.idle(m.name);
    expect(m.state).toBe('paused');
    expect(t.requests.length).toBe(1);
    expect(m.delivered).toEqual([1]);
    await swarm.manage({ action: 'model', name: 'ui', model: 'p/two' });
    await pool.idle(m.name);
    expect(t.requests.map(r => [r.text, r.direct])).toEqual([
      ['#1 coordinator: @ui consumed', false], ['#2 coordinator: @ui public-next', false],
      ['private-next', true], ['#3 coordinator: @ui public-last', false],
    ]);
    expect(m.state).toBe('waiting');
    expect(JSON.stringify(t.requests.at(-1)!.messages)).not.toContain('private-');
    expect(JSON.stringify(board.posts)).not.toContain('private-');
    expect(board.read(m)).not.toContain('public-next');
  } finally { await swarm.dispose(); }
});

test('a private input refused before SDK submission is retained until an explicit selection succeeds', async () => {
  const t = team(async r => { r.emit(reply('private reply')); });
  const m = t.add('ui', { model: 'p/unavailable' });
  t.pool.send(m, { kind: 'private', text: 'private unsent' });
  await t.pool.idle(m.name);
  expect(m.state).toBe('paused');
  expect(t.requests).toEqual([]);
  expect(t.board.history.get(m.name)).toBeUndefined();
  await t.pool.close(m.name, true);
  // A cancelled change after closing the old session cannot consume the transfer.
  await t.pool.close(m.name, true);
  m.model = 'p/two';
  m.state = 'waiting';
  t.pool.resume(m);
  await t.pool.idle(m.name);
  expect(t.requests.map(r => [r.text, r.direct])).toEqual([['private unsent', true]]);
  expect(t.board.posts).toEqual([]);
  await t.pool.close();
});

test('real coordinator refuses a stale finish after a done worker starts another tool; waiting alone is safe', async () => {
  for (const toolName of ['read', 'swarm_wait']) {
    const done = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    const t = team(async r => {
      await r.invoke('post_to_board', { message: '@coordinator ready', status: 'done' });
      done.resolve();
      await next.promise;
      r.event({ type: 'tool_execution_start', toolCallId: 'next', toolName, args: {} });
    });
    const pi = { ...t.swarm.pi, appendEntry() {} } as unknown as Swarm['pi'];
    const ctx = { ...t.swarm.ctx, sessionManager: {
      getBranch: () => [], getSessionId: () => 'pool', getSessionFile: () => undefined,
    } } as unknown as Swarm['ctx'];
    const swarm = new Swarm(pi, ctx);
    // Substitute only the host opener. The real coordinator sees the running pool and its idle barrier.
    const pool = new WorkerPool(swarm, t.open);
    Object.assign(swarm, { pool });
    const { board } = swarm;
    board.record({ type: 'start', goal: 'work', title: 'work' });
    board.update(t.add('coordinator'));
    const m = t.add('ui');
    board.update(m);
    const { post } = board.post('coordinator', '@ui go');
    pool.send(m, { kind: 'public', post });
    await Promise.race([done.promise, pool.idle(m.name)]);
    expect(m.stage).toBe('done');
    const finish = swarm.manage({ action: 'finish', summary: 'verified' });
    next.resolve();
    if (toolName === 'read') await expect(finish).rejects.toThrow(/changed/i);
    else await finish;
    expect(m.state).toBe('waiting');
    expect(board.posts.filter(post => post.stage === 'failed')).toEqual([]);
    expect(board.completed).toBe(toolName === 'swarm_wait');
    await swarm.dispose();
  }
});

test('inspection-only role tools use confined replacements and do not take a writer reservation', async () => {
  const t = team(async r => { r.emit(reply('ok')); });
  const m = t.add('reader', { tools: ['read', 'grep', 'task'], paths: ['../not-a-write-scope'] });
  t.send(m);
  await t.pool.idle(m.name);
  expect(m.state).toBe('waiting');
  const opts = t.options.get(m.name)!;
  expect(opts.readOnly).toBe(true);
  expect(opts.guardedTools?.map(tool => tool.name)).toEqual(['read']);
  expect(opts.customTools?.some(tool => tool.name === 'codemode')).toBe(false);
  await t.pool.close();
});

test('a denied script call cannot run, even through a permissive child registry', async () => {
  const denied: string[] = [];
  const t = team(async r => {
    const read = `await tool('read', {path:'file'})`;
    for (const [name, code] of [['bash', `await tool('bash', {path:'file'})`], ['read', `await tool('read', {})`]]) {
      try { await r.invoke('codemode', { code }); } catch { denied.push(name); }
    }
    try { await r.invoke('codemode', { code: read }, AbortSignal.abort()); }
    catch (error) { denied.push((error as Error).name); }
    // OMP's direct-call validator also normalizes a scalar path to a string.
    await r.invoke('codemode', { code: `${read}; return tool('read', {path:5})` });
  });
  t.send(t.add('ui', { codemode: true, readOnly: true, tools: ['read', 'bash'] }));
  await t.pool.idle('ui');
  expect(denied).toEqual(['bash', 'read', 'AbortError']);
  expect(t.executed).toEqual(['read:file', 'read:5']);
  await t.pool.close();
});

test('quota continuation never re-prompts or replays a finished tool; coordinator model stays unchanged', async () => {
  const t = team(async r => {
    if (r.model === 'one') {
      await r.invoke('post_to_board', { message: 'first' });
      const failure = 'quota exceeded RAW';
      r.emit(reply(failure, true));
      throw new Error(failure);
    }
    r.emit(reply('succeeded'));
  });
  const m = t.add('ui', { models: ['p/one', 'p/missing', 'p/two'] });
  t.send(m);
  await t.pool.idle('ui');
  expect(t.requests.map(r => [r.model, !!r.text])).toEqual([['one', true], ['two', false]]);
  const next = t.add('next', { models: ['p/one', 'p/two'] });
  t.pool.send(next, { kind: 'wake', text: 'new work' });
  await t.pool.idle(next.name);
  expect(t.requests.slice(2).map(r => r.model)).toEqual(['two']);
  expect(t.board.posts.map(p => p.body)).toEqual(['@ui work', 'first']);
  expect(m).toMatchObject({ model: 'p/two', state: 'waiting' });
  expect(t.swarm.ctx.model.id).toBe('one');
  expect(JSON.stringify(t.requests[1].messages)).not.toContain('RAW');
  await t.pool.close();
});

test('SDK HTTP 402 switches model without passing an unexecuted failed tool pair to the next provider', async () => {
  const t = team(async r => {
    if (r.model !== 'one') { r.emit(reply('completed')); return; }
    const failed = reply('Provider request failed: HTTP 402 (no body)', true);
    failed.errorStatus = 402;
    failed.content = [{ type: 'toolCall', id: 'never-run', name: 'bash', arguments: {} }];
    r.emit(failed);
    r.emit({
      role: 'toolResult', toolName: 'bash', toolCallId: 'never-run',
      content: [{ type: 'text', text: 'upstream raw error' }], isError: true, timestamp: 1,
      details: { __synthetic: true, source: 'assistant_stop_error', executed: false },
    });
    throw new Error(failed.errorMessage);
  });
  const m = t.add('ui', { models: ['p/one', 'p/two'] });
  t.send(m);
  await t.pool.idle(m.name);
  expect(t.requests.map(r => r.model)).toEqual(['one', 'two']);
  expect(JSON.stringify(t.requests[1].messages)).not.toContain('never-run');
  expect(JSON.stringify(t.hosts.get(m.name)!.session.sessionManager.getBranch())).not.toContain('never-run');
  expect(JSON.stringify(t.board.history.get(m.name))).not.toContain('upstream raw error');
  expect(m.state).toBe('waiting');
  await t.pool.close();
});

test('the SDK request hook blocks a third call during an incomplete-context retry', async () => {
  let requests = 0;
  const t = team(async r => {
    requests++;
    r.emit(reply('prompt is too long', true));
    r.event({ type: 'auto_compaction_start', action: 'context-full', reason: 'incomplete' });
    r.event({ type: 'auto_compaction_end', action: 'context-full', aborted: false, result: undefined, willRetry: true });
    await r.beforeModel();
    requests++;
    r.emit(reply('prompt is too long', true));
    await r.beforeModel();
    requests++;
  });
  const m = t.add('ui');
  t.send(m);
  await t.pool.idle(m.name);
  expect(requests).toBe(2);
  expect(t.compactions).toBe(0);
  expect(m.state).toBe('paused');
  await t.pool.close();
});

test('second overflow pauses with a safe handoff after one compaction, no third request', async () => {
  const t = team(async r => {
    if (!r.text) t.board.languageMode = 'en';
    const failure = 'prompt is too long: 210000 tokens > 200000 maximum RAW';
    r.emit(reply(failure, true));
    throw new Error(failure);
  });
  const m = t.add('ui');
  t.send(m);
  await t.pool.idle('ui');
  expect(t.requests.map(r => !!r.text)).toEqual([true, false]);
  expect(t.compactions).toBe(1);
  expect(m.state).toBe('paused');
  expect(m.error).toContain('RAW');
  expect(t.board.posts.at(-1)).toMatchObject({ author: 'ui', stage: 'failed' });
  expect(t.board.posts.at(-1)?.body).toMatch(/@coordinator .*new worker/);
  expect(JSON.stringify(t.board.posts)).not.toContain('RAW');
  await t.pool.close();
});

test('only an SDK overflow retry suppresses forced compaction, not a previous threshold compaction', async () => {
  for (const reason of ['overflow', 'threshold'] as const) {
    const t = team(async r => {
      if (!r.text) { r.emit(reply('ok')); return; }
      r.event({ type: 'auto_compaction_start', action: 'context-full', reason });
      r.event({ type: 'auto_compaction_end', action: 'context-full', aborted: false, result: undefined, willRetry: true });
      const failure = 'prompt is too long';
      r.emit(reply(failure, true));
      throw new Error(failure);
    });
    const m = t.add('ui');
    t.send(m);
    await t.pool.idle('ui');
    expect(t.compactions).toBe(reason === 'overflow' ? 0 : 1);
    expect(m.state).toBe(reason === 'overflow' ? 'paused' : 'waiting');
    await t.pool.close();
  }
});

test('an idle private Hub followup uses the same fallback rules without reopening a public turn', async () => {
  const t = team(async r => {
    if (r.direct && r.model === 'one') {
      r.emit(reply('quota exceeded RAW', true));
      throw new Error('quota exceeded RAW');
    }
    r.emit(reply('ok'));
  });
  const m = t.add('ui', { models: ['p/one', 'p/two'] });
  t.send(m);
  await t.pool.idle(m.name);
  await expect(t.hosts.get(m.name)!.followUp('private', true)).rejects.toThrow('quota');
  await t.pool.idle(m.name);
  expect(t.requests.map(r => [r.direct, r.model])).toEqual([[false, 'one'], [true, 'one'], [true, 'two']]);
  expect(m.state).toBe('waiting');
  expect(t.board.posts.map(p => p.body)).toEqual(['@ui work']);
  await t.pool.close();
});

test('read_board omits the active assignment; ownership is delivered as worker input, not system text', async () => {
  let unread = '';
  const t = team(async r => { unread = await r.invoke('read_board'); });
  const m = t.add('ui', { paths: ['src/scope.ts'] });
  const { post } = t.board.post('coordinator', '@ui assignment', undefined, 'brief');
  t.pool.send(m, { kind: 'public', post });
  await t.pool.idle(m.name);
  expect(unread).not.toContain('assignment');
  expect(t.requests[0].text).toContain('src/scope.ts');
  expect(t.options.get('ui')!.brief).not.toContain('src/scope.ts');
  expect(post.body).not.toContain('src/scope.ts');
  await t.pool.close();
});

test('monitor may alert only the coordinator; a second alert cannot fan out', async () => {
  const t = team(async r => {
    for (const message of ['@all wake', '@coordinator blocker', '@coordinator duplicate']) {
      try { await r.invoke('post_to_board', { message }); } catch { /* denied */ }
    }
  });
  t.add('ui');
  const m = t.add('monitor');
  t.pool.send(m, { kind: 'wake', text: 'inspect' });
  await t.pool.idle(m.name);
  expect(t.board.posts.map(p => p.body)).toEqual(['@coordinator blocker']);
  await t.pool.close();
});

test('private failure remains local and dormant, and a killed member cannot reopen', async () => {
  const t = team(async () => { throw new Error('secret provider echo'); });
  const m = t.add('ui', { stage: 'done' });
  t.pool.send(m, { kind: 'private', text: 'secret' });
  await t.pool.idle(m.name);
  expect(m).toMatchObject({ state: 'paused', stage: 'done', error: 'secret provider echo' });
  expect(t.board.posts).toEqual([]);
  m.state = 'killed';
  await t.pool.close(m.name);
  t.pool.send(m, { kind: 'private', text: 'late' });
  expect(t.pool.busy(m.name)).toBe(false);
  expect(t.requests).toHaveLength(1);
});

test('observers never inherit workspace tools, paths in the reel, skills or codemode', async () => {
  let overview = '';
  const t = team(async r => { overview = await r.invoke('read_overview'); });
  const m = t.add('narrator', { narrator: true, tools: ['bash'], skills: ['private'], codemode: true });
  t.pool.send(m, { kind: 'wake', text: 'update' });
  await t.pool.idle(m.name);
  expect(overview).toContain('as_of_seq');
  expect(overview).not.toContain('/private/file');
  const opts = t.options.get(m.name)!;
  expect(opts.tools).toEqual([]);
  expect(opts.skills).toEqual([]);
  expect(opts.customTools?.map(tool => tool.name)).not.toContain('codemode');
  expect(t.pool.grantedTools(m.name)).toEqual(['read_board', 'read_overview', 'publish_overview', 'swarm_wait']);
  await t.pool.close();
});
