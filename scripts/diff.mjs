import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { captureBaseline, snapshot } from './baseline.mjs';
import { executable } from './doctor.mjs';
import { gitOutput, projectRoot } from './state.mjs';

const budget = 8 * 1024 * 1024;
const pageLimit = 32 * 1024;
const renderLimit = 4 * 1024 * 1024;
const missing = { kind: 'missing' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function same(left, right) {
  return left.kind === right.kind && left.fingerprint === right.fingerprint
    && Boolean(left.mode & 0o111) === Boolean(right.mode & 0o111);
}

function describe({ kind, mode, bytes, fingerprint }) {
  return { kind, mode: mode ?? null, bytes: bytes?.length ?? null, fingerprint: fingerprint ?? null };
}

function headEntry(project, head, name) {
  const row = gitOutput(project, ['ls-tree', '-z', head, '--', name], { maxBuffer: 256 * 1024 })
    .toString('utf8').replace(/\0$/, '');
  if (!row) return missing;
  const match = /^(100644|100755|120000) blob ([0-9a-f]+)\t/.exec(row);
  if (!match) throw new Error(`此路径在基线中的类型尚不支持差异读取：${name}`);
  const bytes = gitOutput(project, ['cat-file', 'blob', match[2]], { maxBuffer: budget });
  return { kind: match[1] === '120000' ? 'symlink' : 'file', mode: Number.parseInt(match[1], 8), bytes, fingerprint: sha(bytes) };
}

function baselineSource(row) {
  const root = dirname(row.run_directory);
  const baseline = JSON.parse(readFileSync(join(root, 'baseline.json')));
  if (baseline.project !== row.project || baseline.head !== row.baseline_head || projectRoot(row.run_directory) !== row.run_directory) {
    throw new Error('候选与原工作树的基线绑定不一致。');
  }
  return { baseline, entries: new Map(baseline.entries), blobs: join(root, 'baseline') };
}

function beforeEntry(project, source, name) {
  const stored = source.entries.get(name);
  if (!stored) return { entry: headEntry(project, source.baseline.head, name) };
  if (!['file', 'symlink'].includes(stored.kind)) return { entry: stored };
  if (!stored.blob) return { entry: { ...stored, bytes: null }, reason: '基线未保存该路径的原始内容，只记录了指纹。' };
  const bytes = readFileSync(join(source.blobs, stored.blob));
  if (sha(bytes) !== stored.fingerprint) throw new Error(`基线内容与其指纹不一致：${name}`);
  return { entry: { ...stored, bytes } };
}

function unified(name, before, after) {
  const git = executable('git');
  if (!git) throw new Error('当前宿主环境找不到 Git。');
  const directory = mkdtempSync(join(tmpdir(), 'agy-diff-'));
  try {
    const removed = before.kind === 'missing';
    const added = after.kind === 'missing';
    if (!removed) {
      const path = join(directory, 'a', ...name.split('/'));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, before.bytes, { mode: 0o600 });
    }
    if (!added) {
      const path = join(directory, 'b', ...name.split('/'));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, after.bytes, { mode: 0o600 });
    }
    const result = spawnSync(git, ['diff', '--no-index', '--no-color', '--no-prefix', '-U3', '--',
      removed ? '/dev/null' : `a/${name}`, added ? '/dev/null' : `b/${name}`],
    { cwd: directory, encoding: 'utf8', maxBuffer: budget, timeout: 10000 });
    if (![0, 1].includes(result.status)) throw new Error(result.stderr?.trim() || 'Git 差异命令失败。');
    const text = (result.stdout ?? '').replace(/\n+$/, '');
    if (!text) return '';
    const lines = text.split('\n');
    return [`diff --git a/${name} b/${name}`, ...(lines[0]?.startsWith('diff --git') ? lines.slice(1) : lines)].join('\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function slice(lines, cursor, limit) {
  let index = Math.min(cursor, lines.length);
  const out = [];
  let bytes = 0;
  while (index < lines.length && bytes < limit) {
    const size = Buffer.byteLength(lines[index]) + 1;
    if (out.length && bytes + size > limit) break;
    out.push(lines[index]);
    bytes += size;
    index += 1;
  }
  return { text: out.join('\n'), next: index };
}

export function taskDiff(row, { cursor = 0, limit = pageLimit } = {}) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('差异读取位置无效。');
  if (typeof limit !== 'number' || !Number.isFinite(limit)) throw new Error('差异分页大小无效。');
  const page = Math.min(Math.max(Math.floor(limit), 1024), pageLimit);
  if (!row.run_directory || !row.baseline_head) {
    return { available: false, reason: '该任务不在隔离候选中运行，没有 B→W 差异。' };
  }
  const source = baselineSource(row);
  const current = captureBaseline(row.run_directory);
  if (current.head !== source.baseline.head) throw new Error('候选 HEAD 已变化，差异与登记基线不一致。');
  const names = [...new Set([...source.entries.keys(), ...current.entries.keys()])].sort();
  const changes = [];
  const omitted = [];
  let rendered = '';
  for (const name of names) {
    const { entry: before, reason } = beforeEntry(row.project, source, name);
    const after = current.entries.get(name) ?? snapshot(row.run_directory, name, budget);
    if (same(before, after)) continue;
    const status = before.kind === 'missing' ? 'added' : after.kind === 'missing' ? 'deleted'
      : before.kind !== after.kind ? 'typechange' : 'modified';
    const record = { name, status, before: describe(before), after: describe(after) };
    changes.push(record);
    if (reason) {
      Object.assign(record, { diffAvailable: false, reason });
      continue;
    }
    if (!['file', 'symlink'].includes(before.kind) && !['file', 'symlink'].includes(after.kind)) {
      Object.assign(record, { diffAvailable: false, reason: '此路径类型尚未提供文本差异。' });
      continue;
    }
    if (rendered.length >= renderLimit) {
      omitted.push(name);
      continue;
    }
    try {
      const text = unified(name, before, after);
      rendered += text ? `${text}\n` : '';
      Object.assign(record, { diffAvailable: true, binary: /^Binary files /m.test(text) });
    } catch (error) {
      Object.assign(record, { diffAvailable: false, reason: error.message });
    }
  }
  const lines = rendered ? rendered.replace(/\n$/, '').split('\n') : [];
  if (cursor > lines.length) throw new Error('差异读取位置超出当前内容。');
  const pageLines = slice(lines, cursor, page);
  return {
    available: true,
    baseline: { head: source.baseline.head, headName: source.baseline.headName },
    changes,
    complete: omitted.length === 0 && changes.every(change => change.diffAvailable !== false),
    omitted,
    diff: pageLines.text,
    cursor,
    nextCursor: pageLines.next,
    truncated: pageLines.next < lines.length,
    totalLines: lines.length,
  };
}
