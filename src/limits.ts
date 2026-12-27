import { setTimeout as sleep } from 'node:timers/promises';
import type { AssistantMessage } from '@oh-my-pi/pi-ai';
import { Flag, is, isUsageLimitOutcome, parseRateLimitReason } from '@oh-my-pi/pi-ai/error';
import type { Language } from './language.ts';

export type LimitKind = 'quota' | 'busy' | 'refused';

const quota = /usage.?limit|allowance|out of budget|billing|available balance|"code"\s*:\s*"?1308(?!\d)|not available on .* plan/i;
const throttled = /\b(?:429|529)\b|rate.?limit|too many requests|overloaded|throttl|\bbusy\b|at capacity|high demand|resource.?exhausted/i;
const transient = /\b(?:408|500|502|503|504|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)\b|fetch failed|connection (?:reset|closed)|timed? ?out|service unavailable/i;

// TurnRecovery's own "exhausted" would otherwise be read as a provider quota signal.
const retryEnvelope = /^Retry budget exhausted after \d+ (?:retry|retries): /;

/** OMP distinguishes long-lived quota exhaustion from concurrency and rolling-window quotas. */
function providerLimit(errorMessage: string): LimitKind | undefined {
  if (/client_attestation_denied/i.test(errorMessage)) return 'refused';
  const reason = parseRateLimitReason(errorMessage);
  if (reason === 'QUOTA_EXHAUSTED' || reason === 'INSUFFICIENT_G1_CREDITS_BALANCE') return 'quota';
  if (reason === 'CONCURRENT_LIMIT' || reason === 'RATE_LIMIT_EXCEEDED') return 'busy';
  if (quota.test(errorMessage)) return 'quota';
  if (throttled.test(errorMessage)) return 'busy';
}

/** A transport failure can justify fallback after SDK retries, but never a shared provider hold. */
export function limitKind(error: string | AssistantMessage): LimitKind | undefined {
  if (typeof error === 'string') {
    const cause = error.replace(retryEnvelope, '');
    return providerLimit(cause) ?? (transient.test(cause) ? 'busy' : undefined);
  }
  if (error.stopReason !== 'error' || error.errorInternal || error.errorFromAgentLoop) return;
  if (is(error.errorId, Flag.UsageLimit)) return 'quota';
  const cause = (error.errorClassificationMessage ?? error.errorMessage ?? '').replace(retryEnvelope, '');
  if (error.errorStatus === 402 && isUsageLimitOutcome(402, cause)) return 'quota';
  const kind = providerLimit(cause);
  if (kind) return kind;
  if (is(error.errorId, Flag.Transient) || is(error.errorId, Flag.Timeout) ||
      transient.test(cause) || (error.errorStatus !== undefined && [408, 429, 500, 502, 503, 504, 529].includes(error.errorStatus))) return 'busy';
}

export function isThrottled(errorMessage: string): boolean {
  return providerLimit(errorMessage.replace(retryEnvelope, '')) === 'busy';
}

/** Accept an OMP auto_retry_start event or the timing fields of an HTTP failure. */
export type RetryHint = {
  errorMessage?: string;
  delayMs?: number;
  retryAfterMs?: number;
  retryAfter?: string | null;
};

export function retryAfterMs(hint: RetryHint, now = Date.now()): number | undefined {
  const header = hint.retryAfter?.trim();
  let delay = 0;
  if (header && /^\d+(?:\.\d+)?$/.test(header)) delay = Number(header) * 1000;
  else if (header && /^[a-z]{3},/i.test(header)) delay = Date.parse(header) - now;
  const text = hint.errorMessage ?? '';
  const ms = /retry-after-ms\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(text);
  const retry = /(?:retry-after\s*[:=]\s*|(?:retry|try again) (?:in|after) )(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?)?\b/i.exec(text);
  const unit = retry?.[2]?.toLowerCase();
  const scale = unit === 'ms' || unit?.startsWith('millisecond') ? 1 : unit?.startsWith('m') ? 60_000 : 1000;
  let longest = 0;
  for (const value of [delay, hint.delayMs, hint.retryAfterMs, Number(ms?.[1]), Number(retry?.[1]) * scale]) {
    if (value !== undefined && Number.isFinite(value) && value > longest) longest = value;
  }
  return longest > 0 ? Math.ceil(longest) : undefined;
}

type Choose = (models: string[]) => string;
export type LimitDecision = { next?: string; kind?: LimitKind; reason: string };
export const limitReasons = {
  quota: { tr: 'Modelin kullanım kotası doldu.', en: 'The model’s usage quota has been reached.' },
  refused: { tr: 'Sağlayıcı bu modeli kabul etmedi.', en: 'The provider rejected this model.' },
  busy: { tr: 'Sağlayıcı meşgul veya erişilemiyor.', en: 'The provider is busy or unavailable.' },
  error: { tr: 'İşçi hatayla karşılaştı. Ayrıntılar yerel ajan geçmişinde.', en: 'Worker error. See the local agent history for details.' },
} as const satisfies Record<LimitKind | 'error', Record<Language, string>>;

/** One instance per swarm. Only OMP retries a request on the same model. */
export class Limits {
  private readonly pauses = new Map<string, { until: number; next: number; spacing: number }>();
  private readonly spent = new Map<string, { until: number; kind: LimitKind }>();

  constructor(private readonly now: () => number = Date.now) {}

  observeRetry(provider: string, event: RetryHint): void {
    if (!isThrottled(event.errorMessage ?? '')) return;
    const ms = retryAfterMs(event, this.now());
    // OMP owns the retry at the deadline. The first sibling must take the following slot.
    if (ms) this.hold(provider, ms, true);
  }

  hold(provider: string, ms: number, sdkRetry = false): void {
    const until = this.now() + ms;
    if (!(ms > 0) || !Number.isFinite(until) || until <= (this.pauses.get(provider)?.until ?? 0)) return;
    const spacing = Math.min(1000, Math.ceil(ms / 2));
    this.pauses.set(provider, { until, next: sdkRetry ? until + spacing : until, spacing });
  }

  /** Reserve once per pause; a longer hold announced while asleep can move the slot later. */
  async wait(provider: string, since: number, signal: AbortSignal | undefined, onWait: (ms: number) => void): Promise<void> {
    let slot = since;
    for (;;) {
      signal?.throwIfAborted();
      const now = this.now();
      const pause = this.pauses.get(provider);
      if (pause && now < pause.until && slot <= pause.until) {
        slot = pause.next;
        pause.next += pause.spacing;
      }
      const ms = slot - now;
      if (ms <= 0) return;
      onWait(ms);
      await sleep(Math.min(ms, 2_147_483_647), undefined, { signal });
    }
  }

  exhaust(model: string, kind: LimitKind): void {
    const until = this.now() + (kind === 'busy' ? 5 : 30) * 60_000;
    if (until > (this.spent.get(model)?.until ?? 0)) this.spent.set(model, { until, kind });
  }

  exhausted(model: string): LimitKind | undefined {
    const entry = this.spent.get(model);
    return entry && entry.until > this.now() ? entry.kind : undefined;
  }

  isExhausted(model: string): boolean {
    return this.exhausted(model) !== undefined;
  }

  cooldown(model: string): { kind: LimitKind; until: number } | undefined {
    const entry = this.spent.get(model);
    return entry && entry.until > this.now() ? { kind: entry.kind, until: entry.until } : undefined;
  }

  fallback(current: string, models: readonly string[] | undefined, available: (id: string) => boolean, choose?: Choose): string | undefined {
    if (!models) return;
    const usable = (id: string) => id !== current && !this.isExhausted(id) && available(id);
    if (!choose) return models.find(usable);
    const options = models.filter(usable);
    if (options.length < 2) return options[0];
    const selected = choose(options);
    return options.includes(selected) ? selected : undefined;
  }

  /** After SDK retries settle, choose a worker-local fallback or return a safe pause reason. */
  recover(current: string, models: readonly string[] | undefined, available: (id: string) => boolean,
    error: string | AssistantMessage, choose?: Choose, language: Language = 'tr'): LimitDecision {
    const failure = limitKind(error);
    if (!failure) return { reason: limitReasons.error[language] };
    this.exhaust(current, failure);
    const kind = this.exhausted(current) ?? failure;
    return { kind, reason: limitReasons[kind][language], next: this.fallback(current, models, available, choose) };
  }
}
