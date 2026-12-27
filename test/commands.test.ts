import { expect, test } from 'bun:test';
import { parse, address, completions, toolDelta } from '../src/commands.ts';
import { resolveLanguage } from '../src/language.ts';

test('auto recognizes short Turkish goals without reading English contractions as Turkish words', () => {
  expect(resolveLanguage('auto', 'Forma bak')).toBe('tr');
  expect(resolveLanguage('auto', "I've found a bug")).toBe('en');
  expect(resolveLanguage('auto', 'We’ve updated the login')).toBe('en');
});

test('language choices and invalid settings never dispatch a goal', () => {
  expect(parse('lang  en')).toEqual({ action: 'lang', value: 'en' });
  expect(parse('lang')).toEqual({ action: 'lang', value: '' });
  for (const input of ['lang de', 'lang en fr']) expect(parse(input).action).toBe('lang');
  expect(parse('language server')).toEqual({ action: 'start', goal: 'language server' });
  expect(completions('lang ')?.map(c => c.value)).toEqual(['lang tr', 'lang en', 'lang auto']);
});

test('reserve config, including typos, without claiming configuration tasks', () => {
  expect(parse(' config  ')).toEqual({ action: 'config', value: '' });
  expect(parse('config  edit')).toEqual({ action: 'config', value: 'edit' });
  expect(parse('config reset')).toEqual({ action: 'config', value: 'reset' });
  expect(parse('config reset now').action).toBe('config');
  expect(parse('configuration file')).toEqual({ action: 'start', goal: 'configuration file' });
  expect(completions('config ')?.map(c => c.value)).toEqual(['config edit', 'config reset']);
});

test('only whole commands are reserved; a task keeps internal whitespace', () => {
  expect(parse('  ')).toEqual({ action: 'prompt' });
  expect(parse(' web  stop ')).toEqual({ action: 'web stop' });
  expect(parse('web panelini  düzelt')).toEqual({ action: 'start', goal: 'web panelini  düzelt' });
  expect(parse('stop the timer')).toEqual({ action: 'start', goal: 'stop the timer' });
  expect(parse('diff')).toEqual({ action: 'diff' });
});

test('only an initial, named addressee starts a private turn', () => {
  expect(address('@Ui-1 ilk\nikinci')).toEqual({ name: 'ui-1', text: 'ilk\nikinci' });
  for (const text of ['@ui', '@api   ', 'mail@ui ab', 'x @ui test', '@coordinator sor', '@all grup', '`@test bak`']) {
    expect(address(text)).toBeUndefined();
  }
});

test('deactivation preserves preexisting tools and loadout changes made during a task', () => {
  const names = ['swarm', 'read_board', 'swarm_wait'];
  const enabled = toolDelta(['read_board', 'task', 'read'], names, true, []);
  expect(enabled.active).toEqual(['read_board', 'task', 'read', 'swarm', 'swarm_wait']);
  const again = toolDelta(enabled.active, names, true, enabled.owned);
  const disabled = toolDelta([...again.active.filter(k => k !== 'read'), 'edit'], names, false, again.owned);
  expect(disabled.active).toEqual(['read_board', 'task', 'edit']);
  expect(disabled.owned).toEqual([]);
});
