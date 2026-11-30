import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { testEnvironment } from '../scripts/validation.mjs';

const script = name => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));

test('review and managed tests preserve authorization, evidence and recovery', { timeout: 90000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-orchestrator-')));
  const project = join(directory, 'project');
  const codex = join(directory, 'fake-codex');
  mkdirSync(project);
  assert.equal(spawnSync('git', ['init', project]).status, 0);
  writeFileSync(join(project, 'fixture.txt'), 'committed\n');
  mkdirSync(join(project, 'nested'));
  writeFileSync(join(project, 'nested/second.txt'), 'second baseline\n');
  writeFileSync(join(project, 'lock.txt'), 'locked\n');
  writeFileSync(join(project, 'notes.txt'), 'notes\n');
  assert.equal(spawnSync('git', ['-C', project, 'add', '.']).status, 0);
  const commit = spawnSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture']);
  assert.equal(commit.status, 0, commit.stderr?.toString());
  writeFileSync(join(project, 'fixture.txt'), 'working\n');
  writeFileSync(codex, String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) return console.log('codex-cli test');
if (args.includes('--help')) return console.log('--cd --sandbox --config --disable --json SESSION_ID');
const fix = args.includes('default_permissions="agy-orchestrator-candidate"');
if (args[0] === 'sandbox') {
  const command = args.slice(args.indexOf('--') + 1);
  if (command[0] === '/usr/bin/env') {
    const child = require('node:child_process').spawn(command[0], command.slice(1), { stdio: 'inherit' });
    child.on('exit', code => { process.exitCode = code ?? 1; });
    return;
  }
  const path = require('node:path');
  if (path.dirname(args.at(-1)) !== process.cwd()) {
    console.error('touch: Operation not permitted');
    process.exit(1);
  }
  require('node:fs').writeFileSync(args.at(-1), '');
  process.exit(0);
}
if ((!fix && !args.includes('read-only')) || !args.includes('approval_policy="never"') || args.at(-1) !== '-' || args.includes('--last')) process.exit(3);
if (fix && !args.some(arg => arg.startsWith('permissions.agy-orchestrator-candidate=') && arg.includes('network={enabled=false}'))) process.exit(5);
if (args[args.indexOf('-C') + 1] !== process.cwd()) process.exit(4);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', text => { prompt += text; });
process.stdin.on('end', () => {
  if (prompt.includes('cancel this')) return setTimeout(() => {}, 30000);
  console.error('fake stderr');
  const send = message => console.log(JSON.stringify(message));
  const target = args.includes('resume') && args[args.indexOf('--json') + 1];
  const start = 'b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea';
  const different = 'c047ca1a-03b2-4fce-8af0-fbf7d0c7eaea';
  send({ type: 'thread.started', thread_id: prompt.includes('wrong native id') || prompt.includes('second session') ? different : target || start });
  const files = require('node:fs');
  if (fix) {
    files.writeFileSync('fixture.txt', 'fixed\n');
    if (prompt.includes('two files')) files.writeFileSync('nested/second.txt', 'second fixed\n');
  }
  const summary = prompt.includes('review isolated snapshot') ? files.readFileSync('fixture.txt', 'utf8').trim()
    : 'Findings. api_key: sk-abcdefghijklmnop';
  send({ type: 'item.completed', item: { type: 'agent_message', text: summary } });
  if (!prompt.includes('missing terminal')) send({ type: 'turn.completed' });
});
`, { mode: 0o700 });
  const env = { ...process.env, AGY_ORCHESTRATOR_DATA_DIR: join(directory, 'data'), AGY_CODEX_PATH: codex };
  delete env.PLUGIN_DATA;
  delete env.AGY_CODEX_REVIEW_VERIFIED;
  const servers = [];
  function configure(...args) {
    const result = spawnSync(process.execPath, [script('configure'), ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  async function readAll(connection, taskId) {
    let cursor = 0;
    let changesCursor;
    let version;
    for (let guard = 0; guard < 40; guard += 1) {
      const page = await connection.call('get_result', { taskId, diff: true, limit: 32768, cursor,
        ...(changesCursor === undefined ? {} : { changesCursor }), ...(version ? { version } : {}) });
      version ??= page.version;
      cursor = page.nextCursor;
      changesCursor = page.changesNextCursor ?? changesCursor;
      if (!page.truncated && !page.changesTruncated) return page;
    }
    throw new Error('candidate pages did not finish');
  }

  async function recordReview(connection, taskId, verificationVersion, conclusion = 'pass') {
    const page = await readAll(connection, taskId);
    const result = await connection.call('record_semantic_review', { taskId, diffVersion: page.version, verificationVersion,
      conclusion, issues: conclusion === 'pass' ? 'fixture review' : 'fixture issue' });
    if (result.isError) throw new Error(`record review failed: ${result.content[0].text}`);
    return result;
  }

  async function authorize(connection, taskId, version) {
    await recordReview(connection, taskId, version);
    configure('authorize-apply', project, taskId, version);
  }
  function connect() {
    const child = spawn(process.execPath, [script('server')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    servers.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const request = (name, args) => JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: {
      name, arguments: { project, ...args },
    } });
    return {
      child,
      async call(name, args) {
        child.stdin.write(request(name, args) + '\n');
        const response = JSON.parse((await lines.next()).value);
        assert.equal(response.id, id);
        return response.result.structuredContent ?? response.result;
      },
      async callPair(first, second) {
        const body = request(...first) + '\n' + request(...second) + '\n';
        child.stdin.write(body);
        const replies = [JSON.parse((await lines.next()).value), JSON.parse((await lines.next()).value)];
        return replies.sort((a, b) => a.id - b.id).map(response => response.result.structuredContent ?? response.result);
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
    const request = { requestId: 'request-01', goal: 'review packaging', title: 'Verify package' };
    assert.equal((await connection.call('start_task', request)).isError, true);
    assert.equal(spawnSync(process.execPath, [script('configure'), 'enable', project], { env }).status, 0);
    assert.equal((await connection.call('start_task', request)).isError, true);
    assert.equal(spawnSync(process.execPath, [script('configure'), 'confirm-review', project, codex], { env }).status, 0);
    assert.equal((await connection.call('get_settings')).enabled, true);
    configure('set-default', 'codex', project);
    const first = await connection.call('start_task', request);
    assert.equal(first.state, 'preparing');
    assert.deepEqual(first.executionPlan, {
      backend: 'codex', source: 'project', configurationScope: 'project', configurationRevision: 1,
      mode: 'review', requestedBackend: null, authorization: { source: 'project_confirmation', revision: first.settingsVersion },
    });
    assert.equal((await connection.call('start_task', request)).taskId, first.taskId);
    assert.equal((await connection.call('start_task', { ...request, goal: 'different goal' })).isError, true);
    assert.equal((await connection.call('start_task', { ...request, workspace: 'candidate' })).isError, true);
    const result = await waitFor(connection, first.taskId, 'awaiting_review');
    assert.equal(result.title, 'Verify package');
    const listing = await connection.call('list_tasks', { limit: 5 });
    assert.equal(listing.tasks[0].taskId, first.taskId);
    assert.equal(listing.tasks[0].title, 'Verify package');
    const timeline = await connection.call('read_events', { taskId: first.taskId });
    assert.deepEqual(timeline.events.map(event => event.kind), ['preparing', 'running', 'codex_connected', 'codex_activity', 'awaiting_review']);
    assert.deepEqual((await connection.call('read_events', { taskId: first.taskId, after: timeline.cursor })).events, []);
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
    const changedPreference = configure('set-default', 'claude', project);
    assert.equal(changedPreference.version, pending.settingsVersion);
    assert.equal(changedPreference.executionPlan.configurationRevision, 2);
    assert.equal(changedPreference.fixEnabled, false);
    const blockedBackend = await connection.call('start_task', { requestId: 'backend-blocked', goal: 'new task' });
    assert.match(blockedBackend.content[0].text, /claude 尚未就绪/);
    assert.equal((await connection.call('get_task', { taskId: pending.taskId })).state, 'running');
    assert.deepEqual((await connection.call('start_task', request)).executionPlan, first.executionPlan);
    assert.equal((await connection.call('start_task', { ...request, cli: 'codex' })).isError, true);
    assert.equal((await connection.call('cancel_task', { taskId: pending.taskId })).state, 'stopping');
    await waitFor(connection, pending.taskId, 'cancelled');
    const disconnected = await connection.call('start_task', { requestId: 'request-04', goal: 'cancel this on disconnect', cli: 'codex' });
    assert.equal(disconnected.executionPlan.source, 'request');
    await waitFor(connection, disconnected.taskId, 'running');
    const exit = once(connection.child, 'exit');
    connection.child.stdin.end();
    await exit;
    const reopened = connect();
    assert.equal((await reopened.call('get_task', { taskId: disconnected.taskId })).state, 'cancelled');
    assert.equal((await reopened.call('get_result', { taskId: first.taskId })).state, 'awaiting_review');
    assert.equal((await reopened.call('start_task', request)).taskId, first.taskId);
    assert.equal((await reopened.call('get_settings')).executionPlan.backend, 'claude');
    assert.equal((await reopened.call('get_result', { taskId: isolated.taskId })).runDirectory, snapshot.runDirectory);

    const another = await reopened.call('start_task', { requestId: 'request-07', goal: 'second session', cli: 'codex' });
    assert.notEqual((await waitFor(reopened, another.taskId, 'awaiting_review')).evidence.sessionId, snapshot.evidence.sessionId);
    const resume = { taskId: isolated.taskId, requestId: 'request-08', goal: 'continue first session' };
    const otherProject = join(directory, 'other-project');
    assert.equal(spawnSync('git', ['init', otherProject]).status, 0);
    assert.equal((await reopened.call('resume_task', { ...resume, project: otherProject })).isError, true);
    assert.match((await reopened.call('resume_task', { ...resume, cli: 'claude' })).content[0].text, /原任务的执行端/);
    const continuation = await reopened.call('resume_task', resume);
    const continued = await waitFor(reopened, continuation.taskId, 'awaiting_review');
    assert.equal(continued.evidence.resumedSessionId, snapshot.evidence.sessionId);
    assert.equal(continued.evidence.sessionId, snapshot.evidence.sessionId);
    assert.equal(continued.runDirectory, snapshot.runDirectory);
    assert.equal(continued.executionPlan.source, 'goal');
    assert.equal(continued.executionPlan.configurationRevision, snapshot.executionPlan.configurationRevision);
    assert.equal((await reopened.call('resume_task', resume)).taskId, continuation.taskId);
    assert.equal((await reopened.call('resume_task', { ...resume, requestId: 'request-09', mode: 'fix' })).isError, true);
    const mismatch = await reopened.call('resume_task', { ...resume, requestId: 'request-10', goal: 'wrong native id' });
    await waitFor(reopened, mismatch.taskId, 'blocked');
    assert.equal(spawnSync(process.execPath, [script('configure'), 'confirm-fix', project, codex], { env }).status, 0);
    assert.equal((await reopened.call('resume_task', { ...resume, requestId: 'request-11' })).isError, true);
    configure('set-default', 'codex', project);

    async function fix(suffix, goal) {
      const review = await reopened.call('start_task', { requestId: `review-${suffix}`, workspace: 'candidate', goal: 'review isolated snapshot' });
      await waitFor(reopened, review.taskId, 'awaiting_review');
      const changed = await reopened.call('resume_task', { taskId: review.taskId, requestId: `repair-${suffix}`, mode: 'fix', goal });
      return waitFor(reopened, changed.taskId, 'awaiting_review');
    }
    const hash = text => createHash('sha256').update(text).digest('hex');
    const original = join(project, 'fixture.txt');
    const staged = spawnSync('git', ['-C', project, 'add', 'fixture.txt']);
    assert.equal(staged.status, 0);
    const indexBefore = readFileSync(join(project, '.git/index'));
    writeFileSync(original, 'unstaged user edit\n');
    const one = await fix('one', 'fix one file');
    const diff = await reopened.call('get_result', { taskId: one.taskId, diff: true });
    assert.equal(diff.available, true);
    assert.match(diff.version, /^[a-f0-9]{64}$/);
    assert.match(diff.diff, /-unstaged user edit/);
    assert.match(diff.diff, /\+fixed/);
    assert.equal(diff.complete, true);
    assert.equal(diff.changesTruncated, false);
    assert.equal(diff.changesNextCursor, 1);
    assert.deepEqual((await reopened.call('get_result', { taskId: one.taskId, diff: true,
      changesCursor: 0, version: diff.version })).changes.map(change => change.name), ['fixture.txt']);
    assert.equal((await reopened.call('get_result', { taskId: one.taskId })).available, undefined);
    assert.equal((await reopened.call('get_result', { taskId: one.taskId, diff: true,
      cursor: diff.nextCursor, version: diff.version })).version, diff.version);
    writeFileSync(join(one.runDirectory, 'fixture.txt'), 'changed during review\n');
    assert.equal((await reopened.call('get_result', { taskId: one.taskId, diff: true,
      cursor: diff.nextCursor, version: diff.version })).isError, true);
    writeFileSync(join(one.runDirectory, 'fixture.txt'), 'fixed\n');
    const draft = { taskId: one.taskId, checks: { 'fixture.txt': hash('fixed\n') }, inputs: ['lock.txt'] };
    const passed = await reopened.call('verify_candidate', draft);
    assert.equal(passed.status, 'passed');
    assert.equal((await reopened.call('verify_candidate', { taskId: one.taskId, file: 'fixture.txt',
      expectedText: 'fixed\n', inputs: ['lock.txt'] })).version, passed.version);
    const apply = { taskId: one.taskId, version: passed.version };
    assert.match((await reopened.call('apply_result', apply)).content[0].text, /先在本机授权/);
    assert.equal((await reopened.call('apply_result', { ...apply, authorized: true })).isError, true);
    await authorize(reopened, one.taskId, passed.version);
    writeFileSync(original, 'simultaneous user edit\n');
    assert.equal((await reopened.call('apply_result', apply)).isError, true);
    assert.equal(readFileSync(original, 'utf8'), 'simultaneous user edit\n');
    writeFileSync(original, 'unstaged user edit\n');
    writeFileSync(join(project, 'lock.txt'), 'changed\n');
    assert.equal((await reopened.call('apply_result', apply)).isError, true);
    writeFileSync(join(project, 'lock.txt'), 'locked\n');
    writeFileSync(join(one.runDirectory, 'fixture.txt'), 'candidate changed after verification\n');
    assert.equal((await reopened.call('apply_result', apply)).isError, true);
    writeFileSync(join(one.runDirectory, 'fixture.txt'), 'fixed\n');
    writeFileSync(join(project, 'notes.txt'), 'unrelated user edit\n');
    assert.equal((await reopened.call('apply_result', { ...apply, strict: true })).isError, true);
    const applied = await reopened.call('apply_result', apply);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.final, 'not_reverified');
    assert.equal((await reopened.call('apply_result', apply)).integrationId, applied.integrationId);
    const history = await reopened.call('get_result', { taskId: one.taskId, diff: true });
    assert.equal(history.semanticReview.conclusion, 'pass');
    assert.equal(history.semanticReview.current, false);
    assert.equal(readFileSync(original, 'utf8'), 'fixed\n');
    assert.equal(spawnSync('git', ['-C', project, 'show', ':fixture.txt'], { encoding: 'utf8' }).stdout, 'working\n');
    assert.deepEqual(readFileSync(join(project, '.git/index')), indexBefore);
    assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'unrelated user edit\n');

    writeFileSync(original, 'second user baseline\n');
    const two = await fix('two', 'fix two files');
    const secondPlan = await reopened.call('verify_candidate', { taskId: two.taskId, checks: {
      'fixture.txt': hash('fixed\n'), 'nested/second.txt': hash('second fixed\n'),
    } });
    assert.equal(secondPlan.status, 'passed');
    await authorize(reopened, two.taskId, secondPlan.version);
    const nested = join(project, 'nested');
    chmodSync(nested, 0o500);
    let interrupted;
    try {
      interrupted = await reopened.call('apply_result', { taskId: two.taskId, version: secondPlan.version });
    } finally {
      chmodSync(nested, 0o700);
    }
    assert.equal(interrupted.status, 'needs_recovery');
    assert.equal(readFileSync(original, 'utf8'), 'fixed\n');
    writeFileSync(original, 'user edit after failure\n');
    const recovery = { integrationId: interrupted.integrationId };
    const guarded = await reopened.call('recover_apply', recovery);
    assert.deepEqual(guarded.remaining, ['fixture.txt']);
    assert.equal(readFileSync(original, 'utf8'), 'user edit after failure\n');
    writeFileSync(original, 'fixed\n');
    assert.equal((await reopened.call('recover_apply', recovery)).status, 'recovered');
    assert.equal(readFileSync(original, 'utf8'), 'second user baseline\n');

    const three = await fix('three', 'fix one file');
    const lastPlan = await reopened.call('verify_candidate', { taskId: three.taskId, checks: { 'fixture.txt': hash('fixed\n') } });
    await authorize(reopened, three.taskId, lastPlan.version);
    const globalDatabase = new DatabaseSync(join(directory, 'data', 'orchestrator-v1.sqlite'));
    try {
      globalDatabase.exec('PRAGMA busy_timeout = 2000');
      globalDatabase.prepare('INSERT OR IGNORE INTO projects (project, enabled, revision) VALUES (?, 1, 1)').run(otherProject);
      for (const suffix of ['global-a', 'global-b']) {
        globalDatabase.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline,
          state, workspace, workflow_id, workflow_deadline, mode, execution_plan)
          VALUES (?, ?, ?, 'digest', 'test', 1, 'codex-cli test', ?, 'running', 'source', ?, ?, 'review', ?)`)
          .run(suffix, otherProject, `${suffix}-request`, Date.now() + 20 * 60 * 1000,
            suffix, Date.now() + 60 * 60 * 1000, JSON.stringify({ backend: 'codex', source: 'project' }));
      }
      const globallyLimited = await reopened.call('apply_result', { taskId: three.taskId, version: lastPlan.version });
      assert.equal(globallyLimited.isError, true);
      assert.match(globallyLimited.content[0].text, /两个并发任务/);
      globalDatabase.prepare("DELETE FROM task_events WHERE task_id IN ('global-a', 'global-b')").run();
      globalDatabase.prepare("DELETE FROM tasks WHERE id IN ('global-a', 'global-b')").run();
    } finally {
      globalDatabase.close();
    }
    const [stopped, cancel] = await reopened.callPair(['apply_result', { taskId: three.taskId, version: lastPlan.version }],
      ['cancel_task', { taskId: three.taskId }]);
    assert.equal(cancel.stopRequested, true);
    assert.equal(stopped.status, 'stopped');
    assert.equal(readFileSync(original, 'utf8'), 'second user baseline\n');

    const managed = await fix('managed', 'fix one file');
    const register = source => configure('set-test', project, JSON.stringify({ argv: [process.execPath, '-e', source], inputs: ['lock.txt'] }));
    const managedRequest = { taskId: managed.taskId, runTests: true, requestId: 'test-managed-01', diffVersion: '0'.repeat(64) };
    assert.equal((await reopened.call('verify_candidate', managedRequest)).isError, true);
    register('process.exit(7)');
    assert.match((await reopened.call('verify_candidate', managedRequest)).content[0].text, /全部差异页/);
    const binaryPath = join(managed.runDirectory, 'binary.dat');
    writeFileSync(binaryPath, Buffer.from([0, 1, 2]));
    const binary = await reopened.call('get_result', { taskId: managed.taskId, diff: true });
    assert.equal(binary.reviewComplete, true);
    assert.match((await reopened.call('verify_candidate', { ...managedRequest, diffVersion: binary.version })).content[0].text,
      /二进制变更需要独立/);
    rmSync(binaryPath);
    const review = await reopened.call('get_result', { taskId: managed.taskId, diff: true });
    assert.equal(review.reviewComplete, true);
    assert.equal(review.semanticReview, 'unrecorded');
    managedRequest.diffVersion = review.version;
    const fileOnly = await reopened.call('verify_candidate', { taskId: managed.taskId, file: 'fixture.txt', expectedText: 'fixed\n' });
    assert.match((await reopened.call('apply_result', { taskId: managed.taskId, version: fileOnly.version })).content[0].text, /托管测试证据/);
    configure('clear-test', project);
    assert.match((await reopened.call('apply_result', { taskId: managed.taskId, version: fileOnly.version })).content[0].text, /托管测试证据/);
    assert.match(spawnSync(process.execPath, [script('configure'), 'authorize-apply', project, managed.taskId, fileOnly.version],
      { env, encoding: 'utf8' }).stderr, /托管测试证据/);
    const sameCandidate = await reopened.call('resume_task', {
      taskId: managed.taskId, requestId: 'same-managed-candidate', mode: 'fix', goal: 'fix one file',
    });
    await waitFor(reopened, sameCandidate.taskId, 'awaiting_review');
    assert.equal(sameCandidate.runDirectory, managed.runDirectory);
    const sameFileProof = await reopened.call('verify_candidate', {
      taskId: sameCandidate.taskId, file: 'fixture.txt', expectedText: 'fixed\n',
    });
    assert.match((await reopened.call('apply_result', { taskId: sameCandidate.taskId, version: sameFileProof.version })).content[0].text,
      /托管测试证据/);
    register('process.exit(7)');
    const failed = await reopened.call('verify_candidate', managedRequest);
    const failure = await waitFor(reopened, failed.taskId, 'blocked');
    assert.equal(failure.evidence.exitCode, 7);
    assert.equal((await reopened.call('get_result', { taskId: managed.taskId })).verification, 'unverified');

    register('setTimeout(() => {}, 30000)');
    const sleeping = await reopened.call('verify_candidate', { ...managedRequest, requestId: 'test-managed-02' });
    await waitFor(reopened, sleeping.taskId, 'running');
    assert.equal((await reopened.call('cancel_task', { taskId: sleeping.taskId })).state, 'stopping');
    assert.equal((await waitFor(reopened, sleeping.taskId, 'cancelled')).evidence.stopReason, 'cancelled');

    register("require('node:fs').writeFileSync('fixture.txt', 'changed by test')");
    const mutated = await reopened.call('verify_candidate', { ...managedRequest, requestId: 'test-managed-03' });
    const invalidated = await waitFor(reopened, mutated.taskId, 'blocked');
    assert.equal(invalidated.evidence.exitCode, 0);
    assert.match(invalidated.evidence.invalidated, /候选内容或验证输入已变化/);
    writeFileSync(join(managed.runDirectory, 'fixture.txt'), 'fixed\n');

    const passingCommand = "const s=require('node:fs').readFileSync('fixture.txt','utf8'); if (s !== 'fixed\\n') process.exit(2); console.log('api_key: sk-abcdefghijklmnop'); console.error('x'.repeat(5000));";
    register(passingCommand);
    const passing = { ...managedRequest, requestId: 'test-managed-04', file: 'fixture.txt', expectedText: 'fixed\n' };
    const run = await reopened.call('verify_candidate', passing);
    assert.equal((await reopened.call('verify_candidate', passing)).taskId, run.taskId);
    assert.equal((await waitFor(reopened, run.taskId, 'verified')).evidence.exitCode, 0);
    const verified = (await reopened.call('get_result', { taskId: managed.taskId })).verification;
    assert.equal(verified.kind, 'managed_checks');
    assert.equal(verified.diffVersion, review.version);
    assert.deepEqual(verified.reviewEvidence, { pageCoverage: 'complete', semanticReview: 'unrecorded' });
    assert.deepEqual(verified.fileChecks, { status: 'passed', files: ['fixture.txt'] });
    assert.equal(verified.commandChecks.directory, managed.runDirectory);
    assert.equal(verified.commandChecks.argv[0], realpathSync(process.execPath));
    assert.match(verified.commandChecks.stdout.excerpt, /\[REDACTED\]/);
    assert.equal(verified.commandChecks.stderr.truncated, true);
    assert.equal(verified.commandChecks.stderr.excerpt.length, 4096);
    const managedApply = { taskId: managed.taskId, version: verified.version };
    const input = join(managed.runDirectory, 'lock.txt');
    const originalInput = readFileSync(input);
    writeFileSync(input, 'changed after tests');
    assert.match((await reopened.call('apply_result', managedApply)).content[0].text, /验证输入已变化/);
    writeFileSync(input, originalInput);
    register('process.exit(0)');
    assert.match((await reopened.call('apply_result', managedApply)).content[0].text, /配置或环境已变化/);
    const externalScript = join(directory, 'external-test.cjs');
    writeFileSync(externalScript, passingCommand);
    const external = { argv: [process.execPath, externalScript], inputs: ['lock.txt'] };
    assert.match(spawnSync(process.execPath, [script('configure'), 'set-test', project, JSON.stringify(external)],
      { env, encoding: 'utf8' }).stderr, /externalInputs/);
    const alias = join(managed.runDirectory, 'external-alias.cjs');
    symlinkSync(externalScript, alias);
    assert.throws(() => testEnvironment({ project, run_directory: managed.runDirectory }, codex,
      { revision: 1, argv: [realpathSync(process.execPath), './external-alias.cjs'] }), /相对参数指向未登记/);
    rmSync(alias);
    configure('set-test', project, JSON.stringify({ ...external, externalInputs: [externalScript] }));
    const recheck = await reopened.call('verify_candidate', { ...passing, requestId: 'test-managed-05' });
    await waitFor(reopened, recheck.taskId, 'verified');
    const externalProof = (await reopened.call('get_result', { taskId: managed.taskId })).verification;
    assert.equal(externalProof.commandChecks.environmentCoverage, 'declared_inputs_only');
    assert.equal(externalProof.commandChecks.externalInputCount, 1);
    managedApply.version = externalProof.version;
    assert.match((await reopened.call('apply_result', managedApply)).content[0].text, /先在本机授权/);
    const rejected = await recordReview(reopened, managed.taskId, managedApply.version, 'fail');
    assert.equal(rejected.review.conclusion, 'fail');
    assert.match(spawnSync(process.execPath, [script('configure'), 'authorize-apply', project, managed.taskId, managedApply.version],
      { env, encoding: 'utf8' }).stderr, /未通过/);
    await authorize(reopened, managed.taskId, managedApply.version);
    writeFileSync(externalScript, 'process.exit(0)');
    assert.match((await reopened.call('apply_result', managedApply)).content[0].text, /配置或环境已变化/);
    writeFileSync(externalScript, passingCommand);
    const finalCheck = await reopened.call('verify_candidate', { ...passing, requestId: 'test-managed-06' });
    await waitFor(reopened, finalCheck.taskId, 'verified');
    managedApply.version = (await reopened.call('get_result', { taskId: managed.taskId })).verification.version;
    await authorize(reopened, managed.taskId, managedApply.version);
    assert.equal((await reopened.call('apply_result', managedApply)).final, 'candidate_command_checks_passed');
    assert.equal(readFileSync(original, 'utf8'), 'fixed\n');

    const revocation = await reopened.call('start_task', { requestId: 'revocation-01', goal: 'cancel this on disable' });
    await waitFor(reopened, revocation.taskId, 'running');
    assert.equal(configure('disable', project).enabled, false);
    await waitFor(reopened, revocation.taskId, 'cancelled');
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
