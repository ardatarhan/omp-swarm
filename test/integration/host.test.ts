import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { launchOmp } from './omp.ts';

async function closeFromHub(omp: Awaited<ReturnType<typeof launchOmp>>) {
  await omp.screen(/aborted/i);
  omp.send('\x1b');
  // The Hub has its own composer. Wait for the main model or welcome banner, not a shared border.
  await omp.screen(/fixture-parent|v\d+\.\d+\.\d+/);
  omp.send('/probe-close\r');
  expect(await omp.event('closed')).toMatchObject({ model: 'fixture-parent', running: 0 });
}

test('Agent Hub steers, wakes the same restricted worker, then aborts its live stream', async () => {
  const resume = Promise.withResolvers<void>();
  let aborted = false;
  let workerTurns = 0;
  await using omp = await launchOmp([join(import.meta.dir, 'probe.ts')], async (request, _, signal) => {
    if (request.model === 'fixture-parent') return { text: 'Public report received.' };
    workerTurns++;
    if (workerTurns === 1) return { tool: 'read_board', args: {} };
    if (workerTurns === 2) {
      await resume.promise;
      return { text: 'board-public' };
    }
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return { text: 'board-private', hold: true };
  });

  await omp.until('tool result', () => omp.requests.length >= 2);
  expect(omp.requests[0].model).toBe('fixture-worker');
  expect(JSON.stringify(omp.requests[0].messages)).toContain('@../private-note.txt');
  expect(JSON.stringify(omp.requests[0].messages)).not.toContain('outside-project-never-attach');
  expect(omp.requests[0].tools.map(t => t.function.name)).toEqual(['read_board']);
  expect(omp.requests[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', content: expect.stringContaining('board-data') }));
  omp.send('\x1ba');
  await omp.screen(/SwarmProbe/);
  omp.send('\r');
  await omp.screen(/send/i);
  omp.send('steer-now\r');
  const steer = await omp.event('steer');
  expect(steer.message).toBe('steer-now');
  expect(steer.jobs).toEqual([steer.hubId]);
  resume.resolve();
  const turn = await omp.event('finished');
  expect(turn.text).toContain('board-public');
  expect(turn.usage).toBeGreaterThan(0);
  expect(turn.model).toBe('fixture-parent');
  await omp.screen(/idle/i);
  omp.send('wake-now\r');
  await omp.until('follow-up request', () => workerTurns >= 3);
  const wake = JSON.stringify(omp.requests.filter(r => r.model === 'fixture-worker')[2].messages);
  expect(wake).toContain('wake-now');
  expect(wake).toContain('board-public');
  expect(wake).not.toContain('steer-now');
  omp.send('\x1b');
  // A streaming transcript can repaint the agent name before Escape reaches the roster.
  // Only the roster interprets x as Kill; the transcript treats it as draft text.
  await omp.screen(/Kill/i);
  omp.send('x');
  await omp.until('provider disconnect', () => aborted);
  await closeFromHub(omp);
  // The Hub independently wakes the parent on the completed public job.
  await omp.until('public result delivered to coordinator', () => omp.requests.some(r =>
    r.model === 'fixture-parent' && JSON.stringify(r.messages).includes('board-public')));
  const parent = JSON.stringify(omp.requests.filter(r => r.model === 'fixture-parent'));
  expect(parent).not.toContain('wake-now');
  expect(parent).not.toContain('board-private');
  expect(workerTurns).toBe(3);
}, 20000);

test('public asides stay literal and cancellation drops the queued turn', async () => {
  const first = Promise.withResolvers<void>();
  let cancelled = false;
  const workers: string[] = [];
  await using omp = await launchOmp([join(import.meta.dir, 'probe.ts')], async (request, _, signal) => {
    if (request.model === 'fixture-parent') return { text: 'Acknowledged.' };
    workers.push(JSON.stringify(request.messages));
    if (workers.length === 1) {
      await first.promise;
      return { tool: 'read_board', args: {} };
    }
    signal.addEventListener('abort', () => { cancelled = true; }, { once: true });
    return { text: 'reading', hold: true };
  });
  await omp.until('initial worker turn', () => workers.length === 1);
  await omp.screen(/fixture-parent/);
  omp.send('/probe-aside Update @../private-note.txt\r');
  await omp.event('queued:Update @../private-note.txt');
  first.resolve();
  await omp.until('worker processes aside', () => workers.length === 2);
  expect(workers[1]).toContain('Update @../private-note.txt');
  expect(workers[1]).not.toContain('outside-project-never-attach');
  omp.send('/probe-aside must-not-restart\r');
  await omp.event('queued:must-not-restart');
  omp.send('\x1ba');
  await omp.screen(/SwarmProbe/);
  omp.send('x');
  await omp.until('cancelled request', () => cancelled);
  await omp.event('cancelled');
  await closeFromHub(omp);
  expect(workers).toHaveLength(2);
}, 20000);
