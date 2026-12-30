import type { Post } from './board.ts';

export type Mail =
  | { kind: 'public'; post: Post }
  | { kind: 'private'; text: string }
  | { kind: 'wake'; text: string };

type Failure = { error: unknown };

type Hooks = {
  /** Consult the live member cursor, delivered IDs and board.shown, including after queueing. */
  seen?: (post: Post) => boolean;
  /** Record a successful delivery. A turn may already have recorded its input before read_board. */
  delivered?: (post: Post) => void;
  /** Local only: provider errors can contain the private prompt. Otherwise idle() reports failure. */
  onError?: (error: unknown, mail: Mail) => void | Promise<void>;
};

/** One per member per board. Brief posts are public turns; observer wakes have no board ID. */
export class Mailbox {
  private readonly queue: Mail[] = [];
  private readonly ids = new Set<number>();
  private batch?: { promise: Promise<Failure | undefined>; resolve(failure?: Failure): void };
  private failure?: Failure;
  private sending?: Promise<void>;
  private inline = false;
  private suspended = false;
  private closed = false;

  constructor(
    private readonly run: (mail: Mail) => Promise<void>,
    /** Resolve only on acceptance by this active turn. Rejection leaves the post in the FIFO. */
    private readonly aside?: (post: Post) => Promise<void>,
    private readonly hooks: Hooks = {},
  ) {}

  get busy(): boolean {
    return !!this.batch;
  }

  push(mail: Mail): void {
    if (this.closed) return;
    if (mail.kind === 'public') {
      if (this.ids.has(mail.post.id)) return;
      this.ids.add(mail.post.id);
    }
    this.queue.push(mail);
    if (!this.batch) {
      this.batch = Promise.withResolvers<Failure | undefined>();
      void this.drain();
    } else if (this.inline && this.aside && !this.sending && this.queue.length === 1 && mail.kind === 'public') {
      // Give a synchronous park/read in the same tool call priority over sending an aside.
      this.sending = Promise.resolve().then(() => this.sendAsides());
    }
  }

  park(): void {
    this.inline = false;
  }

  /** A paused worker can settle without acknowledging the remaining FIFO. */
  suspend(unsubmitted?: Mail) {
    this.park();
    this.suspended = true;
    if (unsubmitted) this.queue.unshift(unsubmitted);
  }

  /** Resume a suspended mailbox. Returns true if queued work began draining. */
  resume(): boolean {
    if (this.closed) return false;
    this.suspended = false;
    if (!this.batch && this.queue.length) {
      this.batch = Promise.withResolvers<Failure | undefined>();
      void this.drain();
      return true;
    }
    return false;
  }

  /** Move only unsubmitted mail to a replacement after this mailbox is idle. */
  takePending(): Mail[] {
    if (this.busy) throw new Error('Cannot transfer a running mailbox');
    return this.queue.splice(0);
  }

  async idle(): Promise<void> {
    // All joiners get the same outcome, even if one clears the retained failure first.
    const failure = await (this.batch?.promise ?? this.failure);
    if (failure) {
      if (this.failure === failure) this.failure = undefined;
      throw failure.error;
    }
  }

  /** Stop admission now. The owner cancels the host concurrently so running callbacks can settle. */
  close(): Promise<void> {
    this.closed = true;
    this.park();
    this.queue.length = 0;
    this.ids.clear();
    return this.idle();
  }

  private async drain(): Promise<void> {
    while (!this.suspended && this.queue.length) {
      const mail = this.queue.shift()!;
      this.inline = mail.kind === 'public' && !this.queue.length;
      await this.deliver(mail, false);
      this.park();
      // An accepted aside owns the head until its receipt arrives, even across park or turn end.
      if (this.sending) await this.sending;
    }
    this.batch!.resolve(this.failure);
    this.batch = undefined;
  }

  private async sendAsides(): Promise<void> {
    while (this.inline && this.queue[0]?.kind === 'public') {
      if (!await this.deliver(this.queue[0], true)) break;
      this.queue.shift();
    }
    this.sending = undefined;
  }

  private async deliver(mail: Mail, inline: boolean): Promise<boolean> {
    let accepted = false;
    try {
      if (mail.kind === 'public' && this.hooks.seen?.(mail.post)) return true;
      if (inline && mail.kind === 'public') {
        try {
          await this.aside!(mail.post);
        } catch {
          return false;
        }
      } else {
        try {
          await this.run(mail);
        } finally {
          this.park();
        }
      }
      accepted = true;
      if (mail.kind === 'public' && !this.hooks.seen?.(mail.post)) this.hooks.delivered?.(mail.post);
    } catch (error) {
      if (!accepted && mail.kind === 'public') this.ids.delete(mail.post.id);
      await this.report(error, mail);
    }
    return true;
  }

  private async report(error: unknown, mail: Mail): Promise<void> {
    if (this.hooks.onError) {
      try {
        await this.hooks.onError(error, mail);
        return;
      } catch (reportError) {
        error = reportError;
      }
    }
    this.failure ??= { error };
  }
}
