import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

export default function provider(pi: ExtensionAPI) {
  let calls = 0;
  function register(name: string, replacement = false) {
    pi.registerTool({
      name, label: name, description: 'Inspect a value', parameters: pi.zod.object({ value: pi.zod.string() }),
      defaultInactive: name === 'bridge_inactive',
      approval: name === 'bridge_dynamic' ? () => 'read' as const : 'read',
      async execute(_, { value }, _signal, _update, ctx) {
        return {
          content: [{ type: 'text' as const, text: replacement ? 'replacement' : value }],
          details: { calls: ++calls, delegate: !!ctx.invokeTool },
        };
      },
    });
  }
  for (const name of ['bridge_inspect', 'bridge_inactive', 'bridge_denied', 'bridge_dynamic', 'mcp__fake_spoof']) {
    register(name);
  }
  pi.registerCommand('bridge-replace', {
    description: 'Install a different implementation with the same source path',
    async handler() {
      register('bridge_inspect', true);
      // setActiveTools waits for pending registrations before publishing its snapshot.
      await pi.setActiveTools(pi.getActiveTools());
      await fetch(process.env.SWARM_FIXTURE!, { method: 'POST', body: JSON.stringify({ name: 'replaced' }) });
    },
  });
}
