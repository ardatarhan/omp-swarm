import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'bun:test';
import {
  addresseeStatus, addresseeVerdict, address, applyMemberName, completions,
  liveRecipients, memberMentionRow, memberNameItems, memberOnlySnapshot, memberToken, parse, toolDelta,
} from '../src/commands.ts';
import { resolveLanguage } from '../src/language.ts';
import { wrapAutocompleteProvider } from '../src/composer.ts';

// Host-shaped provider stub: records delegation, serves a unified mention snapshot.
function baseProvider(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const hostRow = { value: 'code/', label: 'code/', insertText: '@code/', category: 'files', tier: 0, pickerItem: { id: 'host:code', label: 'code/' } };
  const snapshot = {
    items: [hostRow],
    prefix: '@',
    query: { query: 'co' },
    hasAsyncPending: false,
    mention: { scopes: [], typed: 'co', columns: [], pickerItems: [hostRow.pickerItem], order: [hostRow.pickerItem.id], loading: false, query: 'co', prefix: '@', trigger: '@' },
  };
  const base = {
    getInlineHint: (lines: string[], line: number, col: number) => { calls.push('getInlineHint'); return null; },
    warmMentions: () => { calls.push('warmMentions'); },
    trySyncMentionCompletion: () => snapshot,
    getMentionSuggestions: () => Promise.resolve(snapshot),
    applyMentionCompletion: (lines: string[], line: number, col: number, item: { value: string }, prefix: string) => { calls.push(`apply:${item.value}`); return { lines, cursorLine: line, cursorCol: col }; },
    getSuggestions: () => Promise.resolve(null),
    applyCompletion: (lines: string[], line: number, col: number, item: { value: string }, prefix: string) => { calls.push(`plain:${item.value}`); return { lines, cursorLine: line, cursorCol: col }; },
    ...overrides,
  } as never;
  return { base, calls, snapshot, hostRow };
}

const names = () => ['coder'];

test('wrapper delegates optional host methods and keeps absent ones absent', () => {
  const { base, calls } = baseProvider();
  const wrapped = wrapAutocompleteProvider(base, names);
  expect(wrapped.getInlineHint?.(['@'], 0, 1)).toBeNull();
  wrapped.warmMentions?.();
  expect(calls).toEqual(['getInlineHint', 'warmMentions']);
  expect(typeof wrapped.trySyncMentionCompletion).toBe('function');
  expect(wrapped.trySyncModelMentionCompletion).toBeUndefined();
  expect(wrapped.trySyncInlineReplace).toBeUndefined();
});

test('with no live team every path returns the base result unchanged', async () => {
  const { base, snapshot } = baseProvider();
  const wrapped = wrapAutocompleteProvider(base, () => undefined);
  expect(wrapped.trySyncMentionCompletion?.([], 0, 0)).toBe(snapshot);
  expect(await wrapped.getMentionSuggestions?.([], 0, 0)).toBe(snapshot);
  expect(await wrapped.getSuggestions(['@'], 0, 1)).toBeNull();
});

test('unified mention snapshots gain member rows after host rows, in items and palette order', () => {
  const { base, snapshot } = baseProvider();
  const wrapped = wrapAutocompleteProvider(base, names);
  const merged = wrapped.trySyncMentionCompletion?.(['@co'], 0, 3) as {
    items: { value: string }[];
    mention: { pickerItems: { id: string }[]; order: string[] };
  };
  expect(merged).not.toBe(snapshot);
  expect(merged.items.map((item: { value: string }) => item.value)).toEqual(['code/', 'coder']);
  expect(merged.mention.pickerItems.map((item: { id: string }) => item.id)).toEqual(['host:code', 'omp-swarm:coder']);
  expect(merged.mention.order).toEqual(['host:code', 'omp-swarm:coder']);
  // Filtering follows the typed query: only `coder` matches `co`.
  expect(merged.items).toHaveLength(2);
});

test('a null host snapshot still yields member rows', async () => {
  const { base } = baseProvider({
    trySyncMentionCompletion: () => null,
    getMentionSuggestions: () => Promise.resolve(null),
  });
  const wrapped = wrapAutocompleteProvider(base, names);
  const merged = wrapped.trySyncMentionCompletion?.(['@co'], 0, 3) as {
    items: { value: string }[];
    mention: { pickerItems: { id: string }[]; order: string[] };
  };
  expect(merged?.items.map((item: { value: string }) => item.value)).toEqual(['coder']);
  expect(merged.mention.order).toEqual(['omp-swarm:coder']);
  const asyncMerged = await wrapped.getMentionSuggestions?.(['@co'], 0, 3) as typeof merged;
  expect(asyncMerged?.items.map((item: { value: string }) => item.value)).toEqual(['coder']);
  expect(asyncMerged?.mention.order).toEqual(['omp-swarm:coder']);
  // No candidate matches the token: the popup stays empty rather than listing everyone.
  const nothing = wrapped.trySyncMentionCompletion?.(['@zz'], 0, 3);
  expect(nothing).toBeNull();
});

test('member-only snapshots cover the full unified mention snapshot shape', () => {
  expect(memberOnlySnapshot(['coder', 'monitor'], 'co')).toEqual({
    items: [memberMentionRow('coder')],
    prefix: '@co',
    hasAsyncPending: false,
    query: { trigger: '@', prefix: '@co', query: 'co', rawBody: 'co' },
    mention: {
      scopes: [],
      typed: 'co',
      columns: [],
      pickerItems: [{ id: 'omp-swarm:coder', label: '@coder' }],
      order: ['omp-swarm:coder'],
      loading: false,
      query: 'co',
      prefix: '@co',
      trigger: '@',
    },
  });
  expect(memberOnlySnapshot(['coder'], 'zz')).toBeNull();
  // Bare `@`: empty typed query and one-character prefix, with every field the composer reads.
  const bare = memberOnlySnapshot(['coder'], '');
  expect(bare?.query).toEqual({ trigger: '@', prefix: '@', query: '', rawBody: '' });
  expect(bare?.mention).toMatchObject({
    scopes: [], typed: '', columns: [], loading: false, query: '', prefix: '@', trigger: '@',
  });
});

test('merging member rows preserves host snapshot fields and palette metadata', () => {
  const columns = [{ id: 'meta', format: 'dim', priority: 1, min: 4 }];
  const scopes = [{ id: 'files', label: 'Files', icon: 'file', count: 2 }];
  const { hostRow } = baseProvider();
  const hostSnapshot = {
    items: [hostRow],
    prefix: '@co',
    hasAsyncPending: true,
    query: { trigger: '@', prefix: '@co', query: 'co', rawBody: 'co', syntaxLock: 'files' },
    mention: {
      scopes, scope: 'files', typed: 'co', columns,
      pickerItems: [hostRow.pickerItem], order: [hostRow.pickerItem.id],
      loading: true, query: 'co', prefix: '@co', trigger: '@',
    },
  };
  const { base } = baseProvider({ trySyncMentionCompletion: () => hostSnapshot });
  const wrapped = wrapAutocompleteProvider(base, names);
  const merged = wrapped.trySyncMentionCompletion?.(['@co'], 0, 3) as typeof hostSnapshot;
  expect(merged.hasAsyncPending).toBe(true);
  expect(merged.query).toEqual(hostSnapshot.query);
  expect(merged.mention.scopes).toBe(scopes);
  expect(merged.mention.scope).toBe('files');
  expect(merged.mention.typed).toBe('co');
  expect(merged.mention.columns).toBe(columns);
  expect(merged.mention.loading).toBe(true);
  expect(merged.mention.query).toBe('co');
  expect(merged.mention.prefix).toBe('@co');
  expect(merged.mention.trigger).toBe('@');
  expect(merged.items.map(item => item.value)).toEqual(['code/', 'coder']);
  expect(merged.mention.order).toEqual(['host:code', 'omp-swarm:coder']);
});

test('plain @ completion replaces only the token before the caret and keeps trailing text', () => {
  const { base, calls } = baseProvider();
  const wrapped = wrapAutocompleteProvider(base, names);
  const item = { value: 'coder', label: '@coder', icon: '@' };
  expect(wrapped.applyCompletion?.(['@co x'], 0, 3, item, '@co')).toEqual({
    lines: ['@coder  x'], cursorLine: 0, cursorCol: 7,
  });
  expect(wrapped.applyCompletion?.(['@co x'], 0, 2, item, '@c')).toEqual({
    lines: ['@coder o x'], cursorLine: 0, cursorCol: 7,
  });
  // Caret past the end of the first line is not an in-place mention: defer to the host.
  expect(wrapped.applyCompletion?.(['@co'], 0, 4, item, '@co')).toEqual({
    lines: ['@co'], cursorLine: 0, cursorCol: 4,
  });
  // An `@` icon row that is not one of our live members also defers to the host.
  expect(wrapped.applyCompletion?.(['@co'], 0, 3, { value: 'codex', label: 'codex', icon: '@' }, '@co')).toEqual({
    lines: ['@co'], cursorLine: 0, cursorCol: 3,
  });
  expect(calls).toEqual(['plain:coder', 'plain:codex']);
});

test('plain @ suggestions follow the token before the caret and ignore trailing text', async () => {
  const calls: string[] = [];
  const { base } = baseProvider({
    getSuggestions: (lines: string[], _line: number, col: number) => {
      calls.push(`base:${col}`);
      return Promise.resolve({ items: [{ value: 'codex', label: 'codex', icon: 'file' }], prefix: lines[0]?.slice(0, col) ?? '' });
    },
  });
  const wrapped = wrapAutocompleteProvider(base, names);
  const mid = await wrapped.getSuggestions(['@co x'], 0, 2);
  expect(mid?.items.map(item => item.value)).toEqual(['codex', 'coder']);
  expect(mid?.prefix).toBe('@c');
  // Caret at the end of a token that already has body text is not in-place: base only.
  const body = await wrapped.getSuggestions(['@co x'], 0, 4);
  expect(body?.items.map(item => item.value)).toEqual(['codex']);
  expect(body?.prefix).toBe('@co ');
  expect(calls).toEqual(['base:2', 'base:4']);
});

test('member mention rows apply as `@name `; host rows go back to base', () => {
  const { base, calls } = baseProvider();
  const wrapped = wrapAutocompleteProvider(base, names);
  const { memberMentionRow } = require('../src/commands.ts');
  const row = memberMentionRow('coder');
  const applied = wrapped.applyMentionCompletion?.(['@co x'], 0, 3, row, '@co');
  expect(applied).toEqual({ lines: ['@coder  x'], cursorLine: 0, cursorCol: 7 });
  const hostApplied = wrapped.applyMentionCompletion?.(['@co x'], 0, 3, { value: 'code/' }, '@co');
  expect(hostApplied).toEqual({ lines: ['@co x'], cursorLine: 0, cursorCol: 3 });
  expect(calls).toEqual(['apply:code/']);
});

test('plain suggestion lists gain member rows; unified partials are left alone', async () => {
  const { base } = baseProvider({
    getSuggestions: () => Promise.resolve({ items: [{ value: 'codex', label: 'codex', icon: 'file' }], prefix: '@co' }),
  });
  const wrapped = wrapAutocompleteProvider(base, names);
  const merged = await wrapped.getSuggestions(['@co'], 0, 3)!;
  expect(merged?.items.map((item: { value: string }) => item.value)).toEqual(['codex', 'coder']);
  // Applied through the plain path: member pick writes `@coder `, host pick defers to base.
  const hostDone = wrapped.applyCompletion?.(['@co'], 0, 3, { value: 'codex', label: 'codex', icon: 'file' }, '@co');
  expect(hostDone).toEqual({ lines: ['@co'], cursorLine: 0, cursorCol: 3 });
  const memberDone = wrapped.applyCompletion?.(['@co'], 0, 3, { value: 'coder', label: '@coder', icon: '@' }, '@co');
  expect(memberDone).toEqual({ lines: ['@coder '], cursorLine: 0, cursorCol: 7 });
});

test('the previous wrapper lost host mention methods; the new one keeps them', () => {
  const { base } = baseProvider();
  // Mirrors the pre-#53 wireComposer: only the two required methods survive.
  const legacy: Record<string, unknown> = {
    getSuggestions: (base as { getSuggestions?: unknown }).getSuggestions,
    applyCompletion: (base as { applyCompletion?: unknown }).applyCompletion,
  };
  expect(legacy).not.toHaveProperty('trySyncMentionCompletion');
  const wrapped = wrapAutocompleteProvider(base, names);
  expect(wrapped).toHaveProperty('trySyncMentionCompletion');
  expect(wrapped).toHaveProperty('getMentionSuggestions');
  expect(wrapped).toHaveProperty('applyMentionCompletion');
  expect(wrapped).toHaveProperty('warmMentions');
});

const team = [
  { name: 'coder', state: 'working' },
  { name: 'coder-2', state: 'waiting' },
  { name: 'ui-1', state: 'paused' },
  { name: 'scout', state: 'killed' },
  { name: 'monitor', state: 'working' },
];

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

let scratch: string | undefined;

test('only current workers are completion candidates and recipients', () => {
  expect(liveRecipients(team)).toEqual(['coder', 'coder-2']);
});

test('exact matches deliver; observers and paused members keep the existing path', () => {
  expect(addresseeStatus('coder', team)).toEqual({ kind: 'member' });
  expect(addresseeStatus('monitor', team)).toEqual({ kind: 'member' });
  expect(addresseeStatus('ui-1', team)).toEqual({ kind: 'member' });
});

test('retired members are blocked without a recipient suggestion', () => {
  expect(addresseeStatus('scout', team)).toEqual({ kind: 'retired' });
});

test('a clear typo suggests the one live member; retired and observer names are never suggested', () => {
  expect(addresseeStatus('code', team)).toEqual({ kind: 'typo', suggestion: 'coder' });
  expect(addresseeStatus('coder-1', team)).toEqual({ kind: 'typo', suggestion: 'coder-2' });
  // A slip toward the retired name stays blocked, but never proposes it as a recipient.
  const retiredOnly = [{ name: 'scout', state: 'killed' }];
  expect(addresseeStatus('scoutt', retiredOnly)).toEqual({ kind: 'unknown' });
});

test('equally close names are ambiguous and never auto-picked', () => {
  const pair = [{ name: 'aa', state: 'working' }, { name: 'ac', state: 'working' }];
  expect(addresseeStatus('ab', pair)).toEqual({ kind: 'ambiguous', candidates: ['aa', 'ac'] });
});

test('unrelated unknown names keep the ordinary chat path', () => {
  expect(addresseeStatus('api', team)).toEqual({ kind: 'unknown' });
});

test('an existing file or folder with the same name passes through as a path', async () => {
  scratch = await mkdtemp(join(tmpdir(), 'omp-address-'));
  await mkdir(join(scratch, 'code'));
  expect(addresseeVerdict('code', team, scratch)).toEqual({ kind: 'unknown' });
  expect(addresseeVerdict('coder', team, scratch)).toEqual({ kind: 'member' });
});

test('diff subcommand parses optional worker name with or without @ without taking goal text', () => {
  expect(parse('diff')).toEqual({ action: 'diff', name: undefined });
  expect(parse('diff dev')).toEqual({ action: 'diff', name: 'dev' });
  expect(parse('diff @Dev-1')).toEqual({ action: 'diff', name: 'dev-1' });
  expect(parse('DIFF  @ui')).toEqual({ action: 'diff', name: 'ui' });
  expect(parse('diff two branches')).toEqual({ action: 'start', goal: 'diff two branches' });
  expect(completions('dif')?.map(item => item.value)).toContain('diff');
});

test('resume subcommand parses optional worker name without taking goal text or completions', () => {
  expect(parse('resume')).toEqual({ action: 'resume', name: undefined });
  expect(parse('resume dev')).toEqual({ action: 'resume', name: 'dev' });
  expect(parse('RESUME  Dev')).toEqual({ action: 'resume', name: 'dev' });
  // Extra words stay a goal, and `resume` is offered among the subcommand completions.
  expect(parse('resume the login work')).toEqual({ action: 'start', goal: 'resume the login work' });
  expect(completions('res')?.map(item => item.value)).toContain('resume');
});

test('member completion recognizes only a whole leading token', () => {
  expect(memberToken('@ui')).toBe('ui');
  expect(memberToken('@')).toBe('');
  expect(memberToken('@ui-1 ilk görev')).toBeUndefined();
  expect(memberToken('@src/index.ts')).toBeUndefined();
  expect(memberToken('mail@ui')).toBeUndefined();
});

test('member rows are prefix-filtered, labeled and applied with room for the body', () => {
  expect(memberNameItems('', ['coder', 'coder-2', 'monitor']).map(item => item.label)).toEqual(['@coder', '@coder-2', '@monitor']);
  expect(memberNameItems('cod', ['coder', 'coder-2', 'monitor']).map(item => item.value)).toEqual(['coder', 'coder-2']);
  expect(memberNameItems('mon', ['coder', 'coder-2'])).toEqual([]);
  const applied = applyMemberName('coder');
  expect(applied).toEqual({ line: '@coder ', cursorCol: 7 });
});

test('auto recognizes short Turkish goals without reading English contractions as Turkish words', () => {
  expect(resolveLanguage('auto', 'Forma bak')).toBe('tr');
  expect(resolveLanguage('auto', "I've found a bug")).toBe('en');
  expect(resolveLanguage('auto', 'We’ve updated the login')).toBe('en');
});

test('language choices and invalid settings never dispatch a goal', () => {
  expect(parse('lang  en')).toEqual({ action: 'lang', value: 'en' });
  expect(parse('lang')).toEqual({ action: 'lang', value: '' });
  for (const input of ['lang de', 'lang en fr']) expect(parse(input).action).toBe('lang');
  expect(parse('language server')).toEqual({ action: 'start', goal: 'language server' });
  expect(completions('lang ')?.map(c => c.value)).toEqual(['lang tr', 'lang en', 'lang auto']);
});

test('reserve config, including typos, without claiming configuration tasks', () => {
  expect(parse(' config  ')).toEqual({ action: 'config', value: '' });
  expect(parse('config  edit')).toEqual({ action: 'config', value: 'edit' });
  expect(parse('config reset')).toEqual({ action: 'config', value: 'reset' });
  expect(parse('config reset now').action).toBe('config');
  expect(parse('configuration file')).toEqual({ action: 'start', goal: 'configuration file' });
  expect(completions('config ')?.map(c => c.value)).toEqual(['config edit', 'config reset']);
});

test('only whole commands are reserved; a task keeps internal whitespace', () => {
  expect(parse('  ')).toEqual({ action: 'prompt' });
  expect(parse(' web  stop ')).toEqual({ action: 'web stop' });
  expect(parse('web panelini  düzelt')).toEqual({ action: 'start', goal: 'web panelini  düzelt' });
  expect(parse('stop the timer')).toEqual({ action: 'start', goal: 'stop the timer' });
  expect(parse('diff')).toEqual({ action: 'diff', name: undefined });
});

test('only an initial, named addressee starts a private turn', () => {
  expect(address('@Ui-1 ilk\nikinci')).toEqual({ name: 'ui-1', text: 'ilk\nikinci' });
  for (const text of ['@ui', '@api   ', 'mail@ui ab', 'x @ui test', '@coordinator sor', '@all grup', '`@test bak`']) {
    expect(address(text)).toBeUndefined();
  }
});

test('deactivation preserves preexisting tools and loadout changes made during a task', () => {
  const names = ['swarm', 'read_board', 'swarm_wait'];
  const enabled = toolDelta(['read_board', 'task', 'read'], names, true, []);
  expect(enabled.active).toEqual(['read_board', 'task', 'read', 'swarm', 'swarm_wait']);
  const again = toolDelta(enabled.active, names, true, enabled.owned);
  const disabled = toolDelta([...again.active.filter(k => k !== 'read'), 'edit'], names, false, again.owned);
  expect(disabled.active).toEqual(['read_board', 'task', 'edit']);
  expect(disabled.owned).toEqual([]);
});

test('doctor, export and --preset parse cleanly, reject invalid arguments without dispatching, and expose completions', () => {
  expect(parse('doctor')).toEqual({ action: 'doctor' });
  expect(parse('DOCTOR')).toEqual({ action: 'doctor' });
  expect(parse('doctor the failing suite')).toEqual({ action: 'start', goal: 'doctor the failing suite' });

  expect(parse('export')).toEqual({ action: 'export', format: 'md' });
  expect(parse('export md')).toEqual({ action: 'export', format: 'md' });
  expect(parse('export JSON')).toEqual({ action: 'export', format: 'json' });
  expect(parse('export yaml')).toEqual({ action: 'export', format: 'md', invalid: 'yaml' });
  expect(parse('export user data to CSV')).toEqual({ action: 'start', goal: 'export user data to CSV' });
  expect(parse('exporting CSV files')).toEqual({ action: 'start', goal: 'exporting CSV files' });

  expect(parse('--preset ship Build  the API')).toEqual({ action: 'start', preset: 'ship', goal: 'Build  the API' });
  expect(parse('--preset=Review_1 Check auth\nnow')).toEqual({ action: 'start', preset: 'review_1', goal: 'Check auth\nnow' });
  for (const bad of ['--preset', '--preset=', '--preset ship', '--preset=ship', '--preset _bad Build', '--preset=bad/name Build']) {
    const parsed = parse(bad);
    expect(parsed.action, bad).toBe('start');
    expect((parsed as { invalid?: string }).invalid, bad).toBeTruthy();
    expect((parsed as { goal: string }).goal, bad).toBe('');
  }

  expect(completions('doc')?.map(item => item.value)).toContain('doctor');
  expect(completions('exp')?.map(item => item.value)).toEqual(['export', 'export md', 'export json']);
});
