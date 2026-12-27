import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

interface Completion {
  model: string;
  messages: { role: string; content: unknown }[];
  tools: { function: { name: string } }[];
}
type Reply = { text: string; hold?: boolean } | { tool: string; args: Record<string, unknown> };
type Script = (request: Completion, index: number, signal: AbortSignal) => Reply | Promise<Reply>;

function stream(model: string, index: number, reply: Reply) {
  const tool = 'tool' in reply;
  const delta = tool ? { tool_calls: [{ index: 0, id: `call_${index}`, type: 'function',
    function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] } : { content: reply.text };
  function chunk(data: object, finish_reason: string | null) {
    return `data: ${JSON.stringify({ id: `fixture_${index}`, object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: data, finish_reason }],
      usage: finish_reason ? { prompt_tokens: 25, completion_tokens: 5, total_tokens: 30 } : undefined,
    })}\n\n`;
  }
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(chunk({ role: 'assistant', ...delta }, null)));
      if (!tool && reply.hold) return;
      controller.enqueue(new TextEncoder().encode(chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n'));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

/** One temporary HOME, project, profile and loopback provider per real OMP terminal. */
export async function launchOmp(extensions: string[], script: Script, configure?: (agent: string, cwd: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'omp-swarm-'));
  const cwd = join(home, 'project');
  const agent = join(home, '.omp', 'agent');
  const requests: Completion[] = [];
  const events: Record<string, unknown>[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/event') {
      events.push(await req.json() as Record<string, unknown>);
      return new Response(null, { status: 204 });
    }
    if (path !== '/v1/chat/completions') return new Response(null, { status: 404 });
    const body = await req.json() as Completion;
    const index = requests.push(body) - 1;
    return stream(body.model, index, await script(body, index, req.signal));
  } });
  async function cleanup() {
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
  try {
    await mkdir(cwd);
    await writeFile(join(home, 'private-note.txt'), 'outside-project-never-attach');
    await mkdir(agent, { recursive: true });
    await writeFile(join(agent, 'models.yml'), JSON.stringify({ providers: { fixture: {
      api: 'openai-completions', baseUrl: `${server.url}v1`, apiKey: 'fixture-local-only',
      // No reasoning probes: each completion must correspond to an actual agent step.
      models: ['fixture-parent', 'fixture-worker'].map(id => ({
        id, name: id, reasoning: false, contextWindow: 128000, maxTokens: 8192,
      })),
    } } }));
    await writeFile(join(agent, 'config.yml'), 'retry:\n  modelFallback: false\ncomposer:\n  predictions: false\n');
    let output = '';
    const decoder = new TextDecoder();
    await configure?.(agent, cwd);
    const cli = process.env.SWARM_TEST_CLI ?? resolve('node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js');
    const child = Bun.spawn([process.execPath, cli,
      '--no-extensions', ...extensions.flatMap(path => ['-e', resolve(path)]), '--model', 'fixture/fixture-parent',
      '--no-title', '--no-spotlight', '--no-prewalk', '--no-lsp', '--no-skills', '--no-context-files',
      '-e', join(import.meta.dir, 'startup.ts'), '/fixture-started',
    ], { cwd, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TERM: 'xterm-256color',
      PI_CODING_AGENT_DIR: agent, OMP_SKIP_SETUP: '1', CI: '1', OMP_AUTH_ENCRYPT: '0',
      SWARM_FIXTURE: `${server.url}event` },
      terminal: { cols: 150, rows: 45, data(_, data) { output += decoder.decode(data, { stream: true }); } },
    });
    const terminal = child.terminal!;
    async function until(label: string, ready: () => unknown, timeout = 5000) {
      const deadline = Date.now() + timeout;
      while (!ready()) {
        const error = events.find(event => event.name === 'error');
        if (error || child.exitCode !== null || Date.now() > deadline) {
          throw new Error(`Waiting for ${label}: ${JSON.stringify(events)}\n${Bun.stripANSI(output).slice(-2200)}`);
        }
        await Bun.sleep(10);
      }
    }
    async function stop() {
      child.kill('SIGKILL');
      await child.exited;
      terminal.close();
    }
    try {
      // OMP runs CLI commands after enabling Enter, unlike the early model label.
      await until('interactive startup', () => events.some(event => event.name === 'interactive'), 12000);
    } catch (error) {
      await stop();
      throw error;
    }
    return {
      cwd, agent, requests, until, terminal,
      get output() { return Bun.stripANSI(output); },
      send(input: string) { output = ''; terminal.write(input); },
      screen(pattern: RegExp) { return until(String(pattern), () => pattern.test(Bun.stripANSI(output))); },
      async event(name: string) {
        await until(name, () => events.some(event => event.name === name));
        return events.find(event => event.name === name)!;
      },
      async [Symbol.asyncDispose]() {
        await stop();
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
