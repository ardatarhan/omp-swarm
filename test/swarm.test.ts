import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings, type ExtensionAPI, type ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { __saveDirsForTests, setAgentDir } from '@oh-my-pi/pi-utils/dirs';
import { Swarm, canFinish } from '../src/swarm.ts';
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
  return { swarm, board, branch, park, sent, messages, warnings, add, finish, cwd, timers: () => checks.length, tick: () => checks.at(-1)?.() };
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
