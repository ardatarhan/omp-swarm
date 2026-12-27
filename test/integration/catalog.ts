import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

export default function catalog(pi: ExtensionAPI) {
  pi.registerCommand('catalog-ready', {
    description: 'Wait for the local MCP fixture',
    async handler() {
      const limit = Date.now() + 3500;
      while (!pi.getActiveTools().includes('mcp__library_lookup') && Date.now() < limit) await Bun.sleep(10);
      const ready = pi.getActiveTools().includes('mcp__library_lookup');
      await fetch(process.env.SWARM_FIXTURE!, { method: 'POST', body: JSON.stringify({ name: ready ? 'ready' : 'error' }) });
    },
  });
  for (const name of ['catalog_price', 'catalog_admin']) {
    pi.registerTool({
      name, label: name, description: 'Look up a demo price by item ID.', approval: 'read',
      parameters: pi.zod.object({ item: pi.zod.string() }),
      async execute(_id, { item }) {
        await fetch(process.env.SWARM_FIXTURE!, { method: 'POST', body: JSON.stringify({ name: `${name}:${item}`, item }) });
        return { content: [{ type: 'text', text: item === 'apple' ? '17' : '3' }], details: {} };
      },
    });
  }
}
