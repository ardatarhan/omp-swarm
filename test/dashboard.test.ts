import { expect, test } from 'bun:test';
import { Board } from '../src/board.ts';
import { buildOverview } from '../src/overview.ts';
import { Dashboard } from '../src/dashboard.ts';

function source() {
  const board = new Board();
  board.record({ type: 'start', id: 'team', goal: 'Bir görev', title: 'Test' });
  return { board, overview: () => buildOverview(board) };
}

test('concurrent opens share a server, closing invalidates the URL', async () => {
  const dashboard = new Dashboard(source());
  try {
    const [a, b] = await Promise.all([dashboard.open(), dashboard.open()]);
    expect(a).toBe(b);
    expect((await fetch(a!)).ok).toBe(true);
    await dashboard.close();
    expect(await fetch(a!).then(r => r.ok, () => false)).toBe(false);
    expect(await dashboard.open()).not.toBe(a);
  } finally { await dashboard.close(); }
});

test('a stop during startup cannot publish a stale URL', async () => {
  const dashboard = new Dashboard(source());
  const pending = dashboard.open();
  await dashboard.close();
  expect(await pending).toBeUndefined();
});

test('only a matching session, team and leaf may consume the one-shot reload ticket', async () => {
  const dashboard = new Dashboard(source());
  const url = await dashboard.open();
  await dashboard.close('session-a/team/leaf');
  const next = new Dashboard(source());
  try {
    expect(await next.resume('session-b/team/leaf')).toBeUndefined();
    expect(await next.resume('session-a/team/other')).toBeUndefined();
    expect(await next.resume('session-a/team/leaf')).toBe(url);
    await next.close();
    expect(await next.resume('session-a/team/leaf')).toBeUndefined();
  } finally { await next.close(); }
});
