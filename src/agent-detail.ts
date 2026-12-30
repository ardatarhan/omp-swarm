import type { AgentMessage } from '@oh-my-pi/pi-agent-core';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { decodeKey } from '@oh-my-pi/pi-tui/driver/input/keys';
import { stripControl } from '@oh-my-pi/pi-tui/text/sanitize';
import { truncate, wrap } from '@oh-my-pi/pi-tui/text/width';
import type { Board, BoardEvent, Member } from './board.ts';
import { t, type Language } from './language.ts';
import { budgetProgressText, budgetStatusText, currentAssignment, interruptedText, limitStatusText, reportedTokensText } from './overview.ts';
import { lastCheckpoint } from './resume.ts';

// Sanitize before applying our own styles, including when text came from Git.
export function clean(text: string) {
  return stripControl(text.replaceAll('\r\n', '\n')).replaceAll('\t', '    ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}
export function flat(text: string) {
  return clean(text).replace(/\s+/g, ' ').trim();
}

const tones = {
  accent: '121;213;236', dim: '152;165;185', mint: '110;217;176', gold: '255;202;96',
  blue: '131;170;255', purple: '185;161;251', red: '255;180;186',
};
export function paint(tone: keyof typeof tones, text: string) {
  return `\x1b[38;2;${tones[tone]}m${text}\x1b[39m`;
}
const states = {
  tr: { working: '● çalışıyor', waiting: '○ bekliyor', paused: '! durakladı', killed: '× çıkarıldı' },
  en: { working: '● working', waiting: '○ waiting', paused: '! paused', killed: '× removed' },
};
export function status(state: Member['state'], lang: Language = 'tr') {
  return paint(state === 'working' ? 'blue' : state === 'paused' ? 'gold' : 'dim', states[lang][state]);
}
export function clamp(n: number, max: number) {
  return Math.max(0, Math.min(n, max));
}

const motion: Record<string, number> = {
  j: 1, down: 1, k: -1, up: -1, g: -Infinity, home: -Infinity, 'ctrl+home': -Infinity,
  'shift+g': Infinity, end: Infinity, 'ctrl+end': Infinity,
};
export function movement(key: string, page: number) {
  return key === 'pageUp' ? -page : key === 'pageDown' ? page : (motion[key] ?? 0);
}
export function keyPress(data: string) {
  const event = decodeKey(data, { kitty: true, backspaceIsCtrl: false });
  if (!event || event.kind === 'release') return;
  const key = event.id;
  if (event.kind === 'repeat' && !movement(key, 1) && key !== 'left' && key !== 'right') return;
  return key;
}

function body(content: string | readonly { type: string; text?: string }[], lang: Language) {
  return clean(typeof content === 'string' ? content : content.flatMap(part =>
    part.type === 'text' ? [part.text ?? ''] : part.type === 'image' ? [t(lang, '[görsel]', '[image]')] : [],
  ).join('\n'));
}

type Step = {
  kind: 'tool' | 'input' | 'reply';
  label: string;
  text: string;
  expanded: string;
  result?: 'ok' | 'error';
};

// Whitelist visible blocks only. Provider metadata and tool-result details are
// never rendered, even in the local conversation. A result can arrive out of order.
export function trajectory(messages: readonly AgentMessage[], lang: Language = 'tr') {
  const input = t(lang, 'Girdi', 'Input');
  const steps: Step[] = [];
  const calls = new Map<string, Step>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type === 'toolCall') {
          const args = clean(Object.entries(part.arguments).map(([key, value]) =>
            `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
          ).join('\n'));
          const step: Step = { kind: 'tool', label: flat(part.name), text: args, expanded: args && `${input}\n${args}` };
          steps.push(step);
          calls.set(part.id, step);
        } else if (part.type === 'text' && part.text.trim()) {
          const text = clean(part.text);
          steps.push({ kind: 'reply', label: t(lang, 'Ajan', 'Agent'), text, expanded: text });
        }
      }
    } else if (message.role === 'toolResult') {
      const output = body(message.content, lang);
      const result = message.isError ? 'error' : 'ok';
      const details = `${message.isError ? t(lang, 'Hata', 'Error') : t(lang, 'Sonuç', 'Result')}\n${output || t(lang, '(metin yok)', '(no text)')}`;
      const step = calls.get(message.toolCallId);
      if (step) {
        step.result = result;
        step.expanded = step.expanded ? `${details}\n\n${step.expanded}` : details;
        calls.delete(message.toolCallId);
      } else steps.push({ kind: 'tool', label: flat(message.toolName), text: output, expanded: details, result });
    } else if (message.role === 'user') {
      const text = body(message.content, lang);
      if (text.trim()) steps.push({ kind: 'input', label: input, text, expanded: text });
    }
  }
  return steps;
}

function runEnd(ctx: ExtensionContext, member: Member) {
  const branch = ctx.sessionManager.getBranch();
  let end: number | undefined;
  // Walk back to the most recent observed run. Cursor-only updates while
  // waiting must not extend its duration, nor may a previous team supply it.
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== 'custom' || entry.customType !== 'omp-swarm.v1') continue;
    const event = entry.data as BoardEvent | undefined;
    if (event?.type === 'start') break;
    if (event?.type !== 'member' || event.member.name !== member.name || event.member.started !== member.started) continue;
    if (event.member.state === 'working') return end;
    end = Date.parse(entry.timestamp);
  }
}

type Row = { text: string; step?: number };
export class AgentDetail {
  private expanded = new Set<number>();
  private rows: Row[] = [];
  private line = 0;
  private page = 1;
  private start = 0;
  private count = 0;
  private anchor?: number;
  private lastRun?: { started: number; end?: number };

  constructor(private board: Board, private name: string, private ctx?: ExtensionContext,
    private grants?: (name: string) => readonly string[] | undefined) {}

  handleKey(key: string) {
    const step = this.rows[this.line]?.step;
    if (key === 'space' || key === 'enter') {
      if (step === undefined) return;
      if (!this.expanded.delete(step)) this.expanded.add(step);
      this.anchor = step;
    } else if (key === 'ctrl+o') {
      this.anchor = step;
      this.expanded = this.expanded.size === this.count ? new Set() : new Set(Array.from({ length: this.count }, (_, i) => i));
    } else this.line = clamp(this.line + movement(key, this.page), this.rows.length - 1);
  }

  render(width: number, height: number) {
    const lang = this.board.language;
    const member = this.board.members.get(this.name);
    const main = this.name === 'coordinator' ? this.ctx?.sessionManager : undefined;
    const steps = trajectory(main ? main.getBranch().flatMap(e => e.type === 'message' ? [e.message] : [])
      : this.board.history.get(this.name) ?? [], lang);
    this.count = steps.length;
    const count = `${steps.length} ${t(lang, 'adım', steps.length === 1 ? 'step' : 'steps')}`;
    const header = [paint('accent', `${t(lang, 'Ajan', 'Agent')} › ${flat(this.name)}`)];
    if (member && height >= 5) {
      if (member.state === 'working') this.lastRun = undefined;
      else if (this.ctx && member.started !== this.lastRun?.started) {
        this.lastRun = { started: member.started, end: runEnd(this.ctx, member) };
      }
      const end = member.state === 'working' ? Date.now() : this.lastRun?.end;
      const seconds = end === undefined ? -1 : Math.floor((end - member.started) / 1000);
      const elapsed = seconds >= 0 ? ` · ${seconds}${t(lang, ' sn', 's')}` : '';
      header.push(`${status(member.state, lang)}${elapsed} · ${count} · ${flat(member.model)} (${flat(member.level)})`);
    }
    const rows: Row[] = [];
    const paragraph = (text: string, step?: number) => {
      for (const line of wrap(text, Math.max(1, width - 4))) rows.push({ text: `  ${line}`, step });
    };
    if (main) rows.push({ text: paint('dim', `ID: ${flat(main.getSessionId())}`) });
    rows.push({ text: paint('gold', t(lang, 'Görev', 'Task')) });
    paragraph(clean((member && currentAssignment(this.board, member)) || t(lang, 'Kayıtlı atama yok.', 'No assignment recorded.')));
    if (member?.paths?.length) paragraph(`${t(lang, 'Dosyalar', 'Files')}: ${flat(member.paths.join(', '))}`);
    if (member?.integrator && member.cwd && member.cwd !== this.ctx?.cwd) {
      const copyLabel = member.branch ? flat(member.branch) : t(lang, 'yalıtılmış', 'isolated');
      paragraph(`${t(lang, 'Çalışma kopyası', 'Working copy')}: ${copyLabel} → @${flat(member.integrator)} · /swarm diff @${flat(member.name)}`);
    }
    if (member?.activity) paragraph(clean(member.activity));
    if (member?.interrupted) {
      paragraph(interruptedText(lang));
      const anchor = lastCheckpoint(this.board, member.name);
      if (anchor) paragraph(`${t(lang, 'Son checkpoint: ', 'Last checkpoint: ')}${flat(anchor.name)} — ${clean(anchor.summary).slice(0, 600)}`);
    }
    if (member) {
      paragraph(clean(reportedTokensText(member.tokens, lang)));
      const budgetProgress = budgetProgressText(member, lang);
      if (budgetProgress) paragraph(clean(budgetProgress));
      if (member.budget) {
        paragraph(paint('gold', clean(`${budgetStatusText(member.budget, lang)} · /swarm resume @${flat(member.name)}`)));
      }
      const limitText = limitStatusText(member.limit, lang);
      if (limitText) paragraph(clean(limitText));
    }
    if (member?.error) paragraph(paint('red', clean(member.error)));
    rows.push({ text: paint('gold', t(lang, 'Araçlar', 'Tools')) });
    const granted = this.grants?.(this.name);
    if (granted) paragraph(`${t(lang, 'Yetkili', 'Allowed')}: ${flat(granted.join(', ')) || '—'}`);
    const used = new Set(steps.flatMap(step => step.kind === 'tool' ? [step.label] : []));
    if (used.size || !granted) paragraph(`${t(lang, 'Kullanılan', 'Used')}: ${flat([...used].join(', ')) || '—'}`);
    rows.push({ text: paint('gold', `${t(lang, 'Yerel geçmiş', 'Local history')} · ${count}`) });
    if (!steps.length) rows.push({ text: paint('dim', t(lang, 'Henüz kayıt yok.', 'No history yet.')) });
    for (const [step, item] of steps.entries()) {
      const open = this.expanded.has(step);
      const summary = item.text.replace(/\s+/g, ' ').trim();
      const icon = item.result === 'error' ? paint('red', '×') : item.result === 'ok' ? paint('mint', '●') : '○';
      const text = item.kind === 'tool' ? `${icon} ${item.label}(${summary})` : `${open ? '▾' : '▸'} ${item.label} · ${summary}`;
      rows.push({ text, step });
      if (open) paragraph(item.expanded, step);
    }
    if (this.anchor !== undefined) {
      const at = rows.findIndex(row => row.step === this.anchor);
      if (at >= 0) {
        this.start += at - this.line;
        this.line = at;
      }
      this.anchor = undefined;
    }
    this.rows = rows;
    const footer = height >= 4 ? [paint('dim', t(lang, '↑↓ kaydır · Enter aç · Ctrl+O tümü · Esc geri', '↑↓ scroll · Enter toggle · Ctrl+O all · Esc back'))] : [];
    this.page = Math.max(1, height - header.length - footer.length - Number(height >= 9));
    this.line = clamp(this.line, rows.length - 1);
    this.start = clamp(Math.max(this.line - this.page + 1, Math.min(this.start, this.line)), rows.length - this.page);
    const end = Math.min(rows.length, this.start + this.page);
    const frame = [...header];
    for (let i = this.start; i < end; i++) frame.push((i === this.line ? paint('accent', '› ') : '  ') + rows[i].text);
    while (frame.length < header.length + this.page) frame.push('');
    if (height >= 9) frame.push(paint('dim', `${this.start + 1}–${end} / ${rows.length}`));
    return [...frame, ...footer].slice(0, height).map(line => truncate(line, width, '…'));
  }
}
