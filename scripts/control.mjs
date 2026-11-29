const scopeOf = project => `project:${project}`;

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

// One writer per worktree. The row carries the owner, control version and reference so a stale
// owner cannot release a newer claim.
export function claimControl(db, { project, kind, ref, owner, candidate = null, at = Date.now() }, inTransaction = false) {
  const action = () => {
    const current = inspectControl(db, project);
    if (current) return { claimed: false, current };
    // A monotonic per-worktree version means a stale holder cannot release a newer claim.
    const { version } = db.prepare(`INSERT INTO control_versions (scope, version) VALUES (?, 1)
      ON CONFLICT(scope) DO UPDATE SET version = version + 1 RETURNING version`).get(scopeOf(project));
    db.prepare(`INSERT INTO control (scope, project, candidate, kind, ref, owner, version, state, acquired_at, heartbeat_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)`)
      .run(scopeOf(project), project, candidate, kind, ref, String(owner), version, at, at);
    return { claimed: true, record: inspectControl(db, project) };
  };
  return inTransaction ? action() : run(db, action);
}

export function releaseControl(db, { project, ref, version }, inTransaction = false) {
  const action = () => db.prepare('DELETE FROM control WHERE scope = ? AND ref = ? AND version = ?')
    .run(scopeOf(project), ref, version).changes > 0;
  return inTransaction ? action() : run(db, action);
}

// Unknown ownership stays claimed; only an explicit human resolution removes it.
export function retainControl(db, { project, ref, version }, inTransaction = false) {
  const action = () => db.prepare("UPDATE control SET state = 'unknown' WHERE scope = ? AND ref = ? AND version = ?")
    .run(scopeOf(project), ref, version).changes > 0;
  return inTransaction ? action() : run(db, action);
}

export function heartbeatControl(db, { project, ref, version, at = Date.now() }) {
  db.prepare('UPDATE control SET heartbeat_at = ? WHERE scope = ? AND ref = ? AND version = ?')
    .run(at, scopeOf(project), ref, version);
}

function liveProcess(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Manual release only after the operator records why; live processes always block it.
export function manualRelease(db, { project, ref, version, reason, at = Date.now() }) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new Error('请记录人工处理原因（1–500 字）。');
  return run(db, () => {
    const row = db.prepare('SELECT * FROM control WHERE scope = ?').get(scopeOf(project));
    if (!row) throw new Error('该工作树没有占用记录。');
    if (row.ref !== ref || row.version !== version) throw new Error('占用引用或版本不匹配，拒绝解除。');
    const task = db.prepare('SELECT id, state, runner_pid, cli_pid FROM tasks WHERE id = ?').get(ref);
    if (task && (liveProcess(task.runner_pid) || liveProcess(task.cli_pid))) throw new Error('原任务仍有活动进程，不能解除占用。');
    if (row.kind === 'apply') {
      const integration = db.prepare('SELECT pid FROM integrations WHERE id = ?').get(ref);
      if (liveProcess(integration?.pid)) throw new Error('回写进程仍存在，不能解除占用。');
    }
    const resolution = row.kind === 'terminal' ? 'operator_confirmed' : 'process_absent';
    const audit = db.prepare(`INSERT INTO control_releases (scope, ref, version, kind, reason, resolution, released_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(scopeOf(project), ref, version, row.kind, reason.trim(), resolution, at);
    db.prepare('DELETE FROM control WHERE scope = ?').run(scopeOf(project));
    if (task && ['preparing', 'running', 'stopping', 'unknown'].includes(task.state)) {
      db.prepare("UPDATE tasks SET state = 'interrupted', evidence = ? WHERE id = ? AND state = ?")
        .run(JSON.stringify({ manualRecovery: { reason: reason.trim(), at: new Date(at).toISOString(), previous: task.state } }),
          task.id, task.state);
    }
    return { released: true, auditId: Number(audit.lastInsertRowid), resolution, previous: row };
  });
}
