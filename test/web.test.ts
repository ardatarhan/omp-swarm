import { afterEach, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { publicPosts, startWeb, type WebServer } from '../src/web.ts';
import { Board } from '../src/board.ts';
import { buildOverview } from '../src/overview.ts';

const servers: WebServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-dashboard-'));
  dirs.push(dir);
  return dir;
}

async function setup() {
  const dir = tempDir();
  const board = new Board();
  board.record({ type: 'start', title: 'Düzeni düzelt', goal: 'İncele /workspace/local-marker' });
  for (const name of ['coordinator', 'dev', 'qa', 'monitor', 'narrator']) {
    board.update({
      name, model: 'model-marker', level: 'off', cwd: '/private/cwd-marker', stage: 'waiting', state: 'waiting',
      brief: 'Denetle /private/brief-marker', cursor: 0, started: Date.now(), activity: 'tool-marker', error: 'error-marker',
      paths: ['/private/role-marker'], skills: ['/private/skill-marker'], narrator: name === 'narrator',
    });
  }
  board.history.set('qa', [
    { role: 'user', content: 'private-marker', timestamp: 0 },
    {
      role: 'assistant', api: 'openai-completions', provider: 'local', model: 'loopback',
      content: [
        { type: 'text', text: 'reply-marker' },
        { type: 'toolCall', id: '1', name: 'read', arguments: { path: '/file/argument-marker' } },
      ],
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse', timestamp: 1,
    },
    { role: 'toolResult', toolName: 'read', toolCallId: '1', timestamp: 2, isError: false,
      content: [{ type: 'text', text: 'output-marker' }] },
  ]);
  const build = () => buildOverview(board, { imageRoots: [dir] });
  let cached = build();
  const source = { board, overviewDir: dir, overview: () => cached };
  const server = await startWeb(source);
  servers.push(server);
  function update() {
    cached = build();
    server.update();
  }
  return { board, source, dir, server, url: server.url, update };
}

async function subscribe(url: string) {
  const response = await fetch(`${url}events`, {
    signal: AbortSignal.timeout(4000), headers: { Origin: new URL(url).origin },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toContain('text/event-stream');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async () => {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf('\n\n');
    const event = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    expect(event).toStartWith('data: ');
    return JSON.parse(event.slice(6));
  };
}

test('web önceki görevdeki mesajı göstermez; uzun iletileri sınırlar', () => {
  const board = new Board();
  board.posts.push({ id: 1, author: 'ui', body: 'eski', time: 1, to: [] });
  board.taskAfter = 1;
  board.posts.push({ id: 2, author: 'ui', body: 'yeni', time: 2, to: [] });
  expect(publicPosts(board).map(p => p.body)).toEqual(['yeni']);
  board.posts.push({ id: 3, author: 'ui', body: 'ş'.repeat(1001), time: 3, to: [] });
  expect(publicPosts(board).at(-1)?.body).toBe('ş'.repeat(1000));
});

test('dashboard serves only the loopback capability URL and same-origin read-only assets', async () => {
  const { server, url } = await setup();
  expect(url).toBe(`http://127.0.0.1:${server.port}/${server.token}/`);
  expect(server.token).toMatch(/^[a-f0-9]{48}$/);
  for (const [route, mime] of [['', 'text/html'], ['app.js', 'text/javascript'], ['style.css', 'text/css']]) {
    const response = await fetch(url + route);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain(mime);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    expect(await response.text()).not.toContain('-marker');
  }
  const { origin } = new URL(url);
  expect((await fetch(origin)).status).toBe(404);
  expect((await fetch(`${origin}/wrong/events`)).status).toBe(404);
  expect((await fetch(`${origin}/favicon.ico`)).status).toBe(204);
  expect((await fetch(`${url}favicon.ico`)).status).toBe(204);
  expect((await fetch(`${url}view.json`)).status).toBe(404);
  expect((await fetch(url, { method: 'POST' })).status).toBe(405);
  expect((await fetch(`${url}events`, { headers: { Origin: 'https://example.invalid' } })).status).toBe(403);
  expect((await fetch(url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  const [response] = await once(get(url, { headers: { host: 'localhost' } }), 'response');
  response.resume();
  expect(response.statusCode).toBe(403);
});

test('dashboard follows language changes without changing posts or exposing screenshot paths', async () => {
  const { board, url, update } = await setup();
  board.languageMode = 'en';
  board.post('dev', '@qa İncele `Görüntü`\nScreenshot: /private/image-marker.png | caption-marker');
  update();
  const page = await (await fetch(url)).text();
  expect(page).toContain('<html lang="en">');
  expect(page).toContain('Connecting…');
  expect(page).toContain('Read-only');
  expect(page).not.toContain('Bağlanıyor');
  const next = await subscribe(url);
  const english = await next();
  expect(english.language).toBe('en');
  expect(english.posts[0].body).toBe('@qa İncele `Görüntü`\n[Screenshot]');
  expect(JSON.stringify(english)).not.toContain('-marker');

  board.languageMode = 'tr';
  update();
  const turkish = await next();
  expect(turkish.language).toBe('tr');
  expect(turkish.posts[0].body).toBe('@qa İncele `Görüntü`\n[Görüntü]');
  expect(JSON.stringify(turkish)).not.toContain('-marker');
  const reloaded = await (await fetch(url)).text();
  expect(reloaded).toContain('<html lang="tr">');
  expect(reloaded).toContain('Bağlanıyor…');
  expect(reloaded).toContain('Salt okunur');
});

test('initial and live snapshots omit private state, commands, old posts and paths across the projection', async () => {
  const { board, url, update } = await setup();
  board.post('qa', '@dev old task', 'done');
  board.record({ type: 'dispatch', state: 'pending', goal: 'Kontrol /workspace/local-marker' });
  board.post('coordinator', [
    '@dev 2/3 düzeni kontrol et ./private/relative-marker',
    '../private/parent-marker', '-I/Users/alice/include-marker', '/workspace/assignment-marker',
  ].join('\n'), undefined, 'brief');
  board.post('dev', '@coordinator Paused: legacy-marker', 'failed');
  board.post('dev', '@qa bak `C:\\win-marker\\folder`\n$ command-marker\nScreenshot: /private/image-marker.png | caption-marker');
  update();
  const next = await subscribe(url);
  const data = await next();
  expect(JSON.stringify(data)).not.toMatch(/-marker|old task|Screenshot:/);
  expect(data.view.as_of_seq).toBe(4);
  expect(data.members).toContainEqual(expect.objectContaining({ name: 'qa', stage: 'waiting', observer: false }));
  for (const name of ['monitor', 'narrator']) {
    expect(data.members).toContainEqual(expect.objectContaining({ name, observer: true }));
  }
  expect(data.posts[0].brief).toBe(true);
  expect(data.posts[0].body).toContain('2/3 düzeni kontrol et');
  expect(data.posts[1]).not.toHaveProperty('brief');
  expect(data.meta).toEqual({ totalPosts: 3, shownPosts: 3, stopped: false, completed: false });
  expect(data.edges).toEqual([
    { from: 'coordinator', to: 'dev', count: 1 },
    { from: 'dev', to: 'coordinator', count: 1 },
    { from: 'dev', to: 'qa', count: 1 },
  ]);
  update(); // Timestamp-only refresh must not enqueue another event.
  await delay(100);
  board.post('qa', ['@dev yeni bilgi 12/24', './private/live-relative-marker', '../private/live-parent-marker',
    '-I/Users/alice/live-include-marker', '..\\folder\\live-win-marker', '-L/Users/alice/live-link-marker',
    '```text\nfence-marker\n```', 'file:///Users/url-marker',
    'https://localhost:9999/open?file=%2Fhome%2Fencoded-marker', 'Dosya: "/my folder/spaced-marker"',
    'Kaynak=/private/posix-marker', 'X:\\Temp\\drive-marker', '\\\\server\\unc-marker', '~/home-marker',
    'Çalışma alanı /Users/Full Name/space-marker', 'Belge: file:///Users/Full Name/file-marker',
    'İzinler: %2FUsers%2Fencoded-marker', 'Konum: C:\\Program Files\\folder-marker'].join('\n'), 'review');
  update();
  const live = await next();
  expect(live.posts.at(-1).body).toContain('yeni bilgi 12/24');
  expect(JSON.stringify(live)).not.toMatch(/-marker|old task|Screenshot:|file:|localhost/);
  board.post('coordinator', 'Denetim bitti', 'done', 'final');
  board.record({ type: 'complete' });
  update();
  const completed = await next();
  expect(completed.posts.at(-1).final).toBe(true);
  expect(completed.meta.completed).toBe(true);
  board.record({ type: 'resume' });
  update();
  expect((await next()).meta.completed).toBe(false);
  board.record({ type: 'finish' });
  update();
  expect((await next()).meta.stopped).toBe(true);
});

test('web member snapshot exposes reported token totals and active cooldowns without private fields or expired limits', async () => {
  const { board, url, update } = await setup();
  const qa = board.members.get('qa')!;
  board.update({ ...qa, tokens: { 'p/two': 30, 'p/one': 120 }, limit: { kind: 'busy', model: 'p/one', until: Date.now() + 60_000 } });
  const dev = board.members.get('dev')!;
  board.update({ ...dev, limit: { kind: 'quota', model: 'p/old', until: Date.now() - 1000 } });
  update();
  const next = await subscribe(url);
  const data = await next();
  const qaView = data.members.find((m: { name: string }) => m.name === 'qa');
  const devView = data.members.find((m: { name: string }) => m.name === 'dev');
  expect(qaView.tokens).toEqual({ 'p/one': 120, 'p/two': 30 });
  expect(qaView.limit).toMatchObject({ kind: 'busy', model: 'p/one' });
  expect(qaView.limit.remainingSeconds).toBeGreaterThan(0);
  expect(qaView.limit.remainingSeconds).toBeLessThanOrEqual(60);
  expect(devView.tokens).toBeUndefined();
  expect(devView.limit).toBeUndefined();
  expect(JSON.stringify(data)).not.toMatch(/-marker|PRIVATE/);
});

test('a fractional narration stays visible only for the current post sequence', async () => {
  const { board, url, update } = await setup();
  board.post('qa', '@dev Denetim başladı');
  board.record({ type: 'narration', narration: {
    as_of_seq: 1, running_summary: '2/3 görev tamamlandı, API yanıtı bekleniyor.',
  } });
  update();
  const next = await subscribe(url);
  const fresh = await next();
  expect(fresh.view.narrated).toBe(true);
  expect(fresh.view.running_summary).toBe('2/3 görev tamamlandı, API yanıtı bekleniyor.');
  board.post('dev', '@qa Yanıt geldi');
  update();
  const stale = await next();
  expect(stale.view.narrated).toBe(false);
  expect(stale.view.running_summary).not.toContain('API yanıtı bekleniyor');
});

test('coalesced SSE counts only links in the last 80 posts and closes all readers', async () => {
  const { board, url, server, update } = await setup();
  board.post('coordinator', '@dev çalış');
  update();
  const readers = await Promise.all([subscribe(url), subscribe(url)]);
  for (const next of readers) expect((await next()).posts).toHaveLength(1);
  for (let i = 0; i < 81; i++) {
    board.post('qa', `@dev @qa denetim ${i}`, 'review');
    server.update();
  }
  update();
  for (const next of readers) {
    const latest = await next();
    expect(latest.posts).toHaveLength(80);
    expect(latest.meta).toEqual({ totalPosts: 82, shownPosts: 80, stopped: false, completed: false });
    expect(latest.posts[0].body).toBe('@dev @qa denetim 1');
    expect(latest.posts.at(-1).body).toBe('@dev @qa denetim 80');
    expect(latest.edges).toEqual([{ from: 'qa', to: 'dev', count: 80 }]);
  }
  await Promise.all([server.close(), server.close()]);
  for (const next of readers) expect(await next()).toBeUndefined();
});

test('opaque frame URLs recheck cached files after replacement and expire with the task', async () => {
  const { board, dir, url, update } = await setup();
  const path = join(dir, 'private filename.png');
  const outside = join(tempDir(), 'outside.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const other = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=', 'base64');
  writeFileSync(path, png);
  writeFileSync(outside, other);
  board.post('dev', `Screenshot: ${path} | Yeni düzen\nScreenshot: ${outside} | Dışarıda`);
  update();
  const next = await subscribe(url);
  const data = await next();
  expect(JSON.stringify(data)).not.toMatch(/private filename|swarm-dashboard|Dışarıda/);
  expect(data.view.reel.frames).toHaveLength(1);
  const [frame] = data.view.reel.frames;
  expect(frame.caption).toBe('Yeni düzen');
  expect(frame.url).toMatch(/^image-[a-f0-9]{32}$/);
  const image = url + frame.url;
  const response = await fetch(image);
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe('image/png');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  unlinkSync(path);
  symlinkSync(outside, path);
  const denied = await fetch(image);
  expect([403, 404]).toContain(denied.status);
  expect(Buffer.from(await denied.arrayBuffer()).equals(other)).toBe(false);
  unlinkSync(path);
  writeFileSync(path, 'not a PNG');
  expect((await fetch(image)).status).toBe(404);
  writeFileSync(path, png);
  truncateSync(path, 8 * 1024 * 1024 + 1);
  expect((await fetch(image)).status).toBe(404);
  const within = join(dir, 'other.png');
  writeFileSync(within, png);
  unlinkSync(path);
  symlinkSync(within, path);
  expect((await fetch(image)).status).toBe(404);
  unlinkSync(path);
  writeFileSync(path, png);
  board.record({ type: 'dispatch', state: 'pending', goal: 'Yeni görev' });
  update();
  expect((await fetch(image)).status).toBe(404);
  expect((await next()).view.reel.frames).toEqual([]);
});

test('preferred URL survives reload, falls back on occupied ports and rejects weak tokens', async () => {
  const { source, server, url } = await setup();
  const { port, token } = server;
  await server.close();
  await expect(fetch(url)).rejects.toThrow();
  const reused = await startWeb(source, { port, token });
  servers.push(reused);
  expect(reused.url).toBe(url);
  const fallback = await startWeb(source, { port, token });
  servers.push(fallback);
  expect(fallback.port).not.toBe(port);
  expect(fallback.token).toBe(token);
  for (const running of [reused, fallback]) {
    expect((await fetch(running.url)).status).toBe(200);
    const next = await subscribe(running.url);
    expect((await next()).view.goal.title).toBe('Düzeni düzelt');
  }
  for (const weak of ['short-token', '../bad/token', 'A'.repeat(48), 'g'.repeat(48)]) {
    const sanitized = await startWeb(source, { port: 0, token: weak });
    servers.push(sanitized);
    expect(sanitized.token).toMatch(/^[a-f0-9]{48}$/);
    expect((await fetch(sanitized.url)).status).toBe(200);
  }
});

test('web member snapshot shows generic interrupted flag without checkpoint or private details and omits it when cleared', async () => {
  const { board, url, update } = await setup();
  const qa = board.members.get('qa')!;
  board.update({ ...qa, interrupted: true });
  board.history.set('qa', [{ role: 'user', content: 'PRIVATE-SECRET-XYZ', timestamp: 1, swarmPrivate: true } as never]);
  update();
  const next = await subscribe(url);
  const data = await next();
  const row = data.members.find((m: { name: string }) => m.name === 'qa');
  expect(row.interrupted).toBe(true);
  expect(JSON.stringify(data)).not.toContain('PRIVATE-SECRET-XYZ');
  board.update({ ...board.members.get('qa')!, interrupted: false });
  update();
  const data2 = await next();
  expect(data2.members.find((m: { name: string }) => m.name === 'qa').interrupted).toBe(false);
});

test('web member snapshot projects sanitized turns, caps, and budget brake without leaking arbitrary fields', async () => {
  const { board, url, update } = await setup();
  const qa = board.members.get('qa')!;
  board.update({
    ...qa,
    state: 'paused',
    tokens: { 'p/one': 5000 },
    turns: 3,
    maxTokens: 5000,
    maxTurns: 5,
    budget: { scope: 'role', metric: 'tokens', used: 5000, limit: 5000, extraSecret: 'secret-marker' } as unknown as NonNullable<typeof qa.budget>,
  });
  update();
  const next = await subscribe(url);
  const data = await next();
  const qaView = data.members.find((m: { name: string }) => m.name === 'qa');
  const devView = data.members.find((m: { name: string }) => m.name === 'dev');
  expect(qaView.turns).toBe(3);
  expect(qaView.maxTokens).toBe(5000);
  expect(qaView.maxTurns).toBe(5);
  expect(qaView.budget).toEqual({ scope: 'role', metric: 'tokens', used: 5000, limit: 5000 });
  expect(devView.turns).toBeUndefined();
  expect(devView.maxTokens).toBeUndefined();
  expect(devView.maxTurns).toBeUndefined();
  expect(devView.budget).toBeUndefined();
  expect(JSON.stringify(data)).not.toContain('secret-marker');

  // Clearing budget removes it from live updates.
  board.update({ ...board.members.get('qa')!, state: 'waiting', budget: undefined });
  update();
  const cleared = await next();
  expect(cleared.members.find((m: { name: string }) => m.name === 'qa').budget).toBeUndefined();
});
