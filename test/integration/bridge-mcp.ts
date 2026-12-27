import { createInterface } from 'node:readline';

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'library', version: '1' } };
  } else if (method === 'tools/list') {
    result = { tools: [{
      name: 'lookup', description: 'Look up a color', annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { color: { type: 'string' } }, required: ['color'] },
    }] };
  } else if (method === 'tools/call' && params.name === 'lookup') {
    result = { content: [{ type: 'text', text: `library:${params.arguments.color}` }] };
  } else {
    result = {};
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}
