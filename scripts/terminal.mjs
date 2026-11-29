import { randomUUID } from 'node:crypto';
import { spawn } from 'node-pty';
import { executable } from './doctor.mjs';
import { projectRoot } from './state.mjs';
import { dashboard } from './tasks.mjs';

const access = randomUUID();
const sessions = new Map();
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
  const key = JSON.stringify([project, cli]);
  const existing = sessions.get(key);
  if (existing && (!start || existing.exitCode === null)) return { id: existing.id, replayTo: existing.end };
  if (!start) return {};
  if (projectRoot(project) !== project) throw new Error('工作树路径已变化。');
  const binary = executable(cli);
  if (!binary) throw new Error(`${programs[cli]} 未安装或不在 PATH 中。`);
  const { cols, rows } = dimensions(size);
  if (!existing && sessions.size >= 6) {
    const finished = [...sessions].find(([, session]) => session.exitCode !== null);
    if (!finished) throw new Error('终端连接已满。请在现有终端中退出一个 CLI 后重试。');
    sessions.delete(finished[0]);
  }
  const pty = spawn(binary, [], {
    cwd: project, cols, rows, name: 'xterm-256color',
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  });
  const session = { id: randomUUID(), pty, cols, rows, output: '', end: 0, exitCode: null, signal: null };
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

function exchange({ id, cursor, input, ...size }) {
  const session = [...sessions.values()].find(item => item.id === id);
  if (!session) throw new Error('终端连接已结束，请重新打开。');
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
  return { output, cursor: next, truncated: cursor < base, more: next < session.end,
    exitCode: session.exitCode, signal: session.signal };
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
};

function withAccess(run) {
  return ({ access: key, ...args }) => {
    if (key !== access) throw new Error('请从 CLI 终端面板操作。');
    return run(args);
  };
}
