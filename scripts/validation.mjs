import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { reviewBinding } from './codex-review.mjs';

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function saveTestRegistration(db, project, definition) {
  let command = null;
  if (definition !== null) {
    const { argv, inputs = [] } = definition ?? {};
    if (!Array.isArray(argv) || !argv.length || argv.length > 32 || typeof argv[0] !== 'string' || !isAbsolute(argv[0])
        || argv.some(arg => typeof arg !== 'string' || /[\x00-\x1f\x7f]/.test(arg))
        || Buffer.byteLength(JSON.stringify(argv)) > 4096 || !Array.isArray(inputs) || inputs.length > 32
        || inputs.some(path => typeof path !== 'string' || path.length > 512 || /[\x00-\x1f\x7f]/.test(path)
          || path.split('/').some(part => !part || part === '..' || part === '.'))) {
      throw new Error('请登记绝对路径 argv 和工作树相对输入文件。');
    }
    const executable = realpathSync(argv[0]);
    if (!statSync(executable).isFile()) throw new Error('验证入口必须是可执行文件。');
    accessSync(executable, constants.X_OK);
    command = JSON.stringify({ argv: [executable, ...argv.slice(1)], inputs: [...new Set(inputs)].sort() });
  }
  db.prepare(`INSERT INTO test_registrations (project, revision, command) VALUES (?, 1, ?)
    ON CONFLICT(project) DO UPDATE SET revision = test_registrations.revision + 1, command = excluded.command
    WHERE test_registrations.command IS NOT excluded.command`).run(project, command);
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
  const identity = path => {
    const stat = statSync(path, { bigint: true });
    return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].map(String);
  };
  return hash([reviewBinding(row.project, row.run_directory, executable), command.revision, testArgv(row.run_directory, command),
    identity(file), identity(executable), process.version, process.arch]);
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
