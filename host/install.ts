import { constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const version = '19.8.14';
const prefix = join(homedir(), '.local');
const base = join(prefix, 'share', 'omp-swarm');
const link = join(prefix, 'bin', 'omp-swarm');
const deps = resolve(import.meta.dir, '../node_modules');
const sdk = '@oh-my-pi/pi-coding-agent';

export function isManagedStage(path: string): boolean {
  return dirname(path) === base && /^\d+\.\d+\.\d+-[a-zA-Z0-9]{6}$/.test(basename(path))
    && !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
    && !!lstatSync(join(path, 'omp-swarm'), { throwIfNoEntry: false })?.isFile()
    && !!lstatSync(join(path, 'bun'), { throwIfNoEntry: false })?.isFile();
}

function checkLauncher() {
  const current = lstatSync(link, { throwIfNoEntry: false });
  if (!current) return;
  const target = current.isSymbolicLink() && readlinkSync(link);
  if (!target || basename(target) !== 'omp-swarm' || !isManagedStage(dirname(target))) {
    throw new Error(`Refusing to replace unmanaged ${link}`);
  }
  return target;
}

function checkModules(modules: string) {
  if (lstatSync(join(modules, '@oh-my-pi')).isSymbolicLink() || lstatSync(join(modules, sdk)).isSymbolicLink()) {
    throw new Error('Use a hoisted bun install, not a linked OMP SDK.');
  }
}

function copyDependencies(stage: string) {
  checkModules(deps);
  // Never patch a hard link or a shared package checkout.
  cpSync(deps, join(stage, 'node_modules'), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
}

export async function installHost(
  prepare: (stage: string) => void,
  withPlugin?: (stage: string, activate: (register: () => void) => void) => Promise<void>,
) {
  checkLauncher();
  mkdirSync(dirname(link), { recursive: true });
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(base, `${version}-`));
  const launcher = join(stage, 'omp-swarm');
  const modules = join(stage, 'node_modules');
  const host = join(modules, sdk);
  const cli = join(host, 'src/cli.ts');
  try {
    prepare(stage);
    checkModules(modules);
    const manifest = await Bun.file(join(host, 'package.json')).json();
    if (manifest.name !== sdk || manifest.version !== version) throw new Error(`Expected ${sdk}@${version}; run bun install --frozen-lockfile first.`);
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
    writeFileSync(launcher, `#!/bin/sh\nexec ${quote(bun)} ${quote(cli)} "$@"\n`, { mode: 0o755 });
    const output = execFileSync(launcher, ['--version'], { encoding: 'utf8' }).trim();
    if (!output.includes(`omp/${version}`)) throw new Error(`Unexpected host version: ${output}`);
    // Prepare the new symlink in the same filesystem. Leave the last working version intact.
    const pending = join(stage, 'activate');
    symlinkSync(launcher, pending);
    const activate = (register?: () => void) => {
      const previous = checkLauncher();
      // Registration writes OMP's runtime config. Don't start it unless activation succeeded.
      renameSync(pending, link);
      try {
        register?.();
      } catch (error) {
        if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === launcher) {
          if (previous) {
            symlinkSync(previous, pending);
            renameSync(pending, link);
          } else {
            rmSync(link);
          }
        }
        throw error;
      }
    };
    if (withPlugin) await withPlugin(stage, activate);
    else activate();
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  console.log(`Installed ${link}\nHost source: ${cli}`);
}

if (import.meta.main) await installHost(copyDependencies);
