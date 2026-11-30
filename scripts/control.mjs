import { isAbsolute } from 'node:path';
import { isProcess, parseProcessRecord } from './process-ownership.mjs';

const scopeOf = project => `project:${project}`;
const kinds = new Set(['runner', 'verify', 'apply', 'terminal', 'manual', 'takeover']);
const refPattern = /^[a-zA-Z0-9_.:-]{1,200}$/;

function checkProject(project) {
  if (typeof project !== 'string' || !isAbsolute(project) || project.includes('\0')) {
    throw new Error('占用检查需要真实工作树绝对路径。');
  }
}

function checkRef(ref) {
  if (typeof ref !== 'string' || !refPattern.test(ref)) throw new Error('占用引用格式无效。');
}

function checkVersion(version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('占用版本必须是正整数。');
}

function checkKind(kind) {
  if (!kinds.has(kind)) throw new Error('占用类型无效。');
}

export function inspectControl(db, project) {
  return db.prepare('SELECT * FROM control WHERE scope = ?').get(scopeOf(project)) ?? null;
}

function run(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = action();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Single entry for runner, PTY, verify, apply, takeover and recovery. Every
// caller reserves the same worktree-scoped row; no entry keeps a private lock.
export function acquireControl(db, { project, kind, ref, owner, candidate = null, process = null, at = Date.now() }, inTransaction = false) {
  checkProject(project);
  checkKind(kind);
  checkRef(ref);
  owner = typeof owner === 'number' && Number.isSafeInteger(owner) ? String(owner) : owner;
  if (typeof owner !== 'string' || !owner || owner.length > 200) throw new Error('占用持有者无效。');
  if (candidate !== null && (typeof candidate !== 'string' || candidate.length > 512)) throw new Error('候选标识无效。');
  const action = () => {
    const current = inspectControl(db, project);
    if (current) return { claimed: false, current };
    // A monotonic per-worktree version means a stale holder cannot release a newer claim.
    const { version } = db.prepare(`INSERT INTO control_versions (scope, version) VALUES (?, 1)
      ON CONFLICT(scope) DO UPDATE SET version = version + 1 RETURNING version`).get(scopeOf(project));
    db.prepare(`INSERT INTO control (scope, project, candidate, kind, ref, owner, version, state, acquired_at, heartbeat_at, process)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?)`)
      .run(scopeOf(project), project, candidate, kind, ref, owner, version, at, at,
        process ? JSON.stringify(process) : null);
    return { claimed: true, record: inspectControl(db, project) };
  };
  return inTransaction ? action() : run(db, action);
}

export const claimControl = acquireControl;

export function controlFor(db, { project, ref, version }) {
  checkProject(project);
  checkRef(ref);
  checkVersion(version);
  return db.prepare('SELECT * FROM control WHERE scope = ? AND ref = ? AND version = ?')
    .get(scopeOf(project), ref, version) ?? null;
}

export function assertControl(db, { project, ref, version, allowUnknown = false }) {
  const row = controlFor(db, { project, ref, version });
  if (!row) throw Object.assign(new Error('控制权已释放或已由其他操作接管。'), { code: 'control_lost' });
  if (row.state === 'unknown' && !allowUnknown) {
    throw Object.assign(new Error('控制权归属未知，需先人工核查。'), { code: 'control_unknown' });
  }
  return row;
}

export function ownsControl(db, { project, ref, version }) {
  try {
    return Boolean(controlFor(db, { project, ref, version }));
  } catch {
    return false;
  }
}

export function releaseControl(db, { project, ref, version }, inTransaction = false) {
  checkProject(project);
  checkRef(ref);
  checkVersion(version);
  const action = () => db.prepare('DELETE FROM control WHERE scope = ? AND ref = ? AND version = ?')
    .run(scopeOf(project), ref, version).changes > 0;
  return inTransaction ? action() : run(db, action);
}

// Unknown ownership stays claimed; only an explicit human resolution removes it.
export function retainControl(db, { project, ref, version }, inTransaction = false) {
  checkProject(project);
  checkRef(ref);
  checkVersion(version);
  const action = () => db.prepare("UPDATE control SET state = 'unknown', heartbeat_at = ? WHERE scope = ? AND ref = ? AND version = ?")
    .run(Date.now(), scopeOf(project), ref, version).changes > 0;
  return inTransaction ? action() : run(db, action);
}

export function heartbeatControl(db, { project, ref, version, at = Date.now() }) {
  checkProject(project);
  checkRef(ref);
  checkVersion(version);
  db.prepare('UPDATE control SET heartbeat_at = ? WHERE scope = ? AND ref = ? AND version = ?')
    .run(at, scopeOf(project), ref, version);
}

// Transfer keeps the version, so a stale runner cannot release or overwrite the
// manual session that inherited its control.
export function transferControl(db, { project, ref, version, kind, owner, process = null, at = Date.now() }, inTransaction = false) {
  checkProject(project);
  checkRef(ref);
  checkVersion(version);
  checkKind(kind);
  owner = typeof owner === 'number' && Number.isSafeInteger(owner) ? String(owner) : owner;
  if (typeof owner !== 'string' || !owner || owner.length > 200) throw new Error('占用持有者无效。');
  const action = () => db.prepare(`UPDATE control SET kind = ?, owner = ?, process = ?, heartbeat_at = ?
    WHERE scope = ? AND ref = ? AND version = ? AND state = 'held'`)
    .run(kind, owner, process ? JSON.stringify(process) : null, at, scopeOf(project), ref, version).changes > 0;
  return inTransaction ? action() : run(db, action);
}

export function recordControlProcess(db, { project, ref, version, process }) {
  checkProject(project);
  checkRef(ref);
  checkVersion(version);
  if (!process) throw new Error('缺少进程归属证据。');
  db.prepare('UPDATE control SET process = ?, heartbeat_at = ? WHERE scope = ? AND ref = ? AND version = ?')
    .run(JSON.stringify(process), Date.now(), scopeOf(project), ref, version);
}

function rawProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function evidenceProcess(value, commandIncludes) {
  const record = parseProcessRecord(value);
  if (!record) return false;
  return isProcess(record, { commandIncludes });
}

function processEvidence(db, row) {
  const evidence = [];
  const add = (label, value, commandIncludes = null) => {
    const record = parseProcessRecord(value);
    if (!record) return;
    evidence.push({ label, pid: record.pid, owned: evidenceProcess(record, commandIncludes), record });
  };
  const task = row.kind === 'apply' ? null : db.prepare('SELECT * FROM tasks WHERE id = ?').get(row.ref);
  if (task) {
    add('runner', task.runner_process);
    add('cli', task.cli_process, null);
    if (task.runner_pid && !task.runner_process) evidence.push({ label: 'runner_unverified', pid: task.runner_pid, owned: false, record: null });
    if (task.cli_pid && !task.cli_process) evidence.push({ label: 'cli_unverified', pid: task.cli_pid, owned: false, record: null });
  }
  if (row.kind === 'apply') {
    const integration = db.prepare('SELECT pid, journal FROM integrations WHERE id = ?').get(row.ref);
    let journal = null;
    try { journal = integration ? JSON.parse(integration.journal) : null; } catch { /* Historical journal. */ }
    if (journal?.processActive !== false) {
      if (journal?.process) add('apply', journal.process, null);
      else if (integration?.pid) evidence.push({ label: 'apply_unverified', pid: integration.pid, owned: false, record: null });
    }
  }
  const terminal = db.prepare('SELECT pid, process, state FROM terminals WHERE control_ref = ? ORDER BY started_at DESC LIMIT 1').get(row.ref);
  if (terminal) add('terminal', terminal.process, null);
  if (terminal?.pid && !terminal.process) evidence.push({ label: 'terminal_unverified', pid: terminal.pid, owned: false, record: null });
  add('control', row.process, null);
  return evidence;
}

function liveEvidence(evidence) {
  return evidence.filter(item => item.owned || rawProcessAlive(item.pid));
}

// Manual release only after the operator records why. A verified live owner
// always blocks. A live PID without a matching start/command needs an explicit
// --allow-unverified decision, recorded as operator_unverified, never as
// process_absent and never with a blind kill.
export function manualRelease(db, { project, ref, version, reason, allowUnverified = false, at = Date.now() }) {
  checkProject(project);
  checkRef(ref);
  checkVersion(version);
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500 || /[\r\n\0]/.test(reason)) {
    throw new Error('请记录单行人工处理原因（1–500 字）。');
  }
  return run(db, () => {
    const row = db.prepare('SELECT * FROM control WHERE scope = ?').get(scopeOf(project));
    if (!row) throw new Error('该工作树没有占用记录。');
    if (row.ref !== ref || row.version !== version) throw new Error('占用引用或版本不匹配，拒绝解除。');
    const evidence = processEvidence(db, row);
    const live = liveEvidence(evidence);
    if (live.some(item => item.owned)) {
      throw new Error(`原任务仍有活动进程（${live.filter(item => item.owned).map(item => item.label).join(', ')}），不能解除占用。`);
    }
    if (live.length && !allowUnverified) {
      throw new Error('存在无法核对归属的活动 PID。请先在本机确认，或以 --allow-unverified 明确记录人工处理。');
    }
    const resolution = live.length ? 'operator_unverified' : 'process_absent';
    const audit = db.prepare(`INSERT INTO control_releases (scope, ref, version, kind, reason, resolution, released_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(scopeOf(project), ref, version, row.kind, reason.trim(), resolution, at);
    db.prepare('DELETE FROM control WHERE scope = ?').run(scopeOf(project));
    const task = db.prepare('SELECT id, state, takeover_id FROM tasks WHERE id = ?').get(ref);
    if (task && ['preparing', 'running', 'stopping', 'unknown', 'manual_control'].includes(task.state)) {
      db.prepare("UPDATE tasks SET state = 'interrupted', evidence = ? WHERE id = ? AND state = ?")
        .run(JSON.stringify({ manualRecovery: { reason: reason.trim(), at: new Date(at).toISOString(), previous: task.state,
          resolution } }), task.id, task.state);
    }
    if (task?.takeover_id) {
      db.prepare(`UPDATE takeovers SET state = CASE WHEN state IN ('returned', 'cancelled') THEN state ELSE 'cancelled' END,
        audit = ?, updated_at = ? WHERE id = ?`).run(reason.trim(), at, task.takeover_id);
    }
    db.prepare("UPDATE terminals SET state = CASE WHEN state = 'running' THEN 'unknown' ELSE state END WHERE control_ref = ?")
      .run(ref);
    return { released: true, auditId: Number(audit.lastInsertRowid), resolution, previous: row, evidence };
  });
}

// Repair a database that was created before the control record existed, or
// whose owner disappeared. This never restarts work and never fabricates a
// native confirmation.
export function reconcileControls(db, { project = null, now = Date.now() } = {}) {
  return run(db, () => {
    const controls = db.prepare(`SELECT * FROM control ${project ? 'WHERE project = ?' : ''}`)
      .all(...(project ? [project] : []));
    const changed = [];
    for (const row of controls) {
      const evidence = processEvidence(db, row);
      const live = liveEvidence(evidence);
      if (live.some(item => item.owned)) {
        db.prepare('UPDATE control SET heartbeat_at = ? WHERE scope = ? AND version = ?').run(now, row.scope, row.version);
        continue;
      }
      if (live.length) {
        db.prepare("UPDATE control SET state = 'unknown', heartbeat_at = ? WHERE scope = ? AND version = ?")
          .run(now, row.scope, row.version);
        changed.push({ ref: row.ref, kind: row.kind, state: 'unknown', evidence });
        continue;
      }
      const task = db.prepare('SELECT id, state, launch_state FROM tasks WHERE id = ?').get(row.ref);
      if (task && ['preparing', 'running', 'stopping', 'unknown', 'manual_control'].includes(task.state)) {
        const next = task.state === 'stopping' ? 'cancelled' : 'interrupted';
        db.prepare('UPDATE tasks SET state = ?, evidence = ? WHERE id = ? AND state = ?')
          .run(next, JSON.stringify({ reconciled: true, previous: task.state, at: new Date(now).toISOString() }), task.id, task.state);
        db.prepare(`UPDATE takeovers SET state = CASE WHEN state IN ('stopping', 'stopped', 'resuming', 'manual')
          THEN 'blocked' ELSE state END, updated_at = ? WHERE task_id = ?`).run(now, task.id);
      }
      if (row.kind === 'apply') {
        const integration = db.prepare("SELECT id, state FROM integrations WHERE id = ? AND state = 'applying'").get(row.ref);
        if (integration) db.prepare("UPDATE integrations SET state = 'needs_recovery' WHERE id = ?").run(integration.id);
      }
      db.prepare('DELETE FROM control WHERE scope = ? AND version = ?').run(row.scope, row.version);
      changed.push({ ref: row.ref, kind: row.kind, state: 'released', evidence });
    }
    db.exec(`UPDATE dispatches SET state = 'failed', updated_at = ${Number(now)}
      WHERE state = 'queued' AND task_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id = dispatches.task_id
          AND tasks.state IN ('preparing', 'running', 'stopping'))`);
    db.exec(`UPDATE dispatches SET state = 'unknown', updated_at = ${Number(now)}
      WHERE state = 'maybe_sent' AND task_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id = dispatches.task_id
          AND tasks.state IN ('preparing', 'running', 'stopping'))`);
    return { checked: controls.length, changed };
  });
}
