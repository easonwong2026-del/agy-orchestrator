import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataDirectory } from './data-directory.mjs';
import { executable } from './doctor.mjs';
import { isProcess, processRecord } from './process-ownership.mjs';

export function gitOutput(project, args, options = {}) {
  const git = executable('git');
  if (!git) throw new Error('当前宿主环境找不到 Git。');
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync(git, ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', project, ...args], {
    env: environment, timeout: 1500, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], ...options,
  });
}

export function projectRoot(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
    throw new Error('请提供 Git 工作树的绝对路径。');
  }
  const output = gitOutput(realpathSync(path), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return realpathSync(output.replace(/\n$/, ''));
}

export function openState() {
  const directory = dataDirectory();
  if (!directory || !isAbsolute(directory)) throw new Error('需要绝对路径 PLUGIN_DATA 或 AGY_ORCHESTRATOR_DATA_DIR。');
  process.umask(0o077);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const db = new DatabaseSync(join(directory, 'orchestrator-v1.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS projects (
      project TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL REFERENCES projects(project),
      request_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      owner TEXT NOT NULL,
      revision INTEGER NOT NULL,
      codex_version TEXT NOT NULL,
      deadline INTEGER NOT NULL,
      state TEXT NOT NULL,
      stop INTEGER NOT NULL DEFAULT 0,
      evidence TEXT,
      UNIQUE(project, request_id)
    );
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    const { user_version } = db.prepare('PRAGMA user_version').get();
    if (user_version < 1) {
      db.exec(`
        ALTER TABLE tasks ADD COLUMN workspace TEXT NOT NULL DEFAULT 'source';
        ALTER TABLE tasks ADD COLUMN run_directory TEXT;
        ALTER TABLE tasks ADD COLUMN baseline_head TEXT;
      `);
    }
    if (user_version < 2) {
      db.exec(`
        ALTER TABLE projects ADD COLUMN review_path TEXT;
        ALTER TABLE projects ADD COLUMN review_version TEXT;
      `);
    }
    if (user_version < 3) {
      db.exec(`
        ALTER TABLE tasks ADD COLUMN parent_id TEXT;
        ALTER TABLE tasks ADD COLUMN session_target TEXT;
        ALTER TABLE tasks ADD COLUMN binding TEXT;
        ALTER TABLE tasks ADD COLUMN workflow_id TEXT;
        ALTER TABLE tasks ADD COLUMN workflow_deadline INTEGER;
      `);
    }
    if (user_version < 4) {
      db.exec(`
        ALTER TABLE projects ADD COLUMN fix_enabled INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'review';
        ALTER TABLE tasks ADD COLUMN verification TEXT;
        CREATE TABLE integrations (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project TEXT NOT NULL, version TEXT NOT NULL,
          pid INTEGER NOT NULL, state TEXT NOT NULL, journal TEXT NOT NULL,
          UNIQUE(task_id, version)
        );
      `);
    }
    if (user_version < 5) {
      db.exec(`
        ALTER TABLE tasks ADD COLUMN title TEXT;
        ALTER TABLE tasks ADD COLUMN created_at INTEGER;
        ALTER TABLE tasks ADD COLUMN updated_at INTEGER;
        ALTER TABLE tasks ADD COLUMN runner_pid INTEGER;
        ALTER TABLE tasks ADD COLUMN heartbeat_at INTEGER;
        CREATE INDEX tasks_project_queue ON tasks(project, created_at DESC);
        CREATE TABLE task_events (
          id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
          FOREIGN KEY(task_id) REFERENCES tasks(id)
        );
        CREATE INDEX task_events_task ON task_events(task_id, id DESC);
        CREATE TRIGGER tasks_created AFTER INSERT ON tasks BEGIN
          UPDATE tasks SET created_at = unixepoch() * 1000, updated_at = unixepoch() * 1000 WHERE id = NEW.id;
          INSERT INTO task_events(task_id, at, kind) VALUES (NEW.id, unixepoch() * 1000, NEW.state);
        END;
        CREATE TRIGGER tasks_transition AFTER UPDATE OF state ON tasks WHEN NEW.state <> OLD.state BEGIN
          UPDATE tasks SET updated_at = unixepoch() * 1000 WHERE id = NEW.id;
          INSERT INTO task_events(task_id, at, kind) VALUES (NEW.id, unixepoch() * 1000, NEW.state);
        END;
      `);
    }
    if (user_version < 6) {
      db.exec('ALTER TABLE tasks ADD COLUMN cli_pid INTEGER; PRAGMA user_version = 6;');
    }
    if (user_version < 7) {
      db.exec(`
        CREATE TABLE execution_preferences (
          scope TEXT PRIMARY KEY, revision INTEGER NOT NULL,
          backend TEXT CHECK (backend IN ('codex', 'claude', 'codebuddy'))
        );
        ALTER TABLE tasks ADD COLUMN execution_plan TEXT;
        PRAGMA user_version = 7;
      `);
    }
    if (user_version < 8) {
      db.exec(`
        CREATE TABLE test_registrations (project TEXT PRIMARY KEY, revision INTEGER NOT NULL, command TEXT);
        CREATE TABLE candidate_reviews (
          task_id TEXT NOT NULL REFERENCES tasks(id), version TEXT NOT NULL,
          diff_cursor INTEGER NOT NULL DEFAULT 0, files_cursor INTEGER NOT NULL DEFAULT 0,
          diff_done INTEGER NOT NULL DEFAULT 0, files_done INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (task_id, version)
        );
        ALTER TABLE tasks ADD COLUMN verification_spec TEXT;
        PRAGMA user_version = 8;
      `);
    }
    if (user_version < 9) {
      db.exec(`
        ALTER TABLE tasks ADD COLUMN requires_managed INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tasks ADD COLUMN apply_approval TEXT;
        UPDATE tasks SET requires_managed = 1 WHERE mode = 'fix' AND (
          EXISTS (SELECT 1 FROM test_registrations r WHERE r.project = tasks.project AND (r.command IS NOT NULL OR r.revision > 1))
          OR EXISTS (SELECT 1 FROM tasks v WHERE v.parent_id = tasks.id AND v.mode = 'verify')
        );
        PRAGMA user_version = 9;
      `);
    }
    if (user_version < 10) {
      db.exec(`
        CREATE TABLE semantic_reviews (
          id INTEGER PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          project TEXT NOT NULL,
          workflow_id TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          diff_version TEXT NOT NULL,
          candidate_version TEXT NOT NULL,
          verification_version TEXT NOT NULL,
          conclusion TEXT NOT NULL CHECK (conclusion IN ('pass', 'fail')),
          issues TEXT NOT NULL,
          source TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          consumed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX semantic_reviews_task ON semantic_reviews(task_id, diff_version, created_at DESC);
        PRAGMA user_version = 10;
      `);
    }
    if (user_version < 11) {
      db.exec(`
        CREATE TABLE dispatches (
          id TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          backend TEXT NOT NULL,
          channel TEXT NOT NULL CHECK (channel IN ('terminal', 'runner')),
          request_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          task_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('queued', 'maybe_sent', 'confirmed', 'failed', 'cancelled', 'unknown')),
          owner TEXT NOT NULL,
          ui_state TEXT,
          session_id TEXT,
          operator_ack_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(channel, project, request_id)
        );
        CREATE INDEX dispatches_project ON dispatches(project, created_at DESC);
        PRAGMA user_version = 11;
      `);
    }
    if (user_version < 12) {
      db.exec('ALTER TABLE dispatches ADD COLUMN plan TEXT; PRAGMA user_version = 12;');
    }
    if (user_version < 13) {
      db.exec(`
        CREATE TABLE control (
          scope TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          candidate TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('runner', 'verify', 'apply', 'terminal', 'manual')),
          ref TEXT NOT NULL,
          owner TEXT NOT NULL,
          version INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('held', 'unknown')),
          acquired_at INTEGER NOT NULL,
          heartbeat_at INTEGER NOT NULL
        );
        PRAGMA user_version = 13;
      `);
    }
    if (user_version < 14) {
      db.exec(`
        CREATE TABLE control_versions (scope TEXT PRIMARY KEY, version INTEGER NOT NULL);
        PRAGMA user_version = 14;
      `);
    }
    if (user_version < 15) {
      db.exec(`
        INSERT INTO control_versions (scope, version)
          SELECT scope, version FROM control WHERE 1
          ON CONFLICT(scope) DO UPDATE SET version = MAX(version, excluded.version);
        CREATE TABLE control_releases (
          id INTEGER PRIMARY KEY,
          scope TEXT NOT NULL,
          ref TEXT NOT NULL,
          version INTEGER NOT NULL,
          kind TEXT NOT NULL,
          reason TEXT NOT NULL,
          resolution TEXT NOT NULL,
          released_at INTEGER NOT NULL
        );
        PRAGMA user_version = 15;
      `);
    }
    if (user_version < 16) {
      const columns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
      const addColumn = (table, name, definition) => {
        if (!columns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      };
      addColumn('projects', 'takeover_path', 'TEXT');
      addColumn('projects', 'takeover_version', 'TEXT');
      addColumn('tasks', 'runner_process', 'TEXT');
      addColumn('tasks', 'cli_process', 'TEXT');
      addColumn('tasks', 'launch_state', 'TEXT');
      addColumn('tasks', 'control_version', 'INTEGER');
      addColumn('tasks', 'repair_round', 'INTEGER NOT NULL DEFAULT 0');
      addColumn('tasks', 'takeover_id', 'TEXT');
      addColumn('control', 'process', 'TEXT');
      db.exec(`
        CREATE TABLE IF NOT EXISTS terminals (
          id TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          backend TEXT NOT NULL,
          pid INTEGER,
          process TEXT,
          control_ref TEXT,
          control_version INTEGER,
          takeover_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('running', 'exited', 'unknown')),
          started_at INTEGER NOT NULL,
          ended_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS terminals_project ON terminals(project, started_at DESC);
        CREATE TABLE IF NOT EXISTS takeovers (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          project TEXT NOT NULL,
          candidate TEXT,
          session_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN
            ('stopping', 'stopped', 'resuming', 'manual', 'returning', 'returned', 'blocked', 'cancelled')),
          control_version INTEGER NOT NULL,
          terminal_id TEXT,
          reason TEXT NOT NULL,
          audit TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS takeovers_task ON takeovers(task_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS workflow_launches (
          task_id TEXT PRIMARY KEY,
          workflow_id TEXT NOT NULL,
          at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS workflow_launches_workflow ON workflow_launches(workflow_id);
        DROP TABLE IF EXISTS dispatch_conflicts;
        CREATE TABLE dispatch_conflicts AS SELECT * FROM dispatches WHERE 0;
        ALTER TABLE dispatch_conflicts ADD COLUMN archived_at INTEGER;
        INSERT INTO dispatch_conflicts
          SELECT d.*, unixepoch() * 1000 FROM dispatches d
          WHERE d.rowid NOT IN (SELECT MIN(rowid) FROM dispatches GROUP BY project, request_id);
        DELETE FROM dispatches
          WHERE rowid NOT IN (SELECT MIN(rowid) FROM dispatches GROUP BY project, request_id);
        DROP INDEX IF EXISTS dispatches_project;
        DROP TABLE IF EXISTS dispatches_v15;
        ALTER TABLE dispatches RENAME TO dispatches_v15;
        CREATE TABLE dispatches (
          id TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          backend TEXT NOT NULL,
          channel TEXT NOT NULL CHECK (channel IN ('terminal', 'runner')),
          request_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          task_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('queued', 'maybe_sent', 'confirmed', 'failed', 'cancelled', 'unknown')),
          owner TEXT NOT NULL,
          ui_state TEXT,
          session_id TEXT,
          operator_ack_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          plan TEXT,
          claimed_at INTEGER,
          claimed_by TEXT,
          UNIQUE(project, request_id)
        );
        INSERT INTO dispatches (id, project, backend, channel, request_id, digest, task_id, state, owner, ui_state,
          session_id, operator_ack_at, created_at, updated_at, plan)
          SELECT id, project, backend, channel, request_id, digest, task_id, state, owner, ui_state,
            session_id, operator_ack_at, created_at, updated_at, plan FROM dispatches_v15;
        DROP TABLE dispatches_v15;
        CREATE INDEX dispatches_project ON dispatches(project, created_at DESC);
        PRAGMA user_version = 16;
      `);
      const active = db.prepare(`SELECT id, project, state, runner_pid, cli_pid, heartbeat_at, created_at, stop
        FROM tasks WHERE state IN ('preparing', 'running', 'stopping', 'unknown')`).all();
      for (const row of active) {
        const runner = processRecord(row.runner_pid);
        const cli = processRecord(row.cli_pid);
        if (runner) db.prepare('UPDATE tasks SET runner_process = ? WHERE id = ?').run(JSON.stringify(runner), row.id);
        if (cli) db.prepare('UPDATE tasks SET cli_process = ? WHERE id = ?').run(JSON.stringify(cli), row.id);
        const current = db.prepare('SELECT * FROM control WHERE scope = ?').get(`project:${row.project}`);
        if (current) {
          if (current.ref === row.id) db.prepare('UPDATE tasks SET control_version = ? WHERE id = ?').run(current.version, row.id);
          else db.prepare("UPDATE tasks SET state = 'unknown' WHERE id = ? AND state <> 'unknown'").run(row.id);
          continue;
        }
        const live = Boolean((runner && isProcess(runner)) || (cli && isProcess(cli)));
        const held = live && row.state !== 'unknown' && row.heartbeat_at && Date.now() - row.heartbeat_at < 6000;
        const { version } = db.prepare(`INSERT INTO control_versions (scope, version) VALUES (?, 1)
          ON CONFLICT(scope) DO UPDATE SET version = version + 1 RETURNING version`).get(`project:${row.project}`);
        db.prepare(`INSERT INTO control (scope, project, kind, ref, owner, version, state, acquired_at, heartbeat_at, process)
          VALUES (?, ?, 'runner', ?, 'migration', ?, ?, ?, ?, ?)`)
          .run(`project:${row.project}`, row.project, row.id, version, held ? 'held' : 'unknown',
            row.created_at ?? Date.now(), row.heartbeat_at ?? Date.now(),
            JSON.stringify({ migrated: true, runner, cli }));
        db.prepare('UPDATE tasks SET control_version = ?, state = ? WHERE id = ?')
          .run(version, held ? row.state : 'unknown', row.id);
      }
      // A send that was in flight when the old control process stopped must never be replayed.
      db.exec(`UPDATE dispatches SET state = 'unknown', updated_at = unixepoch() * 1000
        WHERE state = 'maybe_sent' AND (
          task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id = dispatches.task_id
            AND tasks.state IN ('preparing', 'running', 'stopping'))
        )`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  return db;
}

export function settings(db, project) {
  const saved = db.prepare(`SELECT enabled, revision, review_path, review_version, fix_enabled,
    takeover_path, takeover_version FROM projects WHERE project = ?`).get(project);
  return { project, enabled: saved?.enabled === 1, version: saved?.revision ?? 0, backend: 'codex', mode: 'review',
    confirmedReview: saved?.review_path ? { path: saved.review_path, version: saved.review_version } : null,
    fixEnabled: saved?.fix_enabled === 1,
    takeover_path: saved?.takeover_path ?? null, takeover_version: saved?.takeover_version ?? null,
    confirmedTakeover: saved?.takeover_path ? { path: saved.takeover_path, version: saved.takeover_version } : null };
}
