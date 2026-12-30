import { afterEach, expect, jest, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { stripVTControlCharacters as plain } from 'node:util';
import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import { decodeMouse } from '@oh-my-pi/pi-tui/driver/input/mouse';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import { AgentDetail, trajectory } from '../src/agent-detail.ts';
import { beeSprite, graphicsSupported } from '../src/bees.ts';
import { Board } from '../src/board.ts';
import { mountControls, shortcut } from '../src/controls.ts';
import { BoardView, layout, widget } from '../src/ui.ts';

const privateHistory = [
  { role: 'user', content: 'Özel soru', timestamp: 1 },
  { role: 'assistant', content: [
    { type: 'thinking', thinking: 'hidden reasoning', thinkingSignature: 'hidden signature' },
    { type: 'text', text: 'Özel yanıt', textSignature: 'signature' },
    { type: 'toolCall', id: 'one', name: 'read', arguments: { path: 'src/蜂.ts' } },
    { type: 'toolCall', id: 'two', name: 'grep', arguments: { pattern: '蜂' } },
  ], timestamp: 2 },
  { role: 'toolResult', toolName: 'grep', toolCallId: 'two', isError: false, timestamp: 3,
    content: [{ type: 'text', text: 'match' }] },
  { role: 'toolResult', toolName: 'read', toolCallId: 'one', isError: true, timestamp: 4,
    content: [{ type: 'text', text: 'Result preview\nread failed\r\n\x1b[8munderlying text' }], details: { secret: 'internal details' } },
] as AgentMessage[];

const views: BoardView[] = [];
afterEach(() => { for (const view of views.splice(0)) view.dispose(); });
function fixture(graphics = false, focus?: 'agents') {
  const board = new Board();
  board.record({ type: 'start', title: 'Ödeme\x1b[2J', goal: 'İki boyutu doğrula\x07' });
  for (const name of ['coordinator', 'monitor', 'narrator', 'api', 'ui', 'test']) {
    board.update({ name, state: name === 'ui' ? 'working' : 'waiting', stage: 'waiting', started: Date.now(), cursor: 0,
      brief: `İş: ${name}`, tools: ['read', 'grep'], cwd: '', model: 'mock/demo', level: 'off', activity: '',
      error: name === 'ui' ? 'raw failure' : undefined });
  }
  board.plan = { goal: { title: 'Ödemeyi yenile', line: 'Mobil ekranlar' },
    tasks: { api: 'Tekle', ui: 'Form', test: 'Doğrula' }, threads: [
      { id: 'api', title: 'İstekler', goal: '', tasks: ['api'] },
      { id: 'form', title: 'Mobil form', goal: '', tasks: ['ui', 'test'] },
    ] };
  board.post('api', 'Hazır', 'done');
  board.post('ui', 'Güncelliyorum\nİkinci satır', 'working');
  board.post('test', '@ui Seçici?\x1b[2J\u202e\x07' + '界'.repeat(200), 'blocked');
  board.narration = { running_summary: 'Seçici bekleniyor', as_of_seq: 3 };
  board.record({ type: 'history', name: 'ui', messages: privateHistory });
  let height = 36, closed = false, changes = 0;
  const view = new BoardView(board, { rows: () => height, graphics, focus,
    close: () => { closed = true; }, refresh: () => { changes++; } });
  views.push(view);
  const screen = (width = 120, rows = 36) => {
    height = rows;
    const lines = view.render(width);
    expect(lines.length).toBe(rows);
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      expect(line.replace(/\x1b\[[\d;]*m/g, '')).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
    }
    return plain(lines.join('\n'));
  };
  return { board, view, screen, press: (...keys: string[]) => { for (const key of keys) view.handleInput(key); },
    get closed() { return closed; }, get changes() { return changes; } };
}

test('switching language updates narrow and wide panels without translating public or private text', () => {
  const { board, screen, press } = fixture();
  expect(screen()).toContain('Genel bakış');
  board.languageMode = 'en';
  board.refresh();
  expect(screen(44, 12)).toContain('Messages');
  for (const width of [90, 91, 92]) expect(screen(width).trimEnd()).toMatch(/Esc(?: back)?$/);
  expect(screen()).toContain('Overview · 1/3 complete · 1 blocker');
  expect(screen()).toContain('Güncelliyorum');
  expect(plain(widget(board, 120))).toContain('1 working · 3 messages');
  press('k', 'o');
  expect(screen()).toContain('Agent › ui');
  press('\x0f');
  const detail = screen();
  expect(detail).toContain('Local history · 4 steps');
  expect(detail).toContain('Input · Özel soru');
  expect(detail).toContain('Error');
  expect(detail).not.toMatch(/hidden reasoning|internal details/);
  board.languageMode = 'tr';
  board.refresh();
  expect(screen()).toContain('Yerel geçmiş · 4 adım');
});

test('narrow or short screens keep just the focused panel and fit Unicode into terminal cells', () => {
  expect(layout(44, 28)).toBe('focus');
  expect(layout(120, 8)).toBe('focus');
  expect(layout(120, 36)).toBe('columns');
  for (const graphics of [false, true]) {
    const { screen, board } = fixture(graphics);
    for (const [w, h] of [[1, 1], [8, 2], [20, 7], [44, 20], [53, 35], [54, 14], [68, 25], [120, 36]]) {
      const frame = screen(w, h);
      if (w < 54 || h < 14) expect(frame).not.toMatch(/Genel bakış|Ekip/);
      const status = widget(board, w);
      expect(visibleWidth(status)).toBeLessThanOrEqual(w);
      expect(plain(status)).not.toMatch(/[\n\r\x07]|Özel|raw failure/);
    }
    expect(plain(widget(board, 120))).toMatch(/1\/3.*1 engel/);
  }
});

test('grouped progress prioritizes the blocker and keeps worker counts independent of observers', () => {
  const { board, screen } = fixture();
  board.languageMode = 'tr';
  const full = screen();
  expect(full).toMatch(/Ödemeyi yenile.*Mobil ekranlar/);
  expect(full).toMatch(/1\/3 tamamlandı.*1 engel/);
  expect(full).toMatch(/Mobil form.*1?0\/2.*test.*#3[\s\S]*İstekler.*1\/1/);
  expect(full).toContain('Seçici bekleniyor');
  expect(full).toMatch(/Ekip[\s\S]*Mesajlar[\s\S]*› #3[\s\S]*Mesaj · #3/);
  expect(full).not.toMatch(/Özel|raw failure|hidden|signature|internal details/);
  expect(screen(54, 20)).toMatch(/Mobil form.*#3/);
  board.post('test', 'Çözüldü', 'done');
  expect(screen()).not.toMatch(/Seçici bekleniyor|1 engel/);
  board.record({ type: 'dispatch', state: 'pending', goal: 'Yeni pencere' });
  expect(screen()).not.toContain('Genel bakış');
  board.post('coordinator', '@ui Yeniden bak');
  expect(screen()).toMatch(/Yeni pencere[\s\S]*0\/1 tamamlandı/);
  expect(screen()).not.toContain('Mobil form');
});

test('navigation pins the post number across resize, live traffic, zoom, filters and local detail', () => {
  const f = fixture();
  const { screen, press, board } = f;
  screen();
  press('k');
  board.post('api', 'Dördüncü');
  expect(screen(44, 20)).toContain('› #2');
  press('\r');
  expect(screen(44, 20)).toMatch(/Mesaj · #2[\s\S]*İkinci satır/);
  press('\x1b', 'p');
  const filtered = screen();
  expect(filtered).toMatch(/Genel bakış[\s\S]*Dördüncü[\s\S]*Mesajlar · 1–2 \/ 2 · @ui[\s\S]*› #2[\s\S]*#3/);
  expect(filtered.split('Mesajlar')[1]).not.toContain('Dördüncü');
  press('z');
  expect(screen()).not.toMatch(/Genel bakış|Ekip/);
  press('\x1b', 'o');
  expect(screen()).toMatch(/ui[\s\S]*İş: ui[\s\S]*read, grep[\s\S]*Özel soru[\s\S]*Özel yanıt/);
  press('\x1b');
  expect(screen()).toContain('› #2');
  press('p', 'f');
  expect(screen()).toContain('› #4');
  press('\x1b[A', '\x1b[B', 'j');
  expect(screen()).toContain('› #4');
  press('\x1b');
  expect(f.closed).toBe(true);
  f.view.dispose();
  const calls = f.changes;
  board.post('api', 'Kapandı');
  expect(f.changes).toBe(calls);
});

test('retired members are hidden, can be shown last, and keep their posts and detail', () => {
  const { board, screen, press } = fixture(false, 'agents');
  screen(44, 20);
  press('j');
  expect(screen(44, 20)).toMatch(/› api/);
  board.update({ ...board.members.get('api')!, state: 'killed' });
  expect(screen(44, 20)).toMatch(/› coordinator/);
  expect(screen(44, 20)).not.toContain('api');
  press('x', 'G');
  expect(screen(44, 20)).toMatch(/› api.*×/);
  press('\r');
  expect(screen()).toContain('İş: api');
  press('\x1b', '\t');
  expect(screen(44, 20)).toContain('Hazır');
});

test('trajectory pairs interleaved results by call ID, omits hidden blocks and folds locally', () => {
  const steps = trajectory(privateHistory);
  expect(steps.map(s => s.kind)).toEqual(['input', 'reply', 'tool', 'tool']);
  expect(steps[2].result).toBe('error');
  expect(steps[2].expanded).toContain('Result preview\nread failed');
  expect(steps[3].expanded).toContain('match');
  expect(JSON.stringify(steps)).not.toMatch(/reasoning|signature|internal details|\\u001b/);
  const { press, screen } = fixture();
  press('k', 'o');
  expect(screen()).toMatch(/× read\(path: src\/蜂.ts\)/);
  expect(screen()).not.toContain('Result preview');
  press('\x1b[1;5F', 'k', ' ');
  expect(screen()).toContain('Result preview');
  press('\x0f');
  expect(screen()).toMatch(/Result preview[\s\S]*match/);
  press('j', '\x0f');
  expect(screen(44, 9)).toContain('› × read');
  expect(screen()).not.toContain('Result preview');
  for (const [w, h] of [[32, 12], [22, 7], [8, 2]]) screen(w, h);
});

test('only visible busy sprites request 200ms redraws and close releases the timer', () => {
  jest.useFakeTimers();
  try {
    const text = fixture();
    text.screen();
    const f = fixture(true);
    const before = f.view.render(120);
    jest.advanceTimersByTime(199);
    expect(f.changes).toBe(0);
    jest.advanceTimersByTime(1);
    expect(text.changes).toBe(0);
    text.view.dispose();
    expect(f.changes).toBe(1);
    expect(f.view.render(120)).not.toEqual(before);
    f.press('z');
    f.screen();
    jest.advanceTimersByTime(400);
    expect(f.changes).toBe(1);
    f.press('z');
    f.board.update({ ...f.board.members.get('ui')!, state: 'waiting' });
    const waiting = f.view.render(120);
    const idle = f.changes;
    jest.advanceTimersByTime(400);
    expect(f.changes).toBe(idle);
    expect(f.view.render(120)).toEqual(waiting);
    f.board.update({ ...f.board.members.get('ui')!, state: 'working' });
    f.screen();
    f.view.dispose();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test('time alone refreshes stale overview without polling idle or hidden panels', () => {
  jest.useFakeTimers();
  try {
    const f = fixture();
    // Keep the active task on its own row, not behind the group's blocker.
    f.board.plan = undefined;
    expect(f.screen()).not.toContain('Güncel değil');
    jest.advanceTimersByTime(179999);
    expect(f.changes).toBe(0);
    jest.advanceTimersByTime(1);
    expect(f.changes).toBe(1);
    expect(f.screen()).toContain('Güncel değil');
    f.board.post('ui', 'İşlem sürüyor', 'working');
    expect(f.screen()).not.toContain('Güncel değil');
    f.press('z');
    f.screen();
    const before = f.changes;
    jest.advanceTimersByTime(180000);
    expect(f.changes).toBe(before);
    f.press('z');
    expect(f.screen()).toContain('Güncel değil');
    f.view.dispose();
  } finally {
    jest.useRealTimers();
  }
});

test('unplanned teams show all workers when tall and follow roster selection in limited space', () => {
  const { board, press, screen } = fixture();
  board.plan = undefined;
  for (let i = 1; i <= 9; i++) {
    const name = `worker-${i}`;
    board.update({ ...board.members.get('test')!, name, brief: `Görev ${i}` });
  }
  const tall = screen(120, 54).split('Ekip')[0];
  expect(tall.split('\n').filter(row => row.includes('■'))).toHaveLength(12);
  expect(tall).toContain('worker-9');
  expect(screen(80, 20).split('Ekip')[0]).toMatch(/test.*Engel #3/);
  press('\t', 'G');
  expect(screen(80, 20).split('Ekip')[0]).toContain('worker-9');
});

test('wheel moves one focused item even over another pane and across a multi-column roster', () => {
  const { board, view, press, screen } = fixture(true);
  const wheel = (code: number) => view.handleMouse(decodeMouse(`\x1b[<${code};1;1M`)!);
  screen();
  expect(wheel(64)).toBe(true);
  expect(screen()).toContain('› #2');
  board.post('api', 'New traffic');
  expect(wheel(65)).toBe(true);
  expect(screen()).toContain('› #3');
  press('\t');
  expect(screen()).toContain('› coordinator');
  wheel(65);
  expect(screen()).toContain('› api');
  expect(wheel(66)).toBe(false);
  expect(wheel(0)).toBe(false);
  wheel(64);
  expect(screen()).toContain('› coordinator');
  press('\t');
  expect(screen(44, 14)).toContain('› #3');
});

test('wheel scrolls the selected message by a line without changing the selected post', () => {
  const { board, view, press, screen } = fixture();
  board.post('ui', Array.from({ length: 24 }, (_, i) => `row ${i + 1}`).join('\n'));
  press('\r');
  const first = () => screen(44, 10).match(/Mesaj · #4[^\n]*\n\s*row (\d+)/)?.[1];
  expect(first()).toBe('1');
  view.handleMouse(decodeMouse('\x1b[<65;1;1M')!);
  expect(first()).toBe('2');
  view.handleMouse(decodeMouse('\x1b[<64;44;10M')!);
  expect(first()).toBe('1');
});

test('shortcuts respect remaps, shadowed extension chords, release events and paste', () => {
  expect(shortcut('\x1bs', () => ({ kind: 'keybinding', keybindings: ['app.btw.fold'] }))).toBe('board');
  expect(shortcut('\x1b[115;3u', () => undefined)).toBe('board');
  expect(shortcut('\x1b[120;3u', () => undefined)).toBe('hide');
  for (const key of ['\x1bs', '\x1bx']) {
    expect(shortcut(key, () => ({ kind: 'extension', extensionPath: '/other' }))).toBeUndefined();
    expect(shortcut(key, () => ({ kind: 'keybinding', keybindings: ['app.btw.fold', 'app.retry'] }))).toBeUndefined();
    expect(shortcut(key, () => ({ kind: 'keybinding', keybindings: ['app.btw.fold'], extensionPath: '/other' }))).toBeUndefined();
  }
  for (const input of ['s', '\x1b[115;3:3u', '\x1b[120;3:2u', '\x1b[200~\x1bs\x1b[201~']) {
    expect(shortcut(input, () => undefined)).toBeUndefined();
  }
});

test('a hidden idle tray returns on a new post, never on a redraw or after disposal', () => {
  const { board } = fixture();
  let input: Parameters<ExtensionContext['ui']['onTerminalInput']>[0] | undefined;
  let visible = false;
  const release = mountControls(board, {
    onTerminalInput(handler) { input = handler; return () => { input = undefined; }; },
    setWidget(_key, content) { visible = content !== undefined; },
  }, () => undefined, () => true, () => { throw new Error('unexpected board'); });
  expect(visible).toBe(true);
  expect(input!('\x1bx')).toBeUndefined();
  expect(visible).toBe(true);
  board.update({ ...board.members.get('ui')!, state: 'waiting' });
  expect(input!('\x1bx')).toEqual({ consume: true });
  expect(visible).toBe(false);
  board.record({ type: 'title', title: 'Still hidden' });
  expect(visible).toBe(false);
  board.post('ui', 'New report');
  expect(visible).toBe(true);
  input!('\x1bx');
  release();
  board.post('ui', 'No longer active');
  expect(visible).toBe(false);
  expect(input).toBeUndefined();
});

test('page-down continues at the next visible message line, never at a screen-sized offset', () => {
  const { board, press, screen } = fixture();
  board.post('ui', Array.from({ length: 110 }, (_, i) => `satır ${i + 1}`).join('\n'));
  press('\r');
  const page = () => [...screen(120, 36).split('Mesaj · #4')[1].matchAll(/satır (\d+)/g)].map(m => Number(m[1]));
  const first = page();
  expect(first[0]).toBe(1);
  press('\x1b[6~');
  expect(page()[0]).toBe(first.at(-1)! + 1);
  press('\x1b[5~');
  expect(page()).toEqual(first);
});

test('compact group rows align two-digit scores and reserve room for long blocker names', () => {
  const { board, screen } = fixture();
  const names = Array.from({ length: 7 }, (_, i) => `dev${i}`);
  const owner = 'long-worker-name-for-the-layout';
  for (const name of [...names, owner]) {
    board.update({ ...board.members.get('test')!, name });
    board.post(name, 'Verified', 'done');
  }
  board.post('test', 'Done', 'done');
  board.post('ui', 'Done', 'done');
  board.post(owner, 'Bekliyor', 'blocked');
  board.plan!.threads[1].tasks.push(...names, owner);
  for (const name of [...names, owner]) board.plan!.tasks[name] = name;
  for (const width of [54, 68, 80, 120]) {
    const rows = screen(width, 42).split('\n').filter(line => line.includes('■'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/■{10}  9\/10 +long.* Engel #14/);
    expect(rows[1]).toMatch(/■ +1\/1/);
    expect(visibleWidth(rows[0].split('9/10')[0])).toBe(visibleWidth(rows[1].split('1/1')[0]));
  }
});

test('agent run time ends at the first transition out of working, not a later cursor update', () => {
  const { board } = fixture();
  const member = { ...board.members.get('ui')!, state: 'waiting' as const, started: 1000 };
  board.update(member);
  const entry = (time: number, state: 'working' | 'waiting') => ({
    timestamp: new Date(time).toISOString(), type: 'custom', customType: 'omp-swarm.v1',
    data: { type: 'member', member: { ...member, state } },
  });
  const ctx = { sessionManager: { getBranch: () => [
    entry(1000, 'working'), entry(5000, 'waiting'), entry(65000, 'waiting'),
  ] } } as unknown as ExtensionContext;
  const detail = new AgentDetail(board, 'ui', ctx);
  expect(plain(detail.render(100, 36).join('\n'))).toMatch(/bekliyor · 4 sn · 4 adım/);
});

test('board and local agent detail show interrupted marks and last checkpoint name and summary', () => {
  const { board, screen } = fixture();
  const dev = board.members.get('ui')!;
  board.update({ ...dev, interrupted: true });
  board.record({ type: 'history', name: 'ui', messages: [
    { role: 'toolResult', toolName: 'checkpoint', content: [{ type: 'text', text: 'ok' }],
      details: { anchor: { name: 'impl-part', summary: 'Parser kısmen yazıldı' } }, timestamp: 1 } as never,
  ] });
  expect(screen(120, 52)).toContain('kesildi');
  const detail = plain(new AgentDetail(board, 'ui', undefined).render(140, 40).join('\n'));
  expect(detail).toContain('kesildi');
  expect(detail).toContain('impl-part');
  expect(detail).toContain('Parser kısmen yazıldı');

  board.languageMode = 'en';
  expect(screen(120, 52)).toContain('interrupted');
  expect(plain(new AgentDetail(board, 'ui', undefined).render(140, 40).join('\n'))).toContain('Last checkpoint: impl-part');

  board.update({ ...board.members.get('ui')!, interrupted: false });
  expect(screen(120, 52)).not.toContain('interrupted');
});

test('board cards show compact labeled tokens on the status row without cutting into the member name budget', () => {
  const { board, screen } = fixture(true);
  for (const m of board.members.values()) board.update({ ...m, tokens: undefined });
  const offsets = new Map<number, number>();
  for (const width of [84, 105]) offsets.set(width, screen(width, 52).split('\n').find(line => line.includes('coordinator'))!.indexOf('coordinator'));
  for (const m of board.members.values()) board.update({ ...m, tokens: { [m.model]: 12345 } });
  for (const width of [84, 105]) {
    const tr = screen(width, 52);
    expect(tr).toContain('token 12,3k');
    const after = tr.split('\n').find(line => line.includes('coordinator'));
    expect(after?.indexOf('coordinator')).toBe(offsets.get(width)!);
  }
  // Unreported tokens render nothing on cards.
  for (const m of board.members.values()) board.update({ ...m, tokens: undefined });
  expect(screen(105, 52)).not.toContain('token 12');
  board.languageMode = 'en';
  board.update({ ...board.members.get('coordinator')!, tokens: { model: 12345 } });
  expect(screen(105, 52)).toContain('token 12.3k');
});

test('board cards and agent detail show reported tokens and quota vs busy labels in both languages', () => {
  const { board, screen } = fixture();
  const ui = board.members.get('ui')!;
  board.update({ ...ui, tokens: { 'mock/demo': 42 }, limit: { kind: 'quota', model: 'mock/demo', until: Date.now() + 60_000 } });
  expect(screen(120, 52)).toContain('42');
  const detail = new AgentDetail(board, 'ui', undefined);
  const frame = plain(detail.render(120, 40).join('\n'));
  expect(frame).toContain('bildirilen token: mock/demo 42');
  expect(frame).toContain('kota doldu (mock/demo)');

  board.languageMode = 'en';
  const enDetail = new AgentDetail(board, 'ui', undefined);
  const enFrame = plain(enDetail.render(120, 40).join('\n'));
  expect(enFrame).toContain('reported tokens: mock/demo 42');
  expect(enFrame).toContain('quota exhausted (mock/demo)');
  board.update({ ...ui, tokens: undefined, limit: { kind: 'busy', model: 'mock/demo', until: Date.now() + 30_000 } });
  expect(plain(new AgentDetail(board, 'ui', undefined).render(120, 40).join('\n'))).toContain('temporary wait (mock/demo)');
});

test('small cards retain the model version and mention the last public post independently', () => {
  const { board, screen } = fixture(true);
  board.update({ ...board.members.get('ui')!, model: 'provider/claude-sonnet-5-6' });
  const roster = screen(90, 52).split('Ekip')[1].split('Mesajlar')[0];
  expect(roster).toContain('sonnet-5-6');
  expect(roster).toContain('son mesaj #2');
});

test('agent details show the current public assignment, actual permissions and distinct historical calls', () => {
  const { board } = fixture();
  board.plan = undefined;
  board.post('coordinator', '@ui original assignment', undefined, 'brief');
  board.post('ui', 'done', 'done');
  board.post('coordinator', '@ui inspect the new layout');
  const detail = new AgentDetail(board, 'ui', undefined, () => ['read_board', 'swarm_wait']);
  const text = plain(detail.render(100, 36).join('\n'));
  expect(text).toContain('inspect the new layout');
  expect(text).not.toContain('İş: ui');
  expect(text).toContain('Yetkili: read_board, swarm_wait');
  expect(text).toContain('Kullanılan: read, grep');
  const observer = new AgentDetail(board, 'monitor', undefined, () => ['read_board', 'post_to_board', 'swarm_wait']);
  expect(plain(observer.render(100, 36).join('\n'))).toContain('Yetkili: read_board, post_to_board, swarm_wait');
});

test('overview shows only captions and numbers for validated screenshot paths', () => {
  const { board } = fixture();
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-project-'));
  const root = mkdtempSync(join(tmpdir(), 'swarm-reel-'));
  try {
    const path = join(root, 'before.png');
    const project = join(cwd, 'project.png');
    for (const file of [path, project]) writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
    board.post('ui', `Screenshot: ${path} | Önce`);
    board.post('ui', `Screenshot: ${project} | Proje`);
    function overview(overviewDir?: string) {
      const view = new BoardView(board, { ctx: { cwd } as ExtensionContext, overviewDir, graphics: false,
        rows: () => 36, close() {}, refresh() {} });
      views.push(view);
      return plain(view.render(120).join('\n')).split('Ekip')[0];
    }
    const approved = overview(root);
    expect(approved).toContain('#4 Önce');
    expect(approved).not.toContain('#5 Proje');
    expect(approved).not.toContain(path);
    expect(overview()).not.toContain('Görsel');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('graphic terminals show colored sprites, distinct wings and a stationary waiting pose', () => {
  expect(graphicsSupported({ TERM: 'xterm-kitty' })).toBe(true);
  expect(graphicsSupported({ TERM: 'xterm-kitty', PI_FORCE_IMAGE_PROTOCOL: 'none' })).toBe(false);
  expect(beeSprite(1, 1)).not.toEqual(beeSprite(1, 2));
  expect(beeSprite(0, 0)).not.toEqual(beeSprite(1, 0));
  expect(fixture(true).screen()).toMatch(/[▀▄][\s\S]*coordinator.*♛/);
  expect(fixture(false).screen()).not.toMatch(/[▀▄]/);
});

test('AgentDetail shows isolated copy branch and /swarm diff hint only for isolated copy workers', () => {
  const { board } = fixture();
  const mainCtx = { cwd: '/repo', sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
  board.update({ ...board.members.get('ui')!, cwd: '/tmp/copy-ui', branch: 'omp-swarm-ui-abc', integrator: 'coordinator' });
  board.update({ ...board.members.get('api')!, cwd: '/repo', integrator: undefined });

  const trDetail = plain(new AgentDetail(board, 'ui', mainCtx).render(120, 40).join('\n'));
  expect(trDetail).toContain('Çalışma kopyası: omp-swarm-ui-abc');
  expect(trDetail).toContain('/swarm diff @ui');

  board.languageMode = 'en';
  const enDetail = plain(new AgentDetail(board, 'ui', mainCtx).render(120, 40).join('\n'));
  expect(enDetail).toContain('Working copy: omp-swarm-ui-abc');
  expect(enDetail).toContain('/swarm diff @ui');

  const sharedDetail = plain(new AgentDetail(board, 'api', mainCtx).render(120, 40).join('\n'));
  expect(sharedDetail).not.toContain('/swarm diff @api');
});

test('BoardView pressing d opens copy diff with conflict preview for isolated copy workers and main diff otherwise', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-ui-diff-')));
  const mainCwd = join(root, 'main');
  const copyCwd = join(root, 'copy');
  const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=disabled-hooks', ...args,
  ], { cwd, encoding: 'utf8' });
  try {
    mkdirSync(mainCwd, { recursive: true });
    gitIn(mainCwd, 'init', '-q');
    writeFileSync(join(mainCwd, 'a.txt'), 'base\n');
    gitIn(mainCwd, 'add', '.');
    gitIn(mainCwd, 'commit', '-qm', 'init');
    gitIn(mainCwd, 'worktree', 'add', '-q', '-b', 'omp-swarm-ui-copy', copyCwd, 'HEAD');
    writeFileSync(join(mainCwd, 'a.txt'), 'main dirty\n');
    writeFileSync(join(copyCwd, 'a.txt'), 'copy dirty\n');

    const { board } = fixture();
    board.languageMode = 'en';
    board.update({ ...board.members.get('ui')!, cwd: copyCwd, branch: 'omp-swarm-ui-copy', integrator: 'coordinator' });
    board.update({ ...board.members.get('api')!, cwd: mainCwd, integrator: undefined });

    let rendered = '';
    let settled = Promise.withResolvers<void>();
    const ctx = {
      mode: 'tui',
      cwd: mainCwd,
      ui: {
        notify() {},
        async custom(factory: (ui: { size(): { rows: number }; requestRender(): void }, t: unknown, k: unknown, done: () => void) => { render(w: number): string[] }) {
          const instance = factory({ size: () => ({ rows: 14 }), requestRender() {} }, {}, {}, () => {});
          rendered = plain(instance.render(100).join('\n'));
        },
      },
    } as unknown as ExtensionContext;

    const view = new BoardView(board, {
      rows: () => 36, graphics: false, focus: 'agents', ctx, close() {},
      refresh() { if (rendered) settled.resolve(); },
    });
    views.push(view);
    view.render(120);
    // Roster order: coordinator, api, monitor, narrator, test, ui -> jump to `ui` (isolated copy).
    view.handleInput('G');
    view.handleInput('d');
    await settled.promise;
    expect(rendered).toContain('@ui · Changes');
    expect(rendered).toContain('Merge preview: 1 conflict');
    expect(rendered).toContain('a.txt');

    // Switch to posts pane and select post #2 (authored by `ui`) -> still opens `ui`'s copy diff.
    rendered = '';
    settled = Promise.withResolvers<void>();
    view.handleInput('\t');
    view.handleInput('k');
    view.handleInput('d');
    await settled.promise;
    expect(rendered).toContain('@ui · Changes');
    expect(rendered).toContain('Merge preview: 1 conflict');

    // Move to post #1 (authored by `api`, shared main cwd) and press `d` -> main diff without copy label/banner.
    rendered = '';
    settled = Promise.withResolvers<void>();
    view.handleInput('k');
    view.handleInput('d');
    await settled.promise;
    expect(rendered).toContain('Changes · 1 file');
    expect(rendered).not.toContain('Merge preview');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('board rows, cards, and agent detail display budget progress, gold budget brake and /swarm resume hint in TR and EN', () => {
  const { board, screen } = fixture(false);
  const ui = board.members.get('ui')!;
  board.update({
    ...ui,
    state: 'paused',
    tokens: { 'mock/demo': 5000 },
    maxTokens: 5000,
    turns: 3,
    maxTurns: 4,
    budget: { scope: 'role', metric: 'tokens', used: 5000, limit: 5000 },
  });

  const trCompact = screen(160, 52);
  expect(trCompact).toContain('bütçe duraklatması (rol token 5000/5000)');
  expect(trCompact).toContain('bütçe: token 5000/5000 · tur 3/4');

  const trDetail = plain(new AgentDetail(board, 'ui', undefined).render(140, 40).join('\n'));
  expect(trDetail).toContain('bütçe: token 5000/5000 · tur 3/4');
  expect(trDetail).toContain('bütçe duraklatması (rol token 5000/5000) · /swarm resume @ui');

  board.languageMode = 'en';
  const enCompact = screen(160, 52);
  expect(enCompact).toContain('budget paused (role tokens 5000/5000)');
  expect(enCompact).toContain('budget: tokens 5000/5000 · turns 3/4');

  const enDetail = plain(new AgentDetail(board, 'ui', undefined).render(140, 40).join('\n'));
  expect(enDetail).toContain('budget: tokens 5000/5000 · turns 3/4');
  expect(enDetail).toContain('budget paused (role tokens 5000/5000) · /swarm resume @ui');

  // Card mode surfaces budget brake in gold on row 4.
  const cards = fixture(true);
  cards.board.languageMode = 'en';
  cards.board.update({
    ...cards.board.members.get('ui')!,
    state: 'paused',
    tokens: { 'mock/demo': 5000 },
    maxTokens: 5000,
    budget: { scope: 'team', metric: 'turns', used: 8, limit: 8 },
  });
  const cardScreen = cards.screen(140, 52);
  expect(cardScreen).toContain('budget paused (team turns');
});
