import { expect, test } from 'bun:test';
import * as zod from '@oh-my-pi/omptype/zod';
import type { CustomTool, ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { codemodeTool } from '../src/codemode.ts';
import type { Worker } from '../src/host.ts';

function fixture(read: (path: string, signal: AbortSignal) => Promise<string>, protectedValues = false) {
  const names = ['read', 'ext_lookup', 'alias', 'disabled', 'bash'];
  const allowed = new Set(names.filter(name => name !== 'bash'));
  const session = {
    getActiveToolNames: () => names,
    obfuscator: { hasSecrets: () => protectedValues },
    getEvalBridgeToolNames: () => names.filter(name => name !== 'disabled'),
    getToolForEvalBridge(name: string) {
      return {
        name: name === 'alias' ? 'read' : name,
        parameters: zod.object({ path: zod.string() }),
        async execute(_id: string, args: { path: string }, signal: AbortSignal) {
          const text = await read(args.path, signal);
          return { content: [{ type: 'text', text }], details: { isError: args.path === 'failed' } };
        },
      };
    },
  } as unknown as Worker['session'];
  let direct = false;
  const worker = { session, get direct() { return direct; }, permits: (name: string) => allowed.has(name) } as Worker;
  let active = worker;
  const script = codemodeTool({ zod } as ExtensionAPI, names, () => active);
  const ctx = {} as Parameters<CustomTool['execute']>[3];
  return {
    allowed,
    privateTurn(value: boolean) { direct = value; },
    replaceWorker() { active = { ...worker }; },
    shutdown() { return script.onSession!({ reason: 'shutdown', previousSessionFile: undefined }, ctx); },
    async run(code: string, signal?: AbortSignal) {
      const result = await script.execute('script', { code }, undefined, ctx, signal);
      return result.content.map(part => part.type === 'text' ? part.text : '').join('');
    },
  };
}

test('scripts compute over textual child results and keep only successful JSON store changes', async () => {
  const f = fixture(async path => path === 'sample.txt' ? '3' : '7');
  expect(await f.run(`return (await tool('read', {path:'sample.txt'}))`)).toBe('3');
  expect(await f.run(`
    const items = await Promise.all([tool('read', {path:'sample.txt'}), tool('ext_lookup', {path:'next'})]);
    globalThis.transient = 'private';
    store.counter = items.reduce((sum, text) => sum + Number(text), 0);
    return {count: store.counter};
  `)).toBe('{"count":10}');
  await expect(f.run(`store.counter = 42; throw new Error('rollback')`)).rejects.toThrow('rollback');
  expect(await f.run(`return [typeof transient, ++store.counter]`)).toBe('["undefined",11]');
  f.replaceWorker();
  expect(await f.run('return store')).toBe('{}');
  await f.run('store.value = 11');
  await f.shutdown();
  expect(await f.run('return store')).toBe('{}');
});

test('stock sessions without a protected child context reject scripts before reading or storing data', async () => {
  const calls: string[] = [];
  const f = fixture(async path => { calls.push(path); return 'not visible'; }, true);
  await expect(f.run(`store.value = await tool('read', {path:'a'})`)).rejects.toThrow(/omp-swarm/);
  expect(calls).toEqual([]);
});

test('private and public turns on one worker cannot exchange store data', async () => {
  const f = fixture(async () => 'unused');
  await f.run('store.note = "public"');
  f.privateTurn(true);
  expect(await f.run('return store')).toBe('{}');
  await f.run('store.note = "private"');
  f.privateTurn(false);
  expect(await f.run('return store.note')).toBe('public');
});

test('registry, canonical identity and live grants all constrain nested calls', async () => {
  const calls: string[] = [];
  const f = fixture(async path => { calls.push(path); f.allowed.delete('read'); return 'ok'; });
  for (const name of ['bash', 'alias', 'disabled', 'unknown', 'post_to_board', 'checkpoint', 'swarm_wait', 'codemode']) {
    await expect(f.run(`return tool('${name}', {path:'blocked'})`)).rejects.toThrow(/unavailable/i);
  }
  await expect(f.run(`await tool('read', {path:'first'}); await tool('read', {path:'second'})`)).rejects.toThrow(/unavailable/i);
  expect(calls).toEqual(['first']);
});

test('nested failures stop later effects and detached calls cannot escape the script', async () => {
  const calls: string[] = [];
  const f = fixture(async path => { calls.push(path); return 'child failure'; });
  await expect(f.run(`await tool('read', {path:'failed'}); await tool('read', {path:'later'})`)).rejects.toThrow('child failure');
  await expect(f.run(`tool('read', {path:'detached'}); return 1`)).rejects.toThrow(/await/i);
  expect(calls).toEqual(['failed']);
});

test('the guest cannot reach ambient host APIs, including via dynamic imports', async () => {
  const f = fixture(async () => 'unused');
  expect(await f.run(`return [typeof process,typeof Bun,typeof require,typeof fetch,typeof Worker,typeof globalThis.tool]`))
    .toBe('["undefined","undefined","undefined","undefined","undefined","undefined"]');
  // Exercise the guest's runtime module-loading boundary, not a host import.
  await expect(f.run(`return await import('node:fs')`)).rejects.toThrow(/module|import/i);
});

test('cancellation interrupts host waits, propagates to the child and unlocks the worker', async () => {
  const stop = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const f = fixture(async (_path, signal) => { started.resolve(signal); return new Promise<string>(() => {}); });
  const pending = f.run(`store.value = 5; return tool('read', {path:'slow'})`, stop.signal);
  const child = await started.promise;
  await expect(f.run('store.value = 10')).rejects.toThrow(/already|busy/i);
  stop.abort(new Error('cancelled'));
  await expect(pending).rejects.toThrow('cancelled');
  expect(child.aborted).toBe(true);
  expect(await f.run('return store')).toBe('{}');
});

test('guest budgets stop loops, endless jobs, stalled promises and excessive allocations', async () => {
  const f = fixture(async () => 'unused');
  await expect(f.run('for (;;) {}')).rejects.toThrow(/time|interrupt/i);
  await expect(f.run('for (;;) await 1')).rejects.toThrow(/time|interrupt/i);
  await expect(f.run('await new Promise(() => {})')).rejects.toThrow(/pending|stall/i);
  await expect(f.run('return new ArrayBuffer(64 * 1024 * 1024).byteLength')).rejects.toThrow(/memory|allocation/i);
  expect(await f.run('return 2 + 2')).toBe('4');
});

test('call and transfer limits stop oversized work before dispatch and prevent store bloat', async () => {
  let count = 0;
  const f = fixture(async path => { count++; return path === 'large' ? 'x'.repeat(262145) : 'ok'; });
  await expect(f.run(`await tool('read', {path: 'x'.repeat(65537)})`)).rejects.toThrow(/limit/i);
  expect(count).toBe(0);
  await expect(f.run(`for (let i=0; i<17; i++) await tool('read', {path:'small'})`)).rejects.toThrow(/limit/i);
  expect(count).toBe(16);
  await expect(f.run(`await tool('read', {path:'large'})`)).rejects.toThrow(/limit/i);
  await expect(f.run(`store.name = 'x'.repeat(65537)`)).rejects.toThrow(/limit/i);
  await expect(f.run(`return 'x'.repeat(65537)`)).rejects.toThrow(/limit/i);
  expect(await f.run('return store')).toBe('{}');
});
