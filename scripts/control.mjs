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
