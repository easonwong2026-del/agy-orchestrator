import { capabilities } from './doctor.mjs';
import { openState, projectRoot, settings } from './state.mjs';

const [command, path, codexPath] = process.argv.slice(2);
if ((command === 'confirm-review' && process.argv.length !== 5)
    || (command !== 'confirm-review' && (process.argv.length !== 4 || !['enable', 'disable', 'status'].includes(command)))) {
  console.error('用法：PLUGIN_DATA=/absolute/data node scripts/configure.mjs enable|disable|status /absolute/project\n'
    + '只读探针通过后：PLUGIN_DATA=/absolute/data node scripts/configure.mjs confirm-review /absolute/project /absolute/codex');
  process.exit(2);
}

let db;
try {
  const project = projectRoot(path);
  db = openState();
  if (command === 'confirm-review') {
    process.env.AGY_CODEX_PATH = codexPath;
    const codex = capabilities().codex;
    if (!codex.path || !codex.version || !codex.execParameters) throw new Error('无法确认指定 Codex 的路径、版本和参数。');
    db.prepare(`INSERT INTO projects (project, enabled, revision, review_path, review_version) VALUES (?, 1, 1, ?, ?)
      ON CONFLICT(project) DO UPDATE SET enabled = 1, revision = projects.revision + 1,
      review_path = excluded.review_path, review_version = excluded.review_version
      WHERE projects.enabled <> 1 OR projects.review_path IS NOT excluded.review_path
        OR projects.review_version IS NOT excluded.review_version`).run(project, codex.path, codex.version);
  } else if (command !== 'status') {
    db.prepare(`INSERT INTO projects (project, enabled, revision) VALUES (?, ?, 1)
      ON CONFLICT(project) DO UPDATE SET enabled = excluded.enabled, revision = projects.revision + 1
      WHERE projects.enabled <> excluded.enabled`).run(project, Number(command === 'enable'));
  }
  console.log(JSON.stringify(settings(db, project), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  db?.close();
}
