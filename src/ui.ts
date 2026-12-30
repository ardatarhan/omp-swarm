import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { MouseEvent } from '@oh-my-pi/pi-tui/driver/contract';
import { truncate, visibleWidth, wrap } from '@oh-my-pi/pi-tui/text/width';
import { AgentDetail, clamp, clean, flat, keyPress, movement, paint, status } from './agent-detail.ts';
import { beeFrameMs, beeName, beeSprite, graphicsSupported } from './bees.ts';
import { observer, type Board, type Member, type Post } from './board.ts';
import { openDiff, previewCopyConflicts } from './diff.ts';
import { t, type Language } from './language.ts';
import {
  budgetProgressText, budgetStatusText, buildOverview, interruptedText, limitStatusText, reportedTokensText,
  type OverviewView,
} from './overview.ts';
import type { Swarm } from './swarm.ts';

export function layout(width: number, height: number): 'focus' | 'columns' {
  return width < 54 || height < 14 ? 'focus' : 'columns';
}

const shortcuts = {
  tr: '↑↓ seç  Tab panel  Enter ayrıntı  o ajan  p filtre  f takip  z büyüt  d diff  Esc geri',
  en: '↑↓ select  Tab panel  Enter details  o agent  p filter  f follow  z zoom  d diff  Esc back',
};
const shortcutWidth = { tr: visibleWidth(shortcuts.tr), en: visibleWidth(shortcuts.en) };

type Work = OverviewView['workstreams'][number];
const stages = {
  failed: [0, 'red', 'Hata', 'Failed'], blocked: [1, 'gold', 'Engel', 'Blocked'], stale: [2, 'gold', 'Güncel değil', 'Stale'],
  review: [3, 'accent', 'İncelemede', 'In review'], active: [4, 'blue', 'Çalışıyor', 'Working'],
  queued: [5, 'dim', 'Sırada', 'Queued'], done: [6, 'mint', 'Tamamlandı', 'Complete'],
} as const;
function stage(work: Work) {
  return stages[work.stale ? 'stale' : work.state];
}
function progress(work: Work[], lang: Language) {
  let done = 0, blocked = 0;
  for (const item of work) {
    if (item.state === 'done') done++;
    else if (item.state === 'blocked' || item.state === 'failed') blocked++;
  }
  return `${done}/${work.length} ${t(lang, 'tamamlandı', 'complete')}` +
    (blocked ? paint('gold', ` · ${blocked} ${t(lang, 'engel', blocked === 1 ? 'blocker' : 'blockers')}`) : '');
}
function messageCount(board: Board) {
  const count = board.posts.length;
  return `${count} ${t(board.language, 'mesaj', count === 1 ? 'message' : 'messages')}`;
}
export function widget(board: Board, width: number): string {
  const { view } = buildOverview(board);
  const active = board.roster.filter(m => m.state === 'working');
  const lang = board.language;
  const phase = board.done ? t(lang, 'durduruldu', 'stopped') : board.completed ? t(lang, 'tamamlandı', 'complete')
    : `${active.length} ${t(lang, 'çalışıyor', 'working')}`;
  const summary = view.workstreams.length ? ` · ${progress(view.workstreams, lang)}` : '';
  return truncate(`${paint('gold', '♛ Swarm')}${summary} · ${phase} · ${messageCount(board)} · /swarm board · ${flat(board.title)}`, width, '…');
}

function overviewRows(board: Board, view: OverviewView, width: number, budget: number, selected?: string) {
  const { workstreams, threads, goal, attention } = view;
  if (!workstreams.length || budget < 2) return [];
  const lang = board.language;
  const rows = [paint('accent', t(lang, 'Genel bakış', 'Overview')) + ` · ${progress(workstreams, lang)}`];
  const groups = board.plan ? threads.map(thread => ({ title: thread.title,
    items: workstreams.filter(item => thread.workstreams.includes(item.id)).sort((a, b) => stage(a)[0] - stage(b)[0]),
  })).filter(group => group.items.length) : workstreams.map(item => ({ title: item.title, items: [item] }));
  groups.sort((a, b) => stage(a.items[0])[0] - stage(b.items[0])[0]);
  if (budget >= 3) rows.push(`  ${flat(goal.title)}  ` + paint('dim', goal.line !== goal.title ? flat(goal.line) : ''));
  const largest = Math.max(1, ...groups.map(group => group.items.length));
  const scoreWidth = String(largest).length * 2 + 1;
  const titleWidth = Math.min(30, Math.max(9, width - largest - scoreWidth - 29));
  // Plans cap their own thread count. Without a plan each worker gets a row;
  // when space is tight Tab and roster navigation reveal the hidden rows.
  const page = budget - rows.length;
  const index = selected ? groups.findIndex(group => group.items.some(item => item.owners.includes(selected))) : 0;
  const start = windowStart(index, groups.length, page);
  if (groups.length > page) rows[0] += paint('dim', ` · ${start + 1}–${start + page}/${groups.length}`);
  for (const { title, items } of groups.slice(start, start + page)) {
    const lead = items[0];
    const [, color, tr, en] = stage(lead);
    const icon = lead.state === 'done' ? '✓' : lead.state === 'blocked' || lead.state === 'failed' ? '!' : '●';
    const bar = items.map(item => paint(stage(item)[1], '■')).join('') + ' '.repeat(largest - items.length);
    const score = `${items.filter(item => item.state === 'done').length}/${items.length}`.padEnd(scoreWidth);
    const prefix = ` ${paint(color, icon)} ${truncate(flat(title), titleWidth, '…', true)}  ${bar}  ${score}  `;
    const owner = lead.owners[0];
    const issue = attention.find(ask => ask.refs.some(ref => ref.member === owner));
    const seq = issue?.refs.find(ref => ref.seq)?.seq;
    const badge = ` ${t(lang, tr, en)}` + (seq ? ` #${seq}` : '');
    const name = truncate(flat(owner), Math.max(1, width - visibleWidth(prefix + badge)), '…');
    const detail = issue?.why || (lead.note && lead.note !== lead.state ? lead.note : '');
    const row = prefix + paint('accent', name) + paint(color, badge);
    rows.push(detail && width - visibleWidth(row) >= 6 ? row + paint('dim', ` · ${flat(detail)}`) : row);
  }
  if (rows.length < budget && board.narration?.as_of_seq === view.as_of_seq && !board.done && !board.completed) {
    rows.push(paint('dim', `  ${flat(view.running_summary)}`));
  }
  if (rows.length < budget && view.reel.frames.length) {
    const frames = view.reel.frames.slice(-2);
    const cell = Math.floor((width - 12) / frames.length);
    rows.push(t(lang, '  Görsel  ', '  Images  ') + frames.map(f => truncate(`#${f.seq} ${flat(f.caption)}`, cell, '…')).join(' → '));
  }
  return rows;
}

type Pane = 'posts' | 'agents' | 'message';
type Options = {
  rows: () => number;
  refresh: () => void;
  close: () => void;
  graphics: boolean;
  focus?: 'agents';
  ctx?: ExtensionContext;
  overviewDir?: string;
  grantedTools?: Swarm['grantedTools'];
};
function windowStart(selected: number, total: number, size: number) {
  return clamp(selected - Math.floor(size / 2), total - size);
}
function messageText(text: string) {
  return text.replace(/@[\w-]+|`[^`\n]+`/g, token => paint(token.startsWith('@') ? 'purple' : 'blue', token));
}
function clock(post: Post) {
  return new Date(post.time).toTimeString().slice(0, 5);
}

export class BoardView {
  private pane: Pane;
  private zoom = false;
  private showKilled = false;
  private member = 'coordinator';
  private columns = 1;
  private filter?: string;
  private follow = true;
  private postId = 0;
  private scroll = 0;
  private scrollMax = 0;
  private messagePage = 1;
  private staleTimer?: NodeJS.Timeout;
  private conversation?: AgentDetail;
  private overview?: OverviewView;
  private message?: { post: Post; width: number; rows: string[] };
  private timer?: NodeJS.Timeout;
  private unsubscribe: () => void;
  private disposed = false;
  private diff = false;
  private wing = 1;

  constructor(private board: Board, private options: Options) {
    this.pane = options.focus ?? 'posts';
    this.unsubscribe = board.subscribe(() => {
      this.invalidateOverview();
      options.refresh();
    });
  }

  private invalidateOverview() {
    clearTimeout(this.staleTimer);
    this.staleTimer = undefined;
    this.overview = undefined;
  }

  private project() {
    if (this.overview) return this.overview;
    const now = Date.now(), staleMs = 180_000;
    const { board } = this;
    const { overviewDir } = this.options;
    const { view } = buildOverview(board, { now, staleMs, imageRoots: overviewDir ? [overviewDir] : [] });
    this.overview = view;
    if (board.completed || board.done || this.disposed || this.diff) return view;
    // One wake at the next actual deadline, not a polling loop. For active
    // and queued work the first numbered ref is the latest post or assignment.
    let next = Infinity;
    for (const work of view.workstreams) {
      if (work.stale || (work.state !== 'active' && work.state !== 'queued')) continue;
      const seq = work.refs.find(ref => ref.seq)?.seq;
      const last = seq ? board.posts[seq - 1].time : 0;
      const started = board.members.get(work.owners[0])!.started;
      next = Math.min(next, Math.max(started, last) + staleMs);
    }
    if (Number.isFinite(next)) {
      this.staleTimer = setTimeout(() => {
        this.invalidateOverview();
        this.options.refresh();
      }, next - now);
      this.staleTimer.unref();
    }
    return view;
  }

  private animate(enabled: boolean) {
    if (enabled && !this.timer && !this.disposed && !this.diff) {
      this.timer = setInterval(() => {
        this.wing = this.wing === 1 ? 2 : 1;
        this.options.refresh();
      }, beeFrameMs);
      this.timer.unref();
    } else if (!enabled && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  dispose() {
    this.disposed = true;
    this.invalidateOverview();
    this.animate(false);
    this.unsubscribe();
  }

  private roster() {
    const all = this.board.roster;
    const live = all.filter(member => member.state !== 'killed');
    const killed = all.length - live.length;
    if (this.showKilled) live.push(...all.filter(member => member.state === 'killed'));
    if (!live.some(member => member.name === this.member)) this.member = live[0]?.name ?? '';
    return { members: live, killed };
  }

  private selection() {
    const posts = this.board.feed(this.filter);
    const index = this.follow ? posts.length - 1 : Math.max(0, posts.findIndex(p => p.id === this.postId));
    const post = posts[index];
    if (post && this.postId !== post.id) {
      this.postId = post.id;
      this.scroll = 0;
    }
    return { posts, index, post };
  }

  private async showDiff(ctx: ExtensionContext) {
    this.diff = true;
    this.invalidateOverview();
    this.animate(false);
    try {
      const { post } = this.selection();
      const targetName = this.pane === 'agents' ? this.member : post?.author;
      const member = targetName ? this.board.members.get(targetName) : undefined;
      if (member?.integrator && member.cwd && member.cwd !== ctx.cwd) {
        const preview = await previewCopyConflicts(ctx.cwd, member.cwd, this.board.language);
        if (this.disposed) return;
        await openDiff(ctx, this.board.language, { label: `@${member.name}`, cwd: member.cwd, mainCwd: ctx.cwd, preview });
      } else {
        await openDiff(ctx, this.board.language);
      }
    } finally {
      this.diff = false;
      this.invalidateOverview();
      if (!this.disposed) this.options.refresh();
    }
  }

  handleMouse({ action, button }: MouseEvent) {
    if (this.diff || action !== 'press' || (button !== 'wheel-up' && button !== 'wheel-down')) return false;
    // j/k move by one member; arrow keys move vertically by an entire card row.
    this.handleKey(button === 'wheel-up' ? 'k' : 'j');
    return true;
  }

  handleInput(data: string) {
    const key = keyPress(data);
    if (key && !this.diff) this.handleKey(key);
  }

  private handleKey(key: string) {
    if (key === 'q' || key === 'ctrl+c') return this.options.close();
    if (this.conversation) {
      if (key === 'escape') this.conversation = undefined;
      else this.conversation.handleKey(key);
      return;
    }
    const { posts, index, post } = this.selection();
    const target = this.pane === 'agents' ? this.member : post?.author;
    const delta = movement(key, this.pane === 'message' ? this.messagePage : Math.max(1, this.options.rows() - 5));
    if (key === 'escape') {
      if (this.zoom) this.zoom = false;
      else if (this.pane === 'message') this.pane = 'posts';
      else if (this.filter) this.filter = undefined;
      else this.options.close();
    } else if (key === 'tab' || key === 'shift+tab') {
      this.pane = this.pane === 'agents' ? 'posts' : 'agents';
    } else if (key === 'z') this.zoom = !this.zoom;
    else if (key === 'x') this.showKilled = !this.showKilled;
    else if (key === 'f') {
      this.follow = !this.follow;
      this.scroll = 0;
    } else if (key === 'p') {
      this.filter = this.filter ? undefined : target;
      this.scroll = 0;
      this.pane = 'posts';
    } else if ((key === 'o' || (key === 'enter' && this.pane === 'agents')) && target) {
      this.animate(false);
      this.invalidateOverview();
      this.conversation = new AgentDetail(this.board, target, this.options.ctx, this.options.grantedTools);
    } else if ((key === 'enter' || key === 'space') && post) {
      this.pane = this.pane === 'message' ? 'posts' : 'message';
      this.zoom = false;
      this.scroll = 0;
    } else if (key === 'd' && this.options.ctx) {
      void this.showDiff(this.options.ctx).catch(error => this.options.ctx?.ui.notify(flat(String(error)), 'error'));
    } else if (this.pane === 'agents' && (delta || key === 'left' || key === 'right')) {
      const { members } = this.roster();
      const at = members.findIndex(m => m.name === this.member);
      const step = key === 'left' ? -1 : key === 'right' ? 1 : key === 'up' || key === 'down' ? delta * this.columns : delta;
      this.member = members[clamp(at + step, members.length - 1)]?.name ?? '';
    } else if (this.pane === 'message' && delta) {
      this.scroll = clamp(this.scroll + delta, this.scrollMax);
      this.follow = false;
    } else if (delta || key === '[' || key === ']') {
      const step = delta || (key === '[' ? -1 : 1);
      this.postId = posts[clamp(index + step, posts.length - 1)]?.id ?? 0;
      this.follow = false;
      this.scroll = 0;
    }
  }

  private team(members: Member[], width: number, budget: number, colors: Map<string, number>) {
    const lang = this.board.language;
    const cards = this.options.graphics && width >= 30 && budget >= 4;
    const maxCols = cards ? Math.floor(width / 29) : 1;
    const count = Math.max(1, members.length);
    const cols = this.columns = Math.ceil(count / Math.ceil(count / maxCols));
    const band = cards ? 4 : 1;
    const bands = Math.floor(budget / band);
    const cell = Math.floor(width / cols);
    const selected = members.findIndex(m => m.name === this.member);
    const start = cols * windowStart(Math.floor(selected / cols), Math.ceil(count / cols), bands);
    const rows: string[] = [];
    let animated = false;
    for (const [i, member] of members.slice(start, start + bands * cols).entries()) {
      const { state, name } = member;
      const color = colors.get(name)!;
      const active = this.pane === 'agents' && this.member === name;
      const label = (active ? paint('accent', '› ') : '  ') + beeName(color, flat(name) + (name === 'coordinator' ? ' ♛' : ''));
      const id = flat(member.model.split('/').at(-1)!);
      const model = `${id} (${flat(member.level)})`;
      const last = this.board.posts.findLast(p => p.author === name);
      const note = last ? `${last.stage === 'blocked' ? t(lang, 'engel · ', 'blocked · ') : t(lang, 'son mesaj ', 'last post ')}#${last.id}` : '';
      const tokens = reportedTokensText(member.tokens, lang);
      const limitText = limitStatusText(member.limit, lang);
      const budgetStatus = budgetStatusText(member.budget, lang);
      const budgetProgress = budgetProgressText(member, lang);
      const cut = member.interrupted && !this.board.done && !this.board.completed ? interruptedText(lang) : '';
      if (!cards) {
        const meta = `${model} · ${tokens}${budgetProgress ? ` · ${budgetProgress}` : ''}${limitText ? ` · ${limitText}` : ''}${note ? ` · ${note}` : ''}`;
        rows.push(`${label}  ${status(state, lang)}${cut ? ` · ${cut}` : ''}${budgetStatus ? ` · ${paint('gold', budgetStatus)}` : ''}  ${paint('dim', meta)}`);
        continue;
      }
      const busy = !this.board.completed && state === 'working';
      animated ||= busy;
      const sprite = state !== 'killed' ? beeSprite(color, busy ? this.wing : 0) : undefined;
      const compactModel = [model, model.replace(/^claude-/, ''), id].find(value => visibleWidth(value) <= cell - 14)
        ?? id.replace(/^claude-/, '');
      const values = Object.values(member.tokens ?? {});
      const sum = values.length ? values.reduce((a, b) => a + b, 0) : undefined;
      const short = sum === undefined ? '' : sum >= 1_000_000
        ? `${(sum / 1_000_000).toFixed(1).replace(/\.0$/, '').replace('.', lang === 'tr' ? ',' : '.')}M`
        : sum >= 1000 ? `${(sum / 1000).toFixed(1).replace(/\.0$/, '').replace('.', lang === 'tr' ? ',' : '.')}k` : String(sum);
      const statusRow = '  ' + (short ? `token ${short} · ` : '') + status(state, lang) + (cut ? ` · ${cut}` : '');
      const footerNote = budgetStatus || limitText || budgetProgress || note;
      const footerTone = budgetStatus || last?.stage === 'blocked' ? 'gold' : 'dim';
      const text = [label, statusRow, paint('dim', `  ${compactModel}`), paint(footerTone, `  ${footerNote}`)];
      for (let row = 0; row < band; row++) {
        const at = band * Math.floor(i / cols) + row;
        rows[at] = (rows[at] ?? '') + (sprite?.[row] ?? ' '.repeat(12)) + truncate(text[row], cell - 12, '…', true);
      }
    }
    if (!members.length) rows.push(paint('dim', t(lang, '  Atama bekleniyor…', '  Waiting for assignments…')));
    return { rows, animated };
  }

  render(width: number) {
    const height = this.options.rows();
    if (this.conversation) return this.conversation.render(width, height);
    const { board, pane } = this;
    const { posts, index, post } = this.selection();
    const { members, killed } = this.roster();
    const focus = this.zoom || layout(width, height) === 'focus';
    const showTeam = !focus || pane === 'agents';
    const showPosts = !focus || pane === 'posts';
    const showMessage = !focus || pane === 'message';
    const margin = width >= 68 ? 1 : 0;
    const w = Math.max(1, width - 2 * margin);
    const rule = paint('dim', '─'.repeat(w));
    const roomy = height >= 20 && !focus;
    const colors = new Map<string, number>();
    let worker = 0;
    for (const m of board.roster) {
      colors.set(m.name, m.name === 'coordinator' ? 0 : observer(m.name) ? 3 : [4, 2, 1, 5][worker++ % 4]);
    }
    const leader = board.members.get('coordinator');
    const running = members.filter(m => m.state === 'working').length;
    const waiting = members.filter(m => m.state === 'waiting').length;
    const lang = board.language;
    const follow = paint(this.follow ? 'mint' : 'dim', this.follow ? t(lang, '[takip: açık]', '[follow: on]') : t(lang, '[takip: kapalı]', '[follow: off]'));
    const title = paint('accent', t(lang, 'Swarm panosu', 'Swarm board')) + `  ${flat(board.title || board.goal)}`;
    const count = board.members.size - killed;
    const meta = paint('dim', `${count} ${t(lang, 'üye', count === 1 ? 'member' : 'members')} · ${messageCount(board)}` +
      (board.done ? t(lang, ' · durduruldu', ' · stopped') : board.completed ? t(lang, ' · tamamlandı', ' · complete') : ''));
    const lines: string[] = [];
    let animated = false;
    if (height >= 4) {
      const banner = !focus && this.options.graphics && leader && w >= 76 && height >= 34;
      const headerWidth = w - (banner ? 27 : 0);
      const caption = headerWidth < 30 ? title : truncate(title, headerWidth - visibleWidth(follow) - 1, '…', true) + ' ' + follow;
      if (banner) {
        animated = !board.completed && leader.state === 'working';
        const sprite = beeSprite(0, animated ? this.wing : 0, true);
        for (const [i, row] of sprite.entries()) lines.push(row + (i === 3 ? `  ${caption}` : i === 5 ? `  ${meta}` : ''));
      } else {
        lines.push(caption);
        if (roomy) lines.push(meta);
      }
    }
    const controls = w >= shortcutWidth[lang] ? shortcuts[lang] :
      t(lang, '↑↓ seç · Tab · Enter · o p f z d · Esc', '↑↓ select · Tab · Enter · o p f z d · Esc');
    const footer = height < 5 ? [] : [...(roomy ? [rule] : []), paint('dim', controls)];
    const section = (name: string, note: string, active: boolean) => {
      if (roomy) lines.push(rule);
      if (height >= 3) lines.push(paint(active ? 'accent' : 'gold', name) + paint('dim', ` · ${note}`));
    };
    const sections = focus ? 1 : 3;
    let room = height - lines.length - footer.length - sections * (roomy ? 2 : Number(height >= 3));
    if (focus) this.invalidateOverview();
    else {
      const reserve = height >= 28 ? 9 : 4;
      const overview = overviewRows(board, this.project(), w, room - reserve - Number(roomy), pane === 'agents' ? this.member : undefined);
      if (overview.length) {
        if (roomy) lines.push(rule);
        lines.push(...overview);
        room -= overview.length + Number(roomy);
      }
    }
    if (showTeam) {
      const budget = focus ? room : Math.max(1, room - (height >= 28 ? 5 : 2));
      const team = this.team(members, w, budget, colors);
      animated ||= team.animated;
      const removed = killed ? ` · ${killed} ${t(lang, 'çıkarıldı', 'removed')} · x ${this.showKilled ? t(lang, 'gizle', 'hide') : t(lang, 'göster', 'show')}` : '';
      section(t(lang, 'Ekip', 'Team'), `${running} ${t(lang, 'çalışıyor', 'working')} · ${waiting} ${t(lang, 'bekliyor', 'waiting')}${removed}`, pane === 'agents');
      lines.push(...team.rows);
      room -= team.rows.length;
    }
    this.animate(animated);
    if (showPosts) {
      const size = focus ? room : Math.min(Math.max(1, posts.length), Math.max(1, Math.floor(room * (pane === 'message' ? 0.3 : 0.65))));
      const start = windowStart(index, posts.length, size);
      const seen = posts.slice(start, start + size);
      const range = seen.length ? `${start + 1}–${start + seen.length} / ${posts.length}` : '0';
      section(t(lang, 'Mesajlar', 'Messages'), range + (this.filter ? ` · @${flat(this.filter)}` : ''), pane === 'posts');
      const authorWidth = Math.min(w >= 60 ? 14 : 9, Math.max(1, Math.floor(w / 4)));
      for (const item of seen) {
        const active = item === post;
        const id = `#${item.id}`.padEnd(String(posts.at(-1)!.id).length + 1);
        const stamp = (active ? `› ${id}` : `  ${id}`) + (w >= 54 ? `  ${clock(item)}` : '') + '  ';
        const author = beeName(colors.get(item.author) ?? 5, truncate(flat(item.author), authorWidth, '…', true));
        const row = paint(active ? 'accent' : 'dim', stamp) + author + ' ' + messageText(flat(item.body));
        lines.push(active ? `\x1b[48;2;25;42;58m${truncate(row, w, '…', true)}\x1b[49m` : row);
      }
      if (!seen.length) lines.push(paint('dim', t(lang, '  Mesaj bekleniyor…', '  Waiting for messages…')));
      room -= Math.max(1, seen.length);
    }
    if (showMessage) {
      if (post && (this.message?.post !== post || this.message.width !== w)) {
        this.message = { post, width: w, rows: wrap(clean(post.body), Math.max(1, w - 2)) };
      }
      const text = post ? this.message!.rows : [];
      this.messagePage = Math.max(1, room);
      this.scrollMax = Math.max(0, text.length - room);
      this.scroll = clamp(this.scroll, this.scrollMax);
      const range = this.scrollMax ? ` · ${this.scroll + 1}–${Math.min(text.length, this.scroll + room)} / ${text.length}` : '';
      const label = post ? `#${post.id} · ${flat(post.author)} · ${clock(post)}${post.stage === 'blocked' ? t(lang, ' · engel', ' · blocked') : ''}${range}` : t(lang, 'Seçim yok', 'No selection');
      section(t(lang, 'Mesaj', 'Message'), label, pane === 'message');
      for (const line of text.slice(this.scroll, this.scroll + room)) lines.push('  ' + messageText(line));
    }
    while (lines.length < height - footer.length) lines.push('');
    return [...lines, ...footer].slice(0, height).map(line => (margin ? ' ' : '') + truncate(line, w, '…'));
  }
}

export async function openBoard(ctx: ExtensionContext, swarm: Swarm, focus?: 'agents', signal?: AbortSignal): Promise<void> {
  if (ctx.mode !== 'tui') return ctx.ui.notify(t(swarm.board.language, 'Swarm panosu için etkileşimli terminal gerekir.', 'The Swarm board requires an interactive terminal.'), 'error');
  await ctx.ui.custom<void>((ui, _theme, _keys, done) => new BoardView(swarm.board, {
    get overviewDir() { return swarm.overviewDir; },
    grantedTools: name => swarm.grantedTools(name),
    ctx, focus, rows: () => ui.size().rows, refresh: () => ui.requestRender(), close: done,
    graphics: graphicsSupported(process.env),
  }), {
    overlay: true, fullscreen: true, signal,
    // Stock OMP only forwards keys to row views. Leave alternate-screen scrolling to the terminal there.
    mouse: 'supportsRowsMouse' in ctx.ui && ctx.ui.supportsRowsMouse ? 'click' : 'off',
  });
}
