import type { AgentMessage, CompactionResult } from '@oh-my-pi/pi-agent-core';
import type { AgentSession, AgentSessionEvent, SessionEntry, SessionManager } from '@oh-my-pi/pi-coding-agent';
import { compactionOf, isOverflow, type Compaction } from './context.ts';

/** OMP pairs unexecuted calls on failed/aborted messages with synthetic results containing the provider error. */
export function failedResult(message: AgentMessage): boolean {
  if (message.role !== 'toolResult') return false;
  const details = message.details as { __synthetic?: boolean; source?: string; executed?: boolean } | undefined;
  return details?.__synthetic === true && details.executed === false &&
    (details.source === 'assistant_stop_error' || details.source === 'assistant_stop_aborted');
}

type BranchSession = {
  agent: { replaceMessages(messages: AgentMessage[]): void };
  sessionManager: Pick<SessionManager, 'appendMessage'>;
};

/** Compaction rebuilds the agent from this branch. Seed both once, on a newly opened session. */
export function seedBranch(session: BranchSession, history: readonly AgentMessage[]): void {
  const messages: AgentMessage[] = [];
  for (const message of history) {
    if ('swarmPrivate' in message || failedResult(message)) continue;
    if (message.role === 'assistant') {
      if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    } else if (message.role !== 'user' && message.role !== 'toolResult' && message.role !== 'developer') continue;
    // Session maintenance may rewrite messages in place; never lend it the raw board journal.
    const local = structuredClone(message);
    session.sessionManager.appendMessage(local);
    messages.push(local);
  }
  if (messages.length) session.agent.replaceMessages(messages);
}

/** Persist only portable summaries. OMP owns encrypted replay in the current SDK branch;
 * a reopened or forked worker falls back to the last portable boundary and full raw tail. */
export function workerCompaction(
  history: readonly AgentMessage[], branch: readonly SessionEntry[],
  result: Pick<CompactionResult, 'firstKeptEntryId' | 'summary' | 'preserveData' | 'providerReplayThroughEntryId' | 'details'>,
): Compaction | undefined {
  const { firstKeptEntryId, summary, details } = result;
  // Manual shake and Spotlight report maintenance statistics, not a replacement summary.
  if (details && typeof details === 'object' && 'method' in details &&
      (details.method === 'spotlight' || details.method === 'shake')) return;
  const index = branch.findLastIndex(entry => entry.type === 'compaction');
  const latest = branch[index];
  const stored = latest?.type === 'compaction' && latest.firstKeptEntryId === firstKeptEntryId &&
    latest.summary === summary ? latest : undefined;
  if (result.preserveData?.openaiRemoteCompaction || stored?.preserveData?.openaiRemoteCompaction) return;
  const snapshot = result.providerReplayThroughEntryId ?? stored?.providerReplayThroughEntryId;
  let cut = stored ? index : branch.length;
  if (firstKeptEntryId || snapshot) {
    const boundary = branch.findIndex(entry => entry.id === (firstKeptEntryId || snapshot));
    if (boundary < 0 || boundary >= cut) return;
    // A blank first-kept ID covers the whole snapshot, not later work completed before commit.
    cut = firstKeptEntryId ? boundary : boundary + 1;
  }
  // Walk backwards so equal timestamps don't select a later result in the same tool batch.
  let from = history.length;
  for (let i = branch.length - 1; i >= cut; i--) {
    const entry = branch[i];
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'toolResult') continue;
    if (failedResult(message) || (message.role === 'assistant' && (message.stopReason === 'error' || message.stopReason === 'aborted'))) continue;
    do {
      if (--from < 0) return;
    } while ('swarmPrivate' in history[from]);
    const match = history[from];
    if (match.role !== message.role || match.timestamp !== message.timestamp) return;
  }
  return compactionOf(history, from, summary);
}

type ContinuationSession = {
  agent: { state: { messages: AgentMessage[] }; replaceMessages(messages: AgentMessage[]): void };
  sessionManager: Pick<SessionManager, 'getBranch' | 'branch' | 'resetLeaf'>;
};

/** Remove a failed batch before switching model or compacting, including the manager's active path.
 * Branching keeps the discarded attempt off-path for local usage accounting. */
export function continuation(session: ContinuationSession, contextWindow?: number): void {
  const { agent, sessionManager } = session;
  const messages = agent.state.messages;
  let end = messages.length;
  while (end && failedResult(messages[end - 1])) end--;
  const last = messages[end - 1];
  if (last?.role === 'assistant') {
    if (last.stopReason !== 'error' && !isOverflow(last, contextWindow)) throw new Error('Unsafe continuation');
    end--;
  }
  if (messages[end - 1]?.role === 'assistant') throw new Error('Incomplete tool batch');
  if (end !== messages.length) agent.replaceMessages(messages.slice(0, end));

  const branch = sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === 'compaction') break;
    if (entry.type !== 'message' || failedResult(entry.message)) continue;
    const message = entry.message;
    if (message.role === 'assistant' && (message.stopReason === 'error' || isOverflow(message, contextWindow))) {
      if (i === 0) sessionManager.resetLeaf();
      else sessionManager.branch(branch[i - 1].id);
    }
    break;
  }
}

type RecoverySession = Pick<AgentSession, 'abortCompaction' | 'autoCompactionEnabled' | 'setAutoCompactionEnabled'> & {
  model?: { contextWindow?: number | null };
};

/** One recovery per sequence of consecutive overflows, including those fully handled inside OMP. */
export class OverflowBudget {
  private pending = false;
  private overflow = false;
  private requested = false;
  private suspended?: RecoverySession;
  retried = false;
  blocked = false;

  reset(): void {
    this.suspended?.setAutoCompactionEnabled(true);
    this.suspended = undefined;
    this.pending = this.overflow = this.requested = this.retried = this.blocked = false;
  }

  observe(event: AgentSessionEvent, session: RecoverySession): void {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (isOverflow(event.message, session.model?.contextWindow ?? undefined)) {
        this.overflow = true;
        if (!this.retried) return;
        this.blocked = true;
        // This runs before OMP's end-of-turn maintenance. Never change persistent settings.
        if (session.autoCompactionEnabled) {
          this.suspended = session;
          session.setAutoCompactionEnabled(false);
        }
      } else if (!this.blocked) this.reset();
    } else if (event.type === 'auto_compaction_start') {
      this.pending = event.reason === 'overflow' || event.reason === 'incomplete';
      if (this.pending && this.retried) {
        this.blocked = true;
        session.abortCompaction();
      }
    } else if (event.type === 'auto_compaction_end') {
      if (this.pending && !event.aborted && event.willRetry) this.retried = true;
      this.pending = false;
    }
  }

  beforeRequest(): void {
    // Context promotion can schedule a continuation without auto_compaction_end.
    if (this.overflow) this.retried = true;
    if (!this.retried) return;
    if (this.blocked || this.requested) {
      this.blocked = true;
      throw new Error('Context overflow recovery exhausted');
    }
    this.requested = true;
  }
}
