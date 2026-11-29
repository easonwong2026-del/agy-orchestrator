import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gitOutput } from './state.mjs';

export const sessionIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const repairProfile = 'agy-orchestrator-candidate';

function repairConfig(directory) {
  return `permissions.${repairProfile}={extends=":read-only", filesystem={${JSON.stringify(directory)}={"."="write", ".git"="read", ".agents"="read", ".codex"="read", ".aws"="read"}}, network={enabled=false}}`;
}

export function reviewArgs(directory, sessionId, mode = 'review') {
  if (sessionId && !sessionIdPattern.test(sessionId)) throw new Error('Codex 会话 ID 无效。');
  const options = ['exec', '-C', directory, '-c', 'approval_policy="never"', '--disable', 'hooks'];
  if (mode === 'fix') options.push('-c', `default_permissions="${repairProfile}"`, '-c', repairConfig(directory));
  else options.push('--sandbox', 'read-only');
  return [...options, ...(sessionId ? ['resume', '--json', sessionId] : ['--json']), '-'];
}

export function candidateSandboxArgs(directory, argv, includeManagedConfig = false) {
  return ['sandbox', '-P', repairProfile, '-C', directory, '-c', repairConfig(directory),
    ...(includeManagedConfig ? ['--include-managed-config'] : []), '--', ...argv];
}

export function candidateWriteVerified(executable, directory, includeManagedConfig = false) {
  const marker = `.agy-permission-${randomUUID()}`;
  const insidePath = join(directory, marker);
  const outsidePath = join(dirname(directory), marker);
  const attempt = path => spawnSync(executable, candidateSandboxArgs(directory, ['/usr/bin/touch', path], includeManagedConfig),
    { cwd: directory, encoding: 'utf8', timeout: 1500, maxBuffer: 64 * 1024 });
  try {
    const inside = attempt(insidePath);
    if (inside.status !== 0 || !existsSync(insidePath)) return false;
    const outside = attempt(outsidePath);
    return outside.status === 1 && !existsSync(outsidePath) && /operation not permitted|permission denied|read-only file system/i.test(outside.stderr ?? '');
  } finally {
    for (const path of [insidePath, outsidePath]) if (existsSync(path)) unlinkSync(path);
  }
}

export function reviewBinding(project, directory, executable) {
  const hash = createHash('sha256');
  const configHome = resolve(process.env.CODEX_HOME ?? join(homedir(), '.codex'));
  hash.update(JSON.stringify([executable, configHome, process.env.OPENAI_BASE_URL ?? null, process.env.CODEX_MODEL_PROVIDER ?? null]));
  for (const root of [project, directory, executable]) {
    const stat = statSync(root, { bigint: true });
    hash.update(JSON.stringify([realpathSync(root), String(stat.dev), String(stat.ino)]));
  }
  for (const worktree of [project, directory]) {
    const gitDir = gitOutput(worktree, ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).replace(/\n$/, '');
    const gitStat = statSync(gitDir, { bigint: true });
    hash.update(JSON.stringify([gitDir, String(gitStat.dev), String(gitStat.ino)]));
  }
  for (const config of [join(configHome, 'config.toml'), join(project, '.codex/config.toml'), join(directory, '.codex/config.toml')]) {
    hash.update(config).update('\0');
    try {
      if (statSync(config).size > 1024 * 1024) throw new Error('Codex 配置超出绑定检查预算。');
      hash.update(readFileSync(config));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}
