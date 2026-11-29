---
name: codex-review
description: >-
  Run a read-only code review against local git changes using the OpenAI Codex
  CLI (`codex exec -s read-only review`). Use when the user invokes `/codex-review` or asks for a
  Codex review of uncommitted changes, a branch diff (`--base`), or a specific
  commit (`--commit`).
---

# Codex Review

User-facing slash workflow for running a non-interactive, read-only code review
with the bundled Codex runner and Antigravity's native background `run_command`
wakeup. For bounded, structured calls from an agent turn, prefer the
`codex_review` MCP tool directly.

Resolve `<plugin-root>` two levels up from the directory containing this
`SKILL.md`. Run commands from the repository under review.

## Core Rules

- **Strictly review-only.** Never edit files, apply patches, or suggest that
  you are about to fix issues yourself.
- Present Codex's findings faithfully, preserving file paths, line numbers, and
  severity/context.
- If `codex` is missing or not authenticated, tell the user to run
  `/codex-setup` and stop.

## Steps

1. **Determine the review target** from the user's request:
   - **Default (uncommitted changes)**: `--uncommitted`
   - **Branch diff** (e.g. `--base main` or "against main"):
     `--base <branch>`
   - **Single commit** (e.g. `--commit <sha>`):
     `--commit <sha>`
   - **Targeted re-review after fixes**: pass `--prior-findings <path>` pointing
     to a JSON file of prior findings (or prior `--json` review output).

2. **Run the bundled review command via `run_command`**. The runner performs
   shared Git scope resolution and empty-diff preflight automatically—clean
   diffs return immediately without spawning Codex and are clearly distinguished
   from a completed review with zero findings:
   - For quick/small reviews, use `WaitMsBeforeAsync: 10000`.
   - For larger or unclear diffs, launch with `WaitMsBeforeAsync: 500` so the
     command continues in the background and Antigravity notifies you
     automatically upon completion (tell the user the review is running and stop
     calling tools until notified).

   Examples:
   ```bash
   node "<plugin-root>/scripts/codex-run.mjs" review --uncommitted
   node "<plugin-root>/scripts/codex-run.mjs" review --base main
   node "<plugin-root>/scripts/codex-run.mjs" review --commit abc1234
   node "<plugin-root>/scripts/codex-run.mjs" review --uncommitted --prior-findings prior-findings.json
   ```

   Pass `--json` when you need machine-readable structured output (including
   resolved scope metadata and findings). If the bundled runner is missing,
   direct the user to run `/codex-setup` or reinstall the plugin rather than
   hand-translating raw `codex` flags.

3. **Return the review output** cleanly to the user without modifying any files.
