import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { prepareCandidate } from '../scripts/candidate.mjs';
import { taskDiff } from '../scripts/diff.mjs';

const git = (project, ...args) => {
  const result = spawnSync('git', ['-C', project, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};

function repository(files) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-diff-')));
  const project = join(directory, 'project');
  mkdirSync(project);
  git(project, 'init');
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, name)), { recursive: true });
    writeFileSync(join(project, name), content);
  }
  git(project, 'add', '.');
  git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Fixture');
  return { directory, project };
}

function candidate(directory, project) {
  process.env.AGY_ORCHESTRATOR_DATA_DIR = join(directory, 'data');
  const prepared = prepareCandidate(project);
  const root = join(prepared.worktree, '..');
  const read = () => JSON.parse(readFileSync(join(root, 'baseline.json')));
  return {
    worktree: prepared.worktree, baseline: prepared.baseline, root,
    manifest: read, save: value => writeFileSync(join(root, 'baseline.json'), JSON.stringify(value)),
    row: { id: 'task-1', project, run_directory: prepared.worktree, baseline_head: prepared.baseline.head },
  };
}

function cleanup(directory, previous) {
  if (previous === undefined) delete process.env.AGY_ORCHESTRATOR_DATA_DIR;
  else process.env.AGY_ORCHESTRATOR_DATA_DIR = previous;
  rmSync(directory, { recursive: true, force: true });
}

test('B→W diff compares against the dirty baseline, not against HEAD', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'tracked.txt': 'head version\n', 'restored.txt': 'stable\n' });
  try {
    writeFileSync(join(project, 'tracked.txt'), 'dirty baseline\n');
    writeFileSync(join(project, 'restored.txt'), 'local change\n');
    const { worktree, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'tracked.txt'), 'dirty baseline\ncandidate line\n');
    writeFileSync(join(worktree, 'restored.txt'), 'stable\n');

    const result = taskDiff(row);
    const byName = new Map(result.changes.map(change => [change.name, change]));
    assert.equal(result.available, true);
    assert.equal(result.complete, true);
    assert.equal(byName.get('tracked.txt').status, 'modified');
    assert.equal(byName.get('restored.txt').status, 'modified');
    assert.match(result.diff, /\+candidate line/);
    assert.doesNotMatch(result.diff, /head version/);
    assert.match(result.diff, /-local change/);
    assert.match(result.diff, /\+stable/);
  } finally {
    cleanup(directory, previous);
  }
});

test('pages bind the candidate version and reject a changed candidate', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const lines = Array.from({ length: 2000 }, (_, index) => `candidate line ${index}`);
  const { directory, project } = repository({ 'tracked.txt': 'head version\n' });
  try {
    writeFileSync(join(project, 'tracked.txt'), 'dirty baseline\n');
    const { worktree, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'tracked.txt'), `${lines.join('\n')}\n`);

    const first = taskDiff(row, { limit: 1024 });
    assert.match(first.version, /^[a-f0-9]{64}$/);
    assert.equal(first.truncated, true);
    assert.equal(first.cursor, 0);

    let cursor = first.nextCursor;
    assert.notEqual(cursor, 0);
    const pages = [first.diff];
    let guard = 0;
    while (cursor < first.totalBytes && guard++ < 200) {
      const page = taskDiff(row, { cursor, limit: 1024, version: first.version });
      assert.equal(page.version, first.version);
      assert.notEqual(page.nextCursor, cursor);
      pages.push(page.diff);
      cursor = page.nextCursor;
    }
    assert.equal(Buffer.byteLength(pages.join('')), first.totalBytes);
    assert.match(pages.join(''), /\+candidate line 1999/);
    assert.equal(pages.length > 1, true);

    assert.throws(() => taskDiff(row, { cursor: first.nextCursor, limit: 1024 }), /version/);
    writeFileSync(join(worktree, 'tracked.txt'), 'different candidate\n');
    assert.throws(() => taskDiff(row, { cursor: first.nextCursor, limit: 1024, version: first.version }), /已变化/);
    writeFileSync(join(worktree, 'tracked.txt'), `${lines.join('\n')}\n`);
    assert.equal(taskDiff(row, { cursor: first.nextCursor, limit: 1024, version: first.version }).version, first.version);
  } finally {
    cleanup(directory, previous);
  }
});

test('a single long line is paged within the byte budget and stays complete', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'long.txt': 'short\n' });
  try {
    writeFileSync(join(project, 'long.txt'), 'dirty\n');
    const { worktree, row } = candidate(directory, project);
    const body = 'x'.repeat(1024 * 1024);
    writeFileSync(join(worktree, 'long.txt'), `${body}\n`);

    const first = taskDiff(row, { limit: 32 * 1024 });
    assert.equal(first.truncated, true);
    assert(Buffer.byteLength(JSON.stringify(first)) <= 32 * 1024 + 8 * 1024 + 4096,
      `response was ${Buffer.byteLength(JSON.stringify(first))} bytes`);
    assert(Buffer.byteLength(JSON.stringify(first.diff)) <= 32 * 1024);
    assert(Buffer.byteLength(first.diff) <= 32 * 1024);

    const pages = [first.diff];
    let cursor = first.nextCursor;
    let guard = 0;
    while (cursor < first.totalBytes && guard++ < 100) {
      const page = taskDiff(row, { cursor, limit: 32 * 1024, version: first.version });
      assert.equal(page.changes, undefined);
      assert.notEqual(page.nextCursor, cursor);
      pages.push(page.diff);
      cursor = page.nextCursor;
    }
    assert.equal(Buffer.byteLength(pages.join('')), first.totalBytes);
    assert.equal(pages.join('').includes(body), true);
    assert.equal(taskDiff(row, { limit: 32 * 1024 }).complete, true);
  } finally {
    cleanup(directory, previous);
  }
});

test('many small files keep the change list bounded without losing the count', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const many = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`many/file-${index}.txt`, 'head\n']));
  const { directory, project } = repository(many);
  try {
    for (const name of Object.keys(many)) writeFileSync(join(project, name), `dirty ${name}\n`);
    const { worktree, row } = candidate(directory, project);
    for (const name of Object.keys(many)) writeFileSync(join(worktree, name), `candidate ${name}\n`);

    const result = taskDiff(row, { limit: 32 * 1024 });
    assert.equal(result.changeCount, 120);
    assert.equal(result.changesTruncated, true);
    assert.equal(result.changes.length < 120, true);
    assert.equal(result.summary.modified, 120);
    assert(Buffer.byteLength(JSON.stringify(result)) <= 32 * 1024 + 8 * 1024 + 4096,
      `response was ${Buffer.byteLength(JSON.stringify(result))} bytes`);
    assert.notEqual(result.nextCursor, 0);
  } finally {
    cleanup(directory, previous);
  }
});

test('an external diff program cannot blank out or fake the comparison', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const previousDiff = process.env.GIT_EXTERNAL_DIFF;
  const { directory, project } = repository({ 'tracked.txt': 'head version\n' });
  try {
    writeFileSync(join(project, 'tracked.txt'), 'dirty baseline\n');
    const { worktree, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'tracked.txt'), 'candidate line\n');
    const silent = join(directory, 'silent-diff');
    writeFileSync(silent, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    process.env.GIT_EXTERNAL_DIFF = silent;

    const result = taskDiff(row);
    assert.equal(result.complete, true);
    assert.match(result.diff, /-dirty baseline/);
    assert.match(result.diff, /\+candidate line/);
  } finally {
    if (previousDiff === undefined) delete process.env.GIT_EXTERNAL_DIFF;
    else process.env.GIT_EXTERNAL_DIFF = previousDiff;
    cleanup(directory, previous);
  }
});

test('a degraded file does not hide healthy files, while integrity errors reject the read', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'legacy.txt': 'head version\n', 'healthy.txt': 'head version\n' });
  try {
    writeFileSync(join(project, 'legacy.txt'), 'dirty legacy\n');
    writeFileSync(join(project, 'healthy.txt'), 'dirty healthy\n');
    const { worktree, root, manifest, save, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'legacy.txt'), 'candidate legacy\n');
    writeFileSync(join(worktree, 'healthy.txt'), 'candidate healthy\n');
    const original = manifest();
    const blobOf = (document, name) => document.entries.find(([entry]) => entry === name)[1].blob;

    const legacy = structuredClone(original);
    delete legacy.entries.find(([name]) => name === 'legacy.txt')[1].blob;
    save(legacy);
    const degraded = taskDiff(row);
    assert.equal(degraded.complete, false);
    assert.match(degraded.changes.find(change => change.name === 'legacy.txt').reason, /未保存/);
    assert.equal(degraded.changes.find(change => change.name === 'healthy.txt').diffAvailable, true);
    assert.match(degraded.diff, /\+candidate healthy/);

    save(original);
    unlinkSync(join(root, 'baseline', blobOf(original, 'healthy.txt')));
    const unreadable = taskDiff(row);
    assert.equal(unreadable.complete, false);
    assert.match(unreadable.changes.find(change => change.name === 'healthy.txt').reason, /不可读/);
    assert.equal(unreadable.changes.find(change => change.name === 'legacy.txt').diffAvailable, true);

    save(original);
    writeFileSync(join(root, 'baseline', blobOf(original, 'healthy.txt')), 'tampered\n');
    assert.throws(() => taskDiff(row), /不一致/);
  } finally {
    cleanup(directory, previous);
  }
});

test('blob references and special paths stay inside the baseline directory', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ '中文 名称.txt': 'head version\n' });
  try {
    writeFileSync(join(project, '中文 名称.txt'), 'dirty\n');
    const { worktree, root, manifest, save, row } = candidate(directory, project);
    writeFileSync(join(worktree, '中文 名称.txt'), 'candidate\n');
    writeFileSync(join(worktree, 'odd\tname.txt'), 'odd\n');
    const readable = taskDiff(row);
    assert.equal(readable.complete, true);
    assert.match(readable.diff, /diff --git a\/中文 名称\.txt b\/中文 名称\.txt/);
    assert.match(readable.diff, /diff --git "a\/odd\\tname\.txt" "b\/odd\\tname\.txt"/);
    const document = manifest();
    const entry = document.entries.find(([name]) => name === '中文 名称.txt')[1];
    const original = entry.blob;
    entry.blob = '../../etc/passwd';
    save(document);
    assert.throws(() => taskDiff(row), /引用非法/);

    entry.blob = original;
    save(document);
    const path = join(root, 'baseline', original);
    const outside = join(directory, 'outside');
    writeFileSync(outside, 'dirty\n');
    unlinkSync(path);
    symlinkSync(outside, path);
    assert.throws(() => taskDiff(row), /不是常规文件/);
  } finally {
    cleanup(directory, previous);
  }
});

test('mode changes, executable additions and symlinks keep their Git type', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'mode.txt': 'same content\n' });
  try {
    chmodSync(join(project, 'mode.txt'), 0o755);
    const { worktree, row } = candidate(directory, project);
    chmodSync(join(worktree, 'mode.txt'), 0o644);
    writeFileSync(join(worktree, 'script.sh'), '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync('mode.txt', join(worktree, 'link.txt'));
    writeFileSync(join(worktree, 'bin.dat'), Buffer.from([0, 1, 2, 3]));

    const result = taskDiff(row);
    const byName = new Map(result.changes.map(change => [change.name, change]));
    assert.equal(result.complete, true);
    assert.equal(byName.get('mode.txt').status, 'modified');
    assert.match(result.diff, /old mode 100755\nnew mode 100644/);
    assert.match(result.diff, /new file mode 100755/);
    assert.match(result.diff, /new file mode 120000/);
    assert.match(result.diff, /\+mode\.txt/);
    assert.equal(byName.get('bin.dat').binary, true);
  } finally {
    cleanup(directory, previous);
  }
});

test('malformed or rebind base manifests are rejected instead of degraded', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'tracked.txt': 'head version\n' });
  try {
    writeFileSync(join(project, 'tracked.txt'), 'dirty\n');
    const { worktree, manifest, save, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'tracked.txt'), 'candidate\n');

    const document = manifest();
    document.entries = ['not-a-pair'];
    save(document);
    assert.throws(() => taskDiff(row), /格式非法/);

    save({ ...manifest(), head: 'f'.repeat(40) });
    assert.throws(() => taskDiff(row), /绑定不一致/);
  } finally {
    cleanup(directory, previous);
  }
});

test('oversized baseline content degrades only that file', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'big.bin': 'head\n', 'small.txt': 'head\n' });
  try {
    writeFileSync(join(project, 'big.bin'), Buffer.alloc(8 * 1024 * 1024 + 1, 97));
    writeFileSync(join(project, 'small.txt'), 'dirty small\n');
    const { worktree, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'big.bin'), Buffer.alloc(8 * 1024 * 1024 + 2, 98));
    writeFileSync(join(worktree, 'small.txt'), 'candidate small\n');

    const result = taskDiff(row);
    assert.equal(result.complete, false);
    assert.match(result.changes.find(change => change.name === 'big.bin').reason, /预算/);
    assert.equal(result.changes.find(change => change.name === 'small.txt').diffAvailable, true);
    assert.match(result.diff, /\+candidate small/);
  } finally {
    cleanup(directory, previous);
  }
});

test('the change list pages independently, stays bounded and keeps every entry readable', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`many/file-${index}.txt`, 'head\n']));
  const { directory, project } = repository(many);
  try {
    for (const name of Object.keys(many)) writeFileSync(join(project, name), `dirty ${name}\n`);
    const { worktree, row } = candidate(directory, project);
    for (const name of Object.keys(many)) writeFileSync(join(worktree, name), `candidate ${name}\n`);

    const first = taskDiff(row);
    assert.equal(first.changeCount, 60);
    assert.equal(first.changesCursor, 0);
    assert.equal(first.changesTruncated, true);
    const names = first.changes.map(change => change.name);
    const sizes = [Buffer.byteLength(JSON.stringify(first.changes))];
    let page = first;
    let guard = 0;
    while (page.changesTruncated && guard++ < 20) {
      page = taskDiff(row, { cursor: 0, changesCursor: page.changesNextCursor, version: first.version });
      assert.equal(page.version, first.version);
      assert.notEqual(page.changesCursor, page.changesNextCursor);
      names.push(...page.changes.map(change => change.name));
      sizes.push(Buffer.byteLength(JSON.stringify(page.changes)));
    }
    assert.equal(guard < 20, true);
    assert.deepEqual([...new Set(names)].sort(), Object.keys(many).sort());
    assert.equal(names.length, 60);
    assert.equal(Math.max(...sizes) <= 10 * 1024, true);
    assert.equal(page.changesTruncated, false);

    assert.throws(() => taskDiff(row, { changesCursor: 9999, version: first.version }), /位置无效/);
    assert.throws(() => taskDiff(row, { changesCursor: 0 }), /version/);
    writeFileSync(join(worktree, 'many/file-0.txt'), 'changed after the first read\n');
    assert.throws(() => taskDiff(row, { changesCursor: 1, version: first.version }), /已变化/);
  } finally {
    cleanup(directory, previous);
  }
});

test('binary and unreadable files stay listed with their status and reason', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'broken.txt': 'head\n' });
  try {
    writeFileSync(join(project, 'broken.txt'), 'dirty broken\n');
    const { worktree, root, manifest, save, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'broken.txt'), 'candidate broken\n');
    writeFileSync(join(worktree, 'bin.dat'), Buffer.from([0, 1, 2, 3]));

    const document = manifest();
    const blob = document.entries.find(([name]) => name === 'broken.txt')[1].blob;
    save(document);
    unlinkSync(join(root, 'baseline', blob));

    const result = taskDiff(row);
    const byName = new Map(result.changes.map(change => [change.name, change]));
    assert.equal(result.complete, false);
    assert.equal(result.changesTruncated, false);
    assert.equal(result.binaryChanges, 1);
    assert.equal(byName.get('bin.dat').binary, true);
    assert.equal(byName.get('bin.dat').diffAvailable, true);
    assert.equal(byName.get('broken.txt').diffAvailable, false);
    assert.match(byName.get('broken.txt').reason, /不可读/);
    assert.match(byName.get('broken.txt').after.fingerprint, /^[a-f0-9]{64}$/);
  } finally {
    cleanup(directory, previous);
  }
});

test('repeated reads at the same version render the same pages', () => {
  const previous = process.env.AGY_ORCHESTRATOR_DATA_DIR;
  const { directory, project } = repository({ 'tracked.txt': 'head\n' });
  try {
    writeFileSync(join(project, 'tracked.txt'), 'dirty\n');
    const { worktree, row } = candidate(directory, project);
    writeFileSync(join(worktree, 'tracked.txt'), 'candidate\n');
    writeFileSync(join(worktree, 'bin.dat'), Buffer.from([0, 1, 2, 3]));

    const first = taskDiff(row, { limit: 4096 });
    const second = taskDiff(row, { limit: 4096 });
    assert.equal(second.version, first.version);
    assert.equal(second.diff, first.diff);
    assert.deepEqual(second.changes, first.changes);
    assert.equal(second.nextCursor, first.nextCursor);
  } finally {
    cleanup(directory, previous);
  }
});
