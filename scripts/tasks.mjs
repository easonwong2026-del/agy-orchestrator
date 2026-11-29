import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { reviewBinding, sessionIdPattern } from './codex-review.mjs';
import { taskDiff } from './diff.mjs';
import { capabilities } from './doctor.mjs';
import { integrationResult, integrationTools } from './integration.mjs';
import { groupState, taskEvents } from './progress.mjs';
import { gitOutput, openState, projectRoot, settings } from './state.mjs';

const active = "'preparing', 'running', 'stopping', 'unknown'";
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const owner = randomUUID();
const workers = new Set();
let db;

export function closeWorkers() {
  if (db) {
    try {
      state().prepare(`UPDATE tasks SET stop = 1, state = 'stopping' WHERE owner = ? AND state IN ('preparing', 'running')`).run(owner);
      state().prepare("UPDATE tasks SET stop = 1 WHERE id IN (SELECT task_id FROM integrations WHERE pid = ? AND state = 'applying')")
        .run(process.pid);
    } catch {
      console.error('无法为连接内任务记录断连停止。');
    }
  }
  for (const worker of workers) if (worker.connected) worker.disconnect();
}

function state() {
  return db ??= openState();
}

function task(project, id) {
  const row = state().prepare('SELECT * FROM tasks WHERE project = ? AND id = ?').get(project, id);
  if (!row) throw new Error('当前工作树中找不到指定任务。');
  return row;
}

function recordedState(row) {
  if (row.owner === owner || !['preparing', 'running', 'stopping'].includes(row.state)) return row.state;
  if (row.runner_pid && Date.now() - row.heartbeat_at < 6000) {
    try { process.kill(row.runner_pid, 0); return row.state; } catch { /* The recording is older than the process. */ }
  }
  if (row.state === 'preparing' && row.created_at && Date.now() - row.created_at < 3000) return 'preparing';
  return 'unknown';
}

function view(row) {
  const status = recordedState(row);
  const integration = row.mode === 'fix' ? integrationResult(state().prepare('SELECT id, state, journal FROM integrations WHERE task_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(row.id)) : null;
  return {
    taskId: row.id, runId: row.id, project: row.project, mode: row.mode,
    title: row.title ?? (row.mode === 'fix' ? '候选修复' : 'Codex 只读检查'),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    parentTaskId: row.parent_id, workflowId: row.workflow_id ?? row.id,
    workspace: row.workspace, runDirectory: row.run_directory, baselineHead: row.baseline_head,
    state: status,
    outcome: row.state === 'awaiting_review' ? 'pending_host_review' : 'unconfirmed',
    verification: row.verification ? JSON.parse(row.verification) : 'unverified', deadline: new Date(row.deadline).toISOString(),
    integration, stopRequested: row.stop === 1,
    settingsVersion: row.revision, codexVersion: row.codex_version,
    evidence: row.evidence ? JSON.parse(row.evidence) : null,
  };
}

function start({ project: path, requestId, goal, title, workspace = 'source', parentTaskId = null, mode = 'review' }) {
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) {
    throw new Error('requestId 必须由 8–100 个字母、数字、下划线或连字符组成。');
  }
  if (typeof goal !== 'string' || !goal.trim() || Buffer.byteLength(goal) > 16 * 1024) {
    throw new Error('请提供非空任务说明，最大 16 KiB。');
  }
  if (title !== undefined && (Buffer.byteLength(title) > 240 || /[\r\n\0]/.test(title))) throw new Error('标题须为不超过 240 字节的单行文字。');
  if (!['source', 'candidate'].includes(workspace)) throw new Error('workspace 必须是 source 或 candidate。');
  const project = projectRoot(path);
  const parent = parentTaskId ? task(project, parentTaskId) : null;
  if (parent) workspace = parent.workspace;
  if (!['review', 'fix'].includes(mode) || (mode === 'fix' && (!parent || workspace !== 'candidate'))) {
    throw new Error('仅绑定隔离候选的续聊可显式切换为 fix。');
  }
  const digest = createHash('sha256').update(goal).digest('hex');
  const database = state();
  const find = database.prepare('SELECT * FROM tasks WHERE project = ? AND request_id = ?');
  const reuse = row => {
    if (row.digest !== digest || row.workspace !== workspace || row.parent_id !== parentTaskId || row.mode !== mode) {
      throw new Error('此请求 ID 已用于不同任务说明、工作区或续聊目标。');
    }
    return view(row);
  };
  const previous = find.get(project, requestId);
  if (previous) return reuse(previous);
  if (!settings(database, project).enabled) throw new Error('该工作树尚未启用 Codex 只读任务。');
  const codex = capabilities().codex;
  const id = randomUUID();
  const workflowId = parent?.workflow_id ?? id;
  const now = Date.now();
  const workflowDeadline = parent?.workflow_deadline ?? now + 60 * 60 * 1000;
  const deadline = Math.min(workflowDeadline, now + 20 * 60 * 1000);
  database.exec('BEGIN IMMEDIATE');
  try {
    const existing = find.get(project, requestId);
    if (existing) {
      const result = reuse(existing);
      database.exec('COMMIT');
      return result;
    }
    const profile = settings(database, project);
    if (!profile.enabled) throw new Error('该工作树已停用。');
    if (mode === 'fix' && !profile.fixEnabled) throw new Error('此项目尚未单独确认候选修复权限。');
    const confirmed = profile.confirmedReview;
    if (!codex.execParameters || (confirmed
      ? (confirmed.path !== codex.path || confirmed.version !== codex.version)
      : !codex.operatorReviewOptIn)) {
      throw new Error('Codex 只读行为尚未确认，或确认的路径及版本与此宿主不符。');
    }
    let session = null;
    if (parent) {
      const prior = task(project, parentTaskId);
      session = prior.evidence ? JSON.parse(prior.evidence).sessionId : null;
      if (!codex.resumeParameters || prior.state !== 'awaiting_review' || prior.stop || !sessionIdPattern.test(session ?? '') || !prior.binding) {
        throw new Error('指定任务没有可安全续聊的 Codex 会话。');
      }
      if (prior.revision !== profile.version || prior.codex_version !== codex.version
          || projectRoot(prior.run_directory) !== prior.run_directory
          || (prior.workspace === 'candidate' && gitOutput(prior.run_directory, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== prior.baseline_head)
          || reviewBinding(project, prior.run_directory, codex.path) !== prior.binding) {
        throw new Error('Codex 设置、配置或绑定的工作树发生变化，续聊受阻。');
      }
      const { count } = database.prepare('SELECT COUNT(*) AS count FROM tasks WHERE workflow_id = ?').get(workflowId);
      if (deadline <= Date.now() || count >= 8) throw new Error('原目标的时间或 CLI 运行次数预算已用尽。');
    }
    const running = database.prepare(`SELECT project FROM tasks WHERE state IN (${active})`).all();
    const integration = database.prepare("SELECT 1 FROM integrations WHERE project = ? AND state IN ('applying', 'needs_recovery')").get(project);
    if (integration || running.length >= 2 || running.some(row => row.project === project)) {
      throw new Error('工作树已有活动或未知任务，或已达到两个并发任务的上限。');
    }
    database.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state,
      workspace, parent_id, session_target, binding, run_directory, baseline_head, workflow_id, workflow_deadline, mode, title)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, project, requestId, digest, owner, profile.version, codex.version, deadline, workspace, parentTaskId,
        session, parent?.binding ?? null, parent?.run_directory ?? null, parent?.baseline_head ?? null, workflowId, workflowDeadline, mode, title?.trim() || null);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  const markUnknown = () => {
    try {
      database.prepare(`UPDATE tasks SET state = 'unknown'
        WHERE id = ? AND state IN ('preparing', 'running', 'stopping')`).run(id);
    } catch {
      console.error('无法记录 runner 退出状态。');
    }
  };
  try {
    const process = fork(worker, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] });
    workers.add(process);
    process.on('error', markUnknown);
    process.on('close', () => {
      workers.delete(process);
      markUnknown();
    });
    process.send({ id, goal, codexPath: codex.path }, error => { if (error) markUnknown(); });
  } catch {
    markUnknown();
  }
  return view(task(project, id));
}

function get({ project, taskId }) {
  if (typeof taskId !== 'string') throw new Error('请提供任务 ID。');
  return view(task(projectRoot(project), taskId));
}

function cancel(args) {
  const current = get(args);
  state().prepare(`UPDATE tasks SET stop = 1, state = CASE WHEN state = 'unknown' THEN state ELSE 'stopping' END
    WHERE id = ? AND state IN (${active})`).run(current.taskId);
  state().prepare(`UPDATE tasks SET stop = 1 WHERE id = ? AND state = 'awaiting_review' AND mode = 'fix'
    AND NOT EXISTS (SELECT 1 FROM integrations WHERE task_id = ? AND state = 'applied')`).run(current.taskId, current.taskId);
  return view(task(current.project, current.taskId));
}

function recover({ project: path, taskId }) {
  const project = projectRoot(path);
  const row = task(project, taskId);
  if (recordedState(row) !== 'unknown') return view(row);
  if (!row.cli_pid || !row.runner_pid) throw new Error('这条旧记录没有完整的进程证据，需要本机确认。');
  try {
    process.kill(row.runner_pid, 0);
    throw new Error('原执行器仍存在，请稍后重新检查。');
  } catch (error) { if (error.code !== 'ESRCH') throw error; }
  const cleanup = groupState(row.cli_pid);
  if (!['group_absent', 'zombies_only'].includes(cleanup)) throw new Error('原进程组仍有活动成员，保留占用。');
  const evidence = row.evidence ? JSON.parse(row.evidence) : {};
  const completed = evidence.exitCode === 0 && evidence.nativeTerminal === 'turn.completed' && !evidence.outputIncomplete
    && !evidence.stopReason && sessionIdPattern.test(evidence.sessionId ?? '') && (!row.session_target || row.session_target === evidence.sessionId);
  const next = row.stop ? 'cancelled' : completed ? 'awaiting_review' : 'interrupted';
  state().prepare(`UPDATE tasks SET state = ?, evidence = ? WHERE id = ? AND state = ? AND runner_pid = ? AND cli_pid = ?`)
    .run(next, JSON.stringify({ ...evidence, processCleanup: cleanup }), taskId, row.state, row.runner_pid, row.cli_pid);
  return view(task(project, taskId));
}

const project = { type: 'string', description: 'Absolute path to the active Git worktree.' };
const taskId = { type: 'string' };
const title = { type: 'string', description: 'Short task title for the panel. Leave out credentials and raw source text.' };

function listTasks({ project: path, limit = 20 }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30) throw new Error('任务列表大小须为 1 至 30。');
  const project = projectRoot(path);
  const rows = state().prepare(`SELECT t.*, (SELECT state FROM integrations WHERE task_id = t.id ORDER BY rowid DESC LIMIT 1) AS integration_state
    FROM tasks t WHERE project = ? ORDER BY
    (state IN ('preparing','running','stopping','unknown')) DESC, rowid DESC LIMIT ?`).all(project, limit);
  return { project, settings: settings(state(), project), tasks: rows.map(row => ({ taskId: row.id, mode: row.mode,
    title: row.title ?? (row.mode === 'fix' ? '候选修复' : 'Codex 只读检查'), state: recordedState(row), workspace: row.workspace,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null, integration: row.integration_state })) };
}

export function dashboard({ project: selected }) {
  if (selected) return listTasks({ project: selected });
  const projects = state().prepare('SELECT project, enabled FROM projects ORDER BY enabled DESC, project LIMIT 100').all();
  return { projects: projects.map(({ project, enabled }) => ({ project, enabled: Boolean(enabled) })) };
}

function tool(description, properties, run, required = Object.keys(properties)) {
  return { description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, run };
}

export const taskTools = {
  ...integrationTools(state),
  get_settings: tool('Read fixed Codex settings for the active Git worktree.', { project }, args => settings(state(), projectRoot(args.project))),
  start_task: tool('Run a legacy isolated read-only review when explicitly requested. For normal delegation use open_terminal.', {
    project, title, requestId: { type: 'string' }, goal: { type: 'string' },
    workspace: { type: 'string', enum: ['source', 'candidate'], description: 'Review the current worktree or a new isolated copy. Defaults to source.' },
  }, start, ['project', 'requestId', 'goal']),
  resume_task: tool('Resume exactly the recorded Codex session. Default read-only. Use fix only for explicitly authorized candidate edits.', {
    project, taskId, title, requestId: { type: 'string' }, goal: { type: 'string' }, mode: { type: 'string', enum: ['review', 'fix'] },
  }, ({ taskId: parentTaskId, ...args }) => start({ ...args, parentTaskId }), ['project', 'taskId', 'requestId', 'goal']),
  get_task: tool('Read task status and bounded evidence.', { project, taskId }, get),
  get_result: tool('Read execution evidence and, for an isolated candidate, the real B→W diff. '
    + 'The diff and the change list page independently: use cursor/nextCursor for the diff and changesCursor/changesNextCursor for the list, '
    + 'always with the same version, which is rejected once the candidate or its rendering changes. '
    + 'Treat a review as passed only when complete is true, changesTruncated is false, and every page has been read.', {
    project, taskId, diff: { type: 'boolean' }, cursor: { type: 'number' }, limit: { type: 'number' },
    changesCursor: { type: 'number' }, version: { type: 'string' },
  }, args => {
    const project = projectRoot(args.project);
    const row = task(project, args.taskId);
    const current = view(row);
    return args.diff ? { ...current, ...taskDiff({ ...row, project }, { cursor: args.cursor, limit: args.limit,
      changesCursor: args.changesCursor, version: args.version }) } : current;
  }, ['project', 'taskId']),
  list_tasks: tool('Show recent tasks, including current active runs, for the selected Git worktree.',
    { project, limit: { type: 'number' } }, listTasks, ['project']),
  read_events: tool('Read a task timeline from the optional after cursor.', { project, taskId, after: { type: 'number' } }, args => {
    const current = get(args);
    return { taskId: current.taskId, state: current.state, ...taskEvents(state(), current.taskId, args.after) };
  }, ['project', 'taskId']),
  list_projects: { ...tool('Show configured worktrees in the local task panel.', {}, dashboard), _meta: { ui: { visibility: ['app'] } } },
  cancel_task: tool('Record a stop request for an active task.', { project, taskId }, cancel),
  recover_task: tool('Recheck the recorded, exited runner and release a task only if its CLI group has no active processes.', { project, taskId }, recover),
};
