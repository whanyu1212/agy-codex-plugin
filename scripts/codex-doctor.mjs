import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { cleanOutput, findCodexExecutable, findGitExecutable, runCodex, runGit, withAbort } from "./codex-command.mjs";

const unsupportedSummaryPattern = /\b(?:unexpected|unknown|unrecognized|unsupported)\s+(?:argument|option|flag)s?[\s:'"`]*--summary\b/i;
const unauthenticatedPattern = /\b(?:not logged in|logged out|unauthenticated|unauthorized|token expired|invalid(?:ated)? (?:token|credentials?|api[ _-]?key)|missing[^\n]*(?:auth(?:entication)?|login|credentials?|api[ _-]?key)|(?:login|auth(?:entication)?|credentials?)\b[^\n]*\b(?:failed|missing|expired|required|invalid|error))\b/i;

function commandOutput({ stdout, stderr }) {
  return cleanOutput(stdout) || cleanOutput(stderr);
}

function parseNodeVersion(versionString) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(versionString ?? "");
  if (!match) {
    return { major: 0, minor: 0, patch: 0, supported: false };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return { major, minor, patch, supported: major > 22 || (major === 22 && minor >= 15) };
}

function parseGitWorktreeSupport(versionString) {
  const match = /\b(\d+)\.(\d+)\b/.exec(versionString ?? "");
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 5);
}

async function detectAuthHint(codexHome, signal) {
  if (typeof process.env.OPENAI_API_KEY === "string" && process.env.OPENAI_API_KEY.trim()) {
    return "OPENAI_API_KEY";
  }
  if (!codexHome) {
    return null;
  }
  try {
    const stat = await withAbort(signal, () => fs.stat(path.join(codexHome, "auth.json")));
    if (stat.isFile()) {
      return "auth.json";
    }
  } catch {
    signal.throwIfAborted();
  }
  return null;
}

export function formatDoctorText(structured) {
  const lines = [
    `Launch route checked: ${structured.route.toUpperCase()} (${structured.otherRoute.toUpperCase()} route: unchecked)`,
    `Node.js: ${structured.node.version} (${structured.node.path})${structured.node.supported ? "" : " [upgrade to >= 22.15 recommended]"}`,
    structured.codex.path
      ? `Codex CLI: ${structured.codex.version ?? "unknown version"} (${structured.codex.path})`
      : "Codex CLI: not found on PATH",
    `Auth: ${structured.auth.status}${structured.auth.source ? ` (${structured.auth.source})` : ""}${structured.auth.detail ? ` — ${structured.auth.detail}` : ""}`,
    structured.git.path
      ? structured.git.status === "error"
        ? `Git: error running ${structured.git.path}`
        : `Git: ${structured.git.version ?? "unknown version"} (${structured.git.path}); worktree: ${structured.git.worktreeSupported === true ? "ready" : structured.git.worktreeSupported === false ? "unavailable" : "unchecked"}${structured.git.insideWorkTree === true ? " (in Git repo)" : structured.git.insideWorkTree === false ? " (not a Git repo)" : " (repo unchecked)"}`
      : "Git: not found on PATH"
  ];
  if (structured.report) {
    lines.push("", structured.report);
  }
  if (structured.error) {
    lines.push("", `Error: ${structured.error}`);
  }
  if (structured.remediation.length > 0) {
    lines.push("", "Next steps:");
    for (const step of structured.remediation) {
      lines.push(`- ${step}`);
    }
  }
  return lines.join("\n");
}

export async function executeDoctor({ cwd, route = "cli", json = false, codexHome, codexEnv }, signal, onEvent) {
  const normalizedRoute = route === "mcp" ? "mcp" : "cli";
  const otherRoute = normalizedRoute === "mcp" ? "cli" : "mcp";
  const remediation = [];

  onEvent?.({ kind: "start", mode: "doctor", scope: `${normalizedRoute}, ${cwd ?? "environment"}` });

  const nodeParsed = parseNodeVersion(process.version);
  const nodeInfo = {
    status: nodeParsed.supported ? "ok" : "warn",
    path: process.execPath,
    version: process.version,
    supported: nodeParsed.supported
  };
  if (!nodeParsed.supported) {
    remediation.push("Upgrade Node.js to 22.15+ and ensure it is first on PATH for this launch environment.");
  }

  onEvent?.({ kind: "phase", phase: "version" });
  const codexPath = await findCodexExecutable(signal);
  let codexVersion = null;
  let reportText = null;
  let codexError = null;
  let codexStatus = codexPath ? "ok" : "missing";
  const authSource = await detectAuthHint(codexHome, signal);
  let auth = { status: "unchecked", source: authSource, detail: null };

  if (!codexPath) {
    auth = { status: "unchecked", source: authSource, detail: "Skipped because Codex CLI was not found on PATH." };
    codexError = "Could not start Codex. Check that Codex is installed and available on PATH.";
    remediation.push("Install Codex CLI (`brew install --cask codex` or `npm install -g @openai/codex`) and ensure its directory is on PATH.");
    if (normalizedRoute === "mcp") {
      remediation.push("MCP runs with the host app's inherited PATH (often narrower than an interactive shell); expose `codex` on the host PATH and restart Antigravity.");
    }
  } else {
    try {
      const versionRes = await runCodex(["--version"], { cwd, signal, env: codexEnv });
      codexVersion = commandOutput(versionRes) || null;
    } catch (error) {
      signal.throwIfAborted();
      codexStatus = "error";
      codexError = error.message;
      auth = { status: "unchecked", source: authSource, detail: "Skipped because `codex --version` failed." };
      remediation.push("Verify the resolved `codex` binary is executable and not broken.");
    }

    if (!codexError) {
      onEvent?.({ kind: "phase", phase: "diagnostics" });
      try {
        let reportRes;
        try {
          reportRes = await runCodex(["doctor", "--summary"], { cwd, signal, env: codexEnv });
        } catch (error) {
          signal.throwIfAborted();
          if (!unsupportedSummaryPattern.test(error.message)) {
            throw error;
          }
          reportRes = await runCodex(["doctor"], { cwd, signal, env: codexEnv });
        }
        reportText = commandOutput(reportRes) || null;
        const combinedReport = [cleanOutput(reportRes.stdout), cleanOutput(reportRes.stderr)].filter(Boolean).join("\n");
        if (combinedReport && unauthenticatedPattern.test(combinedReport)) {
          codexStatus = "error";
          codexError = "Codex authentication is missing or expired.";
          auth = { status: "unauthenticated", source: authSource, detail: "Codex doctor reported missing or expired authentication." };
          remediation.push("Run `codex login` in your terminal or set `OPENAI_API_KEY` in the launch environment.");
        } else {
          auth = { status: "ok", source: authSource, detail: "Verified by `codex doctor`." };
        }
      } catch (error) {
        signal.throwIfAborted();
        codexStatus = "error";
        codexError = error.message;
        if (unauthenticatedPattern.test(error.message)) {
          auth = { status: "unauthenticated", source: authSource, detail: "Codex doctor failed authentication check." };
          remediation.push("Run `codex login` in your terminal or set `OPENAI_API_KEY` in the launch environment.");
        } else {
          auth = { status: "error", source: authSource, detail: "Codex doctor exited with an error." };
          remediation.push("Inspect the `codex doctor` error above and retry after resolving local configuration issues.");
        }
      }
    }
  }

  onEvent?.({ kind: "phase", phase: "git" });
  const gitPath = await findGitExecutable(signal);
  let gitInfo;
  if (!gitPath) {
    gitInfo = {
      status: "missing",
      path: null,
      version: null,
      insideWorkTree: null,
      worktreeSupported: false
    };
    remediation.push("Install Git and ensure it is on PATH (required for `codex_review` and `--worktree`).");
  } else {
    let gitVersion = null;
    let gitVersionFailed = false;
    try {
      const { stdout } = await runGit(["--version"], { cwd: cwd ?? process.cwd(), signal });
      gitVersion = cleanOutput(stdout) || null;
    } catch {
      signal.throwIfAborted();
      gitVersionFailed = true;
    }
    if (gitVersionFailed || !gitVersion) {
      gitInfo = {
        status: "error",
        path: gitPath,
        version: null,
        insideWorkTree: null,
        worktreeSupported: false
      };
      remediation.push("Git was found on PATH but failed to run (`git --version`). Complete Git installation (for example, `xcode-select --install` on macOS) and retry.");
    } else {
      let insideWorkTree = null;
      let worktreeSupported = parseGitWorktreeSupport(gitVersion);
      if (cwd !== undefined) {
        insideWorkTree = false;
        try {
          const { stdout } = await runGit(["--no-optional-locks", "rev-parse", "--is-inside-work-tree"], { cwd, signal });
          insideWorkTree = stdout.trim() === "true";
        } catch {
          signal.throwIfAborted();
        }
        if (insideWorkTree) {
          try {
            await runGit(["--no-optional-locks", "worktree", "list", "--porcelain"], { cwd, signal });
            worktreeSupported = true;
          } catch {
            signal.throwIfAborted();
            worktreeSupported = false;
          }
        }
      }
      gitInfo = {
        status: worktreeSupported === false ? "warn" : "ok",
        path: gitPath,
        version: gitVersion,
        insideWorkTree,
        worktreeSupported
      };
      if (worktreeSupported === false) {
        remediation.push("Upgrade Git to 2.5+ to enable managed `--worktree` support.");
      }
    }
  }

  const isError = Boolean(codexError);
  const status = isError ? "error" : "completed";
  const output = [codexVersion, reportText].filter(Boolean).join("\n\n");
  const structuredContent = {
    status,
    route: normalizedRoute,
    otherRoute,
    node: nodeInfo,
    codex: {
      status: codexStatus,
      path: codexPath,
      version: codexVersion
    },
    auth,
    git: gitInfo,
    version: codexVersion,
    report: reportText,
    output,
    remediation,
    ...(codexError ? { error: codexError } : {})
  };
  const text = formatDoctorText(structuredContent);
  return {
    status,
    isError,
    text,
    cliOutput: json ? JSON.stringify(structuredContent) : text,
    structuredContent
  };
}
