import { expect, test } from 'bun:test';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchOmp } from './omp.ts';

// The stock CLI has no bridge. Test the independently installed or staged patched host.
test.skipIf(!process.env.SWARM_TEST_CLI)('external handles use the live parent registry, validation, approvals and hooks', async () => {
  await using omp = await launchOmp([
    join(import.meta.dir, 'bridge-provider.ts'), join(import.meta.dir, 'bridge-caller.ts'),
  ], () => ({ text: 'No provider call expected.' }), async agent => {
    await appendFile(join(agent, 'config.yml'), 'tools:\n  approval:\n    bridge_denied: deny\n    mcp__library_lookup: allow\n');
    await writeFile(join(agent, 'mcp.json'), JSON.stringify({ mcpServers: {
      library: { command: process.execPath, args: [join(import.meta.dir, 'bridge-mcp.ts')] },
    } }));
  });
  await omp.screen(/fixture-parent/);
  omp.send('/bridge-probe\r');
  expect(await omp.event('bridge')).toMatchObject({
    builtIn: false, alias: false, spoof: false, inactive: false, readOnly: true, dynamicReadOnly: false,
    badInput: true, denied: true, blocked: true, aborted: true, invalidRewrite: true,
    result: { content: [{ type: 'text', text: 'hooked:revised' }], details: { calls: 1, delegate: false } },
    mcpHint: true, mcpReadOnly: false, mcpText: 'library:blue',
    revokedDuringCall: true, revoked: true, disabled: true,
  });
  omp.send('/bridge-replace\r');
  await omp.event('replaced');
  omp.send('/bridge-stale\r');
  expect(await omp.event('stale')).toMatchObject({ blocked: true, current: 'replacement', details: { calls: 2 } });
  expect(omp.requests).toEqual([]);
}, 20000);
