import { execFileSync } from 'node:child_process';

const keepEvents = 64;

export function groupState(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return 'unconfirmed';
  try {
    process.kill(-pid, 0);
  } catch (error) {
    return error.code === 'ESRCH' ? 'group_absent' : 'unconfirmed';
  }
  try {
    const listing = execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8', timeout: 600, maxBuffer: 1024 * 1024 });
    const members = listing.split('\n').map(line => line.trim().split(/\s+/)).filter(([group]) => Number(group) === pid);
    if (!members.length) return 'group_absent';
    if (members.every(([, status]) => status?.startsWith('Z'))) return 'zombies_only';
  } catch { /* Leave the process state unconfirmed if the process table is unavailable. */ }
  return 'unconfirmed';
}

export function recordEvent(db, taskId, kind) {
  db.prepare('INSERT INTO task_events(task_id, at, kind) VALUES (?, ?, ?)').run(taskId, Date.now(), kind);
  db.prepare('DELETE FROM task_events WHERE task_id = ? AND id < COALESCE((SELECT id FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?), 0)')
    .run(taskId, taskId, keepEvents - 1);
}

export function taskEvents(db, taskId, after = 0) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('进度游标必须为非负整数。');
  const rows = db.prepare('SELECT id, at, kind FROM task_events WHERE task_id = ? AND id > ? ORDER BY id DESC LIMIT ?')
    .all(taskId, after, keepEvents).reverse();
  return { events: rows.map(({ id, at, kind }) => ({ id, at: new Date(at).toISOString(), kind })), cursor: rows.at(-1)?.id ?? after };
}
