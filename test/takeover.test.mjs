import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = name => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));

function fakeCodex() {
  return String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
const fs = require('node:fs');
const path = require('node:path');
if (args.includes('--version')) return console.log('codex-cli 9.9.9');
if (args.includes('--help')) {
  if (args[0] === 'resume') return console.log('codex resume [SESSION_ID] [PROMPT]');
  if (args[0] === 'exec' && args[1] === 'resume') return console.log('--json SESSION_ID');
  return console.log('--cd --sandbox --config --disable --json');
}
if (args[0] === 'resume') {
  console.log('RESUME_ARGS ' + JSON.stringify(args));
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', text => {
    if (text.includes('\u0004')) return process.exit(0);
    console.log('MANUAL_INPUT ' + JSON.stringify(text));
  });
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
  if (prompt.includes('cancel this')) return setTimeout(() => {}, 30000);
  if (fix) fs.writeFileSync('fixture.txt', prompt.includes('second change') ? 'second fixed\n' : 'fixed\n');
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'fixture summary' } });
  send({ type: 'turn.completed' });
});
`;
}

test('native takeover stays gated, stops the run, resumes the exact session, blocks automation and audits the return',
  { timeout: 90000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-takeover-')));
  const project = join(directory, 'project');
  const codex = join(directory, 'fake-codex');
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
  delete env.AGY_CODEX_TAKEOVER_VERIFIED;
  const configure = (...args) => {
    const result = spawnSync(process.execPath, [script('configure'), ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const servers = [];
  function connect() {
    const child = spawn(process.execPath, [script('server')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    servers.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const request = (name, args, injectProject = true) => JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name, arguments: injectProject ? { project, ...args } : args } });
    return {
      child,
      async call(name, args = {}) {
        child.stdin.write(request(name, args) + '\n');
        const response = JSON.parse((await lines.next()).value);
        assert.equal(response.id, id);
        return response.result.structuredContent ?? response.result;
      },
      async terminal(name, args = {}) {
        const response = await (async () => {
          child.stdin.write(request(name, args, false) + '\n');
          const reply = JSON.parse((await lines.next()).value);
          assert.equal(reply.id, id);
          return reply.result;
        })();
        assert(!response.isError, response.content?.[0]?.text);
        return response._meta.terminal;
      },
    };
  }
  async function waitFor(connection, taskId, predicate) {
    let result;
    for (let attempt = 0; attempt < 200; attempt++) {
      result = await connection.call('get_task', { taskId });
      if (predicate(result)) return result;
      await delay(25);
    }
    assert.fail(`task did not reach expected state: ${JSON.stringify(result)}`);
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
  async function reviewAndAuthorize(connection, taskId, verificationVersion) {
    const page = await readAll(connection, taskId);
    const review = await connection.call('record_semantic_review', { taskId, diffVersion: page.version,
      verificationVersion, conclusion: 'pass', issues: 'takeover fixture review' });
    assert(!review.isError, review.content?.[0]?.text);
    configure('authorize-apply', project, taskId, verificationVersion);
  }

  try {
    configure('enable', project);
    configure('confirm-review', project, codex);
    configure('confirm-fix', project, codex);
    const connection = connect();
    const review = await connection.call('start_task', { requestId: 'takeover-review-01', workspace: 'candidate', goal: 'review candidate' });
    await waitFor(connection, review.taskId, task => task.state === 'awaiting_review');
    const fix = await connection.call('resume_task', { taskId: review.taskId, requestId: 'takeover-fix-01',
      mode: 'fix', goal: 'fix one file' });
    const fixed = await waitFor(connection, fix.taskId, task => task.state === 'awaiting_review');
    assert.equal(fixed.sessionId, 'b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea');
    const proof = await connection.call('verify_candidate', { taskId: fix.taskId, file: 'fixture.txt', expectedText: 'fixed\n' });
    assert.equal(proof.status, 'passed');
    await reviewAndAuthorize(connection, fix.taskId, proof.version);

    const closed = await connection.call('takeover_task', { taskId: fix.taskId, reason: 'operator wants the native session' });
    assert.equal(closed.isError, true);
    assert.match(closed.content[0].text, /尚未在本机确认/);
    assert.equal((await connection.call('get_settings')).readiness.takeover.authorized, null);

    configure('confirm-takeover', project, codex);
    const ready = await connection.call('get_settings');
    assert.equal(ready.confirmedTakeover.path, codex);
    assert.equal(ready.readiness.takeover.authorized, 'project_confirmation');

    const stopped = await connection.call('takeover_task', { taskId: fix.taskId, reason: 'operator wants the native session' });
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.command, 'codex resume b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea');
    const occupied = await connection.call('get_task', { taskId: fix.taskId });
    assert.equal(occupied.control.kind, 'manual');
    assert.equal(occupied.takeover.state, 'stopped');
    const blockedApply = await connection.call('apply_result', { taskId: fix.taskId, version: proof.version });
    assert.equal(blockedApply.isError, true);
    assert.match(blockedApply.content[0].text, /占用|活动任务/);
    const blockedVerify = await connection.call('verify_candidate', { taskId: fix.taskId, file: 'fixture.txt', expectedText: 'fixed\n' });
    assert.equal(blockedVerify.isError, true);
    assert.match(blockedVerify.content[0].text, /占用|活动任务/);
    const blockedStart = await connection.call('start_task', { requestId: 'takeover-blocked-01', goal: 'new work' });
    assert.equal(blockedStart.isError, true);
    assert.match(blockedStart.content[0].text, /活动占用：manual/);

    const options = await connection.terminal('terminal_options');
    const manual = await connection.call('takeover_resume', { takeoverId: stopped.takeoverId });
    assert.equal(manual.state, 'manual');
    const { id } = manual.terminal;
    let cursor = 0;
    let observed = '';
    for (let attempt = 0; attempt < 100 && !observed.includes('RESUME_ARGS'); attempt++) {
      const page = await connection.terminal('terminal_io', { access: options.access, id, cursor });
      cursor = page.cursor;
      observed += page.output;
      await delay(25);
    }
    assert.match(observed, /RESUME_ARGS \["resume","b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea"\]/);
    const typed = await connection.terminal('terminal_io', { access: options.access, id, cursor, input: 'manual check\n' });
    cursor = typed.cursor;
    observed += typed.output;
    for (let attempt = 0; attempt < 100 && !observed.includes('MANUAL_INPUT'); attempt++) {
      const page = await connection.terminal('terminal_io', { access: options.access, id, cursor });
      cursor = page.cursor;
      observed += page.output;
      await delay(25);
    }
    assert.match(observed, /MANUAL_INPUT "manual check\\n"/);
    const stillBlocked = await connection.call('start_task', { requestId: 'takeover-blocked-02', goal: 'new work' });
    assert.equal(stillBlocked.isError, true);
    assert.match(stillBlocked.content[0].text, /活动占用：manual/);

    let exited;
    for (let attempt = 0; attempt < 100; attempt++) {
      const page = await connection.terminal('terminal_io', { access: options.access, id, cursor, input: '\x04' });
      cursor = page.cursor;
      if (page.exitCode !== null && page.exitCode !== undefined) { exited = page; break; }
      await delay(25);
    }
    assert(exited, 'manual session did not exit');
    const returned = await connection.call('takeover_return', { takeoverId: stopped.takeoverId, reason: 'manual edit finished' });
    assert.equal(returned.state, 'returned');
    assert.equal(returned.audit.verification, 'candidate_changed_after_manual_control');
    assert.equal(returned.audit.control, 'released');
    const afterReturn = await connection.call('get_task', { taskId: fix.taskId });
    assert.equal(afterReturn.state, 'awaiting_review');
    assert.equal(afterReturn.verification, 'unverified');
    assert.equal(afterReturn.control, null);
    assert.equal(readFileSync(join(project, 'fixture.txt'), 'utf8'), 'committed\n');

    const reapplied = await connection.call('apply_result', { taskId: fix.taskId, version: proof.version });
    assert.equal(reapplied.isError, true);
    assert.match(reapplied.content[0].text, /缺少该版本的通过记录/);
    const reverified = await connection.call('verify_candidate', { taskId: fix.taskId, file: 'fixture.txt', expectedText: 'fixed\n' });
    assert.equal(reverified.status, 'passed');
    await reviewAndAuthorize(connection, fix.taskId, reverified.version);
    const applied = await connection.call('apply_result', { taskId: fix.taskId, version: reverified.version });
    assert.equal(applied.status, 'applied');
    assert.equal(readFileSync(join(project, 'fixture.txt'), 'utf8'), 'fixed\n');

    const live = await connection.call('start_task', { requestId: 'takeover-live-01', workspace: 'candidate', goal: 'cancel this' });
    const running = await waitFor(connection, live.taskId, task => task.state === 'running' && task.evidence?.sessionId);
    assert.equal(running.sessionId, 'b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea');
    const stopConfirmed = await connection.call('takeover_task', { taskId: live.taskId, reason: 'stop the managed run first' });
    assert.equal(stopConfirmed.state, 'stopped');
    const manualTask = await connection.call('get_task', { taskId: live.taskId });
    assert.equal(manualTask.state, 'manual_control');
    assert.equal(manualTask.control.kind, 'manual');
    const liveReturn = await connection.call('takeover_return', { takeoverId: stopConfirmed.takeoverId, reason: 'no manual continuation' });
    assert.equal(liveReturn.state, 'returned');
    const interrupted = await connection.call('get_task', { taskId: live.taskId });
    assert.equal(interrupted.state, 'interrupted');
    assert.equal(interrupted.control, null);

    const database = new DatabaseSync(join(data, 'orchestrator-v1.sqlite'));
    try {
      database.exec('PRAGMA busy_timeout = 2000');
      database.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline,
        state, workspace, run_directory, session_target, mode, runner_pid, execution_plan)
        VALUES ('raw-takeover-01', ?, 'raw-takeover-request-01', 'digest', 'test', 1, 'codex-cli 9.9.9', ?,
          'awaiting_review', 'source', ?, 'b047ca1a-03b2-4fce-8af0-fbf7d0c7eaea', 'review', ?, ?)`)
        .run(project, Date.now() + 60 * 60 * 1000, project, process.pid,
          JSON.stringify({ backend: 'codex', source: 'project' }));
    } finally {
      database.close();
    }
    const rawTakeover = await connection.call('takeover_task', {
      taskId: 'raw-takeover-01', reason: 'must not take over an unverified process',
    });
    assert.equal(rawTakeover.isError, true);
    assert.match(rawTakeover.content[0].text, /活动进程但没有控制记录/);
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
