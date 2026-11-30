import { createHash, randomUUID } from 'node:crypto';

// queued: intent persisted, nothing sent. maybe_sent: persisted before an external side effect.
// confirmed: a CLI native receipt tied to this dispatch. operator_ack_at never proves delivery.
const channels = ['terminal', 'runner'];
const terminalStates = ['failed', 'cancelled', 'unknown'];
const pattern = /^[a-f0-9]{64}$/;

export const digestOf = text => createHash('sha256').update(text).digest('hex');

export function insertDispatch(db, { project, backend, requestId, digest, channel, taskId = null, owner, uiState = 'queued', plan = null, at = Date.now() }) {
  if (typeof project !== 'string' || !project) throw new Error('派工缺少工作树。');
  if (!pattern.test(digest ?? '')) throw new Error('派工摘要无效。');
  if (!channels.includes(channel)) throw new Error('派工通道无效。');
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId ?? '')) throw new Error('派工 requestId 无效。');
  const id = randomUUID();
  db.prepare(`INSERT INTO dispatches (id, project, backend, channel, request_id, digest, task_id, state, owner, ui_state, plan, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`)
    .run(id, project, backend, channel, requestId, digest, taskId, String(owner), uiState,
      plan === null ? null : JSON.stringify(plan), at, at);
  return dispatch(db, id);
}

export function createDispatch(db, options) {
  db.exec('BEGIN IMMEDIATE');
  try {
    // One request id per project: switching between terminal and runner must not bypass dedupe.
    const existing = db.prepare('SELECT * FROM dispatches WHERE project = ? AND request_id = ?')
      .get(options.project, options.requestId);
    if (existing) {
      if (existing.digest !== options.digest) throw new Error('此请求 ID 已用于不同的派工内容。');
      db.exec('COMMIT');
      return { record: existing, created: false };
    }
    const record = insertDispatch(db, options);
    db.exec('COMMIT');
    return { record, created: true };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function dispatch(db, id) {
  const row = db.prepare('SELECT * FROM dispatches WHERE id = ?').get(id);
  if (!row) throw new Error('找不到该派工记录。');
  return row;
}

export function findDispatch(db, project, requestId, channel) {
  return db.prepare('SELECT * FROM dispatches WHERE project = ? AND request_id = ? AND channel = ?')
    .get(project, requestId, channel) ?? null;
}

export function findDispatchByRequest(db, project, requestId) {
  return db.prepare('SELECT * FROM dispatches WHERE project = ? AND request_id = ?')
    .get(project, requestId) ?? null;
}

// Only the caller that wins this transition may perform the external side effect.
export function claimSend(db, id, { at = Date.now(), by = null } = {}) {
  if (typeof at !== 'number') throw new Error('派工领取时间无效。');
  const changed = db.prepare(`UPDATE dispatches SET state = 'maybe_sent', claimed_at = ?, claimed_by = ?, updated_at = ?
    WHERE id = ? AND state = 'queued'`).run(at, by === null ? null : String(by), at, id);
  return changed.changes ? dispatch(db, id) : null;
}

export function markMaybeSent(db, id, at = Date.now()) {
  const row = claimSend(db, id, { at });
  if (row) return row;
  const current = dispatch(db, id);
  if (current.state === 'maybe_sent') return current;
  throw new Error(`派工处于 ${current.state}，不能再领取发送资格。`);
}

export function markConfirmed(db, id, sessionId, { expectedSession = null, at = Date.now() } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('原生回执缺少会话标识。');
  if (expectedSession && expectedSession !== sessionId) throw new Error('原生会话与任务绑定不一致。');
  const changed = db.prepare("UPDATE dispatches SET state = 'confirmed', session_id = ?, updated_at = ? WHERE id = ? AND state = 'maybe_sent'")
    .run(sessionId, at, id);
  if (changed.changes) return dispatch(db, id);
  const row = dispatch(db, id);
  if (row.state === 'confirmed') {
    if (row.session_id !== sessionId) throw new Error('同一派工出现了不同的原生会话。');
    return row;
  }
  throw new Error(`派工处于 ${row.state}，没有原生回执不能确认。`);
}

export function cancelDispatch(db, id, { at = Date.now() } = {}) {
  const changed = db.prepare(`UPDATE dispatches SET state = 'cancelled', updated_at = ?
    WHERE id = ? AND state IN ('queued', 'maybe_sent')`).run(at, id);
  return changed.changes > 0;
}

export function cancelTaskDispatches(db, taskIds, at = Date.now()) {
  if (!Array.isArray(taskIds) || !taskIds.length) return 0;
  const placeholders = taskIds.map(() => '?').join(', ');
  return db.prepare(`UPDATE dispatches SET state = 'cancelled', updated_at = ?
    WHERE task_id IN (${placeholders}) AND state = 'queued'`).run(at, ...taskIds).changes;
}

export function markDispatchState(db, id, state, at = Date.now()) {
  if (!terminalStates.includes(state)) throw new Error('派工终态无效。');
  const changed = db.prepare(`UPDATE dispatches SET state = ?, updated_at = ?
    WHERE id = ? AND state IN ('queued', 'maybe_sent')`).run(state, at, id);
  if (changed.changes) return dispatch(db, id);
  const row = dispatch(db, id);
  if (row.state === state) return row;
  throw new Error(`派工处于 ${row.state}，不能再改为 ${state}。`);
}

export function setUiState(db, id, uiState, at = Date.now()) {
  db.prepare('UPDATE dispatches SET ui_state = ?, updated_at = ? WHERE id = ?').run(uiState, at, id);
  return dispatch(db, id);
}

// A manual acknowledgement is separate evidence; it never becomes a native confirmation.
export function acknowledgeDispatch(db, id, at = Date.now()) {
  db.prepare('UPDATE dispatches SET operator_ack_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
  return dispatch(db, id);
}

export function planOf(row) {
  if (!row?.plan) return null;
  try { return JSON.parse(row.plan); } catch { return null; }
}

export function markUnknown(db, id, at = Date.now()) {
  return markDispatchState(db, id, 'unknown', at);
}

export function openDispatches(db, project = null) {
  const query = `SELECT * FROM dispatches WHERE state IN ('queued', 'maybe_sent', 'unknown')
    ${project ? 'AND project = ?' : ''} ORDER BY created_at`;
  return project ? db.prepare(query).all(project) : db.prepare(query).all();
}
