// Native interactive takeover is opt-in per exact Codex path/version. The
// presence of a `resume <id>` parameter is necessary but not sufficient.
export function takeoverAuthorization(profile, codex) {
  if (!codex.takeoverParameters) return null;
  if (profile.takeover_path && profile.takeover_version
      && profile.takeover_path === codex.path && profile.takeover_version === codex.version) return 'project_confirmation';
  if (process.env.AGY_CODEX_TAKEOVER_VERIFIED === codex.version) return 'operator_verified_version';
  return null;
}
