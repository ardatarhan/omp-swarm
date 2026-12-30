import type { AgentToolResult, ToolTier } from '@oh-my-pi/pi-agent-core';
import type { CustomTool, ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { observer } from './board.ts';
import { loadConfig, narrow, roleConfig } from './config.ts';

// Optional on the stock SDK. The host owns validation, approval, hooks and tool identity.
type ExternalContext = ExtensionContext & {
  getExternalTool?(name: string): {
    source: string;
    readOnly: boolean;
    tier: ToolTier;
    isCurrent(): boolean;
    execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolResult>;
  } | undefined;
};

const reserved = [
  'swarm', 'swarm_wait', 'read_board', 'post_to_board', 'read_overview', 'publish_overview', 'checkpoint',
  'record_test_evidence', 'run_check', 'task', 'wait', 'eval', 'batch', 'codemode', 'script',
];

type Worker = { name: string; tools?: string[] };
export type ExternalTool = CustomTool & { approval: ToolTier; available(): boolean };

function liveGrants(ctx: ExtensionContext, member: Worker) {
  const config = loadConfig(ctx);
  const allowed = narrow(config.extraTools, roleConfig(config.models, member.name).tools);
  return narrow(allowed, member.tools);
}

export function externalTools(
  pi: ExtensionAPI, ctx: ExtensionContext, member: Worker,
  readOnly: boolean, grants: readonly string[],
): ExternalTool[] {
  if (!grants.length || observer(member.name) || member.name === 'coordinator' || ctx.agent.kind !== 'main') return [];
  const host: ExternalContext = ctx;
  const allowed = liveGrants(ctx, member);
  const requested = [...new Set(grants)].filter(name => allowed.includes(name) && !reserved.includes(name.toLowerCase()));
  if (!requested.length) return [];
  if (!host.getExternalTool) throw new Error('extraTools requires the omp-swarm host.');

  // getActiveTools omits enabled, deferred MCP tools. Only the host bridge can resolve those.
  const catalog = pi.getAllTools();
  const session = ctx.sessionManager.getSessionId();
  const tools: ExternalTool[] = [];
  for (const name of requested) {
    const info = catalog.find(tool => tool.name === name);
    if (!info || (info.sourceInfo.source !== 'mcp' && info.sourceInfo.source !== 'extension')) continue;
    const handle = host.getExternalTool(name);
    if (!handle || (readOnly && !handle.readOnly)) continue;
    const available = () => ctx.sessionManager.getSessionId() === session && handle.isCurrent();
    tools.push({
      name, label: name, description: info.description, parameters: info.parameters,
      approval: handle.tier, loadMode: 'essential', available,
      async execute(_id, args, _update, _ctx, signal) {
        signal?.throwIfAborted();
        if (!available() || !liveGrants(ctx, member).includes(name)) {
          throw new Error(`External tool unavailable: ${name}`);
        }
        // The captured handle also rejects a reload at the very same source path.
        const { content, isError } = await handle.execute(args as Record<string, unknown>, signal);
        return { content, isError };
      },
    });
  }
  return tools;
}
