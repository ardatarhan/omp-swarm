import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { observer, type Board, type Post } from './board.ts';
import { t, type Language } from './language.ts';
import { readFrame, type Overview } from './overview.ts';

export type Source = { board: Board; overview(): Overview; overviewDir?: string };
export type StartWebOptions = { port?: number; token?: string };
export type WebServer = { url: string; port: number; token: string; update(): void; close(): Promise<void> };

type PublicPost = Pick<Post, 'id' | 'author' | 'body' | 'time' | 'to' | 'stage'>;
const assets: Record<string, [string, string]> = {
  '': ['index.html', 'text/html'],
  'app.js': ['app.js', 'text/javascript'],
  'style.css': ['style.css', 'text/css'],
};
const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const closeHeaders = { ...headers, Connection: 'close' };

// Apply this to derived titles, notes and captions too. Public prose is not a secret store.
function textProjection(language: Language) {
  const screenshot = t(language, '[Görüntü]', '[Screenshot]');
  return (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ')
    .replace(/[\p{Cf}\p{Cc}]/gu, c => c === '\n' ? c : '')
    .replace(/```[\s\S]*?(?:```|$)/g, '[…]')
    .replace(/@coordinator\s+Paused:[\s\S]*/i, '@coordinator Paused')
    .replace(/Screenshot:[^\n]*/gi, screenshot)
    .replace(/^ *(?:\$ |(?:bash|sh|cmd|powershell) ).*/gim, '[…]')
    .replace(/([`"'])(?:[a-z][\w+.-]*:\/\/|file:|[a-z]:[\\/]|\\\\|\.{1,2}[\\/]|~?\/)[^\n]*?\1/gi, '[…]')
    // Unquoted file names may contain spaces; a word boundary isn't a safe end.
    .replace(/\b(?:[a-z][\w+.-]*:\/\/|file:|[a-z][\w+.-]*%3a%2f)[^\n]*/gi, '[…]')
    .replace(/(?<![\w./])(?:-[a-z]+)?(?:[a-z]:[\\/]|\\\\|\.{1,2}[\\/]|~?\/|%2f|%5c)(?=\S)[^\n]*/gi, '[…]');
}

export function publicPosts(board: Board): PublicPost[] {
  const publicText = textProjection(board.language);
  const start = Math.max(board.taskAfter, board.posts.length - 80);
  return board.posts.slice(start).map(({ id, author, body, time, to, stage }) => ({
    id, author: publicText(author), body: publicText(body).slice(0, 1000).replace(/[\ud800-\udbff]$/, ''),
    time, to: to.map(publicText), stage,
  }));
}

function snapshot(source: Source, frameUrl: (path: string, seq: number) => string) {
  const { board } = source;
  const { language } = board;
  const publicText = textProjection(language);
  const { view } = source.overview();
  const frames = view.reel.frames.map(({ path, caption, seq }) => ({
    url: frameUrl(path, seq), caption: publicText(caption), seq,
  }));
  const members = board.roster.map(({ name, state, group, tokens, turns, maxTokens, maxTurns, budget, limit, interrupted: interruptedMember }) => {
    const current = view.workstreams.find(w => w.owners.includes(name))?.state;
    const stage = current === 'active' ? 'working' : !current || current === 'queued' ? 'waiting' : current;
    const remaining = limit?.until !== undefined ? limit.until - Date.now() : undefined;
    return {
      name: publicText(name), state, stage, group: group && publicText(group), observer: observer(name),
      interrupted: !board.done && !board.completed && !observer(name) && name !== 'coordinator' && interruptedMember === true,
      // Never expose raw member.activity or limit fields from private turns; only sanitized token totals, caps and cooldowns.
      tokens: tokens && Object.keys(tokens).length ? Object.fromEntries(Object.entries(tokens).map(([k, v]) => [publicText(k), v])) : undefined,
      turns: typeof turns === 'number' && Number.isFinite(turns) && turns > 0 ? turns : undefined,
      maxTokens: typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : undefined,
      maxTurns: typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0 ? maxTurns : undefined,
      budget: budget
        ? { scope: budget.scope, metric: budget.metric, used: budget.used, limit: budget.limit }
        : undefined,
      limit: limit && (remaining === undefined || remaining > 0)
        ? { kind: limit.kind, model: publicText(limit.model), remainingSeconds: remaining !== undefined ? Math.ceil(remaining / 1000) : undefined }
        : undefined,
    };
  });
  const posts: (PublicPost & Pick<Post, 'brief' | 'final'>)[] = publicPosts(board);
  const links = new Map<string, { from: string; to: string; count: number }>();
  for (const [i, post] of posts.entries()) {
    const original = board.posts[board.posts.length - posts.length + i];
    if (original.brief) post.brief = true;
    if (original.final) post.final = true;
    const from = post.author;
    for (const to of post.to) {
      if (from === to) continue;
      const key = `${from}:${to}`;
      const edge = links.get(key);
      if (edge) edge.count++;
      else links.set(key, { from, to, count: 1 });
    }
  }
  const meta = {
    totalPosts: Math.max(0, board.posts.length - board.taskAfter), shownPosts: posts.length,
    stopped: board.done, completed: board.completed,
  };

  // Explicit projection: never forward board/member state, arbitrary fields or image paths.
  const ref = ({ member, seq }: { member?: string; seq?: number }) => ({ member: member && publicText(member), seq });
  const copy = ({ title, line }: { title: string; line: string }) => ({ title: publicText(title), line: publicText(line) });
  const projection = {
    version: view.version, as_of_seq: view.as_of_seq, updated_at: view.updated_at, completed: view.completed,
    goal: copy(view.goal), headline: publicText(view.headline), running_summary: publicText(view.running_summary),
    narrated: !board.done && !board.completed && view.as_of_seq > board.taskAfter &&
      view.as_of_seq === board.posts.at(-1)?.id && board.narration?.as_of_seq === view.as_of_seq,
    threads: view.threads.map(({ id, title, goal, now, workstreams, attention }) => ({
      id: publicText(id), title: publicText(title), goal: publicText(goal), now: publicText(now),
      workstreams: workstreams.map(publicText), attention: attention.map(publicText),
    })),
    workstreams: view.workstreams.map(({ id, title, owners, state, note, short, refs, stale }) => ({
      id: publicText(id), title: publicText(title), owners: owners.map(publicText), state,
      note: publicText(note), short: copy(short), refs: refs.map(ref), stale,
    })),
    attention: view.attention.map(({ id, kind, severity, title, why, short, refs }) => ({
      id: publicText(id), kind, severity, title: publicText(title), why: publicText(why),
      short: copy(short), refs: refs.map(ref),
    })),
    reel: { frames },
  };
  return JSON.stringify({ language, view: projection, members, posts, edges: [...links.values()], meta });
}

async function listen(handler: RequestListener, port: number, language: Language) {
  const server = createServer(handler);
  const listening = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error(t(language, 'Yerel panel adresi alınamadı', 'Could not get the local dashboard address'));
  }
  return { server, port: address.port };
}

export async function startWeb(source: Source, options: StartWebOptions = {}): Promise<WebServer> {
  const token = options.token && /^[a-f0-9]{48}$/.test(options.token) ? options.token : randomBytes(24).toString('hex');
  const prefix = `/${token}/`;
  const imageKey = randomBytes(32);
  const frameUrl = (path: string, seq: number) =>
    `image-${createHmac('sha256', imageKey).update(`${seq}:${path}`).digest('hex').slice(0, 32)}`;
  const streams = new Set<ServerResponse>();
  let previous = '';
  let message = '';
  let pending: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  let host = '';

  function send(res: ServerResponse, data: string) {
    // A stalled browser must not accumulate snapshots in the host process.
    if (res.writableLength > 512 * 1024) res.destroy();
    else res.write(data);
  }

  function refresh() {
    const json = snapshot(source, frameUrl);
    const key = json.replace(/"updated_at":"[^"]*"/, '');
    if (key === previous) return;
    previous = key;
    message = `data: ${json}\n\n`;
    for (const stream of streams) send(stream, message);
  }

  function update() {
    if (closing || pending || !streams.size) return;
    pending = setTimeout(() => {
      pending = undefined;
      if (streams.size) refresh();
    }, 50).unref();
  }

  function subscribe(res: ServerResponse) {
    refresh();
    res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8' });
    streams.add(res);
    res.once('close', () => streams.delete(res));
    send(res, message);
  }

  function serveImage(route: string, res: ServerResponse) {
    // Only the current reel supplies paths. Validate again, even for a cached overview.
    const frame = source.overview().view.reel.frames.find(f =>
      f.seq > source.board.taskAfter && frameUrl(f.path, f.seq) === route);
    const image = frame && source.overviewDir && readFrame(frame.path, source.overviewDir);
    if (!image) return res.writeHead(404, closeHeaders).end();
    res.writeHead(200, { ...closeHeaders, 'Content-Type': image.type }).end(image.bytes);
  }

  const handleRequest: RequestListener = (req, res) => {
    const { origin, 'sec-fetch-site': site } = req.headers;
    if (!host || req.headers.host !== host || (origin !== undefined && origin !== `http://${host}`) ||
        (site !== undefined && site !== 'same-origin' && site !== 'none')) {
      return res.writeHead(403, closeHeaders).end();
    }
    if (req.method !== 'GET') return res.writeHead(405, { ...closeHeaders, Allow: 'GET' }).end();
    if (req.url === '/favicon.ico') return res.writeHead(204, closeHeaders).end();
    if (!req.url?.startsWith(prefix)) return res.writeHead(404, closeHeaders).end();
    const route = req.url.slice(prefix.length);
    if (route === 'favicon.ico') return res.writeHead(204, closeHeaders).end();
    if (route === 'events') return subscribe(res);
    if (/^image-[0-9a-f]{32}$/.test(route)) return serveImage(route, res);
    if (!Object.hasOwn(assets, route)) return res.writeHead(404, closeHeaders).end();
    const asset = assets[route];
    try {
      const file = new URL(`../web/${asset[0]}`, import.meta.url);
      const language = source.board.language;
      const body = route ? readFileSync(file) : readFileSync(file, 'utf8')
        .replace('{{language}}', language)
        .replace('{{connecting}}', t(language, 'Bağlanıyor…', 'Connecting…'))
        .replace('{{access}}', t(language, 'Salt okunur', 'Read-only'))
        .replace('{{noscript}}', t(language, "Canlı panoyu görmek için JavaScript'i etkinleştir.", 'Enable JavaScript to see the live dashboard.'));
      res.writeHead(200, { ...closeHeaders, 'Content-Type': `${asset[1]}; charset=utf-8` }).end(body);
    } catch {
      res.writeHead(500, closeHeaders).end();
    }
  };

  const preferred = options.port && Number.isInteger(options.port) && options.port > 0 && options.port <= 65535
    ? options.port : 0;
  const { server, port } = await listen(handleRequest, preferred, source.board.language).catch((error: NodeJS.ErrnoException) => {
    if (!preferred || (error.code !== 'EADDRINUSE' && error.code !== 'EACCES')) throw error;
    return listen(handleRequest, 0, source.board.language);
  });
  host = `127.0.0.1:${port}`;
  server.unref();
  const unsubscribe = source.board.subscribe(update);
  const heartbeat = setInterval(() => {
    for (const stream of streams) send(stream, ': ping\n\n');
  }, 15_000).unref();

  return {
    url: `http://${host}${prefix}`, port, token, update,
    close() {
      if (closing) return closing;
      unsubscribe();
      clearInterval(heartbeat);
      clearTimeout(pending);
      closing = once(server, 'close').then(() => undefined);
      server.close();
      for (const stream of streams) stream.end();
      streams.clear();
      server.closeAllConnections();
      return closing;
    },
  };
}
