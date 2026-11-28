import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { capabilities } from './doctor.mjs';
import { openState, projectRoot, settings } from './state.mjs';

const active = "'preparing', 'running', 'stopping', 'unknown'";
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const owner = randomUUID();
const workers = new Set();
let db;

export function closeWorkers() {
  if (workers.size) {
    try {
      state().prepare(`UPDATE tasks SET stop = 1, state = 'stopping' WHERE owner = ? AND state IN ('preparing', 'running')`).run(owner);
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

function view(row) {
  const orphaned = row.owner !== owner && ['preparing', 'running', 'stopping'].includes(row.state);
  return {
    taskId: row.id, runId: row.id, project: row.project, mode: 'review',
    workspace: row.workspace, runDirectory: row.run_directory, baselineHead: row.baseline_head,
    state: orphaned ? 'unknown' : row.state,
    outcome: row.state === 'awaiting_review' ? 'pending_host_review' : 'unconfirmed',
    verification: 'unverified', deadline: new Date(row.deadline).toISOString(),
    settingsVersion: row.revision, codexVersion: row.codex_version,
    evidence: row.evidence ? JSON.parse(row.evidence) : null,
  };
}

function start({ project: path, requestId, goal, workspace = 'source' }) {
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) {
    throw new Error('requestId 必须由 8–100 个字母、数字、下划线或连字符组成。');
  }
  if (typeof goal !== 'string' || !goal.trim() || Buffer.byteLength(goal) > 16 * 1024) {
    throw new Error('请提供非空任务说明，最大 16 KiB。');
  }
  if (!['source', 'candidate'].includes(workspace)) throw new Error('workspace 必须是 source 或 candidate。');
  const project = projectRoot(path);
  const digest = createHash('sha256').update(goal).digest('hex');
  const database = state();
  const find = database.prepare('SELECT * FROM tasks WHERE project = ? AND request_id = ?');
  const reuse = row => {
    if (row.digest !== digest || row.workspace !== workspace) throw new Error('此请求 ID 已用于不同任务说明或工作区。');
    return view(row);
  };
  const previous = find.get(project, requestId);
  if (previous) return reuse(previous);
  if (!settings(database, project).enabled) throw new Error('该工作树尚未启用 Codex 只读任务。');
  const codex = capabilities().codex;
  const id = randomUUID();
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
    const confirmed = profile.confirmedReview;
    if (!codex.execParameters || (confirmed
      ? (confirmed.path !== codex.path || confirmed.version !== codex.version)
      : !codex.operatorReviewOptIn)) {
      throw new Error('Codex 只读行为尚未确认，或确认的路径及版本与此宿主不符。');
    }
    const running = database.prepare(`SELECT project FROM tasks WHERE state IN (${active})`).all();
    if (running.length >= 2 || running.some(row => row.project === project)) {
      throw new Error('工作树已有活动或未知任务，或已达到两个并发任务的上限。');
    }
    database.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state, workspace)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?)`)
      .run(id, project, requestId, digest, owner, profile.version, codex.version, Date.now() + 20 * 60 * 1000, workspace);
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
  return view(task(current.project, current.taskId));
}

const project = { type: 'string', description: 'Absolute path to the active Git worktree.' };
const taskId = { type: 'string' };

function tool(description, properties, run, required = Object.keys(properties)) {
  return { description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, run };
}

export const taskTools = {
  get_settings: tool('Read fixed Codex settings for the active Git worktree.', { project }, args => settings(state(), projectRoot(args.project))),
  start_task: tool('Submit an authorized, read-only engineering review asynchronously.', {
    project, requestId: { type: 'string' }, goal: { type: 'string' },
    workspace: { type: 'string', enum: ['source', 'candidate'], description: 'Review the current worktree or a new isolated copy. Defaults to source.' },
  }, start, ['project', 'requestId', 'goal']),
  get_task: tool('Read task status and bounded evidence.', { project, taskId }, get),
  get_result: tool('Read available execution evidence and verification status.', { project, taskId }, get),
  cancel_task: tool('Record a stop request for an active task.', { project, taskId }, cancel),
};
