import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, linkSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { captureBaseline, snapshot } from './baseline.mjs';
import { recordEvent } from './progress.mjs';
import { gitOutput, projectRoot, settings } from './state.mjs';

const budget = 8 * 1024 * 1024;
const missing = { kind: 'missing' };
const controls = ['.gitignore', '.gitattributes', '.gitmodules'];
const gitText = (root, args) => gitOutput(root, args, { encoding: 'utf8' }).trim();
const sha = value => createHash('sha256').update(value).digest('hex');
const indexEntry = (root, name) => gitOutput(root, ['ls-files', '--stage', '-z', '--', name]).toString('base64');
const related = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

function sameOrigin(project, { head, headName }) {
  return gitText(project, ['rev-parse', 'HEAD']) === head
    && gitText(project, ['rev-parse', '--symbolic-full-name', 'HEAD']) === headName;
}

export function integrationResult(row) {
  if (!row) return null;
  const { drift = [], remaining = [] } = JSON.parse(row.journal);
  return { integrationId: row.id, status: row.state, drift,
    final: row.state === 'applied' ? (drift.length ? 'not_reverified' : 'candidate_file_checks_passed') : null, remaining };
}

function same(a, b) {
  return a.kind === b.kind && a.fingerprint === b.fingerprint && Boolean(a.mode & 0o111) === Boolean(b.mode & 0o111);
}

function atomic(db, action) {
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

function candidatePlan(row, inputs) {
  const baseline = JSON.parse(readFileSync(join(dirname(row.run_directory), 'baseline.json')));
  if (baseline.project !== row.project || baseline.head !== row.baseline_head || projectRoot(row.run_directory) !== row.run_directory) {
    throw new Error('候选与原工作树的基线绑定不一致。');
  }
  const initial = new Map(baseline.entries);
  const current = captureBaseline(row.run_directory);
  if (current.head !== baseline.head || current.headName !== 'HEAD') throw new Error('候选 HEAD 已发生变化。');
  const clean = new Map();
  function baseEntry(name) {
    if (initial.has(name)) return initial.get(name);
    if (!clean.has(name)) {
      const entry = gitText(row.project, ['ls-tree', '-z', baseline.head, '--', name]);
      const match = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry);
      if (entry && !match) throw new Error(`此路径的基线类型不支持回写：${name}`);
      if (!entry) clean.set(name, { ...missing, index: '' });
      else {
        const [_, mode, oid] = match;
        const blob = gitOutput(row.project, ['cat-file', 'blob', oid], { maxBuffer: budget });
        clean.set(name, { kind: 'file', mode: Number.parseInt(mode, 8), fingerprint: sha(blob),
          index: Buffer.from(`${mode} ${oid} 0\t${name}\0`).toString('base64') });
      }
    }
    return clean.get(name);
  }
  const names = [...new Set([...initial.keys(), ...current.entries.keys()])].sort();
  const changes = names.flatMap(name => {
    const before = baseEntry(name);
    const after = current.entries.get(name) ?? snapshot(row.run_directory, name, budget);
    if (same(before, after)) return [];
    if (![before.kind, after.kind].every(kind => ['file', 'missing'].includes(kind))) {
      throw new Error(`当前仅支持回写常规文件：${name}`);
    }
    return [{ name, before, after }];
  });
  const inputStates = inputs.map(name => {
    const { kind, mode, fingerprint } = snapshot(row.run_directory, name, budget);
    return [name, kind, Boolean(mode & 0o111), fingerprint];
  });
  const version = sha(JSON.stringify([row.id, baseline.head, changes.map(({ name, after }) =>
    [name, after.kind, Boolean(after.mode & 0o111), after.fingerprint]), inputStates]));
  return { baseline, changes, baseEntry, version };
}

function getFix(db, project, id) {
  const row = db.prepare('SELECT * FROM tasks WHERE project = ? AND id = ?').get(project, id);
  const profile = settings(db, project);
  if (!row || row.mode !== 'fix' || row.state !== 'awaiting_review' || row.stop || !row.run_directory || !row.baseline_head
      || !profile.enabled || !profile.fixEnabled || profile.version !== row.revision || Date.now() >= row.workflow_deadline) {
    throw new Error('当前任务没有可核验或回写的已授权修复候选。');
  }
  return row;
}

function idle(db, project) {
  return !db.prepare(`SELECT 1 FROM tasks WHERE project = ? AND state IN ('preparing','running','stopping','unknown')
    UNION ALL SELECT 1 FROM integrations WHERE project = ? AND state IN ('applying','needs_recovery') LIMIT 1`).get(project, project);
}

function workingDiff(row, plan, inputs, strict) {
  const source = captureBaseline(row.project);
  if (source.head !== plan.baseline.head || source.headName !== plan.baseline.headName) throw new Error('源工作树的 HEAD 或分支已经变化。');
  const original = plan.baseline.entries.map(([name]) => name);
  const names = [...new Set([...original, ...source.entries.keys(), ...inputs, ...plan.changes.map(item => item.name)])];
  const drift = names.filter(name => {
    const before = plan.baseEntry(name);
    const after = source.entries.get(name) ?? snapshot(row.project, name, budget);
    return !same(before, after) || before.index !== indexEntry(row.project, name);
  });
  const conflicts = drift.filter(name => controls.includes(name.split('/').at(-1)) || inputs.some(input => related(name, input))
    || plan.changes.some(item => related(name, item.name)));
  if (conflicts.length) throw new Error(`回写遇到工作区或验证输入冲突：${conflicts.join(', ')}`);
  if (strict && drift.length) throw new Error('严格模式检测到主工作区漂移，请基于当前工作区重建候选并重新验证。');
  return drift;
}

function safeDestination(project, name) {
  const path = join(project, name);
  if (realpathSync(dirname(path)) !== dirname(path)) throw new Error(`写入路径存在符号链接或父目录已变化：${name}`);
  return path;
}

function image(state, mode = state.mode) {
  return { kind: state.kind, fingerprint: state.fingerprint, mode, bytes: state.bytes?.toString('base64') };
}

function writeFile(project, name, before, after) {
  const path = safeDestination(project, name);
  const check = () => {
    const actual = snapshot(project, name, budget);
    if (!same(actual, before) || actual.mode !== before.mode) throw new Error(`写入前发现外部修改：${name}`);
  };
  check();
  if (after.kind === 'missing') {
    unlinkSync(path);
    return;
  }
  const temporary = join(dirname(path), `.agy-apply-${randomUUID()}`);
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(descriptor, Buffer.from(after.bytes, 'base64'));
      fchmodSync(descriptor, after.mode);
      fsyncSync(descriptor);
    } finally { closeSync(descriptor); }
    check();
    safeDestination(project, name);
    if (before.kind === 'missing') linkSync(temporary, path);
    else renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function validateChecks(checks, inputs) {
  if (!checks || typeof checks !== 'object' || Array.isArray(checks) || !Array.isArray(inputs) || inputs.length > 64
      || inputs.some(value => typeof value !== 'string')) throw new Error('需要文件路径到 SHA-256 的映射及可选输入路径。');
  const list = Object.entries(checks);
  if (!list.length || list.length > 64 || list.some(([, value]) => value !== null && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))) {
    throw new Error('每个预期文件必须有 SHA-256，预期删除填写 null。');
  }
}

export function integrationTools(state) {
  const projectTask = { project: { type: 'string' }, taskId: { type: 'string' } };
  const tool = (description, properties, required, run) => ({ description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false }, run });
  const taskArgs = ['project', 'taskId'];
  function verify({ project: path, taskId, checks, file, expectedText, inputs = [] }) {
    if (file !== undefined || expectedText !== undefined) {
      if (checks !== undefined || typeof file !== 'string' || typeof expectedText !== 'string' || Buffer.byteLength(expectedText) > budget) {
        throw new Error('单文件内容核验需要 file 和 expectedText。');
      }
      checks = { [file]: sha(expectedText) };
    }
    validateChecks(checks, inputs);
    inputs = [...new Set(inputs)].sort();
    const db = state();
    const project = projectRoot(path);
    return atomic(db, () => {
      if (!idle(db, project)) throw new Error('工作树仍有活动任务或回写待恢复。');
      const row = getFix(db, project, taskId);
      const plan = candidatePlan(row, inputs);
      if (plan.changes.length !== Object.keys(checks).length || plan.changes.some(({ name, after }) =>
        !Object.hasOwn(checks, name) || checks[name] !== (after.fingerprint ?? null))) {
        throw new Error('候选实际变化与预期文件及内容摘要不一致。');
      }
      const verification = { status: 'passed', kind: 'file_checks', version: plan.version, inputs,
        files: plan.changes.map(({ name }) => name) };
      db.prepare('UPDATE tasks SET verification = ? WHERE id = ?').run(JSON.stringify(verification), taskId);
      recordEvent(db, taskId, 'candidate_verified');
      return verification;
    });
  }

  async function apply({ project: path, taskId, version, strict = false }) {
    const db = state();
    const project = projectRoot(path);
    const op = atomic(db, () => {
      const existing = db.prepare('SELECT id, state, journal FROM integrations WHERE task_id = ? AND project = ? AND version = ?')
        .get(taskId, project, version);
      if (existing) return { prior: integrationResult(existing) };
      if (!idle(db, project)) throw new Error('工作树仍有活动任务或回写待恢复。');
      const row = getFix(db, project, taskId);
      const verification = row.verification && JSON.parse(row.verification);
      if (verification?.version !== version) throw new Error('候选缺少该版本的通过记录。');
      const plan = candidatePlan(row, verification.inputs);
      if (plan.version !== version) throw new Error('候选内容或验证输入已变化，需要重新验证。');
      const drift = workingDiff(row, plan, verification.inputs, strict);
      let remaining = budget;
      const files = plan.changes.map(({ name, before, after }) => {
        safeDestination(project, name);
        const actual = snapshot(project, name, remaining);
        remaining -= (actual.bytes?.length ?? 0) + (after.bytes?.length ?? 0);
        if (remaining < 0 || !same(actual, before) || before.index !== indexEntry(project, name)) {
          throw new Error(`回写前置副本不完整或路径发生变化：${name}`);
        }
        const mode = after.kind === 'file' ? ((actual.mode ?? 0o600) & ~0o111) | (after.mode & 0o111) : undefined;
        return { name, before: image(actual), after: image(after, mode), index: before.index };
      });
      const id = randomUUID();
      const journal = { head: plan.baseline.head, headName: plan.baseline.headName, files, drift, cursor: 0 };
      db.prepare("INSERT INTO integrations VALUES (?, ?, ?, ?, ?, 'applying', ?)")
        .run(id, taskId, project, version, process.pid, JSON.stringify(journal));
      recordEvent(db, taskId, 'applying');
      return { id, journal };
    });
    if (op.prior) return op.prior;
    const { id, journal } = op;
    const save = db.prepare('UPDATE integrations SET state = ?, journal = ? WHERE id = ?');
    const allowed = () => getFix(db, project, taskId);
    try {
      for (const file of journal.files) {
        await setImmediate();
        allowed();
        if (!sameOrigin(project, journal) || indexEntry(project, file.name) !== file.index) {
          throw new Error('源工作树的 HEAD 或相关暂存状态已变化。');
        }
        journal.cursor += 1;
        save.run('applying', JSON.stringify(journal), id);
        writeFile(project, file.name, file.before, file.after);
      }
      await setImmediate();
      atomic(db, () => {
        allowed();
        if (!sameOrigin(project, journal)) throw new Error('源工作树的 HEAD 或分支已变化。');
        for (const file of journal.files) {
          const result = snapshot(project, file.name, budget);
          if (!same(result, file.after) || result.mode !== file.after.mode || indexEntry(project, file.name) !== file.index) {
            throw new Error(`回写后发现外部改动：${file.name}`);
          }
        }
        save.run('applied', JSON.stringify(journal), id);
        recordEvent(db, taskId, 'applied');
      });
      return integrationResult({ id, state: 'applied', journal: JSON.stringify(journal) });
    } catch (error) {
      const status = journal.cursor ? 'needs_recovery' : 'stopped';
      save.run(status, JSON.stringify(journal), id);
      recordEvent(db, taskId, status);
      return { integrationId: id, status, detail: error.message };
    }
  }

  function recover({ project: path, integrationId }) {
    const db = state();
    const project = projectRoot(path);
    return atomic(db, () => {
      const row = db.prepare('SELECT * FROM integrations WHERE id = ? AND project = ?').get(integrationId, project);
      if (!row) throw new Error('找不到该工作树的回写记录。');
      if (!['applying', 'needs_recovery'].includes(row.state)) return { integrationId, status: row.state };
      if (row.state === 'applying') {
        try { process.kill(row.pid, 0); } catch (error) { if (error.code !== 'ESRCH') throw error; else row.state = 'needs_recovery'; }
        if (row.state === 'applying') throw new Error('原回写进程仍存在，无法领取恢复。');
      }
      const journal = JSON.parse(row.journal);
      if (!sameOrigin(project, journal)) {
        throw new Error('源 HEAD 或分支已变化，保留回写记录供处理。');
      }
      const remaining = [];
      for (const file of journal.files.slice(0, journal.cursor).reverse()) {
        try {
          safeDestination(project, file.name);
          const current = snapshot(project, file.name, budget);
          if (same(current, file.before) && current.mode === file.before.mode) continue;
          writeFile(project, file.name, file.after, file.before);
        } catch { remaining.push(file.name); }
      }
      const status = remaining.length ? 'needs_recovery' : 'recovered';
      db.prepare('UPDATE integrations SET state = ?, journal = ? WHERE id = ?').run(status, JSON.stringify({ ...journal, remaining }), integrationId);
      recordEvent(db, row.task_id, status);
      return { integrationId, status, remaining };
    });
  }

  return {
    verify_candidate: tool('Compare candidate changes with an independently supplied SHA-256 map or a single file and expected text.', {
      ...projectTask, checks: { type: 'object', additionalProperties: { type: ['string', 'null'] } }, inputs: { type: 'array', items: { type: 'string' } },
      file: { type: 'string' }, expectedText: { type: 'string' },
    }, taskArgs, verify),
    apply_result: tool('Apply a verified candidate version to the main worktree while preserving its Git index.', {
      ...projectTask, version: { type: 'string' }, strict: { type: 'boolean' },
    }, [...taskArgs, 'version'], apply),
    recover_apply: tool('Restore unchanged paths from an interrupted apply and list paths needing manual recovery.', {
      project: projectTask.project, integrationId: { type: 'string' },
    }, ['project', 'integrationId'], recover),
  };
}
