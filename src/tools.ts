import type { ZodLikeSchema } from '@oh-my-pi/omptype/zod';
import type { CustomTool, ExtensionAPI, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { formatPost, stages } from './board.ts';
import { checkpointAnchor, type Anchor } from './context.ts';
import type { Language } from './language.ts';
import type { Swarm } from './swarm.ts';

type Zod = ExtensionAPI['zod'];
type Role = 'worker' | 'monitor' | 'narrator';
type SchemaParams<Factory extends (z: Zod) => ZodLikeSchema<unknown>> = ReturnType<Factory>['infer'];
export type Command = SchemaParams<typeof management>;

function management(z: Zod) {
  const label = (max: number) => z.string().max(max).regex(/\S/, 'non-blank text');
  const thread = z.object({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/), title: label(64), goal: label(120),
    tasks: z.array(label(40)).min(1).max(12),
  }).strict();
  const plan = z.object({
    goal: z.object({ title: label(80), line: label(140) }).strict(),
    tasks: z.record(label(40), label(80)).refine(tasks => Object.keys(tasks).length <= 12, 'at most 12 tasks'),
    threads: z.array(thread).min(1).max(6),
  }).strict();
  return z.object({
    action: z.enum(['plan', 'add', 'status', 'models', 'model', 'kill', 'finish']),
    plan: plan.optional(),
    title: label(80).optional(),
    name: label(40).describe('Worker name or group prefix, without @').optional(),
    brief: label(9200).describe('Public assignment, boundaries, acceptance criteria and handoff').optional(),
    count: z.number().int().min(1).max(12).optional(),
    model: label(512).describe('provider/id from models').optional(),
    fork: label(40).describe('Copy history from this waiting member only when explicitly requested').optional(),
    workspace: z.enum(['shared', 'copy']).optional(),
    paths: z.array(label(4096)).max(128).describe('Files or directories owned by this worker').optional(),
    integrator: label(40).describe('Who will integrate the working copy').optional(),
    readOnly: z.boolean().optional(),
    summary: label(9500).describe('Public verified result, required for finish').optional(),
  }).strict();
}

function checkpointParams(z: Zod) {
  const name = z.string().regex(/\S/, 'a checkpoint name');
  const summary = z.string().max(24000).regex(/\S/, 'a checkpoint summary')
    .describe('Keep under 8000 characters. Preserve decisions, files and findings you still need.');
  return z.object({ name, summary }).strict();
}

function readParams(z: Zod) {
  return z.object({
    after: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    latest: z.boolean().optional(),
  }).strict();
}

function postFields(z: Zod) {
  return { message: z.string().max(9500).regex(/\S/, 'non-blank text'), status: z.enum(stages).optional() };
}

const readDescription = 'Read unread board posts. Use after (exclusive) for history or latest for the tail.';
const postDescription = 'Post public Markdown with your work status. Mention @member, @group or @all to wake recipients.';

function parse<Args>(name: string, parameters: ZodLikeSchema<Args>, args: unknown): Args {
  const parsed = parameters.safeParse(args);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue.path.map(String).join('.') || 'arguments';
  throw new Error(`${name}: ${field} ${issue.message.split(' (was ')[0]}`);
}

function approval(name: string): 'exec' | 'read' | 'write' {
  if (name === 'swarm') return 'exec';
  return name === 'swarm_wait' || name.startsWith('read_') ? 'read' : 'write';
}

export function coordinatorTools(pi: ExtensionAPI, get: () => Swarm): ToolDefinition[] {
  const z = pi.zod;
  function tool<Args>(
    name: string, description: string, parameters: ZodLikeSchema<Args>,
    run: (args: Args, signal?: AbortSignal) => string | Promise<string>,
  ): ToolDefinition {
    const schema: ZodLikeSchema<unknown> = parameters;
    return {
      name, label: 'Swarm', description, parameters: schema, loadMode: 'essential', defaultInactive: true,
      approval: approval(name),
      async execute(_id, args, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (ctx.agent.kind !== 'main') throw new Error(`${name} requires the main agent.`);
        const text = await run(parse(name, parameters, args), signal);
        return { content: [{ type: 'text', text }] };
      },
    };
  }
  function current() {
    const swarm = get();
    if (!swarm.active) throw new Error('No active swarm. Start one with /swarm.');
    return swarm;
  }
  return [
    tool('swarm', 'Manage the active team. Add workers, plan outcome groups, inspect status or models, change an idle model, kill a member, or finish verified work.',
      management(z), (command, signal) => current().manage(command, signal)),
    tool('read_board', readDescription, readParams(z), ({ after, limit, latest }) => {
      const { board } = current();
      const member = board.members.get('coordinator');
      if (!member) throw new Error('No coordinator on this board.');
      return board.read(member, after, limit, latest);
    }),
    tool('post_to_board', postDescription, z.object(postFields(z)).strict(),
      ({ message, status }) => formatPost(current().post('coordinator', message, status))),
    tool('swarm_wait', 'Wait for worker activity or completion. Do not poll.', z.object({}).strict(),
      (_, signal) => current().waitForWorkers(signal)),
  ];
}

export function workerTools(
  pi: ExtensionAPI, role: Role,
  invoke: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
  language?: () => Language,
): CustomTool[] {
  const z = pi.zod;
  function tool<Args extends Record<string, unknown>>(
    name: string, description: string, parameters: ZodLikeSchema<Args>,
    checkpoint?: (args: Args) => Anchor | undefined,
  ): CustomTool {
    const schema: ZodLikeSchema<unknown> = parameters;
    return {
      name, label: 'Swarm', description, parameters: schema, loadMode: 'essential', approval: approval(name),
      // SDK customTools receive the signal last, unlike extension-registered ToolDefinitions.
      async execute(_id, args, _update, _ctx, signal) {
        signal?.throwIfAborted();
        const parsed = parse(name, parameters, args);
        const anchor = checkpoint?.(parsed);
        const text = await invoke(name, parsed, signal);
        return { content: [{ type: 'text', text }], details: anchor ? { anchor } : undefined };
      },
    };
  }
  const empty = z.object({}).strict();
  const read = tool('read_board', readDescription, readParams(z));
  const wait = tool('swarm_wait', 'End this turn and sleep until mentioned. Do not poll.', empty);
  if (role === 'narrator') return [
    read,
    tool('read_overview', 'Read the public plan and overview.', empty),
    tool('publish_overview', 'Publish a short public summary for the latest board sequence.', z.object({
      running_summary: z.string().refine(value => /^.{1,240}$/u.test(value.trim()), 'one line of 1–240 characters'),
      as_of_seq: z.number().int().min(0),
    }).strict()),
    wait,
  ];
  if (role === 'monitor') return [
    read, tool('post_to_board', postDescription, z.object(postFields(z)).strict()), wait,
  ];
  const stage = checkpointParams(z);
  return [
    read,
    tool('post_to_board', `${postDescription} Include checkpoint to save a stage and wait:true to end this turn.`, z.object({
      ...postFields(z), checkpoint: stage.optional(), wait: z.boolean().optional(),
    }).strict(), args => args.checkpoint && checkpointAnchor(args.checkpoint, language?.())),
    wait,
    tool('record_test_evidence',
      'Record a test or verification command you already ran yourself and its exit code. Swarm never runs the command: the exit code is your declaration, stored with the workspace fingerprint. Use repo-relative paths; do not pass absolute paths, secrets or tokens. Requires a non-private turn.',
      z.object({
        command: z.string().max(300).regex(/\S/, 'command'),
        exitCode: z.number().int(),
      }).strict()),
    tool('run_check',
      'Run a configured Swarm verification check preset by name in your workspace and record its Swarm-verified exit code and workspace fingerprint. Requires a non-private turn.',
      z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, 'check name'),
      }).strict()),
    tool('checkpoint', 'Save a finished stage before older tool results are shortened. Pass only name to read, or no arguments to list.',
      stage.partial().refine(args => !args.summary || !!args.name, 'a checkpoint name when saving a summary'),
      args => checkpointAnchor(args, language?.())),
  ];
}
