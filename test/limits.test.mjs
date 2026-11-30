import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acquireControl, inspectControl, releaseControl } from '../scripts/control.mjs';
import { openState } from '../scripts/state.mjs';

const script = name => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));

function fakeCodex() {
  return String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
const fs = require('node:fs');
const path = require('node:path');
if (process.env.AGY_TEST_MARKER) fs.appendFileSync(process.env.AGY_TEST_MARKER, JSON.stringify(args) + '\n');
if (args.includes('--version')) return console.log('codex-cli 9.9.9');
if (args.includes('--help')) {
  if (args[0] === 'resume') return console.log('codex resume [SESSION_ID] [PROMPT]');
  if (args[0] === 'exec' && args[1] === 'resume') return console.log('--json SESSION_ID');
  return console.log('--cd --sandbox --config --disable --json');
}
if (args[0] === 'resume') {
  console.log('RESUME_ARGS ' + JSON.stringify(args));
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', text => { if (text.includes('\u0004')) process.exit(0); });
  return;
}
const fix = args.includes('default_permissions="agy-orchestrator-candidate"');
if (args[0] === 'sandbox') {
  const command = args.slice(args.indexOf('--') + 1);
  if (command[0] === '/usr/bin/env') {
    const child = require('node:child_process').spawn(command[0], command.slice(1), { stdio: 'inherit' });
    child.on('exit', code => { process.exitCode = code ?? 1; });
    return;
  }
  if (path.dirname(args.at(-1)) !== process.cwd()) {
    console.error('touch: Operation not permitted');
    process.exit(1);
  }
  fs.writeFileSync(args.at(-1), '');
  process.exit(0);
}
if ((!fix && !args.includes('read-only')) || !args.includes('approval_policy="never"') || args.at(-1) !== '-') process.exit(3);
if (fix && !args.some(arg => arg.startsWith('permissions.agy-orchestrator-candidate=') && arg.includes('network={enabled=false}'))) process.exit(5);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', text => { prompt += text; });
process.stdin.on('end', () => {
  const send = message => console.log(JSON.stringify(message));
  const target = args.includes('resume') && args[args.indexOf('--json') + 1];
  const session = target || 'b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea';
  send({ type: 'thread.started', thread_id: session });
  if (prompt.includes('hold')) return setTimeout(() => {}, 30000);
  if (fix) fs.writeFileSync('fixture.txt', 'fixed\n');
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'fixture summary' } });
  send({ type: 'turn.completed' });
});
`;
}

function setup(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-limits-')));
  const project = join(directory, 'project');
  const codex = join(directory, 'fake-codex');
  const marker = join(directory, 'launch-marker');
  mkdirSync(project);
  assert.equal(spawnSync('git', ['init', project]).status, 0);
  writeFileSync(join(project, 'fixture.txt'), 'committed\n');
  assert.equal(spawnSync('git', ['-C', project, 'add', '.']).status, 0);
  const commit = spawnSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture']);
  assert.equal(commit.status, 0, commit.stderr?.toString());
  writeFileSync(codex, fakeCodex(), { mode: 0o700 });
  const data = join(directory, 'data');
  const env = { ...process.env, AGY_ORCHESTRATOR_DATA_DIR: data, AGY_CODEX_PATH: codex };
  delete env.PLUGIN_DATA;
  const configure = (...args) => {
    const result = spawnSync(process.execPath, [script('configure'), ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  configure('enable', project);
  configure('confirm-review', project, codex);
  configure('confirm-fix', project, codex);
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  process.env.AGY_ORCHESTRATOR_DATA_DIR = data;
  const db = openState();
  const originalMarker = process.env.AGY_TEST_MARKER;
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    else process.env.AGY_ORCHESTRATOR_DATA_DIR = previous;
    if (originalMarker === undefined) delete process.env.AGY_TEST_MARKER;
    else process.env.AGY_TEST_MARKER = originalMarker;
    rmSync(directory, { force: true, recursive: true });
  });
  return { directory, project, codex, marker, data, env, db, configure };
}

function connect(env, project, servers) {
  const child = spawn(process.execPath, [script('server')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  servers.push(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const request = (name, args) => JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: {
    name, arguments: { project, ...args },
  } });
  return {
    child,
    async initialize() {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'initialize',
        params: { protocolVersion: '2025-11-25' } }) + '\n');
      const response = JSON.parse((await lines.next()).value);
      assert.equal(response.id, id);
      assert.equal(response.result.protocolVersion, '2025-11-25');
    },
    async call(name, args = {}) {
      child.stdin.write(request(name, args) + '\n');
      const response = JSON.parse((await lines.next()).value);
      assert.equal(response.id, id);
      return response.result.structuredContent ?? response.result;
    },
  };
}

async function waitFor(connection, taskId, predicate, selected = undefined, attempts = 240) {
  let result;
  for (let attempt = 0; attempt < attempts; attempt++) {
    result = await connection.call('get_task', { ...(selected ? { project: selected } : {}), taskId });
    if (predicate(result)) return result;
    await delay(25);
  }
  assert.fail(`task did not reach expected state: ${JSON.stringify(result)}`);
}

async function closeServers(servers) {
  await Promise.all(servers.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.stdin.end();
    await exit;
  }));
}

test('C budgets enforce two concurrent runs, run deadlines, workflow and launch caps and suppress late launches',
  { timeout: 90000 }, async t => {
  const { directory, project, codex, marker, env, db, configure } = setup(t);
  const servers = [];
  try {
    const connection = connect(env, project, servers);
    await connection.initialize();
    const makeProject = name => {
      const path = join(directory, name);
      mkdirSync(path);
      assert.equal(spawnSync('git', ['init', path]).status, 0);
      writeFileSync(join(path, 'fixture.txt'), 'committed\n');
      assert.equal(spawnSync('git', ['-C', path, 'add', '.']).status, 0);
      const made = spawnSync('git', ['-C', path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture']);
      assert.equal(made.status, 0, made.stderr?.toString());
      configure('enable', path);
      configure('confirm-review', path, codex);
      configure('confirm-fix', path, codex);
      return path;
    };
    const secondProject = makeProject('project-b');
    const thirdProject = makeProject('project-c');
    const first = await connection.call('start_task', { requestId: 'limit-hold-01', goal: 'hold the first slot' });
    const second = await connection.call('start_task', { project: secondProject,
      requestId: 'limit-hold-02', goal: 'hold the second slot' });
    await waitFor(connection, first.taskId, task => task.state === 'running' && task.sessionId);
    await waitFor(connection, second.taskId, task => task.state === 'running' && task.sessionId, secondProject);
    const third = await connection.call('start_task', { project: thirdProject,
      requestId: 'limit-hold-03', goal: 'third slot must fail' });
    assert.equal(third.isError, true);
    assert.match(third.content[0].text, /两个并发任务/);
    assert.equal((await connection.call('cancel_task', { taskId: first.taskId })).stopRequested, true);
    assert.equal((await connection.call('cancel_task', { project: secondProject, taskId: second.taskId })).stopRequested, true);
    await waitFor(connection, first.taskId, task => task.state === 'cancelled');
    await waitFor(connection, second.taskId, task => task.state === 'cancelled', secondProject);

    const timed = await connection.call('start_task', { requestId: 'limit-timeout-01', goal: 'hold until deadline' });
    await waitFor(connection, timed.taskId, task => task.state === 'running' && task.sessionId);
    db.prepare('UPDATE tasks SET deadline = ? WHERE id = ?').run(Date.now() + 150, timed.taskId);
    const expired = await waitFor(connection, timed.taskId, task => task.state === 'timed_out');
    assert.equal(expired.evidence.stopReason, 'timed_out');
    assert.equal(expired.control, null);

    const review = await connection.call('start_task', { requestId: 'limit-review-01', workspace: 'candidate', goal: 'review candidate' });
    await waitFor(connection, review.taskId, task => task.state === 'awaiting_review');
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(review.taskId);
    assert(row.deadline - row.created_at <= 20 * 60 * 1000 + 2000);
    assert(row.deadline - row.created_at >= 19 * 60 * 1000);
    assert(row.workflow_deadline - row.created_at <= 60 * 60 * 1000 + 2000);
    assert(row.workflow_deadline - row.created_at >= 59 * 60 * 1000);

    const fixOne = await connection.call('resume_task', { taskId: review.taskId, requestId: 'limit-fix-01', mode: 'fix', goal: 'fix one file' });
    await waitFor(connection, fixOne.taskId, task => task.state === 'awaiting_review');
    const fixTwo = await connection.call('resume_task', { taskId: fixOne.taskId, requestId: 'limit-fix-02', mode: 'fix', goal: 'fix one file' });
    await waitFor(connection, fixTwo.taskId, task => task.state === 'awaiting_review');
    const fixThree = await connection.call('resume_task', { taskId: fixTwo.taskId, requestId: 'limit-fix-03', mode: 'fix', goal: 'fix one file' });
    assert.equal(fixThree.isError, true);
    assert.match(fixThree.content[0].text, /两轮自动返修上限/);
    const launches = db.prepare('SELECT COUNT(*) AS count FROM workflow_launches WHERE workflow_id = ?').get(review.workflowId).count;
    assert.equal(launches, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM workflow_launches WHERE task_id = ?').get(fixOne.taskId).count, 1);

    db.prepare('UPDATE tasks SET workflow_deadline = ? WHERE id = ?').run(Date.now() - 1, review.taskId);
    const late = await connection.call('resume_task', { taskId: review.taskId, requestId: 'limit-reply-01', goal: 'too late' });
    assert.equal(late.isError, true);
    assert.match(late.content[0].text, /时间预算已用尽/);
    db.prepare('UPDATE tasks SET workflow_deadline = ? WHERE id = ?').run(row.workflow_deadline, review.taskId);

    const capped = await connection.call('start_task', { requestId: 'limit-capped-01', workspace: 'candidate', goal: 'review for cap' });
    const cappedTask = await waitFor(connection, capped.taskId, task => task.state === 'awaiting_review');
    for (let index = 0; index < 8; index += 1) {
      db.prepare('INSERT INTO workflow_launches (task_id, workflow_id, at) VALUES (?, ?, ?)')
        .run(`seed-launch-${index}`, cappedTask.workflowId, Date.now());
    }
    const cappedResume = await connection.call('resume_task', { taskId: capped.taskId, requestId: 'limit-capped-02', goal: 'ninth launch' });
    assert.equal(cappedResume.isError, true);
    assert.match(cappedResume.content[0].text, /CLI 启动次数预算已用尽/);

    const id = 'late-launch-task-01';
    const held = acquireControl(db, { project, kind: 'runner', ref: id, owner: 'test' });
    assert.equal(held.claimed, true);
    db.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state,
      workspace, workflow_id, workflow_deadline, mode, stop, control_version, execution_plan)
      VALUES (?, ?, ?, 'digest', 'test', ?, 'codex-cli 9.9.9', ?, 'preparing', 'source', ?, ?, 'review', 1, ?, ?)`)
      .run(id, project, 'late-launch-request-01', configure('status', project).version, Date.now() + 20 * 60 * 1000,
        id, Date.now() + 60 * 60 * 1000, held.record.version, JSON.stringify({ backend: 'codex', source: 'project' }));
    const worker = fork(script('worker'), { stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...env, AGY_TEST_MARKER: marker } });
    worker.send({ id, goal: 'must not launch', codexPath: codex, controlVersion: held.record.version });
    const exit = once(worker, 'exit');
    await exit;
    assert.equal(existsSync(marker), false);
    assert.equal(db.prepare('SELECT state FROM tasks WHERE id = ?').get(id).state, 'cancelled');
    assert.equal(inspectControl(db, project), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM dispatches WHERE task_id = ?').get(id).count, 0);

    const rawRunner = 'raw-runner-live-01';
    const rawRunnerControl = acquireControl(db, { project, kind: 'runner', ref: rawRunner, owner: 'test' });
    db.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state,
      workspace, workflow_id, workflow_deadline, mode, runner_pid, control_version, execution_plan)
      VALUES (?, ?, ?, 'digest', 'test', 1, 'codex-cli 9.9.9', ?, 'unknown', 'source', ?, ?, 'review', ?, ?, ?)`)
      .run(rawRunner, project, 'raw-runner-request-01', Date.now() + 20 * 60 * 1000,
        rawRunner, Date.now() + 60 * 60 * 1000, process.pid, rawRunnerControl.record.version,
        JSON.stringify({ backend: 'codex', source: 'project' }));
    const rawRecovery = await connection.call('recover_task', { taskId: rawRunner });
    assert.equal(rawRecovery.isError, true);
    assert.match(rawRecovery.content[0].text, /仍存在但归属无法核对/);
    assert.equal(db.prepare('SELECT state FROM tasks WHERE id = ?').get(rawRunner).state, 'unknown');
    assert.equal(inspectControl(db, project).state, 'held');
    releaseControl(db, { project, ref: rawRunner, version: rawRunnerControl.record.version });

    const rawApply = 'raw-apply-live-01';
    const rawApplyControl = acquireControl(db, { project, kind: 'apply', ref: rawApply, owner: 'test' });
    db.prepare(`INSERT INTO integrations (id, task_id, project, version, pid, state, journal)
      VALUES (?, 'missing-task', ?, ?, ?, 'applying', ?)`)
      .run(rawApply, project, 'v'.repeat(64), process.pid,
        JSON.stringify({ processActive: true, controlVersion: rawApplyControl.record.version }));
    const rawApplyRecovery = await connection.call('recover_apply', { integrationId: rawApply });
    assert.equal(rawApplyRecovery.isError, true);
    assert.match(rawApplyRecovery.content[0].text, /仍存在但归属无法核对/);
    assert.equal(inspectControl(db, project).ref, rawApply);
    releaseControl(db, { project, ref: rawApply, version: rawApplyControl.record.version });
    db.prepare('DELETE FROM integrations WHERE id = ?').run(rawApply);

    const concurrencyProject = makeProject('project-g');
    const otherProject = makeProject('project-h');
    const applyingProject = makeProject('project-i');
    const concurrentWorker = 'concurrency-worker-01';
    const concurrentControl = acquireControl(db, {
      project: concurrencyProject, kind: 'runner', ref: concurrentWorker, owner: 'test',
    });
    db.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state,
      workspace, workflow_id, workflow_deadline, mode, control_version, execution_plan)
      VALUES (?, ?, ?, 'digest', 'test', 1, 'codex-cli 9.9.9', ?, 'preparing', 'source', ?, ?, 'review', ?, ?)`)
      .run(concurrentWorker, concurrencyProject, 'concurrency-worker-request-01', Date.now() + 20 * 60 * 1000,
        concurrentWorker, Date.now() + 60 * 60 * 1000, concurrentControl.record.version,
        JSON.stringify({ backend: 'codex', source: 'project' }));
    db.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state,
      workspace, workflow_id, workflow_deadline, mode, execution_plan)
      VALUES ('other-active-01', ?, 'other-active-request-01', 'digest', 'test', 1, 'codex-cli 9.9.9', ?,
        'running', 'source', 'other-active-01', ?, 'review', ?)`)
      .run(otherProject, Date.now() + 20 * 60 * 1000, Date.now() + 60 * 60 * 1000,
        JSON.stringify({ backend: 'codex', source: 'project' }));
    db.prepare(`INSERT INTO integrations (id, task_id, project, version, pid, state, journal)
      VALUES ('other-applying-01', 'other-active-01', ?, ?, ?, 'applying', ?)`)
      .run(applyingProject, 'a'.repeat(64), process.pid,
        JSON.stringify({ processActive: false, files: [], directories: [], cursor: 0 }));
    const concurrencyMarker = join(directory, 'concurrency-marker');
    const limitedWorker = fork(script('worker'), { stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...env, AGY_TEST_MARKER: concurrencyMarker } });
    limitedWorker.send({ id: concurrentWorker, goal: 'must not launch beside an apply', codexPath: codex,
      controlVersion: concurrentControl.record.version });
    await once(limitedWorker, 'exit');
    assert.equal(existsSync(concurrencyMarker), false);
    const limited = db.prepare('SELECT state, evidence FROM tasks WHERE id = ?').get(concurrentWorker);
    assert.equal(limited.state, 'blocked');
    assert.equal(JSON.parse(limited.evidence).stage, 'concurrency');
    assert.equal(inspectControl(db, concurrencyProject), null);
  } finally {
    await closeServers(servers);
    assert(readFileSync(join(project, 'fixture.txt'), 'utf8'));
  }
});

test('C reconciles a killed runner with a surviving CLI and releases control after restart', { timeout: 60000 }, async t => {
  const { project, data, env, db } = setup(t);
  const servers = [];
  try {
    let connection = connect(env, project, servers);
    await connection.initialize();
    const task = await connection.call('start_task', { requestId: 'reconcile-hold-01', goal: 'hold through a runner crash' });
    await waitFor(connection, task.taskId, result => result.state === 'running' && result.sessionId);
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.taskId);
    assert(row.runner_pid);
    assert(row.cli_pid);
    process.kill(row.runner_pid, 'SIGKILL');
    const unknown = await waitFor(connection, task.taskId, result => result.state === 'unknown');
    assert.equal(unknown.control.state, 'unknown');
    assert.equal(unknown.control.kind, 'runner');
    try { process.kill(-row.cli_pid, 'SIGKILL'); } catch { /* The group may already be gone. */ }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try { process.kill(-row.cli_pid, 0); } catch { break; }
      await delay(50);
    }
    const firstExit = once(connection.child, 'exit');
    connection.child.stdin.end();
    await firstExit;
    connection = connect(env, project, servers);
    await connection.initialize();
    const interrupted = await waitFor(connection, task.taskId, result => result.state === 'interrupted');
    assert.equal(interrupted.control, null);
    assert.equal(interrupted.evidence.reconciled, true);
    assert.equal(inspectControl(db, project), null);
    const next = await connection.call('start_task', { requestId: 'reconcile-hold-02', goal: 'hold after recovery' });
    await waitFor(connection, next.taskId, result => result.state === 'running');
    assert.equal((await connection.call('cancel_task', { taskId: next.taskId })).stopRequested, true);
    await waitFor(connection, next.taskId, result => result.state === 'cancelled');
    assert.equal(data.endsWith('/data'), true);
  } finally {
    await closeServers(servers);
  }
});
