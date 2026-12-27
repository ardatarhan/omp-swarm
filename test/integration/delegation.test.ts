import { expect, test } from 'bun:test';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchOmp } from './omp.ts';

// A real OMP child calls an unrelated parent extension. The tool symbol existing in the
// parent schema must not by itself make it either visible or callable in the child.
test.skipIf(!process.env.SWARM_TEST_CLI)('worker scripts use live extension grants and return computed results to the worker only', async () => {
  let assigned = false, calls = 0;
  const seen: string[][] = [];
  let result = '', mcp = '';
  await using cli = await launchOmp(['.', 'test/integration/catalog.ts'], request => {
    const tools = request.tools.map(t => t.function.name);
    if (tools.includes('swarm')) {
      if (assigned) return { text: 'Catalog assigned' };
      assigned = true;
      return { tool: 'swarm', args: { action: 'add', name: 'buyer', brief: 'Compare two prices.' } };
    }
    if (!tools.includes('post_to_board')) return { text: 'Standing by.' };
    seen.push(tools);
    if (calls++ === 0) return { tool: 'codemode', args: {
      code: `const a = await tool('catalog_price', {item:'apple'}); const b = await tool('catalog_price', {item:'pear'}); return 'total=' + (Number(a) + Number(b));`,
    } };
    if (calls === 2) {
      result = JSON.stringify(request.messages.at(-1)?.content);
      return { tool: 'mcp__library_lookup', args: { color: 'blue' } };
    }
    mcp = JSON.stringify(request.messages.at(-1)?.content);
    return { tool: 'post_to_board', args: { status: 'done', message: 'Compared prices', wait: true } };
  }, async agent => {
    await writeFile(join(agent, 'swarm.json'), JSON.stringify({
      language: 'en', extraTools: ['catalog_price', 'mcp__library_lookup'], models: { buyer: { codemode: true } },
      compaction: { model: ['fixture/fixture-worker'] },
    }));
    await appendFile(join(agent, 'config.yml'), 'tools:\n  approval:\n    mcp__library_lookup: allow\n');
    await writeFile(join(agent, 'mcp.json'), JSON.stringify({ mcpServers: {
      library: { command: process.execPath, args: [join(import.meta.dir, 'bridge-mcp.ts')] },
    } }));
  });
  await cli.screen(/fixture-parent/);
  cli.send('/catalog-ready\r');
  await cli.event('ready');
  cli.send('/swarm Compare the prices\r');
  await cli.until('buyer reports both tool results', () => calls >= 3);
  expect(seen[0]).toContain('codemode');
  expect(seen[0]).not.toContain('catalog_admin');
  expect(result).toContain('total=20');
  expect(seen[0]).toContain('mcp__library_lookup');
  expect(mcp).toContain('library:blue');
  expect(await cli.event('catalog_price:apple')).toMatchObject({ item: 'apple' });
  expect(await cli.event('catalog_price:pear')).toMatchObject({ item: 'pear' });
}, 20000);

// Each profile produces the same notification. A terminal diff need not redraw identical text.
for (const config of [{ extraTools: ['catalog_price'] }, { compaction: { model: [] } }]) {
  test.skipIf(!!process.env.SWARM_TEST_CLI)(`stock OMP rejects ${Object.keys(config)[0]} before model use`, async () => {
    await using cli = await launchOmp(['.'], () => ({ text: 'Unexpected model request' }), async agent => {
      await writeFile(join(agent, 'swarm.json'), JSON.stringify(config));
    });
    await cli.screen(/fixture-parent/);
    cli.send('/swarm Check my project\r');
    await cli.screen(/Use the omp-swarm launcher/);
    expect(cli.requests).toEqual([]);
  }, 15000);
}
