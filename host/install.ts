import { constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const version = '19.8.14';
const prefix = join(homedir(), '.local');
const base = join(prefix, 'share', 'omp-swarm');
const link = join(prefix, 'bin', 'omp-swarm');
const deps = resolve(import.meta.dir, '../node_modules');
const sdk = '@oh-my-pi/pi-coding-agent';
const manifest = await Bun.file(join(deps, sdk, 'package.json')).json();
if (manifest.name !== sdk || manifest.version !== version) throw new Error(`Expected ${sdk}@${version}; run bun install --frozen-lockfile first.`);
const current = lstatSync(link, { throwIfNoEntry: false });
if (current && (!current.isSymbolicLink() || dirname(dirname(readlinkSync(link))) !== base)) {
  throw new Error(`Refusing to replace unmanaged ${link}`);
}
mkdirSync(dirname(link), { recursive: true });
mkdirSync(base, { recursive: true, mode: 0o700 });
const stage = mkdtempSync(join(base, `${version}-`));
const launcher = join(stage, 'omp-swarm');
const cli = `node_modules/${sdk}/src/cli.ts`;
try {
  // Reflink where available. Never patch a hard link or a shared package checkout.
  const modules = join(stage, 'node_modules');
  if (lstatSync(join(deps, '@oh-my-pi')).isSymbolicLink() || lstatSync(join(deps, sdk)).isSymbolicLink()) {
    throw new Error('Use a hoisted bun install, not a linked OMP SDK.');
  }
  cpSync(deps, modules, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  const host = join(modules, sdk);
  const patch = await Bun.file(join(import.meta.dir, `omp-${version}.patch`)).text();
  for (const [, file] of patch.matchAll(/^\+\+\+ b\/(src\/[^\s]+)$/gm)) {
    let target = host;
    for (const segment of file.split('/')) {
      target = join(target, segment);
      if (segment === '..' || lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Unsafe SDK path: ${file}`);
    }
  }
  execFileSync('patch', ['-p1', '-F', '0', '-f'], { cwd: host, input: patch, stdio: ['pipe', 'inherit', 'inherit'] });
  const bun = join(stage, 'bun');
  copyFileSync(process.execPath, bun, constants.COPYFILE_FICLONE);
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  writeFileSync(launcher, `#!/bin/sh\nexec ${quote(bun)} ${quote(join(stage, cli))} "$@"\n`, { mode: 0o755 });
  const output = execFileSync(launcher, ['--version'], { encoding: 'utf8' }).trim();
  if (!output.includes(`omp/${version}`)) throw new Error(`Unexpected host version: ${output}`);
  // Prepare the new symlink in the same filesystem. Leave the last working version intact.
  const pending = join(stage, 'activate');
  symlinkSync(launcher, pending);
  renameSync(pending, link);
} catch (error) {
  rmSync(stage, { recursive: true, force: true });
  throw error;
}
console.log(`Installed ${link}\nHost source: ${join(stage, cli)}`);
