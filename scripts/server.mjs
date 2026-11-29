import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { capabilities } from './doctor.mjs';
import { closeWorkers, dashboard, taskTools } from './tasks.mjs';
import { closeTerminals, terminalTools } from './terminal.mjs';

const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url)));
const panel = { uri: `ui://agy-orchestrator/${manifest.version}/tasks.html`, name: '项目任务', mimeType: 'text/html;profile=mcp-app' };
const terminal = { ...panel, uri: `ui://agy-orchestrator/${manifest.version}/terminal.html`, name: 'CLI 终端' };
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const resources = new Map([
  [panel.uri, { descriptor: panel, html: () => read('../ui/tasks.html') }],
  [terminal.uri, { descriptor: terminal, html: () => read('../ui/terminal.html')
    .replace('/* xterm.css */', () => read('../node_modules/@xterm/xterm/css/xterm.css'))
    .replace('/* xterm.js */', () => read('../node_modules/@xterm/xterm/lib/xterm.js').replaceAll('</script', '<\\/script'))
    .replace('/* addon-fit.js */', () => read('../node_modules/@xterm/addon-fit/lib/addon-fit.js').replaceAll('</script', '<\\/script')) }],
]);
const tools = {
  ...taskTools,
  ...terminalTools,
  open_terminal: {
    description: 'Show the CLI terminal panel. A person chooses which local CLI to start in the panel.',
    inputSchema: { type: 'object', additionalProperties: false },
    _meta: { ui: { resourceUri: terminal.uri }, 'com.google.antigravity/ui': {
      entrypoints: [{ type: 'aux_pane', title: 'CLI 终端' }, { type: 'global', title: 'CLI 终端' }],
    } },
    run: () => ({ message: '在 CLI 终端面板选择工作树和 CLI。' }),
  },
  open_dashboard: {
    description: 'Open the Antigravity task panel for the current project. The tool also returns a text summary.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' } }, additionalProperties: false },
    _meta: { ui: { resourceUri: panel.uri }, 'com.google.antigravity/ui': {
      entrypoints: [{ type: 'aux_pane', title: 'AGY 任务' }, { type: 'global', title: 'AGY 任务' }],
    } },
    run: args => args.project ? dashboard(args) : { message: '在任务面板选择工作树，或在对话中使用 list_tasks 指定项目。' },
  },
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
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: manifest.name, version: manifest.version },
    };
  }
  if (method === 'ping') return {};
  if (method === 'resources/list') return { resources: [...resources.values()].map(resource => resource.descriptor) };
  if (method === 'resources/read' && resources.has(params.uri)) {
    const { descriptor, html } = resources.get(params.uri);
    return { contents: [{ uri: descriptor.uri, mimeType: descriptor.mimeType, text: html(),
      _meta: { ui: { csp: {}, prefersBorder: false } } }] };
  }
  if (method === 'tools/list') {
    return { tools: Object.entries(tools).map(([name, { run, privateResult, ...schema }]) => ({ name, ...schema })) };
  }
  if (method === 'tools/call' && Object.hasOwn(tools, params.name)) {
    try {
      const { inputSchema, run, privateResult } = tools[params.name];
      const args = params.arguments ?? {};
      const props = inputSchema.properties ?? {};
      if (typeof args !== 'object' || Array.isArray(args)
          || Object.keys(args).some(key => !Object.hasOwn(props, key)
            || (Array.isArray(args[key]) ? 'array' : typeof args[key]) !== props[key].type)
          || inputSchema.required?.some(key => !Object.hasOwn(args, key))) {
        throw new Error('工具参数与输入定义不符。');
      }
      const data = await run(args);
      if (privateResult) return { content: [], _meta: { terminal: data } };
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
connection.on('close', () => { closeTerminals(); closeWorkers(); });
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
