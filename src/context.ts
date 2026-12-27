import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import type { Usage } from '@oh-my-pi/pi-ai';
import { isContextOverflow } from '@oh-my-pi/pi-ai/error';
import { t, type Language } from './language.ts';

export type Anchor = { name: string; summary: string };
export type Compaction = { summary: string; from: number; at: number; time: number };
export const REMIND_TOKENS = 40_000;
const MIN_CLEARED_CHARS = 20_000;
const KEEP_CHARS = 200;
const HEAD_CHARS = 80;

export function anchorOf(message: AgentMessage): Anchor | undefined {
  if (message.role !== 'toolResult' || message.isError ||
      (message.toolName !== 'checkpoint' && message.toolName !== 'post_to_board')) return;
  const anchor = (message.details as { anchor?: Anchor } | undefined)?.anchor;
  if (typeof anchor?.name === 'string' && typeof anchor.summary === 'string') return anchor;
}

function stageName(name?: string) {
  return name?.trim().slice(0, 80).replace(/\p{Surrogate}$/u, '');
}

export function checkpointAnchor({ name, summary }: Partial<Anchor>, language: Language = 'tr'): Anchor | undefined {
  if (!summary?.trim()) return;
  const stage = stageName(name);
  if (!stage) throw new Error(t(language, 'Kontrol noktasına ad verin.', 'Give the checkpoint a name.'));
  if (summary.length > 24_000) throw new Error(t(language, 'Özet en fazla 24000 karakter olabilir.', 'The summary cannot exceed 24000 characters.'));
  return { name: stage, summary: summary.trim() };
}

/** Saving returns tool details for the journal. Lookup always reads the raw history, never the provider view. */
export function checkpoint(history: readonly AgentMessage[], args: Partial<Anchor>, language: Language = 'tr') {
  const saved = checkpointAnchor(args, language);
  const reply = (text: string, anchor?: Anchor) => ({ content: [{ type: 'text' as const, text }], details: anchor ? { anchor } : {} });
  if (saved) return reply(`Checkpoint "${saved.name}" saved. Earlier results may be shortened; rely on your summary.`, saved);
  const stage = stageName(args.name);
  if (stage) {
    for (let i = history.length - 1; i >= 0; i--) {
      const anchor = anchorOf(history[i]);
      if (anchor?.name === stage) return reply(anchor.summary);
    }
    throw new Error(`${t(language, 'Kontrol noktası bulunamadı', 'Checkpoint not found')}: ${stage}`);
  }
  const names: string[] = [];
  for (const message of history) {
    const anchor = anchorOf(message);
    if (anchor) names.push(`- ${anchor.name}`);
  }
  return reply(names.join('\n') || 'No checkpoints yet.');
}

/** Per worker. Rebase on a saved checkpoint, compaction, or a smaller context. */
export class CheckpointReminder {
  private base?: number;

  reset(): void {
    this.base = undefined;
  }

  check(tokens: number): string | undefined {
    const growth = tokens - (this.base ?? tokens);
    if (this.base !== undefined && growth >= 0 && growth < REMIND_TOKENS) return;
    this.base = tokens;
    if (growth >= REMIND_TOKENS) {
      return `[Swarm: your context grew by about ${Math.round(growth / 1000)}K tokens. If a stage is finished, save it with checkpoint.]`;
    }
  }
}

/** Only output the assistant had already seen when it wrote the summary is covered. */
function checkpointEdge(messages: readonly AgentMessage[], from: number, end: number): number {
  let edge = from, call = from, pending = 0, seen = 0;
  for (let i = from; i < end; i++) {
    const message = messages[i];
    if (message.role === 'assistant') {
      call = i;
      seen = pending;
    } else if (anchorOf(message)) {
      if (seen >= MIN_CLEARED_CHARS) {
        edge = call;
        pending -= seen;
        seen = 0;
      }
    } else if (message.role === 'toolResult') {
      for (const part of message.content) {
        if (part.type === 'image') pending += 4800;
        else if (part.type === 'text' && part.text.length > KEEP_CHARS) pending += part.text.length;
      }
    }
  }
  return edge;
}

function shortened(message: AgentMessage): AgentMessage {
  if (message.role === 'assistant') {
    if (!message.content.some(part => part.type === 'thinking')) return message;
    const content = message.content.filter(part => part.type !== 'thinking');
    return content.length ? { ...message, content } : message;
  }
  if (message.role !== 'toolResult' || anchorOf(message)) return message;
  if (!message.content.some(part => part.type === 'image' || (part.type === 'text' && part.text.length > KEEP_CHARS))) return message;
  const content = message.content.map(part => {
    if (part.type === 'image') return { type: 'text' as const, text: '[Image already seen; cleared at checkpoint.]' };
    if (part.type !== 'text' || part.text.length <= KEEP_CHARS) return part;
    const head = part.text.slice(0, HEAD_CHARS).replace(/\p{Surrogate}$/u, '');
    return { type: 'text' as const, text: `${head}…\n[You already read this result in full. ${part.text.length - head.length} characters cleared at checkpoint.]` };
  });
  return { ...message, content };
}

/** Apply only at the provider boundary. Keep full tool calls and the original journal intact. */
export function thin(messages: AgentMessage[]): AgentMessage[] {
  const edge = checkpointEdge(messages, 0, messages.length);
  if (!edge) return messages;
  const visible = messages.slice();
  for (let i = 0; i < edge; i++) visible[i] = shortened(messages[i]);
  return visible;
}

/** `from` is the SDK's first kept entry mapped to a raw message index, not an SDK entry ID. */
export function compactionOf(history: readonly AgentMessage[], from: number, summary: string, time = Date.now()): Compaction | undefined {
  if (!summary.trim() || !Number.isInteger(from) || from <= 0 || from > history.length || history[from]?.role === 'toolResult') return;
  return { summary: summary.trim(), from, at: history.length, time };
}

export function summaryMessage({ summary, time }: Compaction): AgentMessage {
  const text = `Earlier conversation was compacted into this summary:\n\n<summary>\n${summary}\n</summary>\n\nNewer messages below take precedence.`;
  return { role: 'user', content: [{ type: 'text', text }], timestamp: time };
}

function occupied(usage: Usage): number {
  if (usage.contextTokens !== undefined) return usage.contextTokens;
  const billed = usage.orchestration;
  const extra = (billed?.input ?? 0) + (billed?.output ?? 0) + (billed?.cacheRead ?? 0);
  return usage.totalTokens > 0 ? usage.totalTokens - extra : usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** Estimate the portion not covered by provider usage, including retained checkpoint output. */
function estimate(message: AgentMessage): number {
  if (message.role !== 'user' && message.role !== 'developer' && message.role !== 'assistant' && message.role !== 'toolResult') return 0;
  if (typeof message.content === 'string') return Math.ceil(message.content.length / 4);
  let chars = 0;
  for (const part of message.content) {
    if (part.type === 'text') chars += part.text.length;
    else if (part.type === 'thinking') chars += part.thinking.length;
    else if (part.type === 'image') chars += 4800;
    else if (part.type === 'toolCall') chars += part.name.length + JSON.stringify(part.arguments).length;
  }
  return Math.ceil(chars / 4);
}

/** Usage covers the prefix through the reporting assistant, unless a newer compaction replaced it. */
export function contextTokens(history: readonly AgentMessage[], compaction?: Compaction, count = estimate): number {
  const from = compaction?.from ?? 0;
  let start = from, tokens = 0;
  for (let i = history.length - 1; i >= (compaction?.at ?? 0); i--) {
    const message = history[i];
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    tokens = occupied(message.usage);
    if (tokens > 0) {
      start = i + 1;
      break;
    }
  }
  if (start === from) tokens = compaction ? count(summaryMessage(compaction)) : 0;
  // Typically only the newest results need counting. Revisit the prefix only if a new checkpoint arrived.
  let edge = from;
  for (let i = start; i < history.length; i++) {
    if (!anchorOf(history[i])) continue;
    edge = checkpointEdge(history, from, history.length);
    if (edge > from && start > from) {
      const prior = checkpointEdge(history, from, start);
      for (let j = prior; j < Math.min(edge, start); j++) {
        const visible = shortened(history[j]);
        if (visible !== history[j]) tokens -= count(history[j]) - count(visible);
      }
      tokens = Math.max(0, tokens);
    }
    break;
  }
  for (let i = start; i < history.length; i++) tokens += count(i < edge ? shortened(history[i]) : history[i]);
  return tokens;
}

/** The SDK commits the tool result before emitting message_end. Measure after checkpoint pruning. */
export function needsCheckpointCompaction(history: readonly AgentMessage[]) {
  // Result events arrive individually. A later sibling can push the retained batch over the limit.
  for (let i = history.length - 1; i >= 0 && history[i].role === 'toolResult'; i--) {
    if (anchorOf(history[i])) return contextTokens(history) > 200_000;
  }
  return false;
}

export function isOverflow(message: AgentMessage | undefined, contextWindow?: number): boolean {
  if (message?.role !== 'assistant') return false;
  if (message.stopReason === 'length') {
    return !!contextWindow && occupied(message.usage) > contextWindow * 0.9 && !message.content.some(part => part.type === 'toolCall');
  }
  if (message.stopReason !== 'error') return false;
  return isContextOverflow(message, contextWindow) || (!!message.errorClassificationMessage &&
    isContextOverflow({ stopReason: 'error', errorStatus: message.errorStatus, errorMessage: message.errorClassificationMessage }));
}

export type OverflowRecovery = {
  contextWindow?: number;
  alreadyRetried?: boolean;
  signal?: AbortSignal;
  compact: () => Promise<boolean>;
  /** Continue from the committed SDK history. Do not submit the prompt or run its tools again. */
  resume: () => Promise<AgentMessage | undefined>;
};

/** Called once after the SDK has settled. A second overflow belongs to a new worker. */
export async function recoverOverflow(message: AgentMessage | undefined, recovery: OverflowRecovery) {
  const { contextWindow, signal } = recovery;
  signal?.throwIfAborted();
  if (!isOverflow(message, contextWindow)) return { message, handoff: false };
  if (recovery.alreadyRetried) return { message, handoff: true };
  const compacted = await recovery.compact();
  signal?.throwIfAborted();
  if (!compacted) return { message, handoff: true };
  const next = await recovery.resume();
  signal?.throwIfAborted();
  return { message: next, handoff: isOverflow(next, contextWindow) };
}
