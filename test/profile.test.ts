import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editProfile, initializeProfile, setProfileLanguage } from '../src/profile.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-profile-'));
  const file = join(dir, 'swarm.json');
  return { dir, file, legacy: join(dir, 'swarm-language'), read: () => readFileSync(file, 'utf8'),
    [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
}

test('first launch migrates the old language into a private profile and never replaces later settings', () => {
  using p = fixture();
  writeFileSync(p.legacy, 'tr\n');
  expect(initializeProfile(p.dir)).toBe('tr');
  expect(JSON.parse(p.read())).toMatchObject({ language: 'tr', maxWorkers: 6, models: { reviewer: { tools: ['read', 'grep'] } } });
  expect(statSync(p.file).mode & 0o077).toBe(0);
  expect(existsSync(p.legacy)).toBe(false);
  const custom = '{"language":"en","maxWorkers":1}';
  writeFileSync(p.file, custom);
  writeFileSync(p.legacy, 'auto');
  expect(initializeProfile(p.dir)).toBe('en');
  expect(p.read()).toBe(custom);
});

test('migration and subsequent language changes keep an existing partial policy intact', () => {
  using p = fixture();
  const policy = { maxWorkers: 1, models: { api: { tools: [], model: ['p/a', 'q/b'], codemode: false } } };
  writeFileSync(p.file, JSON.stringify(policy));
  writeFileSync(p.legacy, 'en\n');
  expect(initializeProfile(p.dir)).toBe('en');
  for (const language of ['auto', 'tr', 'en'] as const) {
    setProfileLanguage(p.dir, language);
    expect(initializeProfile(p.dir)).toBe(language);
    expect(JSON.parse(p.read())).toEqual({ ...policy, language });
  }
});

test('an invalid profile survives startup and language changes and can be repaired in the editor', async () => {
  using p = fixture();
  writeFileSync(p.legacy, 'tr');
  for (const bad of ['{', '{"maxWorkers":13}', '{"language":"de"}']) {
    writeFileSync(p.file, bad);
    expect(() => initializeProfile(p.dir)).toThrow(/swarm.json/);
    expect(() => setProfileLanguage(p.dir, 'en')).toThrow(/swarm.json/);
    expect(p.read()).toBe(bad);
    expect(existsSync(p.legacy)).toBe(true);
    expect(await editProfile(p.dir, async text => {
      expect(text).toBe(bad);
      return '{"maxWorkers":1,"language":"en"}';
    })).toBe('en');
    expect(JSON.parse(p.read()).maxWorkers).toBe(1);
    writeFileSync(p.legacy, 'tr');
  }
});

test('cancel, invalid submissions and stale edits cannot destroy profile changes', async () => {
  using p = fixture();
  initializeProfile(p.dir);
  const before = p.read();
  expect(await editProfile(p.dir, async () => undefined)).toBeUndefined();
  await expect(editProfile(p.dir, async () => '{"maxWorkers":0}')).rejects.toThrow(/maxWorkers/);
  expect(p.read()).toBe(before);
  await expect(editProfile(p.dir, async () => {
    writeFileSync(p.file, '{"maxWorkers":1}');
    return '{"maxWorkers":7}';
  })).rejects.toThrow(/changed/);
  expect(p.read()).toBe('{"maxWorkers":1}');
  expect(readdirSync(p.dir)).toEqual(['swarm.json']);
});
