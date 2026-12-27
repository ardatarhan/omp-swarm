import { expect, test } from 'bun:test';
import { parse, address, toolDelta } from '../src/commands.ts';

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
