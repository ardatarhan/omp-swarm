import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claimCopy, copiesRoot, holdCopy, removeCopy, reviveCopy, sweepCopies, workingCopy } from "../src/workspace.ts";

const scope = { sessionId: "session-a", boardId: "board-a" } as const;
const cleanup = new Set<string>();
afterEach(async () => {
  for (const path of cleanup) await rm(path, { recursive: true, force: true });
  cleanup.clear();
});

async function temp() {
  const src = await realpath(await mkdtemp(join(tmpdir(), "omp-copy-test-")));
  cleanup.add(src);
  return src;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "user.name=test",
    "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8" });
}

async function repo() {
  const src = await temp();
  git(src, "init", "-q");
  await mkdir(join(src, "nested"));
  await writeFile(join(src, "nested/file"), "base");
  await writeFile(join(src, "remove"), "delete me");
  await writeFile(join(src, ".gitignore"), "bin/\n");
  git(src, "add", ".");
  git(src, "commit", "-qm", "base");
  return src;
}

async function copy(src: string, name = "worker") {
  const made = await workingCopy(src, name, scope);
  const root = made.branch ? git(made.cwd, "rev-parse", "--show-toplevel").trimEnd() : made.cwd;
  cleanup.add(root);
  cleanup.add(`${root}.json`);
  cleanup.add(`${root}.removed`);
  return { ...made, root };
}

test("a nested Git copy preserves separate index, working tree, deletions, symlinks and untracked files", async () => {
  const src = await repo();
  await writeFile(join(src, "nested/file"), "staged");
  git(src, "add", "nested/file");
  await writeFile(join(src, "nested/file"), "unstaged");
  await rm(join(src, "remove"));
  await writeFile(join(src, "a\nnew file"), "new");
  await symlink("nested/file", join(src, "link"));
  const index = await readFile(join(src, ".git/index"));
  const before = git(src, "status", "--porcelain");
  const { cwd, root } = await copy(join(src, "nested"));
  expect(dirname(cwd)).toBe(root);
  expect(git(root, "status", "--porcelain")).toBe(before);
  expect(git(root, "show", ":nested/file")).toBe("staged");
  expect(await readFile(join(root, "a\nnew file"), "utf8")).toBe("new");
  expect(await readFile(join(root, "link"), "utf8")).toBe("unstaged");
  await writeFile(join(cwd, "file"), "changed");
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  expect(await readFile(join(src, "nested/file"), "utf8")).toBe("unstaged");
  expect(await readFile(join(src, ".git/index"))).toEqual(index);
  expect(git(src, "status", "--porcelain")).toBe(before);
});

test("unmerged commits keep the worktree; after integration a nested copy can be removed and revived", async () => {
  const src = await repo();
  const nested = join(src, "nested");
  const { cwd, root, branch } = await copy(nested);
  await writeFile(join(cwd, "file"), "worker");
  git(cwd, "commit", "-qam", "worker change");
  const kept = await removeCopy(cwd, scope);
  expect(kept?.removed).toBe(false);
  expect(kept?.note).toContain(cwd);
  expect(kept?.note).toMatch(/commit|merged/);
  expect(git(cwd, "show", "HEAD:nested/file")).toBe("worker");
  await reviveCopy(cwd, branch!, nested, scope);
  git(src, "merge", "--ff-only", branch!);
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
  expect(existsSync(root)).toBe(false);
  expect(existsSync(`${root}.json`)).toBe(false);
  expect(git(src, "branch", "--list", branch!)).toBe("");
  await expect(reviveCopy(cwd, branch!, await repo(), scope)).rejects.toThrow();
  expect(existsSync(root)).toBe(false);
  await reviveCopy(cwd, branch!, nested, scope);
  expect(await readFile(join(cwd, "file"), "utf8")).toBe("worker");
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
});

test("replacing a tracked file with a directory preserves the deletion and its untracked child", async () => {
  const src = await repo();
  const path = join(src, "remove");
  await rm(path);
  await mkdir(path);
  await writeFile(join(path, "child"), "local work");
  const index = await readFile(join(src, ".git/index"));
  const { cwd } = await copy(src);
  expect(git(cwd, "show", ":remove")).toBe("delete me");
  expect(git(cwd, "status", "--porcelain", "--untracked-files=all")).toBe(" D remove\n?? remove/child\n");
  expect(await readFile(join(cwd, "remove/child"), "utf8")).toBe("local work");
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  expect(await readFile(join(src, ".git/index"))).toEqual(index);
});

test("untracked nested repositories cannot silently disappear from a copy", async () => {
  const src = await repo();
  const nested = join(src, "embedded");
  await mkdir(nested);
  git(nested, "init", "-q");
  await writeFile(join(nested, "local"), "not committed");
  await expect(copy(src)).rejects.toThrow(/embedded/);
  expect(await readFile(join(nested, "local"), "utf8")).toBe("not committed");
  expect(git(src, "branch", "--list", "omp-swarm-*")).toBe("");
});

test("a populated submodule with local edits blocks publishing an incomplete copy", async () => {
  const src = await repo();
  const nested = join(src, "submodule");
  await mkdir(nested);
  git(nested, "init", "-q");
  git(nested, "commit", "--allow-empty", "-qm", "initial");
  const commit = git(nested, "rev-parse", "HEAD").trim();
  git(src, "update-index", "--add", "--cacheinfo", `160000,${commit},submodule`);
  git(src, "commit", "-qm", "tracked submodule");
  await writeFile(join(nested, "edit"), "local work");
  await expect(copy(src)).rejects.toThrow(/submodule/);
  expect(await readFile(join(nested, "edit"), "utf8")).toBe("local work");
  expect(git(src, "branch", "--list", "omp-swarm-*")).toBe("");
});

test("a detached source checkout alone does not protect a copy's commit", async () => {
  const src = await repo();
  const { cwd, branch } = await copy(src);
  git(cwd, "commit", "--allow-empty", "-qm", "only on the worker branch");
  git(src, "checkout", "-q", "--detach", branch!);
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  expect(git(cwd, "log", "-1", "--format=%s")).toContain("only on the worker branch");
});

test("reviving a nested copy must not follow a replacement parent symlink outside the worktree", async () => {
  const src = await repo();
  const outside = await temp();
  const nested = join(src, "nested", "inner");
  await mkdir(nested);
  const { cwd, branch } = await copy(nested);
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
  await rm(join(src, "nested"), { recursive: true });
  await symlink(outside, join(src, "nested"));
  git(src, "add", ".");
  git(src, "commit", "-qm", "new layout");
  await rm(join(src, "nested"));
  await mkdir(nested, { recursive: true });
  await expect(reviveCopy(cwd, branch!, nested, scope)).rejects.toThrow();
  expect(existsSync(join(outside, "inner"))).toBe(false);
});

test("clean worktree and its merged branch go; ignored build output does not count as work", async () => {
  const src = await repo();
  const { cwd, branch } = await copy(src);
  await mkdir(join(cwd, "bin"));
  await writeFile(join(cwd, "bin/out"), "build");
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
  expect(existsSync(cwd)).toBe(false);
  expect(git(src, "branch", "--list", branch!)).toBe("");
});

test("untracked, staged, detached, hidden edits and damaged worktrees are retained", async () => {
  const src = await repo();
  git(src, "config", "status.showUntrackedFiles", "no");
  const untracked = await copy(src);
  await writeFile(join(untracked.cwd, "new"), "work");
  const staged = await copy(src);
  await writeFile(join(staged.cwd, "remove"), "ready");
  git(staged.cwd, "add", "remove");
  const detached = await copy(src);
  git(detached.cwd, "checkout", "-q", "--detach");
  git(detached.cwd, "commit", "-q", "--allow-empty", "-m", "loose");
  const hidden = await copy(src);
  git(hidden.cwd, "update-index", "--assume-unchanged", "remove");
  await writeFile(join(hidden.cwd, "remove"), "important");
  const broken = await copy(src);
  await rm(join(broken.cwd, ".git"));
  for (const { cwd } of [untracked, staged, detached, hidden, broken]) {
    expect((await removeCopy(cwd, scope))?.removed).toBe(false);
    expect(existsSync(join(cwd, "remove"))).toBe(true);
  }
});

test("a plain copy is independent and its inventory detects changed bytes, new files, links and modes", async () => {
  const src = await temp();
  await writeFile(join(src, "file"), "original", { mode: 0o600 });
  await symlink("file", join(src, "link"));
  const { cwd } = await copy(src);
  expect(await readlink(join(cwd, "link"))).toBe("file");
  const file = join(cwd, "file");
  await writeFile(file, "modified");
  expect(await readFile(join(src, "file"), "utf8")).toBe("original");
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await writeFile(file, "original");
  await chmod(file, 0o700);
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await chmod(file, 0o600);
  await writeFile(join(cwd, "new"), "worker");
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await rm(join(cwd, "new"));
  await rm(join(cwd, "link"));
  await symlink("gone", join(cwd, "link"));
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await rm(join(cwd, "link"));
  await symlink("file", join(cwd, "link"));
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
  expect(existsSync(cwd)).toBe(false);
});

test("the host umask must not change plain directory permissions or make a new copy look edited", async () => {
  const src = await temp();
  await mkdir(join(src, "shared"));
  await chmod(join(src, "shared"), 0o1777);
  const { cwd } = await copy(src);
  expect((await stat(join(cwd, "shared"))).mode & 0o7777).toBe(0o1777);
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
});

test("a sparse file above the plain copy budget is rejected before copying", async () => {
  const src = await temp();
  const file = join(src, "large");
  await writeFile(file, "");
  await truncate(file, 4 * 1024 ** 3 + 1);
  await expect(workingCopy(src, "large", scope)).rejects.toThrow(/4 GiB/);
});

test("never claim, revive or remove a user directory or substituted copy", async () => {
  const src = await temp();
  await writeFile(join(src, "mine"), "local");
  for (const path of [src, copiesRoot(), dirname(copiesRoot())]) expect(await removeCopy(path, scope)).toBeUndefined();
  await expect(claimCopy(src, scope)).rejects.toThrow();
  await expect(reviveCopy(join(src, "missing"), "missing", src, scope)).rejects.toThrow();
  const { cwd } = await copy(src);
  const saved = `${cwd}.saved`;
  cleanup.add(saved);
  await rename(cwd, saved);
  await symlink(src, cwd);
  expect((await removeCopy(cwd, scope))?.removed).not.toBe(true);
  await rm(cwd);
  await mkdir(cwd);
  await writeFile(join(cwd, "mine"), "local");
  expect((await removeCopy(cwd, scope))?.removed).not.toBe(true);
  expect(await readFile(join(cwd, "mine"), "utf8")).toBe("local");
  expect(await readFile(join(src, "mine"), "utf8")).toBe("local");
});

test("other OMP sessions and boards in this process cannot use, claim, remove or revive an idle copy", async () => {
  const src = await repo();
  const { cwd, branch } = await copy(src);
  const others = [{ ...scope, sessionId: "session-b" }, { ...scope, boardId: "board-b" }];
  for (const other of others) {
    await expect(claimCopy(cwd, other)).rejects.toThrow();
    await expect(reviveCopy(cwd, branch!, src, other)).rejects.toThrow();
    expect(() => holdCopy(cwd, other)).toThrow();
    expect((await removeCopy(cwd, other))?.removed).toBe(false);
    await sweepCopies([cwd], other);
    expect(existsSync(cwd)).toBe(true);
  }
  expect((await removeCopy(cwd, { ...scope }))?.removed).toBe(true);
  for (const other of others) {
    await expect(reviveCopy(cwd, branch!, src, other)).rejects.toThrow();
    expect(existsSync(cwd)).toBe(false);
  }
  await reviveCopy(cwd, branch!, src, { ...scope });
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
});

test("a dead owner's copy cannot be transferred to a different team", async () => {
  const { cwd } = await copy(await temp());
  const marker = `${cwd}.json`;
  const owner = JSON.parse(await readFile(marker, "utf8"));
  await writeFile(marker, JSON.stringify({ ...owner, pid: 2 ** 30 }));
  await expect(claimCopy(cwd, { ...scope, boardId: "unrelated" })).rejects.toThrow();
  await claimCopy(cwd, scope);
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
});

test("foreign ownership blocks direct cleanup, claims and sweeping; a dead owner requires explicit reclaim", async () => {
  const src = await temp();
  const { cwd } = await copy(src);
  const marker = `${cwd}.json`;
  const owner = JSON.parse(await readFile(marker, "utf8"));
  await writeFile(marker, JSON.stringify({ ...owner, lease: "different-instance" }));
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await expect(claimCopy(cwd, scope)).rejects.toThrow();
  await writeFile(marker, JSON.stringify({ ...owner, pid: process.ppid }));
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await expect(claimCopy(cwd, scope)).rejects.toThrow();
  await sweepCopies([cwd], scope);
  expect(existsSync(cwd)).toBe(true);
  await writeFile(marker, JSON.stringify({ ...owner, pid: 2 ** 30 }));
  await sweepCopies([cwd], scope);
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await claimCopy(cwd, scope);
  expect((await removeCopy(cwd, scope))?.removed).toBe(true);
});

test("a missing or corrupt record cannot be claimed or used as proof of ownership", async () => {
  const { cwd } = await copy(await temp());
  await writeFile(`${cwd}.json`, "{");
  await expect(claimCopy(cwd, scope)).rejects.toThrow();
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  await rm(`${cwd}.json`);
  expect((await removeCopy(cwd, scope))?.removed).toBe(false);
  expect(existsSync(cwd)).toBe(true);
});

test("cleanup waits for all users and sweeps only explicitly finished copies", async () => {
  const src = await temp();
  const live = await copy(src);
  const other = await copy(src);
  const releaseFirst = holdCopy(live.cwd, scope);
  const releaseLast = holdCopy(live.cwd, scope);
  releaseFirst();
  releaseFirst();
  expect((await removeCopy(live.cwd, scope))?.removed).toBe(false);
  await sweepCopies([live.cwd], scope);
  expect(existsSync(live.cwd)).toBe(true);
  releaseLast();
  await sweepCopies([live.cwd], scope);
  expect(existsSync(live.cwd)).toBe(false);
  expect(() => holdCopy(live.cwd, scope)).toThrow();
  expect(existsSync(other.cwd)).toBe(true);
  expect((await removeCopy(other.cwd, scope))?.removed).toBe(true);
});
