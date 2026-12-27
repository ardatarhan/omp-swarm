const actions = ['board', 'agents', 'diff', 'web', 'web stop', 'stop'] as const;
type Request = { action: typeof actions[number] | 'prompt' } | { action: 'start'; goal: string };

export function parse(input: string): Request {
  const goal = input.trim();
  if (!goal) return { action: 'prompt' };
  const command = goal.replace(/\s+/g, ' ');
  const action = actions.find(name => name === command);
  return action ? { action } : { action: 'start', goal };
}

export function completions(prefix: string) {
  const matches = actions.filter(name => name.startsWith(prefix.trimStart()));
  return matches.length ? matches.map(value => ({ value, label: value })) : null;
}

export function address(input: string) {
  const match = /^@([a-z][\w-]*)\s+(\S[\s\S]*)$/i.exec(input);
  if (!match) return;
  const name = match[1].toLowerCase();
  if (name !== 'coordinator' && name !== 'all') return { name, text: match[2] };
}

/** Restore just our additions, never a snapshot of the user's old loadout. */
export function toolDelta(current: string[], names: readonly string[], enable: boolean, owned: string[]) {
  if (!enable) return { active: current.filter(name => !owned.includes(name)), owned: [] as string[] };
  const added = names.filter(name => !current.includes(name));
  return { active: [...current, ...added], owned: [...new Set([...owned, ...added])] };
}
