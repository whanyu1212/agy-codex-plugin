# agy-codex-plugin

A zero-dependency **Antigravity (`agy`)** plugin for delegating code reviews, adversarial audits, and debugging or implementation tasks to your local OpenAI **Codex CLI** (`codex`), built on Antigravity's native primitives with no background broker.

## Quick Start

### Prerequisites

- **OpenAI Codex CLI** (`codex`) installed (`brew install --cask codex` or `npm install -g @openai/codex`) and authenticated (`codex login`)
- **Antigravity** (`agy` CLI, Antigravity App, or Antigravity IDE)
- **Node.js 22.15+** on `PATH` (for the bundled CLI runner, MCP server, and optional Stop hook)

### Install

```bash
# Install directly from GitHub
agy plugin install https://github.com/whanyu1212/agy-codex-plugin

# Or install from a local clone
git clone https://github.com/whanyu1212/agy-codex-plugin.git
agy plugin install ./agy-codex-plugin
```

Verify the plugin is enabled, then run `/codex-setup` inside Antigravity to verify `codex doctor`:

```bash
agy plugin list
```

## Choosing an Entry Point

Both transports share the same underlying operations ([`scripts/codex-ops.mjs`](scripts/codex-ops.mjs) and [`scripts/codex-review.mjs`](scripts/codex-review.mjs)) and input/result contracts, with distinct, non-overlapping roles:

- **MCP tools (`codex_*`)**: Default for bounded, structured agent calls across Antigravity CLI, App, and IDE. Returns `structuredContent` alongside a concise text fallback and emits `notifications/progress` when `params._meta.progressToken` is supplied.
- **Slash skills (`/codex-*`)**: User-facing recipes that invoke [`scripts/codex-run.mjs`](scripts/codex-run.mjs) via Antigravity's native background `run_command` wakeup for longer tasks, streaming concise status to `stderr` while keeping `stdout` clean for final JSON/text output.
- **Parallel independent work**: Use Antigravity's built-in subagents calling the same MCP tools or bundled CLI runner—no separate plugin agent is packaged.

## Slash Commands

| Command | Purpose | Example |
| :--- | :--- | :--- |
| `/codex-review` | Read-only review of uncommitted changes, a base branch, a commit, or targeted re-review | `/codex-review --base main` |
| `/codex-adversarial` | Skeptical review probing invariants, concurrency, edge cases, and security | `/codex-adversarial focus on auth and race conditions` |
| `/codex-rescue` | Delegate diagnosis (`read-only`), fixes (`workspace-write`), or exact session continuations | `/codex-rescue diagnose why tests/auth.test.ts is flaky` |
| `/codex-setup` | Check `codex` binary, version, and authentication health | `/codex-setup` |

All skills resolve `<plugin-root>` relative to their `SKILL.md` and run [`scripts/codex-run.mjs`](scripts/codex-run.mjs) (`review`, `exec`, `resume`, or `doctor`) from the target repository:
- `review`: supports `--uncommitted` (default), `--base <ref>`, `--commit <ref>`, `--mode standard|adversarial`, `--prior-findings <path>`, `--prompt-stdin`, and `--json`. Clean diffs return fast (`status: "empty"`) without spawning Codex.
- `exec` / `resume`: pass prompts on stdin, optionally add `--effort medium` for bounded runs, and continue a specific session with `resume --session <sessionId>` (pass `--cwd <worktreePath>` when resuming a managed worktree, or opt in to the latest session with `--last`). Timeouts and incomplete runs exit non-zero while preserving any captured `sessionId` in JSON `stdout` and `stderr`.

## MCP Tools

Antigravity starts the bundled zero-dependency Node.js stdio MCP server via [`mcp_config.json`](mcp_config.json). Every tool returns both `structuredContent` and a concise text fallback in `content[0].text`.

| Tool | Key parameters | Structured output |
| :--- | :--- | :--- |
| `codex_review` | `cwd`, optional `target` (`uncommitted` default, `base`, `commit`), `base`/`commit`, `mode` (`standard` or `adversarial`), `prompt`, `priorFindings` | `status` (`empty`, `completed`, `incomplete`, `timed_out`), `scope`, `summary`, `findings[]`, optional `reReviewResults[]` |
| `codex_exec` | `cwd`, `prompt`, optional `sandbox` (`read-only` default or `workspace-write`), `model`, `worktree`, `ephemeral` | `status`, `sessionId`, `resumable`, `repoRoot`, `worktreePath`, `finalMessage` (and `error` on timeout/incomplete) |
| `codex_resume` | `cwd` (pass prior `worktreePath` if present), `prompt`, `sessionId` (or `last: true` opt-in), optional `sandbox` | `status`, `sessionId`, `resumable`, `repoRoot`, `worktreePath`, `finalMessage` (and `error` on timeout/incomplete) |
| `codex_doctor` | Optional `cwd` | `status`, `route`, `otherRoute`, `node`, `codex`, `auth`, `git`, `version`, `report`, `remediation[]` |

Common options & notes:
- `effort`: optional `low`, `medium`, or `high` on `codex_review`, `codex_exec`, and `codex_resume`.
- `timeoutMs`: optional integer from `1000` to `1800000` ms (defaults: 10 minutes for review/exec/resume, 1 minute for doctor).
- `worktree` requires `sandbox: "workspace-write"` and cannot be combined with `ephemeral` on `codex_exec`.
- Set `params._meta.progressToken` on any tool call to receive start metadata, session IDs, and throttled phase updates via `notifications/progress`.

## Optional Stop Review Gate

[`hooks.json`](hooks.json) defines an opt-in `Stop` hook (`codex-stop-review-gate`) that runs a fast, read-only ephemeral Codex check (45s default budget, `low` reasoning effort; leave comprehensive audits to `/codex-review`) on uncommitted changes before Antigravity ends a turn. It is disabled by default (`"enabled": false`), tracks a diff fingerprint in the repository's `.git` directory so repeated stops on an identical unchanged diff do not re-run Codex, surfaces concrete `file:line` blockers when continuing, and fails open on errors, timeouts, clean repos, or when `continuationActive` is `true`.

To enable it, set `"enabled": true` in `hooks.json` inside your installed plugin directory (for example, `~/.gemini/config/plugins/codex-cli/hooks.json`). You can inspect gate eligibility and skip/review reasoning on demand without spawning Codex:

```bash
node /path/to/plugin/scripts/stop-review-gate.mjs --explain --cwd .
```

## Development & Testing

Run `agy plugin install .` after edits to refresh the locally installed plugin.

```bash
# Run unit tests (uses a fake codex fixture on PATH)
node --test tests/manifest.test.mjs tests/codex-run.test.mjs tests/stop-review-gate.test.mjs tests/mcp-server.test.mjs

# Strictly validate the plugin manifest and MCP server registration
agy plugin validate --strict .
```

CI runs these tests on Node.js 22 across Linux, macOS, and Windows via [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## License

[MIT](LICENSE)
