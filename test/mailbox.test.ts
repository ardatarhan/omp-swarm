import { expect, test } from 'bun:test';
import { setImmediate } from 'node:timers/promises';
import type { Post } from '../src/board.ts';
import { Mailbox, type Mail } from '../src/mailbox.ts';

function post(id: number): Post {
  return { id, author: 'api', body: '@ui hazır', time: id, to: ['ui'] };
}

const assignment: Mail = { kind: 'public', post: { ...post(1), author: 'coordinator', brief: true } };

function gate() {
  const { promise: wait, resolve: open } = Promise.withResolvers<void>();
  return { open, wait };
}

test('R1: a mention straddling park in a private turn starts exactly one public turn', async () => {
  const turns: Mail[] = [];
  const box = new Mailbox(async mail => {
    turns.push(mail);
    if (mail.kind === 'private') {
      box.push({ kind: 'public', post: post(7) });
      box.park();
      box.push({ kind: 'public', post: post(7) });
    }
  }, async p => { turns.push({ kind: 'wake', text: `unexpected aside ${p.id}` }); });
  box.push({ kind: 'private', text: 'özel-42' });
  await box.idle();
  box.push({ kind: 'public', post: post(7) });
  await box.idle();
  expect(turns).toEqual([{ kind: 'private', text: 'özel-42' }, { kind: 'public', post: post(7) }]);
});

test('public asides arrive in order and cannot overtake a waiting private message', async () => {
  const events: (number | string)[] = [];
  const started = gate(), finish = gate(), received = gate(), second = gate(), accepted = gate();
  const box = new Mailbox(async mail => {
    if (mail.kind !== 'public') return void events.push(mail.text);
    events.push(mail.post.id);
    if (mail.post.brief) {
      started.open();
      await finish.wait;
    }
  }, async p => {
    events.push(`aside ${p.id}`);
    if (p.id === 2) {
      second.open();
      await accepted.wait;
    }
    if (p.id === 3) received.open();
  });
  box.push(assignment);
  await started.wait;
  box.push({ kind: 'public', post: post(2) });
  box.push({ kind: 'public', post: post(3) });
  box.push({ kind: 'private', text: 'secret' });
  box.push({ kind: 'public', post: post(4) });
  await second.wait;
  expect(events).toEqual([1, 'aside 2']);
  accepted.open();
  await received.wait;
  finish.open();
  await box.idle();
  expect(events).toEqual([1, 'aside 2', 'aside 3', 'secret', 4]);
});

test('a simultaneous wait fences off even an unsent aside; new arrivals remain FIFO', async () => {
  const events: (number | string)[] = [];
  const box = new Mailbox(async mail => {
    if (mail.kind !== 'public') return;
    events.push(mail.post.id);
    if (mail.post.brief) {
      box.push({ kind: 'public', post: post(2) });
      box.park();
      box.push({ kind: 'public', post: post(3) });
    }
  }, async p => { events.push(`aside ${p.id}`); });
  box.push(assignment);
  await box.idle();
  expect(events).toEqual([1, 2, 3]);
});

for (const accepted of [true, false]) {
  test(`park with an in-flight ${accepted ? 'accepted' : 'rejected'} aside waits for its receipt before the next turn`, async () => {
    const sending = gate(), settle = gate(), finished = gate();
    const events: string[] = [];
    const box = new Mailbox(async mail => {
      if (mail.kind !== 'public') return void events.push(mail.text);
      events.push(`turn ${mail.post.id}`);
      if (mail.post.brief) {
        box.push({ kind: 'public', post: post(2) });
        await sending.wait;
        box.park();
        box.push({ kind: 'public', post: post(2) });
        box.push({ kind: 'private', text: 'secret' });
        finished.open();
      }
    }, async p => {
      events.push(`aside ${p.id}`);
      sending.open();
      await settle.wait;
      if (!accepted) throw new Error('turn already ended');
    }, { delivered: p => { events.push(`accepted ${p.id}`); } });
    box.push(assignment);
    const drained = box.idle().then(() => events.push('idle'));
    await finished.wait;
    await Promise.resolve();
    expect(box.busy).toBe(true);
    expect(events).not.toContain('accepted 2');
    expect(events).not.toContain('secret');
    settle.open();
    await drained;
    expect(box.busy).toBe(false);
    expect(events).toEqual(['turn 1', 'aside 2', 'accepted 1', ...(accepted ? [] : ['turn 2']), 'accepted 2', 'secret', 'idle']);
  });
}

test('read_board can beat queued delivery, including an inline post not yet sent', async () => {
  const seen = new Set([1]);
  const events: string[] = [];
  const box = new Mailbox(async mail => {
    if (mail.kind !== 'public') return;
    events.push(`turn ${mail.post.id}`);
    if (mail.post.id === 2) {
      box.push({ kind: 'public', post: post(3) });
      seen.add(3);
      await Promise.resolve();
      box.park();
      box.push({ kind: 'public', post: post(4) });
      seen.add(4);
      box.push({ kind: 'public', post: post(5) });
    }
  }, async p => { events.push(`aside ${p.id}`); }, { seen: p => seen.has(p.id) });
  box.push(assignment);
  await box.idle();
  box.push({ kind: 'public', post: post(2) });
  await box.idle();
  expect(events).toEqual(['turn 2', 'turn 5']);
});

test('a turn that acknowledged its input before reading the board does not record it twice', async () => {
  const receipts: number[] = [];
  const box = new Mailbox(async mail => {
    if (mail.kind === 'public') receipts.push(mail.post.id);
  }, undefined, {
    seen: p => receipts.includes(p.id),
    delivered: p => { receipts.push(p.id); },
  });
  box.push(assignment);
  await box.idle();
  expect(receipts).toEqual([1]);
});

test('observer wakes are distinct turns and do not carry a board receipt', async () => {
  const events: string[] = [];
  const box = new Mailbox(async mail => {
    events.push(mail.kind);
    if (mail.kind === 'wake') box.push({ kind: 'public', post: post(2) });
  }, async () => { events.push('aside'); }, { delivered: p => { events.push(`accepted ${p.id}`); } });
  box.push({ kind: 'wake', text: 'review progress' });
  await box.idle();
  expect(events).toEqual(['wake', 'public', 'accepted 2']);
});

test('closing a suspended mailbox discards queued private input and unresolved public mentions', async () => {
  const seen: number[] = [];
  const box = new Mailbox(async () => { throw new Error('quota'); }, undefined, {
    onError() { box.suspend(); },
    delivered: p => { seen.push(p.id); },
  });
  box.push(assignment);
  box.push({ kind: 'private', text: 'private-42' });
  box.push({ kind: 'public', post: post(2) });
  await box.idle();
  await box.close();
  expect(box.takePending()).toEqual([]);
  expect(seen).toEqual([]);
});

test('a failed turn is reported locally, not acknowledged or retried until explicitly requeued', async () => {
  const events: string[] = [];
  const box = new Mailbox(async mail => {
    events.push(mail.kind);
    if (events.length === 1 || mail.kind === 'private') throw new Error('provider echoed secret');
  }, undefined, {
    onError: (_error, mail) => { events.push(`failed ${mail.kind}`); },
    delivered: p => { events.push(`accepted ${p.id}`); },
  });
  box.push(assignment);
  box.push({ kind: 'private', text: 'secret' });
  await box.idle();
  expect(events).toEqual(['public', 'failed public', 'private', 'failed private']);
  box.push(assignment);
  await box.idle();
  expect(events.slice(-2)).toEqual(['public', 'accepted 1']);
});

test('without a local error handler idle surfaces the failure only after draining', async () => {
  const turns: string[] = [];
  const box = new Mailbox(async mail => {
    turns.push(mail.kind);
    if (mail.kind === 'private') throw new Error('local only');
  });
  box.push({ kind: 'private', text: 'secret' });
  box.push(assignment);
  await expect(box.idle()).rejects.toThrow('local only');
  expect(turns).toEqual(['private', 'public']);
  await box.close();
});

test('concurrent idle waiters share a failure without poisoning the next drain', async () => {
  const failure = new Error('first turn failed');
  const turns: string[] = [];
  const box = new Mailbox(async mail => {
    turns.push(mail.kind);
    if (mail.kind === 'private') throw failure;
  });
  box.push({ kind: 'private', text: 'secret' });
  const outcomes = await Promise.allSettled([box.idle(), box.idle()]);
  expect(outcomes).toEqual([
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
  box.push(assignment);
  await box.idle();
  expect(turns).toEqual(['private', 'public']);
});

test('a successful drain cannot erase an earlier failure no caller has observed', async () => {
  const turns: string[] = [];
  const box = new Mailbox(async mail => {
    turns.push(mail.kind);
    if (mail.kind === 'private') throw new Error('unobserved failure');
  });
  box.push({ kind: 'private', text: 'secret' });
  await setImmediate();
  expect(box.busy).toBe(false);
  box.push(assignment);
  await setImmediate();
  expect(box.busy).toBe(false);
  await expect(box.idle()).rejects.toThrow('unobserved failure');
  box.push({ kind: 'wake', text: 'next' });
  await box.idle();
  expect(turns).toEqual(['private', 'public', 'wake']);
});

test('close and idle both observe a running turn failure', async () => {
  const failure = new Error('stop interrupted the turn');
  const stop = gate();
  const box = new Mailbox(async () => {
    await stop.wait;
    throw failure;
  });
  box.push(assignment);
  const outcomes = Promise.allSettled([box.idle(), box.close()]);
  stop.open();
  expect(await outcomes).toEqual([
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
});

test('close cuts off pending and future turns but joins the running turn and aside', async () => {
  const events: string[] = [];
  const sending = gate(), finish = gate(), settle = gate();
  const box = new Mailbox(async mail => {
    events.push(mail.kind);
    if (mail.kind === 'public') {
      box.push({ kind: 'public', post: post(2) });
      await finish.wait;
      events.push('finished');
    }
  }, async () => {
    sending.open();
    await settle.wait;
    events.push('settled');
  });
  box.push(assignment);
  await sending.wait;
  box.push({ kind: 'private', text: 'queued' });
  const closed = box.close().then(() => events.push('closed'));
  box.push({ kind: 'private', text: 'late' });
  finish.open();
  await Promise.resolve();
  settle.open();
  await closed;
  await box.close();
  expect(events).toEqual(['public', 'finished', 'settled', 'closed']);
});

test('resume drains suspended queued mail and returns false when empty or closed', async () => {
  const ran: string[] = [];
  let failFirst = true;
  const box = new Mailbox(async mail => {
    ran.push(mail.kind === 'public' ? `public:${mail.post.id}` : `${mail.kind}:${mail.text}`);
    if (failFirst) {
      failFirst = false;
      throw new Error('budget');
    }
  }, undefined, {
    onError(_err, mail) { box.suspend(mail); },
  });
  box.push(assignment);
  box.push({ kind: 'public', post: post(2) });
  await box.idle();
  expect(ran).toEqual(['public:1']);

  expect(box.resume()).toBe(true);
  await box.idle();
  expect(ran).toEqual(['public:1', 'public:1', 'public:2']);

  // Empty queue returns false.
  expect(box.resume()).toBe(false);

  // Closed mailbox returns false.
  await box.close();
  expect(box.resume()).toBe(false);
});
