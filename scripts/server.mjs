import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { capabilities } from './doctor.mjs';
import { closeWorkers, taskTools } from './tasks.mjs';

const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url)));
const tools = {
  ...taskTools,
  capabilities: {
    description: 'Check executable paths, parameter availability, and verification status without running a model.',
    inputSchema: { type: 'object', additionalProperties: false },
    run: capabilities,
  },
};

async function dispatch(method, params = {}) {
  if (method === 'initialize') {
    return {
      protocolVersion: supportedVersions.includes(params.protocolVersion) ? params.protocolVersion : supportedVersions[0],
      capabilities: { tools: {} },
      serverInfo: { name: manifest.name, version: manifest.version },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') {
    return { tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) };
  }
  if (method === 'tools/call' && Object.hasOwn(tools, params.name)) {
    try {
      const { inputSchema, run } = tools[params.name];
      const args = params.arguments ?? {};
      const props = inputSchema.properties ?? {};
      if (typeof args !== 'object' || Array.isArray(args)
          || Object.keys(args).some(key => !Object.hasOwn(props, key)
            || (Array.isArray(args[key]) ? 'array' : typeof args[key]) !== props[key].type)
          || inputSchema.required?.some(key => !Object.hasOwn(args, key))) {
        throw new Error('工具参数与输入定义不符。');
      }
      const data = await run(args);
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

const connection = createInterface({ input: process.stdin, crlfDelay: Infinity });
connection.on('close', closeWorkers);
connection.on('line', async line => {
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
    send({ id: request.id, result: await dispatch(request.method, request.params) });
  } catch (error) {
    send({ id: request.id, error: { code: error.code ?? -32603, message: error.message } });
  }
});
