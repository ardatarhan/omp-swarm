import { expect, test } from 'bun:test';
import * as zod from '@oh-my-pi/omptype/zod';
import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import type { AssistantMessage } from '@oh-my-pi/pi-ai';
import type { AgentSessionEvent, CustomTool } from '@oh-my-pi/pi-coding-agent';
import { Board, type Member } from '../src/board.ts';
import type { openWorker, Worker, WorkerOptions } from '../src/host.ts';
import { WorkerPool } from '../src/pool.ts';
import { Swarm } from '../src/swarm.ts';

type Request = {
  name: string; direct: boolean; text?: string; model: string; messages: AgentMessage[]; signal: AbortSignal;
  invoke(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  emit(message: AgentMessage): void;
  event(event: AgentSessionEvent): void;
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
  const hosts = new Map<string, Worker>();
  const options = new Map<string, WorkerOptions>();
  const requests: Request[] = [];
  const hubWork: string[] = [];
  const executed: string[] = [];
  let compactions = 0;
  const models = ['one', 'two'].map(id => ({ provider: 'p', id, contextWindow: 100000 }));
  const swarm = {
    board, active: true,
    ctx: { cwd: process.cwd(), skills: [], models: { list: () => models }, model: models[0] },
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
    const session = {
      get model() { return model; },
      agent: {
        state: { get messages() { return messages; } },
        replaceMessages(next: AgentMessage[]) { messages = next; },
        addBeforeModelCallHook() { return () => {}; },
      },
      sessionManager: { getLeafId: () => null, resetLeaf() {}, getBranch: () => [] },
      subscribe(listener: typeof notify) { notify = listener; return () => { notify = undefined; }; },
      async setModelTemporary(next: typeof model) { model = next; },
      async compact() { compactions++; return { summary: 'prior', firstKeptEntryId: 'k', tokensBefore: 50000 }; },
      getEvalBridgeToolNames: () => ['read', 'bash'],
      getToolForEvalBridge(tool: string) {
        return { name: tool, parameters: zod.object({ path: zod.string() }),
          async execute(_id: string, args: { path: string }) {
            executed.push(`${tool}:${args.path}`);
            return { content: [{ type: 'text', text: args.path }], details: {} };
          } };
      },
    } as unknown as Worker['session'];
    const worker: Worker = {
      session, hubId: name, get direct() { return direct; }, permits: tool => tool === 'read',
      async run(text, privateTurn) {
        direct = privateTurn;
        const release = await opts.beforeTurn?.(privateTurn, stop.signal);
        function emit(message: AgentMessage) {
          messages.push(message);
          opts.onMessage?.(message, privateTurn);
        }
        try {
          if (text) emit({ role: 'user', content: text, timestamp: 1 });
          const request: Request = { name, text, direct: privateTurn, signal: stop.signal, model: model.id, messages: messages.slice(), emit,
            event(event) { notify?.(event); },
            async invoke(toolName, args = {}, signal = stop.signal) {
              const tool = opts.customTools?.find(t => t.name === toolName) as CustomTool | undefined;
              if (!tool) throw new Error(`Unavailable: ${toolName}`);
              const ctx = swarm.ctx as unknown as Parameters<CustomTool['execute']>[3];
              const result = await tool.execute('t', args, () => {}, ctx, signal);
              emit({ role: 'toolResult', toolName, toolCallId: 't', timestamp: 2, isError: false, ...result });
              return result.content.map(part => part.type === 'text' ? part.text : '').join('');
            },
          };
          requests.push(request);
          await step(request);
        } catch (error) {
          opts.onError?.(error as Error, privateTurn);
          throw error;
        } finally { release?.(); direct = undefined; }
      },
      async aside() { throw new Error('not streaming'); },
      async close() { stop.abort(); },
    };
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
  const follow = t.hosts.get('a')!.run('hub', true);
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
  expect(opts.customTools?.some(tool => tool.name === 'batch')).toBe(false);
  await t.pool.close();
});

test('a denied batch call cannot run, even through a permissive child registry', async () => {
  const denied: string[] = [];
  const t = team(async r => {
    const read = { name: 'read', args: { path: 'file' } };
    for (const call of [{ name: 'bash', args: { path: 'file' } }, { name: 'read', args: {} }]) {
      try { await r.invoke('batch', { calls: [read, call] }); } catch { denied.push(call.name); }
    }
    try { await r.invoke('batch', { calls: [read] }, AbortSignal.abort()); }
    catch (error) { denied.push((error as Error).name); }
    // OMP's direct-call validator also normalizes a scalar path to a string.
    await r.invoke('batch', { calls: [read, { name: 'read', args: { path: 5 } }] });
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

test('second overflow pauses with a safe handoff after one compaction, no third request', async () => {
  const t = team(async r => {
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
  await expect(t.hosts.get(m.name)!.run('private', true)).rejects.toThrow('quota');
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

test('observers never inherit workspace tools, paths in the reel, skills or batch', async () => {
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
  expect(opts.customTools?.map(tool => tool.name)).not.toContain('batch');
  await t.pool.close();
});
