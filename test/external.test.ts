import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@oh-my-pi/omptype/zod';
import type { CustomTool, CustomToolContext, ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { __saveDirsForTests, setAgentDir } from '@oh-my-pi/pi-utils/dirs';
import { externalTools } from '../src/external.ts';

const lookup = 'mcp__books_lookup';
const grants = ['publish', lookup, 'swarm', 'record_test_evidence', 'run_check', 'task', 'read', 'host_rpc', 'alias', 'offline'];
const profile = { extraTools: grants, models: { default: { tools: [lookup, 'publish', 'record_test_evidence', 'run_check', 'read'] } } };
const member = { name: 'api-rest' };

function fixture() {
  const restore = __saveDirsForTests();
  const root = mkdtempSync(join(tmpdir(), 'swarm-extra-'));
  const cwd = join(root, 'project');
  mkdirSync(join(cwd, '.omp'), { recursive: true });
  setAgentDir(root);
  const save = (value: unknown) => writeFileSync(join(root, 'swarm.json'), JSON.stringify(value));
  const project = (value: unknown) => writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify(value));
  save(profile);
  const parameters = z.object({ id: z.number() });
  const pi = {
    getAllTools: () => grants.filter(name => name !== 'alias').map(name => ({
      name, parameters, description: `Use ${name}`,
      sourceInfo: { source: name === lookup ? 'mcp' : name === 'read' ? 'builtin' : name === 'host_rpc' ? 'sdk' : 'extension',
        scope: 'temporary', origin: 'top-level', path: `<${name}>` },
      ...(name === lookup ? { mcpServerName: 'books', mcpToolName: 'lookup', mcpReadOnlyHint: true } : {}),
    })),
  } as unknown as ExtensionAPI;
  const state = { session: 'one', source: 'books', readOnly: true, enabled: true, approval: true, calls: 0,
    signal: undefined as AbortSignal | undefined };
  const ctx = {
    cwd, isProjectTrusted: () => true, agent: { kind: 'main' }, sessionManager: { getSessionId: () => state.session },
    getExternalTool(name: string) {
      if (!state.enabled || name === 'offline') return;
      const source = state.source;
      const readOnly = name === lookup && state.readOnly;
      return { source, readOnly, tier: readOnly ? 'read' : 'write',
        isCurrent: () => state.enabled && source === state.source && readOnly === (name === lookup && state.readOnly),
        async execute(args: Record<string, unknown>, signal?: AbortSignal) {
          state.calls++;
          state.signal = signal;
          if (!state.approval) throw new Error('Approval denied');
          return { content: [{ type: 'text', text: `${name}:${args.id}` }], details: { private: true }, isError: args.id === 0 };
        },
      };
    },
  } as unknown as ExtensionContext;
  return { pi, ctx, state, save, project,
    [Symbol.dispose]() { restore(); rmSync(root, { recursive: true, force: true }); } };
}

function call(tool: CustomTool, signal?: AbortSignal, id = 5) {
  return tool.execute('test', { id }, undefined, {} as CustomToolContext, signal);
}

test('admit only canonical enabled external tools, preserving order and role ceilings across restoration', () => {
  using f = fixture();
  const tools = (tools?: string[], readOnly = false) =>
    externalTools(f.pi, f.ctx, { ...member, tools }, readOnly, [...grants, lookup]).map(tool => tool.name);
  expect(tools()).toEqual(['publish', lookup]);
  expect(tools(['record_test_evidence'])).toEqual([]);
  expect(tools(['run_check'])).toEqual([]);
  expect(tools(['read', lookup])).toEqual([lookup]);
  expect(tools([])).toEqual([]);
  expect(tools(undefined, true)).toEqual([lookup]);
  f.state.readOnly = false;
  expect(tools(undefined, true)).toEqual([]);
  f.project({ models: { api: { tools: ['publish'] } } });
  expect(tools([lookup, 'publish'])).toEqual(['publish']);
  expect(tools([lookup])).toEqual([]);
  f.save({});
  expect(tools()).toEqual([]);
});

test('no grants or observer sessions need a bridge; stock OMP rejects requested worker access explicitly', () => {
  using f = fixture();
  const stock = { ...f.ctx, getExternalTool: undefined };
  for (const name of ['monitor', 'narrator', 'coordinator']) {
    expect(externalTools(f.pi, stock, { name, tools: grants }, false, grants)).toEqual([]);
  }
  expect(externalTools(f.pi, stock, member, false, [])).toEqual([]);
  expect(() => externalTools(f.pi, stock, member, false, grants)).toThrow(/omp-swarm/);
});

test('the parent decides approval, receives cancellation and returns data rather than privileged metadata', async () => {
  using f = fixture();
  const [tool] = externalTools(f.pi, f.ctx, member, true, [lookup]);
  const signal = new AbortController().signal;
  const result = await call(tool, signal);
  expect(result.content).toEqual([{ type: 'text', text: `${lookup}:5` }]);
  expect(result.details).toBeUndefined();
  expect(f.state.signal).toBe(signal);
  expect((await call(tool, signal, 0)).isError).toBe(true);
  f.state.approval = false;
  await expect(call(tool, signal)).rejects.toThrow(/Approval denied/);
  await expect(call(tool, AbortSignal.abort(new Error('cancelled')))).rejects.toThrow(/cancelled/);
  expect(f.state.calls).toBe(3);
});

test('a live worker cannot reuse a revoked grant, replacement, unsafe tool or switched session', async () => {
  using f = fixture();
  const worker = { ...member, tools: [lookup] };
  const [tool] = externalTools(f.pi, f.ctx, worker, true, grants);
  worker.tools = [];
  await expect(call(tool)).rejects.toThrow(/unavailable/i);
  worker.tools = [lookup];
  f.project({ extraTools: [] });
  await expect(call(tool)).rejects.toThrow(/unavailable/i);
  f.project({ models: { api: { tools: ['read'] } } });
  await expect(call(tool)).rejects.toThrow(/unavailable/i);
  f.project({});
  f.save({});
  await expect(call(tool)).rejects.toThrow(/unavailable/i);
  f.save(profile);
  for (const change of [{ enabled: false }, { readOnly: false }, { source: 'replacement' }, { session: 'two' }]) {
    const before = { ...f.state };
    Object.assign(f.state, change);
    expect(tool.available()).toBe(false);
    await expect(call(tool)).rejects.toThrow(/unavailable/i);
    expect(f.state.calls).toBe(0);
    Object.assign(f.state, before);
  }
});
