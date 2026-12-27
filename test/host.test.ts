import { expect, test } from 'bun:test';
import { Settings, z, type ExtensionAgentMessage, type ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { resolveApproval, resolveApprovalFromContext } from '@oh-my-pi/pi-coding-agent/tools/approval';
import { allowed, compatible, hubMessage, hubResult, restrictedTools, retireWhenIdle, turnLimit, workerSettings } from '../src/host.ts';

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
