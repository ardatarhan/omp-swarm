import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Board, observer, type BoardEvent } from "./board.ts";

const key = "omp-swarm.v1";
const presetId = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function validPresetMeta(preset: unknown, requiredChecks: unknown): boolean {
  if (preset !== undefined && (typeof preset !== "string" || !presetId.test(preset))) return false;
  if (requiredChecks !== undefined && (!Array.isArray(requiredChecks) || requiredChecks.length > 16 ||
      !requiredChecks.every(c => typeof c === "string" && presetId.test(c)))) return false;
  return true;
}

/** Custom data is untyped on disk. Check the containers and sequence used by the reducer. */
function replayable(event: BoardEvent, nextPost: number): boolean {
  switch (event.type) {
    case "start":
      return typeof event.goal === "string" && typeof event.title === "string" &&
        validPresetMeta(event.preset, event.requiredChecks);
    case "title":
      return typeof event.title === "string";
    case "member": {
      const member = event.member;
      if (typeof member?.name !== "string") return false;
      const { cursor, delivered, budget } = member;
      if (budget !== undefined && (budget === null || typeof budget !== "object" ||
          (budget.scope !== "role" && budget.scope !== "team") ||
          (budget.metric !== "tokens" && budget.metric !== "turns") ||
          !Number.isFinite(budget.used) || budget.used < 0 ||
          !Number.isFinite(budget.limit) || budget.limit <= 0)) return false;
      return Number.isSafeInteger(cursor) && cursor >= 0 && cursor < nextPost &&
        (delivered === undefined || (Array.isArray(delivered) &&
          delivered.every(id => Number.isSafeInteger(id) && id > cursor && id < nextPost)));
    }
    case "post":
      return event.post?.id === nextPost && typeof event.post.author === "string" &&
        typeof event.post.body === "string" && Array.isArray(event.post.to);
    case "history":
      return typeof event.name === "string" && Array.isArray(event.messages);
    case "compact":
      return typeof event.name === "string" && typeof event.compaction?.summary === "string" &&
        Number.isSafeInteger(event.compaction.from);
    case "evidence": {
      const record = event.evidence;
      return record === undefined || (record !== null && typeof record === "object" &&
        typeof record.command === "string" && record.command.length > 0 &&
        Number.isInteger(record.exitCode) && typeof record.fingerprint === "string" &&
        typeof record.by === "string" && (record.scope === "main" || record.scope === "copy") &&
        (record.source === undefined || record.source === "verified" || record.source === "reported") &&
        (record.check === undefined || (typeof record.check === "string" && record.check.length > 0)));
    }
    case "budget": {
      const hasTokens = event.tokens !== undefined;
      const hasTurns = event.turns !== undefined;
      if (!hasTokens && !hasTurns) return false;
      if (hasTokens && (!Number.isSafeInteger(event.tokens) || event.tokens! < 1 || event.tokens! > 100_000_000)) return false;
      if (hasTurns && (!Number.isSafeInteger(event.turns) || event.turns! < 1 || event.turns! > 1000)) return false;
      return true;
    }
    case "plan":
      return !!event.plan?.goal && !!event.plan.tasks && Array.isArray(event.plan.threads);
    case "narration":
      return typeof event.narration?.running_summary === "string" && Number.isSafeInteger(event.narration.as_of_seq);
    case "dispatch":
      return (event.state === "warned" || event.state === "pending") &&
        (event.goal === undefined || typeof event.goal === "string") &&
        validPresetMeta(event.preset, event.requiredChecks);
    case "complete":
    case "resume":
    case "finish":
      return true;
    default:
      return false;
  }
}

type Branch = Pick<ExtensionContext["sessionManager"], "getSessionFile" | "getSessionId" | "getLeafId"> & {
  getEntry(id: string): { parentId: string | null } | undefined;
};

/** OMP can await work between moving the session leaf and emitting its after-hook. */
export function branchWriter(manager: Branch, write: Board["save"]): Board["save"] {
  const session = manager.getSessionId();
  const file = manager.getSessionFile();
  let anchor = manager.getLeafId();
  return event => {
    if (manager.getSessionFile() !== file || manager.getSessionId() !== session) return;
    let cursor = manager.getLeafId();
    while (cursor !== anchor) {
      if (!cursor) return;
      const entry = manager.getEntry(cursor);
      if (!entry) return;
      cursor = entry.parentId;
    }
    write(event);
    anchor = manager.getLeafId();
  };
}

/** Replay only the current branch's latest team, without resuming any live work. */
export function restore(pi: ExtensionAPI, ctx: ExtensionContext): Board {
  const board = new Board();
  const branch = ctx.sessionManager.getBranch();
  const start = branch.findLastIndex(entry => entry.type === "custom" && entry.customType === key &&
    (entry.data as BoardEvent | undefined)?.type === "start");
  if (start >= 0) {
    for (let i = start; i < branch.length; i++) {
      const entry = branch[i];
      if (entry.type !== "custom" || entry.customType !== key) continue;
      const event = entry.data as BoardEvent | undefined;
      if (!event?.type) continue;
      if (!replayable(event, board.posts.length + 1)) {
        // An incomplete start is still a boundary. Never attach its events to the previous team.
        if (event.type === "start") break;
        continue;
      }
      board.apply(event);
    }
    for (const member of board.members.values()) {
      const wasWorking = member.state === "working";
      if (wasWorking) member.state = "waiting";
      // Derived purely from the journal on every restore; never persisted by restore itself.
      member.interrupted = (wasWorking || member.interrupted === true) && !board.done && !board.completed &&
        member.state !== "paused" && member.name !== "coordinator" && !observer(member.name);
      member.activity = "";
      // Limit cooldowns live in the in-memory Limits instance, which does not survive restore.
      member.limit = undefined;
    }
  }
  board.save = event => pi.appendEntry(key, event);
  return board;
}
