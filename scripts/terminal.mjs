import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node-pty';
import { executable } from './doctor.mjs';
import { projectRoot } from './state.mjs';
import { dashboard } from './tasks.mjs';

const access = randomUUID();
const sessions = new Map();
const submissions = new Map();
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
  if (!Object.hasOwn(programs, cli) || !projects().includes(project)) throw new Error('请选择已启用的工作树和 CLI。');
  const key = sessionKey(project, cli);
  const existing = sessions.get(key);
  if (existing && (!start || existing.exitCode === null)) return { id: existing.id, replayTo: existing.end };
  if (!start) return {};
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
  const session = { id: randomUUID(), pty, cols, rows, output: '', end: 0, exitCode: null, signal: null,
    pending: existing?.pending ?? [] };
  pty.onData(data => {
    session.end += data.length;
    session.output = (session.output + data).slice(-backlog);
  });
  pty.onExit(({ exitCode, signal }) => {
    session.exitCode = exitCode;
    session.signal = signal ?? null;
  });
  sessions.set(key, session);
  return { id: session.id, replayTo: 0 };
}

function findSession(id) {
  const session = [...sessions.values()].find(item => item.id === id);
  if (!session) throw new Error('终端连接已结束，请重新打开。');
  return session;
}

export function openTerminal({ project: path, cli = 'codex', goal, requestId }) {
  if (goal === undefined) {
    if (requestId !== undefined) throw new Error('派活需要提供 goal。');
    return { ...(path && { project: path, cli }), message: '在 CLI 终端面板选择工作树和 CLI。' };
  }
  if (!Object.hasOwn(programs, cli) || !path) throw new Error('派活需要指定工作树和受支持的 CLI。');
  const project = projectRoot(path);
  if (!projects().includes(project)) throw new Error('该工作树尚未启用。');
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId ?? '')) throw new Error('请提供有效的 requestId。');
  const prompt = goal.replace(/\r\n?/g, '\n').trim();
  if (!prompt || prompt.length > 8000 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(prompt)) {
    throw new Error('任务须为 1–8000 字的普通文本。');
  }
  const receiptKey = JSON.stringify([project, cli, requestId]);
  const digest = createHash('sha256').update(prompt).digest('hex');
  const previous = submissions.get(receiptKey);
  if (previous) {
    if (previous.digest !== digest) throw new Error('该 requestId 已用于其他任务。');
    return previous.result;
  }
  const key = sessionKey(project, cli);
  let session = sessions.get(key);
  const initialPrompt = cli === 'codex' && (!session || session.exitCode !== null) && !session?.pending.length;
  const text = `任务来自 Antigravity。\n\n${prompt}`;
  if (!session || session.exitCode !== null) {
    launch(project, cli, { cols: 100, rows: 32 }, initialPrompt ? text : undefined);
    session = sessions.get(key);
  }
  if (!initialPrompt && session.pending.length >= 8) throw new Error('该终端的待发送任务已满。');
  const result = {
    project, cli, requestId, state: initialPrompt ? 'started' : 'queued',
    message: initialPrompt ? '已在 CLI 终端启动任务。请在面板查看运行。' : '任务已送达 CLI 终端。请在提示词输入区就绪后粘贴并提交。',
  };
  if (!initialPrompt) session.pending.push({ id: randomUUID(), text, result });
  if (submissions.size >= 128) submissions.delete(submissions.keys().next().value);
  submissions.set(receiptKey, { digest, result });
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
    // Bracketed paste keeps line breaks inside the editor. Without it, paste one line without Enter.
    session.pty.write(bracketed
      ? `\x1b[200~${next.text.replaceAll('\n', '\r')}\x1b[201~`
      : next.text.replaceAll('\n', ' '));
  } else if (action !== 'discard') throw new Error('任务操作无效。');
  session.pending.shift();
  Object.assign(next.result, action === 'paste'
    ? { state: 'pasted', message: '已粘贴到 CLI，等待在终端提交。' }
    : { state: 'discarded', message: '已移除这项待发送任务。' });
  return {};
}

export function closeTerminals() {
  for (const session of sessions.values()) if (session.exitCode === null) session.pty.kill();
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
    clis: Object.entries(programs).map(([id, label]) => ({ id, label, installed: Boolean(executable(id)) })),
  })),
  terminal_open: appTool('Attach the CLI panel to a local pseudoterminal.', {
    access: str, project: str, cli: str, start: { type: 'boolean' }, ...size,
  }, ['access', 'project', 'cli', 'start'], withAccess(open)),
  terminal_io: appTool('Exchange local terminal input, output and dimensions with the CLI panel.', {
    access: str, id: str, cursor: num, input: str, ...size,
  }, ['access', 'id', 'cursor'], withAccess(exchange)),
  terminal_pending: appTool('Paste or discard a dispatched prompt from the CLI panel.', {
    access: str, id: str, dispatchId: str, action: str, bracketed: { type: 'boolean' },
  }, ['access', 'id', 'dispatchId', 'action'], withAccess(handlePending)),
};

function withAccess(run) {
  return ({ access: key, ...args }) => {
    if (key !== access) throw new Error('请从 CLI 终端面板操作。');
    return run(args);
  };
}
