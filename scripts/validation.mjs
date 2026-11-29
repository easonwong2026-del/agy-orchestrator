import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { reviewBinding } from './codex-review.mjs';

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function pathArguments(argv) {
  return argv.slice(1).map(arg => arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg);
}

function declaredExternalInputs(command) {
  const paths = command.externalInputs ?? [];
  if (pathArguments(command.argv).some(arg => isAbsolute(arg) && !paths.includes(arg))) {
    throw new Error('绝对路径参数必须登记为 externalInputs，候选内文件请使用相对路径。');
  }
  return paths;
}

function fileIdentity(stat) {
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].map(String);
}

function externalFingerprint(path) {
  const target = realpathSync(path);
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > 8n * 1024n * 1024n) throw new Error('外部验证输入必须是最多 8 MiB 的普通文件。');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw new Error('外部验证输入读取不完整。');
      offset += read;
    }
    const identity = fileIdentity(before);
    if (realpathSync(path) !== target || JSON.stringify(identity) !== JSON.stringify(fileIdentity(statSync(target, { bigint: true })))) {
      throw new Error('外部验证输入读取期间发生变化。');
    }
    return [path, target, identity, createHash('sha256').update(bytes).digest('hex')];
  } finally { closeSync(fd); }
}

export function saveTestRegistration(db, project, definition) {
  let command = null;
  if (definition !== null) {
    const { argv, inputs = [], externalInputs = [] } = definition ?? {};
    if (!Array.isArray(argv) || !argv.length || argv.length > 32 || typeof argv[0] !== 'string' || !isAbsolute(argv[0])
        || argv.some(arg => typeof arg !== 'string' || /[\x00-\x1f\x7f]/.test(arg))
        || Buffer.byteLength(JSON.stringify(argv)) > 4096 || !Array.isArray(inputs) || inputs.length > 32
        || inputs.some(path => typeof path !== 'string' || path.length > 512 || /[\x00-\x1f\x7f]/.test(path)
          || path.split('/').some(part => !part || part === '..' || part === '.'))
        || !Array.isArray(externalInputs) || externalInputs.length > 16
        || externalInputs.some(path => typeof path !== 'string' || !isAbsolute(path) || path.length > 1024 || /[\x00-\x1f\x7f]/.test(path))) {
      throw new Error('请登记绝对路径 argv 和工作树相对输入文件。');
    }
    const executable = realpathSync(argv[0]);
    if (!statSync(executable).isFile()) throw new Error('验证入口必须是可执行文件。');
    accessSync(executable, constants.X_OK);
    const value = { argv: [executable, ...argv.slice(1)], inputs: [...new Set(inputs)].sort(),
      externalInputs: [...new Set(externalInputs)].sort() };
    for (const path of declaredExternalInputs(value)) externalFingerprint(path);
    command = JSON.stringify(value);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO test_registrations (project, revision, command) VALUES (?, 1, ?)
      ON CONFLICT(project) DO UPDATE SET revision = test_registrations.revision + 1, command = excluded.command
      WHERE test_registrations.command IS NOT excluded.command`).run(project, command);
    if (command) db.prepare("UPDATE tasks SET requires_managed = 1 WHERE project = ? AND mode = 'fix' AND requires_managed = 0").run(project);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return registeredTest(db, project);
}

export function registeredTest(db, project) {
  const row = db.prepare('SELECT revision, command FROM test_registrations WHERE project = ?').get(project);
  return row?.command ? { revision: row.revision, ...JSON.parse(row.command) } : null;
}

export function testArgv(directory, command) {
  return ['/usr/bin/env', '-i', `HOME=${directory}`, `PATH=${dirname(command.argv[0])}:/usr/bin:/bin:/usr/sbin:/sbin`,
    'LANG=en_US.UTF-8', ...command.argv];
}

export function testEnvironment(row, executable, command) {
  const file = command.argv[0];
  if (realpathSync(file) !== file) throw new Error('测试入口已指向其他文件。');
  const external = declaredExternalInputs(command).map(externalFingerprint);
  const externalArguments = [];
  for (const arg of pathArguments(command.argv)) {
    if (!arg || isAbsolute(arg) || arg.startsWith('-')) continue;
    let target;
    try {
      target = realpathSync(resolve(row.run_directory, arg));
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG'].includes(error.code)) continue;
      throw error;
    }
    const fromCandidate = relative(row.run_directory, target);
    if (fromCandidate === '..' || fromCandidate.startsWith('../') || isAbsolute(fromCandidate)) {
      if (!external.some(([, path]) => path === target)) throw new Error('相对参数指向未登记的候选外文件。');
      externalArguments.push([arg, target]);
    }
  }
  return hash([reviewBinding(row.project, row.run_directory, executable), command.revision, testArgv(row.run_directory, command),
    fileIdentity(statSync(file, { bigint: true })), fileIdentity(statSync(executable, { bigint: true })),
    external, externalArguments, process.version, process.arch]);
}

export function noteReviewPage(db, taskId, page) {
  if (!page.available || !page.complete) return false;
  db.prepare(`INSERT INTO candidate_reviews(task_id, version) VALUES (?, ?)
    ON CONFLICT(task_id, version) DO NOTHING`).run(taskId, page.version);
  db.prepare(`UPDATE candidate_reviews SET
    diff_done = diff_done OR (? <= diff_cursor AND ? = 0),
    diff_cursor = CASE WHEN ? <= diff_cursor THEN MAX(diff_cursor, ?) ELSE diff_cursor END,
    files_done = files_done OR COALESCE((? <= files_cursor AND ? = 0), 0),
    files_cursor = CASE WHEN ? <= files_cursor THEN MAX(files_cursor, ?) ELSE files_cursor END
    WHERE task_id = ? AND version = ?`)
    .run(page.cursor, Number(page.truncated), page.cursor, page.nextCursor,
      page.changesCursor ?? null, page.changesTruncated === undefined ? null : Number(page.changesTruncated),
      page.changesCursor ?? null, page.changesNextCursor ?? 0, taskId, page.version);
  return reviewComplete(db, taskId, page.version);
}

export function reviewComplete(db, taskId, version) {
  return Boolean(db.prepare('SELECT 1 FROM candidate_reviews WHERE task_id = ? AND version = ? AND diff_done = 1 AND files_done = 1')
    .get(taskId, version));
}
