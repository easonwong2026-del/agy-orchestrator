import { lstatSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';

function parentPaths(file) {
  const parts = file.split('/');
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

function directoryIdentity(project, name) {
  const path = join(project, name);
  let info;
  try {
    info = lstatSync(path, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isDirectory() || realpathSync(path) !== path) {
    throw new Error(`回写父路径不是实际目录或经过符号链接：${name}`);
  }
  return [info.dev, info.ino, info.birthtimeNs].map(String).join(':');
}

export function directoryPlan(project, changes) {
  const entries = new Map();
  for (const { name, before } of changes) {
    for (const parent of parentPaths(name)) {
      if (entries.has(parent)) continue;
      const identity = directoryIdentity(project, parent);
      if (!identity && before.kind !== 'missing') throw new Error(`原文件父目录已消失：${parent}`);
      entries.set(parent, { name: parent, identity, state: identity ? 'present' : 'planned' });
    }
  }
  return [...entries.values()];
}

export function prepareParents(project, file, entries, save) {
  for (const name of parentPaths(file)) {
    const entry = entries.get(name);
    const identity = directoryIdentity(project, name);
    if (entry.state !== 'planned') {
      if (!identity || identity !== entry.identity) throw new Error(`回写父目录身份已变化：${name}`);
      continue;
    }
    if (identity) throw new Error(`外部操作已创建计划中的回写目录：${name}`);
    entry.state = 'creating';
    save();
    mkdirSync(join(project, name));
    entry.identity = directoryIdentity(project, name);
    if (!entry.identity) throw new Error(`无法确认新目录身份：${name}`);
    entry.state = 'created';
    save();
  }
}

export function checkParents(project, file, entries) {
  for (const name of parentPaths(file)) {
    const entry = entries.get(name);
    if (entry && (!entry.identity || directoryIdentity(project, name) !== entry.identity)) {
      throw new Error(`回写父目录身份已变化：${name}`);
    }
  }
}

export function recoverDirectories(project, entries) {
  const remaining = [];
  for (const entry of [...entries.values()].reverse()) {
    if (!['creating', 'created'].includes(entry.state)) continue;
    try {
      const identity = directoryIdentity(project, entry.name);
      if (identity) {
        checkParents(project, entry.name, entries);
        // A crash between mkdir and the identity write leaves an ambiguous owner.
        if (entry.state !== 'created' || identity !== entry.identity || identity.endsWith(':0')) {
          throw new Error('目录归属无法确认。');
        }
        rmdirSync(join(project, entry.name));
      }
      entry.state = 'removed';
    } catch {
      remaining.push(entry.name);
    }
  }
  return remaining;
}
