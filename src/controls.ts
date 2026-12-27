import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { keyPress } from './agent-detail.ts';
import type { Board } from './board.ts';
import { t } from './language.ts';
import { widget } from './ui.ts';

type Conflict = ExtensionAPI['getShortcutConflict'];
const tray = 'omp-swarm';

export function dispatchBlock(board: Board, coordination: readonly string[], kind: ExtensionContext['agent']['kind'],
  { toolName, parentToolCallId }: { toolName: string; parentToolCallId?: string }) {
  if (kind !== 'main' || !board.goal || board.done || board.completed || board.dispatch === 'assigned') return;
  // The host marks a worker's external call on the parent hook. Its own toolCallId is model-supplied.
  if (parentToolCallId?.startsWith('external:')) return;
  // Allow coordination, not a list of known work tools: wrappers and custom tools can perform work too.
  if (coordination.includes(toolName) || toolName === 'ask' || toolName === 'todo') return;
  return { block: true, reason: t(board.language,
    'Önce swarm add ile bir işçi ata ya da post_to_board ile mevcut bir işçiye @isim kullanarak görev ver.',
    'Assign a worker first: use swarm add or mention a live worker with @name in post_to_board.') };
}

export function shortcut(data: string, conflict: Conflict) {
  if (data[0] !== '\x1b') return;
  const key = keyPress(data);
  if (key !== 'alt+s' && key !== 'alt+x') return;
  const owner = conflict(key);
  if (owner && !(key === 'alt+s' && owner.kind === 'keybinding' && owner.keybindings.length === 1 &&
    owner.keybindings[0] === 'app.btw.fold' && !('extensionPath' in owner && owner.extensionPath))) return;
  return key === 'alt+s' ? 'board' : 'hide';
}

export function mountControls(board: Board, ui: Pick<ExtensionContext['ui'], 'setWidget' | 'onTerminalInput'>,
  conflict: Conflict, enabled: () => boolean, open: () => void) {
  let hiddenAt: number | undefined;
  function show() {
    hiddenAt = undefined;
    ui.setWidget(tray, host => {
      const dispose = board.subscribe(() => host.requestRender());
      return { render: (width: number) => [widget(board, width)], dispose };
    }, { placement: 'belowEditor' });
  }
  show();
  const watch = board.subscribe(() => {
    if (hiddenAt !== undefined && board.posts.length > hiddenAt) show();
  });
  const listen = ui.onTerminalInput(data => {
    if (!enabled()) return;
    const action = shortcut(data, conflict);
    if (!action) return;
    if (action === 'board') open();
    else {
      if (hiddenAt !== undefined) return;
      for (const member of board.members.values()) if (member.state === 'working') return;
      hiddenAt = board.posts.length;
      ui.setWidget(tray, undefined);
    }
    return { consume: true };
  });
  return () => {
    listen();
    watch();
    if (hiddenAt === undefined) ui.setWidget(tray, undefined);
  };
}
