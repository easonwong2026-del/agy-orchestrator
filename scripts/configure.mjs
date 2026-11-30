import { capabilities } from './doctor.mjs';
import { activePlanSettings, savePreference } from './execution-plan.mjs';
import { manualRelease } from './control.mjs';
import { authorizeApply } from './integration.mjs';
import { openState, projectRoot, settings } from './state.mjs';
import { registeredTest, saveTestRegistration } from './validation.mjs';

const argv = process.argv.slice(2);
const command = argv[0];
const args = argv.slice(1);
const flags = new Set(args.filter(value => value.startsWith('--')));
const positional = args.filter(value => !value.startsWith('--'));
const projects = ['enable', 'disable', 'status', 'confirm-review', 'confirm-fix', 'confirm-takeover',
  'set-test', 'clear-test', 'test-registration', 'authorize-apply', 'release-control'];
const usage = `用法：PLUGIN_DATA=/absolute/data node scripts/configure.mjs <command>
  enable|disable|status /absolute/project
  confirm-review|confirm-fix|confirm-takeover /absolute/project /absolute/codex
  set-default codex|claude|codebuddy [/absolute/project]
  plan|reset-default [/absolute/project]
  set-test /absolute/project '{"argv":["/absolute/executable"],"inputs":[]}'
  clear-test|test-registration /absolute/project
  authorize-apply /absolute/project TASK_ID VERIFICATION_VERSION
  release-control /absolute/project REF VERSION 'reason' [--allow-unverified]`;

function fail(message = '参数无效。') {
  console.error(`${message}\n${usage}`);
  process.exit(2);
}

function expect(count, { min = count, max = count } = {}) {
  if (positional.length < min || positional.length > max) fail('位置参数数量不正确。');
}

function onlyFlags(...allowed) {
  for (const flag of flags) if (!allowed.includes(flag)) fail(`不支持选项：${flag}`);
}

if (!command || ![...projects, 'set-default', 'reset-default', 'plan'].includes(command)) fail('请选择有效命令。');

if (['enable', 'disable', 'status', 'clear-test', 'test-registration'].includes(command)) {
  onlyFlags();
  expect(1);
} else if (['confirm-review', 'confirm-fix', 'confirm-takeover', 'set-test'].includes(command)) {
  onlyFlags();
  expect(2);
} else if (command === 'set-default') {
  onlyFlags();
  expect(2, { min: 1, max: 2 });
  if (!['codex', 'claude', 'codebuddy'].includes(positional[0])) fail('执行端必须是 codex、claude 或 codebuddy。');
} else if (command === 'reset-default' || command === 'plan') {
  onlyFlags();
  expect(1, { min: 0, max: 1 });
} else if (command === 'authorize-apply') {
  onlyFlags();
  expect(3);
  if (!/^[a-f0-9]{64}$/.test(positional[2])) fail('核验版本必须是 SHA-256。');
} else if (command === 'release-control') {
  onlyFlags('--allow-unverified');
  expect(4);
  if (!/^[a-zA-Z0-9_.:-]{1,200}$/.test(positional[1])) fail('占用引用格式无效。');
  if (!/^[1-9]\d*$/.test(positional[2]) || !Number.isSafeInteger(Number(positional[2]))) fail('占用版本必须是正整数。');
  if (!positional[3]?.trim() || positional[3].trim().length > 500 || /[\r\n\0]/.test(positional[3])) {
    fail('请记录单行人工处理原因（1–500 字）。');
  }
}

function updateAuthority(db, project, codex, kind) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (kind === 'takeover') {
      // Takeover capability is a separate opt-in. It must not invalidate the
      // review/fix authorization revision that candidates are bound to.
      db.prepare(`INSERT INTO projects (project, enabled, revision, takeover_path, takeover_version)
        VALUES (?, 0, 1, ?, ?)
        ON CONFLICT(project) DO UPDATE SET takeover_path = excluded.takeover_path,
          takeover_version = excluded.takeover_version
        WHERE projects.takeover_path IS NOT excluded.takeover_path
          OR projects.takeover_version IS NOT excluded.takeover_version`)
        .run(project, codex.path, codex.version);
    } else {
      const updated = db.prepare(`INSERT INTO projects (project, enabled, revision, review_path, review_version, fix_enabled)
        VALUES (?, 1, 1, ?, ?, ?)
        ON CONFLICT(project) DO UPDATE SET enabled = 1, revision = projects.revision + 1,
        review_path = excluded.review_path, review_version = excluded.review_version, fix_enabled = excluded.fix_enabled
        WHERE projects.enabled <> 1 OR projects.review_path IS NOT excluded.review_path
          OR projects.review_version IS NOT excluded.review_version OR projects.fix_enabled <> excluded.fix_enabled`)
        .run(project, codex.path, codex.version, Number(kind === 'fix'));
      if (updated.changes) db.prepare(`UPDATE tasks SET stop = 1, state = CASE WHEN state = 'unknown' THEN state ELSE 'stopping' END
        WHERE project = ? AND state IN ('preparing', 'running', 'stopping', 'unknown')`).run(project);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

let db;
try {
  const path = command === 'set-default' ? positional[1] : positional[0];
  const project = path === undefined ? undefined : projectRoot(path);
  db = openState();
  if (command === 'release-control') {
    console.log(JSON.stringify(manualRelease(db, { project, ref: positional[1], version: Number(positional[2]),
      reason: positional[3], allowUnverified: flags.has('--allow-unverified') }), null, 2));
  } else if (command === 'authorize-apply') {
    console.log(JSON.stringify(authorizeApply(db, project, positional[1], positional[2]), null, 2));
  } else if (['set-test', 'clear-test', 'test-registration'].includes(command)) {
    const definition = command === 'set-test' ? JSON.parse(positional[1]) : null;
    if (command === 'set-test' && !definition) throw new Error('请提供验证命令定义。');
    const registration = command === 'test-registration' ? registeredTest(db, project)
      : saveTestRegistration(db, project, definition);
    console.log(JSON.stringify({ project, registration }, null, 2));
  } else if (command === 'set-default') {
    savePreference(db, project, positional[0]);
  } else if (command === 'reset-default') {
    savePreference(db, project, null);
  } else if (command === 'plan') {
    // Read-only: fall through to the plan output below.
  } else if (command === 'status') {
    // Read-only.
  } else if (['confirm-review', 'confirm-fix', 'confirm-takeover'].includes(command)) {
    process.env.AGY_CODEX_PATH = positional[1];
    const codex = capabilities().codex;
    if (!codex.path || !codex.version) throw new Error('无法确认指定 Codex 的路径和版本。');
    if (command !== 'confirm-takeover' && !codex.execParameters) throw new Error('无法确认指定 Codex 的执行参数。');
    if (command === 'confirm-takeover' && !codex.takeoverParameters) {
      throw new Error('该 Codex 未提供可确认的交互式 resume 参数，接管能力保持关闭。');
    }
    updateAuthority(db, project, codex,
      command === 'confirm-review' ? 'review' : command === 'confirm-fix' ? 'fix' : 'takeover');
  } else {
    db.prepare(`INSERT INTO projects (project, enabled, revision) VALUES (?, ?, 1)
      ON CONFLICT(project) DO UPDATE SET enabled = excluded.enabled, revision = projects.revision + 1
      WHERE projects.enabled <> excluded.enabled`).run(project, Number(command === 'enable'));
    db.prepare(`UPDATE tasks SET stop = 1, state = CASE WHEN state = 'unknown' THEN state ELSE 'stopping' END
      WHERE project = ? AND state IN ('preparing', 'running', 'stopping')`).run(project);
  }
  if (!['set-test', 'clear-test', 'test-registration', 'authorize-apply', 'release-control'].includes(command)) {
    const profile = project ? settings(db, project) : undefined;
    console.log(JSON.stringify({ ...profile, ...activePlanSettings(db, profile) }, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  db?.close();
}
