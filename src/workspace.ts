// Adapted from pi-swarm's workspace.ts (MIT). See LICENSE.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, realpathSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const lease = randomUUID();
const claimed = new Map<string, string>();
const held = new Map<string, number>();
const busy = new Set<string>();

export type CopyScope = Readonly<{ sessionId: string; boardId: string }>;

// Snapshot both identifiers before awaiting anything; neither a module instance
// nor a PID distinguishes two teams sharing the same OMP host.
function teamKey({ sessionId, boardId }: CopyScope): string {
  if (!sessionId || !boardId) throw new Error("Copy ownership requires an OMP session and board");
  return JSON.stringify([sessionId, boardId]);
}

export function copiesRoot(): string {
  return join(realpathSync(tmpdir()), `omp-swarm-${process.getuid?.() ?? "user"}`);
}

type Owner = {
  source: string;
  cwd: string;
  identity: string;
  pid: number;
  team: string;
  lease: string;
} & ({ branch: string; inventory?: never } | { branch?: never; inventory: string });

type Removal = { removed: boolean; note: string };

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

// Only accept canonical copy paths, never arbitrary targets of symlinks or ../ aliases.
function destination(cwd: string): string | undefined {
  const root = copiesRoot();
  if (resolve(cwd) !== cwd || !inside(root, cwd)) return;
  const [name] = relative(root, cwd).split(sep);
  if (/^omp-swarm-[A-Za-z0-9_-]+-[0-9a-f]{32}$/.test(name)) return join(root, name);
}

async function privateRoot(): Promise<string> {
  const root = copiesRoot();
  await mkdir(root, { mode: 0o700, recursive: true });
  const stat = await lstat(root);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error(`Not a private Swarm directory: ${root}`);
  }
  return root;
}

async function identity(dest: string): Promise<string> {
  const stat = await lstat(dest, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Not a copy directory");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

// Hold an exclusive sidecar across verification and mutation, including cross-process recovery.
async function exclusive<T>(dest: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(dest) || held.has(dest)) throw new Error("Working copy still in use");
  busy.add(dest);
  try {
    await privateRoot();
    const lock = `${dest}.lock`;
    const handle = await open(lock, "wx", 0o600);
    try {
      return await fn();
    } finally {
      await handle.close();
      await rm(lock);
    }
  } finally {
    busy.delete(dest);
  }
}

/** Acquire before starting a worker or tool. Release in finally only after all work settles. */
export function holdCopy(cwd: string, scope: CopyScope): () => void {
  const dest = destination(cwd);
  if (!dest || busy.has(dest) || claimed.get(cwd) !== teamKey(scope)) throw new Error(`Cannot use working copy: ${cwd}`);
  held.set(dest, (held.get(dest) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const users = held.get(dest)! - 1;
    if (users) held.set(dest, users);
    else held.delete(dest);
  };
}

async function save(dest: string, owner: Owner) {
  const draft = `${dest}.${randomUUID()}.tmp`;
  await writeFile(draft, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  await rename(draft, `${dest}.json`);
  claimed.set(owner.cwd, owner.team);
}

async function ownerOf(dest: string, cwd: string, team: string, removed = false): Promise<Owner> {
  const file = `${dest}.${removed ? "removed" : "json"}`;
  if (!(await lstat(file)).isFile()) throw new Error("Invalid ownership record");
  const record = JSON.parse(await readFile(file, "utf8"));
  if (record?.cwd !== cwd || typeof record.source !== "string" || !isAbsolute(record.source) ||
      inside(copiesRoot(), record.source) || typeof record.identity !== "string" ||
      record.team !== team || !Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.lease !== "string" ||
      (record.branch !== undefined
        ? record.branch !== basename(dest) || record.inventory !== undefined
        : typeof record.inventory !== "string" || !/^[0-9a-f]{64}$/.test(record.inventory) || cwd !== dest) ||
      (!removed && record.identity !== await identity(dest))) throw new Error("Copy ownership could not be verified");
  return record;
}

function ours(owner: Owner) {
  return owner.pid === process.pid && owner.lease === lease;
}

function checkClaim(owner: Owner) {
  if (ours(owner)) return;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
    throw error;
  }
  throw new Error("Working copy belongs to another live session");
}

async function git(cwd: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[key];
  return (await run("git", ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    { cwd, env, maxBuffer: 32 * 1024 * 1024 })).stdout;
}

async function gitRoot(cwd: string): Promise<string> {
  return realpath((await git(cwd, "rev-parse", "--show-toplevel")).replace(/\n$/, ""));
}

async function projectRoot(cwd: string) {
  try {
    return await gitRoot(cwd);
  } catch (error) {
    if (error instanceof Error && "stderr" in error && typeof error.stderr === "string" &&
        error.stderr.startsWith("fatal: not a git repository (")) return;
    throw error;
  }
}

async function gitIndex(root: string) {
  return (await git(root, "rev-parse", "--path-format=absolute", "--git-path", "index")).replace(/\n$/, "");
}

async function missing(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
    throw error;
  }
}

// A nested source may now be a symlink in the commit used for revival. Recursive
// mkdir would follow it and could even create missing children outside the copy.
async function ensureNested(dest: string, cwd: string) {
  if (!inside(dest, cwd)) throw new Error("Source directory outside the worktree");
  let path = dest;
  for (const part of relative(dest, cwd).split(sep)) {
    if (!part) continue;
    path = join(path, part);
    if (await missing(path)) await mkdir(path);
    else if (!(await lstat(path)).isDirectory()) throw new Error(`Not a copy directory: ${path}`);
  }
}

async function seedGit(root: string, dest: string) {
  // Copy the actual index, not write-tree (which may refresh the source index). The
  // working file at the same path can contain a different edit, or be absent entirely.
  const index = await gitIndex(root);
  if (!await missing(index)) await copyFile(index, await gitIndex(dest));
  const files = await git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate");
  for (const file of files.split("\0")) {
    if (!file) continue;
    const path = join(root, file);
    if (!inside(root, path)) throw new Error("Invalid Git path");
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!stat) continue;
    if (await realpath(dirname(path)) !== dirname(path)) throw new Error(`Unsafe symlink in ${file}`);
    if (stat.isDirectory()) {
      // An untracked repository is listed with a trailing slash; a submodule
      // has gitlink mode. A normal tracked file replaced by a directory is
      // instead a deletion: ls-files lists its untracked children separately.
      const opaque = file.endsWith("/") || /(?:^|\0)160000 /.test(
        await git(root, "--literal-pathspecs", "ls-files", "--stage", "-z", "--", file),
      );
      if (opaque && (await readdir(path)).length) throw new Error(`Cannot safely copy populated Git directory: ${file}`);
      continue;
    }
    const target = join(dest, file);
    await mkdir(dirname(target), { recursive: true });
    if (stat.isSymbolicLink()) await symlink(await readlink(path), target);
    else if (stat.isFile()) await copyFile(path, target, constants.COPYFILE_EXCL);
    else throw new Error(`Cannot copy ${file}`);
  }
  // Fail before handing out a worktree whose index cannot be read (e.g. a missing split index).
  await git(dest, "ls-files", "--stage", "--", ".git");
}

// Hash sorted relative names, types, modes and actual contents. A same-size rewrite
// or a changed symlink is work too. Never follow a link while traversing a project.
async function inventory(root: string, copyTo?: string) {
  const hash = createHash("sha256");
  let count = 0;
  let bytes = 0;
  async function visit(dir: string) {
    for (const name of (await readdir(join(root, dir))).sort()) {
      const rel = join(dir, name);
      const path = join(root, rel);
      const target = copyTo && join(copyTo, rel);
      const stat = await lstat(path);
      if (++count > 100_000 || (!stat.isDirectory() && (bytes += stat.size) > 4 * 1024 ** 3)) {
        throw new Error("Copy exceeds 100,000 entries or 4 GiB");
      }
      hash.update(JSON.stringify([rel, stat.mode, stat.isDirectory() ? 0 : stat.size]));
      if (stat.isDirectory()) {
        if (target) await mkdir(target, { mode: 0o700 });
        await visit(rel);
        if (target) await chmod(target, stat.mode & 0o7777);
      } else if (stat.isSymbolicLink()) {
        const link = await readlink(path);
        if (target) await symlink(link, target);
        hash.update(link);
      } else if (stat.isFile()) {
        if (target) await copyFile(path, target, constants.COPYFILE_EXCL);
        for await (const chunk of createReadStream(target || path)) hash.update(chunk);
      } else throw new Error(`Cannot copy ${rel}`);
    }
  }
  await visit("");
  return hash.digest("hex");
}

export async function workingCopy(cwd: string, name: string, scope: CopyScope): Promise<{ cwd: string; branch?: string }> {
  const team = teamKey(scope);
  const source = await realpath(cwd);
  const root = await projectRoot(source);
  if (root && !inside(root, source)) throw new Error("Source directory outside the repository");
  if (inside(root ?? source, copiesRoot()) || inside(copiesRoot(), source)) throw new Error("Overlapping copy roots");
  const label = name.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64) || "worker";
  const id = `omp-swarm-${label}-${randomUUID().replaceAll("-", "")}`;
  const dest = join(await privateRoot(), id);
  const path = root ? join(dest, relative(root, source)) : dest;
  const base = { source, cwd: path, pid: process.pid, team, lease };
  if (!root) {
    await mkdir(dest, { mode: 0o700 });
    try {
      await save(dest, { ...base, identity: await identity(dest), inventory: await inventory(source, dest) });
      return { cwd: dest };
    } catch (error) {
      await rm(dest, { recursive: true, force: true });
      throw error;
    }
  }
  await git(root, "worktree", "add", "--no-checkout", "--no-track", "-b", id, dest, "HEAD");
  try {
    await seedGit(root, dest);
    await ensureNested(dest, path);
    await save(dest, { ...base, identity: await identity(dest), branch: id });
    return { cwd: path, branch: id };
  } catch (error) {
    // Only this unpublished, freshly allocated worktree can contain a partial seed.
    await git(root, "worktree", "remove", "--force", dest);
    await git(root, "branch", "-d", id);
    throw error;
  }
}

async function verifyWorktree(dest: string, owner: Owner) {
  const root = await gitRoot(owner.source);
  if (await gitRoot(dest) !== dest || join(dest, relative(root, owner.source)) !== owner.cwd ||
      await git(dest, "symbolic-ref", "HEAD") !== `refs/heads/${owner.branch}\n` ||
      await git(dest, "rev-parse", "--path-format=absolute", "--git-common-dir") !==
        await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")) {
    throw new Error("Worktree or branch no longer matches the copy");
  }
  return root;
}

async function claim(dest: string, owner: Owner) {
  checkClaim(owner);
  if (owner.branch) await verifyWorktree(dest, owner);
  if (await realpath(owner.cwd) !== owner.cwd) throw new Error("Copy directory has changed");
  if (!ours(owner)) await save(dest, { ...owner, pid: process.pid, lease });
  else claimed.set(owner.cwd, owner.team);
}

/** Explicit recovery only: a dead PID permits a claim, never automatic deletion. */
export async function claimCopy(cwd: string, scope: CopyScope): Promise<void> {
  const dest = destination(cwd);
  if (!dest) throw new Error(`Not a managed copy: ${cwd}`);
  const team = teamKey(scope);
  await exclusive(dest, async () => claim(dest, await ownerOf(dest, cwd, team)));
}

/** Call only after the worker has stopped. An unknown, busy or ambiguous copy is never deleted. */
export async function removeCopy(cwd: string, scope: CopyScope): Promise<Removal | undefined> {
  const dest = destination(cwd);
  if (!dest) return;
  const team = teamKey(scope);
  const kept = (reason: string) => ({ removed: false, note: `Kept ${cwd}: ${reason}` });
  try {
    return await exclusive(dest, async () => {
      const owner = await ownerOf(dest, cwd, team);
      if (!ours(owner) || claimed.get(cwd) !== team) return kept("owned by another session");
      if (owner.branch) {
        const root = await verifyWorktree(dest, owner);
        if (await git(dest, "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none")) {
          return kept("uncommitted changes");
        }
        if (/(?:^|\0)[a-zS] /.test(await git(dest, "ls-files", "-v", "-z"))) return kept("hidden index entries");
        const sourceBranch = (await git(root, "branch", "--show-current")).trim();
        if (!sourceBranch || sourceBranch === owner.branch) return kept("no independent source branch protects the commits");
        const head = (await git(dest, "rev-parse", "HEAD")).trim();
        try {
          await git(root, "merge-base", "--is-ancestor", head, `refs/heads/${sourceBranch}`);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === 1) return kept("commits not merged into the source");
          throw error;
        }
        await git(root, "worktree", "remove", dest);
        claimed.delete(cwd);
        // Save proof of the exact source and nested cwd for an explicit later revival.
        await rename(`${dest}.json`, `${dest}.removed`);
        const merged = await git(root, "branch", "-d", owner.branch).then(() => true, () => false);
        return { removed: true, note: `Removed ${cwd}; ${merged ? "merged" : "retained"} branch ${owner.branch}` };
      }
      if (await inventory(dest) !== owner.inventory) return kept("files changed since copying");
      if (await identity(dest) !== owner.identity) return kept("copy replaced");
      await rm(dest, { recursive: true });
      claimed.delete(cwd);
      await rm(`${dest}.json`);
      return { removed: true, note: `Removed ${cwd}` };
    });
  } catch (error) {
    return kept(error instanceof Error ? error.message : String(error));
  }
}

/** Do not infer completion by enumerating other sessions' records or testing their PIDs. */
export async function sweepCopies(finished: Iterable<string>, { sessionId, boardId }: CopyScope): Promise<string[]> {
  const kept: string[] = [];
  const scope = { sessionId, boardId };
  for (const cwd of finished) {
    const result = await removeCopy(cwd, scope);
    if (result && !result.removed) kept.push(result.note);
  }
  return kept;
}

/** Reclaim an existing worktree or recreate one that we demonstrably removed cleanly. */
export async function reviveCopy(cwd: string, branch: string, source: string, scope: CopyScope): Promise<void> {
  const team = teamKey(scope);
  const dest = destination(cwd);
  if (!dest || basename(dest) !== branch) throw new Error(`Not a managed worktree: ${cwd}`);
  await exclusive(dest, async () => {
    const removed = await missing(dest);
    const owner = await ownerOf(dest, cwd, team, removed);
    if (owner.branch !== branch || owner.source !== await realpath(source)) throw new Error("Wrong copy source or branch");
    if (!removed) return claim(dest, owner);
    checkClaim(owner);
    const root = await gitRoot(owner.source);
    if (join(dest, relative(root, owner.source)) !== cwd) throw new Error("Source directory has changed");
    const exists = await git(root, "branch", "--list", branch);
    await git(root, "worktree", "add", ...(exists ? [dest, branch] : ["--no-track", "-b", branch, dest, "HEAD"]));
    try {
      await ensureNested(dest, cwd);
      await save(dest, { ...owner, identity: await identity(dest), pid: process.pid, lease });
    } catch (error) {
      await git(root, "worktree", "remove", dest);
      if (!exists) await git(root, "branch", "-d", branch);
      throw error;
    }
    await rm(`${dest}.removed`);
  });
}
