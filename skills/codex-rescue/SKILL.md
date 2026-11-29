---
name: codex-rescue
description: >-
  Delegate a tricky bug investigation, second-opinion diagnosis, or substantial
  implementation task to the local OpenAI Codex CLI (`codex exec`). Use when
  the user invokes `/codex-rescue` or asks Codex to diagnose, fix, implement, or
  continue a prior Codex task.
---

# Codex Rescue

User-facing slash workflow for delegating longer diagnosis, implementation, or
session-continuation tasks with the bundled Codex runner and Antigravity's
native `run_command` background execution and reactive wakeup. For bounded,
structured calls from an agent turn, prefer the `codex_exec` and `codex_resume`
MCP tools directly.

Resolve `<plugin-root>` two levels up from the directory containing this
`SKILL.md`. Run commands from the target repository.

## Core Rules

- Pass multi-line prompts via stdin heredoc (`<<'EOF'`) to prevent shell-escaping
  bugs.
- Choose the narrowest sandbox mode that fits the request:
  - `--sandbox read-only` for diagnosis, research, or second opinions without edits.
  - `--sandbox workspace-write` for implementation or fixes when Codex should
    edit files and run checks.
- Add `--worktree` only when the user explicitly asks for an isolated Git
  worktree.
- Add `--model <model>` to `exec` only when the user explicitly specifies a model.
- For a faster run on a bounded task, optionally add `--effort medium`.
- If `codex` is missing or unauthenticated, direct the user to `/codex-setup`.

## Steps

1. **Choose the command mode**:
   - **Fresh read-only diagnosis**:
     ```bash
     node "<plugin-root>/scripts/codex-run.mjs" exec --sandbox read-only <<'EOF'
     <clear problem statement, relevant files, and constraints>
     EOF
     ```
   - **Fresh write-capable task (fix / implement)**:
     ```bash
     node "<plugin-root>/scripts/codex-run.mjs" exec --sandbox workspace-write <<'EOF'
     <clear task, acceptance criteria, and verification command>
     EOF
     ```
   - **Continue a specific Codex session** (default when resuming a prior task):
     ```bash
     node "<plugin-root>/scripts/codex-run.mjs" resume --session "<sessionId>" --sandbox read-only <<'EOF'
     <follow-up instruction>
     EOF
     ```
     Pass the exact `sessionId` returned by the earlier `exec` (or `resume`) run.
     If the prior run returned a non-null `worktreePath`, pass `--cwd "<worktreePath>"`
     so the follow-up runs inside the isolated worktree rather than the main checkout.
     Only pass `--last` when the user explicitly asks to resume the latest
     session in the repository and no `sessionId` is available:
     ```bash
     node "<plugin-root>/scripts/codex-run.mjs" resume --last --sandbox read-only <<'EOF'
     <follow-up instruction>
     EOF
     ```
     Use `--sandbox workspace-write` only when the task requires edits; if the
     prior session was `read-only`, get explicit user authorization to write
     before upgrading to `--sandbox workspace-write`.

   If the bundled runner is missing, direct the user to run `/codex-setup` or
   reinstall the plugin rather than hand-translating raw `codex` flags.

2. **Execute via `run_command`**:
   - For quick, bounded read-only questions, use `WaitMsBeforeAsync: 10000`.
   - For open-ended debugging or write-capable implementation tasks, use
     `WaitMsBeforeAsync: 500` so the command runs in the background. Tell the user
     Codex is working in the background and stop calling tools until
     Antigravity wakes you up with the completion output.

3. **Report results**:
   - The runner streams concise status lines to `stderr` and writes JSON to
     `stdout` with `status`, `sessionId`, `resumable`, `repoRoot`,
     `worktreePath`, and `finalMessage`. Always report `sessionId`, `resumable`,
     and `worktreePath` (when non-null) so follow-ups target the exact task and
     worktree.
   - If the run exits non-zero with `status: "timed_out"` or
     `status: "incomplete"`, check the returned `sessionId` and `resumable`
     fields and offer to continue with `resume --session "<sessionId>"` (or
     start a fresh `exec` run if `resumable` is `false`).
   - Summarize what Codex did or found, include any modified files (`git status --short`),
     and surface any errors or remaining verification needed.
