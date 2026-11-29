import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { prepareCandidate } from '../scripts/candidate.mjs';
import { taskDiff } from '../scripts/diff.mjs';
import { authorizeApply, integrationTools } from '../scripts/integration.mjs';
import { openState } from '../scripts/state.mjs';
import { noteReviewPage, recordSemanticReview } from '../scripts/validation.mjs';

function fixture(t, changes, { review } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-new-parents-')));
  const original = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = join(root, 'data');
  const project = join(root, 'project');
  mkdirSync(project);
  const git = (...args) => execFileSync('git', ['-C', project, ...args]);
  git('init', '-q');
  const tracked = join(project, 'source.txt');
  writeFileSync(tracked, 'original\n');
  git('add', 'source.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Fixture');
  writeFileSync(tracked, 'staged\n');
  git('add', 'source.txt');
  writeFileSync(tracked, 'working\n');
  const indexPath = join(project, '.git/index');
  const index = readFileSync(indexPath);
  const db = openState();
  t.after(() => {
    db.close();
    if (original === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = original;
    rmSync(root, { recursive: true, force: true });
  });
  db.prepare('INSERT INTO projects (project,enabled,revision,fix_enabled) VALUES (?,1,1,1)').run(project);
  const { worktree, baseline } = prepareCandidate(project);
  for (const [name, body] of Object.entries(changes)) {
    const path = join(worktree, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  const taskId = 'test-candidate';
  const now = Date.now() + 60_000;
  db.prepare(`INSERT INTO tasks (id,project,request_id,digest,owner,revision,codex_version,deadline,state,workspace,
    mode,run_directory,baseline_head,workflow_deadline)
    VALUES (?,?,'tester','fixture','fixture',1,'fixture',?,'awaiting_review','candidate','fix',?,?,?)`)
    .run(taskId, project, now, worktree, baseline.head, now);
  const tools = integrationTools(() => db, {});
  const checks = Object.fromEntries(Object.entries(changes).map(([name, body]) =>
    [name, createHash('sha256').update(body).digest('hex')]));
  const { version } = tools.verify_candidate.run({ project, taskId, checks });
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  const page = taskDiff(row);
  noteReviewPage(db, taskId, page);
  if (review !== null) {
    recordSemanticReview(db, row, { diffVersion: page.version, verificationVersion: version,
      conclusion: review ?? 'pass', issues: review === 'fail' ? 'fixture issue' : 'fixture review' });
    if (review !== 'fail') authorizeApply(db, project, taskId, version);
  }
  return {
    root, project, db, worktree, version, page, tools, taskId,
    authorize: () => authorizeApply(db, project, taskId, version),
    indexUnchanged: () => assert.deepEqual(readFileSync(indexPath), index),
    apply: () => tools.apply_result.run({ project, taskId, version }),
    recover: integrationId => tools.recover_apply.run({ project, integrationId }),
  };
}

test('writes nested new directories once and preserves the index and existing parents', async t => {
  const changes = { 'new/deep/a.txt': 'one\n', 'new/deep/more/b.txt': 'two\n', 'new/c.txt': 'three\n' };
  const run = fixture(t, changes);
  mkdirSync(join(run.project, 'new'));
  const result = await run.apply();
  assert.equal(result.status, 'applied');
  for (const [name, body] of Object.entries(changes)) assert.equal(readFileSync(join(run.project, name), 'utf8'), body);
  const journal = JSON.parse(run.db.prepare('SELECT journal FROM integrations WHERE id = ?').get(result.integrationId).journal);
  assert.deepEqual(journal.directories.map(({ name, state }) => [name, state]), [
    ['new', 'present'], ['new/deep', 'created'], ['new/deep/more', 'created'],
  ]);
  run.indexUnchanged();
});

test('preflight blocks file and symlink ancestors before any write', async t => {
  const run = fixture(t, { 'new/deep/a.txt': 'one\n' });
  const parent = join(run.project, 'new');
  writeFileSync(parent, 'external file');
  await assert.rejects(run.apply(), /冲突|父路径/);
  assert.equal(readFileSync(parent, 'utf8'), 'external file');
  unlinkSync(parent);

  const outside = join(run.root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, parent);
  await assert.rejects(run.apply(), /冲突|符号链接/);
  assert(!existsSync(join(outside, 'deep')));
  assert.equal(run.db.prepare('SELECT COUNT(*) AS n FROM integrations').get().n, 0);
  run.indexUnchanged();
});

test('recovers a partial interrupted apply in reverse and preserves external and uncertain directories', async t => {
  const run = fixture(t, { 'new/deep/a.txt': 'applied\n', 'zz.txt': 'expected\n' });
  const apply = run.apply();
  await setImmediate();
  assert.equal(readFileSync(join(run.project, 'new/deep/a.txt'), 'utf8'), 'applied\n');
  const external = join(run.project, 'new/user-added.txt');
  const conflict = join(run.project, 'zz.txt');
  writeFileSync(external, 'outside edit');
  writeFileSync(conflict, 'another edit');
  const partial = await apply;
  assert.equal(partial.status, 'needs_recovery');

  mkdirSync(join(run.project, 'ambiguous'));
  const row = run.db.prepare('SELECT journal FROM integrations WHERE id = ?').get(partial.integrationId);
  const journal = JSON.parse(row.journal);
  journal.directories.push({ name: 'ambiguous', state: 'creating', identity: null });
  run.db.prepare("UPDATE integrations SET state='applying',pid=?,journal=? WHERE id=?")
    .run(2 ** 31 - 1, JSON.stringify(journal), partial.integrationId);

  const recovered = run.recover(partial.integrationId);
  assert.equal(recovered.status, 'needs_recovery');
  assert.deepEqual(recovered.remaining, ['zz.txt', 'ambiguous', 'new']);
  assert(!existsSync(join(run.project, 'new/deep')));
  assert.equal(readFileSync(external, 'utf8'), 'outside edit');
  assert.equal(readFileSync(conflict, 'utf8'), 'another edit');
  assert(existsSync(join(run.project, 'ambiguous')));
  run.indexUnchanged();

  rmdirSync(join(run.project, 'ambiguous'));
  unlinkSync(conflict);
  unlinkSync(external);
  assert.equal(run.recover(partial.integrationId).status, 'recovered');
  assert(!existsSync(join(run.project, 'new')));
  run.indexUnchanged();
});

test('a candidate without a semantic review cannot be authorized', async t => {
  const context = fixture(t, { 'note.txt': 'written\n' }, { review: null });
  assert.throws(() => context.authorize(), /语义复核/);
  await assert.rejects(context.apply(), /先在本机授权/);
});

test('a failed semantic review blocks authorization even when file checks pass', t => {
  const context = fixture(t, { 'note.txt': 'written\n' }, { review: 'fail' });
  assert.equal(context.page.complete, true);
  assert.throws(() => context.authorize(), /未通过/);
});

test('changing the candidate after the review invalidates writeback', t => {
  const context = fixture(t, { 'note.txt': 'written\n' });
  writeFileSync(join(context.worktree, 'note.txt'), 'changed after review\n');
  assert.throws(() => context.authorize(), /已变化/);
});

test('a legacy verification without a diff version must be re-verified', t => {
  const context = fixture(t, { 'note.txt': 'written\n' }, { review: null });
  const proof = JSON.parse(context.db.prepare('SELECT verification FROM tasks WHERE id = ?').get('test-candidate').verification);
  delete proof.diffVersion;
  context.db.prepare('UPDATE tasks SET verification = ? WHERE id = ?').run(JSON.stringify(proof), 'test-candidate');
  assert.throws(() => context.authorize(), /差异版本/);
});

test('a new review invalidates the previous local authorization', async t => {
  const context = fixture(t, { 'note.txt': 'written\n' }, { review: null });
  const row = () => context.db.prepare('SELECT * FROM tasks WHERE id = ?').get(context.taskId);
  const record = (conclusion, issues) => recordSemanticReview(context.db, row(), {
    diffVersion: context.page.version, verificationVersion: context.version, conclusion, issues,
  });

  record('pass', 'ok');
  context.authorize();
  record('fail', 'found a problem');
  await assert.rejects(context.apply(), /先在本机授权/);
  record('pass', 'ok again');
  await assert.rejects(context.apply(), /先在本机授权/);
  context.authorize();
  assert.equal((await context.apply()).status, 'applied');
});

test('re-verification drops the previous local authorization', async t => {
  const context = fixture(t, { 'note.txt': 'written\n' });
  const checks = { 'note.txt': createHash('sha256').update('written\n').digest('hex') };
  context.tools.verify_candidate.run({ project: context.project, taskId: context.taskId, checks });
  await assert.rejects(context.apply(), /先在本机授权/);
});

test('concurrent applies consume one authorization at most once', async t => {
  const context = fixture(t, { 'note.txt': 'written\n' });
  const [first, second] = await Promise.all([context.apply(), context.apply()]);
  assert.equal(first.integrationId, second.integrationId);
  assert.equal(readFileSync(join(context.project, 'note.txt'), 'utf8'), 'written\n');
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM integrations WHERE task_id = ?').get(context.taskId).count, 1);
});
