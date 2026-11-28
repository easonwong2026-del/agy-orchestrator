import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = name => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));

test('review is gated, idempotent, cancellable, and keeps bounded evidence across reconnects', { timeout: 15000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-orchestrator-')));
  const project = join(directory, 'project');
  const codex = join(directory, 'fake-codex');
  mkdirSync(project);
  assert.equal(spawnSync('git', ['init', project]).status, 0);
  writeFileSync(join(project, 'fixture.txt'), 'committed\n');
  assert.equal(spawnSync('git', ['-C', project, 'add', 'fixture.txt']).status, 0);
  const commit = spawnSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture']);
  assert.equal(commit.status, 0, commit.stderr?.toString());
  writeFileSync(join(project, 'fixture.txt'), 'working\n');
  writeFileSync(codex, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) return console.log('codex-cli test');
if (args.includes('--help')) return console.log('--cd --sandbox --config --disable --json SESSION_ID');
if (!args.includes('read-only') || !args.includes('approval_policy="never"') || args.at(-1) !== '-') process.exit(3);
if (args[args.indexOf('-C') + 1] !== process.cwd()) process.exit(4);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', text => { prompt += text; });
process.stdin.on('end', () => {
  if (prompt.includes('cancel this')) return setTimeout(() => {}, 30000);
  console.error('fake stderr');
  const send = message => console.log(JSON.stringify(message));
  send({ type: 'thread.started', thread_id: 'b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea' });
  const summary = prompt.includes('review isolated snapshot') ? require('node:fs').readFileSync('fixture.txt', 'utf8').trim()
    : 'Findings. api_key: sk-abcdefghijklmnop';
  send({ type: 'item.completed', item: { type: 'agent_message', text: summary } });
  if (!prompt.includes('missing terminal')) send({ type: 'turn.completed' });
});
`, { mode: 0o700 });
  const env = { ...process.env, AGY_ORCHESTRATOR_DATA_DIR: join(directory, 'data'), AGY_CODEX_PATH: codex };
  delete env.PLUGIN_DATA;
  delete env.AGY_CODEX_REVIEW_VERIFIED;
  const servers = [];
  function connect() {
    const child = spawn(process.execPath, [script('server')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    servers.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    return {
      child,
      async call(name, args) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: {
          name, arguments: { project, ...args },
        } }) + '\n');
        const response = JSON.parse((await lines.next()).value);
        assert.equal(response.id, id);
        return response.result.structuredContent ?? response.result;
      },
    };
  }
  async function waitFor(connection, taskId, state) {
    let result;
    for (let attempt = 0; attempt < 100; attempt++) {
      result = await connection.call('get_task', { taskId });
      if (result.state === state) return result;
      await delay(25);
    }
    assert.equal(result.state, state);
  }

  try {
    const connection = connect();
    const request = { requestId: 'request-01', goal: 'review packaging' };
    assert.equal((await connection.call('start_task', request)).isError, true);
    assert.equal(spawnSync(process.execPath, [script('configure'), 'enable', project], { env }).status, 0);
    assert.equal((await connection.call('start_task', request)).isError, true);
    assert.equal(spawnSync(process.execPath, [script('configure'), 'confirm-review', project, codex], { env }).status, 0);
    assert.equal((await connection.call('get_settings')).enabled, true);
    const first = await connection.call('start_task', request);
    assert.equal(first.state, 'preparing');
    assert.equal((await connection.call('start_task', request)).taskId, first.taskId);
    assert.equal((await connection.call('start_task', { ...request, goal: 'different goal' })).isError, true);
    assert.equal((await connection.call('start_task', { ...request, workspace: 'candidate' })).isError, true);
    const result = await waitFor(connection, first.taskId, 'awaiting_review');
    assert.equal(result.outcome, 'pending_host_review');
    assert.equal(result.verification, 'unverified');
    assert.equal(result.evidence.executorSummary, 'Findings. api_key: [REDACTED]');
    assert(result.evidence.stderrBytes > 0);
    assert.equal(result.runDirectory, project);

    const isolated = await connection.call('start_task', { requestId: 'request-05', goal: 'review isolated snapshot', workspace: 'candidate' });
    const snapshot = await waitFor(connection, isolated.taskId, 'awaiting_review');
    assert.match(snapshot.baselineHead, /^[a-f0-9]{40}$/);
    assert.notEqual(snapshot.runDirectory, project);
    assert.equal(snapshot.evidence.executorSummary, 'working');

    writeFileSync(join(project, '.env'), 'fixture=secret');
    const excluded = await connection.call('start_task', { requestId: 'request-06', goal: 'excluded snapshot', workspace: 'candidate' });
    const blocked = await waitFor(connection, excluded.taskId, 'blocked');
    assert.equal(blocked.runDirectory, null);
    assert.equal(blocked.evidence.stage, 'prepare_candidate');
    rmSync(join(project, '.env'));

    const invalid = await connection.call('start_task', { requestId: 'request-02', goal: 'missing terminal' });
    assert.equal((await waitFor(connection, invalid.taskId, 'blocked')).evidence.exitCode, 0);

    const pending = await connection.call('start_task', { requestId: 'request-03', goal: 'cancel this' });
    await waitFor(connection, pending.taskId, 'running');
    assert.equal((await connection.call('cancel_task', { taskId: pending.taskId })).state, 'stopping');
    await waitFor(connection, pending.taskId, 'cancelled');
    const disconnected = await connection.call('start_task', { requestId: 'request-04', goal: 'cancel this on disconnect' });
    await waitFor(connection, disconnected.taskId, 'running');
    const exit = once(connection.child, 'exit');
    connection.child.stdin.end();
    await exit;
    const reopened = connect();
    assert.equal((await reopened.call('get_task', { taskId: disconnected.taskId })).state, 'cancelled');
    assert.equal((await reopened.call('get_result', { taskId: first.taskId })).state, 'awaiting_review');
    assert.equal((await reopened.call('start_task', request)).taskId, first.taskId);
    assert.equal((await reopened.call('get_result', { taskId: isolated.taskId })).runDirectory, snapshot.runDirectory);
  } finally {
    await Promise.all(servers.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, 'exit');
      child.stdin.end();
      await exit;
    }));
    rmSync(directory, { force: true, recursive: true });
  }
});
