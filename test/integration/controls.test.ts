import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Board } from '../../src/board.ts';
import { dispatchBlock } from '../../src/controls.ts';
import { launchOmp } from './omp.ts';

test('a stop warning cannot unlock wrappers, and child calls are independent of the next goal', () => {
  const board = new Board();
  const names = ['swarm', 'read_board', 'post_to_board', 'swarm_wait'];
  const blocked = (toolName: string, parentToolCallId?: string) =>
    dispatchBlock(board, names, 'main', { toolName, parentToolCallId });
  expect(blocked('edit')).toBeUndefined();
  board.record({ type: 'start', title: 'Review', goal: 'Review' });
  board.record({ type: 'dispatch', state: 'warned' });
  for (const tool of ['grep', 'write', 'eval', 'bash', 'task', 'codemode', 'lsp', 'mcp__files_read', 'custom_wrapper']) {
    expect(blocked(tool)?.block).toBe(true);
  }
  for (const tool of [...names, 'ask', 'todo']) expect(blocked(tool)).toBeUndefined();
  expect(dispatchBlock(board, names, 'sub', { toolName: 'edit' })).toBeUndefined();
  expect(blocked('mcp__files_read', 'external:123')).toBeUndefined();
  expect(blocked('mcp__files_read', 'eval:123')?.block).toBe(true);
  board.record({ type: 'finish' });
  expect(blocked('edit')).toBeUndefined();
});

test('workspace calls require a successful assignment on every goal, not in ordinary chat', async () => {
  const read = { tool: 'read', args: { path: 'evidence.txt' } };
  const replies = [
    read,
    { tool: 'swarm', args: { action: 'add', name: 'coordinator', brief: 'Invalid assignment' } },
    read,
    { tool: 'bash', args: { command: 'cat evidence.txt' } },
    { tool: 'swarm', args: { action: 'add', name: 'checker', brief: 'Verify assignment', readOnly: true } },
    read,
    { text: 'FirstAssigned' },
    read,
    { tool: 'post_to_board', args: { message: '@checker Verify again' } },
    read,
    { text: 'SecondAssigned' },
  ];
  const results: string[] = [];
  let step = 0;
  await using cli = await launchOmp(['.'], request => {
    const tools = request.tools.map(t => t.function.name);
    if (tools.includes('swarm')) {
      // A Hub completion notice can follow a tool result, or wake the coordinator before the next goal.
      if (step === 7 && !request.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('Check again'))) {
        return { text: 'Checker parked' };
      }
      if (step && step < replies.length && 'tool' in replies[step - 1]) {
        results.push(JSON.stringify(request.messages.findLast(m => m.role === 'tool')?.content));
      }
      return replies[step++] ?? { text: 'Checker parked' };
    }
    if (tools.includes('post_to_board')) {
      return { tool: 'post_to_board', args: { message: 'Checked', status: 'done', wait: true } };
    }
    const last = request.messages.at(-1);
    if (last?.role !== 'tool') return read;
    return { text: JSON.stringify(last.content).includes('WorkspaceEvidence') ? 'OrdinaryReadAllowed' : 'OrdinaryReadFailed' };
  });
  writeFileSync(join(cli.cwd, 'evidence.txt'), 'WorkspaceEvidence');
  await cli.screen(/fixture-parent/);
  cli.send('Read the evidence\r');
  await cli.screen(/OrdinaryReadAllowed/);
  cli.send('/swarm Check evidence\r');
  await cli.screen(/FirstAssigned/);
  cli.send('\x1bs');
  await cli.screen(/Swarm board/);
  cli.send('q');
  await cli.screen(/fixture-parent/);
  cli.send('/swarm Check again\r');
  await cli.screen(/SecondAssigned/);
  for (const i of [0, 2, 3, 6]) {
    expect(results[i]).toMatch(/assign.*worker/i);
    expect(results[i]).not.toContain('WorkspaceEvidence');
  }
  expect(results[5]).toContain('WorkspaceEvidence');
  expect(results[8]).toContain('WorkspaceEvidence');
}, 20000);
