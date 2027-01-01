import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchOmp } from './omp.ts';

test('profile commands and invalid policies never launch a team or dispatch a model request', async () => {
  await using cli = await launchOmp(['.'], () => ({ text: 'Unexpected model call' }));
  await cli.screen(/fixture-parent/);
  cli.send('/swarm config\r');
  await cli.screen(/Swarm configuration/);
  const file = join(cli.agent, 'swarm.json');
  expect(JSON.parse(readFileSync(file, 'utf8')).models.reviewer.tools).toEqual(['read', 'grep']);
  cli.send('q');
  await cli.screen(/fixture-parent/);
  cli.send('/swarm config resett\r');
  await cli.screen(/Usage: \/swarm config/);
  const broken = '{"language":"en","maxWorkers":0}';
  writeFileSync(file, broken);
  cli.send('/swarm Try to start a task\r');
  await cli.screen(/maxWorkers/);
  cli.send('/swarm config edit\r');
  await cli.screen(/Edit swarm.json/);
  cli.send('\x1b');
  await cli.screen(/fixture-parent/);
  cli.send('/swarm config reset\r');
  await cli.screen(/Reset Swarm configuration/);
  cli.send('\x1b');
  await cli.screen(/fixture-parent/);
  expect(readFileSync(file, 'utf8')).toBe(broken);
  cli.send('/swarm config reset\r');
  await cli.screen(/Reset Swarm configuration/);
  cli.send('\r');
  await cli.screen(/Swarm configuration reset/);
  expect(JSON.parse(readFileSync(file, 'utf8')).maxWorkers).toBe(6);
  expect(cli.requests).toEqual([]);
}, 20000);

test('changing language without a team never sends a prompt, including invalid input', async () => {
  await using cli = await launchOmp(['.'], () => ({ text: 'Unexpected model call' }));
  await cli.screen(/fixture-parent/);
  cli.send('/swarm lang en\r');
  await cli.screen(/Swarm language: en/);
  cli.send('/swarm board\r');
  await cli.screen(/No saved team/);
  cli.send('/swarm lang de\r');
  await cli.screen(/Usage: \/swarm lang/);
  cli.send('/swarm stop\r');
  await cli.screen(/No active team/);
  cli.send('/swarm lang tr\r');
  await cli.screen(/Swarm dili: tr/);
  cli.send('/swarm board\r');
  await cli.screen(/Kayıtlı ekip yok/);
  cli.send('/swarm lang auto\r');
  await cli.screen(/Swarm dili: auto/);
  expect(cli.requests).toEqual([]);
}, 20000);

test('doctor (even on broken swarm.json), export, and invalid --preset never dispatch a model request', async () => {
  await using cli = await launchOmp(['.'], () => ({ text: 'Unexpected model call' }));
  await cli.screen(/fixture-parent/);
  const file = join(cli.agent, 'swarm.json');

  // Invalid export and malformed --preset show usage warnings without calling any model.
  cli.send('/swarm export yaml\r');
  await cli.screen(/Usage: \/swarm export \[md\|json\]/);
  cli.send('/swarm export\r');
  await cli.screen(/No saved team/);
  cli.send('/swarm --preset ship\r');
  await cli.screen(/Usage: \/swarm --preset <name> <goal>/);

  // Unknown preset and preset with unconfigured check both fail closed before dispatch.
  writeFileSync(file, JSON.stringify({
    language: 'en',
    presets: { broken: { checks: ['missing'], members: [{ name: 'dev' }] } },
  }));
  cli.send('/swarm --preset nope Build feature\r');
  await cli.screen(/Unknown preset "nope"/);
  cli.send('/swarm --preset broken Build feature\r');
  await cli.screen(/unconfigured check "missing"/);

  // Even when swarm.json is completely malformed, /swarm doctor still runs all diagnostics with zero model calls.
  writeFileSync(file, '{malformed-json');
  cli.send('/swarm doctor\r');
  await cli.screen(/Swarm Doctor/);
  await cli.screen(/\[FAIL\] Configuration/);
  await cli.screen(/\[OK\] OMP version/);
  cli.send('q');
  await cli.screen(/fixture-parent/);
  expect(cli.requests).toEqual([]);
}, 20000);

test('normal OMP chat stays untouched, then two disjoint writers start before the overlapping writer', async () => {
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  const unexpected: unknown[] = [];
  const assignments = [
    { name: 'ui', paths: ['src/ui'], brief: 'Arayüz incelemesi UI_FIRST' },
    { name: 'api', paths: ['src/api'], brief: 'API incelemesi API_SECOND' },
    { name: 'style', paths: ['src/ui/form.ts'], brief: 'Form incelemesi STYLE_LAST' },
  ];
  let dispatched = 0;
  await using cli = await launchOmp(['.'], async (request, index) => {
    const names = request.tools.map(t => t.function.name);
    if (index === 0) return { text: 'NormalChatReady' };
    if (names.includes('swarm')) {
      if (dispatched < assignments.length) {
        return { tool: 'swarm', args: { action: 'add', ...assignments[dispatched++] } };
      }
      return { text: 'DagitimTamam' };
    }
    if (!names.includes('post_to_board')) return { text: 'NormalChat' };
    if (request.messages.at(-1)?.role === 'tool') {
      unexpected.push(request.messages.at(-1)?.content);
      return { text: 'Unexpected worker continuation' };
    }
    const last = JSON.stringify(request.messages.filter(m => m.role === 'user').at(-1));
    const task = assignments.find(a => last?.includes(a.brief.split(' ').at(-1)!));
    if (!task) return { text: 'No further work' };
    started.push(task.name);
    if (task.name !== 'style') await release.promise;
    return { tool: 'post_to_board', args: { status: 'done', message: `${task.name} tamamlandı`, wait: true } };
  });
  try {
    await cli.screen(/fixture-parent/);
    cli.send('/swarm lang auto\r');
    await cli.screen(/Swarm dili: auto/);
    cli.send('Sıradan soru\r');
    await cli.screen(/NormalChatReady/);
    const original = cli.requests[0].tools.map(t => t.function.name);
    expect(original).not.toContain('swarm');
    expect(original).not.toContain('post_to_board');
    cli.send('/swarm Ödeme formunu ve API bağlantısını incele\r');
    await cli.until('parallel ui and api assignments', () => started.length >= 2 && dispatched === 3);
    await cli.screen(/DagitimTamam/);
    expect([...started].sort()).toEqual(['api', 'ui']);
    release.resolve();
    await cli.until('overlapping form assignment', () => started.includes('style'));
    expect(started.at(-1)).toBe('style');
    // Verify the actual tool round-trip, not just that dispatch reached the model.
    cli.send('/swarm web\r');
    const url = /http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\//;
    await cli.screen(url);
    const base = cli.output.match(url)![0];
    const response = await fetch(base + 'events', { signal: AbortSignal.timeout(4000) });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let buf = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('Dashboard stopped before the workers finished');
        buf += chunk.value;
        const end = buf.lastIndexOf('\n\n');
        if (end < 0) continue;
        const line = buf.slice(0, end).split('\n').findLast(s => s.startsWith('data: '));
        buf = buf.slice(end + 2);
        if (!line) continue;
        const snapshot = JSON.parse(line.slice(6)) as {
          members: { name: string; state: string }[];
          posts: { author: string; body: string; stage?: string }[];
        };
        if (snapshot.members.some(m => m.state === 'working')) continue;
        expect(unexpected).toEqual([]);
        expect(snapshot.posts.filter(p => p.stage === 'done').map(p => p.body).sort())
          .toEqual(['api tamamlandı', 'style tamamlandı', 'ui tamamlandı']);
        break;
      }
    } finally { await reader.cancel(); }
    cli.send('/swarm web stop\r');
    await cli.screen(/Web paneli kapalı/);
    expect(await fetch(base).then(r => r.ok, () => false)).toBe(false);
    const coordinator = cli.requests.find(r => r.tools.some(t => t.function.name === 'swarm'))!;
    expect(coordinator.tools.map(t => t.function.name)).toContain('read_board');
    const workers = cli.requests.filter(r => r.tools.some(t => t.function.name === 'checkpoint') && !r.tools.some(t => t.function.name === 'swarm'));
    expect(workers.length).toBeGreaterThanOrEqual(3);
    for (const request of workers) expect(request.tools.map(t => t.function.name)).not.toContain('task');
  } finally { release.resolve(); }
}, 20000);

test('a mention racing with park is delivered once; stop leaves independent Hub jobs running', async () => {
  const running = Promise.withResolvers<void>();
  const posted = Promise.withResolvers<void>();
  const workerInput: string[] = [];
  let step = 0;
  await using cli = await launchOmp(['.', 'test/integration/neighbor.ts'], async request => {
    const names = request.tools.map(t => t.function.name);
    if (names.includes('swarm')) {
      if (step++ === 0) return { tool: 'swarm', args: { action: 'add', name: 'ui', brief: 'Confirm form', readOnly: true } };
      if (step === 2) {
        await running.promise;
        return { tool: 'post_to_board', args: { message: '@ui SelectorReady' } };
      }
      posted.resolve();
      return { text: 'PostedWhileWorking' };
    }
    if (!names.includes('post_to_board')) return { text: 'RegularChat' };
    workerInput.push(JSON.stringify(request.messages.filter(m => m.role === 'user').at(-1)));
    if (workerInput.length === 1) {
      running.resolve();
      await posted.promise;
      return { tool: 'post_to_board', args: { status: 'blocked', message: 'Waiting for selector', wait: true } };
    }
    return { tool: 'post_to_board', args: { status: 'done', message: 'FormVerified', wait: true } };
  });
  try {
    await cli.screen(/fixture-parent/);
    cli.send('/swarm lang tr\r');
    await cli.screen(/Swarm dili: tr/);
    cli.send('/neighbor-start\r');
    await cli.screen(/NeighborStarted/);
    cli.send('/swarm Forma bak\r');
    await cli.until('public mention delivered after park', () => workerInput.length >= 2);
    await cli.screen(/1\/1 tamamlandı/);
    cli.send('/swarm stop\r');
    await cli.screen(/Ekibi durdur/);
    cli.send('\r');
    await cli.screen(/Ekip durdu/);
    cli.send('/neighbor-status\r');
    const jobs = await cli.event('jobs');
    expect(jobs.owner).toBeTruthy();
    expect(jobs.ids).toEqual([jobs.owner]);
    expect(workerInput).toHaveLength(2);
    expect(workerInput[1].split('SelectorReady')).toHaveLength(2);
  } finally {
    running.resolve();
    posted.resolve();
  }
}, 20000);
