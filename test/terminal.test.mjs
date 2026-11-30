import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('terminal panel attaches to a real PTY, forwards input and resize, and observes native exit', { timeout: 12000 }, async t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'agy-terminal-')));
  const fixture = join(project, 'codex');
  writeFileSync(fixture, `#!${process.execPath}
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write('READY ' + process.stdout.columns + 'x' + process.stdout.rows + '\\n');
if (process.argv.length > 2) console.log('ARGS ' + JSON.stringify(process.argv.slice(2)));
process.stdout.on('resize', () => console.log('SIZE ' + process.stdout.columns + 'x' + process.stdout.rows));
process.stdin.on('data', input => {
  if (input === '\\x04') process.exit(7);
  console.log('KEY ' + JSON.stringify(input));
});
`, { mode: 0o700 });
  execFileSync('git', ['-C', project, 'init', '-q']);
  const env = { ...process.env, PLUGIN_DATA: join(project, 'data'), AGY_CODEX_PATH: fixture };
  const script = name => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));
  execFileSync(process.execPath, [script('configure'), 'enable', project], { env, stdio: 'pipe' });
  const server = spawn(process.execPath, [script('server')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit');
      server.stdin.end();
      await exit;
    }
    const db = new DatabaseSync(join(project, 'data', 'orchestrator-v1.sqlite'));
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM control').get().count, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM terminals WHERE state = 'running'").get().count, 0);
    } finally {
      db.close();
    }
    rmSync(project, { recursive: true, force: true });
  });
  const requests = new Map();
  let sequence = 0;
  createInterface({ input: server.stdout }).on('line', line => {
    const { id, result } = JSON.parse(line);
    requests.get(id)?.(result);
    requests.delete(id);
  });
  function call(name, args = {}) {
    return new Promise(resolve => {
      const id = ++sequence;
      requests.set(id, resolve);
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    });
  }
  const terminal = async (name, args) => {
    const result = await call(name, args);
    assert(!result.isError, result.content?.[0]?.text);
    assert.deepEqual(result.content, []);
    return result._meta.terminal;
  };
  const options = await terminal('terminal_options');
  assert.deepEqual(options.projects, [project]);
  assert(options.clis.find(cli => cli.id === 'codex').installed);
  const { access } = options;
  const params = { access, project, cli: 'codex', cols: 80, rows: 24 };
  assert((await call('terminal_open', { ...params, access: 'invalid', start: true })).isError);
  assert.match((await call('terminal_open', { ...params, cli: '', start: true })).content[0].text, /工具参数/);
  assert.deepEqual(await terminal('terminal_open', { ...params, start: false }), {});
  const { id } = await terminal('terminal_open', { ...params, start: true });
  let cursor = 0;
  let observed = '';
  async function io(args = {}) {
    const result = await terminal('terminal_io', { access, id, cursor, ...args });
    cursor = result.cursor;
    observed += result.output;
    return result;
  }
  async function waitFor(predicate) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const result = await io();
      if (predicate(result)) return;
      await sleep(40);
    }
    assert.fail(`Unexpected terminal output: ${observed}`);
  }
  await waitFor(() => observed.includes('READY 80x24'));
  assert.deepEqual(await terminal('terminal_open', { ...params, start: false }), { id, replayTo: cursor });
  assert.match((await terminal('terminal_io', { access, id, cursor: 0 })).output, /READY 80x24/);
  await io({ input: '中文😀', cols: 105, rows: 31 });
  await waitFor(() => observed.includes('SIZE 105x31') && observed.includes('KEY "中文😀"'));
  await io({ input: '\x03' });
  await waitFor(() => observed.includes('KEY "\\u0003"'));
  const dispatch = async args => (await call('open_terminal', args)).structuredContent;
  execFileSync(process.execPath, [script('configure'), 'set-default', 'codebuddy', project], { env, stdio: 'pipe' });
  assert.match((await call('open_terminal', { project, goal: 'No fallback', requestId: 'blocked-001' })).content[0].text,
    /codebuddy 尚未就绪/);
  assert.match((await call('terminal_open', { ...params, cli: 'claude', start: true })).content[0].text, /claude 尚未就绪/);
  assert.deepEqual((await call('set_session_pin', { project, cli: 'codex', expiresAt: Date.now() + 60000 })).structuredContent,
    { ready: false, reason: 'host_session_unavailable' });
  assert((await call('set_session_pin', { project, cli: 'codex', hostSession: 'fake' })).isError);
  const goal = 'Carry out SECOND_SMOKE\nThen return the result.';
  const job = { project, cli: 'codex', goal, requestId: 'queue-smoke-01' };
  assert.equal((await dispatch(job)).state, 'queued');
  assert.equal((await dispatch(job)).state, 'queued');
  assert((await call('open_terminal', { ...job, goal: 'different' })).isError);
  assert((await call('open_terminal', { ...job, requestId: 'queue-bad-01', goal: 'Hello\x1b[201~' })).isError);
  const { pending } = await io();
  assert.equal(pending.count, 1);
  assert.match(pending.text, /SECOND_SMOKE/);
  assert(!observed.includes('SECOND_SMOKE'));
  const paste = { access, id, dispatchId: pending.id, action: 'paste', bracketed: true };
  assert.deepEqual(await terminal('terminal_pending', paste), {});
  assert((await call('terminal_pending', paste)).isError);
  await waitFor(() => observed.includes('SECOND_SMOKE'));
  assert.match(observed, /\\u001b\[200~[^]*SECOND_SMOKE\\rThen return the result\.\\u001b\[201~/);
  assert.equal((await dispatch(job)).state, 'pasted');
  await io({ input: '\x04' });
  await waitFor(result => result.exitCode === 7);
  const fresh = { ...job, requestId: 'new-smoke-01', goal: 'FIRST_SMOKE' };
  assert.equal((await dispatch(fresh)).state, 'started');
  const opened = await terminal('terminal_open', { ...params, start: false });
  assert.notEqual(opened.id, id);
  assert.equal((await dispatch(fresh)).state, 'started');
  let page;
  for (let attempt = 0; attempt < 60; attempt++) {
    page = await terminal('terminal_io', { access, id: opened.id, cursor: 0 });
    if (page.output.includes('FIRST_SMOKE')) break;
    await sleep(40);
  }
  assert.match(page.output, /ARGS \["--","[^"]*FIRST_SMOKE"\]/);
  assert.equal((await dispatch({ ...job, requestId: 'revoke-queue-01' })).state, 'queued');
  const queued = await terminal('terminal_io', { access, id: opened.id, cursor: page.cursor });
  execFileSync(process.execPath, [script('configure'), 'disable', project], { env, stdio: 'pipe' });
  const revoked = await call('terminal_pending', { access, id: opened.id, dispatchId: queued.pending.id, action: 'paste' });
  assert.match(revoked.content[0].text, /项目授权已变化/);
});
