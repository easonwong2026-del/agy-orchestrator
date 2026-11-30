import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { reviewBinding, sessionIdPattern } from './codex-review.mjs';
import { taskDiff } from './diff.mjs';
import { acquireControl, assertControl, inspectControl, reconcileControls, releaseControl, retainControl, transferControl } from './control.mjs';
import { cancelTaskDispatches, findDispatchByRequest, insertDispatch } from './dispatch.mjs';
import { capabilities } from './doctor.mjs';
import { activePlanSettings, backendInput, requireCodex, resolvePlan, reviewAuthorization, setSessionPin, taskPlan } from './execution-plan.mjs';
import { integrationResult, integrationTools } from './integration.mjs';
import { isProcess, parseProcessRecord, pidAlive, processGroupState, processRecord } from './process-ownership.mjs';
import { groupState, taskEvents } from './progress.mjs';
import { gitOutput, openState, projectRoot, settings } from './state.mjs';
import { taskProcessLive, takeoverControlForTask, takeoverTools, takeoverView } from './takeover.mjs';
import { sessionView } from './terminal.mjs';
import { latestSemanticReview, noteReviewPage, recordSemanticReview, registeredTest, semanticReviewView } from './validation.mjs';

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

function assertRawProcessGone(pid, label) {
  if (!Number.isSafeInteger(pid) || pid < 2) {
    throw new Error(`${label} PID 记录无法核对，需要本机确认。`);
  }
  if (pidAlive(pid)) throw new Error(`${label} PID 仍存在但归属无法核对，需要本机确认。`);
}

export function reconcileOnStart() {
  try {
    return reconcileControls(state());
  } catch (error) {
    console.error(`启动对账未完成：${error.message}`);
    return { checked: 0, changed: [], error: error.message };
  }
}

function state() {
  return db ??= openState();
}

export function effectivePlan(project, cli) {
  return resolvePlan(state(), { project, cli });
}

export function projectSettings(project) {
  return settings(state(), project);
}

function getSettings({ project: path }) {
  const profile = path === undefined ? undefined : projectSettings(projectRoot(path));
  const registration = profile && registeredTest(state(), profile.project);
  return { ...profile, ...activePlanSettings(state(), profile),
    ...(profile && { managedTest: { registered: Boolean(registration), revision: registration?.revision ?? null } }) };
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
  const control = inspectControl(state(), row.project);
  const dispatchRow = state().prepare("SELECT state, channel, session_id, updated_at FROM dispatches WHERE task_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(row.id);
  const takeover = row.takeover_id
    ? state().prepare('SELECT * FROM takeovers WHERE id = ?').get(row.takeover_id) : null;
  const evidence = row.evidence ? JSON.parse(row.evidence) : null;
  return {
    taskId: row.id, runId: row.id, project: row.project, mode: row.mode,
    title: row.title ?? (row.mode === 'fix' ? '候选修复' : 'Codex 只读检查'),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    parentTaskId: row.parent_id, workflowId: row.workflow_id ?? row.id,
    workspace: row.workspace, runDirectory: row.run_directory, baselineHead: row.baseline_head,
    state: status,
    outcome: row.state === 'verified' ? 'command_checks_passed' : row.state === 'awaiting_review' ? 'pending_host_review' : 'unconfirmed',
    verification: row.verification ? JSON.parse(row.verification) : 'unverified', deadline: new Date(row.deadline).toISOString(),
    integration, stopRequested: row.stop === 1,
    settingsVersion: row.revision, codexVersion: row.codex_version,
    executionPlan: taskPlan(row),
    sessionId: evidence?.sessionId ?? row.session_target ?? null,
    dispatch: dispatchRow ? { state: dispatchRow.state, channel: dispatchRow.channel,
      sessionId: dispatchRow.session_id, updatedAt: dispatchRow.updated_at ? new Date(dispatchRow.updated_at).toISOString() : null } : null,
    control: control ? { kind: control.kind, ref: control.ref, version: control.version, state: control.state,
      owner: control.owner, process: describeProcess(control.process) } : null,
    takeover: takeover ? takeoverView(takeover) : null,
    evidence,
  };
}

function describeProcess(value) {
  const record = parseProcessRecord(value);
  if (!record) return null;
  return { pid: record.pid, start: record.start, owned: isProcess(record), command: record.command };
}

function start({ project: path, requestId, goal, title, cli, workspace = 'source', parentTaskId = null, mode = 'review' }) {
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
    if (row.digest !== digest || row.workspace !== workspace || row.parent_id !== parentTaskId || row.mode !== mode
        || (taskPlan(row).requestedBackend ?? undefined) !== cli) {
      throw new Error('此请求 ID 已用于不同的任务说明、执行端、模式、工作区或续聊目标。');
    }
    return view(row);
  };
  const previous = find.get(project, requestId);
  if (previous) return reuse(previous);
  let codex;
  let controlVersion = null;
  const id = randomUUID();
  const workflowId = parent?.workflow_id ?? id;
  const now = Date.now();
  const workflowDeadline = parent?.workflow_deadline ?? now + 60 * 60 * 1000;
  const deadline = Math.min(workflowDeadline, now + 20 * 60 * 1000);
  const repairRound = parent && mode === 'fix'
    ? database.prepare("SELECT COUNT(*) AS count FROM tasks WHERE workflow_id = ? AND mode = 'fix'").get(workflowId).count + 1
    : 0;
  if (mode === 'fix' && repairRound > 2) throw new Error('该目标已达到两轮自动返修上限，请复核现有成果。');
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
    const plan = resolvePlan(database, { project, cli, confirmed: parent && taskPlan(parent) });
    requireCodex(plan.backend);
    if (mode === 'fix' && !profile.fixEnabled) throw new Error('此项目尚未单独确认候选修复权限。');
    codex = capabilities().codex;
    const authority = reviewAuthorization(profile, codex);
    if (!authority) {
      throw new Error('Codex 只读行为尚未确认，或确认的路径及版本与此宿主不符。');
    }
    const snapshot = {
      ...plan, requestedBackend: cli ?? null, mode,
      authorization: { source: mode === 'fix' ? 'project_fix_confirmation' : authority, revision: profile.version },
    };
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
      if (deadline <= Date.now()) throw new Error('原目标的时间预算已用尽。');
    }
    const stages = database.prepare(`SELECT
      (SELECT COUNT(*) FROM tasks WHERE state IN (${active}))
      + (SELECT COUNT(*) FROM integrations WHERE state = 'applying') AS count`).get().count;
    if (stages >= 2) throw new Error('已达到两个并发任务的上限。');
    if (parent) {
      const launches = database.prepare('SELECT COUNT(*) AS count FROM workflow_launches WHERE workflow_id = ?')
        .get(workflowId).count;
      if (launches >= 8) throw new Error('原目标的 CLI 启动次数预算已用尽。');
    }
    const existingDispatch = findDispatchByRequest(database, project, requestId);
    if (existingDispatch && existingDispatch.task_id !== id) throw new Error('此 requestId 已用于其他通道的派工。');
    const held = acquireControl(database, { project, kind: 'runner', ref: id, owner }, true);
    if (!held.claimed) throw new Error(`工作树已有活动占用：${held.current.kind}。`);
    controlVersion = held.record.version;
    const requiresManaged = mode === 'fix' && (registeredTest(database, project)
      || database.prepare('SELECT 1 FROM tasks WHERE project = ? AND run_directory = ? AND requires_managed = 1 LIMIT 1')
        .get(project, parent.run_directory));
    database.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state,
      workspace, parent_id, session_target, binding, run_directory, baseline_head, workflow_id, workflow_deadline, mode, title,
      execution_plan, requires_managed, control_version, repair_round)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, project, requestId, digest, owner, profile.version, codex.version, deadline, workspace, parentTaskId,
        session, parent?.binding ?? null, parent?.run_directory ?? null, parent?.baseline_head ?? null, workflowId, workflowDeadline, mode,
        title?.trim() || null, JSON.stringify(snapshot), Number(Boolean(requiresManaged)), controlVersion, repairRound);
    insertDispatch(database, { project, backend: plan.backend, requestId, digest, channel: 'runner', taskId: id, owner,
      plan: snapshot });
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  launchWorker(id, codex.path, goal, controlVersion);
  return view(task(project, id));
}

function launchWorker(id, codexPath, goal, controlVersion = null) {
  const markUnknown = () => {
    try {
      state().prepare(`UPDATE tasks SET state = 'unknown'
        WHERE id = ? AND state IN ('preparing', 'running', 'stopping')`).run(id);
    } catch {
      console.error('无法记录 runner 退出状态。');
    }
  };
  try {
    const process = fork(worker, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] });
    workers.add(process);
    try {
      const runnerProcess = processRecord(process.pid);
      if (runnerProcess) state().prepare('UPDATE tasks SET runner_pid = ?, runner_process = ? WHERE id = ?')
        .run(process.pid, JSON.stringify(runnerProcess), id);
    } catch { /* The worker records itself when it starts. */ }
    process.on('error', markUnknown);
    process.on('close', () => {
      workers.delete(process);
      reconcileRunnerExit(id);
    });
    process.send({ id, goal, codexPath, controlVersion }, error => { if (error) markUnknown(); });
  } catch {
    markUnknown();
    // fork() did not return a child handle, so there is no live owner to wait
    // for. Reconcile the failed start immediately instead of leaking the
    // worktree reservation forever.
    reconcileRunnerExit(id);
  }
}

// A runner exit is a product event, not a reason to replay work. If no CLI
// process can be proven, the task is safely interrupted and its reservation is
// released. A reserved spawn without a recorded child stays unknown.
function reconcileRunnerExit(id) {
  const database = state();
  try {
    const row = database.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    if (row && ['preparing', 'running', 'stopping', 'unknown'].includes(row.state) && process.env.AGY_DEBUG) {
      console.error(`runner-exit ${id} state=${row.state} launch=${row.launch_state} cli=${row.cli_pid} stop=${row.stop} process=${row.cli_process}`);
    }
    if (!row || !['preparing', 'running', 'stopping', 'unknown'].includes(row.state)) return;
    const control = inspectControl(database, row.project);
    if (control && (control.ref !== id || control.kind === 'manual' || control.kind === 'takeover')) return;
    const cli = parseProcessRecord(row.cli_process);
    const cliLive = Boolean(cli && isProcess(cli));
    const reserved = ['reserved', 'spawned'].includes(row.launch_state);
    const rawLive = pidAlive(row.cli_pid);
    if (cliLive || (row.cli_pid && !cli && rawLive) || (reserved && !row.cli_pid)) {
      database.prepare("UPDATE tasks SET state = 'unknown', evidence = ? WHERE id = ? AND state IN ('preparing','running','stopping','unknown')")
        .run(JSON.stringify({ ...(row.evidence ? JSON.parse(row.evidence) : {}), runnerExit: true,
          processOwnership: cliLive ? 'verified' : 'unconfirmed' }), id);
      if (control) retainControl(database, { project: row.project, ref: id, version: control.version });
      database.prepare("UPDATE dispatches SET state = 'unknown', updated_at = ? WHERE task_id = ? AND state = 'maybe_sent'")
        .run(Date.now(), id);
      return;
    }
    const next = row.stop ? 'cancelled' : 'interrupted';
    database.prepare('UPDATE tasks SET state = ?, launch_state = COALESCE(launch_state, ?), evidence = ? WHERE id = ?')
      .run(next, 'failed', JSON.stringify({ ...(row.evidence ? JSON.parse(row.evidence) : {}), runnerExit: true,
        processCleanup: 'group_absent' }), id);
    if (control) releaseControl(database, { project: row.project, ref: id, version: control.version });
    database.prepare(`UPDATE dispatches SET state = CASE WHEN state = 'queued' THEN 'failed' ELSE state END, updated_at = ?
      WHERE task_id = ?`).run(Date.now(), id);
  } catch (error) {
    console.error(`无法对账 runner 退出：${error.message}`);
  }
}

function get({ project, taskId }) {
  if (typeof taskId !== 'string') throw new Error('请提供任务 ID。');
  return view(task(projectRoot(project), taskId));
}

async function cancel(args) {
  const current = get(args);
  const database = state();
  const targets = database.prepare(`SELECT id FROM tasks WHERE id = ? OR (parent_id = ? AND mode = 'verify')`)
    .all(current.taskId, current.taskId).map(row => row.id);
  database.prepare(`UPDATE tasks SET stop = 1, state = CASE WHEN state = 'unknown' THEN state ELSE 'stopping' END
    WHERE (id = ? OR (parent_id = ? AND mode = 'verify')) AND state IN (${active})`).run(current.taskId, current.taskId);
  database.prepare(`UPDATE tasks SET stop = 1 WHERE id = ? AND state = 'awaiting_review' AND mode = 'fix'
    AND NOT EXISTS (SELECT 1 FROM integrations WHERE task_id = ? AND state = 'applied')`).run(current.taskId, current.taskId);
  cancelTaskDispatches(database, targets);
  const takeover = database.prepare(`SELECT * FROM takeovers WHERE task_id = ? AND state IN
    ('stopping', 'stopped', 'resuming', 'manual') ORDER BY created_at DESC LIMIT 1`).get(current.taskId);
  if (takeover) {
    let exited = true;
    if (takeover.terminal_id) {
      try {
        const terminal = await import('./terminal.mjs');
        exited = (await terminal.stopSession(takeover.terminal_id)).exited;
      } catch {
        exited = false;
      }
    }
    const takeoverTask = task(current.project, current.taskId);
    const taskLive = taskProcessLive(takeoverTask);
    const transitionUnconfirmed = !takeover.terminal_id && ['stopping', 'resuming'].includes(takeover.state);
    if (!exited || taskLive || transitionUnconfirmed) {
      database.prepare(`UPDATE takeovers SET state = 'blocked', audit = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify({ stage: 'cancel', detail: taskLive ? '原任务进程未确认退出。'
          : transitionUnconfirmed ? '接管转移尚未完成。' : '人工会话未确认退出。' }), Date.now(), takeover.id);
      const control = inspectControl(database, current.project);
      if (control && control.ref === current.taskId) {
        retainControl(database, { project: current.project, ref: current.taskId, version: control.version });
      }
      database.prepare("UPDATE tasks SET state = 'unknown', stop = 1 WHERE id = ? AND state IN ('manual_control', 'stopping')")
        .run(current.taskId);
      return view(task(current.project, current.taskId));
    }
    const control = inspectControl(database, current.project);
    if (control && control.ref === current.taskId) {
      releaseControl(database, { project: current.project, ref: current.taskId, version: control.version });
    }
    database.prepare("UPDATE takeovers SET state = 'cancelled', audit = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ stage: 'cancel', exited: true }), Date.now(), takeover.id);
    database.prepare("UPDATE tasks SET state = 'cancelled', stop = 1 WHERE id = ? AND state IN ('manual_control', 'stopping')")
      .run(current.taskId);
  }
  return view(task(current.project, current.taskId));
}

function recover({ project: path, taskId }) {
  const project = projectRoot(path);
  const row = task(project, taskId);
  if (recordedState(row) !== 'unknown') return view(row);
  const database = state();
  const control = inspectControl(database, project);
  const runner = parseProcessRecord(row.runner_process);
  const cli = parseProcessRecord(row.cli_process);
  if (runner && isProcess(runner)) throw new Error('原执行器仍存在，请稍后重新检查。');
  if (!runner && row.runner_pid) assertRawProcessGone(row.runner_pid, '原执行器');
  if (cli && isProcess(cli)) throw new Error('原 CLI 进程仍存在，保留占用。');
  if (!cli && row.cli_pid) assertRawProcessGone(row.cli_pid, '原 CLI');
  if (row.launch_state === 'reserved' && !cli) throw new Error('启动已预留但没有进程归属证据，保留占用等待核查。');
  const cleanup = cli ? processGroupState(cli) : 'no_child';
  if (!['group_absent', 'zombies_only', 'no_child'].includes(cleanup)) throw new Error('原进程组仍有活动成员，保留占用。');
  const evidence = row.evidence ? JSON.parse(row.evidence) : {};
  const completed = evidence.exitCode === 0 && evidence.nativeTerminal === 'turn.completed' && !evidence.outputIncomplete
    && !evidence.stopReason && sessionIdPattern.test(evidence.sessionId ?? '') && (!row.session_target || row.session_target === evidence.sessionId);
  const next = row.stop ? 'cancelled' : completed ? 'awaiting_review' : 'interrupted';
  database.prepare('UPDATE tasks SET state = ?, evidence = ?, launch_state = COALESCE(launch_state, ?) WHERE id = ? AND state = ?')
    .run(next, JSON.stringify({ ...evidence, processCleanup: cleanup, reconciled: true }), 'failed', taskId, row.state);
  database.prepare("UPDATE dispatches SET state = 'unknown', updated_at = ? WHERE task_id = ? AND state = 'maybe_sent'")
    .run(Date.now(), taskId);
  if (control && control.ref === taskId) {
    if (next === 'interrupted') retainControl(database, { project, ref: taskId, version: control.version });
    else releaseControl(database, { project, ref: taskId, version: control.version });
  }
  return view(task(project, taskId));
}

function inspectSession({ project: path, taskId }) {
  const current = get({ project: path, taskId });
  return { ...current, terminal: current.takeover?.terminalId ? sessionView(current.takeover.terminalId) : null };
}

function reconcileTasks({ project: selected }) {
  const project = selected === undefined ? null : projectRoot(selected);
  return reconcileControls(state(), { project });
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
  const profile = settings(state(), project);
  const plan = effectivePlan(project);
  return { project, settings: { ...profile, backend: plan.backend, executionPlan: plan }, tasks: rows.map(row => ({ taskId: row.id, mode: row.mode,
    title: row.title ?? (row.mode === 'fix' ? '候选修复' : 'Codex 只读检查'), state: recordedState(row), workspace: row.workspace,
    executionPlan: taskPlan(row),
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
  ...integrationTools(state, { owner, launchWorker, view }),
  ...takeoverTools,
  get_settings: tool('Read global or active-worktree execution preferences, authorization and current readiness.', { project }, getSettings, []),
  set_session_pin: tool('Set or clear a temporary execution preference when the host provides verified conversation identity.', {
    project, cli: backendInput, expiresAt: { type: 'number', description: 'Unix epoch milliseconds. Omit cli to clear.' },
  }, args => setSessionPin(undefined, projectRoot(args.project), args.cli, args.expiresAt), ['project']),
  start_task: tool('Delegate an engineering task to the managed Codex runner. This is the default path for normal work: no manual paste or Enter. Use workspace candidate for isolated modification and resume_task for continuation.', {
    project, title, requestId: { type: 'string' }, goal: { type: 'string' }, cli: backendInput,
    workspace: { type: 'string', enum: ['source', 'candidate'], description: 'Review the current worktree or a new isolated copy. Defaults to source.' },
  }, start, ['project', 'requestId', 'goal']),
  resume_task: tool('Resume exactly the recorded Codex session. Default read-only. Use fix only for explicitly authorized candidate edits.', {
    project, taskId, title, requestId: { type: 'string' }, goal: { type: 'string' }, cli: backendInput,
    mode: { type: 'string', enum: ['review', 'fix'] },
  }, ({ taskId: parentTaskId, ...args }) => start({ ...args, parentTaskId }), ['project', 'taskId', 'requestId', 'goal']),
  record_semantic_review: tool('Record the model-declared semantic review for one candidate version after every diff page and file-list page was read. '
    + 'This is a claim, not authenticated identity, and a passing record is required before writeback.', {
    project, taskId, diffVersion: { type: 'string' }, verificationVersion: { type: 'string' },
    conclusion: { type: 'string', enum: ['pass', 'fail'] }, issues: { type: 'string' },
  }, args => {
    const project = projectRoot(args.project);
    const row = task(project, args.taskId);
    return recordSemanticReview(state(), row, args);
  }, ['project', 'taskId', 'diffVersion', 'verificationVersion', 'conclusion', 'issues']),
  get_task: tool('Read task status and bounded evidence.', { project, taskId }, get),
  inspect_session: tool('Read the task, native session, dispatch and control owner, including a live manual terminal binding.', {
    project, taskId,
  }, inspectSession),
  get_result: tool('Read execution evidence and, for an isolated candidate, the real B→W diff. '
    + 'The diff and the change list page independently: use cursor/nextCursor for the diff and changesCursor/changesNextCursor for the list, '
    + 'always with the same version, which is rejected once the candidate or its rendering changes. '
    + 'reviewComplete indicates page coverage only. Perform the semantic review independently.', {
    project, taskId, diff: { type: 'boolean' }, cursor: { type: 'number' }, limit: { type: 'number' },
    changesCursor: { type: 'number' }, version: { type: 'string' },
  }, args => {
    const project = projectRoot(args.project);
    const row = task(project, args.taskId);
    const current = view(row);
    if (!args.diff) return current;
    const page = taskDiff(row, { cursor: args.cursor, limit: args.limit, changesCursor: args.changesCursor, version: args.version });
    const reviewComplete = noteReviewPage(state(), row.id, page);
    const stored = latestSemanticReview(state(), row.id, page.version);
    const proof = row.verification ? JSON.parse(row.verification) : null;
    const review = semanticReviewView(stored);
    return { ...current, ...page, reviewComplete,
      semanticReview: stored ? { ...review,
        current: proof?.version === stored.verification_version && proof?.diffVersion === stored.diff_version
          && stored.consumed === 0 } : review };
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
  reconcile_tasks: tool('Reconcile stale control records, launches and dispatches after a control-layer or runner restart. '
    + 'It never replays a write and never fabricates native confirmation.', {
    project: { type: 'string', description: 'Optional absolute worktree. Omit to reconcile all projects.' },
  }, reconcileTasks, []),
};
