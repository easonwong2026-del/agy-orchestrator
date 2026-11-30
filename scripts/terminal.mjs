import { randomUUID } from 'node:crypto';
import { spawn } from 'node-pty';
import { acquireControl, assertControl, recordControlProcess, releaseControl, retainControl } from './control.mjs';
import { acknowledgeDispatch, claimSend, createDispatch, digestOf, dispatch, planOf, setUiState } from './dispatch.mjs';
import { executable } from './doctor.mjs';
import { backendInput, requireCodex, resolvePlan } from './execution-plan.mjs';
import { isProcess, processRecord } from './process-ownership.mjs';
import { openState, projectRoot, settings } from './state.mjs';

const access = randomUUID();
const sessions = new Map();
let db;
const state = () => db ??= openState();
const programs = { codex: 'Codex', claude: 'Claude Code', codebuddy: 'CodeBuddy' };
// shortcut: retain recent PTY output in memory; use terminal snapshots if longer scrollback is needed.
const backlog = 256 * 1024;
const pageSize = 32 * 1024;

const projectSettings = project => settings(state(), project);
const effectivePlan = (project, cli) => resolvePlan(state(), { project, cli });

function projects() {
  return state().prepare('SELECT project FROM projects WHERE enabled = 1 ORDER BY project').all().map(row => row.project);
}

function dimensions({ cols, rows }) {
  if (!Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 2 || rows > 300) {
    throw new Error('终端尺寸无效。');
  }
  return { cols, rows };
}

function sessionKey(project, cli) {
  return JSON.stringify([project, cli]);
}

function recordTerminal(session) {
  state().prepare(`INSERT INTO terminals (id, project, backend, pid, process, control_ref, control_version, takeover_id,
    state, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`)
    .run(session.id, session.project, session.cli, session.pid,
      session.process ? JSON.stringify(session.process) : null,
      session.control.ref, session.control.version, session.takeoverId, Date.now());
}

function endTerminal(session) {
  state().prepare("UPDATE terminals SET state = ?, ended_at = ? WHERE id = ?")
    .run(session.exitCode === null ? 'unknown' : 'exited', Date.now(), session.id);
}

function launch(project, cli, size, { initialPrompt = null, cwd = project, argv = null, control = null, takeoverId = null } = {}) {
  const key = sessionKey(project, cli);
  if (projectRoot(project) !== project) throw new Error('工作树路径已变化。');
  const binary = executable(cli);
  if (!binary) throw new Error(`${programs[cli]} 未安装或不在 PATH 中。`);
  const { cols, rows } = dimensions(size);
  if (sessions.size >= 6) {
    const finished = [...sessions].find(([, session]) => session.exitCode !== null && !session.pending.length);
    if (!finished) throw new Error('终端连接已满。请在现有终端中退出一个 CLI 后重试。');
    sessions.delete(finished[0]);
  }
  const id = randomUUID();
  let held = control;
  if (held) {
    assertControl(state(), { project, ref: held.ref, version: held.version });
  } else {
    const acquired = acquireControl(state(), { project, kind: 'terminal', ref: id, owner: String(process.pid) });
    if (!acquired.claimed) throw new Error(`工作树已有活动占用：${acquired.current.kind}。`);
    held = { ref: id, version: acquired.record.version };
  }
  let pty;
  try {
    pty = spawn(binary, argv ?? (initialPrompt ? ['--', initialPrompt] : []), {
      cwd, cols, rows, name: 'xterm-256color',
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
  } catch (error) {
    try { releaseControl(state(), { project, ref: held.ref, version: held.version }); } catch { /* Best effort. */ }
    throw error;
  }
  let finish;
  const exited = new Promise(resolve => { finish = resolve; });
  const ptyPid = Number.isSafeInteger(Number(pty.pid)) ? Number(pty.pid) : null;
  const session = {
    id, project, cli, pty, pid: ptyPid, cols, rows, output: '', end: 0, exitCode: null, signal: null,
    pending: [], control: held, takeoverId, process: ptyPid ? processRecord(ptyPid) : null, exited,
  };
  try {
    recordTerminal(session);
    if (session.process) {
      recordControlProcess(state(), { project, ref: held.ref, version: held.version, process: session.process });
    }
  } catch (error) {
    if (process.env.AGY_DEBUG) console.error(`terminal-record-failed ${error.stack}`);
    try { pty.kill(); } catch { /* The PTY may not have started. */ }
    // Do not free the worktree until the PTY exit is confirmed. A failed record
    // leaves the reservation unknown, so another operation cannot start beside
    // a process whose ownership was not persisted.
    try { retainControl(state(), { project, ref: held.ref, version: held.version }); } catch { /* Best effort. */ }
    throw error;
  }
  pty.onData(data => {
    session.end += data.length;
    session.output = (session.output + data).slice(-backlog);
  });
  pty.onExit(({ exitCode, signal }) => {
    session.exitCode = exitCode;
    session.signal = signal ?? null;
    endTerminal(session);
    try {
      if (session.takeoverId && session.control) {
        // A manual takeover keeps the worktree until takeover_return audits it.
        retainControl(state(), { project, ref: session.control.ref, version: session.control.version });
      } else if (session.control) {
        releaseControl(state(), { project, ref: session.control.ref, version: session.control.version });
      }
    } catch { /* Best effort. */ }
    session.control = null;
    finish({ exitCode: session.exitCode, signal: session.signal });
  });
  sessions.set(key, session);
  return { id: session.id, replayTo: 0 };
}

function findSession(id) {
  const session = [...sessions.values()].find(item => item.id === id);
  if (!session) throw new Error('终端连接已结束，请重新打开。');
  return session;
}

function requireInputControl(session) {
  if (!session.control) throw new Error('该终端没有可写入的控制权，请重新接管。');
  assertControl(state(), { project: session.project, ref: session.control.ref, version: session.control.version });
}

export function openTerminal({ project: path, cli: requestedBackend, goal, requestId }) {
  if (goal === undefined) {
    if (requestId !== undefined) throw new Error('派活需要提供 goal。');
    const project = path === undefined ? undefined : projectRoot(path);
    return { ...(project && { project, cli: effectivePlan(project, requestedBackend).backend }),
      message: '在 CLI 终端面板选择工作树和 CLI。' };
  }
  if (!path) throw new Error('派活需要指定工作树。');
  const project = projectRoot(path);
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId ?? '')) throw new Error('请提供有效的 requestId。');
  const prompt = goal.replace(/\r\n?/g, '\n').trim();
  if (!prompt || prompt.length > 8000 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(prompt)) {
    throw new Error('任务须为 1–8000 字的普通文本。');
  }
  const profile = projectSettings(project);
  if (!profile.enabled) throw new Error('该工作树尚未启用。');
  const plan = effectivePlan(project, requestedBackend);
  const cli = plan.backend;
  requireCodex(cli);
  const key = sessionKey(project, cli);
  let session = sessions.get(key);
  const initialPrompt = (!session || session.exitCode !== null) && !session?.pending.length;
  const planSnapshot = { ...plan, mode: 'interactive', authorization: { source: 'project_enabled', revision: profile.version } };
  const { record, created } = createDispatch(state(), { project, backend: cli, requestId,
    digest: digestOf(prompt), channel: 'terminal', owner: process.pid,
    uiState: initialPrompt ? 'started' : 'queued', plan: planSnapshot });
  if (!created) {
    return { project, cli, requestId, dispatchId: record.id, dispatchState: record.state,
      executionPlan: planOf(record) ?? undefined,
      state: record.ui_state ?? record.state,
      message: `该请求已登记为 ${record.state}，不会自动重发。没有可恢复的任务正文时请人工处理。` };
  }
  const text = `任务来自 Antigravity。\n\n${prompt}`;
  if (!session || session.exitCode !== null) {
    if (initialPrompt && !claimSend(state(), record.id, { by: process.pid })) {
      return { project, cli, requestId, dispatchId: record.id, dispatchState: 'maybe_sent',
        executionPlan: planSnapshot, state: 'started', message: '该请求已在其他调用中领取发送资格，未重复启动。' };
    }
    try {
      launch(project, cli, { cols: 100, rows: 32 }, { initialPrompt: initialPrompt ? text : null });
    } catch (error) {
      state().prepare("UPDATE dispatches SET state = 'unknown' WHERE id = ? AND state IN ('queued', 'maybe_sent')")
        .run(record.id);
      throw error;
    }
    session = sessions.get(key);
  }
  if (!initialPrompt && session.pending.length >= 8) throw new Error('该终端的待发送任务已满。');
  const dispatchState = initialPrompt ? 'maybe_sent' : 'queued';
  const result = {
    project, cli, requestId, dispatchId: record.id, dispatchState,
    state: initialPrompt ? 'started' : 'queued',
    executionPlan: planSnapshot,
    message: initialPrompt ? '已在 CLI 终端启动任务。请在面板查看运行。' : '任务已送达 CLI 终端。请在提示词输入区就绪后粘贴并提交。',
  };
  if (!initialPrompt) session.pending.push({ id: record.id, text, result });
  return result;
}

function exchange({ id, cursor, input, ...size }) {
  const session = findSession(id);
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > session.end || (input?.length ?? 0) > pageSize) {
    throw new Error('终端输入或读取位置无效。');
  }
  if (session.exitCode === null) {
    if (size.cols !== undefined || size.rows !== undefined) {
      const { cols, rows } = dimensions(size);
      if (session.cols !== cols || session.rows !== rows) {
        session.pty.resize(cols, rows);
        Object.assign(session, { cols, rows });
      }
    }
    if (input) {
      requireInputControl(session);
      session.pty.write(input);
    }
  }
  const base = session.end - session.output.length;
  const from = Math.max(0, cursor - base);
  const output = session.output.slice(from, from + pageSize);
  const next = base + from + output.length;
  while (session.pending.length) {
    const record = dispatch(state(), session.pending[0].id);
    if (record.state === 'queued') break;
    session.pending.shift();
  }
  const pending = session.pending[0];
  return { output, cursor: next, truncated: cursor < base, more: next < session.end,
    exitCode: session.exitCode, signal: session.signal, pending: pending && {
      id: pending.id, text: pending.text, count: session.pending.length,
    } };
}

function handlePending({ id, dispatchId, action, bracketed }) {
  const session = findSession(id);
  const next = session.pending[0];
  if (!next || next.id !== dispatchId) throw new Error('这项任务已处理，请查看下一项。');
  if (action === 'paste') {
    if (session.exitCode !== null) throw new Error('请先重新启动 CLI。');
    const profile = projectSettings(session.project);
    if (!profile.enabled || profile.version !== next.result.executionPlan.authorization.revision) {
      throw new Error('项目授权已变化，请移除这项待提交任务后重新派发。');
    }
    requireInputControl(session);
    // Only the claimant may write; a failed write leaves an uncertain dispatch behind.
    if (!claimSend(state(), next.id, { by: process.pid })) throw new Error('该任务已领取发送资格，不能再次粘贴。');
    setUiState(state(), next.id, 'pasted');
    try {
      // Bracketed paste keeps line breaks inside the editor. Without it, paste one line without Enter.
      session.pty.write(bracketed
        ? `\x1b[200~${next.text.replaceAll('\n', '\r')}\x1b[201~`
        : next.text.replaceAll('\n', ' '));
    } catch (error) {
      state().prepare("UPDATE dispatches SET state = 'unknown' WHERE id = ?").run(next.id);
      throw error;
    }
  } else if (action === 'discard') {
    const record = dispatch(state(), next.id);
    if (!['queued', 'maybe_sent'].includes(record.state)) throw new Error('该任务已不在可丢弃状态。');
    state().prepare("UPDATE dispatches SET state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE 'unknown' END WHERE id = ?")
      .run(next.id);
    setUiState(state(), next.id, 'discarded');
  } else throw new Error('任务操作无效。');
  session.pending.shift();
  Object.assign(next.result, action === 'paste'
    ? { state: 'pasted', message: '已粘贴到 CLI，等待在终端提交。' }
    : { state: 'discarded', message: '已移除这项待发送任务。' });
  return {};
}

export function sessionView(id) {
  const session = findSession(id);
  const terminal = state().prepare('SELECT state, control_ref, control_version, takeover_id FROM terminals WHERE id = ?').get(id);
  return { id, project: session.project, cli: session.cli, exitCode: session.exitCode, signal: session.signal,
    cursor: session.end, takeoverId: session.takeoverId ?? null, controlHeld: Boolean(session.control),
    terminal: terminal ?? null };
}

export async function stopSession(id, { graceMs = 5000 } = {}) {
  const session = [...sessions.values()].find(item => item.id === id);
  if (!session) {
    const row = state().prepare('SELECT pid, process, state FROM terminals WHERE id = ?').get(id);
    if (!row) throw new Error('终端连接已结束，请重新打开。');
    if (row.state !== 'running') return { id, exited: true, exitCode: null, signal: null };
    let alive = false;
    try { alive = Boolean(row.process && isProcess(JSON.parse(row.process))); } catch { alive = false; }
    if (!alive) {
      state().prepare("UPDATE terminals SET state = 'exited', ended_at = ? WHERE id = ? AND state = 'running'").run(Date.now(), id);
      return { id, exited: true, exitCode: null, signal: null };
    }
    return { id, exited: false, exitCode: null, signal: null };
  }
  if (session.exitCode !== null) return { id, exited: true, exitCode: session.exitCode, signal: session.signal };
  try { session.pty.kill('SIGTERM'); } catch { /* It may have exited between the check and the signal. */ }
  const first = await Promise.race([session.exited, new Promise(resolve => setTimeout(() => resolve(null), graceMs))]);
  if (!first) {
    try { session.pty.kill('SIGKILL'); } catch { /* Best effort. */ }
    await Promise.race([session.exited, new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
  }
  return { id, exited: session.exitCode !== null, exitCode: session.exitCode, signal: session.signal };
}

export function openManualSession({ project, cli = 'codex', argv, cwd, control, takeoverId, cols = 100, rows = 32 }) {
  if (!Array.isArray(argv) || argv.some(arg => typeof arg !== 'string')) throw new Error('接管命令无效。');
  if (!control) throw new Error('接管需要先取得工作树控制权。');
  return launch(project, cli, { cols, rows }, { cwd, argv, control, takeoverId });
}

function waitForExit(session, milliseconds) {
  if (session.exitCode !== null) return Promise.resolve(session);
  return Promise.race([
    session.exited,
    new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), milliseconds);
      timer.unref();
    }),
  ]);
}

export async function closeTerminals() {
  const closing = [...sessions.values()];
  // Reserve the worktree before signalling. If the host kills this process
  // during shutdown, the claim remains unknown instead of becoming reusable
  // beside a live CLI.
  for (const session of closing) {
    if (session.exitCode === null && session.control) {
      try {
        retainControl(state(), { project: session.project, ref: session.control.ref, version: session.control.version });
      } catch { /* Best effort. */ }
    }
  }
  for (const session of closing) {
    if (session.exitCode === null) {
      try { session.pty.kill('SIGTERM'); } catch { /* Already gone. */ }
    }
  }
  await Promise.all(closing.map(session => waitForExit(session, 3000)));
  for (const session of closing) {
    if (session.exitCode === null) {
      try { session.pty.kill('SIGKILL'); } catch { /* Already gone. */ }
    }
  }
  await Promise.all(closing.map(session => waitForExit(session, 2000)));
  for (const session of closing) {
    if (session.control) {
      try {
        if (session.takeoverId || session.exitCode === null) {
          retainControl(state(), { project: session.project, ref: session.control.ref, version: session.control.version });
        } else {
          releaseControl(state(), { project: session.project, ref: session.control.ref, version: session.control.version });
        }
      } catch { /* Best effort. */ }
    }
    try {
      state().prepare("UPDATE terminals SET state = ?, ended_at = ? WHERE id = ? AND state = 'running'")
        .run(session.exitCode === null ? 'unknown' : 'exited', Date.now(), session.id);
    } catch { /* The database may already be closed at shutdown. */ }
  }
  sessions.clear();
  try { db?.close(); } catch { /* The database may already be closed at shutdown. */ }
  db = undefined;
}

const str = { type: 'string' };
const num = { type: 'number' };
const size = { cols: num, rows: num };

function appTool(description, properties, required, run) {
  return {
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } },
    privateResult: true,
    run,
  };
}

export const terminalTools = {
  terminal_options: appTool('List local terminals for the CLI panel.', {}, [], () => ({
    access, projects: projects(),
    clis: Object.entries(programs).map(([id, label]) => ({ id, label, installed: Boolean(executable(id)), supported: id === 'codex' })),
  })),
  terminal_open: appTool('Attach the CLI panel to a local pseudoterminal.', {
    access: str, project: str, cli: backendInput, start: { type: 'boolean' }, ...size,
  }, ['access', 'project', 'cli', 'start'], withAccess(({ project: path, cli, start: launchNow, ...size }) => {
    const project = projectRoot(path);
    if (!projectSettings(project).enabled) throw new Error('请选择已启用的工作树和 CLI。');
    const key = sessionKey(project, cli);
    const existing = sessions.get(key);
    if (existing && (!launchNow || existing.exitCode === null)) return { id: existing.id, replayTo: existing.end };
    if (!launchNow) return {};
    requireCodex(cli);
    return launch(project, cli, size);
  })),
  terminal_io: appTool('Exchange local terminal input, output and dimensions with the CLI panel.', {
    access: str, id: str, cursor: num, input: str, ...size,
  }, ['access', 'id', 'cursor'], withAccess(exchange)),
  terminal_pending: appTool('Paste or discard a dispatched prompt from the CLI panel.', {
    access: str, id: str, dispatchId: str, action: str, bracketed: { type: 'boolean' },
  }, ['access', 'id', 'dispatchId', 'action'], withAccess(handlePending)),
  terminal_ack: appTool('Record that the operator saw the CLI accept a prompt. This is manual evidence, never a native confirmation.', {
    access: str, id: str, dispatchId: str,
  }, ['access', 'id', 'dispatchId'], withAccess(({ id, dispatchId }) => {
    const session = findSession(id);
    requireInputControl(session);
    const record = dispatch(state(), dispatchId);
    if (record.project !== session.project) throw new Error('该派工不属于当前终端工作树。');
    const acknowledged = acknowledgeDispatch(state(), dispatchId);
    return { dispatchId: acknowledged.id, state: acknowledged.state, operatorAcknowledgedAt: acknowledged.operator_ack_at };
  })),
  terminal_cancel: appTool('Stop a local terminal session and release its worktree control after exit.', {
    access: str, id: str,
  }, ['access', 'id'], withAccess(async ({ id }) => {
    const session = findSession(id);
    const result = await stopSession(id);
    state().prepare(`UPDATE dispatches SET state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE state END
      WHERE project = ? AND state = 'queued'`).run(session.project);
    if (session.takeoverId) {
      const takeover = state().prepare('SELECT task_id FROM takeovers WHERE id = ?').get(session.takeoverId);
      state().prepare(`UPDATE takeovers SET state = 'cancelled', audit = ?, updated_at = ?
        WHERE id = ? AND state IN ('manual', 'resuming', 'stopped')`)
        .run(JSON.stringify({ stage: 'terminal_cancel', exited: result.exited }), Date.now(), session.takeoverId);
      if (takeover) {
        state().prepare("UPDATE tasks SET state = 'interrupted', stop = 1 WHERE id = ? AND state = 'manual_control'")
          .run(takeover.task_id);
        const control = state().prepare('SELECT * FROM control WHERE scope = ?').get(`project:${session.project}`);
        if (control && control.ref === takeover.task_id && result.exited) {
          try {
            releaseControl(state(), { project: session.project, ref: control.ref, version: control.version });
          } catch { /* Keep the control unknown if release cannot be proven. */ }
        }
      }
    }
    return result;
  })),
};

function withAccess(run) {
  return ({ access: key, ...args }) => {
    if (key !== access) throw new Error('请从 CLI 终端面板操作。');
    return run(args);
  };
}
