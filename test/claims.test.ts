import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { CustomTool } from '@oh-my-pi/pi-coding-agent';
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, Claims, conflict } from '../src/claims.ts';
import { readOnlyTools } from '../src/readonly.ts';

let dir: string, root: string, skill: string, secret: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'swarm-claims-'));
  root = join(dir, 'project');
  const outside = join(dir, 'project-extra');
  skill = join(outside, 'SKILL.md');
  secret = join(outside, 'secret.md');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'src2'));
  await mkdir(outside);
  await writeFile(join(root, 'src', 'a.ts'), 'first\nNeedle inside\nlast\n');
  await writeFile(join(root, 'src2', 'b.md'), 'another needle');
  await writeFile(skill, 'approved needle');
  await writeFile(secret, 'private needle');
  await symlink('src', join(root, 'alias'));
  await symlink(outside, join(root, 'escape'));
  await symlink(secret, join(root, 'src', 'leak.md'));
  await symlink('missing', join(root, 'broken'));
});

afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test('R2: existing aliases, future children and filesystem case agree without claiming similarly named siblings', async () => {
  const src = await canonical(root, 'src');
  const file = await canonical(root, 'alias/a.ts');
  expect(file).toBe(await canonical(root, join(root, 'src', 'a.ts')));
  expect(await canonical(root, 'alias/new/sub')).toBe(join(src, 'new/sub'));
  expect(conflict([src], [file])).toBe(true);
  expect(conflict([file], [src])).toBe(true);
  expect(conflict([src], [await canonical(root, 'src2')])).toBe(false);
  expect(conflict([], [src])).toBe(true);
  expect(conflict([file], [])).toBe(true);
  expect(await canonical(root, 'src/Future')).toBe(await canonical(root, 'SRC/future'));
});

test('ownership rejects dangling ancestors, files as parents, traversal and external paths', async () => {
  for (const path of ['broken', 'broken/child', 'src/a.ts/child', 'src/../src', 'escape/new', 'src/leak.md', secret, 'skill://x', '']) {
    await expect(canonical(root, path)).rejects.toThrow();
  }
});

test('ownership cannot split an inode across names, including through an alias', async () => {
  await link(join(root, 'src', 'a.ts'), join(root, 'src2', 'other.ts'));
  for (const path of ['src/a.ts', 'alias/a.ts', 'src2/other.ts']) {
    await expect(canonical(root, path)).rejects.toThrow();
  }
});

test('Unicode-equivalent names share a conservative key regardless of current children', async () => {
  await writeFile(join(root, 'src', 'Ö'), 'occupied');
  expect(await canonical(root, 'src/Ö')).toBe(await canonical(root, 'src/o\u0308'));
  expect(await canonical(root, 'src/WEIẞ.TS')).toBe(await canonical(root, 'src/weiss.ts'));
});

test('creating a missing ancestor does not let a second writer bypass the held reservation', async () => {
  const claims = new Claims();
  const { signal } = new AbortController();
  const before = await canonical(root, 'src/new/New.TS');
  const release = await claims.acquire([before], signal);
  await mkdir(join(root, 'src', 'new'));
  const during = await canonical(root, 'src/new/New.TS');
  expect(during).toBe(before);
  let granted = false;
  const waiting = claims.acquire([during], signal).then(unlock => { granted = true; return unlock; });
  await writeFile(join(root, 'src', 'new', 'New.TS'), 'created');
  expect(await canonical(root, 'alias/new/New.TS')).toBe(before);
  expect(granted).toBe(false);
  release();
  (await waiting)();
});

test('claiming future children in a directory with no probeable names errs on the side of conflict', async () => {
  await mkdir(join(root, 'src', '123'));
  const upper = await canonical(root, 'src/123/New.TS');
  const lower = await canonical(root, 'alias/123/new.ts');
  expect(conflict([upper], [lower])).toBe(true);
  await writeFile(join(root, 'src', '123', 'New.TS'), 'occupied');
  expect(conflict([upper], [await canonical(root, 'src/123/New.TS')])).toBe(true);
});

test('R2: multi-path waits reserve their place while independent writers pass', async () => {
  const claims = new Claims();
  const { signal } = new AbortController();
  const unlock = await claims.acquire([await canonical(root, 'src')], signal);
  const events: string[] = [];
  const request = (name: string, paths: string[]) => claims.acquire(paths, signal).then(release => {
    events.push(name);
    return release;
  });
  const first = request('first', [await canonical(root, 'alias/a.ts'), '/b']);
  const second = request('second', ['/b']);
  const independent = await request('independent', [await canonical(root, 'src2')]);
  expect(events).toEqual(['independent']);
  unlock();
  const releaseFirst = await first;
  unlock();
  await Promise.resolve();
  expect(events).toEqual(['independent', 'first']);
  releaseFirst();
  (await second)();
  independent();
  expect(events).toEqual(['independent', 'first', 'second']);
});

test('cancelling a waiting unknown claim immediately unblocks later names; active claims last until release', async () => {
  const claims = new Claims();
  const active = new AbortController();
  const waiting = new AbortController();
  const { signal } = new AbortController();
  const release = await claims.acquire(['/a'], active.signal);
  const unknown = claims.acquire([], waiting.signal);
  let started = false;
  const next = claims.acquire(['/b'], signal).then(unlock => { started = true; return unlock; });
  active.abort();
  await Promise.resolve();
  expect(started).toBe(false);
  waiting.abort(new Error('removed'));
  await expect(unknown).rejects.toThrow('removed');
  await expect(claims.acquire([], waiting.signal)).rejects.toThrow('removed');
  (await next)();
  let exclusive = false;
  const pending = claims.acquire([], signal).then(unlock => { exclusive = true; return unlock; });
  await Promise.resolve();
  expect(exclusive).toBe(false);
  release();
  (await pending)();
});

test('a shared cancellation cannot promote a sibling waiter while dispatching abort listeners', async () => {
  const claims = new Claims();
  const active = new AbortController();
  const shared = new AbortController();
  const release = await claims.acquire(['/a'], active.signal);
  const queued = [claims.acquire([], shared.signal), claims.acquire(['/b'], shared.signal)];
  const reason = new Error('batch cancelled');
  shared.abort(reason);
  expect(await Promise.allSettled(queued)).toEqual([
    { status: 'rejected', reason }, { status: 'rejected', reason },
  ]);
  (await claims.acquire(['/b'], active.signal))();
  release();
});

function worker() {
  const tools = readOnlyTools(root, [skill], ['read', 'grep', 'find']) as CustomTool[];
  return async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const tool = tools.find(tool => tool.name === name)!;
    const result = await tool.execute('call', args, undefined, undefined as never, signal);
    return result.content.map(block => block.type === 'text' ? block.text : '').join('\n');
  };
}

test('worker only receives requested inspectors and reads local files and exact skill files', async () => {
  expect(readOnlyTools(root, [], ['bash', 'grep', 'grep', 'write']).map(tool => tool.name)).toEqual(['grep']);
  const call = worker();
  expect(await call('read', { path: 'alias/a.ts', offset: 2, limit: 1 })).toBe('Needle inside');
  expect(await call('read', { path: skill })).toContain('approved needle');
  expect(await call('grep', { path: skill, pattern: 'approved' })).toContain('approved needle');
  for (const path of [secret, join(dir, 'project-extra'), 'src/leak.md', 'escape/SKILL.md', 'broken', '@../',
    '../project/src/a.ts', 'file://' + secret, 'https://example.com', 'skill://x', 'git://diff', '~/file', '..\\secret', '\0']) {
    for (const name of ['read', 'grep', 'find']) {
      await expect(call(name, name === 'read' ? { path } : { path, pattern: 'x' })).rejects.toThrow();
    }
  }
});

test('find, directory reads and grep omit escaping links and never traverse cycles or skill siblings', async () => {
  await symlink(root, join(root, 'src', 'loop'));
  const call = worker();
  const found = await call('find', { pattern: '**/*.md' });
  expect(found).toContain('src2/b.md');
  expect(found).not.toMatch(/a\.ts|leak|secret|SKILL/);
  const listing = await call('read', { path: 'src' });
  expect(listing).toContain('a.ts');
  expect(listing).not.toContain('leak');
  const lines = await call('grep', { pattern: 'needle', case: false });
  expect(lines).toContain('src/a.ts:2:Needle inside');
  expect(lines).toContain('src2/b.md:1:another needle');
  expect(lines).not.toMatch(/private|approved|escape|loop/);
});

test('multi-linked files cannot import content from outside the project or replace an approved skill', async () => {
  const call = worker();
  await link(secret, join(root, 'import.md'));
  await rm(skill);
  await link(secret, skill);
  await expect(call('read', { path: 'import.md' })).rejects.toThrow();
  await expect(call('read', { path: skill })).rejects.toThrow();
  const matches = await call('grep', { pattern: 'needle' });
  expect(matches).toContain('another needle');
  expect(matches).not.toContain('private');
});

test('later symlink substitutions do not extend skill or project access', async () => {
  const call = worker();
  await rename(skill, skill + '.old');
  await symlink(secret, skill);
  await rename(join(root, 'src'), join(root, 'saved'));
  await symlink(join(dir, 'project-extra'), join(root, 'src'));
  await expect(call('read', { path: skill })).rejects.toThrow();
  await expect(call('grep', { path: 'src/secret.md', pattern: 'private' })).rejects.toThrow();
  await rename(root, root + '.old');
  await symlink(join(dir, 'project-extra'), root);
  await expect(call('read', { path: 'secret.md' })).rejects.toThrow();
});

test('implicit line caps signal missing data without marking explicit slices or exact EOF partial', async () => {
  const call = worker();
  await writeFile(join(root, 'many'), 'x\n'.repeat(1000) + 'last\n');
  const first = await call('read', { path: 'many' });
  expect(first).toContain('[truncated]');
  expect(first).not.toContain('last');
  expect(await call('read', { path: 'many', offset: 1001 })).toBe('last');
  expect(await call('read', { path: 'many', limit: 2 })).toBe('x\nx');
  expect(await call('read', { path: 'many', offset: 2 })).toBe('x\n'.repeat(999) + 'last');
});

test('inspectors bound long results, reject unsafe parameters and honor cancellation', async () => {
  await writeFile(join(root, 'wide'), 'needle ' + '界'.repeat(50_000));
  const call = worker();
  for (const result of [await call('read', { path: 'wide' }), await call('grep', { pattern: 'needle', path: 'wide' })]) {
    expect(result).toContain('needle');
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(32 * 1024);
    expect(result).not.toContain('�');
  }
  await expect(call('read', { path: 'wide', limit: -1 })).rejects.toThrow();
  await expect(call('find', { pattern: '../**' })).rejects.toThrow();
  await expect(call('grep', { pattern: '', path: '.' })).rejects.toThrow();
  await expect(call('find', { pattern: '*' }, AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled');
});
