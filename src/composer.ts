import type { AutocompleteProviderFactory as FactoryType } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/types';
import {
  applyMentionToken, inPlaceMemberMention, isMemberMentionRow,
  memberNameItems, memberOnlySnapshot, mergeMemberMentions,
} from './commands.ts';

/** The host provider passed into every extension factory; not exported directly by the host. */
type AutocompleteProvider = Parameters<FactoryType>[0];

/** The shape of the host's unified mention snapshot, as produced by prompt-actions. */
type MentionSnapshot = {
  items: readonly MentionItem[];
  prefix: string;
  hasAsyncPending: boolean;
  query: {
    trigger: '@' | '^' | '#';
    prefix: string;
    query: string;
    rawBody: string;
    syntaxLock?: string;
    subKind?: string;
    quoted?: boolean;
    fileLineSuffix?: string;
    modelSuffix?: unknown;
  };
  mention: {
    lockedScope?: string;
    scopes: readonly { id: string; label: string; icon: string; count?: number }[];
    scope?: string;
    typed: string;
    columns: readonly unknown[];
    pickerItems: readonly unknown[];
    order: readonly unknown[];
    loading: boolean;
    query: string;
    prefix: string;
    trigger: '@' | '^' | '#';
  };
};

type MentionItem = { value: string; label?: string; icon?: string; insertText?: string };

/** Mention methods exist at runtime (`src/autocomplete/prompt-actions.ts`) but are missing
 *  from the published `AutocompleteProvider` typings, so they are declared structurally. */
type MentionMethods = {
  warmMentions?(): void;
  trySyncMentionCompletion?(lines: string[], cursorLine: number, cursorCol: number, lock?: string): MentionSnapshot | null;
  getMentionSuggestions?(lines: string[], cursorLine: number, cursorCol: number, signal?: AbortSignal, onPartial?: (snapshot: MentionSnapshot) => void, lock?: string): Promise<MentionSnapshot | null>;
  applyMentionCompletion?(lines: string[], cursorLine: number, cursorCol: number, item: MentionItem, prefix: string, effortOverride?: unknown): { lines: string[]; cursorLine: number; cursorCol: number };
};

type PlainSuggestions = { items: { value: string; label: string; icon?: string }[]; prefix: string };

/**
 * Stack member-name completion on the host provider: every optional host method is delegated
 * (bound to `base`), and member rows join the host's unified mention palette and plain
 * suggestion lists without touching host rows or their order. With no live team — or when the
 * caret is not in a first-line `@token` — the wrapped provider behaves identically to `base`.
 */
export type WrappedProvider = AutocompleteProvider & {
  warmMentions?(): void;
  trySyncMentionCompletion?(lines: string[], cursorLine: number, cursorCol: number, lock?: string): unknown;
  getMentionSuggestions?(lines: string[], cursorLine: number, cursorCol: number, signal?: AbortSignal, onPartial?: (snapshot: unknown) => void, lock?: string): Promise<unknown>;
  applyMentionCompletion?(lines: string[], cursorLine: number, cursorCol: number, item: unknown, prefix: string, effortOverride?: unknown): { lines: string[]; cursorLine: number; cursorCol: number };
};

export function wrapAutocompleteProvider(base: AutocompleteProvider, getNames: () => readonly string[] | undefined): WrappedProvider {
  type WithMention = AutocompleteProvider & MentionMethods;
  const host = base as WithMention;
  const tokenAt = (lines: readonly string[], line: number, col: number): string | undefined => {
    if (!getNames()?.length) return undefined;
    return inPlaceMemberMention(lines, line, col);
  };
  // The host returned no snapshot (e.g. no file matches this token): members can still be
  // the only candidates, so build a member-only snapshot rather than dropping the popup.
  const merge = (snapshot: MentionSnapshot | null, token: string): MentionSnapshot | null =>
    mergeMemberMentions(snapshot ?? memberOnlySnapshot(getNames() ?? [], token), getNames() ?? [], token);
  const syncMention = host.trySyncMentionCompletion && ((lines: string[], line: number, col: number, lock?: string) => {
    const token = tokenAt(lines, line, col);
    if (token === undefined || (lock && lock !== 'chat')) return host.trySyncMentionCompletion!(lines, line, col, lock);
    return merge(host.trySyncMentionCompletion!(lines, line, col, lock), token);
  });
  const asyncMention = host.getMentionSuggestions && ((lines: string[], line: number, col: number, signal?: AbortSignal, onPartial?: (snapshot: MentionSnapshot) => void, lock?: string) => {
    const token = tokenAt(lines, line, col);
    if (token === undefined || (lock && lock !== 'chat')) return host.getMentionSuggestions!(lines, line, col, signal, onPartial, lock);
    return host.getMentionSuggestions!(lines, line, col, signal, onPartial && (partial => onPartial(merge(partial, token) ?? partial)), lock)
      .then(final => merge(final, token));
  });
  const applyMention = host.applyMentionCompletion && ((lines: string[], line: number, col: number, item: MentionItem, prefix: string, effort?: unknown) =>
    isMemberMentionRow(item)
      ? applyMentionToken(lines, line, col, prefix, `@${item.value}`)
      : host.applyMentionCompletion!(lines, line, col, item, prefix, effort));
  return {
    // Delegate every optional host method; a method missing on `base` stays absent here.
    ...(host.getInlineHint && { getInlineHint: host.getInlineHint.bind(host) }),
    ...(host.warmMentions && { warmMentions: host.warmMentions.bind(host) }),
    ...(host.trySyncSlashCompletion && { trySyncSlashCompletion: host.trySyncSlashCompletion.bind(host) }),
    ...(host.trySyncMidPromptSlashCompletion && { trySyncMidPromptSlashCompletion: host.trySyncMidPromptSlashCompletion.bind(host) }),
    ...(host.trySyncModelMentionCompletion && { trySyncModelMentionCompletion: host.trySyncModelMentionCompletion.bind(host) }),
    ...(host.trySyncInlineReplace && { trySyncInlineReplace: host.trySyncInlineReplace.bind(host) }),
    ...(host.getForceFileSuggestions && { getForceFileSuggestions: host.getForceFileSuggestions.bind(host) }),
    ...(host.shouldTriggerFileCompletion && { shouldTriggerFileCompletion: host.shouldTriggerFileCompletion.bind(host) }),
    ...(syncMention && { trySyncMentionCompletion: syncMention }),
    ...(asyncMention && { getMentionSuggestions: asyncMention }),
    ...(applyMention && { applyMentionCompletion: applyMention }),
    getSuggestions(
      lines: string[],
      cursorLine: number,
      cursorCol: number,
      signal: AbortSignal | undefined,
      onPartial: ((suggestions: PlainSuggestions) => void) | undefined,
    ) {
      const names = getNames();
      const token = tokenAt(lines, cursorLine, cursorCol);
      if (!names?.length || token === undefined) return base.getSuggestions(lines, cursorLine, cursorCol, signal, onPartial);
      const enrich = (snapshot: PlainSuggestions | null): PlainSuggestions | null => {
        // Unified palette results already carry member rows through the mention path.
        if (snapshot && 'mention' in snapshot && snapshot.mention) return snapshot;
        const rows = memberNameItems(token, names)
          .filter(row => !snapshot?.items.some(item => item.value === row.value));
        return rows.length
          ? { items: [...snapshot?.items ?? [], ...rows], prefix: snapshot?.prefix ?? `@${token}` }
          : snapshot;
      };
      return Promise.resolve(
        base.getSuggestions(lines, cursorLine, cursorCol, signal, onPartial && (partial => onPartial(enrich(partial) ?? partial))),
      ).then(enrich);
    },
    applyCompletion(
      lines: string[],
      cursorLine: number,
      cursorCol: number,
      item: Parameters<AutocompleteProvider['applyCompletion']>[3],
      prefix: string,
    ) {
      // Only a member row under an in-place first-line `@token` is ours; replace just the
      // token before the caret so text after it (and after the caret) survives.
      if (
        cursorLine === 0 &&
        item.icon === '@' &&
        inPlaceMemberMention(lines, 0, cursorCol) !== undefined &&
        getNames()?.includes(item.value)
      ) {
        return applyMentionToken(lines, 0, cursorCol, prefix, `@${item.value}`);
      }
      return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },
  };
}
