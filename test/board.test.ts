import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Board, type BoardEvent, type Member, formatPost, mentions } from "../src/board.ts";
import { branchWriter, restore } from "../src/journal.ts";

function member(name: string, overrides: Partial<Member> = {}): Member {
  return {
    name, brief: "inspect", model: "provider/model", level: "off", cwd: "/project",
    state: "waiting", stage: "waiting", cursor: 0, started: 1, activity: "", ...overrides,
  };
}

function team(...workers: Member[]) {
  const board = new Board();
  board.record({ type: "start", id: "one", title: "Review", goal: "Review the changes" });
  board.update(member("coordinator"));
  for (const worker of workers) board.update(worker);
  return board;
}

test("mentions ignore code, quotations, addresses and repeated spelling variants", () => {
  expect(mentions('@ui `@api` "@test" a@b.dev @UI @all')).toEqual(["ui", "all"]);
  expect(mentions("> @test eski not\n  >> @ui embedded\n@api bak")).toEqual(["api"]);
  expect(mentions("don't @fix @fix-1 `@monitor` '@name' test@example.org we're @fix")).toEqual(["fix", "fix-1"]);
  expect(mentions("```ts\n@old\n```\nşule@example.org @new")).toEqual(["new"]);
});

test("only matching backtick runs close a code span before a real notification", () => {
  const board = team(member("ui"), member("api"));
  const { post } = board.post("coordinator", "Example ``@all`` but notify @ui");
  expect(post.to).toEqual(["ui"]);
  expect(mentions("``@one ` @two ``` @three`` @real")).toEqual(["real"]);
  expect(mentions("example ```` ``` @hidden ``` ```` @visible")).toEqual(["visible"]);
  expect(mentions("`` unmatched @visible `")).toEqual(["visible"]);
});

test("Markdown block fences accept longer closers and protect incomplete code through EOF", () => {
  expect(mentions("```ts\n@all\n````\n@ui")).toEqual(["ui"]);
  expect(mentions("  ~~~~ text\r\n@all\r\n~~~\r\n@old\r\n ~~~~~  \r\n@api")).toEqual(["api"]);
  expect(mentions("@ui\n````\n@all\n```\n@hidden")).toEqual(["ui"]);
  expect(mentions("~~~\n@all\n```\n@hidden")).toEqual([]);
  expect(mentions("```sh\n```` not a closing fence\n@all\n```\n@real")).toEqual(["real"]);
  expect(mentions("```a```\n@real")).toEqual(["real"]);
});

test("fences nested in list items do not notify code examples or hide later calls", () => {
  expect(mentions("- ```ts\n  @all\n  ```\n\n@ui")).toEqual(["ui"]);
  expect(mentions("1. ~~~md\n   @all\n   ~~~~\n2. @api\n3. @ui")).toEqual(["api", "ui"]);
  expect(mentions("- outer\n  * ```ts\n    @all\n    ```\n  * @docs\n\n@api")).toEqual(["docs", "api"]);
  expect(mentions("- @ui\n- @docs\n\n@api")).toEqual(["ui", "docs", "api"]);
  expect(mentions("- > @all is a quotation\n- @ui")).toEqual(["ui"]);
});

test("overlapping direct, group and broadcast calls exclude the author and retired workers", () => {
  const first = member("fix-1", { group: "fix" });
  const board = team(first, member("fix-2", { group: "fix" }), member("docs"));
  const { post, warnings } = board.post("coordinator", " @fix @FIX-1 @unknown @all ", "review", "brief");
  expect(post.to).toEqual(["fix-1", "fix-2", "docs"]);
  expect(post.brief).toBe(true);
  expect(warnings).toEqual(["Unknown @unknown"]);
  expect(formatPost(post)).toBe("#1 coordinator (review): @fix @FIX-1 @unknown @all");
  expect(board.members.get("coordinator")).toMatchObject({ stage: "review", state: "waiting" });
  first.state = "killed";
  board.update(first);
  const next = board.post("fix-2", "@all @fix-1 @fix");
  expect(next.post.to).toEqual(["coordinator", "docs"]);
  expect(next.warnings).toEqual(["@fix-1 was killed"]);
  expect(board.feed("fix-1")).toEqual([post]);
  expect(() => board.post("fix-1", "retired")).toThrow(/Inactive/);
  expect(() => board.post("docs", "@name")).toThrow(/placeholder/);
});

test("unread excludes own and directly delivered messages; explicit history retains both", () => {
  const dev = member("dev");
  const board = team(dev);
  board.post("coordinator", "@dev BRIEF");
  board.post("dev", "OWN");
  board.post("coordinator", "@dev DELIVERED");
  board.post("coordinator", "GENERAL note");
  board.delivered(dev, [1, 3]);
  board.delivered(dev, [3]);
  const unread = board.read(dev);
  expect(unread).toContain("GENERAL note");
  expect(unread).not.toMatch(/BRIEF|DELIVERED|OWN/);
  expect(unread).toContain("#1, #2, #3");
  expect(dev.delivered).toEqual([]);
  board.post("coordinator", "@dev READ FIRST");
  expect(board.read(dev)).toContain("READ FIRST");
  expect(board.shown.get("dev")?.has(5)).toBe(true);
  board.delivered(dev, [5]);
  expect(board.read(dev)).toBe("No new posts.");
  expect(board.read(dev, 0)).toMatch(/BRIEF[^]*OWN[^]*DELIVERED[^]*GENERAL note[^]*READ FIRST/);
});

test("UTF-8 page jumps preserve the oldest unread mention exactly once", () => {
  const docs = member("docs");
  const board = team(docs);
  board.post("coordinator", "chatter");
  board.post("coordinator", `@docs OLD ${"蜂".repeat(3000)}`);
  board.post("coordinator", `last ${"蜂".repeat(3000)}`);
  const tail = board.read(docs, 0, 20, true);
  expect(tail).toContain("last");
  expect(tail).toContain("Unread mention #2");
  expect(tail).not.toContain("OLD");
  expect(docs.cursor).toBe(1);
  const older = board.read(docs);
  expect(older).toContain("OLD");
  expect(older).toContain("More: read_board().");
  expect(docs.cursor).toBe(2);
  expect(board.read(docs)).toContain("last");
  expect(board.read(docs)).toBe("No new posts.");
});

test("a jump cannot deliver a newer mention twice while an older one holds the cursor", () => {
  const dev = member("dev");
  const board = team(dev);
  board.post("coordinator", "@dev earlier");
  board.post("coordinator", "@dev later");
  expect(board.read(dev, 0, 1, true)).toContain("later");
  expect(dev.cursor).toBe(0);
  const unread = board.read(dev);
  expect(unread).toContain("earlier");
  expect(unread).not.toContain("later");
  expect(dev.cursor).toBe(2);
  expect(board.read(dev)).toBe("No new posts.");
});

test("post and page limits count bytes, including read notices", () => {
  const dev = member("dev");
  const board = team(dev);
  const body = "ş".repeat(4750);
  expect(() => board.post("coordinator", `${body}x`)).toThrow(/9500/);
  expect(() => board.post("coordinator", "  \n")).toThrow();
  for (let i = 0; i < 100; i++) board.post("dev", "own");
  board.post("coordinator", body);
  board.post("coordinator", "蜂".repeat(150));
  const page = board.read(dev);
  expect(Buffer.byteLength(page)).toBeLessThanOrEqual(9800);
  expect(page).toContain(body);
  expect(page).toContain("More:");
  expect(board.read(dev)).toContain("蜂");
});

test("an entire 9800-byte response fits when no notices are needed", () => {
  const dev = member("dev");
  const board = team(dev);
  // Two 16-byte headers, one newline, and 9767 bytes of text.
  board.post("coordinator", "a".repeat(9500));
  board.post("coordinator", "b".repeat(267));
  const page = board.read(dev);
  expect(Buffer.byteLength(page)).toBe(9800);
  expect(dev.cursor).toBe(2);
});

test("the default page leaves the twenty-first unread post for the next read", () => {
  const dev = member("dev");
  const board = team(dev);
  for (let i = 1; i <= 21; i++) board.post("coordinator", `item ${i}`);
  const page = board.read(dev);
  expect(page).toContain("item 20");
  expect(page).not.toContain("item 21");
  expect(board.read(dev)).toContain("item 21");
});

test("dispatch requires a worker that can receive the assignment at the time of the post", () => {
  const dev = member("dev", { state: "paused" });
  const board = team(dev, member("monitor"), member("old", { state: "killed" }));
  board.post("coordinator", "@dev @monitor inspect");
  expect(board.dispatch).toBe("pending");
  board.record({ type: "dispatch", state: "warned" });
  board.apply({ type: "post", post: { id: 2, time: 2, author: "coordinator", body: "inspect", to: ["old", "missing"] } });
  expect(board.dispatch).toBe("warned");
  dev.state = "working";
  board.update(dev);
  expect(board.dispatch).toBe("warned");
  board.post("coordinator", "@all inspect");
  expect(board.dispatch).toBe("assigned");
});

test("only worker assignments count; next task resets the plan but preserves prior work", () => {
  const board = team(member("monitor"), member("narrator"), member("dev"), member("old", { state: "killed" }));
  expect(board.tasks.map(m => m.name)).toEqual(["dev"]);
  board.post("coordinator", "@monitor @old");
  expect(board.dispatch).toBe("pending");
  expect(() => board.post("narrator", "note")).toThrow(/narrator/);
  board.record({ type: "dispatch", state: "warned" });
  board.post("coordinator", "@dev inspect");
  expect(board.dispatch).toBe("assigned");
  board.record({ type: "plan", plan: { goal: { title: "A", line: "B" }, tasks: { dev: "check" }, threads: [] } });
  board.record({ type: "narration", narration: { running_summary: "checking", as_of_seq: 2 } });
  board.post("coordinator", "verified", "done", "final");
  board.record({ type: "complete" });
  expect(board.completed).toBe(true);
  expect(board.done).toBe(false);
  board.record({ type: "resume" });
  board.record({ type: "dispatch", state: "pending", goal: "New\n  task" });
  expect(board.completed).toBe(false);
  expect(board.taskAfter).toBe(3);
  expect(board.title).toBe("New task");
  expect(board.plan).toBeUndefined();
  expect(board.narration).toBeUndefined();
  expect(board.feed().at(-1)).toMatchObject({ body: "verified", final: true });
  board.post("coordinator", "@dev result", undefined, "final");
  expect(board.dispatch).toBe("pending");
  board.record({ type: "finish" });
  expect(() => board.post("dev", "late")).toThrow(/Inactive/);
});

test("subscribers see committed live changes without journal payloads, never replay", () => {
  const board = new Board();
  const timeline: string[] = [];
  board.save = event => timeline.push(event.type);
  const unsubscribe = board.subscribe((...args) => {
    expect(args).toEqual([]);
    timeline.push(`${board.title}:${board.roster.length}`);
  });
  board.apply({ type: "start", title: "old", goal: "old" });
  board.update(member("dev"));
  board.record({ type: "title", title: "new" });
  unsubscribe();
  board.post("dev", "hello");
  expect(timeline).toEqual(["member", "old:1", "title", "new:1", "post"]);
});

const entry = (data: BoardEvent, customType = "omp-swarm.v1") => ({ type: "custom", customType, data });

test("an outgoing worker cannot append after navigation, even before session_tree arrives", () => {
  let session = "left", leaf = "worker", file = "left.jsonl";
  const parents: Record<string, string> = { worker: "root", assistant: "worker", sibling: "root" };
  const persisted: unknown[] = [];
  const writer = branchWriter({
    getSessionId: () => session, getLeafId: () => leaf, getSessionFile: () => file,
    getEntry(id) { return { parentId: parents[id] ?? null }; },
  }, event => persisted.push(event));
  leaf = "assistant";
  writer({ type: "title", title: "same path" });
  file = "right.jsonl";
  writer({ type: "title", title: "file changed before leaf" });
  file = "left.jsonl";
  leaf = "sibling";
  writer({ type: "title", title: "private on wrong branch" });
  session = "right";
  leaf = "assistant";
  writer({ type: "title", title: "private in wrong session" });
  expect(persisted).toEqual([{ type: "title", title: "same path" }]);
});

function fromBranch(branch: unknown[], appended: unknown[] = []) {
  const api = { appendEntry(customType: string, data?: unknown) { appended.push({ customType, data }); } };
  const ctx = { sessionManager: { getBranch: () => branch } };
  return restore(api as ExtensionAPI, ctx as unknown as ExtensionContext);
}

test("restore derives the interrupted mark from working journal state without writing journal or private markers", () => {
  const appended: unknown[] = [];
  const base = [
    entry({ type: "start", id: "s", title: "T", goal: "G" }),
    entry({ type: "member", member: member("coordinator", { state: "working" }) }),
    entry({ type: "member", member: member("monitor", { state: "working", narrator: true }) }),
    entry({ type: "member", member: member("dev", { state: "working" }) }),
    entry({ type: "member", member: member("idle-one", { state: "waiting" }) }),
    entry({ type: "history", name: "dev", messages: [
      { role: "user", content: "SECRET-PRIVATE-CONTENT", timestamp: 1, swarmPrivate: true } as never,
      { role: "toolResult", toolName: "checkpoint", content: [{ type: "text", text: "ok" }], details: { anchor: { name: "stage-1", summary: "Yarım iş özeti" } }, timestamp: 2 } as never,
    ] }),
  ];
  const restored = fromBranch(base, appended);
  expect(restored.members.get("dev")).toMatchObject({ state: "waiting", interrupted: true });
  expect(restored.members.get("coordinator")?.interrupted).toBeFalsy();
  expect(restored.members.get("monitor")?.interrupted).toBeFalsy();
  expect(restored.members.get("idle-one")?.interrupted).toBeFalsy();
  expect(appended).toHaveLength(0);
  expect(JSON.stringify([...restored.members.values()].map(m => ({ interrupted: m.interrupted })))).not.toContain("private");
  expect(fromBranch(base, []).members.get("dev")?.interrupted).toBe(true);

  for (const tail of [{ type: "finish" }, { type: "complete" }]) {
    const stopped = fromBranch([...base, entry(tail as BoardEvent)]);
    expect(stopped.members.get("dev")?.interrupted).toBeFalsy();
  }
});

test("restore keeps non-direct reported tokens from member snapshots and resets in-memory limits and legacy fields", () => {
  const branch = [
    entry({ type: "start", id: "s", title: "T", goal: "G" }),
    entry({ type: "member", member: member("legacy") }),
    entry({ type: "member", member: member("dev", { state: "working", activity: "writing", tokens: { "provider/model": 128 },
      limit: { kind: "busy", model: "provider/model", until: Date.now() + 60_000 } }) }),
  ];
  const board = fromBranch(branch);
  expect(board.members.get("legacy")?.tokens).toBeUndefined();
  expect(board.members.get("dev")).toMatchObject({ state: "waiting", activity: "", tokens: { "provider/model": 128 } });
  expect(board.members.get("dev")?.limit).toBeUndefined();
});

test("restore only replays the last start on this branch and parks interrupted workers without rewriting it", () => {
  const old = [
    entry({ type: "start", id: "left", title: "left", goal: "A" }),
    entry({ type: "member", member: member("dev", { brief: "LEFT" }) }),
    entry({ type: "history", name: "dev", messages: [{ role: "user", content: "left only", timestamp: 1 }] }),
  ];
  const right = [
    ...old,
    entry({ type: "start", id: "right", title: "right", goal: "B" }),
    entry({ type: "member", member: member("dev", { state: "working", stage: "blocked", activity: "reading", paths: ["src"], integrator: "lead" }) }),
    entry({ type: "member", member: member("docs", { state: "paused" }) }),
    entry({ type: "start", id: "future", title: "future", goal: "C" }, "omp-swarm.v2"),
    { type: "custom", customType: "omp-swarm.v1", data: null },
  ];
  const appended: unknown[] = [];
  const board = fromBranch(right, appended);
  expect(appended).toEqual([]);
  expect(board.id).toBe("right");
  expect(board.members.get("dev")).toMatchObject({ state: "waiting", stage: "blocked", activity: "", paths: ["src"], integrator: "lead" });
  expect(board.members.get("docs")?.state).toBe("paused");
  expect(board.context("dev")).toEqual([]);
  const left = fromBranch(old);
  expect(left.members.get("dev")?.brief).toBe("LEFT");
  expect(left.context("dev")).toMatchObject([{ content: "left only" }]);
  board.record({ type: "title", title: "changed" });
  expect(appended).toEqual([{ customType: "omp-swarm.v1", data: { type: "title", title: "changed" } }]);
  expect(fromBranch(old.slice(1)).roster).toEqual([]);
});

test("an incomplete start cannot attach a member to an earlier team", () => {
  const board = fromBranch([
    entry({ type: "start", title: "review", goal: "inspect" }),
    entry({ type: "member", member: member("old") }),
    { type: "custom", customType: "omp-swarm.v1", data: { type: "start" } },
    entry({ type: "member", member: member("dev") }),
  ]);
  expect(board.goal).toBe("");
  expect(board.roster).toEqual([]);
});

test("malformed custom records cannot inject members, posts or local history", () => {
  const board = fromBranch([
    entry({ type: "start", title: "review", goal: "inspect" }),
    ...[{ type: "member" }, { type: "post", post: { body: "bad" } }, { type: "history", name: "dev" }]
      .map(data => ({ type: "custom", customType: "omp-swarm.v1", data })),
    entry({ type: "member", member: member("dev") }),
  ]);
  expect(board.roster.map(m => m.name)).toEqual(["dev"]);
  expect(board.context("dev")).toEqual([]);
  expect(board.post("dev", "first valid post").post.id).toBe(1);
});

test("replay cannot acknowledge future mentions through a cursor or delivered IDs", () => {
  for (const bad of [{ cursor: 5 }, { delivered: [2] }, { delivered: [0] }, { delivered: [1.5] }]) {
    const board = fromBranch([
      entry({ type: "start", title: "review", goal: "inspect" }),
      entry({ type: "member", member: member("coordinator") }),
      entry({ type: "post", post: { id: 1, time: 1, author: "coordinator", to: ["dev"], body: "@dev first" } }),
      entry({ type: "member", member: member("dev", { cursor: 1 }) }),
      entry({ type: "member", member: member("dev", bad) }),
    ]);
    const dev = board.members.get("dev")!;
    board.post("coordinator", "@dev second");
    const unread = board.read(dev);
    expect(unread).toContain("second");
    expect(unread).not.toContain("first");
    expect(board.read(dev)).toBe("No new posts.");
  }
});

test("range and direct delivery gaps survive a journal round trip", () => {
  const events: BoardEvent[] = [];
  const board = new Board();
  board.save = event => events.push(event);
  board.record({ type: "start", title: "review", goal: "inspect" });
  const dev = member("dev");
  board.update(dev);
  board.update(member("coordinator"));
  board.post("coordinator", "@dev first");
  board.post("coordinator", "@dev second");
  board.post("coordinator", "@dev third");
  board.delivered(dev, [2]);
  expect(board.read(dev, 2)).toContain("third");
  const restored = fromBranch(events.map(event => entry(event)));
  const worker = restored.members.get("dev")!;
  const unread = restored.read(worker);
  expect(unread).toContain("first");
  expect(unread).not.toMatch(/second|third/);
  expect(restored.read(worker)).toBe("No new posts.");
});

test("compaction changes only the local model context, never the transcript or public feed", () => {
  const board = fromBranch([
    entry({ type: "start", title: "review", goal: "inspect" }),
    entry({ type: "member", member: member("dev") }),
    entry({ type: "history", name: "dev", messages: [{ role: "user", content: "private raw", timestamp: 1 }] }),
    entry({ type: "compact", name: "dev", compaction: { summary: "private summary", from: 1, at: 1, time: 2 } }),
    entry({ type: "history", name: "dev", messages: [{ role: "user", content: "recent", timestamp: 3 }] }),
  ]);
  const context = board.context("dev");
  expect(context).toMatchObject([{ role: "user", timestamp: 2 }, { content: "recent" }]);
  expect(JSON.stringify(context)).toContain("private summary");
  expect(JSON.stringify(context)).not.toContain("private raw");
  expect(board.history.get("dev")).toMatchObject([{ content: "private raw" }, { content: "recent" }]);
  board.post("dev", "public result");
  expect(board.feed().map(post => post.body)).toEqual(["public result"]);
  board.record({ type: "start", goal: "unrelated", title: "unrelated" });
  expect(board.context("dev")).toEqual([]);
  expect(board.feed()).toEqual([]);
});
