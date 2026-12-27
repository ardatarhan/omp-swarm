#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { cpSync, lstatSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { installHost, isManagedStage } from './install.ts';

const root = resolve(import.meta.dir, '..');
const { files, name } = await Bun.file(join(root, 'package.json')).json();

function prepare(stage: string) {
  for (const file of ['package.json', ...files]) {
    cpSync(join(root, file), join(stage, file), {
      recursive: true,
      filter: source => basename(source) !== 'node_modules' && !lstatSync(source).isSymbolicLink(),
    });
  }
  // The SDK is patched in place. Never use Bun's Linux hard links into its cache.
  execFileSync(process.execPath, ['install', '--frozen-lockfile', '--linker=hoisted', '--backend=copyfile'], {
    cwd: stage, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'development' },
  });
}

async function linkPlugin(stage: string, activate: (register: () => void) => void) {
  // Only the staged SDK is available on a fresh install. Its dotenv loader may set
  // OMP_PROFILE after selecting a profile, so don't forward its mutations to the CLI.
  const env = { ...process.env };
  const { getActiveProfile, getPluginsNodeModules } = await import(Bun.resolveSync('@oh-my-pi/pi-utils/dirs', stage));
  const profile = getActiveProfile() ?? 'default';
  await import(Bun.resolveSync('@oh-my-pi/pi-utils/env', stage));
  const modules = getPluginsNodeModules();
  const legacy = join(modules, 'omp-swarm');
  if (lstatSync(legacy, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const manifest = Bun.file(join(legacy, 'package.json'));
    if (await manifest.exists()) {
      const pkg = await manifest.json();
      if ((pkg.name === 'omp-swarm' || pkg.name === name) && pkg.omp?.extensions) {
        throw new Error(`Remove the legacy OMP Swarm link at ${legacy} before running setup again.`);
      }
    }
  }

  // OMP's link command removes an existing path recursively, even a Git install.
  const link = join(modules, name);
  const current = lstatSync(link, { throwIfNoEntry: false });
  const previous = current?.isSymbolicLink() ? readlinkSync(link) : undefined;
  if (current && (!previous || !isManagedStage(previous))) {
    throw new Error(`Refusing to replace unmanaged ${link}. To switch from a standard install, run "omp plugin uninstall ${name}" first.`);
  }
  try {
    activate(() => {
      execFileSync('omp', ['--profile', profile, 'plugin', 'link', stage], { cwd: stage, stdio: 'inherit', env });
    });
  } catch (error) {
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === stage) unlinkSync(link);
    if (previous && !lstatSync(link, { throwIfNoEntry: false })) symlinkSync(previous, link);
    throw error;
  }
}

await installHost(prepare, linkPlugin);
