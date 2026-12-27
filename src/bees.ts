import { imageProtocolFromEnv, isWsl } from '@oh-my-pi/pi-tui/driver/caps/env';
import { detectTerminalId } from '@oh-my-pi/pi-tui/driver/caps/identity';

export const beeFrameMs = 200;
export function graphicsSupported(env: NodeJS.ProcessEnv) {
  // Over SSH TERM can survive even when KITTY_WINDOW_ID does not.
  const id = env.TERM === 'xterm-kitty' ? 'kitty' : detectTerminalId(env);
  return env.TERM !== 'dumb' && !env.NO_COLOR && imageProtocolFromEnv(id, env, {
    platform: process.platform, wsl: isWsl(env, process.platform), tmuxPassthrough: false,
  }) !== null;
}

// Pi Swarm's 25 × 17 pixel art (MIT, see LICENSE). OMP custom rows are a
// canvas, not an image placement surface: paint pairs of pixels as ANSI cells.
const colors = ['f7d45f', 'e466a6', '708bff', 'f1a252', '64c4a5', 'b49ae0'];
const shades = ['b95c32', 'a93476', '434ab0', 'b7412f', '326e57', '6c508a'];
const sleep = ['zzzz', '..z.', '.z..', 'zzzz'];
const body = [
  '.....l.................',
  '...l.l.l...............',
  '...sgsgs...............',
  '..slllgdsgdsdd.........',
  '.sllgllgsygdyssdd......',
  'sglgggggsygdyysdd......',
  'sggkkgggsygdyysdd......',
  'sgggggggsygdyysddd.....',
  '.sggggggsygdyysdd......',
  '.ssgyggdsygdyssdd......',
  '..ssyyddsyddssdd.......',
  '....ssddsydddd.........',
  '......ddddddd..........',
];
const wings = [
  { x: 16, y: 6, art: ['.wwww..', 'zwwwwwz', '...zzzz'] },
  { x: 13, y: 1, art: ['..wh.....', '.whww....', 'zhwwwww..', 'zwhwzhhz.', 'zwhhwhwzz', '.zwwwwzz.', '..zzz....'] },
  { x: 13, y: 1, art: ['...wh....', '..whww...', '.whwwwww.', 'zwhwzwhzz', 'zhwzzhwz.', 'zwzz.zw..', '..zzz....'] },
];

const frames = new Map<string, string[]>();
function rgb(hex: string) {
  const n = Number.parseInt(hex, 16);
  return `${n >> 16};${(n >> 8) & 255};${n & 255}`;
}

export function beeName(color: number, name: string) {
  return `\x1b[1;38;2;${rgb(colors[color])}m${name}\x1b[22;39m`;
}

export function beeSprite(color: number, pose: number, large = false) {
  const key = `${color}:${pose}:${large}`;
  const cached = frames.get(key);
  if (cached) return cached;
  const palette: Record<string, string> = {
    d: '45262a', k: '201720', l: color === 0 ? 'fff0b7' : 'f6d9fa', e: 'fff9e8',
    g: colors[color], s: shades[color], y: color === 0 ? 'ec9740' : colors[color],
    w: 'a8b5ce', h: 'edf0f6', z: '74819c',
  };
  const pixels = Array.from({ length: 18 }, () => Array<string>(25));
  function draw(art: string[], x: number, y: number) {
    for (const [j, row] of art.entries()) {
      for (let i = 0; i < row.length; i++) if (row[i] !== '.') pixels[y + j][x + i] = rgb(palette[row[i]]);
    }
  }
  draw(body, 3, 4);
  if (pose) draw(['e'], 6, 9);
  else draw(sleep, 0, 0);
  const wing = wings[pose];
  draw(wing.art, wing.x, wing.y);
  // Keep the eye, crown, thin stripes and each moving wing in the small cards.
  const xs = large ? Array.from({ length: 25 }, (_, i) => i) : [0, 2, 4, 6, 8, 10, 11, 13, 14, 16, 18, 20];
  const ys = large ? Array.from({ length: 18 }, (_, i) => i) : [1, 3, 5, 7, 8, 10, 13, 15];
  const rows: string[] = [];
  for (let i = 0; i < ys.length; i += 2) {
    let row = '';
    for (const x of xs) {
      const top = pixels[ys[i]][x], bottom = pixels[ys[i + 1]][x];
      if (!top && !bottom) row += ' ';
      else if (top && bottom) row += `\x1b[38;2;${top};48;2;${bottom}m▀\x1b[0m`;
      else row += `\x1b[38;2;${top || bottom}m${top ? '▀' : '▄'}\x1b[0m`;
    }
    rows.push(row);
  }
  frames.set(key, rows);
  return rows;
}
