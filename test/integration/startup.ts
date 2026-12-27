import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

export default function startup(pi: ExtensionAPI) {
  pi.registerCommand('fixture-started', {
    description: 'Report that the interactive host can accept commands',
    async handler() {
      await fetch(process.env.SWARM_FIXTURE!, { method: 'POST', body: JSON.stringify({ name: 'interactive' }) });
    },
  });
}
