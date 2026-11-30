import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { claimControl, inspectControl, manualRelease, releaseControl, retainControl } from '../scripts/control.mjs';
import { processRecord } from '../scripts/process-ownership.mjs';
import { openState } from '../scripts/state.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-control-')));
  const previous = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = join(root, 'data');
  const db = openState();
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, db };
}

const claim = (db, owner = 'owner-a', ref = 'ref-1') => claimControl(db, {
  project: '/fixture/project', kind: 'runner', ref, owner,
});

test('control is exclusive, versioned and only the holder can release', t => {
  const { db } = fixture(t);
  const first = claim(db);
  assert.equal(first.claimed, true);
  assert.equal(first.record.version, 1);
  assert.equal(claim(db, 'owner-b').claimed, false);
  assert.equal(releaseControl(db, { project: '/fixture/project', ref: 'ref-1', version: 2 }), false);
  assert.equal(inspectControl(db, '/fixture/project').owner, 'owner-a');
  assert.equal(releaseControl(db, { project: '/fixture/project', ref: 'ref-1', version: 1 }), true);
  assert.equal(inspectControl(db, '/fixture/project'), null);
  const second = claim(db, 'owner-b');
  assert.equal(second.claimed, true);
  assert.equal(second.record.version, 2);
  assert.equal(releaseControl(db, { project: '/fixture/project', ref: 'ref-1', version: 1 }), false);
});

test('an unknown owner keeps the claim and blocks new work', t => {
  const { db } = fixture(t);
  const held = claim(db, 'owner-a', 'ref-unknown');
  assert.equal(retainControl(db, { project: '/fixture/project', ref: 'ref-unknown', version: held.record.version }), true);
  assert.equal(inspectControl(db, '/fixture/project').state, 'unknown');
  assert.equal(claim(db, 'owner-b').claimed, false);
  assert.equal(releaseControl(db, { project: '/fixture/project', ref: 'ref-unknown', version: held.record.version }), true);
});

test('two separate processes claim one worktree and only one wins', async t => {
  const { root, db } = fixture(t);
  const controlUrl = pathToFileURL(join(process.cwd(), 'scripts', 'control.mjs')).href;
  const stateUrl = pathToFileURL(join(process.cwd(), 'scripts', 'state.mjs')).href;
  const script = `import { openState } from '${stateUrl}';
    import { claimControl } from '${controlUrl}';
    const db = openState();
    const result = claimControl(db, { project: '/fixture/project', kind: 'runner', ref: 'ref-1', owner: 'child' });
    process.stdout.write(result.claimed ? 'won' : 'lost');`;
  const run = () => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, PLUGIN_DATA: join(root, 'data') }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('close', () => resolve(output));
  });
  const outcomes = await Promise.all([run(), run()]);
  assert.deepEqual(outcomes.sort(), ['lost', 'won']);
  assert.equal(inspectControl(db, '/fixture/project').kind, 'runner');
});

test('manual release refuses live processes and records an audited reason', t => {
  const { db } = fixture(t);
  const held = claim(db, 'owner-a', 'ref-live');
  const self = processRecord(process.pid);
  db.prepare("INSERT INTO projects (project, enabled, revision) VALUES ('/fixture/project', 1, 1)").run();
  db.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state,
    runner_pid, runner_process) VALUES ('ref-live', '/fixture/project', 'request-live', 'digest', 'owner', 1, 'v', ?,
    'running', ?, ?)`).run(Date.now() + 60000, process.pid, JSON.stringify(self));
  assert.throws(() => manualRelease(db, { project: '/fixture/project', ref: 'ref-live',
    version: held.record.version, reason: 'operator check' }), /活动进程/);
  assert.equal(inspectControl(db, '/fixture/project').ref, 'ref-live');

  db.prepare("UPDATE tasks SET runner_pid = NULL, runner_process = NULL WHERE id = 'ref-live'").run();
  const released = manualRelease(db, { project: '/fixture/project', ref: 'ref-live',
    version: held.record.version, reason: 'operator confirmed no process' });
  assert.equal(released.released, true);
  assert.equal(released.resolution, 'process_absent');
  assert.equal(inspectControl(db, '/fixture/project'), null);
  assert.equal(db.prepare('SELECT state FROM tasks WHERE id = ?').get('ref-live').state, 'interrupted');
  const audit = db.prepare('SELECT reason, resolution FROM control_releases').get();
  assert.equal(audit.reason, 'operator confirmed no process');
  assert.equal(audit.resolution, 'process_absent');
  assert.throws(() => manualRelease(db, { project: '/fixture/project', ref: 'ref-live',
    version: held.record.version, reason: 'x' }), /没有占用/);
});

test('a finished apply journal does not keep its server process as a live owner', t => {
  const { db } = fixture(t);
  const held = claimControl(db, { project: '/fixture/project', kind: 'apply', ref: 'apply-1', owner: 'owner-a' });
  db.prepare("INSERT INTO projects (project, enabled, revision) VALUES ('/fixture/project', 1, 1)").run();
  db.prepare(`INSERT INTO integrations (id, task_id, project, version, pid, state, journal)
    VALUES ('apply-1', 'task-1', '/fixture/project', ?, ?, 'needs_recovery', ?)`)
    .run('v'.repeat(64), process.pid, JSON.stringify({ process: processRecord(process.pid), processActive: false,
      files: [], directories: [], cursor: 0 }));
  const released = manualRelease(db, { project: '/fixture/project', ref: 'apply-1',
    version: held.record.version, reason: 'apply journal marked finished' });
  assert.equal(released.released, true);
  assert.equal(released.resolution, 'process_absent');
  assert.equal(inspectControl(db, '/fixture/project'), null);
});
