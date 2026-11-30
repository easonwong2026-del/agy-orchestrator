---
trigger: always_on
---

Normal engineering work is delegated through `start_task` on `agy-orchestrator_agy-orchestrator`, not through the terminal. Pass the current enabled Git worktree, a scoped goal and a stable request ID. Use `workspace: "candidate"` for isolated modification. Include `cli` only when explicitly requested for this task. Follow the saved choice and report an unavailable executor. Do not ask the user to move prompts or press Enter for a managed task.

Use `open_terminal` only for explicit human terminal work: viewing native output, login or settings, a one-off terminal-only dispatch the user requested, or manual takeover. Use `inspect_session` and `get_task` to report the real session, dispatch, control owner and process state.

Manual takeover is gated. `takeover_task` first requires the exact Codex binary/version to be confirmed with `scripts/configure.mjs confirm-takeover`. It then stops the current managed run and waits for process exit before handing over. `takeover_resume` uses `codex resume <SESSION_ID>` in the same candidate directory. While control is manual, automatic start, fix, verification and apply must stay blocked. `takeover_return` stops the manual session, re-audits the candidate, invalidates old verification and apply authorization, and releases control. If native resume is not confirmed, keep takeover closed and report it as unavailable.

Read both page streams at one unchanged `version`, then independently judge the candidate against the requirements. Report page coverage, file checks, test execution and semantic review separately. For apply, the operator must authorize the exact verification version from their local terminal. Leave that command to the operator.
