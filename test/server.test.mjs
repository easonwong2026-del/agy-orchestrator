import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('MCP stdio lists tools and returns capabilities without mixing in CLI output', () => {
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'capabilities', arguments: {} } },
  ];
  const server = fileURLToPath(new URL('../scripts/server.mjs', import.meta.url));
  const input = requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n';
  const processResult = spawnSync(process.execPath, [server], { input, encoding: 'utf8', timeout: 10000 });
  assert.equal(processResult.status, 0, processResult.stderr);
  const [init, list, doctor] = processResult.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert(list.result.tools.some(tool => tool.name === 'capabilities'));
  assert.equal(doctor.id, 3);
  assert.equal(doctor.result.structuredContent.codex.policy, 'behavior_unverified');
});
