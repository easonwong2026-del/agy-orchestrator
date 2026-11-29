import { randomUUID } from 'node:crypto';
import { spawn } from 'node-pty';
import { claimControl, releaseControl } from './control.mjs';
import { acknowledgeDispatch, claimSend, createDispatch, digestOf, markDispatchState, markUnknown, planOf, setUiState } from './dispatch.mjs';
import { executable } from './doctor.mjs';
import { backendInput, requireCodex } from './execution-plan.mjs';
import { openState, projectRoot } from './state.mjs';
import { dashboard, effectivePlan, projectSettings } from './tasks.mjs';

const access = randomUUID();
const sessions = new Map();
let db;
const state = () => db ??= openState();
const programs = { codex: 'Codex', claude: 'Claude Code', codebuddy: 'CodeBuddy' };
// shortcut: retain recent PTY output in memory; use terminal snapshots if longer scrollback is needed.
const backlog = 256 * 1024;
const pageSize = 32 * 1024;

function projects() {
  return dashboard({}).projects.filter(project => project.enabled).map(project => project.project);
}

function dimensions({ cols, rows }) {
  if (!Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 2 || rows > 300) {
    throw new Error('终端尺寸无效。');
  }
  return { cols, rows };
}

function open({ project, cli, start, ...size }) {
  if (!Object.hasOwn(programs, cli) || !projectSettings(project).enabled) throw new Error('请选择已启用的工作树和 CLI。');
  const key = sessionKey(project, cli);
  const existing = sessions.get(key);
  if (existing && (!start || existing.exitCode === null)) return { id: existing.id, replayTo: existing.end };
  if (!start) return {};
  requireCodex(cli);
  return launch(project, cli, size);
}

function sessionKey(project, cli) {
  return JSON.stringify([project, cli]);
}

function launch(project, cli, size, initialPrompt) {
  const key = sessionKey(project, cli);
  const existing = sessions.get(key);
  if (projectRoot(project) !== project) throw new Error('工作树路径已变化。');
  const binary = executable(cli);
  if (!binary) throw new Error(`${programs[cli]} 未安装或不在 PATH 中。`);
  const { cols, rows } = dimensions(size);
  if (!existing && sessions.size >= 6) {
    const finished = [...sessions].find(([, session]) => session.exitCode !== null && !session.pending.length);
    if (!finished) throw new Error('终端连接已满。请在现有终端中退出一个 CLI 后重试。');
    sessions.delete(finished[0]);
  }
  const pty = spawn(binary, initialPrompt ? ['--', initialPrompt] : [], {
    cwd: project, cols, rows, name: 'xterm-256color',
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  });
  const session = { id: randomUUID(), project, pty, cols, rows, output: '', end: 0, exitCode: null, signal: null,
    pending: existing?.pending ?? [] };
  pty.onData(data => {
    session.end += data.length;
    session.output = (session.output + data).slice(-backlog);
  });
  pty.onExit(({ exitCode, signal }) => {
    session.exitCode = exitCode;
    session.signal = signal ?? null;
    if (session.control) releaseControl(state(), { project, ref: session.control.ref, version: session.control.version });
    session.control = null;
  });
  sessions.set(key, session);
  return { id: session.id, replayTo: 0 };
}

function holdControl(project, dispatchId) {
  const held = claimControl(state(), { project, kind: 'terminal', ref: dispatchId, owner: process.pid });
  if (!held.claimed) throw new Error(`工作树已有活动占用：${held.current.kind}。`);
  return held.record.version;
}

function findSession(id) {
  const session = [...sessions.values()].find(item => item.id === id);
  if (!session) throw new Error('终端连接已结束，请重新打开。');
  return session;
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
    if (initialPrompt && !claimSend(state(), record.id)) {
      return { project, cli, requestId, dispatchId: record.id, dispatchState: 'maybe_sent',
        executionPlan: planSnapshot, state: 'started', message: '该请求已在其他调用中领取发送资格，未重复启动。' };
    }
    let control = null;
    if (initialPrompt) {
      try {
        control = { ref: record.id, version: holdControl(project, record.id) };
      } catch (error) {
        markUnknown(state(), record.id);
        throw error;
      }
    }
    try {
      launch(project, cli, { cols: 100, rows: 32 }, initialPrompt ? text : undefined);
    } catch (error) {
      markUnknown(state(), record.id);
      if (control) releaseControl(state(), { project, ref: control.ref, version: control.version });
      throw error;
    }
    session = sessions.get(key);
    if (control) session.control = control;
  }
  if (!initialPrompt && session.pending.length >= 8) throw new Error('该终端的待发送任务已满。');
  const dispatchState = initialPrompt ? 'maybe_sent' : 'queued';
  const result = {
    project, cli, requestId, dispatchId: record.id, dispatchState,
    state: initialPrompt ? 'started' : 'queued',
    executionPlan: { ...plan, mode: 'interactive', authorization: { source: 'project_enabled', revision: profile.version } },
    message: initialPrompt ? '已在 CLI 终端启动任务。请在面板查看运行。' : '任务已送达 CLI 终端。请在提示词输入区就绪后粘贴并提交。',
  };
  if (!initialPrompt) session.pending.push({ id: randomUUID(), dispatchId: record.id, text, result });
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
    if (input) session.pty.write(input);
  }
  const base = session.end - session.output.length;
  const from = Math.max(0, cursor - base);
  const output = session.output.slice(from, from + pageSize);
  const next = base + from + output.length;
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
    // Only the claimant may write; a failed write leaves an uncertain dispatch behind.
    if (!claimSend(state(), next.dispatchId)) throw new Error('该任务已领取发送资格，不能再次粘贴。');
    if (!session.control) session.control = { ref: next.dispatchId, version: holdControl(session.project, next.dispatchId) };
    setUiState(state(), next.dispatchId, 'pasted');
    try {
      // Bracketed paste keeps line breaks inside the editor. Without it, paste one line without Enter.
      session.pty.write(bracketed
        ? `\x1b[200~${next.text.replaceAll('\n', '\r')}\x1b[201~`
        : next.text.replaceAll('\n', ' '));
    } catch (error) {
      markUnknown(state(), next.dispatchId);
      throw error;
    }
  } else if (action === 'discard') {
    markDispatchState(state(), next.dispatchId, 'cancelled');
    setUiState(state(), next.dispatchId, 'discarded');
  } else throw new Error('任务操作无效。');
  session.pending.shift();
  Object.assign(next.result, action === 'paste'
    ? { state: 'pasted', message: '已粘贴到 CLI，等待在终端提交。' }
    : { state: 'discarded', message: '已移除这项待发送任务。' });
  return {};
}

export function closeTerminals() {
  for (const session of sessions.values()) if (session.exitCode === null) session.pty.kill();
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
  }, ['access', 'project', 'cli', 'start'], withAccess(open)),
  terminal_io: appTool('Exchange local terminal input, output and dimensions with the CLI panel.', {
    access: str, id: str, cursor: num, input: str, ...size,
  }, ['access', 'id', 'cursor'], withAccess(exchange)),
  terminal_pending: appTool('Paste or discard a dispatched prompt from the CLI panel.', {
    access: str, id: str, dispatchId: str, action: str, bracketed: { type: 'boolean' },
  }, ['access', 'id', 'dispatchId', 'action'], withAccess(handlePending)),
  terminal_ack: appTool('Record that the operator saw the CLI accept a prompt. This is manual evidence, never a native confirmation.', {
    access: str, dispatchId: str,
  }, ['access', 'dispatchId'], withAccess(({ dispatchId }) => {
    const record = acknowledgeDispatch(state(), dispatchId);
    return { dispatchId: record.id, state: record.state, operatorAcknowledgedAt: record.operator_ack_at };
  })),
};

function withAccess(run) {
  return ({ access: key, ...args }) => {
    if (key !== access) throw new Error('请从 CLI 终端面板操作。');
    return run(args);
  };
}
