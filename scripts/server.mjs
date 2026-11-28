import { createInterface } from 'node:readline';
import { capabilities } from './doctor.mjs';

const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const tools = {
  capabilities: {
    description: 'Check executable paths, parameter availability, and verification status without running a model.',
    inputSchema: { type: 'object', additionalProperties: false },
    run: capabilities,
  },
};

function dispatch(method, params = {}) {
  if (method === 'initialize') {
    return {
      protocolVersion: supportedVersions.includes(params.protocolVersion) ? params.protocolVersion : supportedVersions[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'agy-orchestrator', version: '0.1.0' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') {
    return { tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) };
  }
  if (method === 'tools/call' && Object.hasOwn(tools, params.name)) {
    try {
      const data = tools[params.name].run(params.arguments ?? {});
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
    } catch (error) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  }
  throw Object.assign(new Error('Method or tool unavailable'), { code: -32601 });
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    send({ id: request?.id ?? null, error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  if (!Object.hasOwn(request, 'id')) return;
  try {
    send({ id: request.id, result: dispatch(request.method, request.params) });
  } catch (error) {
    send({ id: request.id, error: { code: error.code ?? -32603, message: error.message } });
  }
});
