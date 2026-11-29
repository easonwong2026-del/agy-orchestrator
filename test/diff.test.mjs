import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareCandidate } from '../scripts/candidate.mjs';
import { taskDiff } from '../scripts/diff.mjs';

test('B→W diff reports the candidate delta from the true dirty baseline, not from HEAD', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-diff-')));
  const project = join(directory, 'project');
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  try {
    mkdirSync(join(project, 'nested'), { recursive: true });
    assert.equal(spawnSync('git', ['init', project]).status, 0);
    writeFileSync(join(project, 'tracked.txt'), 'head version\n');
    writeFileSync(join(project, 'restored.txt'), 'stable\n');
    writeFileSync(join(project, 'gone.txt'), 'gone base\n');
    writeFileSync(join(project, 'nested/keep.txt'), 'keep\n');
    assert.equal(spawnSync('git', ['-C', project, 'add', '.']).status, 0);
    const commit = spawnSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture']);
    assert.equal(commit.status, 0, commit.stderr?.toString());
    writeFileSync(join(project, 'tracked.txt'), 'dirty baseline\n');
    writeFileSync(join(project, 'restored.txt'), 'local change\n');
    writeFileSync(join(project, 'user-added.txt'), 'user draft\n');

    process.env.AGY_ORCHESTRATOR_DATA_DIR = join(directory, 'data');
    const { worktree, baseline } = prepareCandidate(project);

    writeFileSync(join(worktree, 'tracked.txt'), 'dirty baseline\ncandidate line\n');
    writeFileSync(join(worktree, 'restored.txt'), 'stable\n');
    unlinkSync(join(worktree, 'gone.txt'));
    writeFileSync(join(worktree, 'new-in-candidate.txt'), 'fresh\n');
    writeFileSync(join(worktree, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0]));
    writeFileSync(join(worktree, 'bulk.txt'), Array.from({ length: 200 }, (_, index) => `bulk line ${index} padded`).join('\n') + '\n');

    const row = { id: 'task-1', project, run_directory: worktree, baseline_head: baseline.head };
    const result = taskDiff(row);
    const byName = new Map(result.changes.map(change => [change.name, change]));

    assert.equal(result.available, true);
    assert.deepEqual([...byName.keys()].sort(),
      ['bin.dat', 'bulk.txt', 'gone.txt', 'new-in-candidate.txt', 'restored.txt', 'tracked.txt']);
    assert.equal(byName.get('tracked.txt').status, 'modified');
    assert.equal(byName.get('restored.txt').status, 'modified');
    assert.equal(byName.get('gone.txt').status, 'deleted');
    assert.equal(byName.get('new-in-candidate.txt').status, 'added');
    assert.equal(byName.get('bin.dat').binary, true);
    assert.equal(result.complete, true);

    assert.match(result.diff, /\+candidate line/);
    assert.doesNotMatch(result.diff, /head version/);
    assert.match(result.diff, /-local change/);
    assert.match(result.diff, /\+stable/);
  } finally {
    process.env.AGY_ORCHESTRATOR_DATA_DIR = previous;
    if (previous === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('B→W diff pages by complete lines and keeps the original dirty bytes on disk', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-diff-')));
  const project = join(directory, 'project');
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  try {
    mkdirSync(project);
    assert.equal(spawnSync('git', ['init', project]).status, 0);
    writeFileSync(join(project, 'tracked.txt'), 'head version\n');
    assert.equal(spawnSync('git', ['-C', project, 'add', '.']).status, 0);
    const commit = spawnSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture']);
    assert.equal(commit.status, 0, commit.stderr?.toString());
    writeFileSync(join(project, 'tracked.txt'), 'dirty baseline\n');

    process.env.AGY_ORCHESTRATOR_DATA_DIR = join(directory, 'data');
    const { worktree, baseline } = prepareCandidate(project);
    writeFileSync(join(worktree, 'tracked.txt'), Array.from({ length: 300 }, (_, index) => `candidate ${index}`).join('\n') + '\n');
    const root = join(worktree, '..');
    const manifest = JSON.parse(readFileSync(join(root, 'baseline.json')));
    const entry = new Map(manifest.entries).get('tracked.txt');
    assert.ok(entry.blob, 'dirty baseline entry must carry a content reference');
    assert.equal(readFileSync(join(root, 'baseline', entry.blob), 'utf8'), 'dirty baseline\n');

    const row = { id: 'task-2', project, run_directory: worktree, baseline_head: baseline.head };
    const full = taskDiff(row, { limit: 32 * 1024 });
    assert.equal(full.truncated, false);
    const pages = [];
    let cursor = 0;
    for (let guard = 0; guard < 50; guard++) {
      const page = taskDiff(row, { cursor, limit: 1024 });
      pages.push(page.diff);
      cursor = page.nextCursor;
      if (!page.truncated) break;
    }
    assert.equal(cursor, full.totalLines);
    assert.equal(pages.join('\n'), full.diff);
    assert.deepEqual(pages.length > 1, true);

    assert.deepEqual(taskDiff({ project, run_directory: null }).available, false);
  } finally {
    process.env.AGY_ORCHESTRATOR_DATA_DIR = previous;
    if (previous === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
    rmSync(directory, { recursive: true, force: true });
  }
});
