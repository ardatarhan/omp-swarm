import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { EvidenceRecord } from "./evidence.ts";
import { type Compaction, summaryMessage } from "./context.ts";
import { resolveLanguage, type LanguageMode } from "./language.ts";

export const stages = ["working", "review", "waiting", "blocked", "failed", "done"] as const;
export type Stage = (typeof stages)[number];
export type BudgetHit = {
  scope: "role" | "team";
  metric: "tokens" | "turns";
  used: number;
  limit: number;
};
export type Member = {
  name: string;
  group?: string;
  brief: string;
  model: string;
  /** The user's choices in order, when there is a fallback. */
  models?: string[];
  /** Whether the fallbacks share the load instead of following the list. */
  spread?: boolean;
  level: ThinkingLevel;
  cwd: string;
  branch?: string;
  paths?: string[];
  integrator?: string;
  readOnly?: boolean;
  tools?: string[];
  skills?: string[];
  codemode?: boolean;
  fork?: string;
  narrator?: boolean;
  state: "working" | "waiting" | "paused" | "killed";
  stage: Stage;
  error?: string;
  cursor: number;
  /** Direct deliveries and mentions already read beyond a gap in the cursor. */
  delivered?: number[];
  started: number;
  activity: string;
  /** Non-direct reported token totals per model; absent until any usage is reported. */
  tokens?: Record<string, number>;
  /** Effective per-worker non-direct token cap (bumped on role budget resume). */
  maxTokens?: number;
  /** Effective per-worker non-direct turn cap (bumped on role budget resume). */
  maxTurns?: number;
  /** Cumulative non-direct public turns started by this worker. */
  turns?: number;
  /** Present while paused by a role or team budget brake; cleared on budget resume. */
  budget?: BudgetHit;
  /** Derived on session restore when the worker's last journaled state was working. */
  interrupted?: boolean;
  /** Public model cooldown snapshot; busy/quota cooldowns expire at `until`. */
  limit?: { kind: 'quota' | 'busy'; model: string; until?: number };
};
export type Post = {
  id: number;
  author: string;
  body: string;
  time: number;
  to: string[];
  stage?: Stage;
  brief?: boolean;
  final?: boolean;
};
export type SwarmPlan = {
  goal: { title: string; line: string };
  tasks: Record<string, string>;
  threads: { id: string; title: string; goal: string; tasks: string[] }[];
};
export type Narration = { running_summary: string; as_of_seq: number };
export type BoardEvent =
  | { type: "start"; goal: string; title: string; id?: string; preset?: string; requiredChecks?: string[] }
  | { type: "plan"; plan: SwarmPlan }
  | { type: "narration"; narration: Narration }
  | { type: "member"; member: Member }
  | { type: "post"; post: Post }
  | { type: "history"; name: string; messages: AgentMessage[] }
  | { type: "compact"; name: string; compaction: Compaction }
  | { type: "title"; title: string }
  | { type: "dispatch"; state: "pending" | "warned"; goal?: string; preset?: string; requiredChecks?: string[] }
  | { type: "evidence"; evidence?: EvidenceRecord }
  | { type: "budget"; tokens?: number; turns?: number }
  | { type: "complete" | "resume" | "finish" };

export function observer(name: string) {
  return name === "monitor" || name === "narrator";
}

export function memberTokens(m: Pick<Member, "tokens">): number {
  if (!m.tokens) return 0;
  let total = 0;
  for (const value of Object.values(m.tokens)) {
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return total;
}

export function memberTurns(m: Pick<Member, "turns">): number {
  return Number.isFinite(m.turns) && (m.turns ?? 0) > 0 ? m.turns! : 0;
}

export function teamTokens(board: Pick<Board, "members">): number {
  let total = 0;
  for (const m of board.members.values()) {
    if (m.name === "coordinator" || observer(m.name)) continue;
    total += memberTokens(m);
  }
  return total;
}

export function teamTurns(board: Pick<Board, "members">): number {
  let total = 0;
  for (const m of board.members.values()) {
    if (m.name === "coordinator" || observer(m.name)) continue;
    total += memberTurns(m);
  }
  return total;
}

// Keep block boundaries so adjacent items cannot turn into a single address.
const block = (text: string) => `${text}\n`;
const mentionText: Bun.markdown.RenderCallbacks = {
  blockquote: () => "\n",
  code: () => "\n",
  codespan: () => " ",
  paragraph: block,
  heading: block,
  listItem: block,
  th: block,
  td: block,
};

export function mentions(body: string): string[] {
  if (!body.includes("@")) return [];
  // Strip explicit quote lines first: an unquoted reply on the next line is a live call,
  // even where Markdown would treat it as a lazy continuation of the quote.
  const plain = Bun.markdown.render(body.replace(/^[ \t]*>.*$/gm, ""), mentionText)
    .replace(/"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)|“[^”\n]*”|‘[^’\n]*’/g, "");
  const names = new Set<string>();
  for (const match of plain.matchAll(/(?<![\p{L}\p{N}_./+!-])@([a-z][\w-]*)/giu)) names.add(match[1].toLowerCase());
  return [...names];
}

export function formatPost(post: Post) {
  return `#${post.id} ${post.author}${post.stage ? ` (${post.stage})` : ""}: ${post.body}`;
}

export class Board {
  id?: string;
  plan?: SwarmPlan;
  narration?: Narration;
  title = "";
  goal = "";
  languageMode: LanguageMode = "auto";
  get language() { return resolveLanguage(this.languageMode, this.goal); }
  taskAfter = 0;
  evidence: EvidenceRecord[] = [];
  preset?: string;
  requiredChecks?: string[];
  teamBudgetExtension?: { tokens?: number; turns?: number };
  /** Posts each member has read from the board since its last delivery. */
  shown = new Map<string, Set<number>>();
  done = false;
  completed = false;
  dispatch: "pending" | "warned" | "assigned" = "pending";
  members = new Map<string, Member>();
  posts: Post[] = [];
  /** Local detail and model context only. Public consumers use posts, never transcripts. */
  history = new Map<string, AgentMessage[]>();
  compactions = new Map<string, Compaction>();
  save: (event: BoardEvent) => void = () => {};
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  apply(event: BoardEvent) {
    switch (event.type) {
      case "narration":
        this.narration = event.narration;
        break;
      case "plan":
        this.plan = event.plan;
        this.narration = undefined;
        break;
      case "start":
        this.id = event.id;
        this.taskAfter = 0;
        this.plan = this.narration = undefined;
        this.title = event.title;
        this.goal = event.goal;
        this.done = this.completed = false;
        this.dispatch = "pending";
        this.members.clear();
        this.posts = [];
        this.evidence = [];
        this.preset = event.preset;
        this.requiredChecks = event.requiredChecks?.length ? [...event.requiredChecks] : undefined;
        this.teamBudgetExtension = undefined;
        this.shown.clear();
        this.history.clear();
        this.compactions.clear();
        break;
      case "title":
        this.title = event.title;
        break;
      case "member":
        this.members.set(event.member.name, {
          ...event.member,
          ...(event.member.budget ? { budget: { ...event.member.budget } } : {}),
        });
        break;
      case "dispatch":
        this.dispatch = event.state;
        if (event.state === "pending") {
          this.taskAfter = this.posts.length;
          this.plan = this.narration = undefined;
          this.preset = event.preset;
          this.requiredChecks = event.requiredChecks?.length ? [...event.requiredChecks] : undefined;
          this.teamBudgetExtension = undefined;
          if (event.goal) {
            this.goal = event.goal;
            this.title = event.goal.replace(/\s+/g, " ").slice(0, 52);
          }
        }
        break;
      case "post":
        this.posts.push(event.post);
        // Only assignments to a worker able to receive the post satisfy dispatch.
        if (!event.post.final && event.post.author === "coordinator" && event.post.to.some(name => {
          if (observer(name) || name === "coordinator") return false;
          const state = this.members.get(name)?.state;
          return state === "waiting" || state === "working";
        })) this.dispatch = "assigned";
        break;
      case "history": {
        const log = this.history.get(event.name) ?? [];
        for (const message of event.messages) log.push(message);
        this.history.set(event.name, log);
        break;
      }
      case "compact":
        this.compactions.set(event.name, event.compaction);
        break;
      case "evidence":
        if (!event.evidence) this.evidence = [];
        else this.evidence = [...this.evidence.filter(item => item.command !== event.evidence!.command), event.evidence];
        break;
      case "budget": {
        const tokens = (this.teamBudgetExtension?.tokens ?? 0) + (event.tokens ?? 0);
        const turns = (this.teamBudgetExtension?.turns ?? 0) + (event.turns ?? 0);
        this.teamBudgetExtension = {
          ...(tokens > 0 ? { tokens } : {}),
          ...(turns > 0 ? { turns } : {}),
        };
        break;
      }
      case "complete":
        this.completed = true;
        break;
      case "resume":
        this.completed = false;
        break;
      case "finish":
        this.done = true;
        this.completed = false;
        for (const member of this.members.values()) {
          if (member.state === "working") member.state = "waiting";
          member.activity = "";
        }
        break;
    }
  }

  /** Context can be compacted; the local detail view still has the complete conversation. */
  context(name: string): AgentMessage[] {
    const log = this.history.get(name) ?? [];
    const compaction = this.compactions.get(name);
    if (!compaction) return log.slice();
    const messages = log.slice(compaction.from);
    messages.unshift(summaryMessage(compaction));
    return messages;
  }

  private commit(event: BoardEvent) {
    this.save(event);
    this.refresh();
  }

  /** Invalidate time-dependent views without adding a journal entry. */
  refresh() {
    for (const notify of this.listeners) notify();
  }

  record(event: BoardEvent) {
    this.apply(event);
    this.commit(event);
  }

  update(member: Member) {
    // Keep the live handle stable while persisting a snapshot for branch replay.
    this.members.set(member.name, member);
    this.commit({
      type: "member",
      member: { ...member, ...(member.budget ? { budget: { ...member.budget } } : {}) },
    });
  }

  get roster() {
    return [...this.members.values()].sort(
      (a, b) => Number(b.name === "coordinator") - Number(a.name === "coordinator") || a.name.localeCompare(b.name),
    );
  }

  get tasks() {
    return this.roster.filter(m => m.name !== "coordinator" && !observer(m.name) && m.state !== "killed");
  }

  recipients(body: string) {
    const to = new Set<string>();
    const warnings: string[] = [];
    const names = mentions(body);
    const roster = names.length ? this.roster : [];
    for (const name of names) {
      if (["name", "mention", "worker-name", "username"].includes(name))
        throw new Error(`Use a real member or quote the placeholder "@${name}".`);
      let matched = false;
      for (const m of roster) {
        if (name !== "all" && m.name !== name && m.group !== name) continue;
        matched = true;
        if (m.state !== "killed") to.add(m.name);
        else if (name === m.name) warnings.push(`@${name} was killed`);
      }
      if (!matched) warnings.push(`Unknown @${name}`);
    }
    return { to: [...to], warnings };
  }

  post(author: string, body: string, stage?: Stage, kind?: "brief" | "final"): { post: Post; warnings: string[] } {
    if (author === "narrator") throw new Error("The narrator cannot post to the board");
    const member = this.members.get(author);
    if (this.done || !member || member.state === "killed") throw new Error("Inactive swarm member");
    body = body.trim();
    if (!body || Buffer.byteLength(body) > 9500) throw new Error("Post must be 1–9500 bytes; split long reports.");
    const { to, warnings } = this.recipients(body);
    const self = to.indexOf(author);
    if (self !== -1) to.splice(self, 1);
    const post: Post = { id: this.posts.length + 1, author, body, time: Date.now(), to, stage };
    if (kind) post[kind] = true;
    if (stage) {
      member.stage = stage;
      this.update(member);
    }
    this.record({ type: "post", post });
    return { post, warnings };
  }

  feed(name?: string) {
    return name ? this.posts.filter(p => p.author === name || p.to.includes(name)) : this.posts;
  }

  /** Unread pages omit known posts. Explicit history and latest show complete ranges. */
  read(member: Member, after = member.cursor, limit = 20, latest = false): string {
    const unread = !latest && after === member.cursor;
    const received = new Set(member.delivered);
    const has = (post: Post) => post.author === member.name || received.has(post.id);
    const lines: string[] = [];
    const omitted: number[] = [];
    let omittedCount = 0;
    let bytes = 0;
    let end = latest ? this.posts.length : after;
    const maxBytes = 9800;
    // Two navigation lines or an omission count and a continuation fit in 128 bytes.
    const noticeBytes = 128;
    const step = latest ? -1 : 1;
    for (let i = latest ? end - 1 : after; i >= 0 && i < this.posts.length; i += step) {
      const post = this.posts[i];
      if (unread && has(post)) {
        if (omittedCount++ < 20) omitted.push(post.id);
      } else {
        if (lines.length === limit) break;
        const line = formatPost(post);
        const size = Buffer.byteLength(line) + (lines.length ? 1 : 0);
        const needsRoom = latest ? i > member.cursor : i + 1 < this.posts.length || after > member.cursor || omittedCount > 0;
        if (bytes + size > maxBytes - (needsRoom ? noticeBytes : 0)) break;
        bytes += size;
        lines.push(line);
      }
      if (!latest) end = post.id;
    }
    if (latest) lines.reverse();
    const start = latest ? end - lines.length : after;
    // A range jump may skip chatter, never a pending call to this member.
    let skipped: Post | undefined;
    for (let i = member.cursor; i < start && i < this.posts.length; i++) {
      const post = this.posts[i];
      if (!has(post) && post.to.includes(member.name)) {
        skipped = post;
        break;
      }
    }
    if (end > start) {
      const shown = this.shown.get(member.name) ?? new Set<number>();
      for (let i = start; i < end; i++) {
        const post = this.posts[i];
        if (unread && has(post)) continue;
        shown.add(post.id);
        if (skipped && post.to.includes(member.name)) received.add(post.id);
      }
      this.shown.set(member.name, shown);
      member.cursor = Math.max(member.cursor, skipped ? skipped.id - 1 : end);
      if (member.delivered || received.size) member.delivered = [...received].filter(id => id > member.cursor);
      this.update(member);
    }
    if (!lines.length) lines.push("No new posts.");
    if (omittedCount) {
      const ids = omittedCount === omitted.length ? omitted.map(id => `#${id}`).join(", ") : "";
      const detail = ids && bytes + ids.length <= maxBytes - noticeBytes ? ids : `${omittedCount} posts`;
      lines.push(`Left out, you wrote or already received them: ${detail}.`);
    }
    if (end < this.posts.length) lines.push(unread ? "More: read_board()." : `More: read_board(after=${end}).`);
    if (skipped) lines.push(`Unread mention #${skipped.id}: read_board(after=${member.cursor}).`);
    return lines.join("\n");
  }

  /** Records posts that went straight into the member's conversation. */
  delivered(member: Member, ids: number[]) {
    const received = new Set(member.delivered);
    for (const id of ids) if (id > member.cursor) received.add(id);
    if (received.size === (member.delivered?.length ?? 0)) return;
    member.delivered = [...received];
    this.update(member);
  }
}
