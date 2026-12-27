import type { createAgentSession, CustomTool } from '@oh-my-pi/pi-coding-agent';
import { constants, realpathSync } from 'node:fs';
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { contains, localPath } from './claims.ts';

type Tools = NonNullable<NonNullable<Parameters<typeof createAgentSession>[0]>['customTools']>;
type Inspector = 'read' | 'grep' | 'find';
const maxFile = 1024 * 1024;
const maxOutput = 32 * 1024;
const truncated = '\n[truncated]';

class Output {
  private text = '';
  private bytes = 0;
  private count = 0;
  partial = false;

  constructor(private readonly limit: number) {}

  add(line: string): boolean {
    const prefix = this.count ? '\n' : '';
    const remaining = maxOutput - truncated.length - this.bytes - prefix.length;
    const bytes = Buffer.byteLength(line);
    if (this.count === this.limit || bytes > remaining) {
      if (this.count < this.limit && remaining > 0) {
        const data = Buffer.from(line);
        let end = remaining;
        while ((data[end] & 0xc0) === 0x80) end--;
        this.text += prefix + data.toString('utf8', 0, end);
      }
      this.partial = true;
      return false;
    }
    this.count++;
    this.bytes += prefix.length + bytes;
    this.text += prefix + line;
    return true;
  }

  result() {
    return this.partial ? this.text + truncated : this.text;
  }
}

// Darwin's O_NOFOLLOW_ANY (sys/fcntl.h) also protects ancestors of the resolved file.
const readFlags = constants.O_RDONLY | constants.O_NONBLOCK |
  (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW);

async function fileText(file: string, budget: { bytes: number }, output: Output, signal?: AbortSignal) {
  const before = await lstat(file);
  if (!before.isFile()) throw new Error('Expected a regular file');
  const handle = await open(file, readFlags);
  try {
    const opened = await handle.stat();
    // realpath cannot establish where an inode's other names live.
    if (opened.nlink !== 1) return undefined;
    const actual = process.platform === 'linux' ? await readlink(`/proc/self/fd/${handle.fd}`) : await realpath(file);
    if (actual !== file || !opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
      throw new Error('File changed during access');
    }
    const size = Math.min(opened.size, maxFile, budget.bytes);
    if (size < opened.size) output.partial = true;
    budget.bytes -= size;
    const buffer = Buffer.allocUnsafe(size);
    let used = 0;
    while (used < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, used, size - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const data = buffer.subarray(0, used);
    if (data.includes(0)) return undefined;
    return data.toString('utf8');
  } finally {
    await handle.close();
  }
}

// Only the starting path can be an alias. Never recurse through directory links,
// and verify each child again before returning its name or opening its contents.
async function* entries(start: string, recursive: boolean, output: Output, signal?: AbortSignal) {
  const directories = [start];
  let remaining = 10_000;
  while (directories.length) {
    const directory = directories.pop()!;
    if (await realpath(directory) !== directory) throw new Error('Directory changed during access');
    for await (const item of await opendir(directory)) {
      signal?.throwIfAborted();
      if (!remaining--) {
        output.partial = true;
        return;
      }
      if (item.isSymbolicLink() || (!item.isFile() && !item.isDirectory())) continue;
      if (recursive && item.isDirectory() && (item.name === '.git' || item.name === 'node_modules')) continue;
      const file = join(directory, item.name);
      if (await realpath(file) !== file) continue;
      if (!recursive || item.isFile()) yield file;
      else directories.push(file);
    }
  }
}

const descriptions = {
  read: 'Read a local text file (1-based line offset and limit), or list a directory. Exact approved skill file paths are allowed.',
  grep: 'Search local text for a literal pattern; case sensitive unless case is false. Returns path:line:text.',
  find: 'Find local files by glob pattern relative to path, e.g. **/*.ts. A simple pattern matches basenames.',
};
const string = { type: 'string', minLength: 1, maxLength: 4096 };
const positive = { type: 'integer', minimum: 1 };

export function readOnlyTools(root: string, skillFiles: string[], names: string[]): Tools {
  const selected = [...new Set(names)].filter((name): name is Inspector => name === 'read' || name === 'grep' || name === 'find');
  if (!selected.length) return [];
  const workspace = resolve(root);
  const project = realpathSync(workspace);
  const skills = new Map(skillFiles.map(file => {
    const path = resolve(workspace, localPath(file));
    return [path, join(realpathSync(dirname(path)), basename(path))];
  }));

  async function inspect(name: Inspector, args: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { path = name === 'read' ? undefined : '.', pattern, limit = name === 'read' ? 1000 : 200, offset = 1 } = args;
    if (typeof path !== 'string' || path.length > 4096 || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1 ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || (args.case !== undefined && typeof args.case !== 'boolean')) {
      throw new Error('Expected local path and positive line limits');
    }
    if (name !== 'read' && (typeof pattern !== 'string' || !pattern || pattern.length > 4096)) throw new Error('Expected a search pattern');
    const query = typeof pattern === 'string' ? pattern : '';
    if (name === 'find' && isAbsolute(localPath(query))) throw new Error('Expected a relative glob');
    const glob = name === 'find' ? new Bun.Glob(query) : undefined;
    const needle = args.case === false ? query.toLowerCase() : query;
    const requested = resolve(workspace, localPath(path));
    const skill = skills.get(requested);
    if (!skill && !contains(workspace, requested) && !contains(project, requested)) throw new Error('Outside worker workspace');
    const start = await realpath(requested);
    if (skill ? start !== skill : !contains(project, start)) throw new Error('Outside worker workspace');
    const info = await lstat(start);
    if (!info.isFile() && (skill || !info.isDirectory())) throw new Error('Expected a local file or workspace directory');
    const output = new Output(limit);
    const budget = { bytes: 16 * maxFile };
    const candidates = info.isDirectory() ? entries(start, name !== 'read', output, signal) : [start];
    files: for await (const file of candidates) {
      signal?.throwIfAborted();
      const display = skill ? basename(file) : relative(project, file);
      if (name === 'read' && info.isDirectory()) {
        if (!output.add(basename(file))) break;
        continue;
      }
      if (glob) {
        const value = query.includes('/') && info.isDirectory() ? relative(start, file) : basename(file);
        if (glob.match(value) && !output.add(display)) break;
        continue;
      }
      if (!budget.bytes) {
        output.partial = true;
        break;
      }
      const text = await fileText(file, budget, output, signal);
      if (text === undefined) {
        if (!info.isDirectory()) throw new Error('Expected a text file without hard links');
        continue;
      }
      let pos = 0;
      for (let line = 1; pos < text.length; line++) {
        const end = text.indexOf('\n', pos);
        const row = text.slice(pos, end === -1 ? text.length : end).replace(/\r$/, '');
        if (name === 'read') {
          if (line >= offset && !output.add(row)) break files;
          if (args.limit !== undefined && line === offset + limit - 1) break files;
        } else if ((args.case === false ? row.toLowerCase() : row).includes(needle)) {
          if (!output.add(`${display}:${line}:${row}`)) break files;
        }
        if (end === -1) break;
        pos = end + 1;
      }
    }
    signal?.throwIfAborted();
    return output.result();
  }

  return selected.map((name): CustomTool => {
    const properties = {
      path: string, limit: positive, i: string,
      ...(name === 'read' ? { offset: positive } : { pattern: string }),
      ...(name === 'grep' ? { case: { type: 'boolean' } } : {}),
    };
    return {
      name, label: name, description: descriptions[name] + ' Searches skip symlinks, .git and node_modules. Text limited to the first MiB of single-link files.',
      loadMode: 'essential', approval: 'read',
      parameters: { type: 'object', properties, required: [name === 'read' ? 'path' : 'pattern'], additionalProperties: false },
      async execute(_id, params, _update, _ctx, signal) {
        if (!params || typeof params !== 'object' || Object.keys(params).some(key => !Object.hasOwn(properties, key))) {
          throw new Error('Invalid inspection parameters');
        }
        const text = await inspect(name, params as Record<string, unknown>, signal);
        return { content: [{ type: 'text', text }] };
      },
    };
  });
}
