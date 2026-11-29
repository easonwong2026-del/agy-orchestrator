import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { captureBaseline, snapshot } from './baseline.mjs';
import { executable } from './doctor.mjs';
import { gitOutput, projectRoot } from './state.mjs';

const budget = 8 * 1024 * 1024;       // per-file read limit
const pageLimit = 32 * 1024;          // diff bytes per page
const metaLimit = 8 * 1024;           // change list bytes per response
const renderLimit = 4 * 1024 * 1024;  // total rendered diff
const reasonLimit = 300;
const fingerprint = /^[0-9a-f]{64}$/;
const missing = { kind: 'missing' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bound = text => String(text).replace(/\s+/g, ' ').slice(0, reasonLimit);

function same(left, right) {
  return left.kind === right.kind && left.fingerprint === right.fingerprint
    && Boolean(left.mode & 0o111) === Boolean(right.mode & 0o111);
}

function describe({ kind, mode, bytes, fingerprint: hash }) {
  return { kind, mode: mode ?? null, bytes: bytes?.length ?? null, fingerprint: hash ?? null };
}

function headEntry(project, head, name) {
  const row = gitOutput(project, ['ls-tree', '-z', head, '--', name], { maxBuffer: 256 * 1024 })
    .toString('utf8').replace(/\0$/, '');
  if (!row) return missing;
  const match = /^(100644|100755|120000) blob ([0-9a-f]+)\t/.exec(row);
  if (!match) throw new Error('基线中的路径类型尚不支持差异读取');
  const bytes = gitOutput(project, ['cat-file', 'blob', match[2]], { maxBuffer: budget });
  return { kind: match[1] === '120000' ? 'symlink' : 'file', mode: Number.parseInt(match[1], 8), bytes, fingerprint: sha(bytes) };
}

// The manifest and its content files are plugin-owned. This guards a locally edited or damaged
// manifest, not an MCP caller: tool arguments never reach a blob path.
function readBlob(directory, entry, name) {
  if (typeof entry.blob !== 'string' || !fingerprint.test(entry.blob)) throw new Error(`基线内容引用非法：${name}`);
  let descriptor;
  try {
    descriptor = openSync(join(directory, entry.blob), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (['ENOENT', 'EACCES'].includes(error.code)) return { reason: `基线内容不可读（${error.code}）` };
    throw new Error(`基线内容不是常规文件：${name}`);
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`基线内容不是常规文件：${name}`);
    if (stat.size > budget) return { reason: '基线内容超过单文件读取预算' };
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset);
      if (count === 0) break;
      offset += count;
    }
    return { bytes: bytes.subarray(0, offset) };
  } finally {
    closeSync(descriptor);
  }
}

function baselineSource(row) {
  const root = dirname(row.run_directory);
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(join(root, 'baseline.json')));
  } catch {
    throw new Error('候选基线清单不可读或已损坏。');
  }
  if (!baseline || baseline.project !== row.project || baseline.head !== row.baseline_head
      || !Array.isArray(baseline.entries) || projectRoot(row.run_directory) !== row.run_directory) {
    throw new Error('候选与原工作树的基线绑定不一致。');
  }
  if (!baseline.entries.every(entry => Array.isArray(entry) && entry.length === 2
      && typeof entry[0] === 'string' && entry[1] && typeof entry[1] === 'object')) {
    throw new Error('候选基线清单格式非法。');
  }
  return { baseline, entries: new Map(baseline.entries), blobs: join(root, 'baseline') };
}

function beforeEntry(project, source, name) {
  const stored = source.entries.get(name);
  if (!stored) {
    try {
      return { entry: headEntry(project, source.baseline.head, name) };
    } catch (error) {
      return { entry: missing, failed: true, reason: bound(`无法读取基线内容：${error.message}`) };
    }
  }
  if (!['file', 'symlink'].includes(stored.kind)) return { entry: stored };
  if (typeof stored.fingerprint !== 'string' || !fingerprint.test(stored.fingerprint)) {
    return { integrity: `基线清单缺少有效指纹：${name}` };
  }
  if (!stored.blob) return { entry: { ...stored, bytes: null }, reason: '基线未保存该路径的原始内容，只记录了指纹' };
  const read = readBlob(source.blobs, stored, name);
  if (read.reason) return { entry: { ...stored, bytes: null }, reason: read.reason };
  if (sha(read.bytes) !== stored.fingerprint) return { integrity: `基线内容与其指纹不一致：${name}` };
  return { entry: { ...stored, bytes: read.bytes } };
}

function materialize(path, entry) {
  mkdirSync(dirname(path), { recursive: true });
  if (entry.kind === 'symlink') {
    symlinkSync(entry.bytes, path);
    return;
  }
  writeFileSync(path, entry.bytes, { mode: 0o600 });
  chmodSync(path, entry.mode & 0o111 ? 0o755 : 0o644);
}

const quoted = /[\u0000-\u001f\u007f"\\]/;
function quotePath(name) {
  if (!quoted.test(name)) return name;
  return `"${name.replace(/[\u0000-\u001f\u007f"\\]/g, character => ({
    '\n': '\\n', '\t': '\\t', '"': '\\"', '\\': '\\\\',
  }[character] ?? `\\${character.charCodeAt(0).toString(8).padStart(3, '0')}`))}"`;
}

function unified(name, before, after) {
  const git = executable('git');
  if (!git) throw new Error('当前宿主环境找不到 Git。');
  const directory = mkdtempSync(join(tmpdir(), 'agy-diff-'));
  try {
    const removed = before.kind === 'missing';
    const added = after.kind === 'missing';
    if (!removed) materialize(join(directory, 'a', ...name.split('/')), before);
    if (!added) materialize(join(directory, 'b', ...name.split('/')), after);
    // Drop GIT_* so an external diff, textconv or locale cannot reshape the structured output.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(env, { LC_ALL: 'C', LANG: 'C' });
    const result = spawnSync(git, ['-c', 'color.ui=false', '-c', 'core.quotepath=false',
      'diff', '--no-index', '--no-color', '--no-prefix', '--no-ext-diff', '--no-textconv', '-U3', '--',
      removed ? '/dev/null' : `a/${name}`, added ? '/dev/null' : `b/${name}`],
    { cwd: directory, env, encoding: 'utf8', maxBuffer: budget, timeout: 10000 });
    // Exit 1 means "differences found"; anything else is a real failure.
    if (result.error) throw new Error(bound(`Git 差异命令失败：${result.error.message}`));
    if (![0, 1].includes(result.status)) throw new Error(bound(result.stderr?.trim() || 'Git 差异命令失败'));
    const text = (result.stdout ?? '').replace(/\n+$/, '');
    if (!text) return '';
    const lines = text.split('\n');
    const body = lines[0]?.startsWith('diff --git') ? lines.slice(1) : lines;
    return [`diff --git ${quotePath(`a/${name}`)} ${quotePath(`b/${name}`)}`, ...body].join('\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Bound a page by its serialized size so JSON escaping cannot inflate it past the budget.
function pageOf(buffer, cursor, limit) {
  let end = Math.min(cursor + limit, buffer.length);
  while (end > cursor && end < buffer.length && (buffer[end] & 0xc0) === 0x80) end -= 1;
  let text = buffer.subarray(cursor, end).toString('utf8');
  while (text && Buffer.byteLength(JSON.stringify(text)) - 2 > limit) {
    text = text.slice(0, Math.floor(text.length * 0.9));
    if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
    end = cursor + Buffer.byteLength(text);
  }
  return { text, next: end };
}

function changePage(changes, cursor) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > changes.length) throw new Error('文件清单读取位置无效。');
  const list = [];
  let bytes = 0;
  for (let index = cursor; index < changes.length; index += 1) {
    const size = Buffer.byteLength(JSON.stringify(changes[index])) + 1;
    if (list.length && bytes + size > metaLimit) break;
    list.push(changes[index]);
    bytes += size;
  }
  return { list, next: cursor + list.length, truncated: cursor + list.length < changes.length };
}

function versionOf(head, changes, rendered) {
  // The rendered text is part of the digest, so a changed render at the same file state
  // invalidates old cursors instead of silently shifting page boundaries.
  return sha(JSON.stringify([head, rendered, changes.map(change => (change.status === 'unknown'
    ? [change.name, change.status]
    : [change.name, change.before.kind, change.before.mode, change.before.fingerprint,
      change.after.kind, change.after.mode, change.after.fingerprint]))]));
}

export function taskDiff(row, { cursor = 0, limit = pageLimit, version, changesCursor } = {}) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('差异读取位置无效。');
  if (typeof limit !== 'number' || !Number.isFinite(limit)) throw new Error('差异分页大小无效。');
  if (version !== undefined && (typeof version !== 'string' || !fingerprint.test(version))) throw new Error('差异版本无效。');
  const pageSize = Math.min(Math.max(Math.floor(limit), 1024), pageLimit);
  if (!row.run_directory || !row.baseline_head) {
    return { available: false, reason: '该任务不在隔离候选中运行，没有 B→W 差异。' };
  }
  const source = baselineSource(row);
  const current = captureBaseline(row.run_directory);
  if (current.head !== source.baseline.head) throw new Error('候选 HEAD 已变化，差异与登记基线不一致。');
  const names = [...new Set([...source.entries.keys(), ...current.entries.keys()])].sort();
  const changes = [];
  let rendered = '';
  for (const name of names) {
    const resolved = beforeEntry(row.project, source, name);
    if (resolved.integrity) throw new Error(resolved.integrity);
    if (resolved.failed) {
      changes.push({ name, status: 'unknown', diffAvailable: false, reason: resolved.reason });
      continue;
    }
    const before = resolved.entry;
    let after;
    try {
      after = current.entries.get(name) ?? snapshot(row.run_directory, name, budget);
    } catch (error) {
      changes.push({ name, status: 'unknown', diffAvailable: false, reason: bound(error.message) });
      continue;
    }
    if (same(before, after)) continue;
    const status = before.kind === 'missing' ? 'added' : after.kind === 'missing' ? 'deleted'
      : before.kind !== after.kind ? 'typechange' : 'modified';
    const record = { name, status, before: describe(before), after: describe(after) };
    changes.push(record);
    if (resolved.reason) {
      Object.assign(record, { diffAvailable: false, reason: resolved.reason });
      continue;
    }
    if (!['file', 'symlink'].includes(before.kind) && !['file', 'symlink'].includes(after.kind)) {
      Object.assign(record, { diffAvailable: false, reason: '此路径类型尚未提供文本差异' });
      continue;
    }
    if (rendered.length >= renderLimit) {
      Object.assign(record, { diffAvailable: false, reason: '累计差异渲染已达到上限' });
      continue;
    }
    try {
      const text = unified(name, before, after);
      if (!text) {
        Object.assign(record, { diffAvailable: false, reason: 'Git 未返回可解释的差异输出' });
        continue;
      }
      rendered += `${text}\n`;
      Object.assign(record, { diffAvailable: true, binary: /^Binary files /m.test(text) });
    } catch (error) {
      Object.assign(record, { diffAvailable: false, reason: bound(error.message) });
    }
  }
  const digest = versionOf(source.baseline.head, changes, rendered);
  if (version !== undefined && version !== digest) throw new Error('候选内容已变化，请从 cursor 0 重新读取差异。');
  if ((cursor > 0 || changesCursor !== undefined) && version === undefined) {
    throw new Error('续页需要提供首次读取返回的 version。');
  }
  const buffer = Buffer.from(rendered, 'utf8');
  if (cursor > buffer.length) throw new Error('差异读取位置超出当前内容。');
  const slice = pageOf(buffer, cursor, pageSize);
  const summary = changes.reduce((counts, change) => ({ ...counts, [change.status]: (counts[change.status] ?? 0) + 1 }), {});
  // The file list follows the first read or an explicit changesCursor, so later diff pages stay small.
  const page = cursor === 0 || changesCursor !== undefined ? changePage(changes, changesCursor ?? 0) : null;
  return {
    available: true,
    version: digest,
    baseline: { head: source.baseline.head, headName: source.baseline.headName },
    changeCount: changes.length,
    binaryChanges: changes.filter(change => change.binary).length,
    summary,
    changes: page?.list,
    changesCursor: page ? changesCursor ?? 0 : undefined,
    changesNextCursor: page?.next,
    changesTruncated: page?.truncated,
    complete: changes.every(change => change.diffAvailable !== false),
    diff: slice.text,
    cursor,
    nextCursor: slice.next,
    truncated: slice.next < buffer.length,
    totalBytes: buffer.length,
  };
}
