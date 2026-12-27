import type { Board, Narration } from './board.ts';

export function checkStall(now: number, progress: number, alerted: number | undefined, busy: boolean): boolean {
  return !busy && now - progress >= 180_000 && alerted !== progress;
}

/** The host owns the 5 s timer. Only new, real work arms it, never replay or an observer's own turn. */
export function createMonitor(board: Board, wake: () => void) {
  let progress: number | undefined;
  let alerted: number | undefined;
  return {
    progress(now = Date.now()) {
      progress = now;
    },
    tick(now = Date.now(), busy = false) {
      if (progress === undefined || !checkStall(now, progress, alerted, busy)) return;
      if (!board.goal || board.done || board.completed || board.dispatch !== 'assigned' ||
          board.members.get('monitor')?.state !== 'waiting') return;
      for (const member of board.members.values()) if (member.state === 'working') return;
      if (!board.tasks.length) return;
      alerted = progress;
      wake();
    },
  };
}

function canNarrate(board: Board) {
  const member = board.members.get('narrator');
  return !!board.goal && !board.done && !board.completed && member?.narrator &&
    (member.state === 'waiting' || member.state === 'working');
}

/** Call on explicit narrator activation or a public change. One running turn and at most one refresh. */
export function createNarrator(board: Board, wake: () => Promise<void>) {
  let running: Promise<void> | undefined;
  let pending = false;
  async function drain() {
    try {
      do {
        pending = false;
        await wake();
      } while (pending && canNarrate(board));
    } finally {
      running = undefined;
    }
  }
  return function request(): Promise<void> {
    if (!canNarrate(board)) return Promise.resolve();
    if (running) {
      pending = true;
      return running;
    }
    // Waking a worker can synchronously deliver another board event.
    const batch = Promise.withResolvers<void>();
    running = batch.promise;
    void drain().then(batch.resolve, batch.reject);
    return batch.promise;
  };
}

export function publishOverview(board: Board, { running_summary, as_of_seq }: Narration): string {
  if (!canNarrate(board) || board.members.get('narrator')?.state !== 'working' ||
      as_of_seq <= board.taskAfter || as_of_seq !== board.posts.at(-1)?.id) {
    throw new Error('Stale Overview. Wait for the next update.');
  }
  const summary = running_summary.trim();
  if (!summary || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(running_summary) || [...summary].length > 240) {
    throw new Error('Provide a single line of 1–240 characters.');
  }
  board.record({ type: 'narration', narration: { running_summary: summary, as_of_seq } });
  return 'Published.';
}
