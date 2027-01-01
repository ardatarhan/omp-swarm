import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthStorage } from '@oh-my-pi/pi-ai';
import {
  ModelRegistry, Settings, z,
  type CustomTool, type ExtensionAgentMessage, type ExtensionContext, type ToolDefinition,
} from '@oh-my-pi/pi-coding-agent';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { resolveApproval, resolveApprovalFromContext } from '@oh-my-pi/pi-coding-agent/tools/approval';
import { allowed, compatible, hubMessage, hubResult, openWorker, restrictedTools, retireWhenIdle, supportedVersion, turnLimit, workerSettings } from '../src/host.ts';

test('ana oturumdan kapalı araç rol ile açılmaz', () => {
  expect(allowed(['read', 'edit', 'task'], ['read', 'task'], false)).toEqual(['read']);
  expect(allowed(['read', 'bash'], ['read', 'bash'], true)).toEqual(['read']);
  const requested = ['grep', 'eval', 'read', 'grep', 'find', 'manage_skill', 'task'];
  expect(allowed(requested, requested, true)).toEqual(['grep', 'read', 'find']);
});

const tools = ['read', 'edit', 'write', 'bash'];
const writer = {tools, parentTools: tools, readOnly: false};

test('salt okunur ajan kök filtresi olmadan dosya açamaz', () => {
  const settings = Settings.isolated();
  expect(restrictedTools({...writer, readOnly: true}, settings).toolNames).toEqual([]);
  expect(restrictedTools({tools}, settings).toolNames).toEqual([]);
});

test('çalışma kopyası ana oturumun onayını veya yasağını kaldıramaz', () => {
  const parent = Settings.isolated({
    'tools.approvalMode': 'write', 'tools.approval': {edit: 'deny', read: 'prompt'},
  });
  const copy = Settings.isolated({'tools.approvalMode': 'yolo'});
  expect(restrictedTools(writer, parent, copy).toolNames).toEqual(['write']);
  expect(restrictedTools(writer, copy, parent).toolNames).toEqual(['write']);
});

test('önbellekli onay gerektiren dosya erişimi başsız işçiye geçmez', () => {
  const settings = Settings.isolated({'tools.approvalMode': 'always-ask-cached'});
  expect(restrictedTools(writer, settings).toolNames).toEqual([]);
});

test('hedef bildirmeyen özel okuyucu kısıtlı klasör onayını atlayamaz', () => {
  const reader: ToolDefinition = {
    name: 'read', label: 'Salt okunur', description: 'Proje dosyasını oku',
    parameters: z.object({path: z.string()}), approval: 'read',
    async execute() { throw new Error('Dosya açılmamalı'); },
  };
  const request = {...writer, readOnly: true, guardedTools: [reader], customTools: [{...reader, name: 'bash'}]};
  const parent = Settings.isolated({'tools.restrictedFolders': ['secret']});
  const copy = Settings.isolated();
  expect(restrictedTools(request, copy).toolNames).toEqual(['read']);
  expect(restrictedTools(request, parent, copy).toolNames).toEqual([]);
  expect(restrictedTools(request, copy, parent).toolNames).toEqual([]);
});

test('etkin araçlar her turda yeniden daralır', () => {
  const active = new Set(['write', 'edit']);
  const request = {...writer, parentTools: () => [...active]};
  const settings = Settings.isolated();
  expect(restrictedTools(request, settings).toolNames).toEqual(['edit', 'write']);
  active.delete('edit');
  expect(restrictedTools(request, settings).toolNames).toEqual(['write']);
});

test('son yazma izni kaldırılınca yerleşik okuma yerine yalnız kök korumalı okuma kalır', () => {
  const reader: ToolDefinition = {
    name: 'read', label: 'Salt okunur', description: 'Proje dosyası', parameters: z.object({}),
    approval: 'read', async execute() { throw new Error('Çalıştırılmamalı'); },
  };
  const request = {tools: ['read', 'edit'], parentTools: ['read', 'edit'], readOnly: false};
  const denied = Settings.isolated({'tools.approval': {edit: 'deny'}});
  const open = Settings.isolated();
  expect(restrictedTools(request, denied).toolNames).toEqual([]);
  const guarded = {...request, guardedTools: [reader]};
  expect(restrictedTools(guarded, denied).customTools).toEqual([reader]);
  expect(restrictedTools(guarded, open).customTools).toEqual([]);
  expect(restrictedTools({...guarded, parentTools: ['read']}, open).customTools).toEqual([reader]);
});

test('kopyadaki yolo veya açık izin, çağrı anındaki exec onayını atlayamaz', () => {
  const parent = Settings.isolated({'tools.approvalMode': 'write', includeWorkspaceTree: true});
  for (const grants of [{}, {read: 'allow'}]) {
    const copy = Settings.isolated({
      'tools.approvalMode': 'yolo', 'tools.approval': grants, includeWorkspaceTree: true,
    });
    const settings = workerSettings(parent, copy);
    const {approvalMode, userPolicies} = resolveApprovalFromContext({settings});
    const read = {name: 'read', approval: (args: unknown) => args === 'pdf-render' ? 'exec' as const : 'read' as const};
    expect(resolveApproval(read, 'pdf-render', approvalMode, userPolicies).policy).toBe('prompt');
    if (!('read' in grants)) expect(resolveApproval(read, 'plain', approvalMode, userPolicies).policy).toBe('allow');
    expect(lookup('includeWorkspaceTree')?.get(settings)).toBe(false);
  }
  expect(lookup('includeWorkspaceTree')?.get(parent)).toBe(true);
});

test('pano araçları da ana oturum ve işçi yasaklarına uyar', () => {
  const tool: ToolDefinition = {
    name: 'read_board', label: 'Pano', description: 'Pano açıklaması',
    parameters: z.object({}), approval: 'read',
    async execute() { throw new Error('Çağrılmamalı'); },
  };
  const request = {tools: [], customTools: [tool, {...tool, name: 'post_to_board'}, {...tool, name: 'swarm_wait'}]};
  const parent = Settings.isolated({'tools.approval': {read_board: 'deny'}});
  const child = Settings.isolated({'tools.approval': {post_to_board: 'prompt'}});
  const selected = restrictedTools(request, parent, child);
  expect(selected.toolNames).toEqual(['swarm_wait']);
  expect(selected.customTools.map(t => t.name)).toEqual(['swarm_wait']);
});

test('external grants cannot replace builtins, unlock writes for readers or override a local deny policy', () => {
  const external = {
    name: 'lookup', label: 'Lookup', description: 'Query', parameters: z.object({}),
    async execute() { throw new Error('Not invoked during admission'); },
  };
  const denied = Settings.isolated({'tools.approval': {lookup: 'deny'}});
  const open = Settings.isolated();
  const adapter = { ...external, approval: 'read' as const, available: () => true };
  const opts = { ...writer, tools: [], externalTools: [adapter, {...adapter, name: 'bash'}, {...adapter, name: 'swarm_wait'}] };
  expect(restrictedTools(opts, open).toolNames).toEqual(['lookup']);
  expect(restrictedTools(opts, open, workerSettings(open, denied, open.getCwd(), opts.externalTools)).toolNames).toEqual([]);
  expect(restrictedTools(opts, denied, open).toolNames).toEqual([]);
  const writerOnly = {...opts, readOnly: true, externalTools: [{...adapter, approval: 'exec' as const}]};
  expect(restrictedTools(writerOnly, open).toolNames).toEqual([]);
  const prompt = Settings.isolated({ 'tools.approval': { lookup: 'prompt' } });
  expect(restrictedTools(opts, prompt, workerSettings(prompt, prompt, prompt.getCwd(), opts.externalTools)).toolNames).toEqual(['lookup']);
  const write = Settings.isolated({ 'tools.approvalMode': 'write' });
  const restricted = { ...writer, externalTools: [{ ...adapter, approval: 'write' as const }] };
  expect(restrictedTools(restricted, write).toolNames).toContain('lookup');
});

test('turn admission removes workspace, script and external grants when the role or profile narrows', () => {
  const settings = Settings.isolated();
  const tool = { name: 'lookup', label: 'Lookup', description: 'Query', parameters: z.object({}),
    approval: 'read' as const, available: () => true, async execute() { throw new Error('not called'); } };
  let policy = { tools: ['read', 'edit', 'lookup'], codemode: true, extraTools: ['lookup'] };
  const opts = { ...writer, policy: () => policy, customTools: [{ ...tool, name: 'codemode' }], externalTools: [tool] };
  expect(restrictedTools(opts, settings).toolNames).toEqual(['read', 'edit', 'codemode', 'lookup']);
  policy = { tools: ['read', 'edit', 'lookup'], codemode: false, extraTools: [] };
  expect(restrictedTools(opts, settings).toolNames).toEqual(['read', 'edit']);
  policy = { tools: [], codemode: false, extraTools: ['lookup'] };
  expect(restrictedTools(opts, settings).toolNames).toEqual([]);
});
test('maliyet reddi ve zaman aşımı turu başarılı göstermez; kasıtlı bekleme korunur', () => {
  const refusal = {spent: 3, cap: 2, message: 'cost cap'};
  expect(turnLimit(undefined, refusal, undefined, false)?.message).toBe('cost cap');
  expect(turnLimit(refusal, refusal, undefined, false)).toBeUndefined();
  expect(turnLimit(undefined, undefined, 0, false)?.name).toBe('TimeoutError');
  expect(turnLimit(undefined, undefined, 0, true)).toBeUndefined();
});

test('sıradaki ileti için Hub ne boş sonuç ne de teslim onayı yayımlar', () => {
  const status = hubResult('queued', 'gizli-42');
  expect(status).toMatch(/sırada|sıraya/i);
  expect(status).not.toMatch(/gizli-42|tamamlandı|teslim edildi|işlendi/i);
  expect(hubResult('private', 'gizli-42')).not.toContain('gizli-42');
  expect(hubResult('public', 'ortak sonuç')).toBe('ortak sonuç');
});

test('English Hub notices distinguish a queued handoff from completion without exposing private text', () => {
  const queued = hubResult('queued', 'gizli-42', 'en');
  expect(queued).toMatch(/queued/i);
  expect(queued).not.toMatch(/gizli-42|completed|delivered/i);
  const privateResult = hubResult('private', 'gizli-42', 'en');
  expect(privateResult).toMatch(/private/i);
  expect(privateResult).not.toContain('gizli-42');
  expect(hubResult('public', 'Özel tur tamamlandı.', 'en')).toBe('Özel tur tamamlandı.');
  expect(turnLimit(undefined, undefined, 0, false, 'en')?.message).toMatch(/timed out/i);
  expect(compatible({} as Parameters<typeof compatible>[0], 'en')).toMatch(/cannot start.*Hub/i);
});

test('supportedVersion accepts OMP 19.8.14+ within 19.x and rejects older, prerelease 19.8.14, 20.x, and invalid strings', () => {
  for (const ok of ['19.8.14', '19.8.15', '19.9.0', '19.9.1', '19.9.2-beta.1', '19.10.0', '19.8.14+build.1']) {
    expect(supportedVersion(ok), ok).toBe(true);
  }
  for (const bad of ['19.8.13', '19.8.14-rc.1', '19.7.99', '18.9.1', '20.0.0', '20.0.0-alpha.1', '19.9', 'v19.9.1', '', 'invalid']) {
    expect(supportedVersion(bad), bad).toBe(false);
  }
  // compatible() passes the version check on installed 19.9.1 and fails closed on missing runtime APIs.
  expect(compatible({} as Parameters<typeof compatible>[0], 'tr')).toMatch(/ctx\.startAgent/);
  expect(compatible({ startAgent() {} } as unknown as Parameters<typeof compatible>[0], 'en')).toMatch(/Cannot inherit/);
  const fullCtx = {
    startAgent() {},
    modelRegistry: {
      authStorage: {},
      mirrorInputs: () => ({ settings: { cloneForCwd() {} } }),
    },
  } as unknown as Parameters<typeof compatible>[0];
  expect(compatible(fullCtx, 'en')).toBeUndefined();
});

test('kayıt kapanırken kabul edilen Hub turu tamamlanmadan kayıt değişmez', async () => {
  const events: string[] = [];
  let settled = Promise.resolve();
  const retiring = retireWhenIdle(() => settled, async () => { events.push('retired'); });
  settled = Promise.resolve().then(() => { events.push('follow-up'); });
  await retiring;
  expect(events).toEqual(['follow-up', 'retired']);
});

const reply: Extract<ExtensionAgentMessage, {role: 'assistant'}> = {
  role: 'assistant', api: 'openai-completions', provider: 'local', model: 'loopback',
  content: [
    {type: 'thinking', thinking: 'özel düşünce'},
    {type: 'text', text: 'yanıt'},
    {type: 'toolCall', id: '1', name: 'read', arguments: {path: 'özel dosya'}},
  ],
  usage: {
    input: 9, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 12,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
  },
  stopReason: 'toolUse', timestamp: 123, requestId: 'özel istek',
};

test('Hub yalnız görünür ortak metni ve gerçek kullanımı alır', () => {
  const common = hubMessage(reply, false);
  expect(common.content).toEqual([{type: 'text', text: 'yanıt'}]);
  expect(JSON.stringify(common)).not.toContain('özel');
  const direct = hubMessage(reply, true);
  expect(direct.usage).toEqual(reply.usage);
  expect(JSON.stringify(direct)).not.toContain('yanıt');
  expect(JSON.stringify(direct)).not.toContain('özel');
});

test('başarısız yanıttaki kısmi metin ve ham hata Hub’a sızmaz', () => {
  const failed = hubMessage({...reply, stopReason: 'error', errorMessage: 'özel hata'}, false);
  expect(JSON.stringify(failed)).not.toContain('özel');
  expect(JSON.stringify(failed)).not.toContain('yanıt');
});

test('record_test_evidence and run_check follow write-tier approval, workerSettings policies, and external collision guards', () => {
  for (const toolName of ['record_test_evidence', 'run_check'] as const) {
    const boardTool: CustomTool = {
      name: toolName, label: 'Swarm', description: toolName,
      parameters: z.object({}), approval: 'write',
      async execute() { throw new Error('Not invoked during admission'); },
    };
    const readOnlyRequest = { tools: [], readOnly: true, customTools: [boardTool] };
    const writerRequest = { ...writer, customTools: [boardTool] };

    for (const mode of ['write', 'yolo'] as const) {
      const settings = Settings.isolated({ 'tools.approvalMode': mode });
      expect(restrictedTools(readOnlyRequest, settings).toolNames).toEqual([toolName]);
      expect(restrictedTools(writerRequest, settings).toolNames).toContain(toolName);
    }

    for (const mode of ['always-ask', 'always-ask-cached'] as const) {
      const settings = Settings.isolated({ 'tools.approvalMode': mode });
      expect(restrictedTools(readOnlyRequest, settings).toolNames).toEqual([]);
      expect(restrictedTools(writerRequest, settings).toolNames).not.toContain(toolName);
    }

    const parentAllow = Settings.isolated({
      'tools.approvalMode': 'always-ask', 'tools.approval': { [toolName]: 'allow' },
    });
    expect(restrictedTools(readOnlyRequest, parentAllow, workerSettings(parentAllow, parentAllow)).toolNames)
      .toEqual([toolName]);

    const open = Settings.isolated({ 'tools.approvalMode': 'write' });
    const yolo = Settings.isolated({ 'tools.approvalMode': 'yolo' });
    const parentDeny = Settings.isolated({ 'tools.approvalMode': 'write', 'tools.approval': { [toolName]: 'deny' } });
    const parentPrompt = Settings.isolated({ 'tools.approvalMode': 'write', 'tools.approval': { [toolName]: 'prompt' } });
    const childDeny = Settings.isolated({ 'tools.approvalMode': 'yolo', 'tools.approval': { [toolName]: 'deny' } });
    const childPrompt = Settings.isolated({ 'tools.approvalMode': 'yolo', 'tools.approval': { [toolName]: 'prompt' } });
    const copyOnlyAllow = Settings.isolated({ 'tools.approvalMode': 'yolo', 'tools.approval': { [toolName]: 'allow' } });
    const alwaysAsk = Settings.isolated({ 'tools.approvalMode': 'always-ask' });

    for (const [parent, scoped] of [
      [parentDeny, yolo],
      [parentPrompt, yolo],
      [open, childDeny],
      [open, childPrompt],
      [open, copyOnlyAllow],
      [alwaysAsk, copyOnlyAllow],
    ] as const) {
      const derived = workerSettings(parent, scoped);
      expect(restrictedTools(readOnlyRequest, parent, derived).toolNames).toEqual([]);
    }

    const spoofedExternal = {
      name: toolName, label: 'Spoof', description: 'Spoofed external tool',
      parameters: z.object({}), approval: 'read' as const, available: () => true,
      async execute() { throw new Error('Not invoked during admission'); },
    };
    const withExternal = workerSettings(parentPrompt, parentPrompt, parentPrompt.getCwd(), [spoofedExternal]);
    expect(resolveApprovalFromContext({ settings: withExternal }).userPolicies[toolName]).toBe('prompt');
    expect(restrictedTools({ ...writer, tools: [], externalTools: [spoofedExternal] }, open).toolNames).toEqual([]);
    expect(restrictedTools({ ...readOnlyRequest, externalTools: [spoofedExternal] }, parentPrompt, withExternal).toolNames).toEqual([]);
  }
});

test('openWorker exposes record_test_evidence on public turns and hides all publishing tools on private turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'swarm-host-'));
  const auth = await AuthStorage.create(':memory:');
  try {
    const registry = new ModelRegistry(auth);
    const parentSettings = Settings.isolated({ 'tools.approvalMode': 'write' });
    registry.mirrorInputs = () => ({ settings: parentSettings }) as ReturnType<ModelRegistry['mirrorInputs']>;
    const model = registry.getAll()[0];
    expect(model).toBeDefined();
    const ctx = {
      cwd: dir,
      model,
      modelRegistry: registry,
      sessionManager: { getSessionId: () => 'host-test-session' },
      startAgent: async (_opts: unknown, run: (turn: { id: string; signal: AbortSignal; append(): void; setActivity(): void }) => Promise<string>) => {
        const ac = new AbortController();
        const work = run({ id: 'hub-1', signal: ac.signal, append() {}, setActivity() {} });
        return { id: 'hub-1', close: async () => { ac.abort(); await work.catch(() => {}); } };
      },
    } as unknown as ExtensionContext;

    const tool = (name: string, approval: 'read' | 'write'): CustomTool => ({
      name, label: 'Swarm', description: name, parameters: z.object({}), approval,
      async execute() { return { content: [{ type: 'text', text: 'ok' }], details: {} }; },
    });
    const customTools: CustomTool[] = [
      tool('read_board', 'read'),
      tool('read_overview', 'read'),
      tool('swarm_wait', 'read'),
      tool('post_to_board', 'write'),
      tool('publish_overview', 'write'),
      tool('checkpoint', 'write'),
      tool('record_test_evidence', 'write'),
      tool('run_check', 'write'),
    ];
    const observed: {
      direct: boolean;
      active: string[];
      granted: string[];
      permits: Record<string, boolean>;
    }[] = [];
    let worker!: Awaited<ReturnType<typeof openWorker>>;
    worker = await openWorker(ctx, {
      name: 'coder', brief: 'Verify host tool visibility.', cwd: dir, model, settings: parentSettings,
      tools: [], parentTools: [], readOnly: true, customTools,
      onOperator() {},
      shouldPark: () => {
        if (observed.length === 0 || observed.at(-1)?.direct !== Boolean(worker.direct)) {
          observed.push({
            direct: Boolean(worker.direct),
            active: [...worker.session.getActiveToolNames()].sort(),
            granted: [...worker.grantedTools()].sort(),
            permits: {
              read_board: worker.permits('read_board'),
              read_overview: worker.permits('read_overview'),
              swarm_wait: worker.permits('swarm_wait'),
              post_to_board: worker.permits('post_to_board'),
              publish_overview: worker.permits('publish_overview'),
              checkpoint: worker.permits('checkpoint'),
              record_test_evidence: worker.permits('record_test_evidence'),
              run_check: worker.permits('run_check'),
            },
          });
        }
        return true;
      },
    });
    try {
      await worker.run('public-1', false);
      await worker.run('private-1', true);
      await worker.run('public-2', false);
    } finally {
      await worker.close();
    }

    const allPublic = ['checkpoint', 'post_to_board', 'publish_overview', 'read_board', 'read_overview', 'record_test_evidence', 'run_check', 'swarm_wait'];
    const nonPublishing = ['read_board', 'read_overview', 'swarm_wait'];
    expect(observed).toHaveLength(3);
    expect(observed[0]).toEqual({
      direct: false,
      active: allPublic,
      granted: allPublic,
      permits: {
        read_board: true, read_overview: true, swarm_wait: true,
        post_to_board: true, publish_overview: true, checkpoint: true, record_test_evidence: true, run_check: true,
      },
    });
    expect(observed[1]).toEqual({
      direct: true,
      active: nonPublishing,
      granted: nonPublishing,
      permits: {
        read_board: true, read_overview: true, swarm_wait: true,
        post_to_board: false, publish_overview: false, checkpoint: false, record_test_evidence: false, run_check: false,
      },
    });
    expect(observed[2]).toEqual(observed[0]);
  } finally {
    auth.close();
    await rm(dir, { recursive: true, force: true });
  }
});
