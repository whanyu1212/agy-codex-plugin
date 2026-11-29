---
name: codex-setup
description: >-
  Verify that the OpenAI Codex CLI is installed, authenticated, and healthy.
  Use when the user invokes `/codex-setup` or encounters missing binary,
  authentication, or runtime errors from Codex commands.
---

# Codex Setup & Health Check

Verify both launch environments used by this plugin—the **host MCP environment**
(`codex_doctor`) and the **terminal/CLI environment** (`scripts/codex-run.mjs doctor`)—
because GUI/IDE hosts often inherit a narrower `PATH` than an interactive shell.

Resolve `<plugin-root>` two levels up from the directory containing this `SKILL.md`.

## Steps

1. **Check the host MCP launch environment** (when `codex_doctor` is registered):
   - Call the `codex_doctor` MCP tool with the current repository `cwd`.
   - This verifies the exact `node` and `codex` binaries, versions, auth state,
     and Git/worktree readiness visible to the MCP server process.
   - If `codex_doctor` is **not** available or fails to connect/start, note that
     the **MCP route failed to start** (do not assume MCP is healthy just
     because the CLI works) and proceed to Step 2 and the host-side MCP
     diagnostics below.

2. **Check the terminal/CLI launch environment** via `run_command`:
   ```bash
   node "<plugin-root>/scripts/codex-run.mjs" doctor
   ```
   Pass `--json` when you want machine-readable structured output. This verifies
   the shell `PATH`, `node`, `codex`, auth state, and Git/worktree readiness
   used by `/codex-review`, `/codex-adversarial`, and `/codex-rescue`.

3. **Report checked vs. unchecked routes clearly**:
   - Explicitly state which route(s) passed, which failed, and which remained
     unchecked (`CLI` vs. `MCP`). Never report full readiness if one route was
     not verified.
   - Include the resolved `node` and `codex` executable paths and versions,
     auth status, and Git/worktree readiness.

## Remediation by Failure Mode

- **MCP server failed to start or `codex_doctor` is unavailable:**
  - Verify plugin registration and manifest validity:
    `agy plugin list` and `agy plugin validate --strict "<plugin-root>"`.
  - Confirm `node` (22.15+) is on the **host application's** `PATH` (not only
    in `~/.zshrc` or `~/.bashrc`; on macOS GUI apps, verify Homebrew/nvm paths
    are visible to launchd/the host app or launch from a configured terminal).
  - Inspect host MCP server stderr/logs for startup errors, then restart
    Antigravity after fixing `PATH`.
- **`node` missing or below 22.15:**
  - Install or upgrade to Node.js 22.15+ and ensure it appears first on `PATH`
    for the failing launch route.
- **`codex` missing on `PATH`:**
  - Install Codex CLI: `brew install --cask codex` (macOS) or
    `npm install -g @openai/codex`.
  - If `codex` works in your terminal but fails under MCP, expose its install
    directory on the host app's `PATH` and restart Antigravity.
- **Authentication missing or expired:**
  - Run `codex login` in your terminal (interactive ChatGPT or API login), or
    set `OPENAI_API_KEY` in the relevant launch environment.
- **Git missing or worktree unsupported:**
  - Install Git 2.5+ and ensure `git` is on `PATH` (required for
    `/codex-review`, `codex_review`, and `--worktree`).
- **Bundled runner missing:**
  - Reinstall the plugin (`agy plugin install .` or from GitHub) and re-run
    `/codex-setup`.
