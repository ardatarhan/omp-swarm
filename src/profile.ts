import { linkSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultProfile, parseConfig, readOptional, type SwarmFile } from './config.ts';
import { languageModes, type LanguageMode } from './language.ts';

export function formatProfile(profile: SwarmFile) {
  return JSON.stringify(profile, null, 2) + '\n';
}

// A new profile must become visible complete, even when two OMP processes start together.
function save(dir: string, before: string | undefined, text: string) {
  const path = join(dir, 'swarm.json');
  const temp = `${path}.${crypto.randomUUID()}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    if (before === undefined) {
      linkSync(temp, path);
    } else {
      if (readOptional(path) !== before) throw new Error(`${path} changed. Reopen /swarm config edit.`);
      if (lstatSync(path).isSymbolicLink()) throw new Error(`Edit the symlink target of ${path} directly.`);
      renameSync(temp, path);
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

export function initializeProfile(dir: string): LanguageMode {
  const path = join(dir, 'swarm.json');
  const text = readOptional(path);
  const profile = text === undefined ? defaultProfile() : parseConfig(text, path);
  const legacy = join(dir, 'swarm-language');
  const value = readOptional(legacy)?.trim();
  const old = languageModes.find(mode => mode === value);
  if (text === undefined || (profile.language === undefined && old)) {
    if (old) profile.language = old;
    try {
      save(dir, text, formatProfile(profile));
    } catch (error) {
      if (text !== undefined || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return parseConfig(readOptional(path)!, path).language ?? 'en';
    }
  }
  if (old) rmSync(legacy, { force: true });
  return profile.language ?? 'en';
}

export function setProfileLanguage(dir: string, language: LanguageMode) {
  const path = join(dir, 'swarm.json');
  const text = readOptional(path);
  const profile = text === undefined ? defaultProfile() : parseConfig(text, path);
  if (text === undefined || profile.language !== language) save(dir, text, formatProfile({ ...profile, language }));
}

// Read the raw file so the editor can repair a policy that failed validation on startup.
export async function editProfile(dir: string, prompt: (text: string) => Promise<string | undefined>) {
  const path = join(dir, 'swarm.json');
  const before = readOptional(path);
  const text = await prompt(before ?? formatProfile(defaultProfile()));
  if (text === undefined) return;
  const profile = parseConfig(text, path);
  save(dir, before, text.trimEnd() + '\n');
  return profile.language ?? 'en';
}
