import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { capabilities } from './doctor.mjs';
import { backendInput } from './execution-plan.mjs';
import { closeWorkers, dashboard, reconcileOnStart, taskTools } from './tasks.mjs';
import { closeTerminals, openTerminal, terminalTools } from './terminal.mjs';

const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url)));
const terminal = { uri: `ui://agy-orchestrator/${manifest.version}/terminal.html`, name: 'CLI 终端', mimeType: 'text/html;profile=mcp-app' };
let reconciled = false;
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const terminalHtml = () => read('../ui/terminal.html')
  .replace('/* xterm.css */', () => read('../node_modules/@xterm/xterm/css/xterm.css'))
  .replace('/* xterm.js */', () => read('../node_modules/@xterm/xterm/lib/xterm.js').replaceAll('</script', '<\\/script'))
  .replace('/* addon-fit.js */', () => read('../node_modules/@xterm/addon-fit/lib/addon-fit.js').replaceAll('</script', '<\\/script'));
const tools = {
  ...taskTools,
  ...terminalTools,
  open_terminal: {
    description: 'Open or attach the visible native CLI terminal for explicit human use. Normal engineering work must use '
      + 'start_task; do not route it here. For a one-off explicit terminal dispatch include the active worktree path, goal, '
      + 'stable requestId, and CLI only if the user explicitly chose it.',
    inputSchema: { type: 'object', properties: {
      project: { type: 'string' }, cli: backendInput,
      goal: { type: 'string' }, requestId: { type: 'string' },
    }, additionalProperties: false },
    _meta: { ui: { resourceUri: terminal.uri }, 'com.google.antigravity/ui': {
      entrypoints: [{ type: 'aux_pane', title: 'CLI 终端' }, { type: 'global', title: 'CLI 终端' }],
    } },
    run: openTerminal,
  },
  open_dashboard: {
    description: 'Read the previous isolated task history. Current work is on start_task and the managed task tools.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' } }, additionalProperties: false },
    run: dashboard,
  },
  capabilities: {
    description: 'Check executable paths, parameter availability, and verification status without running a model.',
    inputSchema: { type: 'object', additionalProperties: false },
    run: capabilities,
  },
};

async function dispatch(method, params = {}) {
  if (method === 'initialize') {
    if (!reconciled) {
      reconciled = true;
      reconcileOnStart();
    }
    return {
      protocolVersion: supportedVersions.includes(params.protocolVersion) ? params.protocolVersion : supportedVersions[0],
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: manifest.name, version: manifest.version },
    };
  }
  if (method === 'ping') return {};
  if (method === 'resources/list') return { resources: [terminal] };
  if (method === 'resources/read' && params.uri === terminal.uri) {
    return { contents: [{ uri: terminal.uri, mimeType: terminal.mimeType, text: terminalHtml(),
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
            || (Array.isArray(args[key]) ? 'array' : typeof args[key]) !== props[key].type
            || (props[key].enum && !props[key].enum.includes(args[key])))
          || inputSchema.required?.some(key => !Object.hasOwn(args, key))) {
        throw new Error('工具参数与输入定义不符。');
      }
      const data = await run(args);
      if (privateResult) return { content: [], _meta: { terminal: data } };
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
    } catch (error) {
      if (process.env.AGY_DEBUG) console.error(error.stack);
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  }
  throw Object.assign(new Error('Method or tool unavailable'), { code: -32601 });
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

const connection = createInterface({ input: process.stdin, crlfDelay: Infinity });
connection.on('close', () => {
  closeWorkers();
  void closeTerminals().catch(error => console.error(`终端关闭对账失败：${error.message}`));
});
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
