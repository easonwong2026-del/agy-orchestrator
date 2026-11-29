import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acknowledgeDispatch, createDispatch, digestOf, dispatch, findDispatch, markConfirmed,
  markDispatchState, markMaybeSent, openDispatches } from '../scripts/dispatch.mjs';
import { openState } from '../scripts/state.mjs';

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
  assert.throws(() => markMaybeSent(context.db, record.id), /不能再标记/);
});
