import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endHostSession, resolvePlan, sessionPin, setSessionPin, taskPlan } from '../scripts/execution-plan.mjs';
import { openState, settings } from '../scripts/state.mjs';
import { noteReviewPage, reviewComplete } from '../scripts/validation.mjs';

test('v6 data survives migration and execution preferences follow the real worktree', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-plan-')));
  const data = join(root, 'data');
  process.env.PLUGIN_DATA = data;
  t.after(() => { delete process.env.PLUGIN_DATA; rmSync(root, { force: true, recursive: true }); });
  const project = join(root, 'project');
  const other = join(root, 'other');
  const alias = join(root, 'alias');
  for (const path of [project, other]) execFileSync('git', ['init', '-q', path]);
  mkdirSync(join(project, 'src'));
  symlinkSync(project, alias);

  const old = openState();
  old.exec(`DROP TABLE control_releases; DROP TABLE control_versions; DROP TABLE control; DROP TABLE dispatches; DROP TABLE semantic_reviews; DROP TABLE execution_preferences; DROP TABLE test_registrations; DROP TABLE candidate_reviews;
    ALTER TABLE tasks DROP COLUMN execution_plan; ALTER TABLE tasks DROP COLUMN verification_spec;
    ALTER TABLE tasks DROP COLUMN requires_managed; ALTER TABLE tasks DROP COLUMN apply_approval; PRAGMA user_version = 6`);
  old.prepare('INSERT INTO projects (project, enabled, revision, review_path, review_version, fix_enabled) VALUES (?, 1, 9, ?, ?, 1)')
    .run(project, '/fixture/codex', 'codex-cli fixture');
  old.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state, mode)
    VALUES ('old', ?, 'request-1', 'digest', 'owner', 9, 'codex-cli fixture', 1, 'awaiting_review', 'fix')`).run(project);
  old.close();
  const db = openState();
  t.after(() => db.close());
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 15);
  const grants = settings(db, project);
  assert.equal(grants.version, 9);
  assert.equal(grants.fixEnabled, true);
  assert.deepEqual(grants.confirmedReview, { path: '/fixture/codex', version: 'codex-cli fixture' });
  const historical = db.prepare("SELECT * FROM tasks WHERE id = 'old'").get();
  assert.equal(historical.state, 'awaiting_review');
  const first = { available: true, complete: true, version: 'v1', cursor: 0, nextCursor: 10, truncated: true,
    changesCursor: 0, changesNextCursor: 1, changesTruncated: true };
  assert.equal(noteReviewPage(db, 'old', first), false);
  assert.equal(noteReviewPage(db, 'old', { ...first, cursor: 20, nextCursor: 30, truncated: false,
    changesCursor: 2, changesNextCursor: 3, changesTruncated: false }), false);
  assert.equal(noteReviewPage(db, 'old', { ...first, cursor: 10, nextCursor: 30, truncated: false,
    changesCursor: undefined, changesNextCursor: undefined, changesTruncated: undefined }), false);
  assert.equal(noteReviewPage(db, 'old', { ...first, complete: false, changesCursor: 1, changesNextCursor: 3,
    changesTruncated: false }), false);
  assert.equal(noteReviewPage(db, 'old', { ...first, changesCursor: 1, changesNextCursor: 3, changesTruncated: false }), true);
  assert.equal(reviewComplete(db, 'old', 'v2'), false);
  assert.deepEqual(taskPlan(historical), {
    backend: 'codex', source: 'legacy', configurationRevision: null, configurationScope: null,
    mode: 'fix', authorization: { source: 'legacy', revision: 9 },
  });
  assert.equal(resolvePlan(db, { project }).source, 'cli_default');

  const script = fileURLToPath(new URL('../scripts/configure.mjs', import.meta.url));
  const configure = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));
  assert.equal(configure('set-default', 'codebuddy').readiness.status, 'not_ready');
  assert.equal(configure('set-default', 'claude', join(alias, 'src')).executionPlan.backend, 'claude');
  assert.equal(configure('plan', project).executionPlan.source, 'project');
  assert.equal(configure('plan', other).executionPlan.backend, 'codebuddy');
  assert.equal(configure('plan', other).enabled, false);
  assert.deepEqual(settings(db, project), grants);
  assert.equal(configure('set-default', 'claude', project).executionPlan.configurationRevision, 1);
  assert.equal(configure('reset-default', project).executionPlan.source, 'global');
  assert.equal(configure('set-default', 'claude', project).executionPlan.configurationRevision, 3);

  const hostSession = {};
  const expiresAt = Date.now() + 60_000;
  setSessionPin(hostSession, project, 'codebuddy', expiresAt);
  assert.equal(resolvePlan(db, { project, hostSession }).source, 'session_pin');
  assert.equal(resolvePlan(db, { project, hostSession: {} }).backend, 'claude');
  assert.equal(resolvePlan(db, { project: other, hostSession }).source, 'global');
  const confirmed = { backend: 'codex', configurationRevision: 1, configurationScope: 'global' };
  assert.equal(resolvePlan(db, { project, hostSession, confirmed }).source, 'goal');
  assert.equal(resolvePlan(db, { project, hostSession, confirmed, cli: 'codex' }).source, 'request');
  assert.throws(() => resolvePlan(db, { project, hostSession, confirmed, cli: 'claude' }), /原任务的执行端/);
  assert.deepEqual(sessionPin(hostSession, project, expiresAt), { ready: true, pin: null });
  assert.equal(setSessionPin(hostSession, project, 'codex', expiresAt).pin?.backend, 'codex');
  assert.equal(setSessionPin(hostSession, project).pin, null);
  setSessionPin(hostSession, project, 'codex', expiresAt);
  endHostSession(hostSession);
  assert.equal(sessionPin(hostSession, project).pin, null);
  assert.deepEqual(sessionPin(undefined, project), { ready: false, reason: 'host_session_unavailable' });
});

test('a new control process starts without any session Pin', async () => {
  const hostSession = {};
  setSessionPin(hostSession, '/project', 'codebuddy', Date.now() + 60_000);
  const restarted = await import('../scripts/execution-plan.mjs?new-control-process');
  assert.equal(restarted.sessionPin(hostSession, '/project').pin, null);
});
