import { spawn } from 'node:child_process';
import { startWeb, type WebServer } from './web.ts';

// OMP 19.8 has no reload reason in session_shutdown. Only the same process,
// session, team and branch tip can reclaim an explicitly opened server.
const key = Symbol.for('omp-swarm.web.reload.v1');
type Ticket = Pick<WebServer, 'port' | 'token'>;
const globals = globalThis as typeof globalThis & { [key]?: Map<string, Ticket> };
const tickets = globals[key] ??= new Map<string, Ticket>();

export class Dashboard {
  private pending?: Promise<WebServer>;
  constructor(private source: Parameters<typeof startWeb>[0]) {}

  async open(ticket?: Ticket): Promise<string | undefined> {
    const pending = this.pending ??= startWeb(this.source, ticket);
    try {
      const server = await pending;
      if (this.pending !== pending) return;
      return server.url;
    } catch (error) {
      if (this.pending !== pending) return;
      this.pending = undefined;
      if (ticket && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') return this.open();
      throw error;
    }
  }

  async resume(identity: string) {
    const ticket = tickets.get(identity);
    if (!ticket) return;
    tickets.delete(identity);
    return this.open(ticket);
  }


  async close(reloadIdentity?: string): Promise<void> {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    const server = await pending.catch(() => undefined); // open owns the error
    if (!server) return;
    await server.close();
    if (reloadIdentity) {
      const ticket = { port: server.port, token: server.token };
      tickets.set(reloadIdentity, ticket);
      setTimeout(() => {
        if (tickets.get(reloadIdentity) === ticket) tickets.delete(reloadIdentity);
      }, 10_000).unref();
    }
  }
}

export function openBrowser(url: string) {
  if (process.env.CI || process.env.SSH_CONNECTION || process.env.SSH_CLIENT) return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
  if (cmd === 'xdg-open' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
  const args = cmd === 'rundll32' ? ['url.dll,FileProtocolHandler', url] : [url];
  // The operator also gets the URL in the UI, including on headless machines.
  spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
}
