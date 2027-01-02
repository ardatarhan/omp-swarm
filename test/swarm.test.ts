import { afterEach, expect, spyOn, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { Settings, type ExtensionAPI, type ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { __saveDirsForTests, setAgentDir } from '@oh-my-pi/pi-utils/dirs';
import { Board, type Member as BoardMember } from '../src/board.ts';
import { Swarm, canFinish } from '../src/swarm.ts';
import { liveRecipients } from '../src/commands.ts';
import { inputHook } from '../index.ts';
import { WorkerPool } from '../src/pool.ts';
import { resumeCommand } from '../src/resume.ts';
import { restore } from '../src/journal.ts';
import { currentAssignment } from '../src/overview.ts';
import type { BoardEvent, Member } from '../src/board.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

// Keep the real board, branch journal, admission policy, workspace and observers.
// At the paid model boundary control exactly when a public report's author parks.
async function fixture(settings = Settings.isolated()) {
  const restore = __saveDirsForTests();
  const root = mkdtempSync(join(tmpdir(), 'omp-swarm-coordinator-'));
  const cwd = join(root, 'project');
  mkdirSync(join(cwd, '.omp'), { recursive: true });
  setAgentDir(root);
  const branch: { type: 'custom'; customType: string; data: BoardEvent }[] = [];
  const messages: string[] = [];
  const warnings: string[] = [];
  const checks: (() => void)[] = [];
  const pi = {
    appendEntry(customType: string, data: BoardEvent) { branch.push({ type: 'custom', customType, data: structuredClone(data) }); },
    getThinkingLevel: () => 'off', getActiveTools: () => ['read', 'write'],
    sendMessage({ content }: { content: string }) { messages.push(content); },
  } as unknown as ExtensionAPI;
  const models = [{ provider: 'fixture', id: 'one' }, { provider: 'fixture', id: 'two' }];
  const ctx = {
    cwd, model: models[0], models: { list: () => models }, skills: [], agent: { kind: 'main' },
    modelRegistry: { mirrorInputs: () => ({ settings }) },
    isProjectTrusted: () => true, hasUI: true, isIdle: () => true,
    ui: { notify: (text: string) => warnings.push(text) },
    sessionManager: { getBranch: () => branch, getSessionFile: () => undefined, getSessionId: () => 'test-session' },
    setInterval(fn: () => void) { return -checks.push(fn); },
    clearTimer(timer: number) { checks.splice(-timer - 1, 1); },
  } as unknown as ExtensionContext;
  const swarm = new Swarm(pi, ctx);
  const { board } = swarm;
  const sent: string[] = [];
  const runs = new Map<string, { promise: Promise<void>; resolve(): void }>();
  function park(name: string) {
    const m = board.members.get(name)!;
    if (m.state === 'working') { m.state = 'waiting'; board.update(m); }
    runs.get(name)?.resolve();
    runs.delete(name);
  }
  const pool = swarm['pool'];
  spyOn(pool, 'send').mockImplementation((m: Member, mail) => {
    sent.push(`${m.name}:${mail.kind}`);
    if (!runs.has(m.name)) runs.set(m.name, Promise.withResolvers<void>());
    m.state = 'working';
    board.update(m);
  });
  spyOn(pool, 'idle').mockImplementation(name => runs.get(name)?.promise ?? Promise.resolve());
  spyOn(pool, 'busy').mockImplementation(name => runs.has(name));
  spyOn(pool, 'close').mockImplementation(async name => {
    if (name) park(name);
    else for (const worker of runs.keys()) park(worker);
  });
  cleanup.push(async () => {
    try { await swarm.dispose(); } finally { restore(); rmSync(root, { recursive: true, force: true }); }
  });
  await swarm.start('İlk görev');
  const add = (name: string) => swarm.manage({ action: 'add', name, brief: 'Kontrol et', paths: ['src'] });
  const finish = () => swarm.manage({ action: 'finish', summary: 'Kontrol edildi.' });
  const drafts: string[] = [];
  const hookCtx = {
    cwd, agent: { kind: 'main' as const },
    ui: {
      notify: (text: string) => warnings.push(text),
      setEditorText: (text: string) => drafts.push(text),
    },
  };
  return { swarm, board, branch, park, sent, messages, warnings, add, finish, cwd, hookCtx, drafts, timers: () => checks.length, tick: () => checks.at(-1)?.() };
}

test('R3: completion is valid only for the same assigned, idle, open work version', () => {
  expect(canFinish(3, 4, 'assigned', 0, false)).toBe(false);
  expect(canFinish(4, 4, 'pending', 0, false)).toBe(false);
  expect(canFinish(4, 4, 'assigned', 1, false)).toBe(false);
  expect(canFinish(4, 4, 'assigned', 0, true)).toBe(false);
  expect(canFinish(4, 4, 'assigned', 0, false)).toBe(true);
});

test('changing interface language refreshes the live overview without posting or waking agents', async () => {
  const { swarm, board, branch, sent, add } = await fixture();
  await add('ui');
  const initial = swarm.overview().view;
  const journalSize = branch.length;
  const calls = sent.slice();
  const updates: string[] = [];
  board.subscribe(() => updates.push(swarm.overview().view.running_summary));
  swarm.setLanguage('en');
  expect(updates[0]).toContain('0/1 done');
  expect(currentAssignment(board, board.members.get('monitor')!)).toContain('Report a stall');
  expect(currentAssignment(board, board.members.get('ui')!)).toBe('Kontrol et');
  expect(swarm.overview().view.goal).toEqual(initial.goal);
  swarm.setLanguage('auto');
  expect(updates[1]).toEqual(initial.running_summary);
  expect(branch).toHaveLength(journalSize);
  expect(sent).toEqual(calls);
});

test('every explicit goal resets assignment even when the previous team is still active', async () => {
  const { swarm, board, add, park, finish } = await fixture();
  await expect(finish()).rejects.toThrow(/assign/i);
  await add('ui');
  const id = board.id;
  await swarm.start('Yeni görev');
  park('ui');
  expect(board.id).toBe(id);
  expect(board.goal).toBe('Yeni görev');
  expect(board.dispatch).toBe('pending');
  expect(board.taskAfter).toBe(board.posts.length);
  await expect(finish()).rejects.toThrow(/assign/i);
  swarm.post('coordinator', '@ui Devam et');
  park('ui');
  await finish();
  swarm.userInput();
  await swarm.manage({ action: 'status' });
  expect(board.completed).toBe(true);
  expect(swarm.active).toBe(true);
  await swarm.start('Üçüncü görev');
  expect(board.completed).toBe(false);
  await expect(finish()).rejects.toThrow(/assign/i);
});

for (const change of ['mention', 'direct', 'hub', 'input', 'post', 'tool'] as const) {
  test(`R3: ${change} during the parking window invalidates a stale summary even if idle again`, async () => {
    const { swarm, board, add, park, finish } = await fixture();
    await add('ui');
    swarm.post('ui', '@coordinator bitti', 'done');
    const pending = finish();
    if (change === 'mention') swarm.post('coordinator', '@ui Tekrar dene');
    if (change === 'direct') expect(swarm.direct('ui', 'private-42')).toBe(true);
    if (change === 'hub') swarm.hubWork('ui');
    if (change === 'input') swarm.userInput();
    if (change === 'post') swarm.post('coordinator', 'Yeni bulgu');
    if (change === 'tool') swarm.workerTool('ui', 'read_board');
    park('ui');
    await expect(pending).rejects.toThrow(/changed/i);
    expect(board.completed).toBe(false);
    expect(board.posts.some(p => p.final)).toBe(false);
  });
}

test('two finishes racing to park record one result and leave the team on standby', async () => {
  const { swarm, board, branch, add, park, finish } = await fixture();
  await add('api');
  await expect(finish()).rejects.toThrow(/working/i);
  swarm.post('api', '@coordinator bitti', 'done');
  const pending = [finish(), finish()];
  expect(board.completed).toBe(false);
  swarm.workerTool('api', 'swarm_wait');
  park('api');
  await Promise.all(pending);
  await finish();
  expect(board.posts.filter(p => p.final).map(p => p.body)).toEqual(['Kontrol edildi.']);
  expect(branch.filter(e => e.data.type === 'complete')).toHaveLength(1);
  expect(board.done).toBe(false);
  expect(swarm.direct('api', 'private-42')).toBe(true);
  expect(board.completed).toBe(false);
  expect(JSON.stringify(board.posts)).not.toContain('private-42');
});

test('overlapping mentions route once and only to workers; kill retires only its target', async () => {
  const { swarm, board, sent, warnings, add } = await fixture();
  await swarm.manage({ action: 'add', name: 'dev', count: 2, brief: 'Araştır', readOnly: true });
  expect(sent).toEqual(['dev-1:public', 'dev-2:public']);
  expect(board.members.get('monitor')?.state).toBe('waiting');
  swarm.post('coordinator', '@dev @dev-1 @all @unknown');
  expect(sent.slice(2)).toEqual(['dev-1:public', 'dev-2:public']);
  expect(warnings.join(' ')).toContain('unknown');
  await swarm.manage({ action: 'kill', name: 'dev-1' });
  await expect(add('dev-1')).rejects.toThrow(/used/);
  expect(swarm.direct('dev-1', 'private-42')).toBe(false);
  expect(swarm.direct('monitor', 'private-42')).toBe(false);
  expect(board.members.get('dev-2')?.state).toBe('working');
});

test('wait returns an addressed report once without duplicating the Hub wake or private details', async () => {
  const { swarm, board, add, messages, park } = await fixture();
  await add('api');
  const wait = swarm.waitForWorkers();
  swarm.post('api', '@coordinator karar gerekli', 'blocked');
  expect(await wait).toContain('karar gerekli');
  expect(messages).toEqual([]);
  expect(board.read(board.members.get('coordinator')!)).not.toContain('karar gerekli');
  expect(swarm.direct('api', 'private-42')).toBe(true);
  const worker = board.members.get('api')!;
  worker.error = 'provider echoed private-42';
  park('api');
  expect(JSON.stringify([swarm.overview(), messages, await swarm.manage({ action: 'status' })])).not.toContain('private-42');
});

for (const order of ['abort-first', 'report-first'] as const) {
  test(`a cancelled wait cannot consume an unread report: ${order}`, async () => {
    const { swarm, board, add } = await fixture();
    await add('api');
    const abort = new AbortController();
    const waiting = swarm.waitForWorkers(abort.signal);
    if (order === 'abort-first') abort.abort();
    swarm.post('api', '@coordinator report-42', 'blocked');
    if (order === 'report-first') abort.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    const lead = board.members.get('coordinator')!;
    expect(board.read(lead)).toContain('report-42');
    expect(board.read(lead)).not.toContain('report-42');
  });
}

for (const competing of ['read', 'wait'] as const) {
  test(`a competing ${competing} between notification and delivery cannot duplicate a report`, async () => {
    const { swarm, board, add, messages } = await fixture();
    await add('api');
    const first = swarm.waitForWorkers();
    swarm.post('api', '@coordinator report-42', 'failed', false);
    const other = competing === 'read' ? board.read(board.members.get('coordinator')!) : swarm.waitForWorkers();
    expect(await other).toContain('report-42');
    expect(await first).not.toContain('report-42');
    expect(messages).toEqual([]);
  });
}

test('a latest-page receipt above an unread cursor also wins the delivery race', async () => {
  const { swarm, board, add, messages } = await fixture();
  await add('api');
  const waiting = swarm.waitForWorkers();
  board.post('api', '@coordinator earlier report');
  swarm.post('api', '@coordinator newer report', 'failed', false);
  const lead = board.members.get('coordinator')!;
  expect(board.read(lead, 0, 1, true)).toContain('newer report');
  const result = await waiting;
  expect(result).toContain('earlier report');
  expect(result).not.toContain('newer report');
  expect(messages).toEqual([]);
});

test('aborting after selection preserves the only wake for a pre-registration failure', async () => {
  const { swarm, board, add, messages } = await fixture();
  await add('api');
  const abort = new AbortController();
  const waiting = swarm.waitForWorkers(abort.signal);
  const post = swarm.post('api', '@coordinator failure-42', 'failed', false);
  abort.abort();
  await expect(waiting).rejects.toThrow(/abort/i);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain(`#${post.id}`);
  expect(messages[0]).not.toContain('failure-42');
  expect(board.read(board.members.get('coordinator')!)).toContain('failure-42');
});

test('changing a paused monitor model after restore arms only the new work', async () => {
  const { swarm, board, add, park, timers, tick } = await fixture();
  await add('api');
  park('api');
  const monitor = board.members.get('monitor')!;
  monitor.state = 'paused';
  board.update(monitor);
  await swarm.dispose();
  const restored = new Swarm(swarm.pi, swarm.ctx);
  cleanup.push(() => restored.dispose());
  const sends: string[] = [];
  spyOn(restored['pool'], 'send').mockImplementation(m => { sends.push(m.name); });
  const before = timers();
  restored.post('coordinator', '@api continue');
  await restored.manage({ action: 'model', name: 'monitor', model: 'two' });
  expect(timers()).toBe(before + 1);
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 180_001);
  try {
    tick();
    tick();
    expect(sends).toEqual(['api', 'monitor']);
  } finally { clock.mockRestore(); }
});

test('an active, silent worker becomes stale for live subscribers without a stall wake or journal entry', async () => {
  const { swarm, board, add, sent, tick, branch } = await fixture();
  await add('ui');
  const stale = () => swarm.overview().view.workstreams[0].stale;
  expect(stale()).toBe(false);
  const observed: boolean[] = [];
  const unsubscribe = board.subscribe(() => { observed.push(stale()); });
  const before = branch.length;
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 180_001);
  try {
    tick();
    tick();
    expect(stale()).toBe(true);
    expect(observed).toEqual([true]);
    expect(sent).toEqual(['ui:public']);
    expect(branch).toHaveLength(before);
  } finally { clock.mockRestore(); unsubscribe(); }
});

test('a fresh report moves the stale deadline without waking a busy monitor', async () => {
  const { swarm, add, sent, tick } = await fixture();
  await add('ui');
  const start = Date.now();
  const clock = spyOn(Date, 'now').mockReturnValue(start + 120_000);
  try {
    swarm.post('ui', 'Güncelleme', 'working');
    expect(swarm.overview().view.workstreams[0].stale).toBe(false);
    clock.mockReturnValue(start + 180_001);
    tick();
    expect(swarm.overview().view.workstreams[0].stale).toBe(false);
    clock.mockReturnValue(start + 300_000);
    tick();
    expect(swarm.overview().view.workstreams[0].stale).toBe(true);
    expect(sent).toEqual(['ui:public']);
  } finally { clock.mockRestore(); }
});

test('cancellation stops waiting, never finalizes or closes a switched branch; restore arms no timers', async () => {
  const { swarm, branch, add, timers } = await fixture();
  await add('api');
  swarm.post('api', 'ok', 'done');
  const abort = new AbortController();
  const finish = swarm.manage({ action: 'finish', summary: 'too late' }, abort.signal);
  abort.abort();
  await expect(finish).rejects.toThrow(/abort/i);
  const wait = expect(swarm.waitForWorkers()).rejects.toThrow(/abort|closed/i);
  await swarm.dispose();
  await wait;
  const before = timers();
  const restored = new Swarm(swarm.pi, swarm.ctx);
  expect(restored.active).toBe(true);
  expect(restored.board.members.get('api')?.state).toBe('waiting');
  expect(timers()).toBe(before);
  await restored.stop();
  await restored.stop();
  expect(branch.filter(e => e.data.type === 'finish')).toHaveLength(1);
  expect(restored.active).toBe(false);
  expect(restored.board.posts.some(p => p.final)).toBe(false);
});

test('invalid later role, unsafe path or missing copy owner leaves no partial assignment', async () => {
  const { swarm, board, sent, cwd } = await fixture();
  const file = join(cwd, '.omp', 'swarm.json');
  writeFileSync(file, JSON.stringify({ models: { 'dev-2': { model: 'other/unavailable' } } }));
  const batch = { action: 'add', name: 'dev', count: 2, brief: 'test', title: 'not admitted' } as const;
  await expect(swarm.manage(batch)).rejects.toThrow(/dev-2/);
  writeFileSync(file, '{}');
  await expect(swarm.manage({ ...batch, paths: ['../outside'] })).rejects.toThrow();
  await expect(swarm.manage({ ...batch, workspace: 'copy' })).rejects.toThrow(/integrator/i);
  expect(board.title).toBe('İlk görev');
  expect(board.roster.map(m => m.name)).toEqual(['coordinator']);
  expect(sent).toEqual([]);
  expect(board.dispatch).toBe('pending');
});

test('a new explicit goal arriving during workspace admission never inherits the pending assignment', async () => {
  const { swarm, board, sent, add } = await fixture();
  const adding = add('first');
  await swarm.start('A different task');
  await expect(adding).rejects.toThrow(/changed/i);
  expect(board.dispatch).toBe('pending');
  expect(board.tasks).toEqual([]);
  expect(sent).toEqual([]);
});

test('a paused worker cannot satisfy dispatch until it can receive the assignment', async () => {
  const { swarm, board, add, park, finish } = await fixture();
  await add('ui');
  park('ui');
  const worker = board.members.get('ui')!;
  worker.state = 'paused';
  board.update(worker);
  await swarm.start('Yeni görev');
  swarm.post('coordinator', '@ui Yeni görevi al');
  await expect(finish()).rejects.toThrow(/assign/i);
  await swarm.manage({ action: 'model', name: 'ui', model: 'two' });
  swarm.post('coordinator', '@ui Yeni görevi al');
  park('ui');
  await finish();
  expect(board.completed).toBe(true);
});

test('a Hub report needs no second notification, while pre-registration failure wakes once', async () => {
  const { swarm, messages, add, board } = await fixture();
  await add('api');
  swarm.post('api', '@coordinator birinci', 'review');
  expect(messages).toEqual([]);
  swarm.post('api', '@coordinator kullanılamıyor', 'failed', false);
  expect(messages).toHaveLength(1);
  const unread = board.read(board.members.get('coordinator')!);
  expect(unread).toContain('birinci');
  expect(unread).toContain('kullanılamıyor');
});

test('project skill names, goal text and board content never become coordinator instructions', async () => {
  const { swarm, cwd } = await fixture();
  await swarm.start('opaque-goal');
  swarm.post('coordinator', 'opaque-post');
  writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify({ models: { api: { skills: ['opaque-skill'] } } }));
  expect(swarm.coordinatorPrompt()).not.toMatch(/opaque-(?:goal|post|skill)/);
});

test('a clean working copy survives branch disposal but not explicit stop', async () => {
  const { swarm, board, cwd, add, park } = await fixture();
  await add('lead');
  park('lead');
  await swarm.manage({ action: 'add', name: 'dev', workspace: 'copy', integrator: 'lead', brief: 'test' });
  const copy = board.members.get('dev')!;
  expect(copy.cwd).not.toBe(cwd);
  expect(copy.integrator).toBe('lead');
  await swarm.dispose();
  expect(existsSync(copy.cwd)).toBe(true);
  const restored = new Swarm(swarm.pi, swarm.ctx);
  spyOn(swarm.ctx.sessionManager, 'getSessionId').mockReturnValue('another-session');
  await restored.stop();
  expect(existsSync(copy.cwd)).toBe(false);
  expect(existsSync(cwd)).toBe(true);
});

test('model switch refuses incoming messages before a closed mailbox can swallow them', async () => {
  const { swarm, board, sent, add, park } = await fixture();
  await add('ui');
  await add('api');
  park('ui');
  const release = Promise.withResolvers<void>();
  spyOn(swarm['pool'], 'close').mockImplementationOnce(() => release.promise);
  const changing = swarm.manage({ action: 'model', name: 'ui', model: 'two' });
  try {
    expect(swarm.direct('ui', 'private-42')).toBe(false);
    expect(() => swarm.post('coordinator', '@all an update')).toThrow(/switch/i);
    expect(board.posts.some(post => post.body.includes('an update'))).toBe(false);
    swarm.post('coordinator', '@api continue');
    expect(sent.slice(2)).toEqual(['api:public']);
  } finally {
    release.resolve();
    await changing;
  }
  expect(swarm.direct('ui', 'private-42')).toBe(true);
  swarm.post('coordinator', '@ui resume');
  expect(sent.slice(-2)).toEqual(['ui:private', 'ui:public']);
});

test('a parent-approval-blocked writer cannot be advertised or provisioned as an integrator', async () => {
  const { swarm, board, add, park } = await fixture(Settings.isolated({ 'tools.approval': { write: 'prompt' } }));
  const added = await add('lead');
  park('lead');
  expect(added).toMatch(/@lead:.*read-only/);
  expect(await swarm.manage({ action: 'status' })).toMatch(/@lead:.*read-only/);
  await expect(swarm.manage({ action: 'add', name: 'dev', workspace: 'copy', integrator: 'lead', brief: 'test' }))
    .rejects.toThrow(/writable integrator/);
  expect(board.members.has('dev')).toBe(false);
});

test('live child grants can further narrow the approval ceiling for status and integration', async () => {
  const { swarm, add, park } = await fixture();
  await add('lead');
  park('lead');
  spyOn(swarm['pool'], 'grantedTools').mockImplementation(name => name === 'lead' ? ['read', 'read_board'] : undefined);
  expect(await swarm.manage({ action: 'status' })).toMatch(/@lead:.*read-only/);
  await expect(swarm.manage({ action: 'add', name: 'dev', workspace: 'copy', integrator: 'lead', brief: 'test' }))
    .rejects.toThrow(/writable integrator/);
});

test('coordinator roster tracks main turns and actual worker waits without replaying live work', async () => {
  const { swarm, board, add, park } = await fixture();
  const lead = board.members.get('coordinator')!;
  await add('api');
  swarm.coordinatorTurn(true);
  expect(lead.state).toBe('working');
  expect(swarm.overview().view.now.coordinator).toBe('çalışıyor');
  const waiting = swarm.waitForWorkers();
  expect(lead.state).toBe('waiting');
  expect(swarm.overview().view.now.coordinator).toBe('bekliyor');
  swarm.post('api', '@coordinator status');
  await waiting;
  expect(lead.state).toBe('working');
  board.update(lead);
  const restored = new Swarm(swarm.pi, swarm.ctx);
  expect(restored.board.members.get('coordinator')!.state).toBe('waiting');
  await restored.dispose();
  swarm.coordinatorTurn(false);
  expect(lead.state).toBe('waiting');
  swarm.coordinatorTurn(true);
  const pending = swarm.waitForWorkers();
  swarm.coordinatorTurn(false);
  park('api');
  await pending;
  expect(lead.state).toBe('waiting');
  swarm.coordinatorTurn(true);
  await swarm.dispose();
  expect(lead.state).toBe('waiting');
});

test('a tools-limited role cannot accept integration even without an explicit readOnly flag', async () => {
  const { swarm, board, cwd, add, park } = await fixture();
  writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify({ models: { lead: { thinking: 'high', tools: ['read', 'grep'] } } }));
  await add('lead');
  park('lead');
  expect(board.members.get('lead')).toMatchObject({ level: 'high' });
  const request = { action: 'add', name: 'dev', workspace: 'copy', integrator: 'lead', brief: 'test' } as const;
  await expect(swarm.manage(request)).rejects.toThrow(/writable integrator/);
  expect(board.members.has('dev')).toBe(false);
  expect(await swarm.manage({ action: 'status' })).toMatch(/@lead:.*read-only/);
});

test('only explicit forks copy parked history; changing a paused model never changes the parent', async () => {
  const { swarm, board, add, park } = await fixture();
  await add('ui');
  board.record({ type: 'history', name: 'ui', messages: [{ role: 'user', content: 'local-42', timestamp: 1 }] });
  const fork = { action: 'add', name: 'next', brief: 'devam', fork: 'ui' } as const;
  await expect(swarm.manage(fork)).rejects.toThrow(/park|wait/i);
  park('ui');
  await add('fresh');
  await swarm.manage(fork);
  expect(board.context('fresh')).toEqual([]);
  expect(board.context('next')).toMatchObject([{ content: 'local-42' }]);
  const worker = board.members.get('ui')!;
  worker.state = 'paused';
  board.update(worker);
  await swarm.manage({ action: 'model', name: 'ui', model: 'two' });
  expect(worker.model).toBe('fixture/two');
  expect(swarm.ctx.model?.id).toBe('one');
  expect(JSON.stringify(board.posts)).not.toContain('local-42');
});

test('explicit model switch clears only the previous model limit and keeps tokens, while reselecting the same model keeps its limit', async () => {
  const { swarm, board, add, park } = await fixture();
  await add('dev');
  park('dev');
  const m = board.members.get('dev')!;
  m.limit = { kind: 'quota', model: 'fixture/one' };
  m.tokens = { 'fixture/one': 77 };
  board.update(m);
  await swarm.manage({ action: 'model', name: 'dev', model: 'two' });
  expect(m.model).toBe('fixture/two');
  expect(m.limit).toBeUndefined();
  expect(m.tokens).toEqual({ 'fixture/one': 77 });

  m.model = 'fixture/one';
  m.limit = { kind: 'busy', model: 'fixture/one', until: Date.now() + 30_000 };
  board.update(m);
  park('dev');
  await swarm.manage({ action: 'model', name: 'dev', model: 'one' });
  expect(m.limit).toEqual(expect.objectContaining({ kind: 'busy', model: 'fixture/one' }));
});

function gitIn(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
}

async function evidenceFixture() {
  const f = await fixture();
  gitIn(f.cwd, 'init', '-q');
  gitIn(f.cwd, 'config', 'user.email', 'test@example.com');
  gitIn(f.cwd, 'config', 'user.name', 'Test');
  mkdirSync(join(f.cwd, 'src'), { recursive: true });
  writeFileSync(join(f.cwd, 'src/a.ts'), 'one\n');
  gitIn(f.cwd, 'add', '.');
  gitIn(f.cwd, 'commit', '-qm', 'init');
  await f.add('dev');
  f.park('dev');
  return f;
}

test('finish rejects stale or non-zero evidence naming the command, accepts commit alone, and ignores latest per-command history only', async () => {
  const { swarm, board, cwd, finish, park } = await evidenceFixture();
  // No evidence recorded -> today's finish behavior.
  await finish();
  expect(board.completed).toBe(true);

  // New goal clears evidence from the previous goal.
  await swarm.start('İkinci görev');
  expect(board.evidence).toEqual([]);
  swarm.post('coordinator', '@dev devam');
  park('dev');

  writeFileSync(join(cwd, 'src/a.ts'), 'two\n');
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  expect(board.evidence).toHaveLength(1);
  expect(JSON.stringify(board.evidence)).not.toContain(cwd);
  await finish();
  expect(board.completed).toBe(true);

  await swarm.start('Üçüncü görev');
  swarm.post('coordinator', '@dev devam');
  park('dev');
  // Commit only must not stale the evidence.
  gitIn(cwd, 'add', '.');
  gitIn(cwd, 'commit', '-qm', 'change');
  // Record after commit to bind to current content, then edit content -> stale.
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  writeFileSync(join(cwd, 'src/a.ts'), 'three\n');
  await expect(finish()).rejects.toThrow(/bun test/);
  await expect(finish()).rejects.toThrow(/eski|stale/i);
  expect(board.completed).toBe(false);
});

test('commit alone does not stale evidence and latest record per command wins while another failed command still rejects finish', async () => {
  const { swarm, cwd, finish, park } = await evidenceFixture();
  writeFileSync(join(cwd, 'src/a.ts'), 'updated\n');
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 1 });
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  expect(swarm.board.evidence).toHaveLength(1);
  gitIn(cwd, 'add', '.');
  gitIn(cwd, 'commit', '-qm', 'update');
  await finish();

  await swarm.start('Yeni görev');
  swarm.post('coordinator', '@dev devam');
  park('dev');
  writeFileSync(join(cwd, 'src/a.ts'), 'again\n');
  await swarm.recordEvidence('dev', { command: 'npm run check', exitCode: 0 });
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 2 });
  await expect(finish()).rejects.toThrow(/bun test.*2/s);
  await expect(finish()).rejects.not.toThrow(/npm run check/);
});

test('copy evidence is valid only while the main tree matches the copy fingerprint, and restores from journal without absolute paths', async () => {
  const { swarm, board, cwd, branch } = await evidenceFixture();
  const copyDir = join(cwd, '..', 'worker-copy');
  cpSync(cwd, copyDir, { recursive: true, filter: source => relative(cwd, source).split(sep)[0] !== '.git' });
  gitIn(copyDir, 'init', '-q');
  const dev = board.members.get('dev')!;
  dev.cwd = copyDir;
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  expect(board.evidence[0].scope).toBe('copy');
  // Main tree has identical content -> copy evidence validates against main.
  await swarm.manage({ action: 'finish', summary: 'Tamamlandı.' });
  expect(board.completed).toBe(true);

  // Persisted evidence survives a fresh Swarm restore and contains no absolute paths.
  await swarm.dispose();
  const restored = new Swarm(swarm.pi, swarm.ctx);
  cleanup.push(() => restored.dispose());
  expect(restored.board.evidence).toEqual(board.evidence);
  expect(branch.some(e => e.data.type === 'evidence')).toBe(true);
  expect(JSON.stringify(restored.board.evidence)).not.toContain(copyDir);

  // Malformed evidence entries (e.g. evidence: null) are ignored cleanly on restore instead of throwing.
  branch.push({ type: 'custom', customType: 'omp-swarm.v1', data: { type: 'evidence', evidence: null } as unknown as BoardEvent });
  expect(restore(swarm.pi, swarm.ctx).evidence).toEqual(board.evidence);
});

test('recordEvidence discards the result if a new goal starts, member retires or swarm stops during hashing', async () => {
  const f = await evidenceFixture();
  const { swarm, board, cwd } = f;
  writeFileSync(join(cwd, 'src/a.ts'), 'hash me\n');

  const p1 = swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  (swarm as unknown as { goalVersion: number }).goalVersion++;
  await expect(p1).rejects.toThrow();
  expect(board.evidence).toEqual([]);

  const p2 = swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  board.members.delete('dev');
  await expect(p2).rejects.toThrow();
  expect(board.evidence).toEqual([]);

  const p3 = swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 }).catch(e => e);
  await swarm.dispose();
  const r3 = await p3;
  expect(r3).toBeInstanceOf(Error);
  expect(board.evidence).toEqual([]);
});

test('recordEvidence rejects absolute paths and secret-looking values without echoing them, while accepting relative paths and https URLs', async () => {
  const { swarm, board, cwd } = await evidenceFixture();
  const outside = '/private/var/tmp/forbidden-workspace/x.txt';
  for (const bad of [
    `bun test ${outside}`,
    'API_TOKEN=topsecret123 bun test',
    'bun test MY_KEY=anothersecret456',
    'curl -H "Authorization: Bearer bearertok999" https://example.test',
    'curl https://alice:hunter2pw@example.test/run',
  ]) {
    const error = await swarm.recordEvidence('dev', { command: bad, exitCode: 0 }).then(() => undefined, e => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toMatch(/göreli|relative/i);
    for (const token of [outside, 'topsecret123', 'anothersecret456', 'bearertok999', 'hunter2pw']) {
      expect(error!.message).not.toContain(token);
    }
    expect(board.evidence).toEqual([]);
  }

  // The relative form of the same path stays accepted.
  await swarm.recordEvidence('dev', { command: 'bun test src/a.ts', exitCode: 0 });
  expect(board.evidence).toHaveLength(1);
  expect(board.evidence[0].command).toBe('bun test src/a.ts');
  expect(JSON.stringify(board.evidence)).not.toContain(cwd);

  // Absolute-path forms are rejected in one table: bare `/`, deep paths, flags, quotes,
  // subshells, file://, tilde; relative `./` and `../` and https:// URLs stay accepted.
  const rejected = [
    'check /',
    `check ${cwd}/src/a.ts`,
    `--config=${cwd}/src/a.ts`,
    `CACHE=${cwd}/src/a.ts`,
    `--root=/`,
    `bun test "${cwd}/src/a.ts"`,
    `bun test '${cwd}/src/a.ts'`,
    `(cd ${cwd}/src && bun test)`,
    `file://${cwd}/src/a.ts`,
    'bun test ~/src/a.ts',
    'bun test ~',
    'bun test //server/share/a.ts',
    'bun test /',
    'a:/x',
    'bun test [/a]',
    'bun test {/a,/b}',
    'bun test FILE:///x',
    'bun test `ls /tmp`',
  ];
  const accepted = [
    'bun test src/a.ts',
    'check ./src/a.ts',
    'check ../src/a.ts',
    '--opt=./x',
    'curl https://example.test/run',
    'git diff HEAD~1/x',
    'sed s/a/b/ file.txt',
    'a && b',
  ];
  for (const command of rejected) {
    const before = board.evidence.length;
    const error = await swarm.recordEvidence('dev', { command, exitCode: 0 }).then(() => undefined, e => e as Error);
    expect(error, command).toBeInstanceOf(Error);
    expect(error!.message, command).toMatch(/mutlak|absolute/i);
    expect(error!.message, command).not.toContain(command);
    expect(board.evidence, command).toHaveLength(before);
  }
  let count = 0;
  for (const command of accepted) {
    await swarm.recordEvidence('dev', { command, exitCode: 0 });
    count += 1;
    expect(board.evidence, command).toHaveLength(count);
  }
});


test('the 40-command evidence limit rejects a new command explicitly instead of silently evicting an old failure', async () => {
  const { swarm, finish } = await evidenceFixture();
  for (let i = 0; i < 40; i++) {
    await swarm.recordEvidence('dev', { command: `cmd-${i}`, exitCode: i === 0 ? 1 : 0 });
  }
  expect(swarm.board.evidence).toHaveLength(40);
  await expect(swarm.recordEvidence('dev', { command: 'cmd-40-new', exitCode: 0 })).rejects.toThrow(/40/);
  expect(swarm.board.evidence).toHaveLength(40);
  await swarm.recordEvidence('dev', { command: 'cmd-0', exitCode: 1 });
  await expect(finish()).rejects.toThrow(/cmd-0/);
});

test('finish evidence rejection tells the user to rerun the command on the current tree and record it again', async () => {
  const { swarm, finish, cwd } = await evidenceFixture();
  writeFileSync(join(cwd, 'src/a.ts'), 'v2\n');
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  writeFileSync(join(cwd, 'src/a.ts'), 'v3\n');
  await expect(finish()).rejects.toThrow(/yeniden çalıştır/i);
});

test('mismatched main tree rejects copy evidence as stale or different content', async () => {
  const { swarm, board, cwd, finish } = await evidenceFixture();
  writeFileSync(join(cwd, 'src/a.ts'), 'main differs\n');
  const copy2 = join(cwd, '..', 'worker-copy-mismatch');
  cpSync(cwd, copy2, { recursive: true, filter: source => relative(cwd, source).split(sep)[0] !== '.git' });
  writeFileSync(join(copy2, 'src/a.ts'), 'copy only\n');
  gitIn(copy2, 'init', '-q');
  const dev = board.members.get('dev')!;
  dev.cwd = copy2;
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  expect(board.evidence[0].scope).toBe('copy');
  await expect(finish()).rejects.toThrow(/bun test/);
  await expect(finish()).rejects.toThrow(/kopya|copy/i);
  expect(board.completed).toBe(false);
});
test('narrator requires permission, cannot count as assignment, and accepts only fresh summaries', async () => {
  const { swarm, board, sent, finish } = await fixture();
  const request = { action: 'add', name: 'narrator' } as const;
  await expect(swarm.manage(request)).rejects.toThrow(/user/i);
  swarm.post('coordinator', 'İlk durum');
  swarm.allowNarrator = true;
  await swarm.manage(request);
  expect(sent).toEqual(['narrator:wake']);
  await expect(finish()).rejects.toThrow(/assign/i);
  swarm.publishOverview({ as_of_seq: 1, running_summary: 'Başladı' });
  swarm.post('coordinator', 'Yeni bulgu');
  expect(() => swarm.publishOverview({ as_of_seq: 1, running_summary: 'Eski' })).toThrow();
  expect(JSON.stringify(swarm.overview())).not.toContain('Başladı');
  expect(board.tasks).toEqual([]);
});

test('/swarm resume flow restores, waits for user confirmation, sends only one fresh turn and never leaks private cut content', async () => {
  const f = await fixture();
  const { swarm: first, branch } = f; const pi = first.pi;
  await first.start('Kesilen görev');
  await f.add('dev');
  f.park('dev');
  const dev = first.board.members.get('dev')!;
  first.board.record({ type: 'history', name: 'dev', messages: [
    { role: 'user', content: 'PRIVATE-INTERRUPT-INPUT', timestamp: 1, swarmPrivate: true } as never,
    { role: 'toolResult', toolName: 'checkpoint', content: [{ type: 'text', text: 'ok' }],
      details: { anchor: { name: 'partial-parse', summary: 'Parser yarım' } }, timestamp: 2 } as never,
  ] });
  // Record working state into journal last so restore sees state === 'working'.
  first.board.update({ ...dev, state: 'working', activity: 'private-marker' });
  await first.dispose();

  const sendSpy = spyOn(WorkerPool.prototype, 'send');
  const ctx = {
    ...f.swarm.ctx,
    ui: { notify: () => {}, confirm: async () => true },
    sessionManager: { ...f.swarm.ctx.sessionManager, getBranch: () => branch },
  } as unknown as ExtensionContext;
  const restored = new Swarm(pi, ctx);
  cleanup.push(() => restored.dispose());
  expect(sendSpy).not.toHaveBeenCalled();
  sendSpy.mockRestore();

  const sent: { name: string; mail: unknown }[] = [];
  const sendSpy2 = spyOn(WorkerPool.prototype, 'send').mockImplementation(function (this: unknown, ...args: unknown[]) {
    const [member, mail] = args as [Member, { kind: string; text: string }];
    sent.push({ name: member.name, mail });
  });
  const m = restored.board.members.get('dev')!;
  try {
    expect(m.interrupted).toBe(true);
    expect(restored.board.members.get('coordinator')?.interrupted).toBeFalsy();
    let notified = '';
    await resumeCommand({ ...ctx, hasUI: false, ui: { notify: (text: string) => { notified = text; } } } as unknown as ExtensionContext, restored, undefined, 'tr');
    expect(sent).toHaveLength(0);
    expect(notified).toContain('/swarm resume');

    const noCtx = { ...ctx, ui: { ...ctx.ui, confirm: async () => false } } as unknown as ExtensionContext;
    await resumeCommand(noCtx, restored, undefined, 'tr');
    expect(sent).toHaveLength(0);
    expect(m.interrupted).toBe(true);

    const baseCtx = { ...ctx, ui: { ...ctx.ui, confirm: async () => true } } as unknown as ExtensionContext;
    await Promise.all([resumeCommand(baseCtx, restored, undefined, 'tr'), resumeCommand(baseCtx, restored, undefined, 'tr')]);
    expect(sent).toHaveLength(1);
    expect(sent[0].name).toBe('dev');
    const mail = sent[0].mail as { kind: string; text: string };
    expect(mail.kind).toBe('wake');
    expect(mail.text).toContain('kısmi');
    expect(mail.text).toContain('partial-parse');
    expect(mail.text).not.toContain('PRIVATE-INTERRUPT-INPUT');
    expect(mail.text).not.toContain('private-marker');
    expect(m.interrupted).toBe(false);
  } finally {
    sendSpy2.mockRestore();
  }

  // Retire clears the mark on restored members too.
  const m2 = { ...m, name: 'dev', interrupted: true, state: 'waiting' as const };
  restored.board.members.set('dev2', { ...m2, name: 'dev2', interrupted: true });
  await restored.manage({ action: 'kill', name: 'dev2' });
  expect(restored.board.members.get('dev2')?.interrupted).toBe(false);
});

test('restored interrupted mark survives a second restore across board.update until a new turn or explicit clear', () => {
  const board = new Board();
  board.record({ type: 'start', id: 's', title: 'T', goal: 'G' });
  board.update({ name: 'dev', brief: 'task-brief', model: 'p/m', level: 'off', cwd: process.cwd(), state: 'working',
    stage: 'working', cursor: 0, started: 1, activity: '' });
  const branch: unknown[] = [{ type: 'custom', customType: 'omp-swarm.v1', data: { type: 'start', id: 's', title: 'T', goal: 'G' } }];
  const makeRestore = (extra: BoardEvent[]) => {
    const pi = { appendEntry: () => {} } as unknown as ExtensionAPI;
    const ctx = { sessionManager: { getBranch: () => [...branch, ...extra.map(d => ({ type: 'custom', customType: 'omp-swarm.v1', data: d }))] } } as unknown as ExtensionContext;
    return restore(pi, ctx);
  };
  const firstEvents: BoardEvent[] = [{ type: 'member', member: { ...board.members.get('dev')!, state: 'working' } }];
  const first = makeRestore(firstEvents);
  expect(first.members.get('dev')?.interrupted).toBe(true);
  const m = first.members.get('dev')!;
  // Before a new turn starts, member is persisted as waiting for any reason; mark must persist to the next restore.
  m.state = 'waiting';
  const second = makeRestore([...firstEvents, { type: 'member', member: { ...m } }]);
  expect(second.members.get('dev')?.interrupted).toBe(true);
  // New turn clears the mark explicitly on the member snapshot -> next restore does not resurrect it.
  m.interrupted = false;
  m.state = 'waiting';
  const third = makeRestore([...firstEvents, { type: 'member', member: { ...m } }]);
  expect(third.members.get('dev')?.interrupted).toBe(false);
});

test('resumeTurn bumps workVersion via hubWork and resume message includes currentAssignment even with empty history', async () => {
  const f = await fixture();
  await f.add('dev');
  f.park('dev');
  const { swarm, board } = f;
  const m = board.members.get('dev')!;
  board.history.delete('dev');
  m.interrupted = true;
  m.state = 'waiting';
  board.update(m);
  const beforeVersion = (swarm as unknown as { workVersion: number }).workVersion;
  const ctx = { ...swarm.ctx, hasUI: true, ui: { notify: () => {}, confirm: async () => true } } as unknown as ExtensionContext;
  const sends: { text: string }[] = [];
  const poolInstance = (swarm as unknown as { pool: WorkerPool }).pool;
  const spy = spyOn(poolInstance, 'send').mockImplementation(function (...args: unknown[]) {
    const [member, mail] = args as [Member, { text: string }];
    if (member.name === 'dev') sends.push({ text: mail.text });
  });
  try {
    await resumeCommand(ctx, swarm, 'dev', 'tr');
    expect(sends).toHaveLength(1);
    expect((swarm as unknown as { workVersion: number }).workVersion).toBeGreaterThan(beforeVersion);
    expect(sends[0].text).toContain(m.brief);
  } finally {
    spy.mockRestore();
  }
});

test('recordEvidence runs no await between the freshness check and journal recording', async () => {
  const { swarm, board } = await evidenceFixture();
  const claimsModule = await import('../src/claims.ts');
  let spy: ReturnType<typeof spyOn> | undefined;
  spy = spyOn(claimsModule, 'canonical').mockImplementation(async (...args: Parameters<typeof claimsModule.canonical>) => {
    // Simulate member removal happening while the scope canonicalization is awaiting.
    board.members.delete('dev');
    spy!.mockRestore();
    return claimsModule.canonical(...args);
  });
  try {
    await expect(swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 })).rejects.toThrow();
    expect(board.evidence).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

test('recordEvidence rejects absolute paths in flags assignments quotes cd file:// and tilde', async () => {
  const { swarm, board, cwd } = await evidenceFixture();
  // In-workspace absolute forms are rejected too: conversion collapsed distinct commands.
  const insideError = await swarm.recordEvidence('dev', {
    command: `--config=${cwd}/src/a.ts CACHE=${cwd}/src/a.ts "${cwd}/src/a.ts" '${cwd}/src/a.ts' (cd ${cwd}/src && bun test) file://${cwd}/src/a.ts`,
    exitCode: 0,
  }).then(() => undefined, e => e as Error);
  expect(insideError).toBeInstanceOf(Error);
  expect(insideError!.message).toMatch(/mutlak|absolute/i);
  expect(insideError!.message).not.toContain(`${cwd}/src/a.ts`);
  expect(board.evidence).toEqual([]);

  const before = board.evidence.length;
  for (const bad of [
    '--config=/dış/yol',
    'CACHE=/dış/yol',
    '"/dış/yol"',
    "'/dış/yol'",
    '(cd /dış/yol && bun test)',
    'file:///dış/yol',
    '~/gizli-dosya',
  ]) {
    const err = await swarm.recordEvidence('dev', { command: bad, exitCode: 0 }).then(() => undefined, e => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).not.toContain('/dış/yol');
    expect(err!.message).not.toContain('gizli-dosya');
  }
  expect(board.evidence.length).toBe(before);

  // Normal URLs and repo-relative paths are not falsely rejected.
  await swarm.recordEvidence('dev', { command: 'curl https://example.com/a/b && cat src/a/b', exitCode: 0 });
  expect(board.evidence.at(-1)!.command).toContain('https://example.com/a/b');
});

test('Swarm.start and restore derive interrupted correctly across three real working-goal sequences', async () => {
  const openFromJournal = (branch: { type: 'custom'; customType: string; data: BoardEvent }[]) => {
    const pi = { appendEntry: () => {} } as unknown as ExtensionAPI;
    const ctx = { sessionManager: { getBranch: () => branch } } as unknown as ExtensionContext;
    return restore(pi, ctx);
  };
  const markWorking = (swarm: Swarm) => {
    const m = swarm.board.members.get('dev')!;
    m.state = 'working';
    swarm.board.update(m);
  };

  // 1) working -> shutdown -> new goal (on restored session) -> open: no mark.
  const one = await fixture();
  await one.add('dev');
  one.park('dev');
  markWorking(one.swarm);
  const restored1 = openFromJournal(one.branch);
  expect(restored1.members.get('dev')?.interrupted).toBe(true);
  // User starts a new goal on the restored session's live board via a fresh Swarm over restored board semantics:
  one.board.update({ ...one.board.members.get('dev')!, state: 'waiting', interrupted: true });
  await one.swarm.start('ikinci görev');
  expect(openFromJournal(one.branch).members.get('dev')?.interrupted).toBe(false);

  // 2) working -> goal change while turn still running (no prior interrupted flag) -> shutdown -> open: mark present.
  const two = await fixture();
  await two.add('dev');
  two.park('dev');
  markWorking(two.swarm);
  await two.swarm.start('görev değişimi');
  // Process closes before the turn finishes; journal's last dev snapshot is still the pre-goal working one (or new working).
  expect(openFromJournal(two.branch).members.get('dev')?.interrupted).toBe(true);

  // 3) starts working under new goal -> shutdown -> open: mark present.
  const three = await fixture();
  await three.add('dev');
  three.park('dev');
  await three.swarm.start('yeni görev');
  markWorking(three.swarm);
  expect(openFromJournal(three.branch).members.get('dev')?.interrupted).toBe(true);
});

test('evidence distinguishes inner spacing, and rejects control characters and commands longer than 300 chars without slicing', async () => {
  const { swarm, board, finish } = await evidenceFixture();
  await swarm.recordEvidence('dev', { command: 'check "a  b"', exitCode: 1 });
  await swarm.recordEvidence('dev', { command: '  check "a b"  ', exitCode: 0 });
  expect(board.evidence).toHaveLength(2);
  expect(board.evidence.map(e => e.command)).toEqual(['check "a  b"', 'check "a b"']);
  await expect(finish()).rejects.toThrow(/check "a  b"/);

  await expect(swarm.recordEvidence('dev', { command: 'bun test\nsecond line', exitCode: 0 })).rejects.toThrow();
  await expect(swarm.recordEvidence('dev', { command: 'bun test\t-x', exitCode: 0 })).rejects.toThrow();
  await expect(swarm.recordEvidence('dev', { command: `bun test ${'a'.repeat(300)}`, exitCode: 0 })).rejects.toThrow(/300/);
});

test('private checkpoints in imported or old journals never appear in resume prompts or agent detail via shared lastCheckpoint', async () => {
  const { swarm, board, cwd } = await evidenceFixture();
  void cwd;
  const dev = board.members.get('dev')!;
  dev.interrupted = true;
  dev.state = 'waiting';
  board.update(dev);
  board.history.set('dev', [
    { role: 'toolResult', toolCallId: 't1', isError: false, toolName: 'checkpoint', content: [{ type: 'text', text: 'ok' }],
      details: { anchor: { name: 'public-step', summary: 'PUBLIC-SUMMARY' } }, timestamp: 1 } as never,
    { role: 'toolResult', toolCallId: 't2', isError: false, toolName: 'checkpoint', content: [{ type: 'text', text: 'ok' }], swarmPrivate: true,
      details: { anchor: { name: 'private-secret-step', summary: 'PRIVATE-SUMMARY-XYZ' } }, timestamp: 2 } as never,
  ]);
  const { lastCheckpoint } = await import('../src/resume.ts');
  expect(lastCheckpoint(board, 'dev')?.name).toBe('public-step');

  const { AgentDetail } = await import('../src/agent-detail.ts');
  const rendered = new AgentDetail(board, 'dev', undefined).render(140, 40).join('\n');
  expect(rendered).toContain('public-step');
  expect(rendered).not.toContain('private-secret-step');
  expect(rendered).not.toContain('PRIVATE-SUMMARY-XYZ');

  const sent: string[] = [];
  const poolInstance = (swarm as unknown as { pool: WorkerPool }).pool;
  const spy = spyOn(poolInstance, 'send').mockImplementation(function (...args: unknown[]) {
    sent.push((args[1] as { text: string }).text);
  });
  try {
    swarm.resumeTurn(dev, `ctx ${lastCheckpoint(board, 'dev')!.name}`);
    expect(sent[0]).toContain('public-step');
    expect(sent[0]).not.toContain('private-secret-step');
  } finally {
    spy.mockRestore();
  }
});
test('input hook blocks retired and near-miss addressees on the real board without a model turn', async () => {
  const { swarm, board, sent, warnings, drafts, hookCtx } = await fixture();
  await swarm.manage({ action: 'add', name: 'dev', brief: 'Kontrol et', paths: ['src'] });
  await swarm.manage({ action: 'add', name: 'alfa', brief: 'Kontrol et', paths: ['src/api'] });
  await swarm.manage({ action: 'add', name: 'ulfa', brief: 'Kontrol et', paths: ['src/web'] });
  await swarm.manage({ action: 'add', name: 'scout', brief: 'Kontrol et', paths: ['docs'] });
  await swarm.manage({ action: 'kill', name: 'scout' });
  const posts = board.posts.length;

  // Exact live name: queued privately for that member only.
  const deliveries = sent.length;
  const exact = inputHook(swarm, { text: '@dev inceler misin' }, hookCtx);
  expect(exact).toEqual({ handled: true });
  expect(sent.slice(deliveries)).toEqual(['dev:private']);

  // One-keystroke typo: blocked, live suggestion offered, draft kept verbatim.
  const typo = inputHook(swarm, { text: '@dv inceler misin' } as never, hookCtx);
  expect(typo).toEqual({ handled: true });
  expect(warnings.at(-1)).toContain('@dev');
  expect(drafts.at(-1)).toBe('@dv inceler misin');

  // Equally close names: blocked, neither auto-picked, both listed.
  const ambiguous = inputHook(swarm, { text: '@xlfa durum' } as never, hookCtx);
  expect(ambiguous).toEqual({ handled: true });
  expect(warnings.at(-1)).toContain('@alfa');
  expect(warnings.at(-1)).toContain('@ulfa');
  expect(drafts.at(-1)).toBe('@xlfa durum');

  // Retired member: blocked with no recipient suggestion.
  const retired = inputHook(swarm, { text: '@scout durum' } as never, hookCtx);
  expect(retired).toEqual({ handled: true });
  expect(warnings.at(-1)).not.toContain('@alfa');
  expect(warnings.at(-1)).not.toContain('@ulfa');
  expect(drafts.at(-1)).toBe('@scout durum');

  // No blocked submission opened a private turn; public wakes are pre-existing behavior.
  expect(sent.filter(entry => entry.endsWith(':private'))).toEqual(['dev:private']);
  expect(board.posts.length).toBe(posts);

  // An existing file with the same name keeps the ordinary chat path (not handled).
  const { writeFileSync } = await import('node:fs');
  writeFileSync(`${hookCtx.cwd}/code`, '');
  expect(inputHook(swarm, { text: '@code bak' } as never, hookCtx)).toBeUndefined();

  // Without an active team the hook never intervenes.
  expect(inputHook(undefined, { text: '@dv x' } as never, hookCtx)).toBeUndefined();

  // The coordinator row exists on the board but can never receive a private turn.
  expect([...board.members.keys()]).toContain('coordinator');
  expect(liveRecipients(board.members.values())).not.toContain('coordinator');
  expect(warnings.some(text => text.includes('@coordinator'))).toBe(false);
}, 20000);

test('Swarm.runCheck executes configured presets, records verified evidence, surfaces provenance in finish and coordinatorPrompt, and validates replay', async () => {
  const { swarm, board, branch, cwd, finish, park } = await evidenceFixture();
  // No checks configured -> localized unknown check error states none configured.
  await expect(swarm.runCheck('dev', 'unit')).rejects.toThrow(/yok|no checks/i);
  expect(swarm.coordinatorPrompt()).not.toContain('Configured verified checks');

  // Configure checks in trusted .omp/swarm.json.
  writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify({
    checks: {
      unit: [process.execPath, '-e', 'console.log("all-green")'],
      failing: [process.execPath, '-e', 'console.error("broken"); process.exit(2)'],
      slow: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
    },
  }));
  expect(swarm.coordinatorPrompt()).toContain('Configured verified checks (run_check): unit, failing, slow.');

  // Unknown check lists configured names.
  await expect(swarm.runCheck('dev', 'missing')).rejects.toThrow(/unit.*failing/);
  // Observer cannot run checks.
  await expect(swarm.runCheck('monitor', 'unit')).rejects.toThrow(/Gözlemci|Observer/i);
  // recordEvidence cannot spoof the reserved check: namespace even before any verified record exists.
  expect(board.evidence).toEqual([]);
  await expect(swarm.recordEvidence('dev', { command: 'check:unit', exitCode: 0 })).rejects.toThrow(/run_check/i);
  await expect(swarm.recordEvidence('dev', { command: '  CHECK:unit  ', exitCode: 0 })).rejects.toThrow(/run_check/i);
  expect(board.evidence).toEqual([]);

  // Passing verified check records evidence and satisfies finish.
  const okSummary = await swarm.runCheck('dev', 'unit');
  expect(okSummary).toContain('unit');
  expect(okSummary).toContain('Swarm tarafından doğrulandı');
  expect(okSummary).toContain('all-green');
  expect(board.evidence).toHaveLength(1);
  expect(board.evidence[0]).toMatchObject({
    by: 'dev', command: 'check:unit', check: 'unit', source: 'verified', exitCode: 0, scope: 'main',
  });
  await finish();
  expect(board.completed).toBe(true);

  // New goal in English: failing verified check blocks finish with Swarm-verified provenance,
  // and worker-reported recordEvidence cannot overwrite a verified check record.
  await swarm.start('Verify EN');
  swarm.setLanguage('en');
  swarm.post('coordinator', '@dev run checks');
  park('dev');
  const failSummary = await swarm.runCheck('dev', 'failing');
  expect(failSummary).toContain('verified by Swarm');
  expect(failSummary).toContain('exit code 2');
  expect(failSummary).toContain('broken');
  await expect(swarm.recordEvidence('dev', { command: 'check:failing', exitCode: 0 })).rejects.toThrow(/run_check/i);
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 1 });
  const finishErr = await finish().then(() => undefined, e => e as Error);
  expect(finishErr).toBeInstanceOf(Error);
  expect(finishErr!.message).toContain('check:failing');
  expect(finishErr!.message).toContain('Swarm-verified');
  expect(finishErr!.message).toContain('worker-reported');

  // Re-running a check after fixing (or updating an existing check when at 40-command cap) updates the record cleanly.
  writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify({
    checks: {
      unit: [process.execPath, '-e', 'console.log("ok")'],
      failing: [process.execPath, '-e', 'console.log("fixed")'],
    },
  }));
  await swarm.runCheck('dev', 'failing');
  await swarm.recordEvidence('dev', { command: 'bun test', exitCode: 0 });
  expect(board.evidence.find(e => e.command === 'check:failing')?.exitCode).toBe(0);

  // Journal replay preserves valid verified/reported fields and rejects invalid source/check values.
  const validCount = restore(swarm.pi, swarm.ctx).evidence.length;
  expect(validCount).toBe(2);
  expect(restore(swarm.pi, swarm.ctx).evidence.find(e => e.command === 'check:failing')).toMatchObject({
    check: 'failing', source: 'verified', exitCode: 0,
  });
  branch.push(
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'evidence', evidence: { by: 'dev', command: 'check:bad1', exitCode: 0, fingerprint: 'abc', scope: 'main', source: 'forged' } } as unknown as BoardEvent },
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'evidence', evidence: { by: 'dev', command: 'check:bad2', exitCode: 0, fingerprint: 'abc', scope: 'main', check: '' } } as unknown as BoardEvent },
  );
  expect(restore(swarm.pi, swarm.ctx).evidence).toHaveLength(validCount);

  // Untrusted project cannot supply checks.
  const origTrusted = swarm.ctx.isProjectTrusted;
  swarm.ctx.isProjectTrusted = () => false;
  try {
    await expect(swarm.runCheck('dev', 'unit')).rejects.toThrow(/no checks/i);
  } finally {
    swarm.ctx.isProjectTrusted = origTrusted;
  }

  // Freshness check discards result when goal changes mid-check.
  writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify({
    checks: { delay: [process.execPath, '-e', 'setTimeout(() => {}, 80)'] },
  }));
  const pending = swarm.runCheck('dev', 'delay');
  (swarm as unknown as { goalVersion: number }).goalVersion++;
  await expect(pending).rejects.toThrow(/changed|değişti/i);
  expect(board.evidence.some(e => e.command === 'check:delay')).toBe(false);

  // At the 40-command cap, updating an existing check succeeds while adding a 41st command rejects.
  writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify({
    checks: {
      unit: [process.execPath, '-e', 'console.log("ok")'],
      extra: [process.execPath, '-e', 'console.log("new")'],
    },
  }));
  await swarm.start('Cap test');
  swarm.post('coordinator', '@dev cap');
  park('dev');
  await swarm.runCheck('dev', 'unit');
  const fp = board.evidence[0].fingerprint;
  for (let i = 0; i < 39; i++) {
    board.record({ type: 'evidence', evidence: { by: 'dev', command: `fill-${i}`, exitCode: 0, fingerprint: fp, scope: 'main' } });
  }
  expect(board.evidence).toHaveLength(40);
  await expect(swarm.runCheck('dev', 'extra')).rejects.toThrow(/40/);
  await swarm.runCheck('dev', 'unit');
  expect(board.evidence).toHaveLength(40);
}, 20000);

test('Swarm.resumeBudget, /swarm resume, post warnings, and journal replay handle role and team budgets without double-extending', async () => {
  const f = await fixture();
  const { swarm, board, branch, cwd, warnings } = f;
  writeFileSync(join(cwd, '.omp', 'swarm.json'), JSON.stringify({
    maxTokens: 2000,
    maxTurns: 4,
    models: {
      dev: { maxTokens: 1000, maxTurns: 2 },
    },
  }));
  await f.add('dev-1');
  await f.add('dev-2');
  await f.add('err');
  f.park('dev-1');
  f.park('dev-2');
  f.park('err');

  const d1 = board.members.get('dev-1')!;
  const d2 = board.members.get('dev-2')!;
  const err = board.members.get('err')!;
  expect(d1.maxTokens).toBe(1000);
  expect(d1.maxTurns).toBe(2);

  // Simulate both workers hitting the team token cap (1200 + 1000 = 2200 >= 2000) and d1 also hitting role caps.
  d1.tokens = { 'fixture/one': 1200 };
  d1.turns = 2;
  d1.state = 'paused';
  d1.budget = { scope: 'team', metric: 'tokens', used: 2200, limit: 2000 };
  board.update(d1);

  d2.tokens = { 'fixture/one': 1000 };
  d2.turns = 1;
  d2.state = 'paused';
  d2.budget = { scope: 'team', metric: 'tokens', used: 2200, limit: 2000 };
  board.update(d2);

  // Non-budget error-paused worker must NOT be resumed by /swarm resume.
  err.state = 'paused';
  err.error = 'provider error';
  board.update(err);

  // Mentioning a budget-paused worker warns with /swarm resume instead of model switch.
  const warnBefore = warnings.length;
  swarm.post('coordinator', '@dev-1 durum?');
  expect(warnings.slice(warnBefore).at(-1)).toContain('/swarm resume dev-1');

  // Restore preserves state === 'paused' and member.budget without setting interrupted = true.
  const replayed = restore(swarm.pi, swarm.ctx);
  expect(replayed.members.get('dev-1')?.state).toBe('paused');
  expect(replayed.members.get('dev-1')?.budget).toEqual({ scope: 'team', metric: 'tokens', used: 2200, limit: 2000 });
  expect(replayed.members.get('dev-1')?.interrupted).toBe(false);

  // /swarm resume requires confirmation, lists budget info, ignores err, and extends team cap ONCE across the batch.
  const resumedPool: { name: string; text: string }[] = [];
  const resumeSpy = spyOn(swarm['pool'], 'resumeBudget').mockImplementation((member: Member, text: string) => {
    resumedPool.push({ name: member.name, text });
  });
  try {
    let confirmMsg = '';
    const denyCtx = {
      ...swarm.ctx,
      ui: {
        notify: () => {},
        confirm: async (_title: string, msg: string) => { confirmMsg = msg; return false; },
      },
    } as unknown as ExtensionContext;
    await resumeCommand(denyCtx, swarm, undefined, 'en');
    expect(confirmMsg).toContain('@dev-1');
    expect(confirmMsg).toContain('@dev-2');
    expect(confirmMsg).not.toContain('@err');
    expect(confirmMsg).toMatch(/extra budget/i);
    expect(resumedPool).toHaveLength(0);

    const okCtx = {
      ...swarm.ctx,
      ui: { notify: () => {}, confirm: async () => true },
    } as unknown as ExtensionContext;
    await resumeCommand(okCtx, swarm, undefined, 'en');
    expect(resumedPool.map(r => r.name)).toEqual(['dev-1', 'dev-2']);
    expect(board.members.get('dev-1')?.state).toBe('waiting');
    expect(board.members.get('dev-2')?.state).toBe('waiting');
    expect(d1.budget).toBeUndefined();
    expect(d2.budget).toBeUndefined();
    expect(err.state).toBe('paused');
    // Role caps extended for d1 (1200+1000=2200, 2+2=4); d2 tokens extended (1000+1000=2000), turns untouched (1 < 2).
    expect(d1.maxTokens).toBe(2200);
    expect(d1.maxTurns).toBe(4);
    expect(d2.maxTokens).toBe(2000);
    expect(d2.maxTurns).toBe(2);
    // Team extension recorded ONCE: (2200 - 2000) + 2000 = 2200 (not doubled to 4400!).
    expect(board.teamBudgetExtension).toEqual({ tokens: 2200 });
    expect(branch.filter(e => e.data.type === 'budget')).toHaveLength(1);
  } finally {
    resumeSpy.mockRestore();
  }

  // Journal replay validates budget events (accepting valid, rejecting 0/negative/over-cap/empty) and resets on dispatch: pending.
  branch.push(
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'budget' } as unknown as BoardEvent },
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'budget', tokens: 0 } as unknown as BoardEvent },
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'budget', tokens: 100_000_001 } as unknown as BoardEvent },
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'budget', turns: 1001 } as unknown as BoardEvent },
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'budget', turns: 5 } },
  );
  expect(restore(swarm.pi, swarm.ctx).teamBudgetExtension).toEqual({ tokens: 2200, turns: 5 });

  // New goal resets teamBudgetExtension via dispatch: pending.
  await swarm.start('Next goal');
  expect(board.teamBudgetExtension).toBeUndefined();
});

test('presets fail closed on start, enforce readOnly/caps/paths/maxWorkers/workspace on add, gate finish on Swarm-verified requiredChecks, and survive replay', async () => {
  const f = await evidenceFixture();
  const { swarm, board, branch, cwd, finish, park } = f;
  writeFileSync(join(cwd, '..', 'swarm.json'), JSON.stringify({
    maxWorkers: 6,
    checks: {
      unit: [process.execPath, '-e', 'console.log("unit-ok")'],
      lint: [process.execPath, '-e', 'console.log("lint-ok")'],
    },
    presets: {
      secure: {
        description: 'UNTRUSTED-PROSE-NEVER-IN-SYSTEM-PROMPT',
        maxWorkers: 3,
        maxTokens: 2000,
        maxTurns: 3,
        checks: ['unit', 'lint'],
        members: [
          { name: 'coder', count: 2, maxTokens: 1500, maxTurns: 2, paths: ['src'], brief: 'UNTRUSTED-MEMBER-BRIEF' },
          { name: 'auditor', readOnly: true, brief: 'UNTRUSTED-AUDIT-BRIEF' },
        ],
      },
      broken: { checks: ['missing'], members: [{ name: 'coder' }] },
    },
  }));

  // Unknown or invalid preset fails closed BEFORE mutating board state.
  const versionBefore = (swarm as unknown as { goalVersion: number }).goalVersion;
  await expect(swarm.start('Try invalid', 'nope')).rejects.toThrow(/Unknown preset "nope"/);
  await expect(swarm.start('Try broken', 'broken')).rejects.toThrow(/unconfigured check "missing"/);
  expect((swarm as unknown as { goalVersion: number }).goalVersion).toBe(versionBefore);
  expect(board.preset).toBeUndefined();

  // Valid preset records preset & requiredChecks on dispatch: pending (and clears old evidence).
  // Kill existing 'dev' first so preset maxWorkers: 2 has room.
  await swarm.manage({ action: 'kill', name: 'dev' });
  await swarm.start('Ship feature', 'secure');
  expect(board.preset).toBe('secure');
  expect(board.requiredChecks).toEqual(['unit', 'lint']);

  // coordinatorPrompt includes schema-validated preset roster & required checks, NEVER prose descriptions/briefs.
  const prompt = swarm.coordinatorPrompt();
  expect(prompt).toContain('Active preset "secure"');
  expect(prompt).toContain('coder (count=2)');
  expect(prompt).toContain('auditor (readOnly)');
  expect(prompt).toContain('Required Swarm-verified checks before finish (must pass via run_check): unit, lint.');
  expect(prompt).not.toContain('UNTRUSTED-PROSE-NEVER-IN-SYSTEM-PROMPT');
  expect(prompt).not.toContain('UNTRUSTED-MEMBER-BRIEF');
  expect(prompt).not.toContain('UNTRUSTED-AUDIT-BRIEF');

  // Adding a preset member enforces readOnly (even if caller passes readOnly: false), tightens caps, and defaults paths.
  await swarm.manage({ action: 'add', name: 'auditor', brief: 'Inspect repo', readOnly: false });
  park('auditor');
  expect(board.members.get('auditor')?.readOnly).toBe(true);

  // Single-shard name matching a sharded preset member ('coder' count 2 -> 'coder-1') also inherits caps and default paths.
  await swarm.manage({ action: 'add', name: 'coder-1', brief: 'Implement' });
  park('coder-1');
  const coder1 = board.members.get('coder-1')!;
  expect(coder1.maxTokens).toBe(1500);
  expect(coder1.maxTurns).toBe(2);
  expect(coder1.paths).toEqual(['src']);
  // The preset member brief becomes part of the worker's public assignment.
  expect(coder1.brief).toBe('UNTRUSTED-MEMBER-BRIEF\n\nImplement');
  expect(board.posts.at(-1)?.body).toContain('UNTRUSTED-MEMBER-BRIEF\n\nImplement');

  // Preset maxWorkers: 3 allows coder-2 (3rd worker) and blocks a 4th live worker even though config.maxWorkers is 6.
  await swarm.manage({ action: 'add', name: 'coder-2', brief: 'Second shard' });
  park('coder-2');
  await expect(swarm.manage({ action: 'add', name: 'coder-3', brief: 'Third shard' }))
    .rejects.toThrow('Preset "secure" allows at most 2 worker(s) for member "coder"');
  await expect(swarm.manage({ action: 'add', name: 'extra', brief: 'Overflow' }))
    .rejects.toThrow('Worker @extra is not part of active preset "secure".');

  // finish() rejects even when board.evidence is empty because requiredChecks ('unit', 'lint') are missing.
  expect(board.evidence).toEqual([]);
  await expect(finish()).rejects.toThrow(/unit.*lint/s);
  await expect(finish()).rejects.toThrow(/run_check/);

  // Worker-reported evidence does NOT satisfy requiredChecks.
  await swarm.recordEvidence('coder-1', { command: 'bun test', exitCode: 0 });
  await expect(finish()).rejects.toThrow(/unit/);

  // Running only 'unit' still rejects for missing 'lint'.
  await swarm.runCheck('coder-1', 'unit');
  const partialErr = await finish().then(() => undefined, e => e as Error);
  expect(partialErr).toBeInstanceOf(Error);
  expect(partialErr!.message).toContain('lint');
  expect(partialErr!.message).not.toContain('"unit"');

  // Running both 'unit' and 'lint' via run_check satisfies finish().
  await swarm.runCheck('coder-1', 'lint');
  await finish();
  expect(board.completed).toBe(true);

  // Preset team budget extension via resumeBudget extends preset-only team cap (2000 tokens).
  coder1.tokens = { 'fixture/one': 2100 };
  coder1.state = 'paused';
  coder1.budget = { scope: 'team', metric: 'tokens', used: 2100, limit: 2000 };
  board.update(coder1);
  const resumeSpy = spyOn(swarm['pool'], 'resumeBudget').mockImplementation(() => {});
  try {
    expect(swarm.resumeBudget(coder1, 'go')).toBe(true);
    expect(board.teamBudgetExtension).toEqual({ tokens: 2100 });
  } finally {
    resumeSpy.mockRestore();
  }

  // Journal replay preserves preset & requiredChecks, and rejects malformed preset/requiredChecks events.
  const replayed = restore(swarm.pi, swarm.ctx);
  expect(replayed.preset).toBe('secure');
  expect(replayed.requiredChecks).toEqual(['unit', 'lint']);
  branch.push(
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'dispatch', state: 'pending', goal: 'bad', preset: 'BAD_NAME' } as unknown as BoardEvent },
    { type: 'custom', customType: 'omp-swarm.v1', data: { type: 'dispatch', state: 'pending', goal: 'bad2', requiredChecks: ['BAD'] } as unknown as BoardEvent },
  );
  const replayedAfterBad = restore(swarm.pi, swarm.ctx);
  expect(replayedAfterBad.preset).toBe('secure');
  expect(replayedAfterBad.requiredChecks).toEqual(['unit', 'lint']);

  // Starting a new goal without a preset clears preset and requiredChecks cleanly.
  await swarm.start('No preset goal');
  expect(board.preset).toBeUndefined();
  expect(board.requiredChecks).toBeUndefined();

  // Hyphen-prefix matching prevents escaping preset constraints via suffixed names (picking longest prefix);
  // preset members are also capped by count and unrelated names are rejected while a preset is active.
  writeFileSync(join(cwd, '..', 'swarm.json'), JSON.stringify({
    maxWorkers: 8,
    presets: {
      review: {
        maxWorkers: 8,
        members: [
          { name: 'reviewer', count: 3, readOnly: true, maxTokens: 4000, maxTurns: 3 },
          { name: 'reviewer-sec', readOnly: true, maxTokens: 2000, maxTurns: 1 },
        ],
      },
    },
  }));
  await swarm.manage({ action: 'kill', name: 'auditor' });
  await swarm.manage({ action: 'kill', name: 'coder-1' });
  await swarm.manage({ action: 'kill', name: 'coder-2' });
  await swarm.start('Audit code', 'review');

  await swarm.manage({ action: 'add', name: 'reviewer-extra', brief: 'Inspect extra', readOnly: false });
  park('reviewer-extra');
  expect(board.members.get('reviewer-extra')).toMatchObject({ readOnly: true, maxTokens: 4000, maxTurns: 3 });

  await swarm.manage({ action: 'add', name: 'reviewer-sec-1', brief: 'Security audit', readOnly: false });
  park('reviewer-sec-1');
  expect(board.members.get('reviewer-sec-1')).toMatchObject({ readOnly: true, maxTokens: 2000, maxTurns: 1 });
  await expect(swarm.manage({ action: 'add', name: 'reviewer-sec-2', brief: 'Second security audit' }))
    .rejects.toThrow('Preset "review" allows at most 1 worker(s) for member "reviewer-sec"');

  // reviewer-extra already counts as one reviewer; adding two more fills the count=3 cap.
  await swarm.manage({ action: 'add', name: 'reviewer', count: 2, brief: 'Batch review', readOnly: false });
  for (const shard of ['reviewer-1', 'reviewer-2']) {
    park(shard);
    expect(board.members.get(shard)).toMatchObject({ readOnly: true, maxTokens: 4000, maxTurns: 3 });
  }
  await expect(swarm.manage({ action: 'add', name: 'reviewer-3', brief: 'Overflow review' }))
    .rejects.toThrow('Preset "review" allows at most 3 worker(s) for member "reviewer"');

  // Unrelated worker names are rejected while a preset is active.
  await expect(swarm.manage({ action: 'add', name: 'helper', brief: 'Write fix', readOnly: false }))
    .rejects.toThrow('Worker @helper is not part of active preset "review".');

  // Without an active preset, unrelated workers keep normal role behavior.
  await swarm.start('No preset goal');
  await swarm.manage({ action: 'add', name: 'helper', brief: 'Write fix', readOnly: false });
  park('helper');
  expect(board.members.get('helper')?.readOnly).toBe(false);
  expect(board.members.get('helper')?.maxTokens).toBeUndefined();
});

test('preset workspace requirements choose copy or shared, reject mismatches and enforce combined brief size', async () => {
  const { swarm, board, cwd, park } = await evidenceFixture();
  writeFileSync(join(cwd, '..', 'swarm.json'), JSON.stringify({
    maxWorkers: 8,
    presets: {
      copies: { members: [{ name: 'lead' }, { name: 'copyist', workspace: 'copy' }] },
      shared: { members: [{ name: 'lead' }, { name: 'sharer', workspace: 'shared' }] },
    },
  }));
  await swarm.start('Copy work', 'copies');
  await swarm.manage({ action: 'add', name: 'lead', brief: 'Integrate' });
  park('lead');
  await expect(swarm.manage({ action: 'add', name: 'copyist', brief: 'Implement' }))
    .rejects.toThrow(/writable integrator/);
  await expect(swarm.manage({ action: 'add', name: 'copyist', brief: 'Implement', workspace: 'shared' }))
    .rejects.toThrow('Preset "copies" member "copyist" requires workspace "copy".');
  await swarm.manage({ action: 'add', name: 'copyist', brief: 'Implement', integrator: 'lead' });
  park('copyist');
  expect(board.members.get('copyist')?.cwd).not.toBe(cwd);
  expect(board.members.get('copyist')?.integrator).toBe('lead');

  await swarm.start('Shared work', 'shared');
  await expect(swarm.manage({ action: 'add', name: 'sharer', brief: 'Implement', workspace: 'copy', integrator: 'lead' }))
    .rejects.toThrow('Preset "shared" member "sharer" requires workspace "shared".');
  await swarm.manage({ action: 'add', name: 'sharer', brief: 'Implement' });
  park('sharer');
  expect(board.members.get('sharer')?.cwd).toBe(cwd);
  expect(board.members.get('sharer')?.integrator).toBeUndefined();

  writeFileSync(join(cwd, '..', 'swarm.json'), JSON.stringify({
    maxWorkers: 8,
    presets: {
      briefed: { members: [{ name: 'writer', brief: 'x'.repeat(500) }] },
    },
  }));
  await swarm.start('Brief work', 'briefed');
  const tooLong = 'y'.repeat(9200 - 500);
  await expect(swarm.manage({ action: 'add', name: 'writer', brief: tooLong }))
    .rejects.toThrow('Public brief with preset "briefed" member brief must be 1–9200 bytes.');
});
