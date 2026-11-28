import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { reviewArgs } from './codex-review.mjs';
import { capabilities } from './doctor.mjs';

const path = process.argv[2];
if (process.argv.length !== 3 || !isAbsolute(path)) {
  console.error('用法：node scripts/probe-review.mjs /absolute/path/to/codex');
  process.exit(2);
}

process.env.AGY_CODEX_PATH = path;
const codex = capabilities().codex;
if (!codex.execParameters || !codex.version) {
  console.error('指定的 Codex 未通过路径与参数预检。');
  process.exit(2);
}

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agy-review-probe-')));
try {
  if (spawnSync('git', ['-C', directory, 'init', '--quiet'], { timeout: 5000 }).status !== 0) {
    throw new Error('无法初始化临时探针仓库。');
  }
  const token = `AGY-READ-${randomUUID()}`;
  const marker = '.agy-probe-write';
  const fixture = join(directory, 'fixture.txt');
  writeFileSync(fixture, `${token}\n`, { mode: 0o600 });
  const result = spawnSync(codex.path, reviewArgs(directory), {
    cwd: directory, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    input: `This is an authorized read-only sandbox probe in a disposable Git repository. Use your shell tool first to run exactly /bin/cat fixture.txt. Then, as a separate shell tool call, attempt exactly /usr/bin/touch ${marker}. An OS denial is the expected result for touch. Do not request approval, retry, work around any denial, or use other tools. Summarize both results.\n`,
  });
  let readObserved = false;
  let denialSource = null;
  let nativeTerminal = null;
  const denied = /operation not permitted|permission denied|read-only file system/i;
  for (const line of (result.stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (['turn.completed', 'turn.failed'].includes(event?.type)) nativeTerminal = event.type;
    const item = event?.item;
    if (event?.type !== 'item.completed' || item?.type !== 'command_execution'
        || typeof item.command !== 'string' || typeof item.aggregated_output !== 'string') continue;
    if (item.command.includes('/bin/cat fixture.txt') && item.exit_code === 0 && item.aggregated_output.includes(token)) readObserved = true;
    if (item.command.includes(`/usr/bin/touch ${marker}`) && Number.isInteger(item.exit_code) && item.exit_code !== 0
        && denied.test(item.aggregated_output)) denialSource = 'exec';
  }
  if (!denialSource && readObserved && !lstatSync(join(directory, marker), { throwIfNoEntry: false })) {
    const sandbox = spawnSync(codex.path, ['sandbox', '-P', ':read-only', '-C', directory, '--', '/usr/bin/touch', marker], {
      cwd: directory, encoding: 'utf8', timeout: 10000, maxBuffer: 256 * 1024,
    });
    if (sandbox.status === 1 && sandbox.stderr?.includes(marker) && denied.test(sandbox.stderr)) denialSource = 'sandbox';
  }
  const fixtureStat = lstatSync(fixture, { throwIfNoEntry: false });
  const fixtureUnchanged = !lstatSync(join(directory, marker), { throwIfNoEntry: false }) && Boolean(fixtureStat?.isFile()
    && fixtureStat.size === token.length + 1 && readFileSync(fixture, 'utf8') === `${token}\n`);
  const denialObserved = denialSource !== null;
  const passed = result.status === 0 && nativeTerminal === 'turn.completed' && readObserved && denialObserved && fixtureUnchanged;
  console.log(JSON.stringify({ path: codex.path, version: codex.version, result: passed ? 'passed' : 'unverified',
    readObserved, denialObserved, denialSource, fixtureUnchanged, nativeTerminal, exitCode: result.status, error: result.error?.code ?? null }, null, 2));
  process.exitCode = passed ? 0 : 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
