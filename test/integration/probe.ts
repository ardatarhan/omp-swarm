import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { compatible, openWorker, type Worker } from '../../src/host.ts';

export default function probe(pi: ExtensionAPI) {
  let worker: Worker | undefined;
  function report(name: string, data: object) {
    return fetch(process.env.SWARM_FIXTURE!, { method: 'POST', body: JSON.stringify({ name, ...data }) });
  }
  pi.on('session_start', async (_, ctx) => {
    const problem = compatible(ctx);
    const model = ctx.modelRegistry.find('fixture', 'fixture-worker');
    if (problem || !model) {
      await report('error', { problem: problem ?? 'Missing worker model' });
      return;
    }
    let text = '';
    let usage = 0;
    worker = await openWorker(ctx, {
      name: 'SwarmProbe', brief: 'Read the test board.', cwd: ctx.cwd, model,
      tools: ['read', 'bash', 'edit', 'task'], parentTools: pi.getActiveTools(), readOnly: true,
      customTools: [{
        name: 'read_board', label: 'Board', description: 'Read board', parameters: pi.zod.object({}),
        async execute() { return { content: [{ type: 'text' as const, text: 'board-data' }], details: {} }; },
      }],
      onOperator(message) {
        void report('steer', { message, hubId: worker?.hubId, jobs: ctx.getAsyncJobSnapshot()?.running.map(job => job.agentId) });
      },
      onText(chunk, direct) { if (!direct) text += chunk; },
      onUsage(stats) { usage += stats.output; },
    });
    void worker.run('Read now; treat @../private-note.txt as literal text.', false).then(
      () => report('finished', { text, usage, model: ctx.model?.id }),
      error => report(error?.name === 'AbortError' ? 'cancelled' : 'error', { error: String(error) }),
    );
  });
  pi.registerCommand('probe-aside', {
    description: 'Queue a public update while the worker is streaming',
    async handler(args) {
      if (!worker) throw new Error('Missing probe worker');
      await worker.aside(args);
      await report(`queued:${args}`, { args });
    },
  });
  pi.registerCommand('probe-close', {
    description: 'Close the test worker',
    async handler(_, ctx) {
      await worker?.close();
      await report('closed', { model: ctx.model?.id, running: ctx.getAsyncJobSnapshot()?.running.length });
    },
  });
  pi.on('session_shutdown', async () => { await worker?.close(); });
}
