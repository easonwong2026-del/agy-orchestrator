import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { gitOutput, projectRoot } from './state.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxBytes = 32 * 1024 * 1024;
const hex = bytes => createHash('sha256').update(bytes).digest('hex');
const knownPrivate = /^(?:\.env(?:\.|$)|\.git$|\.aws$|\.ssh$|\.codex$|\.codex-attachments$|(?:id_rsa|id_ecdsa|id_ed25519)(?:\.|$))|\.(?:pem|p12|pfx|key)$/i;

function metadata(project) {
  const head = gitOutput(project, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
  const headName = gitOutput(project, ['rev-parse', '--symbolic-full-name', 'HEAD'], { encoding: 'utf8' }).trim();
  const status = gitOutput(project, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--no-renames']);
  return { head, headName, status };
}

function statPath(path) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function sameStat(before, after) {
  return after && ['ino', 'dev', 'size', 'mode', 'mtimeNs', 'ctimeNs'].every(key => before[key] === after[key]);
}

export function snapshot(project, path, remaining = maxBytes) {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || knownPrivate.test(part))) {
    throw new Error(`脏路径包含受限或不可快照的内容：${path}`);
  }
  let parent = project;
  for (const dir of parts.slice(0, -1)) {
    parent = join(parent, dir);
    const stat = statPath(parent);
    if (!stat || stat.isFile() || stat.isSymbolicLink()) return { kind: 'missing' };
    if (!stat.isDirectory()) throw new Error(`脏路径的父目录类型不受支持：${path}`);
  }
  const fullPath = join(project, path);
  const before = statPath(fullPath);
  if (!before) return { kind: 'missing' };
  if (before.isDirectory()) return { kind: 'directory' };
  if (before.size > BigInt(remaining)) throw new Error('工作区脏增量超过快照预算。');
  if (before.isSymbolicLink()) {
    const bytes = readlinkSync(fullPath, { encoding: 'buffer' });
    if (bytes.length > remaining || !sameStat(before, statPath(fullPath))) throw new Error(`链接快照不完整：${path}`);
    return { kind: 'symlink', bytes, fingerprint: hex(bytes) };
  }
  if (!before.isFile()) throw new Error(`脏路径的文件类型不受支持：${path}`);
  const fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameStat(before, fstatSync(fd, { bigint: true }))) throw new Error(`快照期间文件发生变化：${path}`);
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset);
      if (count === 0) throw new Error(`快照期间文件被截短：${path}`);
      offset += count;
    }
    if (!sameStat(before, fstatSync(fd, { bigint: true })) || !sameStat(before, statPath(fullPath))) {
      throw new Error(`快照期间文件发生变化：${path}`);
    }
    return { kind: 'file', bytes, mode: Number(before.mode & 0o777n), fingerprint: hex(bytes) };
  } finally {
    closeSync(fd);
  }
}

export function captureBaseline(path) {
  const project = projectRoot(path);
  const first = metadata(project);
  const paths = new Map();
  const rows = decoder.decode(first.status).split('\0').filter(Boolean);
  for (const row of rows) {
    const status = row.slice(0, 2);
    if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(status)) throw new Error('存在未合并的索引条目。');
    paths.set(row.slice(3), status);
  }

  const entries = new Map();
  let remaining = maxBytes;
  for (const [name, status] of paths) {
    const index = gitOutput(project, ['ls-files', '--stage', '-z', '--', name]);
    const committed = gitOutput(project, ['ls-tree', '-z', first.head, '--', name]);
    if (index.subarray(0, 7).toString() === '160000 ' || committed.subarray(0, 7).toString() === '160000 ') {
      throw new Error(`尚不能重建脏子模块：${name}`);
    }
    const entry = snapshot(project, name, remaining);
    const attributes = gitOutput(project, ['check-attr', '-z', 'filter', '--', name]);
    if (attributes.subarray(-5).equals(Buffer.from('\0lfs\0'))
        || (entry.kind === 'file' && entry.bytes.subarray(0, 42).toString().startsWith('version https://git-lfs.github.com/spec/v1'))) {
      throw new Error(`尚不能重建 LFS 内容：${name}`);
    }
    const size = entry.bytes?.length ?? 0;
    remaining -= size;
    entries.set(name, { status, index, ...entry });
  }

  for (const [name, entry] of entries) {
    const current = snapshot(project, name, entry.bytes?.length ?? 0);
    const index = gitOutput(project, ['ls-files', '--stage', '-z', '--', name]);
    if (current.kind !== entry.kind || current.mode !== entry.mode || current.fingerprint !== entry.fingerprint || !entry.index.equals(index)) {
      throw new Error(`采集期间内容或索引发生变化：${name}`);
    }
  }
  const last = metadata(project);
  if (first.head !== last.head || first.headName !== last.headName || !first.status.equals(last.status)) {
    throw new Error('采集期间 HEAD 或脏路径清单发生变化。');
  }
  return { project, head: first.head, headName: first.headName, entries };
}
