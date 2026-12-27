import { expect, test } from 'bun:test';
import * as zod from '@oh-my-pi/omptype/zod';
import type { CustomTool, CustomToolContext, ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { Board } from '../src/board.ts';
import { checkpoint } from '../src/context.ts';
import type { Swarm } from '../src/swarm.ts';
import { coordinatorTools, workerTools, type Command } from '../src/tools.ts';

const pi = { zod } as ExtensionAPI;
const main = { agent: { kind: 'main' } } as ExtensionContext;
const child = { agent: { kind: 'sub', depth: 0 } } as ExtensionContext;

function coordinatorCall(tools: ToolDefinition[], name: string, args: Record<string, unknown>, ctx = main, signal?: AbortSignal) {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new Error(`Missing tool: ${name}`);
  return tool.execute('test', args, signal, undefined, ctx);
}

function call(tools: CustomTool[], name: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new Error(`Missing tool: ${name}`);
  const onUpdate = () => { throw new Error('unexpected streaming update'); };
  return tool.execute('test', args, onUpdate, {} as CustomToolContext, signal);
}

test('a depth-zero child cannot touch the main session, even with an active tool handle', async () => {
  const tools = coordinatorTools(pi, () => { throw new Error('accessed the main session'); });
  for (const tool of tools) {
    const args = tool.name === 'swarm' ? { action: 'status' } : tool.name === 'post_to_board' ? { message: 'secret' } : {};
    await expect(coordinatorCall(tools, tool.name, args, child)).rejects.toThrow(/main agent/i);
  }
});

test('coordinator reads only its own unread page and publishes as itself, never as the caller-supplied author', async () => {
  const board = new Board();
  board.record({ type: 'start', title: 'Review', goal: 'Verify' });
  for (const name of ['coordinator', 'ui']) {
    board.update({ name, brief: '', model: 'local', level: 'off', cwd: '.', state: 'waiting', stage: 'waiting', cursor: 0, started: 1, activity: '' });
  }
  board.post('ui', 'first');
  board.post('ui', 'second');
  const session: Pick<Swarm, 'board' | 'post' | 'active'> = {
    board, active: true, post: (author, message, stage) => board.post(author, message, stage).post,
  };
  const tools = coordinatorTools(pi, () => session as Swarm);
  await expect(coordinatorCall(tools, 'post_to_board', { author: 'ui', message: 'forged' })).rejects.toThrow(/author/);
  const reply = await coordinatorCall(tools, 'post_to_board', { message: '@ui check', status: 'review' });
  expect(reply.content).toEqual([{ type: 'text', text: '#3 coordinator (review): @ui check' }]);
  expect(board.posts[2].to).toEqual(['ui']);
  const first = await coordinatorCall(tools, 'read_board', { limit: 1 });
  expect(first.content).toEqual([{ type: 'text', text: expect.stringContaining('first') }]);
  const next = await coordinatorCall(tools, 'read_board', {});
  expect(JSON.stringify(next.content)).toContain('second');
  expect(JSON.stringify(next.content)).not.toMatch(/first|@ui check/);
  expect(board.members.get('ui')?.cursor).toBe(0);
});

test('management rejects legacy or unbounded assignments and malformed nested plans before dispatch', async () => {
  const accepted: Command[] = [];
  const session: Pick<Swarm, 'manage' | 'active'> = {
    active: true, async manage(command) { accepted.push(command); return 'assigned'; },
  };
  const tools = coordinatorTools(pi, () => session as Swarm);
  const add = { action: 'add', name: 'ui', brief: 'layout', workspace: 'copy', integrator: 'api', paths: ['src'] } satisfies Command;
  const thread = { id: 'ui', goal: 'Layout', title: 'UI', tasks: ['ui'] };
  const plan = { goal: { title: 'Layout', line: 'Improve layout' }, tasks: { ui: 'layout' }, threads: [thread] };
  for (const args of [
    { ...add, isolated: true }, { ...add, count: 13 }, { ...add, paths: Array(1000).fill('a') },
    { action: 'plan', plan: { ...plan, threads: Array(7).fill(thread) } },
    { action: 'plan', plan: { ...plan, threads: [{ ...thread, tasks: [] }] } },
    { action: 'plan', plan: { ...plan, tasks: { ui: ' ' } } },
  ]) await expect(coordinatorCall(tools, 'swarm', args)).rejects.toThrow(/swarm/);
  await coordinatorCall(tools, 'swarm', add);
  await coordinatorCall(tools, 'swarm', { action: 'plan', plan });
  expect(accepted).toEqual([add, { action: 'plan', plan }]);
});

test('coordinator waits for a signal-driven worker change; cancellation interrupts the pending wait', async () => {
  const cancel = new AbortController();
  const session: Pick<Swarm, 'waitForWorkers' | 'active'> = {
    active: true,
    async waitForWorkers(signal) {
      if (!signal) throw new Error('uncancellable wait');
      const { promise, reject } = Promise.withResolvers<string>();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      return promise;
    },
  };
  const waiting = coordinatorCall(coordinatorTools(pi, () => session as Swarm), 'swarm_wait', {}, main, cancel.signal);
  cancel.abort(new Error('switched branch'));
  await expect(waiting).rejects.toThrow('switched branch');
});

test('monitor and narrator cannot impersonate a worker or each other through direct or nested arguments', async () => {
  const invoke = async () => { throw new Error('unexpected dispatch'); };
  const monitor = workerTools(pi, 'monitor', invoke);
  const narrator = workerTools(pi, 'narrator', invoke);
  for (const [tools, forbidden] of [
    [monitor, ['publish_overview', 'read_overview']], [narrator, ['post_to_board']],
  ] as const) {
    for (const name of [...forbidden, 'swarm', 'checkpoint', 'bash', 'eval', 'write', 'record_test_evidence']) {
      expect(tools.some(t => t.name === name)).toBe(false);
    }
  }
  await expect(call(monitor, 'post_to_board', { message: 'oops', checkpoint: { name: 'x', summary: 's' } })).rejects.toThrow(/checkpoint/);
  await expect(call(monitor, 'read_board', { limit: 101 })).rejects.toThrow(/limit/);
  await expect(call(narrator, 'publish_overview', { running_summary: 'ok', as_of_seq: -1 })).rejects.toThrow(/as_of_seq/);
  await expect(call(narrator, 'publish_overview', { running_summary: 'a'.repeat(241), as_of_seq: 1 })).rejects.toThrow(/running_summary/);
  await expect(call(narrator, 'swarm_wait', { calls: [{ name: 'bash' }] })).rejects.toThrow(/calls/);
});

test('record_test_evidence is available to workers only and passes command, exit code and note through invoke', async () => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const tools = workerTools(pi, 'worker', async (name, args) => { calls.push({ name, args }); return 'recorded'; });
  expect(tools.some(t => t.name === 'record_test_evidence')).toBe(true);
  const res = await call(tools, 'record_test_evidence', { command: 'bun test', exitCode: 0 });
  expect(res.content[0]).toMatchObject({ type: 'text', text: 'recorded' });
  expect(calls).toEqual([{ name: 'record_test_evidence', args: { command: 'bun test', exitCode: 0 } }]);
  await expect(call(tools, 'record_test_evidence', { command: '  ', exitCode: 0 })).rejects.toThrow(/command/);
  await expect(call(tools, 'record_test_evidence', { command: 'bun test', exitCode: 0, note: 'no notes' })).rejects.toThrow();
});

test('a final post delivers status and wait together; only a saved checkpoint anchors history', async () => {
  const calls: unknown[] = [];
  const tools = workerTools(pi, 'worker', async (name, args) => { calls.push({ name, args }); return 'parked'; });
  const checkpoint = { name: 'review', summary: '  tests passed  ' };
  const args = { message: 'ready', status: 'done', wait: true, checkpoint };
  const result = await call(tools, 'post_to_board', args);
  expect(calls).toEqual([{ name: 'post_to_board', args }]);
  expect(result.content).toEqual([{ type: 'text', text: 'parked' }]);
  expect(result.details).toMatchObject({ anchor: { name: 'review', summary: 'tests passed' } });
  const save = await call(tools, 'checkpoint', { ...checkpoint, name: 'x'.repeat(79) + '\u{10000}' });
  expect(save.details).toEqual({ anchor: { name: 'x'.repeat(79), summary: 'tests passed' } });
  for (const lookup of [{}, { name: 'review' }]) {
    const read = await call(tools, 'checkpoint', lookup);
    expect(read.details).toBeUndefined();
  }
});

test('both checkpoint tools localize rejected empty names after Unicode normalization, before publishing', async () => {
  let language: 'tr' | 'en' = 'tr';
  const tools = workerTools(pi, 'worker', async () => { throw new Error('unexpected dispatch'); }, () => language);
  const checkpoint = { name: '\ud800', summary: 'gizli' };
  await expect(call(tools, 'checkpoint', checkpoint)).rejects.toThrow(/ad verin/);
  language = 'en';
  await expect(call(tools, 'post_to_board', { message: 'ready', checkpoint })).rejects.toThrow(/name/i);
  await expect(call(tools, 'checkpoint', checkpoint)).rejects.toThrow(/name/i);
});

test('standalone and embedded checkpoint saves can be read by their trimmed name after journal replay', async () => {
  const tools = workerTools(pi, 'worker', async (name, args) =>
    name === 'checkpoint' ? checkpoint([], args).content[0].text : 'posted');
  for (const [name, stage] of [['  review  ', 'review'], [`  ${'a'.repeat(80)}tail  `, 'a'.repeat(80)]]) {
    const input = { name, summary: '  complete  ' };
    for (const toolName of ['checkpoint', 'post_to_board']) {
      const result = await call(tools, toolName, toolName === 'checkpoint' ? input : { message: 'ready', checkpoint: input });
      const entry = { role: 'toolResult' as const, toolName, toolCallId: 'test', timestamp: 0, isError: false,
        details: result.details, content: [] };
      expect(checkpoint([entry], { name: stage }).content[0].text).toBe('complete');
      if (toolName === 'checkpoint') expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining(stage) }]);
    }
  }
});

test('narrator summary limit counts Unicode code points, not UTF-16 units', async () => {
  const tools = workerTools(pi, 'narrator', async () => 'published');
  const full = '\u{10000}'.repeat(240);
  const result = await call(tools, 'publish_overview', { running_summary: full, as_of_seq: 1 });
  expect(result.content).toEqual([{ type: 'text', text: 'published' }]);
  await expect(call(tools, 'publish_overview', { running_summary: full + 'x', as_of_seq: 1 })).rejects.toThrow(/running_summary/);
});

test('failed validation or cancellation never publishes, parks or creates an anchor', async () => {
  const tools = workerTools(pi, 'worker', async () => { throw new Error('unexpected dispatch'); });
  await expect(call(tools, 'checkpoint', { summary: 'forgot the name' })).rejects.toThrow(/name/i);
  await expect(call(tools, 'post_to_board', { message: 'oops', wait: true, checkpoint: { name: 'x', summary: ' ' } })).rejects.toThrow(/summary/);
  await expect(call(tools, 'post_to_board', { message: 'oops', status: 'killed' })).rejects.toThrow(/status/);
  await expect(call(tools, 'post_to_board', { message: 'late' }, AbortSignal.abort(new Error('closed')))).rejects.toThrow('closed');
});
