---
name: codex-adversarial
description: >-
  Run a skeptical, adversarial challenge review against local git changes using
  `codex exec -s read-only review` with a custom stress-test prompt. Use when the user invokes
  `/codex-adversarial` or asks Codex to challenge assumptions, hunt for race
  conditions, security holes, edge cases, or regressions.
---

# Codex Adversarial Review

User-facing slash workflow for running a skeptical, read-only challenge review
with the bundled Codex runner and Antigravity's native background `run_command`
wakeup. For bounded, structured calls from an agent turn, prefer the
`codex_review` MCP tool with `mode: "adversarial"`.

Resolve `<plugin-root>` two levels up from the directory containing this
`SKILL.md`. Run commands from the repository under review.

## Core Rules

- **Strictly read-only.** Do not edit files or apply fixes.
- Pass the review prompt via stdin heredoc (`<<'EOF'`) to avoid shell-quoting
  issues.
- Present Codex's critique faithfully, preserving file paths and line numbers.
- If `codex` is missing or unauthenticated, tell the user to run `/codex-setup`
  and stop.

## Steps

1. **Choose the target flag**. Use `--uncommitted` by default, `--base <ref>`
   for a branch diff, or `--commit <ref>` for a single commit. The runner uses
   the same shared Git scope resolution and empty-diff preflight as
   `/codex-review`, enforcing the exact scoped diff and returning fast on clean
   diffs without spawning Codex.

2. **Run the bundled review command via `run_command`** with `--mode adversarial`.
   Use `WaitMsBeforeAsync: 500` for medium or large diffs so Antigravity wakes
   you up when done, or `10000` for a small diff. If the command backgrounds,
   tell the user and stop calling tools until Antigravity notifies you.

   ```bash
   node "<plugin-root>/scripts/codex-run.mjs" review --uncommitted --mode adversarial
   ```

   If the user specifies an extra focus area, pass it on stdin with
   `--prompt-stdin`:

   ```bash
   node "<plugin-root>/scripts/codex-run.mjs" review --uncommitted --mode adversarial --prompt-stdin <<'EOF'
   Pay extra attention to auth boundaries and concurrent state transitions.
   EOF
   ```

   For targeted re-review after fixes, pass `--prior-findings <path>`. If the
   bundled runner is missing, direct the user to run `/codex-setup` or
   reinstall the plugin rather than hand-translating raw `codex` flags.

3. **Present the findings** directly to the user without altering any files.
