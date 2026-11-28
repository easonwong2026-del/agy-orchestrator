import { openState, projectRoot, settings } from './state.mjs';

const [command, path] = process.argv.slice(2);
if (process.argv.length !== 4 || !['enable', 'disable', 'status'].includes(command)) {
  console.error('用法：PLUGIN_DATA=/absolute/data node scripts/configure.mjs enable|disable|status /absolute/project');
  process.exit(2);
}

let db;
try {
  const project = projectRoot(path);
  db = openState();
  if (command !== 'status') {
    db.prepare(`INSERT INTO projects VALUES (?, ?, 1)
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
