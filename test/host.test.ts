import { expect, test } from 'bun:test';
import { Settings, z, type ExtensionAgentMessage, type ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { allowed, hubMessage, restrictedTools } from '../src/host.ts';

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
