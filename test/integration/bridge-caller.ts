import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';

// Compile against stock OMP too, which does not declare the optional host capability.
type Handle = {
  readOnly: boolean;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<{
    content: { type: string; text?: string }[]; details?: unknown;
  }>;
};
function get(ctx: ExtensionContext, name: string) {
  const host: ExtensionContext & { getExternalTool?(name: string): Handle | undefined } = ctx;
  return host.getExternalTool?.(name);
}
function report(name: string, data: object) {
  return fetch(process.env.SWARM_FIXTURE!, { method: 'POST', body: JSON.stringify({ name, ...data }) });
}
async function rejected(call: Promise<unknown>) {
  return call.then(() => false, () => true);
}

export default function caller(pi: ExtensionAPI) {
  let captured: Handle;
  pi.on('tool_call', async event => {
    if (event.toolName !== 'bridge_inspect' || !('value' in event.input)) return;
    if (event.input.value === 'block') return { block: true, reason: 'fixture policy' };
    if (event.input.value === 'rewrite' && event.parentToolCallId?.startsWith('external:')) {
      return { input: { value: 'revised' } };
    }
    if (event.input.value === 'invalid') return { input: { other: 'missing required value' } };
    if (event.input.value === 'disable') {
      await pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'bridge_inspect'));
    }
  });
  pi.on('tool_result', event => {
    if (event.toolName !== 'bridge_inspect') return;
    const first = event.content[0];
    if (first?.type === 'text' && first.text === 'revised') {
      return { content: [{ type: 'text' as const, text: `hooked:${first.text}` }] };
    }
  });
  pi.registerCommand('bridge-probe', {
    description: 'Exercise parent capabilities',
    async handler(_, ctx) {
      try {
        const tool = get(ctx, 'bridge_inspect');
        const denied = get(ctx, 'bridge_denied');
        if (!tool || !denied) throw new Error('Missing external extension tools');
        captured = tool;
        // Interactive MCP discovery runs after startup; wait for the live mount, not just the server handshake.
        const name = 'mcp__library_lookup';
        const deadline = Date.now() + 3500;
        while (!pi.getActiveTools().includes(name) && Date.now() < deadline) await Bun.sleep(10);
        const mcp = get(ctx, name);
        if (!mcp) throw new Error(`Missing MCP handle; active: ${pi.getActiveTools().join(', ')}`);
        const active = pi.getActiveTools();
        const result = {
          builtIn: !!get(ctx, 'read'), alias: !!get(ctx, 'mcp__library__lookup'),
          spoof: !!get(ctx, 'mcp__fake_spoof'), inactive: !!get(ctx, 'bridge_inactive'),
          readOnly: tool.readOnly, dynamicReadOnly: get(ctx, 'bridge_dynamic')?.readOnly,
          badInput: await rejected(tool.execute({})), denied: await rejected(denied.execute({ value: 'no' })),
          blocked: await rejected(tool.execute({ value: 'block' })),
          aborted: await rejected(tool.execute({ value: 'no' }, AbortSignal.abort())),
          invalidRewrite: await rejected(tool.execute({ value: 'invalid' })),
          result: await tool.execute({ value: 'rewrite' }),
          mcpHint: pi.getAllTools().find(info => info.name === name)?.mcpReadOnlyHint,
          mcpReadOnly: mcp.readOnly, mcpText: (await mcp.execute({ color: 'blue' })).content[0]?.text,
          revokedDuringCall: await rejected(tool.execute({ value: 'disable' })),
          revoked: await rejected(tool.execute({ value: 'no' })), disabled: !get(ctx, 'bridge_inspect'),
        };
        await pi.setActiveTools(active);
        await report('bridge', result);
      } catch (error) {
        await report('error', { error: String(error) });
      }
    },
  });
  pi.registerCommand('bridge-stale', {
    description: 'Exercise an old handle after same-path replacement',
    async handler(_, ctx) {
      const blocked = await rejected(captured.execute({ value: 'no' }));
      const result = await get(ctx, 'bridge_inspect')!.execute({ value: 'new' });
      await report('stale', { blocked, current: result.content[0]?.text, details: result.details });
    },
  });
}
