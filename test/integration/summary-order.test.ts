import type * as SDK from '@oh-my-pi/pi-coding-agent';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The SDK reads its profile at import time, so run it in a fresh process with only loopback providers.
async function exercise(host: string) {
  const profile = process.env.PI_CODING_AGENT_DIR!;
  const calls: string[] = [];
  let manual = true;
  let parked = false;
  let cancel: AbortController | undefined;
  await using server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
    const { model, tools } = await request.json() as { model: string; tools?: unknown[] };
    const chat = !!tools?.length;
    calls.push(chat ? `chat:${model}` : model);
    cancel?.abort();
    if (chat ? calls.length > 1 : model !== 'first' && (manual || model !== 'second')) {
      return Response.json({ error: { message: 'Model rejected this input' } }, { status: 400 });
    }
    const delta = chat ? { tool_calls: [{ index: 0, id: 'read1', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: 'note.txt' }) } }] } : { content: model === 'first' ? '   ' : 'Working summary' };
    function chunk(data: object, finish_reason: string | null) {
      return `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: data, finish_reason }],
      })}\n\n`;
    }
    return new Response(chunk({ role: 'assistant', ...delta }, null) + chunk({}, chat ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  const provider = (...ids: string[]) => ({ api: 'openai-completions', baseUrl: `${server.url}v1`, apiKey: 'fixture-only',
    models: ids.map(id => ({ id, name: id, reasoning: false, contextWindow: id === 'unrelated' ? 1000000 : 128000, maxTokens: 8192 })) });
  await writeFile(join(profile, 'models.yml'), JSON.stringify({ providers: {
    fixture: provider('worker', 'first', 'second', 'unrelated'), other: provider('offline'),
  } }));
  await writeFile(join(profile, 'config.yml'), JSON.stringify({ models: { offline: true }, retry: { enabled: false },
    compaction: { keepRecentTokens: 1024, methodOrder: ['smolscan', 'shake'] }, modelRoles: { smol: 'fixture/unrelated' } }));
  await writeFile('note.txt', 'Checkpoint data');
  const sdk: typeof SDK = await import(join(host, 'src/index.ts'));
  const auth = await sdk.discoverAuthStorage();
  const registry = new sdk.ModelRegistry(auth, join(profile, 'models.yml'));
  await registry.refresh('offline');
  const model = registry.find('fixture', 'worker');
  assert(model);
  const { session } = await sdk.createAgentSession({ model, modelRegistry: registry, authStorage: auth,
    sessionManager: sdk.SessionManager.inMemory(process.cwd()), bindProcessState: false, systemPrompt: 'Read the note.',
    disableExtensionDiscovery: true, disableModelFallback: true, disableServerSideFallback: true, cacheWarming: 'off',
    restrictToolNames: true, toolNames: ['read'], noContextFiles: true, requireYieldTool: false,
    enableMCP: false, enableIrc: false, enableLsp: false, skipPythonPreflight: true, suppressAutoPrewalk: true });
  try {
    const worker = session as typeof session & {
      setCompactionModelOrder(ids: readonly string[]): void;
      requestCheckpointCompaction(): void;
    };
    worker.setCompactionModelOrder(['other/offline', 'fixture/first', 'fixture/worker', 'fixture/second', 'fixture/first']);
    const history = ['Previous exchange. '.repeat(3000), 'Recent question'].map((content, timestamp) =>
      ({ role: 'user' as const, content, timestamp }));
    for (const message of history) session.sessionManager.appendMessage(message);
    session.agent.replaceMessages(history);
    await assert.rejects(session.compact(undefined, { suppressContinuation: true }));
    assert.deepEqual(calls, ['first', 'second', 'worker']);
    assert.equal(session.sessionManager.getLatestCompaction(), null);
    assert.deepEqual(session.agent.state.messages[0], { role: 'user', content: 'Previous exchange. '.repeat(3000), timestamp: 0 });

    cancel = new AbortController();
    calls.length = 0;
    await assert.rejects(session.compact(undefined, { signal: cancel.signal, suppressContinuation: true }));
    assert.deepEqual(calls, ['first']);
    assert.equal(session.sessionManager.getLatestCompaction(), null);
    cancel = undefined;

    manual = false;
    calls.length = 0;
    session.subscribe(event => {
      if (event.type !== 'message_end' || event.message.role !== 'toolResult' || event.message.isError) return;
      parked = true;
      worker.requestCheckpointCompaction();
      worker.requestCheckpointCompaction();
    });
    session.agent.addBeforeModelCall(() => { if (parked) return { stop: true }; });
    await session.agent.prompt({ role: 'user', content: 'Read note.txt', timestamp: Date.now() });
    await session.waitForRunEnd();
    assert(parked);
    // A successful candidate may also write the short version of its summary.
    assert.deepEqual(calls.slice(0, 3), ['chat:worker', 'first', 'second']);
    assert(calls.slice(3).every(model => model === 'second'));
    assert.match(session.sessionManager.getLatestCompaction()!.summary, /Working summary/);
    assert.equal(session.agent.state.messages.filter(message => message.role === 'toolResult').length, 1);
    assert.equal(session.model?.id, 'worker');
  } finally {
    await session.dispose();
    auth.close();
  }
}

if (process.env.SWARM_SUMMARY_HOST) {
  await exercise(process.env.SWARM_SUMMARY_HOST);
} else {
  // The plain Bun subprocess cannot import the test runner.
  const { test, expect } = await import('bun:test');
  const cli = process.env.SWARM_TEST_CLI;
  test.skipIf(!cli)('native summaries respect worker order and offline policy, including a parked checkpoint', async () => {
    const home = await mkdtemp(join(tmpdir(), 'swarm-summary-'));
    try {
      const profile = join(home, '.omp', 'agent');
      const cwd = join(home, 'project');
      await mkdir(profile, { recursive: true });
      await mkdir(cwd);
      const child = Bun.spawn([process.execPath, import.meta.path], { cwd, stdout: 'ignore', stderr: 'pipe',
        env: { HOME: home, PI_CODING_AGENT_DIR: profile, OMP_AUTH_ENCRYPT: '0', OMP_SKIP_SETUP: '1', CI: '1',
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, SWARM_SUMMARY_HOST: dirname(dirname(cli!)) }, timeout: 10000 });
      const errors = await new Response(child.stderr).text();
      expect(await child.exited, errors).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 15000);
}
