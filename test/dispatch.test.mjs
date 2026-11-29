import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { acknowledgeDispatch, claimSend, createDispatch, digestOf, dispatch, findDispatch,
  markConfirmed, markDispatchState, markMaybeSent, markUnknown, openDispatches, planOf } from '../scripts/dispatch.mjs';
import { openState } from '../scripts/state.mjs';
import { pathToFileURL } from 'node:url';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-dispatch-')));
  const previous = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = join(root, 'data');
  let db = openState();
  t.after(() => {
    db.close();
    if (previous === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const create = (requestId = 'request-0001', text = 'goal', channel = 'runner') => createDispatch(db, {
    project: '/fixture/project', backend: 'codex', requestId, digest: digestOf(text), channel, owner: 'test',
  });
  const reopen = () => { db.close(); db = openState(); };
  return { root, create, reopen, get db() { return db; } };
}

test('dispatch creation is idempotent per request and rejects different content', t => {
  const { db, create } = fixture(t);
  const first = create();
  assert.equal(first.created, true);
  assert.equal(first.record.state, 'queued');
  const again = create();
  assert.equal(again.created, false);
  assert.equal(again.record.id, first.record.id);
  assert.throws(() => create('request-0001', 'other goal'), /不同的派工内容/);
  assert.equal(findDispatch(db, '/fixture/project', 'request-0001', 'runner').state, 'queued');
});

test('a queued dispatch survives a restart and is never sent automatically', t => {
  const context = fixture(t);
  const { record } = context.create('request-0002');
  context.reopen();
  const after = dispatch(context.db, record.id);
  assert.equal(after.state, 'queued');
  assert.deepEqual(openDispatches(context.db, '/fixture/project').map(row => row.id), [record.id]);
});

test('maybe_sent persists across a crash before the native receipt', t => {
  const context = fixture(t);
  const { record } = context.create('request-0003');
  markMaybeSent(context.db, record.id);
  context.reopen();
  const after = dispatch(context.db, record.id);
  assert.equal(after.state, 'maybe_sent');
  assert.equal(after.session_id, null);
  assert.equal(acknowledgeDispatch(context.db, record.id).operator_ack_at > 0, true);
  assert.equal(dispatch(context.db, record.id).state, 'maybe_sent');
});

test('native confirmation needs a prior maybe_sent state and matching session', t => {
  const context = fixture(t);
  const { record } = context.create('request-0004');
  assert.throws(() => markConfirmed(context.db, record.id, 'session-a'), /没有原生回执/);
  markMaybeSent(context.db, record.id);
  assert.equal(markConfirmed(context.db, record.id, 'session-a').state, 'confirmed');
  assert.equal(markConfirmed(context.db, record.id, 'session-a').state, 'confirmed');
  assert.throws(() => markConfirmed(context.db, record.id, 'session-b'), /不同的原生会话/);
  assert.throws(() => markDispatchState(context.db, record.id, 'cancelled'), /不能再改为/);
});

test('manual acknowledgement never creates a confirmed dispatch', t => {
  const context = fixture(t);
  const { record } = context.create('request-0005', 'goal', 'terminal');
  acknowledgeDispatch(context.db, record.id);
  assert.equal(dispatch(context.db, record.id).state, 'queued');
  markMaybeSent(context.db, record.id);
  acknowledgeDispatch(context.db, record.id);
  assert.equal(dispatch(context.db, record.id).state, 'maybe_sent');
});

test('discarding a terminal dispatch records a terminal state', t => {
  const context = fixture(t);
  const { record } = context.create('request-0006', 'goal', 'terminal');
  markMaybeSent(context.db, record.id);
  assert.equal(markDispatchState(context.db, record.id, 'cancelled').state, 'cancelled');
  assert.throws(() => markMaybeSent(context.db, record.id), /不能再领取/);
});

test('only the first claimant may send, and a claim survives a restart', t => {
  const context = fixture(t);
  const { record } = context.create('request-0007');
  assert.equal(claimSend(context.db, record.id).state, 'maybe_sent');
  assert.equal(claimSend(context.db, record.id), null);
  context.reopen();
  assert.equal(claimSend(context.db, record.id), null);
  assert.equal(dispatch(context.db, record.id).state, 'maybe_sent');
});

test('the same request cannot bypass dedupe by switching channels', t => {
  const { create } = fixture(t);
  const first = create('request-0008', 'goal', 'terminal');
  const second = create('request-0008', 'goal', 'runner');
  assert.equal(second.created, false);
  assert.equal(second.record.id, first.record.id);
  assert.equal(second.record.channel, 'terminal');
});

test('a repeated dispatch returns the original execution plan', t => {
  const { db, create } = fixture(t);
  const plan = { backend: 'codex', source: 'project', configurationRevision: 3 };
  const first = createDispatch(db, { project: '/fixture/project', backend: 'codex', requestId: 'request-0009',
    digest: digestOf('goal'), channel: 'runner', owner: 'test', plan });
  const again = create('request-0009').record;
  assert.deepEqual(planOf(again), plan);
  assert.deepEqual(planOf(dispatch(db, first.record.id)), plan);
});

test('native confirmation rejects a different bound session', t => {
  const context = fixture(t);
  const { record } = context.create('request-0010');
  claimSend(context.db, record.id);
  assert.throws(() => markConfirmed(context.db, record.id, 'session-b', { expectedSession: 'session-a' }), /绑定不一致/);
  assert.equal(markConfirmed(context.db, record.id, 'session-a', { expectedSession: 'session-a' }).state, 'confirmed');
});

test('a failed external send leaves an unknown dispatch that cannot send again', t => {
  const context = fixture(t);
  const { record } = context.create('request-0011');
  claimSend(context.db, record.id);
  markUnknown(context.db, record.id);
  assert.equal(dispatch(context.db, record.id).state, 'unknown');
  assert.equal(claimSend(context.db, record.id), null);
  assert.throws(() => markDispatchState(context.db, record.id, 'cancelled'), /不能再改为/);
});

test('two separate processes race for one send claim and only one wins', async t => {
  const context = fixture(t);
  const { record } = context.create('request-0012');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts', 'dispatch.mjs')).href;
  const stateUrl = pathToFileURL(join(process.cwd(), 'scripts', 'state.mjs')).href;
  const script = `import { openState } from '${stateUrl}';
    import { claimSend } from '${moduleUrl}';
    const db = openState();
    process.stdout.write(claimSend(db, ${JSON.stringify(record.id)}) ? 'won' : 'lost');`;
  const run = () => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, PLUGIN_DATA: join(context.root, 'data') }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('close', () => resolve(output));
  });
  const outcomes = await Promise.all([run(), run()]);
  assert.deepEqual(outcomes.sort(), ['lost', 'won']);
  assert.equal(dispatch(context.db, record.id).state, 'maybe_sent');
});
