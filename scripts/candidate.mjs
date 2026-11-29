import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, dirname, join, relative } from 'node:path';
import { captureBaseline } from './baseline.mjs';
import { dataDirectory } from './data-directory.mjs';
import { gitOutput } from './state.mjs';

function checkCheckout(project, head) {
  const tree = gitOutput(project, ['ls-tree', '-r', '-z', head], { maxBuffer: 8 * 1024 * 1024 });
  const data = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(tree);
  const paths = data.split('\0').filter(Boolean).map(entry => {
    if (entry.startsWith('160000 ')) throw new Error('当前候选初始化尚不支持含子模块的项目。');
    return entry.slice(entry.indexOf('\t') + 1);
  });
  if (!paths.length) return;
  const attributes = gitOutput(project, ['check-attr', '--source', head, '--stdin', '-z', 'filter'], {
    input: `${paths.join('\0')}\0`, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 12 * 1024 * 1024,
  });
  const fields = attributes.toString().split('\0');
  for (let i = 2; i < fields.length; i += 3) {
    if (!['unspecified', 'unset'].includes(fields[i])) {
      throw new Error(`候选检出需要未验证的 Git filter：${fields[i - 2]}`);
    }
  }
}

function lstat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

function inspectParent(root, file, create) {
  let path = root;
  const parent = dirname(file);
  if (parent === '.') return true;
  for (const segment of parent.split('/')) {
    path = join(path, segment);
    const current = lstat(path);
    if (current?.isDirectory()) continue;
    if (!create) return false;
    if (current) throw new Error(`候选路径的父目录类型冲突：${file}`);
    mkdirSync(path, { mode: 0o755 });
  }
  return true;
}

export function prepareCandidate(project, checkActive = () => {}) {
  checkActive();
  const baseline = captureBaseline(project);
  checkActive();
  checkCheckout(baseline.project, baseline.head);
  checkActive();
  const dataDir = dataDirectory();
  if (!dataDir || !isAbsolute(dataDir)) throw new Error('插件数据路径不可用。');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const storage = realpathSync(dataDir);
  const relativeData = relative(baseline.project, storage);
  if (!relativeData || (relativeData !== '..' && !relativeData.startsWith('../') && !isAbsolute(relativeData))) {
    throw new Error('候选目录必须位于项目工作树外的插件数据目录。');
  }

  const root = mkdtempSync(join(storage, 'candidate-'));
  const worktree = join(root, 'worktree');
  const git = (directory, ...args) => gitOutput(directory, [
    '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', 'worktree', ...args,
  ], { timeout: 20000 });
  let registered = false;
  try {
    git(baseline.project, 'add', '--detach', worktree, baseline.head);
    registered = true;
    checkActive();
    const removals = [...baseline.entries].sort(([a], [b]) => b.split('/').length - a.split('/').length);
    for (const [name, entry] of removals) {
      checkActive();
      if (!inspectParent(worktree, name, false)) continue;
      const destination = join(worktree, name);
      const existing = lstat(destination);
      if (existing && !existing.isDirectory()) unlinkSync(destination);
      if (existing?.isDirectory() && ['file', 'symlink'].includes(entry.kind)) {
        // Git only creates tracked content in the fresh candidate. Removing a non-empty directory would drop files.
        rmdirSync(destination);
      }
    }
    for (const [name, entry] of baseline.entries) {
      checkActive();
      if (entry.kind === 'missing') continue;
      inspectParent(worktree, name, true);
      const destination = join(worktree, name);
      if (entry.kind === 'directory' && !lstat(destination)) mkdirSync(destination, { mode: 0o755 });
      if (entry.kind === 'symlink') symlinkSync(entry.bytes, destination);
      if (entry.kind === 'file') {
        writeFileSync(destination, entry.bytes, { flag: 'wx', mode: entry.mode });
        chmodSync(destination, entry.mode);
      }
    }
    // Keep the original dirty content so a later B→W diff does not have to borrow HEAD content.
    const blobDirectory = join(root, 'baseline');
    mkdirSync(blobDirectory, { mode: 0o700 });
    const stored = new Set();
    const entries = [...baseline.entries].map(([name, { kind, fingerprint, mode, index, bytes }]) => {
      if (bytes && !stored.has(fingerprint)) {
        writeFileSync(join(blobDirectory, fingerprint), bytes, { flag: 'wx', mode: 0o600 });
        stored.add(fingerprint);
      }
      return [name, { kind, fingerprint, mode, index: index.toString('base64'), ...(bytes && { blob: fingerprint }) }];
    });
    writeFileSync(join(root, 'baseline.json'), JSON.stringify({ project: baseline.project, head: baseline.head,
      headName: baseline.headName, entries }), { flag: 'wx', mode: 0o600 });
    return { worktree, baseline };
  } catch (error) {
    try {
      if (registered || lstat(join(worktree, '.git'))) git(baseline.project, 'remove', '--force', worktree);
      if (lstat(worktree)) throw new Error('候选目录尚未清理。');
      rmdirSync(root);
    } catch {
      throw new Error(`候选初始化失败，保留目录以供核查：${root}`, { cause: error });
    }
    throw error;
  }
}
