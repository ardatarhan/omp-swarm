import type { ExtensionAPI, ExtensionAgentStarted } from '@oh-my-pi/pi-coding-agent';

/** A job owned by another extension, deliberately outliving the team. */
export default function neighbor(pi: ExtensionAPI) {
  let job: ExtensionAgentStarted | undefined;
  pi.registerCommand('neighbor-start', {
    description: 'Start independent Hub work',
    async handler(_, ctx) {
      job = await ctx.startAgent!({ name: 'NeighborJob', agent: 'neighbor', description: 'Independent Hub work' },
        async ({ signal }) => {
          const { promise, resolve } = Promise.withResolvers<void>();
          signal.addEventListener('abort', () => resolve(), { once: true });
          await promise;
          return 'closed';
        });
      ctx.ui.notify('NeighborStarted', 'info');
    },
  });
  pi.registerCommand('neighbor-status', {
    description: 'Report live Hub jobs',
    async handler(_, ctx) {
      const ids = ctx.getAsyncJobSnapshot()?.running.map(job => job.agentId);
      await fetch(process.env.SWARM_FIXTURE!, { method: 'POST', body: JSON.stringify({ name: 'jobs', ids, owner: job?.id }) });
    },
  });
  pi.on('session_shutdown', async () => { await job?.close(); });
}
