import { afterEach, expect, test } from 'bun:test';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Board, type Member } from '../src/board.ts';
import { checkStall, createMonitor, createNarrator, publishOverview } from '../src/observers.ts';
import {
  budgetProgressText, budgetStatusText, buildOverview, nextStaleAt, overviewDir, overviewWorkers, readFrame, setPlan, writeOverview,
} from '../src/overview.ts';

const roots: string[] = [];
function temp() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omp-overview-')));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function member(name: string): Member {
  return {
    name, brief: `Task for ${name}\nRAW BRIEF`, state: 'waiting', stage: 'waiting', started: 1,
    cursor: 0, model: 'PRIVATE MODEL', level: 'off', cwd: '/PRIVATE/CWD', activity: 'PRIVATE ACTIVITY',
  };
}

function team(...names: string[]) {
  const b = new Board();
  b.record({ type: 'start', title: '修复布局', goal: '修复布局并验证' });
  for (const name of ['coordinator', 'monitor', ...names]) b.update(member(name));
  return b;
}

test('aynı duraklama yalnız bir model turu açar', () => {
  expect(checkStall(179999, 0, undefined, false)).toBe(false);
  expect(checkStall(180000, 0, undefined, false)).toBe(true);
  expect(checkStall(190000, 0, 0, false)).toBe(false);
  expect(checkStall(190000, 0, undefined, true)).toBe(false);
});

test('monitor ignores restored or busy work and marks each alert before waking', () => {
  const board = team('dev');
  board.post('coordinator', '@dev inspect', undefined, 'brief');
  let turns = 0;
  const monitor = createMonitor(board, () => {
    turns++;
    if (turns === 1) monitor.tick(180_001);
  });
  monitor.tick(800_000);
  monitor.progress(0);
  board.update({ ...member('dev'), state: 'working' });
  monitor.tick(180_000);
  board.update(member('dev'));
  monitor.tick(180_000, true);
  expect(turns).toBe(0);
  monitor.tick(180_000);
  monitor.tick(900_000);
  expect(turns).toBe(1);
  monitor.progress(900_000);
  monitor.tick(1_080_000);
  expect(turns).toBe(2);
  monitor.progress(1_080_000);
  board.record({ type: 'complete' });
  monitor.tick(1_260_000);
  board.record({ type: 'finish' });
  monitor.tick(1_440_000);
  expect(turns).toBe(2);
});

test('only the optional narrator wakes; concurrent public changes need just one follow-up', async () => {
  const board = team('ui');
  board.post('coordinator', '@ui inspect', undefined, 'brief');
  const observed: number[] = [];
  const request = createNarrator(board, async () => {
    observed.push(board.posts.length);
    await Promise.resolve();
  });
  await request();
  board.update({ ...member('narrator'), narrator: true });
  const first = request();
  board.post('ui', 'One');
  const second = request();
  board.post('ui', 'Two');
  await Promise.all([first, second, request()]);
  board.record({ type: 'complete' });
  await request();
  expect(observed).toEqual([1, 3]);
});

test('a public update delivered synchronously during narrator wake cannot open a second simultaneous turn', async () => {
  const board = team('ui');
  board.update({ ...member('narrator'), narrator: true });
  let busy = 0;
  const turns: number[] = [];
  const request = createNarrator(board, async () => {
    turns.push(++busy);
    if (turns.length === 1) {
      board.post('ui', 'Changed during wake');
      void request();
    }
    await Promise.resolve();
    busy--;
  });
  await request();
  expect(turns).toEqual([1, 1]);
});

test('publisher requires an active narrator, a fresh post and one line of at most 240 code points', () => {
  const board = team('ui');
  board.post('ui', 'Checked', 'done');
  const publish = (running_summary: string, as_of_seq = 1) => publishOverview(board, { running_summary, as_of_seq });
  expect(() => publish('Done')).toThrow();
  board.update({ ...member('narrator'), narrator: true, state: 'working' });
  for (const bad of ['', ' ', 'a\nb', 'b\r', 'a\u2028b', 'a\u2029b', 'a\u0000', 'a\u202eb', '𐐀'.repeat(241)]) {
    expect(() => publish(bad)).toThrow();
  }
  for (const seq of [0, 2]) expect(() => publish('Done', seq)).toThrow();
  expect(board.narration).toBeUndefined();
  publish('𐐀'.repeat(240));
  expect(buildOverview(board).view.running_summary).toBe('𐐀'.repeat(240));
  board.post('ui', 'Correction', 'review');
  expect(buildOverview(board).view.running_summary).not.toContain('𐐀');
  board.record({ type: 'dispatch', state: 'pending', goal: 'Next' });
  expect(() => publish('Old', 2)).toThrow();
});

test('projection cites reported states without private details, retained stages or multiline reports', () => {
  const board = team('dev_x', 'dev-x', 'qa', 'retired');
  board.update({ ...member('retired'), state: 'killed' });
  board.update({ ...member('qa'), stage: 'done', error: 'PRIVATE ERROR' });
  board.history.set('dev-x', [{ role: 'user', content: 'PRIVATE HISTORY', timestamp: 1 }]);
  board.post('dev_x', '缺少字体\nRAW PAYLOAD', 'blocked');
  board.post('dev-x', '修复完成', 'done');
  board.post('dev-x', '附加说明');
  const { plan, view } = buildOverview(board, { now: 2 });
  expect(plan.goal).toEqual({ title: '修复布局', line: '修复布局并验证' });
  expect(plan.tasks.qa).toBe('Task for qa');
  expect(plan.threads).toHaveLength(1);
  expect(view.now.retired).toBe('Retired');
  expect(view.as_of_seq).toBe(3);
  expect(view.workstreams).toHaveLength(3);
  expect(new Set(view.threads[0].workstreams).size).toBe(3);
  expect(view.attention[0].refs).toEqual([{ member: 'dev_x' }, { seq: 1 }]);
  expect(view.attention[0].why).toBe('缺少字体');
  expect(view.workstreams.find(s => s.state === 'done')?.refs).toContainEqual({ seq: 2 });
  expect(view.running_summary).toContain('1/3 done');
  expect(JSON.stringify({ plan, view })).not.toMatch(/PRIVATE|RAW/);
  board.post('dev_x', '修复请验收', 'review');
  expect(buildOverview(board).plan).toEqual(plan);
  board.update({ ...member('qa'), state: 'paused', error: 'PRIVATE ERROR' });
  const next = buildOverview(board).view;
  expect(next.attention.map(a => a.kind)).toEqual(['failure', 'review']);
  expect(JSON.stringify(next)).not.toContain('PRIVATE');
});

test('Turkish goal localizes progress and blockers without translating names or state keys', () => {
  const b = team('search', 'test');
  b.record({ type: 'dispatch', state: 'pending', goal: 'Mobil ödeme formunu düzelt' });
  b.post('search', 'Seçici eksik', 'blocked');
  b.post('test', 'Bitti', 'done');
  const view = buildOverview(b).view;
  expect(view.running_summary).toContain('1/2 tamamlandı');
  expect(view.attention[0].title).toBe('@search engellendi');
  expect(view.attention[0].why).toBe('Seçici eksik');
  expect(view.workstreams.find(w => w.state === 'blocked')?.owners).toEqual(['search']);
  b.languageMode = 'en';
  const english = buildOverview(b).view;
  expect(english.running_summary).toContain('1/2 done');
  expect(english.attention[0]).toMatchObject({ title: '@search blocked', why: 'Seçici eksik' });
  b.languageMode = 'auto';
  expect(buildOverview(b).view.running_summary).toBe(view.running_summary);
  b.record({ type: 'dispatch', state: 'pending', goal: 'Search for the missing selector' });
  expect(b.language).toBe('en');
  b.languageMode = 'tr';
  expect(b.language).toBe('tr');
  b.languageMode = 'auto';
  b.record({ type: 'dispatch', state: 'pending', goal: 'Yeni pencere' });
  expect(b.language).toBe('tr');
});

test('a plan must cover assigned workers, once per task list and once across one to six groups', () => {
  const board = team('dev', 'qa');
  const group = { id: 'audit', title: 'Audit', goal: 'Verify', tasks: ['qa'] };
  const layout = { ...group, id: 'layout', tasks: ['dev'] };
  const valid = { goal: { title: 'Goal', line: 'Outcome' }, tasks: { dev: 'Fix', qa: 'Audit' }, threads: [group, layout] };
  for (const bad of [
    { ...valid, tasks: { dev: 'Fix' } },
    { ...valid, tasks: { ...valid.tasks, monitor: 'No' } },
    { ...valid, threads: [{ ...group, id: '../x' }, layout] },
    { ...valid, threads: [{ ...group, id: layout.id }, layout] },
    { ...valid, threads: [{ ...group, tasks: ['qa', 'dev'] }, layout] },
    { ...valid, threads: [] },
  ]) expect(() => setPlan(board, bad)).toThrow();
  expect(board.plan).toBeUndefined();
  setPlan(board, valid);
  board.post('qa', 'Checked', 'done');
  board.post('dev', 'Waiting on resources', 'blocked');
  board.narration = { as_of_seq: 2, running_summary: 'Pending resources' };
  const { plan, view } = buildOverview(board);
  expect(plan).toEqual(valid);
  expect(view.running_summary).toBe('Pending resources');
  expect(view.threads[0].id).toBe('layout');
  expect(view.threads[0].attention).toEqual([view.attention[0].id]);
  board.update(member('extra'));
  board.post('dev', 'Resources arrived', 'working');
  const next = buildOverview(board, { now: 2 }).view;
  expect(next.running_summary).not.toBe(view.running_summary);
  expect(next.attention).toEqual([]);
  expect(next.threads.flatMap(t => t.workstreams)).toHaveLength(3);
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const seven = team(...names);
  expect(() => setPlan(seven, {
    goal: valid.goal, tasks: Object.fromEntries(names.map(name => [name, name])),
    threads: names.map(id => ({ ...group, id, tasks: [id] })),
  })).toThrow();
});

test('staleness uses public activity and stops after completion; a new run supersedes an old stage', () => {
  const board = team('dev');
  board.post('dev', 'Started', 'working').post.time = 2;
  expect(nextStaleAt(board, 2)).toBe(180_002);
  expect(nextStaleAt(board, 180_002)).toBe(Infinity);
  const snapshot = () => buildOverview(board, { now: 102, staleMs: 100 }).view;
  expect(snapshot().workstreams[0].stale).toBe(true);
  expect(snapshot().attention[0].kind).toBe('stuck');
  board.record({ type: 'complete' });
  expect(snapshot().completed).toBe(true);
  expect(snapshot().attention).toEqual([]);
  expect(nextStaleAt(board, 2)).toBe(Infinity);
  expect(snapshot().workstreams[0].state).toBe('active');
  board.record({ type: 'resume' });
  board.post('dev', 'Reported', 'done').post.time = 100;
  expect(nextStaleAt(board, 100)).toBe(Infinity);
  expect(snapshot().workstreams[0].state).toBe('done');
  board.update({ ...member('dev'), started: 101, state: 'working' });
  expect(snapshot().workstreams[0].state).toBe('active');
});

test('a task boundary excludes stale blockers, chatter, handoff mentions and narration until reassignment', () => {
  const board = team('dev', 'qa');
  board.post('dev', 'Previous delivery', 'done');
  board.post('qa', 'Previous blocker', 'blocked');
  board.post('coordinator', '@dev delivered; @qa documented risk', 'done', 'final');
  board.record({ type: 'complete' });
  board.record({ type: 'resume' });
  const current = () => buildOverview(board).view;
  expect(current().running_summary).toContain('1/2 done');
  expect(current().attention[0].why).toBe('Previous blocker');
  board.record({ type: 'dispatch', state: 'pending', goal: 'Next task' });
  board.record({ type: 'narration', narration: { as_of_seq: 3, running_summary: 'Previous delivery' } });
  expect(current().workstreams).toEqual([]);
  expect(current().running_summary).not.toContain('Previous delivery');
  board.post('qa', 'Unsolicited old report', 'blocked');
  board.post('coordinator', '@dev second delivery; ask @qa later', undefined, 'brief');
  expect(overviewWorkers(board).map(w => w.name)).toEqual(['dev']);
  board.post('dev', 'Delivered again', 'done');
  board.post('coordinator', '@qa verify @dev', undefined, 'brief');
  expect(current().running_summary).toContain('1/2 done');
  expect(current().attention).toEqual([]);
  board.post('qa', 'Verified', 'done');
  board.post('coordinator', '@dev another change');
  const next = current();
  expect(next.running_summary).toContain('1/2 done');
  const reused = next.workstreams.find(w => w.owners[0] === 'dev')!;
  expect(reused.title).toBe('another change');
  expect(reused.state).toBe('queued');
  expect(reused.refs).toEqual([{ member: 'dev' }, { seq: 9 }]);
  board.record({ type: 'dispatch', state: 'pending', goal: 'New goal' });
  board.post('coordinator', '@qa audit');
  expect(overviewWorkers(board).map(w => w.name)).toEqual(['qa']);
  expect(buildOverview(board).plan.tasks).toEqual({ qa: 'audit' });
  expect(board.posts[0].body).toBe('Previous delivery');
});

test('completion cannot mark a parked reassignment done using the previous delivery', () => {
  const board = team('dev');
  board.post('coordinator', '@dev Inspect', undefined, 'brief');
  board.post('dev', 'Inspected', 'done');
  board.post('coordinator', '@dev Implement');
  board.record({ type: 'complete' });
  const { view } = buildOverview(board);
  expect(view.workstreams[0]).toMatchObject({
    state: 'queued', title: 'Implement', refs: [{ member: 'dev' }, { seq: 3 }],
  });
  expect(view.running_summary).toContain('0/1 done');
});

test('attention points to a stage-bearing explanation rather than subsequent chatter', () => {
  const board = team('dev');
  for (const stage of ['blocked', 'failed', 'review'] as const) {
    const { post } = board.post('dev', `Evidence for ${stage}\nPrivate remainder`, stage);
    board.post('dev', 'Thanks for the note.');
    const attention = buildOverview(board).view.attention[0];
    expect(attention.why).toBe(`Evidence for ${stage}`);
    expect(attention.refs[1]).toEqual({ seq: post.id });
  }
});

test('reminders preserve reports; closing a follow-up requires the exact original delivery citation', () => {
  for (const accepted of [true, false]) {
    const board = team('chain', 'qa');
    board.post('coordinator', '@chain Inspect', undefined, 'brief');
    board.post('chain', 'Inspected', 'done');
    board.post('qa', 'Verified', 'done');
    board.post('coordinator', 'Thanks @qa');
    board.post('coordinator', '@all Keep going');
    const current = () => buildOverview(board).view;
    expect(current().running_summary).toBe('2/2 done');
    board.post('coordinator', '@chain Implement');
    board.post('chain', 'Read-only', 'blocked');
    board.post('coordinator', '@all Send updates');
    expect(current().now.chain).toBe('blocked');
    board.post('coordinator', accepted ? '@chain Inspection #2 accepted, stand by. @qa Thanks.' : '@chain See #3 and #20');
    board.post('coordinator', '@all Keep going');
    board.record({ type: 'complete' });
    const view = current();
    if (accepted) {
      expect(view.running_summary).toBe('Completed · 2/2 done');
      expect(view.threads[0].now).toBe('2/2 done');
      expect(view.workstreams[0].title).toBe('Inspect');
      expect(view.workstreams[0].refs).toEqual([{ member: 'chain' }, { seq: 2 }]);
    } else {
      expect(view.running_summary).toBe('Completed · 1/2 done · 1 blocked');
      expect(view.attention[0].why).toBe('Read-only');
    }
  }
});

const png = Buffer.from('89504e470d0a1a0a', 'hex');
const shot = (path: string) => `Screenshot: ${path} | caption`;

test('reel requires current assignment before the shot; later assignment never makes an earlier shot public', () => {
  const root = temp();
  const before = join(root, 'before.png');
  const after = join(root, 'after.png');
  writeFileSync(before, png);
  writeFileSync(after, png);
  const board = team('ui', 'qa');
  board.post('coordinator', '@ui Previous', undefined, 'brief');
  board.record({ type: 'dispatch', state: 'pending', goal: 'Next' });
  board.post('coordinator', '@qa Next; ask @ui if needed', undefined, 'brief');
  board.post('ui', shot(before));
  const frames = () => buildOverview(board, { imageRoots: [root] }).view.reel.frames;
  expect(frames()).toEqual([]);
  board.post('coordinator', '@ui First view');
  expect(frames()).toEqual([]);
  board.post('ui', shot(after));
  board.post('coordinator', '@ui Another view');
  expect(frames()).toEqual([{ path: after, seq: 5, caption: 'caption' }]);
});

test('the reel accepts only structured current worker lines and the latest 24 distinct valid images', () => {
  const root = temp();
  const dir = join(root, 'shots');
  mkdirSync(dir);
  const outside = join(root, 'outside.png');
  writeFileSync(outside, png);
  symlinkSync(outside, join(dir, 'escape.png'));
  writeFileSync(join(dir, 'fake.png'), 'not a png');
  writeFileSync(join(dir, 'big.png'), png);
  truncateSync(join(dir, 'big.png'), 8 * 1024 * 1024 + 1);
  const valid = join(dir, 'before frame.png');
  writeFileSync(valid, png);
  const board = team('dev');
  board.update({ ...member('narrator'), narrator: true });
  for (const role of ['coordinator', 'monitor']) board.post(role, shot(valid));
  board.apply({ type: 'post', post: { id: 3, time: 1, author: 'narrator', body: shot(valid), to: [] } });
  const bad = [outside, 'relative.png', ...['escape.png', 'fake.png', 'big.png', 'missing.jpg'].map(n => join(dir, n))];
  board.post('dev', [...bad.map(shot), `inline ${shot(valid)}`, `Screenshot: ${valid}`].join('\n'));
  const frames = () => buildOverview(board, { imageRoots: [dir] }).view.reel.frames;
  expect(frames()).toEqual([]);
  board.post('dev', `Tested\n${shot(valid)}`);
  expect(buildOverview(board).view.reel.frames).toEqual([]);
  expect(frames()).toEqual([{ seq: 5, path: valid, caption: 'caption' }]);
  expect(buildOverview(board, { imageRoots: [join(root, 'missing'), dir] }).view.reel.frames).toEqual(frames());
  for (let i = 0; i < 25; i++) {
    const path = join(dir, `${i}.png`);
    writeFileSync(path, png);
    board.post('dev', shot(path));
  }
  board.post('dev', `Screenshot: ${join(dir, '23.png')} | ${'𐐀'.repeat(100)}`);
  const reel = frames();
  expect(reel).toHaveLength(24);
  expect(new Set(reel.map(f => f.path)).size).toBe(24);
  expect(reel[0].seq).toBe(7);
  expect(reel.at(-1)?.seq).toBe(31);
  expect([...reel.at(-1)!.caption]).toHaveLength(80);
  board.record({ type: 'dispatch', state: 'pending', goal: 'Next' });
  expect(frames()).toEqual([]);
});

test('R5: reread the checked image descriptor, rejecting links and changed signatures or size', () => {
  const root = temp();
  const outside = join(temp(), 'other.png');
  writeFileSync(outside, Buffer.concat([png, Buffer.from('outside')]));
  const path = join(root, 'shot.png');
  writeFileSync(path, png);
  const b = team('dev');
  b.post('dev', shot(path));
  const frame = buildOverview(b, { imageRoots: [root] }).view.reel.frames[0];
  expect(readFrame(frame.path, root)).toEqual({ type: 'image/png', bytes: png });
  rmSync(path);
  symlinkSync(outside, path);
  expect(readFrame(frame.path, root)).toBeUndefined();
  rmSync(path);
  writeFileSync(path, 'not a png');
  expect(readFrame(frame.path, root)).toBeUndefined();
  writeFileSync(path, png);
  truncateSync(path, 8 * 1024 * 1024 + 1);
  expect(readFrame(frame.path, root)).toBeUndefined();
  const sub = join(root, 'sub');
  mkdirSync(sub);
  writeFileSync(join(sub, 'ok.png'), png);
  const alias = join(root, 'alias');
  symlinkSync(sub, alias);
  b.post('dev', shot(join(alias, 'ok.png')));
  expect(buildOverview(b, { imageRoots: [root] }).view.reel.frames).toEqual([]);
  expect(readFrame(join(sub, 'ok.png'), alias)).toBeUndefined();
});

test('JPEG and WebP signatures must match their extensions even with content beyond the header', () => {
  const root = temp();
  for (const [file, type, bytes] of [
    ['a.JPG', 'image/jpeg', Buffer.from('ffd8ff00', 'hex')],
    ['b.jpeg', 'image/jpeg', Buffer.from('ffd8ff00', 'hex')],
    ['c.webp', 'image/webp', Buffer.from('RIFF....WEBPpayload')],
  ] as const) {
    const path = join(root, file);
    writeFileSync(path, bytes);
    expect(readFrame(path, root)).toEqual({ type, bytes });
    writeFileSync(path, png);
    expect(readFrame(path, root)).toBeUndefined();
  }
});

test('atomic exports are private and isolated by session and swarm, even across failed writes', () => {
  const root = temp();
  const board = team('dev');
  const first = buildOverview(board);
  const dir = writeOverview(root, 'session', 'run', first);
  expect(dir).toBe(overviewDir(root, 'session', 'run'));
  for (const [session, run] of [['session', 'other'], ['other', 'run'], ['../', '../../escape']]) {
    const other = writeOverview(root, session, run, first);
    expect(other).not.toBe(dir);
    expect(other.startsWith(root)).toBe(true);
  }
  expect(() => overviewDir('relative', 'a', 'b')).toThrow();
  const view = join(dir, 'view.json');
  const plan = join(dir, 'plan.json');
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  for (const file of [plan, view]) expect(statSync(file).mode & 0o777).toBe(0o600);
  const inode = statSync(view).ino;
  const planInode = statSync(plan).ino;
  board.post('dev', 'Fixed', 'done');
  const second = buildOverview(board);
  writeOverview(root, 'session', 'run', second);
  expect(statSync(view).ino).not.toBe(inode);
  expect(JSON.parse(readFileSync(view, 'utf8'))).toEqual(second.view);
  expect(statSync(plan).ino).toBe(planInode);
  expect(JSON.parse(readFileSync(plan, 'utf8'))).toEqual(second.plan);
  const tooBig = '字'.repeat(22_000);
  expect(() => writeOverview(root, 'session', 'run', { ...second, view: { ...second.view, headline: tooBig } })).toThrow();
  expect(() => writeOverview(root, 'session', 'run', { ...second, plan: { ...second.plan, tasks: { dev: tooBig } } })).toThrow();
  expect(JSON.parse(readFileSync(view, 'utf8'))).toEqual(second.view);
  rmSync(view);
  mkdirSync(view);
  expect(() => writeOverview(root, 'session', 'run', second)).toThrow();
  expect(readdirSync(dir).sort()).toEqual(['plan.json', 'view.json']);
  symlinkSync(dir, join(root, 'link'));
  expect(() => writeOverview(root, 'link', 'bad', second)).toThrow();
  expect(existsSync(join(dir, 'bad'))).toBe(false);
});

test('overview marks interrupted restored workers distinctly in both languages and drops the mark when cleared', () => {
  const board = new Board();
  board.languageMode = 'tr';
  board.record({ type: 'start', id: 's', title: 'T', goal: 'Goal' });
  const base: Member = { name: 'dev', brief: 'b', model: 'p/m', level: 'off', cwd: '/p', state: 'waiting', stage: 'waiting', cursor: 0, started: 1, activity: '', interrupted: true };
  board.update({ ...base, name: 'coordinator', interrupted: false });
  board.update(base);
  expect(buildOverview(board).view.now.dev).toBe('kesildi');
  board.languageMode = 'en';
  expect(buildOverview(board).view.now.dev).toBe('interrupted');
  board.update({ ...base, interrupted: false });
  expect(buildOverview(board).view.now.dev).not.toBe('interrupted');
});

test('budget helpers and overview attention surface role and team budget brakes in TR and EN', () => {
  expect(budgetStatusText(undefined, 'en')).toBe('');
  expect(budgetStatusText({ scope: 'role', metric: 'tokens', used: 50000, limit: 50000 }, 'tr'))
    .toBe('bütçe duraklatması (rol token 50000/50000)');
  expect(budgetStatusText({ scope: 'role', metric: 'tokens', used: 50000, limit: 50000 }, 'en'))
    .toBe('budget paused (role tokens 50000/50000)');
  expect(budgetStatusText({ scope: 'team', metric: 'turns', used: 12, limit: 10 }, 'tr'))
    .toBe('bütçe duraklatması (ekip tur 12/10)');
  expect(budgetStatusText({ scope: 'team', metric: 'turns', used: 12, limit: 10 }, 'en'))
    .toBe('budget paused (team turns 12/10)');

  expect(budgetProgressText({ tokens: undefined, maxTokens: undefined, turns: undefined, maxTurns: undefined }, 'en')).toBe('');
  expect(budgetProgressText({ tokens: { a: 1200, b: 300 }, maxTokens: 5000, turns: 2, maxTurns: 5 }, 'en'))
    .toBe('budget: tokens 1500/5000 · turns 2/5');
  expect(budgetProgressText({ tokens: { a: 1200 }, maxTokens: 5000, turns: undefined, maxTurns: undefined }, 'tr'))
    .toBe('bütçe: token 1200/5000');

  const board = team('dev');
  board.languageMode = 'tr';
  board.update({
    ...member('dev'),
    state: 'paused',
    budget: { scope: 'role', metric: 'tokens', used: 50000, limit: 50000 },
  });
  const trView = buildOverview(board).view;
  expect(trView.workstreams[0].note).toBe('bütçe duraklatması (rol token 50000/50000)');
  expect(trView.attention[0]).toMatchObject({ kind: 'failure', why: 'bütçe duraklatması (rol token 50000/50000)' });

  board.languageMode = 'en';
  const enView = buildOverview(board).view;
  expect(enView.workstreams[0].note).toBe('budget paused (role tokens 50000/50000)');
  expect(enView.attention[0]).toMatchObject({ kind: 'failure', why: 'budget paused (role tokens 50000/50000)' });
});
