import type { ZodLikeSchema } from '@oh-my-pi/omptype/zod';
import type { ExtensionAPI, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { formatPost, stages } from './board.ts';
import type { Swarm } from './swarm.ts';

type Zod = ExtensionAPI['zod'];
type Role = 'worker' | 'monitor' | 'narrator';
type SchemaParams<Factory extends (z: Zod) => ZodLikeSchema<unknown>> = ReturnType<Factory>['infer'];
type Anchor = SchemaParams<typeof checkpointParams>;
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

function toolFor(role: Role | 'coordinator') {
  return function tool<Args extends Record<string, unknown>>(
    name: string, description: string, parameters: ZodLikeSchema<Args>,
    run: (name: string, args: Args, signal?: AbortSignal) => string | Promise<string>,
    checkpoint?: (args: Args) => Anchor | undefined,
  ): ToolDefinition {
    return {
      name, label: 'Swarm', description, parameters, loadMode: 'essential',
      ...(role === 'coordinator' && { defaultInactive: true }),
      approval: name === 'swarm' ? 'exec' : name === 'swarm_wait' || name.startsWith('read_') ? 'read' : 'write',
      async execute(_id, args, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (role === 'coordinator' && ctx.agent.kind !== 'main') throw new Error(`${name} requires the main agent.`);
        const parsed = parameters.safeParse(args);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue.path.map(String).join('.') || 'arguments';
          throw new Error(`${name}: ${field} ${issue.message.split(' (was ')[0]}`);
        }
        const text = await run(name, parsed.data, signal);
        const anchor = checkpoint?.(parsed.data);
        return { content: [{ type: 'text', text }], details: anchor ? { anchor } : undefined };
      },
    };
  };
}

export function coordinatorTools(pi: ExtensionAPI, get: () => Swarm): ToolDefinition[] {
  const z = pi.zod;
  const tool = toolFor('coordinator');
  function current() {
    const swarm = get();
    if (!swarm.active) throw new Error('No active swarm. Start one with /swarm.');
    return swarm;
  }
  return [
    tool('swarm', 'Manage the active team. Add workers, plan outcome groups, inspect status or models, change an idle model, kill a member, or finish verified work.',
      management(z), (_, command, signal) => current().manage(command, signal)),
    tool('read_board', readDescription, readParams(z), (_, { after, limit, latest }) => {
      const { board } = current();
      const member = board.members.get('coordinator');
      if (!member) throw new Error('No coordinator on this board.');
      return board.read(member, after, limit, latest);
    }),
    tool('post_to_board', postDescription, z.object(postFields(z)).strict(),
      (_, { message, status }) => formatPost(current().post('coordinator', message, status))),
    tool('swarm_wait', 'Wait for worker activity or completion. Do not poll.', z.object({}).strict(),
      (_name, _args, signal) => current().waitForWorkers(signal)),
  ];
}

function shortName(name: string) {
  return name.slice(0, 80).replace(/\p{Surrogate}$/u, '');
}

function anchor({ name, summary }: Partial<Anchor>): Anchor | undefined {
  return name && summary ? { name: shortName(name), summary: summary.trim() } : undefined;
}

export function workerTools(
  pi: ExtensionAPI, role: Role,
  invoke: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>,
): ToolDefinition[] {
  const z = pi.zod;
  const tool = toolFor(role);
  const empty = z.object({}).strict();
  const read = tool('read_board', readDescription, readParams(z), invoke);
  const wait = tool('swarm_wait', 'End this turn and sleep until mentioned. Do not poll.', empty, invoke);
  if (role === 'narrator') return [
    read,
    tool('read_overview', 'Read the public plan and overview.', empty, invoke),
    tool('publish_overview', 'Publish a short public summary for the latest board sequence.', z.object({
      running_summary: z.string().max(240).regex(/\S/, 'non-blank text'),
      as_of_seq: z.number().int().min(0),
    }).strict(), invoke),
    wait,
  ];
  if (role === 'monitor') return [
    read, tool('post_to_board', postDescription, z.object(postFields(z)).strict(), invoke), wait,
  ];
  const checkpoint = checkpointParams(z);
  return [
    read,
    tool('post_to_board', `${postDescription} Include checkpoint to save a stage and wait:true to end this turn.`, z.object({
      ...postFields(z), checkpoint: checkpoint.optional(), wait: z.boolean().optional(),
    }).strict(), invoke, args => args.checkpoint && anchor(args.checkpoint)),
    wait,
    tool('checkpoint', 'Save a finished stage before older tool results are shortened. Pass only name to read, or no arguments to list.',
      checkpoint.partial().refine(args => !args.summary || !!args.name, 'a checkpoint name when saving a summary'),
      (name, args, signal) => invoke(name, args.name && args.name.length > 80 ? { ...args, name: shortName(args.name) } : args, signal), anchor),
  ];
}
