import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, linkSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { captureBaseline, snapshot } from './baseline.mjs';
import { assertControl, claimControl, releaseControl, retainControl } from './control.mjs';
import { reviewBinding } from './codex-review.mjs';
import { findDispatchByRequest, insertDispatch } from './dispatch.mjs';
import { taskDiff } from './diff.mjs';
import { capabilities } from './doctor.mjs';
import { reviewAuthorization, taskPlan } from './execution-plan.mjs';
import { isProcess, parseProcessRecord, pidAlive, processRecord } from './process-ownership.mjs';
import { recordEvent } from './progress.mjs';
import { gitOutput, projectRoot, settings } from './state.mjs';
import { hash, registeredTest, requireSemanticReview, reviewComplete, testEnvironment } from './validation.mjs';
import { checkParents, directoryPlan, prepareParents, recoverDirectories } from './writeback-directories.mjs';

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
  const { drift = [], remaining = [], tested = false } = JSON.parse(row.journal);
  return { integrationId: row.id, status: row.state, drift,
    final: row.state === 'applied' ? (drift.length ? 'not_reverified'
      : tested ? 'candidate_command_checks_passed' : 'candidate_file_checks_passed') : null, remaining };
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

function assertUnrecordedProcessGone(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) {
    throw new Error('原回写进程 PID 记录无法核对，需要本机确认。');
  }
  if (pidAlive(pid)) throw new Error('原回写进程 PID 仍存在但归属无法核对，需要本机确认。');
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

function approvalOf(value) {
  try {
    const parsed = JSON.parse(value ?? '');
    return parsed?.version && Number.isSafeInteger(parsed.reviewId) ? parsed : null;
  } catch {
    return null;
  }
}

export function authorizeApply(db, project, taskId, version) {
  return atomic(db, () => {
    const row = getFix(db, project, taskId);
    const proof = row.verification && JSON.parse(row.verification);
    if (proof?.status !== 'passed' || proof.version !== version) throw new Error('只能授权当前已核验的候选版本。');
    if ((row.requires_managed || registeredTest(db, project)) && proof.kind !== 'managed_checks') {
      throw new Error('此候选需要托管测试证据。');
    }
    const review = requireSemanticReview(db, row, proof);
    db.prepare('UPDATE tasks SET apply_approval = ? WHERE id = ?')
      .run(JSON.stringify({ version, reviewId: review.id }), taskId);
    return { project, taskId, version, semanticReviewId: review.id, authorization: 'local_operator' };
  });
}

function idle(db, project) {
  return !db.prepare(`SELECT 1 FROM tasks WHERE project = ? AND state IN ('preparing','running','stopping','unknown')
    UNION ALL SELECT 1 FROM integrations WHERE project = ? AND state IN ('applying','needs_recovery')
    UNION ALL SELECT 1 FROM control WHERE project = ? LIMIT 1`).get(project, project, project);
}

function checkedDiff(db, row, version) {
  if (!version || !reviewComplete(db, row.id, version)) throw new Error('请先读取同一候选版本的全部差异页和文件清单页。');
  const page = taskDiff(row, { version });
  if (!page.complete) throw new Error('候选差异不可完整复核。');
  return page;
}

export function checkManagedCandidate(db, row, spec, codexPath) {
  const parent = getFix(db, row.project, row.parent_id);
  const registration = registeredTest(db, row.project);
  if (!registration || registration.revision !== spec.command.revision
      || testEnvironment(parent, codexPath, registration) !== spec.environment) {
    throw new Error('验证入口或环境已变化。');
  }
  const plan = candidatePlan(parent, spec.inputs);
  if (plan.version !== spec.candidateVersion) throw new Error('候选内容或验证输入已变化。');
  checkedDiff(db, parent, spec.diffVersion);
  return plan;
}

export function recordManagedResult(db, row, spec, codexPath, stage, evidence) {
  return atomic(db, () => {
    const current = db.prepare('SELECT state, stop FROM tasks WHERE id = ?').get(row.id);
    if (stage !== 'verified') return stage;
    if (current?.stop || current?.state !== 'running') return 'cancelled';
    try {
      checkManagedCandidate(db, row, spec, codexPath);
    } catch (error) {
      evidence.invalidated = error.message;
      return 'blocked';
    }
    const verification = {
      status: 'passed', kind: 'managed_checks',
      version: hash([spec.candidateVersion, spec.diffVersion, spec.environment, row.id]),
      candidateVersion: spec.candidateVersion, diffVersion: spec.diffVersion, inputs: spec.inputs,
      reviewEvidence: { pageCoverage: 'complete', semanticReview: 'unrecorded' },
      fileChecks: spec.fileChecks, commandChecks: { ...evidence, taskId: row.id, environment: spec.environment,
        registrationRevision: spec.command.revision, candidateVersion: spec.candidateVersion,
        environmentCoverage: 'declared_inputs_only', externalInputCount: spec.command.externalInputs?.length ?? 0 },
    };
    db.prepare('UPDATE tasks SET verification = ? WHERE id = ?').run(JSON.stringify(verification), row.parent_id);
    recordEvent(db, row.parent_id, 'candidate_verified');
    evidence.verificationVersion = verification.version;
    return 'verified';
  });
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

function safeDestination(project, name, parents) {
  checkParents(project, name, parents);
  const path = join(project, name);
  if (realpathSync(dirname(path)) !== dirname(path)) throw new Error(`写入路径存在符号链接或父目录已变化：${name}`);
  return path;
}

function image(state, mode = state.mode) {
  return { kind: state.kind, fingerprint: state.fingerprint, mode, bytes: state.bytes?.toString('base64') };
}

function writeFile(project, name, before, after, parents) {
  const path = safeDestination(project, name, parents);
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
    safeDestination(project, name, parents);
    if (before.kind === 'missing') linkSync(temporary, path);
    else renameSync(temporary, path);
  } finally {
    safeDestination(project, name, parents);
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

function verifyFileExpectations(plan, checks) {
  if (plan.changes.length !== Object.keys(checks).length || plan.changes.some(({ name, after }) =>
    !Object.hasOwn(checks, name) || checks[name] !== (after.fingerprint ?? null))) {
    throw new Error('候选实际变化与预期文件及内容摘要不一致。');
  }
  return plan.changes.map(({ name }) => name);
}

function reserveVerification(db, { project, taskId, checks, inputs, diffVersion, requestId, owner }) {
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId ?? '') || !/^[a-f0-9]{64}$/.test(diffVersion ?? '')) {
    throw new Error('托管验证需要有效的 requestId 和审查 diffVersion。');
  }
  const digest = hash([taskId, diffVersion, inputs, checks ? Object.entries(checks).sort() : null]);
  const previous = db.prepare('SELECT id, mode, digest FROM tasks WHERE project = ? AND request_id = ?').get(project, requestId);
  if (previous) {
    if (previous.mode !== 'verify' || previous.digest !== digest) throw new Error('requestId 已用于不同的任务或验证。');
    return { id: previous.id };
  }
  const existingDispatch = findDispatchByRequest(db, project, requestId);
  if (existingDispatch) throw new Error('此 requestId 已用于其他通道的派工。');
  const active = db.prepare(`SELECT
    (SELECT COUNT(*) FROM tasks WHERE state IN ('preparing','running','stopping','unknown'))
    + (SELECT COUNT(*) FROM integrations WHERE state = 'applying') AS count`).get();
  if (active.count >= 2 || !idle(db, project)) throw new Error('工作树仍有活动任务、回写待恢复，或已达到并发上限。');
  const row = getFix(db, project, taskId);
  const command = registeredTest(db, project);
  if (!command) throw new Error('本项目尚未登记托管验证命令。');
  const codex = capabilities().codex;
  if (!reviewAuthorization(settings(db, project), codex) || codex.version !== row.codex_version
      || !row.binding || reviewBinding(project, row.run_directory, codex.path) !== row.binding) {
    throw new Error('候选授权或原 Codex 配置绑定已变化。');
  }
  if (checkedDiff(db, row, diffVersion).binaryChanges && !checks) {
    throw new Error('二进制变更需要独立的文件内容核验。');
  }
  for (const name of command.inputs) {
    if (snapshot(row.run_directory, name, budget).kind !== 'file') throw new Error(`登记的验证输入缺失或不是普通文件：${name}`);
  }
  const allInputs = [...new Set([...inputs, ...command.inputs])].sort();
  const plan = candidatePlan(row, allInputs);
  const id = randomUUID();
  const held = claimControl(db, { project, kind: 'verify', ref: id, owner }, true);
  if (!held.claimed) throw new Error(`工作树已有活动占用：${held.current.kind}。`);
  const spec = {
    command, diffVersion, inputs: allInputs, candidateVersion: plan.version,
    environment: testEnvironment(row, codex.path, command),
    fileChecks: checks ? { status: 'passed', files: verifyFileExpectations(plan, checks) } : null,
    controlVersion: held.record.version,
  };
  const planSnapshot = { ...taskPlan(row), mode: 'verify' };
  db.prepare(`INSERT INTO tasks (id, project, request_id, digest, owner, revision, codex_version, deadline, state, workspace,
    parent_id, binding, run_directory, baseline_head, workflow_id, workflow_deadline, mode, title, execution_plan, verification_spec)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing', 'candidate', ?, ?, ?, ?, ?, ?, 'verify', '托管验证', ?, ?)`)
    .run(id, project, requestId, digest, owner, row.revision, codex.version, Math.min(row.workflow_deadline, Date.now() + 20 * 60 * 1000),
      taskId, row.binding, row.run_directory, row.baseline_head, row.workflow_id, row.workflow_deadline,
      JSON.stringify(planSnapshot), JSON.stringify(spec));
  insertDispatch(db, { project, backend: planSnapshot.backend, requestId, digest, channel: 'runner', taskId: id, owner,
    plan: planSnapshot, uiState: 'queued' });
  db.prepare('UPDATE tasks SET requires_managed = 1, verification = NULL, apply_approval = NULL WHERE id = ?').run(taskId);
  return { id, codexPath: codex.path, controlVersion: held.record.version };
}

export function integrationTools(state, { owner, launchWorker, view }) {
  const projectTask = { project: { type: 'string' }, taskId: { type: 'string' } };
  const tool = (description, properties, required, run) => ({ description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false }, run });
  const taskArgs = ['project', 'taskId'];
  function verify({ project: path, taskId, checks, file, expectedText, inputs = [], runTests = false, diffVersion, requestId }) {
    if (file !== undefined || expectedText !== undefined) {
      if (checks !== undefined || typeof file !== 'string' || typeof expectedText !== 'string' || Buffer.byteLength(expectedText) > budget) {
        throw new Error('单文件内容核验需要 file 和 expectedText。');
      }
      checks = { [file]: sha(expectedText) };
    }
    if (checks !== undefined || !runTests) validateChecks(checks, inputs);
    else if (inputs.length > 64 || inputs.some(value => typeof value !== 'string')) throw new Error('验证输入无效。');
    inputs = [...new Set(inputs)].sort();
    const db = state();
    const project = projectRoot(path);
    const result = atomic(db, () => {
      if (runTests) return reserveVerification(db, { project, taskId, checks, inputs, diffVersion, requestId, owner });
      if (requestId !== undefined || diffVersion !== undefined) throw new Error('托管验证参数须与 runTests 一起使用。');
      if (!idle(db, project)) throw new Error('工作树仍有活动任务、占用或回写待恢复。');
      const row = getFix(db, project, taskId);
      const plan = candidatePlan(row, inputs);
      const verification = { status: 'passed', kind: 'file_checks', version: plan.version,
        candidateVersion: plan.version, diffVersion: taskDiff(row).version, inputs,
        files: verifyFileExpectations(plan, checks) };
      db.prepare('UPDATE tasks SET verification = ?, apply_approval = NULL WHERE id = ?')
        .run(JSON.stringify(verification), taskId);
      recordEvent(db, taskId, 'candidate_verified');
      return verification;
    });
    if (!runTests) return result;
    if (result.codexPath) launchWorker(result.id, result.codexPath, undefined, result.controlVersion);
    return view(db.prepare('SELECT * FROM tasks WHERE id = ?').get(result.id));
  }

  async function apply({ project: path, taskId, version, strict = false }) {
    const db = state();
    const project = projectRoot(path);
    const op = atomic(db, () => {
      const existing = db.prepare('SELECT id, state, journal FROM integrations WHERE task_id = ? AND project = ? AND version = ?')
        .get(taskId, project, version);
      if (existing) return { prior: integrationResult(existing) };
      if (!idle(db, project)) throw new Error('工作树仍有活动任务或回写待恢复。');
      const stages = db.prepare(`SELECT
        (SELECT COUNT(*) FROM tasks WHERE state IN ('preparing','running','stopping','unknown'))
        + (SELECT COUNT(*) FROM integrations WHERE state = 'applying') AS count`).get().count;
      if (stages >= 2) throw new Error('已达到两个并发任务的上限。');
      const row = getFix(db, project, taskId);
      const verification = row.verification && JSON.parse(row.verification);
      if (verification?.status !== 'passed' || verification.version !== version) throw new Error('候选缺少该版本的通过记录。');
      const plan = candidatePlan(row, verification.inputs);
      const managed = verification.kind === 'managed_checks';
      if (plan.version !== (managed ? verification.candidateVersion : version)) {
        throw new Error('候选内容或验证输入已变化，需要重新验证。');
      }
      const registration = registeredTest(db, project);
      if ((row.requires_managed || registration) && !managed) throw new Error('此候选需要托管测试证据。');
      if (managed) {
        const codex = capabilities().codex;
        const stage = db.prepare('SELECT state, parent_id FROM tasks WHERE id = ?').get(verification.commandChecks.taskId);
        if (stage?.state !== 'verified' || stage.parent_id !== taskId || !registration
            || testEnvironment(row, codex.path, registration) !== verification.commandChecks.environment) {
          throw new Error('托管验证进程、配置或环境已变化，需要重新验证。');
        }
        checkedDiff(db, row, verification.diffVersion);
      }
      const approval = approvalOf(row.apply_approval);
      if (!approval || approval.version !== version) throw new Error('请先在本机授权此候选版本回写。');
      const review = requireSemanticReview(db, row, verification);
      if (review.id !== approval.reviewId) throw new Error('本机授权绑定的语义复核已变化，请重新授权。');
      const drift = workingDiff(row, plan, verification.inputs, strict);
      const directories = directoryPlan(project, plan.changes);
      let remaining = budget;
      const files = plan.changes.map(({ name, before, after }) => {
        const actual = snapshot(project, name, remaining);
        remaining -= (actual.bytes?.length ?? 0) + (after.bytes?.length ?? 0);
        if (remaining < 0 || !same(actual, before) || before.index !== indexEntry(project, name)) {
          throw new Error(`回写前置副本不完整或路径发生变化：${name}`);
        }
        const mode = after.kind === 'file' ? ((actual.mode ?? 0o600) & ~0o111) | (after.mode & 0o111) : undefined;
        return { name, before: image(actual), after: image(after, mode), index: before.index };
      });
      const id = randomUUID();
      const held = claimControl(db, { project, kind: 'apply', ref: id, owner: process.pid }, true);
      if (!held.claimed) throw new Error(`工作树已有活动占用：${held.current.kind}。`);
      const journal = { head: plan.baseline.head, headName: plan.baseline.headName, files, directories, drift, cursor: 0, tested: managed,
        process: processRecord(process.pid), processActive: true,
        controlVersion: held.record.version,
        authorization: 'local_operator',
        ...(managed && { testRevision: registration.revision }) };
      const consumed = db.prepare('UPDATE semantic_reviews SET consumed = 1 WHERE id = ? AND consumed = 0').run(review.id);
      if (!consumed.changes) throw new Error('该语义复核已被使用，请重新复核。');
      db.prepare("INSERT INTO integrations VALUES (?, ?, ?, ?, ?, 'applying', ?)")
        .run(id, taskId, project, version, process.pid, JSON.stringify(journal));
      db.prepare('UPDATE tasks SET apply_approval = NULL WHERE id = ?').run(taskId);
      recordEvent(db, taskId, 'applying');
      return { id, journal };
    });
    if (op.prior) return op.prior;
    const { id, journal } = op;
    const parents = new Map(journal.directories.map(entry => [entry.name, entry]));
    const save = db.prepare('UPDATE integrations SET state = ?, journal = ? WHERE id = ?');
    const allowed = () => {
      const row = getFix(db, project, taskId);
      if (row.requires_managed && !journal.tested) throw new Error('此候选现需托管测试证据。');
      if (journal.tested && registeredTest(db, project)?.revision !== journal.testRevision) {
        throw new Error('托管测试登记在回写期间发生变化。');
      }
    };
    try {
      const saveProgress = () => save.run('applying', JSON.stringify(journal), id);
      for (const file of journal.files) {
        await setImmediate();
        allowed();
        if (!sameOrigin(project, journal) || indexEntry(project, file.name) !== file.index) {
          throw new Error('源工作树的 HEAD 或相关暂存状态已变化。');
        }
        prepareParents(project, file.name, parents, saveProgress);
        journal.cursor += 1;
        saveProgress();
        writeFile(project, file.name, file.before, file.after, parents);
      }
      await setImmediate();
      atomic(db, () => {
        allowed();
        if (!sameOrigin(project, journal)) throw new Error('源工作树的 HEAD 或分支已变化。');
        for (const file of journal.files) {
          checkParents(project, file.name, parents);
          const result = snapshot(project, file.name, budget);
          if (!same(result, file.after) || result.mode !== file.after.mode || indexEntry(project, file.name) !== file.index) {
            throw new Error(`回写后发现外部改动：${file.name}`);
          }
        }
        journal.processActive = false;
        journal.finishedAt = new Date().toISOString();
        save.run('applied', JSON.stringify(journal), id);
        recordEvent(db, taskId, 'applied');
        releaseControl(db, { project, ref: id, version: journal.controlVersion }, true);
      });
      return integrationResult({ id, state: 'applied', journal: JSON.stringify(journal) });
    } catch (error) {
      const hasDirectoryIntent = journal.directories.some(entry => ['creating', 'created'].includes(entry.state));
      const status = journal.cursor || hasDirectoryIntent ? 'needs_recovery' : 'stopped';
      journal.processActive = false;
      journal.finishedAt = new Date().toISOString();
      save.run(status, JSON.stringify(journal), id);
      recordEvent(db, taskId, status);
      if (status === 'needs_recovery') retainControl(db, { project, ref: id, version: journal.controlVersion });
      else releaseControl(db, { project, ref: id, version: journal.controlVersion });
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
      const journal = JSON.parse(row.journal);
      assertControl(db, { project, ref: integrationId, version: journal.controlVersion, allowUnknown: true });
      if (row.state === 'applying') {
        const recorded = parseProcessRecord(journal.process);
        if (journal.processActive !== false && recorded && isProcess(recorded)) {
          throw new Error('原回写进程仍存在，无法领取恢复。');
        }
        if (journal.processActive !== false && !recorded) assertUnrecordedProcessGone(row.pid);
        row.state = 'needs_recovery';
      }
      if (!sameOrigin(project, journal)) {
        throw new Error('源 HEAD 或分支已变化，保留回写记录供处理。');
      }
      const parents = new Map((journal.directories ?? []).map(entry => [entry.name, entry]));
      const remaining = [];
      for (const file of journal.files.slice(0, journal.cursor).reverse()) {
        try {
          const current = snapshot(project, file.name, budget);
          if (same(current, file.before) && current.mode === file.before.mode) continue;
          writeFile(project, file.name, file.after, file.before, parents);
        } catch { remaining.push(file.name); }
      }
      remaining.push(...recoverDirectories(project, parents));
      const status = remaining.length ? 'needs_recovery' : 'recovered';
      db.prepare('UPDATE integrations SET state = ?, journal = ? WHERE id = ?').run(status, JSON.stringify({ ...journal, remaining }), integrationId);
      recordEvent(db, row.task_id, status);
      if (status === 'recovered' && journal.controlVersion) {
        releaseControl(db, { project, ref: integrationId, version: journal.controlVersion }, true);
      }
      return { integrationId, status, remaining };
    });
  }

  return {
    verify_candidate: tool('Check independently supplied file expectations or start the registered managed test using runTests, diffVersion and a stable requestId. Read the returned taskId for actual exit evidence.', {
      ...projectTask, checks: { type: 'object', additionalProperties: { type: ['string', 'null'] } }, inputs: { type: 'array', items: { type: 'string' } },
      file: { type: 'string' }, expectedText: { type: 'string' },
      runTests: { type: 'boolean' }, diffVersion: { type: 'string' }, requestId: { type: 'string' },
    }, taskArgs, verify),
    apply_result: tool('Apply a verified candidate version after the local operator explicitly authorizes that version. Preserves the main Git index.', {
      ...projectTask, version: { type: 'string' }, strict: { type: 'boolean' },
    }, [...taskArgs, 'version'], apply),
    recover_apply: tool('Restore unchanged paths from an interrupted apply and list paths needing manual recovery.', {
      project: projectTask.project, integrationId: { type: 'string' },
    }, ['project', 'integrationId'], recover),
  };
}
