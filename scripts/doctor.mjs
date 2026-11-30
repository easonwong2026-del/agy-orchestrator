import { spawnSync } from 'node:child_process';
import { accessSync, constants, realpathSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDirectory } from './data-directory.mjs';

export function executable(name, env = process.env) {
  const configured = ['codex', 'claude', 'codebuddy'].includes(name) && env[`AGY_${name.toUpperCase()}_PATH`];
  const candidates = configured ? [configured] : (env.PATH ?? '')
    .split(delimiter).filter(isAbsolute).map(directory => join(directory, name));
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) break;
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return null;
}

function check(path, args) {
  if (!path) return null;
  const result = spawnSync(path, args, { encoding: 'utf8', timeout: 1500, maxBuffer: 256 * 1024 });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function capabilities() {
  const path = executable('codex');
  const version = check(path, ['--version']);
  const fresh = check(path, ['exec', '--help']);
  const resume = check(path, ['exec', 'resume', '--help']);
  const interactiveResume = check(path, ['resume', '--help']);
  const hcPath = executable('hc');
  return {
    platform: { os: platform(), release: release(), architecture: arch() },
    node: { path: process.execPath, version: process.version },
    dataDirectory: dataDirectory(),
    git: { path: executable('git') },
    codex: {
      path, version, identity: 'unknown', policy: 'behavior_unverified',
      operatorReviewOptIn: Boolean(version && process.env.AGY_CODEX_REVIEW_VERIFIED === version),
      execParameters: Boolean(fresh && ['--cd', '--sandbox', '--config', '--disable', '--json'].every(flag => fresh.includes(flag))),
      resumeParameters: Boolean(resume?.includes('SESSION_ID') && resume.includes('--json')),
      takeoverParameters: Boolean(interactiveResume?.includes('SESSION_ID') || interactiveResume?.includes('[SESSION_ID]')),
      takeoverCommand: 'codex resume <SESSION_ID>',
    },
    claude: { path: executable('claude'), support: 'pending_m2' },
    codebuddy: { path: executable('codebuddy'), support: 'pending_m2' },
    background: { path: hcPath, version: check(hcPath, ['--version']), support: 'unverified' },
    completionWake: 'unverified',
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(capabilities(), null, 2));
}
