import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureBaseline } from '../scripts/baseline.mjs';
import { prepareCandidate } from '../scripts/candidate.mjs';

test('dirty baseline records working contents, the original index, and NUL-delimited paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-baseline-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git('init', '-b', 'main');
    for (const file of ['both', 'deleted', 'clean']) writeFileSync(join(root, file), 'committed\n');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture');
    writeFileSync(join(root, 'both'), 'staged\n');
    git('add', 'both');
    writeFileSync(join(root, 'both'), 'working\n');
    unlinkSync(join(root, 'deleted'));
    mkdirSync(join(root, 'new'));
    writeFileSync(join(root, 'new', 'odd[1]\n文'), 'untracked\n');
    symlinkSync('/outside/target', join(root, 'link'));

    const baseline = captureBaseline(root);
    assert.equal(baseline.head, git('rev-parse', 'HEAD').toString().trim());
    assert.equal(baseline.headName, 'refs/heads/main');
    assert.equal(baseline.entries.has('clean'), false);
    assert.equal(baseline.entries.get('both').bytes.toString(), 'working\n');
    assert.equal(git('show', ':both').toString(), 'staged\n');
    assert.deepEqual(baseline.entries.get('both').index, git('ls-files', '--stage', '-z', '--', 'both'));
    assert.equal(baseline.entries.get('deleted').kind, 'missing');
    assert.equal(baseline.entries.get('new/odd[1]\n文').bytes.toString(), 'untracked\n');
    assert.equal(baseline.entries.get('link').kind, 'symlink');
    assert.equal(baseline.entries.get('link').bytes.toString(), '/outside/target');

    writeFileSync(join(root, 'both'), 'changed\n');
    assert.notEqual(captureBaseline(root).entries.get('both').fingerprint, baseline.entries.get('both').fingerprint);
    writeFileSync(join(root, '.env'), 'fixture=secret\n');
    assert.throws(() => captureBaseline(root), /受限或不可快照/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('candidate overlays dirty files without touching the original index or traversing a replaced link', () => {
  const parent = mkdtempSync(join(tmpdir(), 'agy-candidate-'));
  const project = join(parent, 'source');
  const outside = join(parent, 'outside');
  const data = join(parent, 'data');
  const previousData = process.env.PLUGIN_DATA;
  const git = (...args) => execFileSync('git', ['-C', project, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    mkdirSync(project);
    mkdirSync(outside);
    const sentinel = join(outside, 'target');
    writeFileSync(sentinel, 'outside\n');
    git('init');
    symlinkSync(outside, join(project, 'pivot'));
    writeFileSync(join(project, 'both'), 'committed\n');
    writeFileSync(join(project, 'deleted'), 'committed\n');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture');
    unlinkSync(join(project, 'pivot'));
    mkdirSync(join(project, 'pivot'));
    writeFileSync(join(project, 'pivot', 'target'), 'inside\n');
    writeFileSync(join(project, 'both'), 'staged\n');
    git('add', 'both');
    writeFileSync(join(project, 'both'), 'working\n');
    unlinkSync(join(project, 'deleted'));

    process.env.PLUGIN_DATA = data;
    const { worktree, baseline } = prepareCandidate(project);
    assert.equal(readFileSync(join(worktree, 'both'), 'utf8'), 'working\n');
    assert.equal(readFileSync(join(worktree, 'pivot', 'target'), 'utf8'), 'inside\n');
    assert.equal(readFileSync(sentinel, 'utf8'), 'outside\n');
    assert.throws(() => readFileSync(join(worktree, 'deleted')), { code: 'ENOENT' });
    assert.equal(git('show', ':both').toString(), 'staged\n');
    assert.equal(git('rev-parse', 'HEAD').toString().trim(), baseline.head);
    git('worktree', 'remove', '--force', worktree);
    writeFileSync(join(project, '.gitattributes'), 'filtered filter=external\n');
    writeFileSync(join(project, 'filtered'), 'checked in\n');
    git('add', '.gitattributes', 'filtered');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Attribute');
    assert.throws(() => prepareCandidate(project), /候选检出需要未验证的 Git filter/);
  } finally {
    if (previousData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = previousData;
    rmSync(parent, { recursive: true, force: true });
  }
});
