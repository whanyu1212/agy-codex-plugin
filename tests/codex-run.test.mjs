import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { envWithPath, fakeCodexPath, writeFakeCodex } from "./fixtures/fake-codex.mjs";

const RUNNER = fileURLToPath(new URL("../scripts/codex-run.mjs", import.meta.url));
const isWindows = process.platform === "win32";
const prompt = "Check `$(echo literal)`.\nKeep both lines.\n";
const sessionUuid = "11111111-1111-4111-8111-111111111111";
const execOutput = JSON.stringify({
  status: "completed",
  sessionId: "thread-123",
  finalMessage: "Done.",
  resumable: true,
  repoRoot: null,
  worktreePath: null
}) + "\n";
const fakeCodex = String.raw`const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const argv = process.argv.slice(2);
const input = fs.readFileSync(0, "utf8");
const log = process.env.FAKE_CODEX_LOG;
const mode = process.env.FAKE_CODEX_MODE;
const invocation = {
  argv,
  input,
  cwd: process.cwd(),
  ...(process.env.FAKE_CODEX_LOG_HOME ? { codexHome: process.env.CODEX_HOME } : {})
};
if (mode === "trap-term" || mode === "timeout-after-session" || mode === "timeout-before-session") {
  if (mode === "trap-term") {
    process.on("SIGTERM", () => fs.appendFileSync(log, '"trapped"\n'));
  }
  setInterval(() => {}, 60_000);
  invocation.pid = process.pid;
}
fs.appendFileSync(log, JSON.stringify(invocation) + "\n");
if (mode === "timeout-after-session") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-timeout-1" }));
} else if (invocation.pid === undefined) {
  if (argv[0] === "--version") {
    console.log("codex-cli 0.test");
  } else if (argv[0] === "doctor") {
    console.log("Summary checks passed.");
  } else if (argv.includes("review")) {
    if (mode === "review-clean") {
      console.log(JSON.stringify({ summary: "No issues found.", findings: [] }));
    } else if (mode === "review-findings") {
      console.log(JSON.stringify({
        summary: "Found 1 bug.",
        findings: [{
          severity: "P1",
          file: "app.js",
          line: 2,
          title: "Missing null check",
          scenario: "Throws TypeError when input is null.",
          suggestion: "Guard against null input."
        }],
        reReview: [{ file: "app.js", line: 2, status: "fixed", note: "Guard added." }]
      }));
    } else {
      console.log("Review complete.");
    }
  } else {
    if (mode === "create-worktree") {
      const worktreeDir = path.join(path.dirname(log), "managed-worktree");
      execFileSync("git", ["worktree", "add", "--detach", worktreeDir, "HEAD"], {
        cwd: process.env.FAKE_CODEX_REPO || process.cwd(),
        stdio: "ignore"
      });
    }
    const resumeArg = argv.includes("resume") ? argv[argv.length - 2] : "";
    const threadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(resumeArg)
      ? resumeArg
      : "thread-123";
    console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
    if (mode === "incomplete") {
      console.log(JSON.stringify({ type: "turn.completed" }));
    } else {
      console.log(JSON.stringify({ type: "agent_message", text: "Done." }));
    }
  }
}
`;

function fixture(t, { withGit = false, mode = "", extraEnv = {} } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-run-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const root = fs.realpathSync.native(temp);
  const cwd = path.join(root, "project with spaces");
  const bin = path.join(root, "bin");
  const log = path.join(root, "codex.jsonl");
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(cwd);
  fs.mkdirSync(bin);
  fs.mkdirSync(codexHome);
  fs.writeFileSync(log, "");
  if (!isWindows) {
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
  }
  writeFakeCodex(bin, fakeCodex);
  const env = envWithPath(fakeCodexPath(bin, withGit), {
    FAKE_CODEX_LOG: log,
    FAKE_CODEX_MODE: mode,
    CODEX_HOME: codexHome,
    ...extraEnv
  });
  return { cwd, root, log, codexHome, env };
}

function writeSessionIndex(f, entries) {
  fs.writeFileSync(
    path.join(f.codexHome, "session_index.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n"
  );
}

function writeSessionRollout(f, id, cwd, stamp = "2026-11-23T21-00-00") {
  const dir = path.join(f.codexHome, "sessions", "2026", "11", "23");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `rollout-${stamp}-${id}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id, cwd } }) + "\n"
  );
}

function initGit({ cwd }) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 3_000 }).trim();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Runner test", "-c", "user.email=runner@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qm", "Initial commit", "--allow-empty");
  return git("rev-parse", "HEAD");
}

function commitFile({ cwd }, relPath, content, message = `Add ${relPath}`) {
  const fullPath = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 3_000 }).trim();
  git("add", "--", relPath);
  git("-c", "user.name=Runner test", "-c", "user.email=runner@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qm", message);
  return git("rev-parse", "HEAD");
}

function readLog({ log }) {
  return fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function assertLoggedCodex(f, expected) {
  assert.deepEqual(
    readLog(f).map(({ argv, cwd, input }) => ({ argv, cwd, input })),
    expected
  );
}

function invoke(f, args, input = "") {
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: f.cwd, env: f.env, input, encoding: "utf8", timeout: 5_000
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function assertSuccess(f, flags, expected, input, expectedStderrPattern = /^\[codex\] Starting Codex /) {
  const { status, stdout, stderr } = invoke(f, flags, input);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, expected);
  assert.match(stderr, expectedStderrPattern);
  return stderr;
}

function assertRejected(f, flags, message, input) {
  const { status, stdout, stderr } = invoke(f, flags, input);
  assert.equal(status, 1, stderr);
  assert.equal(stdout, "");
  assert.match(stderr, message);
  assert.deepEqual(readLog(f), []);
}

for (const [label, flags, setup] of [
  ["uncommitted changes", ["--uncommitted"], (f) => {
    initGit(f);
    fs.writeFileSync(path.join(f.cwd, "app.js"), "export const x = 1;\n");
  }],
  ["base branch", ["--base", "main"], (f) => {
    initGit(f);
    execFileSync("git", ["checkout", "-qb", "feature"], { cwd: f.cwd, stdio: "ignore" });
    commitFile(f, "app.js", "export const x = 2;\n");
  }],
  ["specific commit", ["--commit", "HEAD"], (f) => {
    initGit(f);
    commitFile(f, "app.js", "export const x = 3;\n");
  }]
]) {
  test(`reviews ${label}`, (t) => {
    const f = fixture(t, { withGit: true });
    setup(f);
    assertSuccess(f, ["review", ...flags], "Review complete.\n");
    const logged = readLog(f);
    assert.equal(logged.length, 1);
    assert.deepEqual(logged[0].argv, ["exec", "-s", "read-only", "review", "-"]);
    assert.equal(logged[0].cwd, f.cwd);
    assert.match(logged[0].input, /## Resolved Review Scope \(Authoritative\)/);
    assert.match(logged[0].input, /Changed files \(1\): app\.js/);
  });
}

test("frames stdin review prompt with enforced scope", (t) => {
  const f = fixture(t, { withGit: true });
  const baseSha = initGit(f);
  execFileSync("git", ["checkout", "-qb", "feature"], { cwd: f.cwd, stdio: "ignore" });
  const headSha = commitFile(f, "app.js", "export const x = 2;\n");
  assertSuccess(f, ["review", "--base", "main", "--prompt-stdin", "--effort", "high"], "Review complete.\n", prompt);
  const logged = readLog(f);
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0].argv, ["exec", "-s", "read-only", "-c", "model_reasoning_effort=high", "review", "-"]);
  assert.equal(logged[0].cwd, f.cwd);
  assert.match(logged[0].input, new RegExp(`Target: base main \\(${baseSha.slice(0, 7)}\\.\\.\\.${headSha.slice(0, 7)}\\)`));
  assert.match(logged[0].input, /## Additional Focus\nCheck `.*`/);
  assert.match(logged[0].input, /\+export const x = 2;/);
});

for (const [label, flags] of [
  ["clean uncommitted tree", ["--uncommitted"]],
  ["clean base diff", ["--base", "main"]],
  ["empty commit", ["--commit", "HEAD"]]
]) {
  test(`returns fast without spawning Codex on ${label}`, (t) => {
    const f = fixture(t, { withGit: true });
    initGit(f);
    const { status, stdout, stderr } = invoke(f, ["review", ...flags, "--json"]);
    assert.equal(status, 0, stderr);
    assert.equal(stderr, "");
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, "empty");
    assert.equal(parsed.findingCount, 0);
    assert.deepEqual(parsed.findings, []);
    assert.equal(parsed.scope.fileCount, 0);
    assert.match(parsed.summary, /^Nothing to review:/);
    assert.deepEqual(readLog(f), []);
  });
}

test("rejects invalid --prior-findings files and non-git review cwd", (t) => {
  const f = fixture(t, { withGit: true });
  assertRejected(f, ["review", "--uncommitted"], /not inside a Git repository/);

  initGit(f);
  fs.writeFileSync(path.join(f.cwd, "app.js"), "export const x = 1;\n");
  const missingPath = path.join(f.root, "missing.json");
  assertRejected(f, ["review", "--uncommitted", "--prior-findings", missingPath], /Cannot read --prior-findings/);

  const badJsonPath = path.join(f.root, "bad.json");
  fs.writeFileSync(badJsonPath, "{not-json");
  assertRejected(f, ["review", "--uncommitted", "--prior-findings", badJsonPath], /Invalid JSON in --prior-findings/);

  const emptyObjPath = path.join(f.root, "empty-obj.json");
  fs.writeFileSync(emptyObjPath, "{}");
  assertRejected(f, ["review", "--uncommitted", "--prior-findings", emptyObjPath], /must contain a JSON array of findings/);

  const emptyArrPath = path.join(f.root, "empty-arr.json");
  fs.writeFileSync(emptyArrPath, "[]");
  assertRejected(f, ["review", "--uncommitted", "--prior-findings", emptyArrPath], /priorFindings must be a non-empty array/);
});

test("distinguishes zero findings from empty diff and supports adversarial + prior findings", (t) => {
  const fClean = fixture(t, { withGit: true, mode: "review-clean" });
  initGit(fClean);
  fs.writeFileSync(path.join(fClean.cwd, "app.js"), "export const ok = true;\n");
  const cleanRes = invoke(fClean, ["review", "--uncommitted", "--mode", "adversarial", "--json"]);
  assert.equal(cleanRes.status, 0, cleanRes.stderr);
  const cleanParsed = JSON.parse(cleanRes.stdout);
  assert.equal(cleanParsed.status, "completed");
  assert.equal(cleanParsed.mode, "adversarial");
  assert.equal(cleanParsed.findingCount, 0);
  assert.equal(cleanParsed.summary, "No issues found.");
  assert.match(readLog(fClean)[0].input, /skeptical, adversarial/i);
  assert.match(readLog(fClean)[0].input, /Untracked file: app\.js/);

  const fFindings = fixture(t, { withGit: true, mode: "review-findings" });
  initGit(fFindings);
  fs.writeFileSync(path.join(fFindings.cwd, "app.js"), "export function f(x) { return x.y; }\n");
  const priorPath = path.join(fFindings.root, "prior.json");
  fs.writeFileSync(priorPath, JSON.stringify({
    findings: [{ severity: "P1", file: "app.js", line: 2, title: "Missing null check", scenario: "Throws on null." }]
  }));
  const res = invoke(fFindings, ["review", "--uncommitted", "--prior-findings", priorPath]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[P1\] app\.js:2 — Missing null check/);
  assert.match(res.stdout, /Re-review:\n- \[fixed\] app\.js:2: Guard added\./);
  assert.match(readLog(fFindings)[0].input, /## Prior Findings to Re-Review/);
});

for (const [label, flags, message] of [
  ["missing branch", ["--base", "missing-branch"], /Cannot resolve Git ref/],
  ["dash-prefixed ref", ["--commit=--help"], /Cannot resolve Git ref "--help"/],
  ["conflicting targets", ["--uncommitted", "--base", "main"], /mutually exclusive/],
  ["two ref targets", ["--base", "main", "--commit", "HEAD"], /mutually exclusive/],
  ["invalid mode", ["--mode", "turbo"], /--mode must be one of/]
]) {
  test(`rejects ${label}`, (t) => {
    const requiresGit = message.source.startsWith("Cannot resolve");
    const f = fixture(t, { withGit: requiresGit });
    if (requiresGit) initGit(f);
    assertRejected(f, ["review", ...flags], message);
  });
}

test("defaults to read-only exec", (t) => {
  const f = fixture(t);
  assertSuccess(f, ["exec"], execOutput, prompt);
  assert.deepEqual(readLog(f), [{ argv: ["exec", "--json", "-s", "read-only", "-C", f.cwd, "-"], cwd: f.cwd, input: prompt }]);
});

test("executes with worktree and model", (t) => {
  const f = fixture(t);
  assertSuccess(f, [
    "exec", "--cwd", "..", "--sandbox", "workspace-write", "--worktree", "--model", "test-model", "--timeout-ms", "4000"
  ], execOutput, prompt);
  assert.deepEqual(readLog(f), [{
    argv: ["exec", "--json", "-s", "workspace-write", "-C", f.root, "-m", "test-model", "--worktree", "-"],
    cwd: f.cwd, input: prompt
  }]);
});

for (const [label, flags, message] of [
  ["read-only worktree", ["--sandbox", "read-only", "--worktree"], /worktree requires sandbox "workspace-write"/],
  ["ephemeral worktree", ["--sandbox", "workspace-write", "--worktree", "--ephemeral"], /worktree and ephemeral/],
  ["dash-prefixed model", ["--model=--help"], /model must not start with '-'/],
  ["invalid sandbox", ["--sandbox", "danger-full-access"], /--sandbox must be one of/],
  ["invalid effort", ["--effort", "extra-high"], /--effort must be one of/],
  ["invalid timeout", ["--timeout-ms", "999"], /--timeout-ms must be an integer from 1000 to 1800000/],
  ["unknown option", ["--unknown"], /Unknown option/],
  ["missing option value", ["--model"], /argument missing/]
]) {
  test(`rejects ${label}`, (t) => {
    assertRejected(fixture(t), ["exec", ...flags], message, prompt);
  });
}

for (const flags of [["exec"], ["resume"], ["review", "--prompt-stdin"]]) {
  test(`rejects empty ${flags[0]} prompt`, (t) => {
    assertRejected(fixture(t), flags, /Prompt on stdin must not be empty/, " \n");
  });
}

for (const [label, flags, setup, targetArg, expectedId] of [
  ["the latest session", ["--last"], (f) => writeSessionRollout(f, sessionUuid, f.cwd), sessionUuid, sessionUuid],
  ["a named session", ["--session", "my-task"], (f) => {
    writeSessionIndex(f, [{ id: sessionUuid, thread_name: "my-task" }]);
    writeSessionRollout(f, sessionUuid, f.cwd);
  }, sessionUuid, sessionUuid]
]) {
  test(`resumes ${label}`, (t) => {
    const f = fixture(t);
    setup(f);
    const expected = JSON.stringify({
      status: "completed",
      sessionId: expectedId,
      finalMessage: "Done.",
      resumable: true,
      repoRoot: null,
      worktreePath: null
    }) + "\n";
    assertSuccess(f, ["resume", ...flags], expected, prompt);
    assertLoggedCodex(f, [{
      argv: ["exec", "-s", "read-only", "resume", "--json", targetArg, "-"], cwd: f.cwd, input: prompt
    }]);
  });
}

test("rejects resume without session or last", (t) => {
  assertRejected(fixture(t), ["resume"], /sessionId is required/, prompt);
});

test("rejects resume combining session and last", (t) => {
  assertRejected(fixture(t), ["resume", "--session", sessionUuid, "--last"], /cannot be combined/, prompt);
});

test("rejects unknown session name without spawning Codex", (t) => {
  assertRejected(fixture(t), ["resume", "--session", "unknown-task"], /No recorded session with that current name/, prompt);
});

test("rejects --last when no session exists in cwd", (t) => {
  assertRejected(fixture(t), ["resume", "--last"], /No resumable Codex session found/, prompt);
});

test("marks ephemeral exec non-resumable", (t) => {
  const f = fixture(t);
  const expected = JSON.stringify({
    status: "completed",
    sessionId: "thread-123",
    finalMessage: "Done.",
    resumable: false,
    repoRoot: null,
    worktreePath: null
  }) + "\n";
  assertSuccess(f, ["exec", "--ephemeral"], expected, prompt);
});

test("reports repoRoot and created worktreePath on exec", (t) => {
  const f = fixture(t, { withGit: true, mode: "create-worktree" });
  f.env.FAKE_CODEX_REPO = f.cwd;
  initGit(f);
  const { status, stdout, stderr } = invoke(f, ["exec", "--sandbox", "workspace-write", "--worktree"], prompt);
  assert.equal(status, 0, stderr);
  assert.match(stderr, /\[codex\] Starting Codex exec \(workspace-write, worktree\)/);
  assert.deepEqual(JSON.parse(stdout), {
    status: "completed",
    sessionId: "thread-123",
    finalMessage: "Done.",
    resumable: true,
    repoRoot: f.cwd,
    worktreePath: path.join(f.root, "managed-worktree")
  });
});

test("reports repoRoot and containing worktreePath on resume", (t) => {
  const f = fixture(t, { withGit: true });
  initGit(f);
  const wtDir = path.join(f.root, "linked-wt");
  execFileSync("git", ["worktree", "add", "--detach", wtDir, "HEAD"], { cwd: f.cwd, stdio: "ignore" });
  const { status, stdout, stderr } = invoke(f, ["resume", "--cwd", wtDir, "--session", sessionUuid], prompt);
  assert.equal(status, 0, stderr);
  assert.match(stderr, /\[codex\] Starting Codex resume \(read-only, session /);
  assert.deepEqual(JSON.parse(stdout), {
    status: "completed",
    sessionId: sessionUuid,
    finalMessage: "Done.",
    resumable: true,
    repoRoot: f.cwd,
    worktreePath: wtDir
  });
});

test("routes resume to owned managed worktree when invoked from main repo", (t) => {
  const f = fixture(t, { withGit: true });
  initGit(f);
  const wtDir = path.join(f.root, "owned-wt");
  execFileSync("git", ["worktree", "add", "--detach", wtDir, "HEAD"], { cwd: f.cwd, stdio: "ignore" });
  fs.writeFileSync(
    path.join(f.cwd, ".git", "worktrees", "owned-wt", "codex-thread.json"),
    JSON.stringify({ version: 1, ownerThreadId: sessionUuid })
  );
  const { status, stdout, stderr } = invoke(f, ["resume", "--session", sessionUuid], prompt);
  assert.equal(status, 0, stderr);
  assert.match(stderr, /\[codex\] Starting Codex resume/);
  assert.deepEqual(JSON.parse(stdout), {
    status: "completed",
    sessionId: sessionUuid,
    finalMessage: "Done.",
    resumable: true,
    repoRoot: f.cwd,
    worktreePath: wtDir
  });
  assert.equal(readLog(f)[0].cwd, wtDir);
});

test("normalizes relative CODEX_HOME across lookup and spawned Codex", (t) => {
  const f = fixture(t);
  const relHome = "rel-codex-home";
  const absHome = path.join(f.cwd, relHome);
  const rolloutDir = path.join(absHome, "sessions", "2026", "11", "23");
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-11-23T21-00-00-${sessionUuid}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: sessionUuid, cwd: f.root } }) + "\n"
  );
  f.env.CODEX_HOME = relHome;
  f.env.FAKE_CODEX_LOG_HOME = "1";
  const { status, stdout, stderr } = invoke(f, ["resume", "--cwd", "..", "--last"], prompt);
  assert.equal(status, 0, stderr);
  assert.match(stderr, /\[codex\] Starting Codex resume/);
  assert.equal(JSON.parse(stdout).sessionId, sessionUuid);
  assert.equal(readLog(f)[0].cwd, f.root);
  assert.equal(readLog(f)[0].codexHome, absHome);
});

test("reports version, launch route, and environment diagnostics", (t) => {
  const f = fixture(t, { withGit: true });
  initGit(f);
  const { status, stdout, stderr } = invoke(f, ["doctor"]);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Launch route checked: CLI \(MCP route: unchecked\)/);
  assert.match(stdout, /Node\.js: v\d+\.\d+\.\d+/);
  assert.match(stdout, /Codex CLI: codex-cli 0\.test \(/);
  assert.match(stdout, /Auth: ok/);
  assert.match(stdout, /Git: .*worktree: ready \(in Git repo\)/);
  assert.match(stdout, /Summary checks passed\./);
  assert.match(stderr, /\[codex\] Checking Codex version/);
  assert.match(stderr, /\[codex\] Running Codex diagnostics/);
  assert.match(stderr, /\[codex\] Checking Git readiness/);
  assert.deepEqual(readLog(f), [["--version"], ["doctor", "--summary"]].map((argv) => ({ argv, cwd: f.cwd, input: "" })));

  const jsonRes = invoke(f, ["doctor", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.route, "cli");
  assert.equal(parsed.otherRoute, "mcp");
  assert.equal(parsed.node.path, process.execPath);
  assert.equal(parsed.node.version, process.version);
  assert.ok(parsed.codex.path);
  assert.equal(parsed.codex.version, "codex-cli 0.test");
  assert.equal(parsed.auth.status, "ok");
  assert.equal(parsed.git.status, "ok");
  assert.equal(parsed.git.insideWorkTree, true);
  assert.equal(parsed.git.worktreeSupported, true);
  assert.deepEqual(parsed.remediation, []);
});

test("streams progress on stderr without polluting JSON stdout", (t) => {
  const f = fixture(t);
  const { status, stdout, stderr } = invoke(f, ["exec"], prompt);
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), {
    status: "completed",
    sessionId: "thread-123",
    finalMessage: "Done.",
    resumable: true,
    repoRoot: null,
    worktreePath: null
  });
  assert.equal(
    stderr,
    "[codex] Starting Codex exec (read-only)\n"
      + "[codex] Codex session started: thread-123\n"
      + "[codex] Codex produced a response\n"
  );
});

test("preserves sessionId on exec timeout", (t) => {
  const f = fixture(t, { mode: "timeout-after-session" });
  const { status, stdout, stderr } = invoke(f, ["exec", "--timeout-ms", "1000"], prompt);
  assert.equal(status, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "timed_out");
  assert.equal(parsed.sessionId, "thread-timeout-1");
  assert.equal(parsed.finalMessage, null);
  assert.equal(parsed.resumable, true);
  assert.match(parsed.error, /exec timed out after 1000 ms\..*thread-timeout-1/);
  assert.match(stderr, /\[codex\] Codex session started: thread-timeout-1/);
  assert.match(stderr, /resume --session thread-timeout-1/);
});

test("marks ephemeral timeout non-resumable while preserving sessionId", (t) => {
  const f = fixture(t, { mode: "timeout-after-session" });
  const { status, stdout, stderr } = invoke(f, ["exec", "--ephemeral", "--timeout-ms", "1000"], prompt);
  assert.equal(status, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "timed_out");
  assert.equal(parsed.sessionId, "thread-timeout-1");
  assert.equal(parsed.resumable, false);
  assert.doesNotMatch(parsed.error, /resume --session/);
  assert.doesNotMatch(stderr, /resume --session/);
});

test("preserves requested sessionId on resume timeout before stream", (t) => {
  const f = fixture(t, { mode: "timeout-before-session" });
  const { status, stdout, stderr } = invoke(f, ["resume", "--session", sessionUuid, "--timeout-ms", "1000"], prompt);
  assert.equal(status, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "timed_out");
  assert.equal(parsed.sessionId, sessionUuid);
  assert.equal(parsed.resumable, true);
  assert.match(stderr, new RegExp(`resume --session ${sessionUuid}`));
});

test("reports incomplete exec output explicitly and preserves sessionId", (t) => {
  const f = fixture(t, { mode: "incomplete" });
  const { status, stdout, stderr } = invoke(f, ["exec"], prompt);
  assert.equal(status, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "incomplete");
  assert.equal(parsed.sessionId, "thread-123");
  assert.equal(parsed.finalMessage, null);
  assert.equal(parsed.resumable, true);
  assert.match(parsed.error, /without a final agent message.*thread-123/);
  assert.match(stderr, /without a final agent message/);
});

test("terminates Codex on SIGTERM", { skip: isWindows && "POSIX signal handlers only" }, async (t) => {
  const f = fixture(t, { mode: "trap-term" });
  const signal = AbortSignal.timeout(5_000);
  const watcher = fs.watch(f.log);
  const runner = spawn(process.execPath, [RUNNER, "exec"], { cwd: f.cwd, env: f.env, stdio: ["pipe", "ignore", "ignore"] });
  const exited = once(runner, "close", { signal });
  let pid;
  try {
    const started = once(watcher, "change", { signal });
    runner.stdin.end(prompt);
    await started;
    pid = readLog(f)[0]?.pid;
    assert.ok(pid > 0);
    assert.equal(runner.kill("SIGTERM"), true);
    assert.deepEqual(await exited, [143, null]);
    assert.equal(readLog(f)[1], "trapped");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    watcher.close();
    runner.kill("SIGKILL");
    pid ??= readLog(f)[0]?.pid;
    if (pid !== undefined) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }
});
