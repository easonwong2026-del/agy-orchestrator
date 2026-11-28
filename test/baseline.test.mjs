import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureBaseline } from '../scripts/baseline.mjs';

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
