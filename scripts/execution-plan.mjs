import { capabilities } from './doctor.mjs';
import { takeoverAuthorization } from './takeover-authority.mjs';

const backends = ['codex', 'claude', 'codebuddy'];
export const backendInput = { type: 'string', enum: backends };

function checkBackend(backend) {
  if (!backends.includes(backend)) throw new Error('请选择 codex、claude 或 codebuddy。');
}

export function preferences(db, project) {
  const get = db.prepare('SELECT backend, revision FROM execution_preferences WHERE scope = ?');
  return { project: project ? get.get(project) ?? null : null, global: get.get('') ?? null };
}

export function savePreference(db, project, backend) {
  if (backend !== null) checkBackend(backend);
  db.prepare(`INSERT INTO execution_preferences (scope, backend, revision) VALUES (?, ?, 1)
    ON CONFLICT(scope) DO UPDATE SET backend = excluded.backend, revision = execution_preferences.revision + 1
    WHERE execution_preferences.backend IS NOT excluded.backend`).run(project ?? '', backend);
}

// The MCP transport currently has no verified AGY conversation identity to supply here.
const pins = new WeakMap();

export function sessionPin(hostSession, project, now = Date.now()) {
  if (!hostSession) return { ready: false, reason: 'host_session_unavailable' };
  const byProject = pins.get(hostSession);
  const pin = byProject?.get(project);
  if (pin?.expiresAt <= now) byProject.delete(project);
  return { ready: true, pin: byProject?.get(project) ?? null };
}

export function setSessionPin(hostSession, project, backend, expiresAt, now = Date.now()) {
  if (!hostSession) return sessionPin(undefined, project);
  if (backend === undefined) {
    pins.get(hostSession)?.delete(project);
  } else {
    checkBackend(backend);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error('请提供未来的 Pin 到期时间。');
    if (!pins.has(hostSession)) pins.set(hostSession, new Map());
    pins.get(hostSession).set(project, { backend, expiresAt });
  }
  return sessionPin(hostSession, project, now);
}

export function endHostSession(hostSession) {
  pins.delete(hostSession);
}

export function resolvePlan(db, { project, cli, confirmed, hostSession }) {
  if (cli !== undefined) {
    checkBackend(cli);
    if (confirmed && confirmed.backend !== cli) throw new Error('续聊必须使用原任务的执行端。');
    return { backend: cli, source: 'request', configurationRevision: null, configurationScope: null };
  }
  if (confirmed) {
    const { backend, configurationRevision, configurationScope } = confirmed;
    return { backend, source: 'goal', configurationRevision, configurationScope };
  }
  const { pin } = sessionPin(hostSession, project);
  if (pin) return { backend: pin.backend, source: 'session_pin', configurationRevision: null, configurationScope: null };
  const saved = preferences(db, project);
  for (const source of ['project', 'global']) {
    if (saved[source]?.backend) {
      return { backend: saved[source].backend, source, configurationRevision: saved[source].revision, configurationScope: source };
    }
  }
  return { backend: 'codex', source: 'cli_default', configurationRevision: null, configurationScope: null };
}

export function taskPlan(row) {
  return row.execution_plan ? JSON.parse(row.execution_plan) : {
    backend: 'codex', source: 'legacy', configurationRevision: null, configurationScope: null,
    mode: row.mode, authorization: { source: 'legacy', revision: row.revision },
  };
}

export function requireCodex(backend) {
  if (backend !== 'codex') throw new Error(`${backend} 尚未就绪。M1 仅执行 Codex，已保留所选执行端。`);
}

export function activePlanSettings(db, profile) {
  const project = profile?.project;
  const plan = resolvePlan(db, { project });
  const codex = plan.backend === 'codex' ? capabilities().codex : null;
  const configured = preferences(db, project);
  return {
    backend: plan.backend,
    executionPlan: plan,
    executionPreferences: configured,
    sessionPin: sessionPin(undefined, project),
    readiness: codex ? {
      status: codex.execParameters ? 'parameters_available' : 'unavailable',
      ...(profile && { reviewAuthorized: profile.enabled && reviewAuthorization(profile, codex) !== null }),
      ...(profile && { takeover: {
        status: !codex.takeoverParameters ? 'parameters_unavailable'
          : takeoverAuthorization(profile, codex) ? 'authorized' : 'confirmation_required',
        command: codex.takeoverCommand,
        authorized: takeoverAuthorization(profile, codex),
      } }),
    } : { status: 'not_ready', reason: 'backend_pending_m2' },
  };
}

export function reviewAuthorization(profile, codex) {
  if (!codex.execParameters) return null;
  const confirmed = profile.confirmedReview;
  if (confirmed) return confirmed.path === codex.path && confirmed.version === codex.version ? 'project_confirmation' : null;
  return codex.operatorReviewOptIn ? 'operator_verified_version' : null;
}
