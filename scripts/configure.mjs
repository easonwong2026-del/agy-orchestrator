import { capabilities } from './doctor.mjs';
import { activePlanSettings, savePreference } from './execution-plan.mjs';
import { inspectControl, releaseControl } from './control.mjs';
import { authorizeApply } from './integration.mjs';
import { openState, projectRoot, settings } from './state.mjs';
import { registeredTest, saveTestRegistration } from './validation.mjs';

const [command, first, second, ...extra] = process.argv.slice(2);
const confirm = ['confirm-review', 'confirm-fix'].includes(command);
const setDefault = command === 'set-default';
const planCommand = setDefault || ['reset-default', 'plan'].includes(command);
const testCommand = ['set-test', 'clear-test', 'test-registration'].includes(command);
const applyCommand = command === 'authorize-apply';
const releaseCommand = command === 'release-control';
if ((applyCommand ? (!first || !second || extra.length !== 1 || !/^[a-f0-9]{64}$/.test(extra[0])) : extra.length)
    || (releaseCommand && (!first || !second || extra.length !== 1 || !/^\d+$/.test(extra[0])))
    || (confirm && (!first || !second))
    || (planCommand && (setDefault ? !first : second !== undefined))
    || (testCommand && (!first || (command === 'set-test' ? !second : second !== undefined)))
    || (!applyCommand && !confirm && !planCommand && !testCommand
      && (!['enable', 'disable', 'status'].includes(command) || !first || second !== undefined))) {
  console.error('用法：PLUGIN_DATA=/absolute/data node scripts/configure.mjs enable|disable|status /absolute/project\n'
    + '对应权限探针通过后：PLUGIN_DATA=/absolute/data node scripts/configure.mjs confirm-review|confirm-fix /absolute/project /absolute/codex\n'
    + '执行偏好：node scripts/configure.mjs set-default codex|claude|codebuddy [/absolute/project]\n'
    + '查询及清除：node scripts/configure.mjs plan|reset-default [/absolute/project]\n'
    + '验证命令：node scripts/configure.mjs set-test /absolute/project \'{"argv":["/absolute/executable"],"inputs":[]}\'\n'
    + '查询及清除：node scripts/configure.mjs test-registration|clear-test /absolute/project\n'
    + '回写授权：node scripts/configure.mjs authorize-apply /absolute/project TASK_ID VERIFICATION_VERSION\n'
    + '人工解除占用：node scripts/configure.mjs release-control /absolute/project REF VERSION');
  process.exit(2);
}

function updateAuthority(db, project) {
  let codex;
  if (confirm) {
    process.env.AGY_CODEX_PATH = second;
    codex = capabilities().codex;
    if (!codex.path || !codex.version || !codex.execParameters) throw new Error('无法确认指定 Codex 的路径、版本和参数。');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const updated = confirm ? db.prepare(`INSERT INTO projects (project, enabled, revision, review_path, review_version, fix_enabled)
      VALUES (?, 1, 1, ?, ?, ?)
      ON CONFLICT(project) DO UPDATE SET enabled = 1, revision = projects.revision + 1,
      review_path = excluded.review_path, review_version = excluded.review_version, fix_enabled = excluded.fix_enabled
      WHERE projects.enabled <> 1 OR projects.review_path IS NOT excluded.review_path
        OR projects.review_version IS NOT excluded.review_version OR projects.fix_enabled <> excluded.fix_enabled`)
      .run(project, codex.path, codex.version, Number(command === 'confirm-fix'))
      : db.prepare(`INSERT INTO projects (project, enabled, revision) VALUES (?, ?, 1)
        ON CONFLICT(project) DO UPDATE SET enabled = excluded.enabled, revision = projects.revision + 1
        WHERE projects.enabled <> excluded.enabled`).run(project, Number(command === 'enable'));
    if (updated.changes) db.prepare(`UPDATE tasks SET stop = 1, state = CASE WHEN state = 'unknown' THEN state ELSE 'stopping' END
      WHERE project = ? AND state IN ('preparing', 'running', 'stopping', 'unknown')`).run(project);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

let db;
try {
  const path = setDefault ? second : first;
  const project = path === undefined ? undefined : projectRoot(path);
  db = openState();
  if (releaseCommand) {
    const version = Number(extra[0]);
    const before = inspectControl(db, project);
    if (!before) throw new Error('该工作树没有占用记录。');
    if (before.ref !== second || before.version !== version) throw new Error('占用引用或版本不匹配，拒绝解除。');
    const released = releaseControl(db, { project, ref: second, version });
    console.log(JSON.stringify({ project, released, released_record: before }, null, 2));
  } else if (applyCommand) {
    console.log(JSON.stringify(authorizeApply(db, project, second, extra[0]), null, 2));
  } else if (testCommand) {
    const definition = command === 'set-test' ? JSON.parse(second) : null;
    if (command === 'set-test' && !definition) throw new Error('请提供验证命令定义。');
    const registration = command === 'test-registration' ? registeredTest(db, project)
      : saveTestRegistration(db, project, definition);
    console.log(JSON.stringify({ project, registration }, null, 2));
  } else if (planCommand) {
    if (command !== 'plan') savePreference(db, project, setDefault ? first : null);
  } else if (command !== 'status') {
    updateAuthority(db, project);
  }
  if (!testCommand && !applyCommand) {
    const profile = project ? settings(db, project) : undefined;
    console.log(JSON.stringify({ ...profile, ...activePlanSettings(db, profile) }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  db?.close();
}
