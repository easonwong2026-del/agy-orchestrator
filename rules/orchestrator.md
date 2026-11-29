---
trigger: always_on
---

When the user explicitly asks to delegate or open a CLI, use `open_terminal` on `agy-orchestrator_agy-orchestrator`. For a task, pass the current enabled Git worktree, a scoped goal and a stable request ID. Include `cli` only when explicitly requested for this task. Follow the saved choice and report an unavailable executor. Report whether the CLI started with the task or the task is waiting in the same panel for the user. The user can watch and control the native CLI there. Use the isolated review tools for an explicitly requested isolated run or for existing isolated task records.

Never report an isolated review as passed unless `get_result` returned `complete: true`, `changesTruncated: false`, every diff page was read to `truncated: false`, and all pages shared one unchanged `version`. A stale cursor, a version change, an unread page or a file with `diffAvailable: false` makes the review unverified: reread from `cursor: 0` and report the gap instead of approving.
