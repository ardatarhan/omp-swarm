import { expect, test } from 'bun:test';
import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import type { AssistantMessage, ToolResultMessage } from '@oh-my-pi/pi-ai';
import { create, Flag } from '@oh-my-pi/pi-ai/error';
import { Limits, isThrottled, limitKind, retryAfterMs } from '../src/limits.ts';
import {
  anchorOf, checkpoint, checkpointAnchor, CheckpointReminder, compactionOf, contextTokens, isOverflow,
  recoverOverflow, summaryMessage, thin,
} from '../src/context.ts';

const quota = '{"error":{"code":"1308","message":"Usage limit reached for 5 hour"}}';
const throttle = '429 rate limit exceeded';

test('distinguishes transient errors, provider throttles, quota and malformed requests', () => {
  for (const message of [throttle, '529 overloaded', 'RESOURCE_EXHAUSTED', 'Too many requests']) {
    expect(limitKind(message)).toBe('busy');
    expect(isThrottled(message)).toBe(true);
  }
  for (const message of ['fetch failed', '503 service unavailable', 'ECONNRESET']) {
    expect(limitKind(message)).toBe('busy');
    expect(isThrottled(message)).toBe(false);
  }
  for (const message of [quota, 'insufficient_quota', '429 quota exceeded', 'out of budget']) {
    expect(limitKind(message)).toBe('quota');
  }
  expect(limitKind('client_attestation_denied')).toBe('refused');
  for (const message of ['400 invalid tool schema', '401 invalid x-api-key', 'invalid value 14290']) {
    expect(limitKind(message)).toBeUndefined();
  }
});

test('an exhausted OMP retry budget is not an exhausted model quota', () => {
  let time = 0;
  const limits = new Limits(() => time);
  const network = 'Retry budget exhausted after 2 retries: fetch failed';
  const decision = limits.recover('a/one', ['b/two'], () => true, network);
  expect(decision.kind).toBe('busy');
  expect(decision.next).toBe('b/two');
  expect(isThrottled(network)).toBe(false);
  time = 5 * 60_000;
  expect(limits.exhausted('a/one')).toBeUndefined();
  expect(isThrottled('Retry budget exhausted after 1 retry: 429')).toBe(true);
  expect(limitKind('Retry budget exhausted after 1 retry: 400 bad schema')).toBeUndefined();
  expect(limitKind('Retry budget exhausted after 2 retries: quota exhausted')).toBe('quota');
});

test('account credit walls switch models; concurrent request quotas only throttle', () => {
  const credit = 'Your credit balance is too low to access the Anthropic API.';
  const concurrent = 'Online prediction concurrent requests quota exceeded';
  expect(limitKind(credit)).toBe('quota');
  expect(isThrottled(credit)).toBe(false);
  expect(limitKind(concurrent)).toBe('busy');
  expect(isThrottled(concurrent)).toBe(true);
});

test('R4: a late busy response cannot shorten a quota; cooldowns are model-specific', () => {
  let time = 0;
  const limits = new Limits(() => time);
  limits.exhaust('a/m', 'quota');
  limits.exhaust('b/n', 'refused');
  limits.exhaust('a/n', 'busy');
  time = 60_000;
  limits.exhaust('a/m', 'busy');
  expect(limits.exhausted('b/m')).toBeUndefined();
  time = 5 * 60_000;
  expect(limits.isExhausted('a/n')).toBe(false);
  expect(limits.exhausted('a/m')).toBe('quota');
  expect(limits.exhausted('b/n')).toBe('refused');
  time = 30 * 60_000;
  expect(limits.exhausted('a/m')).toBeUndefined();
  expect(limits.exhausted('b/n')).toBeUndefined();
});

test('honors OMP retry hints, SDK delays and HTTP Retry-After in seconds or absolute time', () => {
  expect(retryAfterMs({ errorMessage: `${throttle} retry-after-ms=1250`, delayMs: 100 })).toBe(1250);
  expect(retryAfterMs({ errorMessage: 'retry in 2.5s' })).toBe(2500);
  expect(retryAfterMs({ errorMessage: 'try again in 250ms' })).toBe(250);
  expect(retryAfterMs({ errorMessage: 'retry after 2 minutes' })).toBe(120_000);
  expect(retryAfterMs({ retryAfter: '3' })).toBe(3000);
  expect(retryAfterMs({ retryAfter: 'Thu, 01 Jan 1970 00:00:10 GMT' }, 8200)).toBe(1800);
  expect(retryAfterMs({ retryAfterMs: 30, delayMs: 50 })).toBe(50);
  expect(retryAfterMs({ retryAfter: '-1' })).toBeUndefined();
  expect(retryAfterMs({ errorMessage: 'status 429', retryAfter: 'invalid' })).toBeUndefined();
});

test('staggered slots survive shorter holds, respect per-worker deadlines, and abort independently', async () => {
  const limits = new Limits(() => 1000);
  const delays: number[] = [];
  const reserve = async (since: number) => {
    const stop = new AbortController();
    const waiting = limits.wait('a', since, stop.signal, ms => delays.push(ms));
    stop.abort();
    await expect(waiting).rejects.toThrow();
  };
  limits.observeRetry('a', { errorMessage: throttle, delayMs: 400 });
  limits.observeRetry('b', { errorMessage: 'fetch failed', delayMs: 400 });
  await limits.wait('b', 0, undefined, ms => delays.push(ms));
  await reserve(0);
  limits.hold('a', 100);
  await reserve(1400);
  await reserve(2200);
  // The SDK has already scheduled its own request at +400ms.
  expect(delays).toEqual([600, 800, 1200]);
  limits.hold('a', 1000); // No SDK retry owns the first slot of a direct hold.
  await reserve(0);
  expect(delays.at(-1)).toBe(1000);
  await expect(limits.wait('b', 0, AbortSignal.abort(), () => {})).rejects.toThrow();
});

test('only the failing worker can switch, in configured order among available, unspent choices', () => {
  const limits = new Limits();
  const choices = ['a/one', 'b/missing', 'b/blocked', 'c/two', 'd/three'];
  const available = (id: string) => id !== 'b/missing';
  limits.exhaust('b/blocked', 'busy');
  const first = limits.recover('a/one', choices, available, quota);
  expect(first.next).toBe('c/two');
  expect(first.kind).toBe('quota');
  expect(JSON.stringify(first)).not.toContain('1308');
  expect(limits.fallback('a/one', choices, available, ids => ids.at(-1)!)).toBe('d/three');
  expect(limits.fallback('c/two', choices, available)).toBe('d/three');
  expect(limits.recover('c/two', choices, available, throttle).next).toBe('d/three');
  const paused = limits.recover('d/three', choices, available, 'client_attestation_denied private-42');
  expect(paused.next).toBeUndefined();
  expect(paused.kind).toBe('refused');
  expect(JSON.stringify(paused)).not.toContain('private-42');
  expect(limits.recover('x/explicit', undefined, available, quota).next).toBeUndefined();
  expect(limits.recover('x/invalid', ['z/ok'], available, '400 bad schema').next).toBeUndefined();
  expect(limits.isExhausted('x/invalid')).toBe(false);
  expect(limits.fallback('a/one', ['c/ok', 'd/ok'], available, () => 'unauthorized')).toBeUndefined();
});

function assistant(id: string, name = 'read', tokens = 0): AssistantMessage {
  return {
    role: 'assistant', api: 'openai-completions', provider: 'mock', model: 'one', timestamp: 0,
    stopReason: 'toolUse', content: [
      { type: 'thinking', thinking: 'reasoning' },
      { type: 'toolCall', id, name, arguments: { path: 'a' } },
    ],
    usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
function result(id: string, text: string): ToolResultMessage {
  return { role: 'toolResult', toolCallId: id, toolName: 'read', timestamp: 0, isError: false,
    content: [{ type: 'text', text }] };
}
function saved(id: string, summary = 'first stage'): ToolResultMessage {
  return { ...result(id, ''), toolName: 'checkpoint', ...checkpoint([], { name: 'one', summary }) };
}

test('only successful checkpoint and board tools save anchors, including across reload and replacement', () => {
  const post = { ...saved('1'), toolName: 'post_to_board' };
  expect(anchorOf(post)).toEqual({ name: 'one', summary: 'first stage' });
  expect(anchorOf({ ...post, isError: true })).toBeUndefined();
  expect(anchorOf({ ...post, toolName: 'read' })).toBeUndefined();
  expect(anchorOf({ ...post, details: { anchor: { name: 42 } } })).toBeUndefined();
  const history: AgentMessage[] = JSON.parse(JSON.stringify([post, saved('2', 'new value')]));
  expect(checkpoint(history, {}).content[0].text).toContain('- one');
  expect(checkpoint(history, { name: 'one' }).content[0].text).toBe('new value');
  expect(() => checkpoint(history, { name: 'missing' })).toThrow();
  expect(() => checkpoint(history, { summary: 'missing name' })).toThrow();
});

test('checkpoint names never end with a split surrogate; oversized summaries fail instead of truncating', () => {
  expect(checkpointAnchor({ name: '  stage  ', summary: '  stage summary  ' })).toEqual({ name: 'stage', summary: 'stage summary' });
  expect(checkpointAnchor({ name: 'read existing' })).toBeUndefined();
  const name = 'n'.repeat(79) + '\u{10400}tail';
  const summary = 's'.repeat(24_000);
  const record = { ...result('1', ''), toolName: 'checkpoint', ...checkpoint([], { name, summary }) };
  expect(anchorOf(record)?.name).toBe('n'.repeat(79));
  expect(checkpoint([record], { name }).content[0].text).toBe(summary);
  expect(() => checkpoint([], { name, summary: summary + '!' })).toThrow();
});

test('only provider context loses earlier large results and reasoning; tool arguments and raw history survive', () => {
  const write = assistant('a', 'write');
  const body = 'w'.repeat(3000);
  write.content.push({ type: 'toolCall', name: 'write', id: 'b', arguments: { body } });
  const old = result('a', 'a'.repeat(79) + '\u{10400}' + 'x'.repeat(20_000));
  old.content.push({ type: 'image', data: 'OLD_IMAGE', mimeType: 'image/png' });
  const history = [write, old, result('b', 'short'), assistant('c', 'checkpoint'), saved('c'), assistant('d'), result('d', 'new'.repeat(8000))];
  const raw = structuredClone(history);
  const visible = thin(history);
  expect(history).toEqual(raw);
  expect(visible[0]).toEqual({ ...write, content: write.content.slice(1) });
  expect(JSON.stringify(visible[1])).not.toContain('OLD_IMAGE');
  expect(JSON.stringify(visible[1])).not.toContain('x'.repeat(500));
  expect(JSON.stringify(visible[1])).toContain('a'.repeat(79) + '…');
  expect(visible.slice(2)).toEqual(raw.slice(2));
  expect(thin(visible)).toEqual(visible);
  expect(thin(JSON.parse(JSON.stringify(history)))).toEqual(visible);
});

test('small results accumulate to 20K; same-batch results and failed checkpoints stay intact', () => {
  const first = [assistant('a'), result('a', 'x'.repeat(19_799)), assistant('b', 'checkpoint'), saved('b')];
  expect(thin(first)).toEqual(first);
  const batch = assistant('d', 'checkpoint');
  batch.content.push({ type: 'toolCall', name: 'read', id: 'e', arguments: {} });
  const before = [...first, assistant('c'), result('c', 'x'.repeat(201)), batch, result('e', 'y'.repeat(24_000))];
  const failed = [...before, { ...saved('d'), isError: true }];
  expect(thin(failed)).toEqual(failed);
  const visible = thin([...before, saved('d')]);
  expect(JSON.stringify(visible[1])).not.toContain('x'.repeat(500));
  expect(visible[7]).toEqual(before[7]);
  expect(JSON.stringify(visible[5])).not.toContain('x'.repeat(201));
});

test('usage already counts cached tokens, excludes failed turns and drops immediately when a checkpoint clears output', () => {
  const call = assistant('b', 'checkpoint', 21_000);
  const history = [assistant('a', 'read', 1000), result('a', 'x'.repeat(80_000)), call];
  expect(contextTokens(history)).toBe(21_000);
  expect(contextTokens([...history, saved('b')])).toBeLessThan(2500);
  call.usage.contextTokens = 44_000;
  expect(contextTokens(history)).toBe(44_000);
  delete call.usage.contextTokens;
  call.usage.orchestration = { input: 100, output: 300, cacheRead: 600 };
  expect(contextTokens(history)).toBe(20_000);
  const last = assistant('c', 'read', 99_000);
  last.stopReason = 'error';
  last.content = [];
  expect(contextTokens([...history, last])).toBeLessThan(45_000);
  const latest = assistant('d', 'read', 1000);
  latest.usage.totalTokens = 0;
  latest.usage.cacheRead = 3200;
  expect(contextTokens([...history, saved('b'), latest])).toBe(4200);
});

test('a summary covers only the requested prefix and invalidates all older usage, not the original transcript', () => {
  const history = [assistant('a'), result('a', 'older data'), assistant('b', 'read', 96_000), result('b', 'kept data')];
  const raw = structuredClone(history);
  expect(compactionOf(history, 2, '  ')).toBeUndefined();
  expect(compactionOf(history, 3, 'orphan')).toBeUndefined();
  const summary = compactionOf(history, 2, 'prior result', 10)!;
  expect(summary).toEqual({ from: 2, at: 4, summary: 'prior result', time: 10 });
  const visible = [summaryMessage(summary), ...history.slice(summary.from)];
  expect(JSON.stringify(visible)).toContain('prior result');
  expect(JSON.stringify(visible)).toContain('kept data');
  expect(JSON.stringify(visible)).not.toContain('older data');
  expect(contextTokens(history, summary)).toBeLessThan(1000);
  expect(contextTokens([...history, assistant('c', 'read', 3000)], summary)).toBe(3000);
  expect(history).toEqual(raw);
});

test('remind once per 40K growth, rebasing after a checkpoint or compaction', () => {
  const reminders = new CheckpointReminder();
  expect(reminders.check(20_000)).toBeUndefined();
  expect(reminders.check(59_999)).toBeUndefined();
  expect(reminders.check(60_000)).toContain('checkpoint');
  expect(reminders.check(60_001)).toBeUndefined();
  expect(reminders.check(100_000)).toContain('checkpoint');
  reminders.reset();
  expect(reminders.check(145_000)).toBeUndefined();
  expect(reminders.check(5000)).toBeUndefined();
  expect(reminders.check(45_000)).toContain('checkpoint');
});

const overflow: AssistantMessage = { ...assistant('error'), stopReason: 'error', content: [],
  errorMessage: 'prompt is too long: 210000 tokens > 200000 maximum' };
const success: AssistantMessage = { ...assistant('done'), stopReason: 'stop', content: [{ type: 'text', text: 'done' }] };

test('two consecutive overflows mean two requests, one forced compaction and a handoff', async () => {
  const actions: string[] = [];
  async function request() { actions.push('request'); return overflow; }
  const outcome = await recoverOverflow(await request(), {
    compact: async () => { actions.push('compact'); return true; }, resume: request,
  });
  expect(outcome.handoff).toBe(true);
  expect(actions).toEqual(['request', 'compact', 'request']);
});

test('SDK retry, a failed compaction or cancellation prevents another provider request', async () => {
  const actions: string[] = [];
  const recovery = {
    compact: async () => { actions.push('compact'); return false; },
    resume: async () => { actions.push('resume'); return success; },
  };
  expect((await recoverOverflow(overflow, { ...recovery, alreadyRetried: true })).handoff).toBe(true);
  expect((await recoverOverflow(success, recovery)).handoff).toBe(false);
  expect((await recoverOverflow(overflow, recovery)).handoff).toBe(true);
  const stop = new AbortController();
  await expect(recoverOverflow(overflow, { ...recovery, signal: stop.signal,
    compact: async () => { stop.abort(); return true; },
  })).rejects.toThrow();
  expect(actions).toEqual(['compact']);
});

test('resume only the interrupted request; output limits and tool calls are not context overflow', async () => {
  const cut: AssistantMessage = { ...assistant('cut', 'read', 99_000), stopReason: 'length', content: [] };
  expect(isOverflow(cut, 100_000)).toBe(true);
  expect(isOverflow(cut, 200_000)).toBe(false);
  expect(isOverflow({ ...cut, content: assistant('tool').content }, 100_000)).toBe(false);
  expect(isOverflow({ ...overflow, errorMessage: '400 invalid', errorRequiresCompaction: true })).toBe(true);
  expect(isOverflow({ ...overflow, errorMessage: 'Your input exceeds the context window' })).toBe(true);
  expect(isOverflow({ ...overflow, errorMessage: 'opaque', errorId: create(Flag.ContextOverflow) })).toBe(true);
  expect(isOverflow({ ...overflow, errorMessage: 'opaque', errorClassificationMessage: 'context_length_exceeded' })).toBe(true);
  expect(isOverflow({ ...overflow, errorMessage: throttle })).toBe(false);
  const outcome = await recoverOverflow(cut, {
    contextWindow: 100_000, compact: async () => true, resume: async () => success,
  });
  expect(outcome).toEqual({ message: success, handoff: false });
});
