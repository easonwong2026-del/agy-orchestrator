import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireControl, assertControl, inspectControl, releaseControl, transferControl } from './control.mjs';
import { sessionIdPattern } from './codex-review.mjs';
import { taskDiff } from './diff.mjs';
import { capabilities } from './doctor.mjs';
import { isProcess, parseProcessRecord, pidAlive } from './process-ownership.mjs';
import { recordEvent } from './progress.mjs';
import { gitOutput, openState, projectRoot, settings } from './state.mjs';
import { openManualSession, sessionView, stopSession } from './terminal.mjs';
import { takeoverAuthorization } from './takeover-authority.mjs';

let db;
const state = () => db ??= openState();
const active = new Set(['preparing', 'running', 'stopping']);

function reason(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 500 || /[\r\n\0]/.test(value)) {
    throw new Error('请记录单行接管/归还原因（1–500 字）。');
  }
  return value.trim();
}

function rowOf(database, project, id) {
  const row = database.prepare('SELECT * FROM takeovers WHERE id = ? AND project = ?').get(id, project);
  if (!row) throw new Error('找不到该工作树的接管记录。');
  return row;
}

export function takeoverView(row) {
  if (!row) return null;
  return { takeoverId: row.id, state: row.state, taskId: row.task_id, sessionId: row.session_id,
    controlVersion: row.control_version, terminalId: row.terminal_id, reason: row.reason,
    command: row.session_id ? `codex resume ${row.session_id}` : null,
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    audit: row.audit ? JSON.parse(row.audit) : null };
}

function taskRow(database, taskId) {
  const row = database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) throw new Error('找不到该任务。');
  return row;
}

function sessionOf(task) {
  const evidence = task.evidence ? JSON.parse(task.evidence) : null;
  const session = evidence?.sessionId ?? task.session_target;
  if (!sessionIdPattern.test(session ?? '')) throw new Error('该任务没有准确的原生 Codex 会话，不能接管。');
  return session;
}

function candidateDirectory(task) {
  if (!task.run_directory) throw new Error('该任务没有可用于恢复的工作目录。');
  if (task.workspace === 'candidate') {
    const head = gitOutput(task.run_directory, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (head !== task.baseline_head) throw new Error('候选 HEAD 已变化，不能按原会话恢复。');
  }
  return task.run_directory;
}

export function taskProcessLive(task) {
  const runner = parseProcessRecord(task.runner_process);
  const cli = parseProcessRecord(task.cli_process);
  return Boolean((runner && isProcess(runner))
    || (cli && isProcess(cli))
    || (!runner && pidAlive(task.runner_pid))
    || (!cli && pidAlive(task.cli_pid)));
}

function record(database, { task, takeoverId, controlVersion, state: next, terminalId = null, reason: why, audit = null }) {
  database.prepare(`INSERT INTO takeovers (id, task_id, project, candidate, session_id, state, control_version,
    terminal_id, reason, audit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(takeoverId, task.id, task.project, task.run_directory, sessionOf(task), next, controlVersion,
      terminalId, why, audit ? JSON.stringify(audit) : null, Date.now(), Date.now());
}

function fresh(database, taskId) {
  return database.prepare(`SELECT * FROM takeovers WHERE task_id = ? AND state IN
    ('stopping', 'stopped', 'resuming', 'manual', 'returning') ORDER BY created_at DESC LIMIT 1`).get(taskId);
}

function stopConfirmed(database, takeover) {
  const task = taskRow(database, takeover.task_id);
  if (taskProcessLive(task)) return false;
  const control = inspectControl(database, takeover.project);
  return Boolean(control && control.ref === takeover.task_id && control.version === takeover.control_version
    && ['held', 'unknown'].includes(control.state) && !active.has(task.state));
}

async function awaitStop(database, takeover, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const current = database.prepare('SELECT * FROM takeovers WHERE id = ?').get(takeover.id);
    if (!current) throw new Error('接管记录已消失。');
    if (['stopped', 'manual', 'cancelled', 'blocked'].includes(current.state)) return current;
    if (current.state === 'stopping' && stopConfirmed(database, current)) {
      const control = inspectControl(database, current.project);
      if (control?.kind === 'runner') {
        transferControl(database, { project: current.project, ref: current.task_id, version: current.control_version,
          kind: 'manual', owner: `takeover:${current.id}` });
      }
      database.prepare("UPDATE takeovers SET state = 'stopped', updated_at = ? WHERE id = ? AND state = 'stopping'")
        .run(Date.now(), current.id);
      database.prepare("UPDATE tasks SET state = 'manual_control' WHERE id = ? AND state IN ('cancelled','blocked')")
        .run(current.task_id);
      return database.prepare('SELECT * FROM takeovers WHERE id = ?').get(current.id);
    }
    await delay(100);
  }
  return database.prepare('SELECT * FROM takeovers WHERE id = ?').get(takeover.id);
}

export async function requestTakeover(database, { project, taskId, reason: why, waitMs = 8000 }) {
  const task = taskRow(database, taskId);
  if (task.project !== project) throw new Error('任务不属于该工作树。');
  if (task.mode === 'verify') throw new Error('验证阶段没有可接管的 Codex 模型会话。');
  const session = sessionOf(task);
  const profile = settings(database, project);
  const codex = capabilities().codex;
  if (!takeoverAuthorization(profile, codex)) throw new Error('该 Codex 版本的交互式会话恢复尚未在本机确认，接管能力保持关闭。');
  candidateDirectory(task);
  const existing = fresh(database, taskId);
  if (existing) {
    const current = existing.state === 'stopping' ? await awaitStop(database, existing, waitMs) : existing;
    return takeoverView(current);
  }
  const takeoverId = randomUUID();
  const control = inspectControl(database, project);
  if (control) {
    if (control.ref !== taskId) throw new Error(`工作树已有活动占用：${control.kind}。`);
    if (control.state === 'unknown') throw new Error('控制权归属未知，请先完成人工核查。');
    if (control.kind !== 'runner' && control.kind !== 'terminal') throw new Error(`当前阶段不能直接接管：${control.kind}。`);
    database.exec('BEGIN IMMEDIATE');
    try {
      record(database, { task, takeoverId, controlVersion: control.version, state: 'stopping', reason: why });
      database.prepare("UPDATE tasks SET takeover_id = ?, stop = 1, state = CASE WHEN state IN ('preparing','running') THEN 'stopping' ELSE state END WHERE id = ?")
        .run(takeoverId, taskId);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    recordEvent(database, taskId, 'takeover_requested');
    const current = await awaitStop(database, database.prepare('SELECT * FROM takeovers WHERE id = ?').get(takeoverId), waitMs);
    return takeoverView(current);
  }
  if (taskProcessLive(task)) throw new Error('原任务仍有活动进程但没有控制记录，请先恢复对账。');
  const held = acquireControl(database, { project, kind: 'manual', ref: taskId, owner: `takeover:${takeoverId}` });
  if (!held.claimed) throw new Error(`工作树已有活动占用：${held.current.kind}。`);
  try {
    record(database, { task, takeoverId, controlVersion: held.record.version, state: 'stopped', reason: why });
    database.prepare('UPDATE tasks SET takeover_id = ? WHERE id = ?').run(takeoverId, taskId);
    recordEvent(database, taskId, 'takeover_ready');
  } catch (error) {
    releaseControl(database, { project, ref: taskId, version: held.record.version });
    throw error;
  }
  return takeoverView(database.prepare('SELECT * FROM takeovers WHERE id = ?').get(takeoverId));
}

export async function resumeTakeover(database, { project, takeoverId, cols = 100, rows = 32, waitMs = 5000 }) {
  let takeover = rowOf(database, project, takeoverId);
  if (takeover.state === 'stopping') takeover = await awaitStop(database, takeover, waitMs);
  if (takeover.state === 'manual') {
    const control = assertControl(database, { project, ref: takeover.task_id, version: takeover.control_version });
    return { ...takeoverView(takeover), control: { version: control.version, state: control.state } };
  }
  if (takeover.state !== 'stopped') throw new Error(`接管当前处于 ${takeover.state}，不能恢复会话。`);
  const task = taskRow(database, takeover.task_id);
  const profile = settings(database, project);
  const codex = capabilities().codex;
  if (!takeoverAuthorization(profile, codex)) throw new Error('交互式会话恢复能力未确认，接管保持关闭。');
  const session = sessionOf(task);
  const directory = candidateDirectory(task);
  assertControl(database, { project, ref: task.id, version: takeover.control_version });
  let opened;
  try {
    opened = openManualSession({ project, cli: 'codex', argv: ['resume', session], cwd: directory,
      control: { ref: task.id, version: takeover.control_version }, takeoverId,
      cols, rows });
  } catch (error) {
    database.prepare("UPDATE takeovers SET state = 'blocked', audit = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ stage: 'resume', detail: error.message }), Date.now(), takeoverId);
    throw error;
  }
  database.prepare("UPDATE takeovers SET state = 'manual', terminal_id = ?, updated_at = ? WHERE id = ? AND state = 'stopped'")
    .run(opened.id, Date.now(), takeoverId);
  database.prepare("UPDATE tasks SET state = 'manual_control' WHERE id = ?").run(task.id);
  recordEvent(database, task.id, 'takeover_manual');
  takeover = database.prepare('SELECT * FROM takeovers WHERE id = ?').get(takeoverId);
  return { ...takeoverView(takeover), terminal: sessionView(opened.id) };
}

function processAlive(record) {
  return Boolean(record && isProcess(record));
}

export async function returnTakeover(database, { project, takeoverId, reason: why, graceMs = 5000 }) {
  const takeover = rowOf(database, project, takeoverId);
  if (['returned', 'cancelled'].includes(takeover.state)) return takeoverView(takeover);
  if (!['manual', 'stopped', 'blocked'].includes(takeover.state)) throw new Error(`接管当前处于 ${takeover.state}，不能归还。`);
  if (takeover.terminal_id) {
    const stopped = await stopSession(takeover.terminal_id, { graceMs });
    if (!stopped.exited) {
      database.prepare("UPDATE takeovers SET audit = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify({ stage: 'return', detail: '人工会话未确认退出。' }), Date.now(), takeoverId);
      throw new Error('人工会话尚未确认退出，控制权保持人工或未知。');
    }
  }
  const task = taskRow(database, takeover.task_id);
  if (taskProcessLive(task)) throw new Error('原任务仍有活动进程，不能归还自动控制。');
  database.exec('BEGIN IMMEDIATE');
  try {
    const control = inspectControl(database, project);
    if (control && (control.ref !== task.id || control.version !== takeover.control_version)) {
      throw new Error('接管控制版本已变化，不能归还。');
    }
    let diffVersion = null;
    let invalidated = 'none';
    if (task.mode === 'fix' && task.run_directory && existsSync(task.run_directory)) {
      diffVersion = taskDiff(task).version;
      invalidated = task.verification || task.apply_approval ? 'candidate_changed_after_manual_control' : 'none';
      database.prepare('UPDATE tasks SET verification = NULL, apply_approval = NULL WHERE id = ?').run(task.id);
      database.prepare('UPDATE semantic_reviews SET consumed = 1 WHERE task_id = ? AND consumed = 0').run(task.id);
    }
    const audit = { reason: why, returnedAt: new Date().toISOString(), diffVersion, verification: invalidated,
      previousState: task.state, terminalId: takeover.terminal_id, control: control ? 'released' : 'already_absent' };
    const evidence = task.evidence ? JSON.parse(task.evidence) : {};
    const completed = evidence.exitCode === 0 && evidence.nativeTerminal === 'turn.completed' && !evidence.stopReason
      && sessionIdPattern.test(evidence.sessionId ?? '');
    const next = task.mode === 'fix' ? 'awaiting_review' : completed ? 'awaiting_review' : 'interrupted';
    database.prepare("UPDATE takeovers SET state = 'returned', audit = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(audit), Date.now(), takeoverId);
    database.prepare('UPDATE tasks SET state = ?, stop = 0, evidence = ? WHERE id = ?')
      .run(next, JSON.stringify({ ...evidence, takeover: audit }), task.id);
    if (control) releaseControl(database, { project, ref: task.id, version: takeover.control_version }, true);
    recordEvent(database, task.id, 'takeover_returned');
    database.exec('COMMIT');
    return takeoverView(database.prepare('SELECT * FROM takeovers WHERE id = ?').get(takeoverId));
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function takeoverTask({ project: path, taskId, reason: why, waitMs = 8000 }) {
  const project = projectRoot(path);
  return requestTakeover(state(), { project, taskId, reason: reason(why), waitMs });
}

export function takeoverStatus({ project: path, takeoverId }) {
  const project = projectRoot(path);
  const row = rowOf(state(), project, takeoverId);
  const task = taskRow(state(), row.task_id);
  return { ...takeoverView(row), taskState: task.state, live: taskProcessLive(task),
    control: inspectControl(state(), project) };
}

export function takeoverResume(args) {
  const project = projectRoot(args.project);
  return resumeTakeover(state(), { ...args, project });
}

export function takeoverReturn(args) {
  const project = projectRoot(args.project);
  return returnTakeover(state(), { ...args, project, reason: reason(args.reason) });
}

export function takeoverControlForTask(database, taskId) {
  return database.prepare('SELECT * FROM takeovers WHERE task_id = ? ORDER BY created_at DESC LIMIT 1').get(taskId) ?? null;
}

export const takeoverTools = {
  takeover_task: {
    description: 'Stop a managed non-interactive task, confirm its process exit, then transfer the same candidate to a manual '
      + 'native Codex session. Requires project-level confirmation of interactive resume for the exact Codex binary and version.',
    inputSchema: { type: 'object', properties: {
      project: { type: 'string' }, taskId: { type: 'string' }, reason: { type: 'string' },
      waitMs: { type: 'number' },
    }, required: ['project', 'taskId', 'reason'], additionalProperties: false },
    run: takeoverTask,
  },
  takeover_status: {
    description: 'Read the takeover state machine, native session, control version and live process status.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, takeoverId: { type: 'string' } },
      required: ['project', 'takeoverId'], additionalProperties: false },
    run: takeoverStatus,
  },
  takeover_resume: {
    description: 'After stop confirmation, reopen the same candidate at the exact native Codex session with `codex resume <id>`.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, takeoverId: { type: 'string' },
      cols: { type: 'number' }, rows: { type: 'number' } }, required: ['project', 'takeoverId'], additionalProperties: false },
    run: takeoverResume,
  },
  takeover_return: {
    description: 'Confirm the manual session exited, re-audit the candidate, invalidate prior verification/authorization and '
      + 'release the manual control.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, takeoverId: { type: 'string' },
      reason: { type: 'string' }, graceMs: { type: 'number' } },
    required: ['project', 'takeoverId', 'reason'], additionalProperties: false },
    run: takeoverReturn,
  },
};
