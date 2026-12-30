import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { memberTokens, memberTurns, observer, type Board, type BudgetHit, type Member, type Post, type SwarmPlan } from "./board.ts";
import { observerBrief } from "./language.ts";

type Ref = { member?: string; seq?: number };
type Copy = { title: string; line: string };
type Workstream = {
  id: string;
  title: string;
  owners: string[];
  state: "queued" | "active" | "blocked" | "review" | "done" | "failed";
  note: string;
  short: Copy;
  refs: Ref[];
  stale: boolean;
};
type Attention = {
  id: string;
  kind: "failure" | "review" | "stuck";
  severity: "high" | "med";
  title: string;
  why: string;
  short: Copy;
  refs: Ref[];
};
type Frame = { path: string; seq: number; caption: string };
export type OverviewView = {
  version: 1;
  as_of_seq: number;
  updated_at: string;
  completed: boolean;
  goal: Copy;
  headline: string;
  running_summary: string;
  threads: { id: string; title: string; goal: string; now: string; workstreams: string[]; attention: string[] }[];
  workstreams: Workstream[];
  attention: Attention[];
  now: Record<string, string>;
  reel: { frames: Frame[] };
};
export type Overview = { plan: SwarmPlan; view: OverviewView };
export type Options = { now?: number; staleMs?: number; imageRoots?: readonly string[] };

const maxJsonBytes = 64 * 1024;

const tr = {
  done: "tamamlandı", active: "çalışıyor", blocked: "engellendi", failed: "başarısız",
  review: "incelemede", queued: "sırada", stale: "güncel değil", working: "çalışıyor",
  waiting: "bekliyor", paused: "duraklatıldı", killed: "çıkarıldı",
};

function clip(text: string, max: number) {
  const clean = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  if (clean.length <= max) return clean;
  // Look one unit past max surrogate pairs so a longer non-BMP string is still clipped.
  const chars = Array.from(clean.slice(0, max * 2 + 1));
  return chars.length <= max ? clean : chars.slice(0, max - 1).join("") + "…";
}

// Never copy multi-line reports, screenshot declarations or a raw member into the projection.
function excerpt(text: string, max: number) {
  const line = text.split(/\r?\n/).find((s) => s.trim() && !/^\s*Screenshot:/i.test(s));
  return clip(line ?? "", max);
}

type Progress = {
  firstAssignment?: number;
  assignment?: Post;
  latest?: Post;
  report?: Post;
  delivery?: { assignment?: Post; post: Post };
};

function coordinatorProgress(post: Post, name: string, previous: Progress | undefined, completed: boolean): Progress {
  const firstAssignment = previous?.firstAssignment ?? post.id;
  if (post.brief || !previous) return { firstAssignment, assignment: post };
  // Broadcasts and incidental mentions wake workers without reassigning them.
  if (/^@([\w-]+)/.exec(post.body)?.[1].toLowerCase() !== name) return previous;

  // A closing citation can accept an earlier delivery, but not somebody else's report.
  const { delivery, report } = previous;
  if (completed && report?.stage === "blocked" && delivery) {
    const citations = post.body.match(/#\d+/g);
    if (citations?.includes(`#${delivery.post.id}`))
      return { firstAssignment, assignment: delivery.assignment, latest: delivery.post, report: delivery.post, delivery };
    if (citations) return previous;
  }
  return post.to.length === 1 ? { firstAssignment, assignment: post, delivery } : previous;
}

// Replay public assignments rather than trusting a retained stage or private wake.
// A task boundary leaves previous posts available on the board but not in the new totals.
function currentProgress(board: Board) {
  const facts = new Map<string, Progress>();
  for (let i = board.taskAfter; i < board.posts.length; i++) {
    const post = board.posts[i];
    if (post.final) continue;
    if (post.author === "coordinator") {
      const targets = post.brief ? post.to.slice(0, 1) : post.to;
      for (const name of targets) facts.set(name, coordinatorProgress(post, name, facts.get(name), board.completed));
    } else {
      if (observer(post.author) || (board.taskAfter && !facts.has(post.author))) continue;
      const progress = facts.get(post.author) ?? {};
      progress.latest = post;
      if (post.stage) progress.report = post;
      if (post.stage === "done") progress.delivery = { assignment: progress.assignment, post };
      facts.set(post.author, progress);
    }
  }
  const workers = board.tasks.filter((m) => !board.taskAfter || facts.has(m.name));
  return { workers, facts };
}

export function overviewWorkers(board: Board) {
  return currentProgress(board).workers;
}

export function interruptedText(lang: 'tr' | 'en') {
  return lang === 'tr' ? 'kesildi' : 'interrupted';
}

export function reportedTokensText(tokens: Record<string, number> | undefined, lang: 'tr' | 'en') {
  const entries = Object.entries(tokens ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const value = entries.length ? entries.map(([model, n]) => `${model} ${n}`).join(', ')
    : lang === 'tr' ? 'bilinmiyor' : 'unknown';
  return `${lang === 'tr' ? 'bildirilen token' : 'reported tokens'}: ${value}`;
}

export function limitStatusText(limit: Member['limit'], lang: 'tr' | 'en', now = Date.now()) {
  if (!limit || (limit.until !== undefined && limit.until <= now)) return '';
  const seconds = limit.until !== undefined ? Math.max(0, Math.ceil((limit.until - now) / 1000)) : undefined;
  const label = limit.kind === 'quota' ? (lang === 'tr' ? 'kota doldu' : 'quota exhausted')
    : (lang === 'tr' ? 'geçici bekleme' : 'temporary wait');
  return `${label} (${limit.model})${seconds !== undefined ? ` · ${seconds}${lang === 'tr' ? ' sn' : 's'}` : ''}`;
}

export function budgetStatusText(budget: BudgetHit | undefined, lang: 'tr' | 'en') {
  if (!budget) return '';
  const scope = budget.scope === 'team' ? (lang === 'tr' ? 'ekip' : 'team') : (lang === 'tr' ? 'rol' : 'role');
  const metric = budget.metric === 'turns' ? (lang === 'tr' ? 'tur' : 'turns') : (lang === 'tr' ? 'token' : 'tokens');
  return lang === 'tr'
    ? `bütçe duraklatması (${scope} ${metric} ${budget.used}/${budget.limit})`
    : `budget paused (${scope} ${metric} ${budget.used}/${budget.limit})`;
}

export function budgetProgressText(
  member: Pick<Member, 'tokens' | 'maxTokens' | 'turns' | 'maxTurns' | 'budget'>,
  lang: 'tr' | 'en',
) {
  const parts: string[] = [];
  if (member.maxTokens !== undefined) {
    parts.push(`${lang === 'tr' ? 'token' : 'tokens'} ${memberTokens(member)}/${member.maxTokens}`);
  }
  if (member.maxTurns !== undefined) {
    parts.push(`${lang === 'tr' ? 'tur' : 'turns'} ${memberTurns(member)}/${member.maxTurns}`);
  }
  if (!parts.length) return '';
  return `${lang === 'tr' ? 'bütçe' : 'budget'}: ${parts.join(' · ')}`;
}

function assignedText(progress?: Progress) {
  return progress?.assignment?.body.replace(/^@[\w-]+\s+/, "");
}

/** Local details retain the complete assignment rather than the short dashboard title. */
export function currentAssignment(board: Board, member: Member) {
  if (member.name === "coordinator") return member.brief;
  if (member.name === "monitor" || member.name === "narrator") return observerBrief(board.language, member.name);
  return assignedText(currentProgress(board).facts.get(member.name)) ?? (board.taskAfter ? undefined : member.brief);
}

/** Validate against the current task, not every teammate retained in the roster. */
export function setPlan(board: Board, plan: SwarmPlan | undefined): string {
  const label = (text: string, limit: number) => typeof text === "string" && text.trim() && [...text].length <= limit;
  if (!plan?.goal || !label(plan.goal.title, 80) || !label(plan.goal.line, 140) ||
      !plan.tasks || !Object.values(plan.tasks).every(title => label(title, 80)) ||
      !Array.isArray(plan.threads) || plan.threads.length < 1 || plan.threads.length > 6 ||
      !plan.threads.every(t => /^[a-z0-9-]{1,40}$/.test(t.id) && label(t.title, 64) && label(t.goal, 120) &&
        Array.isArray(t.tasks) && t.tasks.length >= 1 && t.tasks.length <= 12)) {
    throw new Error("Provide a valid plan with goal, tasks and 1–6 threads");
  }
  const workers = overviewWorkers(board);
  const covers = (names: string[]) => names.length === workers.length && workers.every(w => names.includes(w.name));
  if (!covers(Object.keys(plan.tasks)) || !covers(plan.threads.flatMap(t => t.tasks))) {
    throw new Error("Plan must cover each current worker exactly once in tasks and threads: " + workers.map(w => w.name).join(", "));
  }
  if (new Set(plan.threads.map(t => t.id)).size !== plan.threads.length) throw new Error("Use unique plan thread IDs");
  if (JSON.stringify(board.plan) !== JSON.stringify(plan)) board.record({ type: "plan", plan });
  return "Overview plan updated.";
}

function projectPlan(board: Board, { workers, facts }: ReturnType<typeof currentProgress>): SwarmPlan {
  const input = board.plan;
  const goal = {
    title: excerpt(input?.goal.title || board.title || board.goal, 80),
    line: excerpt(input?.goal.line || board.goal, 140),
  };
  const tasks = Object.fromEntries(workers.map(({ name, brief }) => {
    const fallback = assignedText(facts.get(name)) ?? (board.taskAfter ? name : brief);
    const title = input && Object.hasOwn(input.tasks, name) ? input.tasks[name] : fallback;
    return [name, excerpt(title, 80) || name];
  }));
  // Keep explicit outcome groups after membership changes. Don't invent a taxonomy from worker names.
  const pending = new Set(Object.keys(tasks));
  const threads = (input?.threads ?? []).slice(0, 6).map((t) => ({
    id: t.id, title: clip(t.title, 64), goal: clip(t.goal, 120), tasks: t.tasks.filter((name) => pending.delete(name)),
  })).filter((t) => t.tasks.length);
  if (pending.size) {
    if (threads.length === 6) threads[5].tasks.push(...pending);
    else {
      let id = "t-goal";
      while (threads.some((t) => t.id === id)) id += "-1";
      threads.push({ id, title: goal.title, goal: goal.line, tasks: [...pending] });
    }
  }
  return { goal, tasks, threads };
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function stateOf(m: Member, report?: Post): Workstream["state"] {
  if (m.state === "paused") return "failed";
  // A new run can retain the previous stage until its first status post.
  if (m.state === "working" && (!report || m.started > report.time)) return "active";
  switch (report?.stage) {
    case "failed": case "done": case "blocked": case "review": return report.stage;
    case "working": return "active";
    default: return "queued";
  }
}

function summarize(streams: Workstream[], turkish: boolean) {
  if (!streams.length) return turkish ? "Atama bekleniyor" : "Awaiting assignments";
  const counts = { done: 0, active: 0, blocked: 0, failed: 0, review: 0, queued: 0 };
  for (const stream of streams) counts[stream.state]++;
  const parts = [`${counts.done}/${streams.length} ${turkish ? tr.done : "done"}`];
  for (const state of ["active", "blocked", "failed", "review", "queued"] as const) {
    if (counts[state]) parts.push(`${counts[state]} ${turkish ? tr[state] : state}`);
  }
  return parts.join(" · ");
}

function attentionFor(w: Workstream, turkish: boolean): Attention | undefined {
  const reason = w.stale ? "stale" : w.state;
  if (!["blocked", "failed", "review", "stale"].includes(reason)) return;
  const title = `@${w.owners[0]} ${turkish ? tr[reason] : reason}`;
  const why = w.stale ? (turkish ? "Yakın zamanda ortak güncelleme yok" : "No recent public update") : w.note;
  return {
    id: `att-${w.id.slice(3)}`, title, why, refs: w.refs, short: { title, line: clip(why, 64) },
    kind: reason === "failed" ? "failure" : reason === "review" ? "review" : "stuck",
    severity: reason === "failed" || reason === "blocked" ? "high" : "med",
  };
}

const staleMs = 180_000;

function lastActivity(m: Member, state: Workstream["state"], progress?: Progress) {
  if (state !== "active" && state !== "queued") return Infinity;
  return Math.max(m.started, (progress?.latest ?? progress?.assignment)?.time ?? 0);
}

export function nextStaleAt(board: Board, now = Date.now()): number {
  if (board.done || board.completed) return Infinity;
  const { workers, facts } = currentProgress(board);
  let next = Infinity;
  for (const m of workers) {
    const progress = facts.get(m.name);
    const at = lastActivity(m, stateOf(m, progress?.report), progress) + staleMs;
    if (at > now && at < next) next = at;
  }
  return next;
}

function workstream(m: Member, title: string, staleBefore: number, turkish: boolean, progress: Progress = {}): Workstream {
  const { report, latest, assignment } = progress;
  const state = stateOf(m, report);
  const last = latest ?? assignment;
  const stale = lastActivity(m, state, progress) <= staleBefore;
  const actionable = state === "blocked" || state === "review" || state === "failed";
  const evidence = actionable ? report : latest;
  const refs: Ref[] = [{ member: m.name }];
  const source = evidence ?? assignment;
  if (source) refs.push({ seq: source.id });
  if (report && report !== source) refs.push({ seq: report.id });
  const note = m.state === "paused"
    ? (m.budget ? budgetStatusText(m.budget, turkish ? "tr" : "en") : (turkish ? "Duraklatıldı" : "Paused"))
    : excerpt(evidence?.body ?? "", 140) || (turkish ? tr[state] : state);
  return {
    id: `ws-${digest(m.name)}`, owners: [m.name], state, stale, title, note, refs,
    short: { title: clip(title, 48), line: clip(note, 64) },
  };
}

function groupProgress(plan: SwarmPlan, workstreams: Workstream[], turkish: boolean) {
  const rank = { failure: 0, review: 1, stuck: 2 };
  const attention = workstreams.map(w => attentionFor(w, turkish)).filter((a) => a !== undefined)
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
  const threads = plan.threads.map(({ id, title, goal, tasks }) => {
    const group = workstreams.filter((w) => tasks.includes(w.owners[0]));
    const asks = attention.filter((a) => tasks.includes(a.refs[0].member!));
    const priority = asks.length ? 0 : group.some((w) => w.state === "active") ? 1
      : group.every((w) => w.state === "done") ? 3 : 2;
    const thread = {
      id, title, goal, now: summarize(group, turkish),
      workstreams: group.map((w) => w.id), attention: asks.map((a) => a.id),
    };
    return { priority, thread };
  }).sort((a, b) => a.priority - b.priority).map(({ thread }) => thread);
  return { attention, threads };
}

export function buildOverview(board: Board, options: Options = {}): Overview {
  const now = options.now ?? Date.now();
  const turkish = board.language === "tr";
  const progress = currentProgress(board);
  const plan = projectPlan(board, progress);
  const staleBefore = board.completed || board.done ? -Infinity : now - (options.staleMs ?? staleMs);
  const workstreams = progress.workers.map((m) => workstream(m, plan.tasks[m.name], staleBefore, turkish, progress.facts.get(m.name)));
  const { attention, threads } = groupProgress(plan, workstreams, turkish);
  const seq = board.posts.at(-1)?.id ?? 0;
  // The first post of a new task may still be pending when a previous narrator run returns.
  const narration = seq > board.taskAfter && board.narration?.as_of_seq === seq
    ? excerpt(board.narration.running_summary, 240) : "";
  const phase = board.completed ? (turkish ? "Tamamlandı" : "Completed") : board.done ? (turkish ? "Durduruldu" : "Stopped") : "";
  const summary = phase ? `${phase} · ${summarize(workstreams, turkish)}` : narration || summarize(workstreams, turkish);
  const current = Object.fromEntries(board.roster.map(m => [m.name, turkish ? tr[m.state] : m.state === "killed" ? "Retired" : m.state]));
  if (phase) current.coordinator = phase;
  for (const w of workstreams) current[w.owners[0]] = w.stale ? (turkish ? tr.stale : "Stale") : turkish ? tr[w.state] : w.state;
  if (!board.done && !board.completed) {
    for (const m of board.roster) {
      if (m.interrupted && m.name !== "coordinator" && !observer(m.name)) current[m.name] = interruptedText(turkish ? "tr" : "en");
    }
  }
  const view: OverviewView = {
    version: 1, as_of_seq: seq, updated_at: new Date(now).toISOString(), completed: board.completed,
    goal: plan.goal, headline: `${plan.goal.title}: ${summary}`, running_summary: summary,
    workstreams, threads, attention, now: current, reel: { frames: [] },
  };
  if (options.imageRoots?.length) {
    // Keep the newest contiguous suffix under the pane's UTF-8 budget.
    const frames = screenshots(board, options.imageRoots, progress.facts);
    let bytes = Buffer.byteLength(JSON.stringify(view));
    for (let i = frames.length - 1; i >= 0; i--) {
      bytes += Buffer.byteLength(JSON.stringify(frames[i])) + (view.reel.frames.length ? 1 : 0);
      if (bytes >= maxJsonBytes) break;
      view.reel.frames.push(frames[i]);
    }
    view.reel.frames.reverse();
  }
  return { plan, view };
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) ? rel : undefined;
}

function imagePath(roots: readonly string[], path: string) {
  for (const root of roots) {
    if (!isAbsolute(root)) continue;
    try {
      // OS paths above the approved directory may be aliases (/var on macOS).
      if (!lstatSync(root).isDirectory()) continue;
      const canonical = realpathSync.native(root);
      const rel = inside(root, path) ?? inside(canonical, path);
      if (rel) return join(canonical, rel);
    } catch {
      // An unavailable root must not hide images in the other approved directories.
    }
  }
}

function imageType(path: string, header: Buffer) {
  switch (extname(path).toLowerCase()) {
    case ".png": return header.toString("hex", 0, 8) === "89504e470d0a1a0a" ? "image/png" : undefined;
    case ".jpg": case ".jpeg": return header.toString("hex", 0, 3) === "ffd8ff" ? "image/jpeg" : undefined;
    case ".webp": return header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP" ? "image/webp" : undefined;
  }
}

function withImage<T>(path: string, roots: readonly string[], use: (real: string, type: string, fd: number, size: number) => T) {
  if (!isAbsolute(path) || /[\p{Cc}\p{Cf}]/u.test(path) || !/\.(png|jpe?g|webp)$/i.test(path)) return;
  try {
    // No symlink is allowed at or beneath the directory itself.
    const real = imagePath(roots, path);
    if (!real || realpathSync.native(path) !== real) return;
    const file = lstatSync(real);
    if (!file.isFile() || file.nlink !== 1) return;
    // Only a signature check, not a decoder. Never copy image contents to the export.
    const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024 ||
          stat.dev !== file.dev || stat.ino !== file.ino || realpathSync.native(real) !== real) return;
      const header = Buffer.alloc(12);
      const count = readSync(fd, header);
      const type = imageType(real, header.subarray(0, count));
      if (type) return use(real, type, fd, stat.size);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing, inaccessible or malformed paths are not frames.
  }
}

// Revalidate when a frame is requested and read only from the checked descriptor, never a second open.
export function readFrame(path: string, root: string) {
  return withImage(path, [root], (real, type, fd, size) => {
    if (real !== path) return;
    const bytes = Buffer.allocUnsafe(size);
    if (readSync(fd, bytes, 0, size, 0) === size && imageType(real, bytes) === type && fstatSync(fd).size === size) {
      return { type, bytes };
    }
  });
}

function screenshots(board: Board, roots: readonly string[], facts: Map<string, Progress>) {
  const frames = new Map<string, Frame>();
  for (let i = board.posts.length - 1; i >= 0 && frames.size < 24; i--) {
    const post = board.posts[i];
    if (post.id <= board.taskAfter) break;
    if (!board.members.has(post.author) || post.author === "coordinator" || observer(post.author)) continue;
    if (board.taskAfter && post.id <= (facts.get(post.author)?.firstAssignment ?? Infinity)) continue;
    for (const line of post.body.split(/\r?\n/).reverse()) {
      const match = /^\s*Screenshot:\s*([^|]+)\|\s*(.+)$/.exec(line);
      if (!match) continue;
      const caption = clip(match[2], 80);
      const path = caption && withImage(match[1].trim(), roots, (real) => real);
      if (path && !frames.has(path)) frames.set(path, { path, seq: post.id, caption });
      if (frames.size === 24) break;
    }
  }
  return [...frames.values()].reverse();
}

function segment(id: string) {
  if (!id) throw new Error("Missing overview identifier");
  return /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id) ? id : `~${digest(id)}`;
}

export function overviewDir(root: string, sessionId: string, swarmId: string) {
  if (!isAbsolute(root)) throw new Error("Expected absolute overview root");
  return join(root, segment(sessionId), segment(swarmId));
}

function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700))) {
    throw new Error("Expected a private overview directory");
  }
}

// The plan is static across status updates. Keep its inode/mtime until the assignments change.
function samePlan(path: string, json: string) {
  const size = Buffer.byteLength(json);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== size || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600))) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buf = Buffer.alloc(size);
    return readSync(fd, buf) === size && buf.toString() === json;
  } finally {
    closeSync(fd);
  }
}

function atomicWrite(path: string, json: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, json, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeOverview(root: string, sessionId: string, swarmId: string, overview: Overview) {
  const dir = overviewDir(root, sessionId, swarmId);
  const plan = JSON.stringify(overview.plan);
  const view = JSON.stringify(overview.view);
  if ([plan, view].some((data) => Buffer.byteLength(data) >= maxJsonBytes)) throw new Error("Overview exceeds 64 KiB");
  privateDir(root);
  privateDir(join(root, segment(sessionId)));
  privateDir(dir);
  const planPath = join(dir, "plan.json");
  if (!samePlan(planPath, plan)) atomicWrite(planPath, plan);
  atomicWrite(join(dir, "view.json"), view);
  return dir;
}
