import { validateAgentToolArguments, type AgentToolResult } from '@oh-my-pi/pi-agent-core';
import type { CustomTool, ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import type { Worker } from './host.ts';

/** No code interpreter. Resolve canonical workspace names in the child's gated registry only. */
export function batchTool(pi: ExtensionAPI, names: readonly string[], current: () => Worker): CustomTool {
  const z = pi.zod;
  const call = z.object({ name: z.string(), args: z.record(z.unknown()) }).strict();
  const parameters = z.object({ calls: z.array(call).min(1).max(16) }).strict();
  return {
    name: 'batch', label: 'Batch', loadMode: 'essential', parameters,
    description: 'Run up to 16 named workspace calls sequentially, with the same arguments as direct calls. Stops on error.',
    approval: names.includes('bash') ? 'exec' : names.some(n => n === 'write' || n === 'edit') ? 'write' : 'read',
    async execute(id, input, _onUpdate, ctx, signal) {
      const { calls } = parameters.parse(input);
      function resolve(name: string) {
        signal?.throwIfAborted();
        const worker = current();
        if (names.includes(name) && worker.permits(name) && worker.session.getEvalBridgeToolNames().includes(name)) {
          const tool = worker.session.getToolForEvalBridge(name);
          if (tool?.name === name) return tool;
        }
        throw new Error(`Unavailable in batch: ${name}`);
      }
      // Validate the whole list before the first side effect. Recheck live policy after every await.
      const checked = calls.map(({ name, args }, index) => {
        const call = { type: 'toolCall' as const, id: `${id}-${index}`, name, arguments: args };
        return { name, id: call.id, args: validateAgentToolArguments(resolve(name), call, 'payload') };
      });
      const content: AgentToolResult['content'] = [];
      for (const { name, id: childId, args } of checked) {
        const tool = resolve(name);
        const { session } = current();
        const childContext = {
          ...ctx, settings: session.settings, toolNames: session.getActiveToolNames(),
          addAdditionalContext: ctx.toolCall?.addAdditionalContext,
          parentToolCallId: id, programmatic: true, approvalUnavailable: 'worker approval cannot be forwarded',
        };
        const result = await tool.execute(childId, args, signal, undefined, childContext);
        content.push({ type: 'text', text: `${name}:` }, ...result.content);
        if (result.isError || result.details?.isError) return { content, isError: true, details: { isError: true } };
      }
      return { content, details: {} };
    },
  };
}
