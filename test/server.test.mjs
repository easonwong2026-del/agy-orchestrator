import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

test('MCP stdio lists tools and returns capabilities without mixing in CLI output', () => {
  const { version } = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'capabilities', arguments: {} } },
    { id: 4, method: 'resources/list' },
    { id: 5, method: 'resources/read', params: { uri: `ui://agy-orchestrator/${version}/terminal.html` } },
  ];
  const server = fileURLToPath(new URL('../scripts/server.mjs', import.meta.url));
  const input = requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n';
  const processResult = spawnSync(process.execPath, [server], { input, encoding: 'utf8', timeout: 10000 });
  assert.equal(processResult.status, 0, processResult.stderr);
  const responses = new Map(processResult.stdout.trim().split('\n').map(line => JSON.parse(line)).map(reply => [reply.id, reply]));
  const [init, list, doctor, resource] = [1, 2, 3, 4].map(id => responses.get(id));
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert(list.result.tools.some(tool => tool.name === 'capabilities'));
  const entries = list.result.tools.filter(tool => tool._meta?.['com.google.antigravity/ui']);
  assert.deepEqual(entries.map(tool => tool.name), ['open_terminal']);
  const terminal = list.result.tools.find(tool => tool.name === 'open_terminal');
  const terminalResource = responses.get(5).result.contents[0];
  assert.deepEqual(resource.result.resources.map(item => item.uri), [terminalResource.uri]);
  assert.equal(terminal._meta.ui.resourceUri, terminalResource.uri);
  assert.equal(terminalResource.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(list.result.tools.find(tool => tool.name === 'terminal_io')._meta.ui.visibility, ['app']);
  const resultSchema = list.result.tools.find(tool => tool.name === 'get_result').inputSchema.properties;
  assert.deepEqual(Object.keys(resultSchema), ['project', 'taskId', 'diff', 'cursor', 'limit', 'changesCursor', 'version']);
  assert.equal(resultSchema.version.type, 'string');
  assert.equal(resultSchema.changesCursor.type, 'number');
  const scripts = [...terminalResource.text.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 3);
  assert.match(scripts[0][1], /xterm/);
  for (const [, code] of scripts) assert.doesNotThrow(() => new Script(code));
  assert.equal(doctor.id, 3);
  assert.equal(doctor.result.structuredContent.codex.policy, 'behavior_unverified');
});
