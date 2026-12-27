import { validateAgentToolArguments } from '@oh-my-pi/pi-agent-core';
import type { CustomTool, ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { getQuickJS } from 'quickjs-emscripten';
import type { Worker } from './host.ts';

const size = 65_536;
const childSize = 262_144;
const calls = 16;
const cpuMs = 250;
const wallMs = 30_000;

// No host function, handle or module loader is installed in the VM. The async body gets only
// two arguments. The host pumps the private queue when the VM runs out of promise jobs.
const bootstrap = `((source, saved) => {
  const { parse, stringify } = JSON;
  const AsyncFunction = (async () => {}).constructor, Future = Promise, Failure = Error, text = String;
  const store = parse(saved), queue = Object.create(null);
  let issued = 0, next = 0, done;
  function tool(name, args) {
    if (issued >= ${calls}) throw new Failure('Codemode call limit exceeded');
    const request = stringify({ __proto__: null, name, args });
    if (request.length > ${size}) throw new Failure('Codemode request size limit exceeded');
    return new Future((resolve, reject) => { queue[issued++] = { request, resolve, reject }; });
  }
  (async () => {
    try {
      const value = await new AsyncFunction('tool', 'store', source)(tool, store);
      const output = typeof value === 'string' ? value : stringify(value ?? null);
      if (output === undefined || output.length > ${size}) throw new Failure('Codemode output must be JSON within the size limit');
      const state = stringify(store);
      if (!state || state.length > ${size} || state[0] !== '{') throw new Failure('Codemode store must be a JSON object within the size limit');
      done = stringify({ __proto__: null, output, state });
    } catch (error) {
      const message = text(error?.message ?? error);
      done = stringify({ __proto__: null, error: message.length > ${size} ? 'Codemode error size limit exceeded' : message });
    }
  })();
  return response => {
    if (response !== undefined) {
      const pending = queue[next];
      delete queue[next++];
      const reply = parse(response);
      if (reply.text !== undefined) pending.resolve(reply.text);
      else pending.reject(new Failure(reply.error));
      return;
    }
    if (done && next < issued) return '{"error":"Await every codemode tool call"}';
    return done ?? queue[next]?.request;
  };
})`;

type Request = { name: string; args: Record<string, unknown> };
type Completed = { output: string; state: string };

async function run(code: string, saved: string, signal: AbortSignal,
  invoke: (request: Request, index: number) => Promise<string>): Promise<Completed> {
  const quickjs = await getQuickJS();
  signal.throwIfAborted();
  using runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(320 * 1024);
  let deadline = performance.now() + cpuMs;
  runtime.setInterruptHandler(() => signal.aborted || performance.now() >= deadline);
  function check() {
    signal.throwIfAborted();
    if (performance.now() >= deadline) throw new Error('Codemode time limit exceeded');
  }
  using vm = runtime.newContext();
  using start = vm.evalCode(bootstrap, 'codemode.js', { type: 'global' }).unwrap();
  using source = vm.newString(code);
  using store = vm.newString(saved);
  using pump = vm.callFunction(start, vm.undefined, source, store);
  check();
  if (pump.error) throw new Error('Codemode startup failed');
  let count = 0;
  for (;;) {
    // Do not let a chain of tiny jobs evade the bytecode interrupt handler.
    while (runtime.hasPendingJob()) {
      using jobs = runtime.executePendingJobs(64);
      check();
      if (jobs.error) throw new Error('Codemode promise job failed');
    }
    using step = vm.callFunction(pump.value, vm.undefined);
    check();
    if (step.error || vm.typeof(step.value) !== 'string') throw new Error('Codemode stalled with a pending promise');
    const message: Request | Completed | { error: string } = JSON.parse(vm.getString(step.value));
    if ('error' in message) throw new Error(message.error);
    if ('output' in message) return message;
    if (count >= calls) throw new Error('Codemode call limit exceeded');
    const before = performance.now();
    let response: string;
    try {
      response = JSON.stringify({ text: await invoke(message, count++) });
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      response = JSON.stringify({ error: reason.length > size ? 'Codemode error size limit exceeded' : reason });
    }
    deadline += performance.now() - before;
    check();
    using reply = vm.newString(response);
    using resumed = vm.callFunction(pump.value, vm.undefined, reply);
    check();
    if (resumed.error) throw new Error('Codemode could not deliver the tool result');
  }
}

type State = { public: string; private: string; busy: boolean };

export function codemodeTool(pi: ExtensionAPI, names: readonly string[], current: () => Worker): CustomTool {
  const parameters = pi.zod.object({ code: pi.zod.string().min(1).max(size) }).strict();
  let stores = new WeakMap<Worker, State>();
  let lifetime = new AbortController();
  return {
    name: 'codemode', label: 'Codemode', loadMode: 'essential', parameters,
    description: `Run an async JS body in QuickJS. Example: store.last = await tool('read', {path:'sample.txt'}); return store.last; ` +
      `Await up to ${calls} permitted workspace calls (text results, sequential, errors throw). No imports, host APIs or board actions. ` +
      `Return text or JSON. Only JSON store persists on success, separately for public and private turns. ` +
      `${cpuMs}ms JS, 30s total, 16 MiB heap; ${size} characters each for code, request, store and output; ${childSize} per child result.`,
    approval: names.includes('bash') ? 'exec' : names.some(n => n === 'write' || n === 'edit') ? 'write' : 'read',
    onSession(event) {
      if (event.reason !== 'shutdown' && event.reason !== 'switch') return;
      lifetime.abort();
      lifetime = new AbortController();
      stores = new WeakMap();
    },
    async execute(id, input, _onUpdate, ctx, parent) {
      parent?.throwIfAborted();
      const { code } = parameters.parse(input);
      const worker = current();
      if (!worker.session.getProgrammaticToolContext && worker.session.obfuscator?.hasSecrets()) {
        throw new Error('Codemode with protected values requires the omp-swarm launcher.');
      }
      const direct = worker.direct;
      const scope = direct ? 'private' : 'public';
      let state = stores.get(worker);
      if (!state) stores.set(worker, state = { public: '{}', private: '{}', busy: false });
      if (state.busy) throw new Error('Codemode is already running on this worker');
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(new Error('Codemode wall time limit exceeded')), wallMs);
      const signal = AbortSignal.any([lifetime.signal, timeout.signal, ...(parent ? [parent] : [])]);
      function checkTurn() {
        signal.throwIfAborted();
        if (current() !== worker || worker.direct !== direct) throw new Error('Inactive codemode turn');
      }
      state.busy = true;
      try {
        const result = await run(code, state[scope], signal, async ({ name, args }, index) => {
          checkTurn();
          const { session } = worker;
          const tool = names.includes(name) && worker.permits(name) && session.getEvalBridgeToolNames().includes(name)
            ? session.getToolForEvalBridge(name) : undefined;
          if (!tool || tool.name !== name) throw new Error(`Unavailable in codemode: ${name}`);
          if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object');
          const call = { type: 'toolCall' as const, id: `${id}-${index}`, name, arguments: args };
          const checked = validateAgentToolArguments(tool, call, 'payload');
          const childContext = {
            ...(session.getProgrammaticToolContext?.() ?? ctx), settings: session.settings, toolNames: session.getActiveToolNames(),
            addAdditionalContext: ctx.toolCall?.addAdditionalContext,
            parentToolCallId: id, programmatic: true, approvalUnavailable: 'worker approval cannot be forwarded',
          };
          const aborted = Promise.withResolvers<never>();
          const cancel = () => aborted.reject(signal.reason);
          signal.addEventListener('abort', cancel, { once: true });
          try {
            const child = await Promise.race([tool.execute(call.id, checked, signal, undefined, childContext), aborted.promise]);
            let text = '';
            for (const part of child.content) {
              if (part.type !== 'text') continue;
              if (text.length + part.text.length + (text ? 1 : 0) > childSize) throw new Error('Codemode child result size limit exceeded');
              text += (text ? '\n' : '') + part.text;
            }
            if (child.isError || child.details?.isError) throw new Error(text || `${name} failed`);
            return text;
          } finally {
            signal.removeEventListener('abort', cancel);
          }
        });
        checkTurn();
        state[scope] = result.state;
        return { content: [{ type: 'text', text: result.output }], details: {} };
      } finally {
        clearTimeout(timer);
        state.busy = false;
      }
    },
  };
}
