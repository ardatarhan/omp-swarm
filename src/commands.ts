import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { languageModes } from './language.ts';
import { observer } from './board.ts';

/** A member as far as addressing is concerned. */
export type MemberRef = { name: string; state: string };

/** Why an `@name` addressee was or was not recognized as a deliverable member. */
export type Addressee =
  | { kind: 'member' }
  | { kind: 'retired' }
  | { kind: 'typo'; suggestion: string }
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'unknown' };

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = up;
    }
  }
  return row[b.length];
}

/** A one-keystroke slip for short names, two for medium, three only for long ones. */
const typoLimit = (length: number) => (length <= 4 ? 1 : length <= 8 ? 2 : 3);

/** Members that can receive a private turn right now: current workers, never observers or the coordinator. */
export function liveRecipients(members: Iterable<MemberRef>): string[] {
  const names: string[] = [];
  for (const member of members)
    if (receivable(member)) names.push(member.name);
  return names;
}

function receivable(member: MemberRef): boolean {
  return !observer(member.name) && member.name !== 'coordinator' && (member.state === 'working' || member.state === 'waiting');
}

/**
 * Classify a leading `@name`. Observers, the coordinator and paused members stay in the
 * existing delivery path, so they count as members here; only killed members and near-miss
 * names are blocked. The roster is materialized once, so one-shot iterators are fine.
 */
export function addresseeStatus(name: string, members: Iterable<MemberRef>): Addressee {
  const roster = [...members];
  let retired = false;
  for (const member of roster) {
    if (observer(member.name) || member.state !== 'killed') {
      if (member.name === name) return { kind: 'member' };
    } else if (member.name === name) retired = true;
  }
  if (retired) return { kind: 'retired' };
  const close = roster
    .filter(member => receivable(member) && member.name !== name)
    .map(member => ({ candidate: member.name, distance: editDistance(name, member.name) }))
    .filter(({ distance }) => distance <= typoLimit(name.length))
    .sort((a, b) => a.distance - b.distance || a.candidate.localeCompare(b.candidate));
  if (!close.length) return { kind: 'unknown' };
  if (close.length === 1 || close[0].distance < close[1].distance)
    return { kind: 'typo', suggestion: close[0].candidate };
  return { kind: 'ambiguous', candidates: [...new Set(close.map(({ candidate }) => candidate))] };
}

/**
 * Full send-time verdict: an existing file or folder with this name is a path, not a
 * member slip, so it passes through like any other unknown name.
 */
export function addresseeVerdict(name: string, members: Iterable<MemberRef>, cwd: string): Addressee {
  if (existsSync(join(cwd, name))) return { kind: 'unknown' };
  return addresseeStatus(name, members);
}

/** The leading `@name` token when the first line is exactly one, else undefined. */
export function memberToken(line: string): string | undefined {
  return /^@([\w-]*)$/.exec(line)?.[1];
}

/** Prefix-filtered live member rows for the composer popup. */
export function memberNameItems(token: string, names: readonly string[]): { value: string; label: string; icon: string }[] {
  const lower = token.toLowerCase();
  return names.filter(name => name.toLowerCase().startsWith(lower)).map(name => ({ value: name, label: `@${name}`, icon: '@' }));
}

/** Replace the leading token line with the picked member, leaving room for the message body. */
export function applyMemberName(value: string) {
  const line = `@${value} `;
  return { line, cursorCol: line.length };
}

/**
 * Structural shape of one member row inside the host's unified mention palette. The host's
 * `MentionItem` type is not exported through the package's exports map, so rows are cast at
 * the single call boundary in index.ts; every field mirrors the host interface.
 */
export interface MemberMentionRow {
  value: string;
  label: string;
  insertText: string;
  appendSpace: true;
  category: 'chat';
  tier: number;
  pickerItem: { id: string; label: string };
}

const ownMentionRows = new WeakSet<object>();

/** Complete host-shaped unified mention snapshot used when the host returned none. */
export interface MemberOnlyMentionSnapshot {
  items: MemberMentionRow[];
  prefix: string;
  hasAsyncPending: boolean;
  query: {
    trigger: '@';
    prefix: string;
    query: string;
    rawBody: string;
  };
  mention: {
    scopes: readonly { id: string; label: string; icon: string; count?: number }[];
    typed: string;
    columns: readonly unknown[];
    pickerItems: MemberMentionRow['pickerItem'][];
    order: string[];
    loading: boolean;
    query: string;
    prefix: string;
    trigger: '@';
  };
}

/** One live member as a unified-mention row in the host's people scope. */
export function memberMentionRow(name: string): MemberMentionRow {
  const row: MemberMentionRow = {
    value: name,
    label: `@${name}`,
    insertText: `@${name}`,
    appendSpace: true,
    category: 'chat',
    tier: 0,
    pickerItem: { id: `omp-swarm:${name}`, label: `@${name}` },
  };
  ownMentionRows.add(row);
  return row;
}

/** True for rows this extension produced, as opposed to host palette rows. */
export function isMemberMentionRow(item: unknown): boolean {
  return typeof item === 'object' && item !== null && ownMentionRows.has(item);
}

/**
 * Members join only when the caret sits in a first-line `@token`: the token between the
 * trigger and the caret must be exactly the mention being completed. Model (`^`), secret
 * (`#`) and mid-text mentions never gain member rows. Returns undefined when out of place.
 */
export function inPlaceMemberMention(lines: readonly string[], cursorLine: number, cursorCol: number): string | undefined {
  if (cursorLine !== 0) return;
  const line = lines[0] ?? '';
  if (cursorCol > line.length) return;
  return memberToken(line.slice(0, cursorCol));
}

/**
 * Append member rows to a unified mention snapshot: host rows, their order and the selection
 * stay untouched; members are added after them in both the item list and the palette view.
 * `token` is the in-place `@ön` from `inPlaceMemberMention`; empty token means bare `@`.
 */
export function mergeMemberMentions<S extends {
  items: readonly unknown[];
  prefix: string;
  hasAsyncPending: boolean;
  query: { trigger: '@' | '^' | '#'; prefix: string; query: string; rawBody: string };
  mention: {
    scopes: readonly { id: string; label: string; icon: string; count?: number }[];
    typed: string;
    columns: readonly unknown[];
    pickerItems: readonly unknown[];
    order: readonly unknown[];
    loading: boolean;
    query: string;
    prefix: string;
    trigger: '@' | '^' | '#';
  };
}>(snapshot: S | null, names: readonly string[], token?: string): S | null {
  if (!snapshot || token === undefined) return snapshot;
  const typed = token.toLowerCase();
  const fresh = names
    .filter(name => name.toLowerCase().startsWith(typed))
    .map(memberMentionRow)
    .filter(row => !snapshot.items.some(item => (item as { value?: string }).value === row.value));
  if (!fresh.length) return snapshot;
  return {
    ...snapshot,
    items: [...snapshot.items, ...fresh],
    mention: {
      ...snapshot.mention,
      pickerItems: [...snapshot.mention.pickerItems, ...fresh.map(row => row.pickerItem)],
      order: [...snapshot.mention.order, ...fresh.map(row => row.pickerItem.id)],
    },
  } as S;
}

/** Build a complete valid unified snapshot for member-only rows when the host returned none. */
export function memberOnlySnapshot(names: readonly string[], token: string): MemberOnlyMentionSnapshot | null {
  const fresh = names
    .filter(name => name.toLowerCase().startsWith(token.toLowerCase()))
    .map(memberMentionRow);
  if (!fresh.length) return null;
  const prefix = `@${token}`;
  return {
    items: fresh,
    prefix,
    hasAsyncPending: false,
    query: {
      trigger: '@',
      prefix,
      query: token,
      rawBody: token,
    },
    mention: {
      scopes: [],
      typed: token,
      columns: [],
      pickerItems: fresh.map(row => row.pickerItem),
      order: fresh.map(row => row.pickerItem.id),
      loading: false,
      query: token,
      prefix,
      trigger: '@',
    },
  };
}

/** Engine-shaped replacement of the `@token` before the caret with the given insert text. */
export function applyMentionToken(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  prefix: string,
  insertText: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
  const current = lines[cursorLine] ?? '';
  const prefixStart = Math.max(0, cursorCol - prefix.length);
  const replacement = `${insertText} `;
  const next = [...lines];
  next[cursorLine] = `${current.slice(0, prefixStart)}${replacement}${current.slice(cursorCol)}`;
  return { lines: next, cursorLine, cursorCol: prefixStart + replacement.length };
}

const actions = ['board', 'agents', 'diff', 'resume', 'export', 'doctor', 'web', 'web stop', 'stop'] as const;
const choices = [
  ...actions, 'export md', 'export json', 'config', 'config edit', 'config reset',
  ...languageModes.map(mode => `lang ${mode}`),
];
export type ResumeRequest = { action: 'resume'; name: string | undefined };
export type DiffRequest = { action: 'diff'; name: string | undefined };
export type DoctorRequest = { action: 'doctor' };
export type ExportRequest = { action: 'export'; format: 'md' | 'json'; invalid?: string };
export type StartRequest = { action: 'start'; goal: string; preset?: string; invalid?: string };
type GeneralAction = Exclude<typeof actions[number], 'resume' | 'diff' | 'export' | 'doctor'>;
type Request =
  | { action: GeneralAction | 'prompt' }
  | StartRequest
  | ResumeRequest
  | DiffRequest
  | DoctorRequest
  | ExportRequest
  | { action: 'lang' | 'config'; value: string };

export function parse(input: string): Request {
  const goal = input.trim();
  if (!goal) return { action: 'prompt' };
  const command = goal.replace(/\s+/g, ' ');
  if (/^doctor$/i.test(command)) return { action: 'doctor' };
  const exp = /^export(?:\s+(\S+))?$/i.exec(command);
  if (exp) {
    const arg = exp[1];
    if (!arg) return { action: 'export', format: 'md' };
    const lower = arg.toLowerCase();
    if (lower === 'md' || lower === 'json') return { action: 'export', format: lower };
    return { action: 'export', format: 'md', invalid: arg };
  }
  if (/^--preset(?:$|[\s=])/i.test(goal)) {
    const eq = /^--preset=([^\s]*)(?:\s+([\s\S]*))?$/i.exec(goal);
    const sp = eq ? null : /^--preset(?:\s+([^\s]+))?(?:\s+([\s\S]*))?$/i.exec(goal);
    const rawName = (eq ? eq[1] : sp?.[1])?.trim() ?? '';
    const rawGoal = (eq ? eq[2] : sp?.[2])?.trim() ?? '';
    if (!rawName || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(rawName)) {
      return { action: 'start', goal: '', invalid: rawName || '--preset' };
    }
    if (!rawGoal) {
      return { action: 'start', goal: '', preset: rawName.toLowerCase(), invalid: 'missing-goal' };
    }
    return { action: 'start', preset: rawName.toLowerCase(), goal: rawGoal };
  }
  const diff = /^diff(?:\s+@?([a-z][\w-]*))?$/i.exec(command);
  if (diff) {
    const found: DiffRequest = { action: 'diff', name: diff[1]?.toLowerCase() };
    return found;
  }
  const resume = /^resume(?:\s+([a-z][\w-]*))?$/i.exec(command);
  if (resume) {
    const found: ResumeRequest = { action: 'resume', name: resume[1]?.toLowerCase() };
    return found;
  }
  for (const action of ['config', 'lang'] as const) {
    if (command === action || command.startsWith(`${action} `)) return { action, value: command.slice(action.length + 1) };
  }
  const action = actions.find((name): name is GeneralAction => name === command);
  return action ? { action } : { action: 'start', goal };
}

export function completions(prefix: string) {
  const matches = choices.filter(name => name.startsWith(prefix.trimStart()));
  return matches.length ? matches.map(value => ({ value, label: value })) : null;
}

export function address(input: string) {
  const match = /^@([a-z][\w-]*)\s+(\S[\s\S]*)$/i.exec(input);
  if (!match) return;
  const name = match[1].toLowerCase();
  if (name !== 'coordinator' && name !== 'all') return { name, text: match[2] };
}

/** Restore just our additions, never a snapshot of the user's old loadout. */
export function toolDelta(current: string[], names: readonly string[], enable: boolean, owned: string[]) {
  if (!enable) return { active: current.filter(name => !owned.includes(name)), owned: [] as string[] };
  const added = names.filter(name => !current.includes(name));
  return { active: [...current, ...added], owned: [...new Set([...owned, ...added])] };
}
