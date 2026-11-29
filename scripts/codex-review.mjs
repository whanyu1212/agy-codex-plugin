import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { cleanOutput, runGit, withAbort } from "./codex-command.mjs";

export const reviewModes = Object.freeze(["standard", "adversarial"]);
export const reviewSeverities = Object.freeze(["P0", "P1", "P2", "P3"]);
export const reviewResolutions = Object.freeze(["fixed", "still_present", "partially_fixed"]);

const maxInlineDiffBytes = 128 * 1024;
const maxUntrackedFileBytes = 16 * 1024;
const maxTotalUntrackedBytes = 48 * 1024;

function isWithinDirectory(candidate, parent) {
  const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normalizedParent = process.platform === "win32" ? parent.toLowerCase() : parent;
  const rel = path.relative(normalizedParent, normalizedCandidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function fencedBlock(content, lang = "") {
  let maxTicks = 2;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) {
      maxTicks = match[0].length;
    }
  }
  const fence = "`".repeat(maxTicks + 1);
  return `${fence}${lang}\n${content}\n${fence}`;
}

function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0) {
    return { text: "... [diff truncated]", truncated: true, bytes: 0 };
  }
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength <= maxBytes) {
    return { text, truncated: false, bytes: byteLength };
  }
  const sliced = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8").toWellFormed();
  const lastNewline = sliced.lastIndexOf("\n");
  const clean = lastNewline > maxBytes * 0.5 ? sliced.slice(0, lastNewline) : sliced;
  return { text: `${clean}\n... [diff truncated]`, truncated: true, bytes: maxBytes };
}

export function parsePorcelainZ(stdout) {
  const records = stdout.split("\0");
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const files = new Set();

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record || record.length < 4) {
      continue;
    }
    const x = record[0];
    const y = record[1];
    const file = record.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      // Porcelain v1 -z appends the original path as the next NUL-delimited field.
      i++;
    }
    if (x === "!" && y === "!") {
      continue;
    }
    files.add(file);
    if (x === "?" && y === "?") {
      untracked.push(file);
    } else {
      if (x !== " " && x !== "?") {
        staged.push(file);
      }
      if (y !== " " && y !== "?") {
        unstaged.push(file);
      }
    }
  }
  return { files: [...files], staged, unstaged, untracked };
}

async function readUntrackedPreviews(repoRoot, untrackedFiles, signal, byteBudget = maxTotalUntrackedBytes) {
  let remaining = Math.min(maxTotalUntrackedBytes, byteBudget);
  const sections = [];
  let truncated = false;

  let canonicalRoot;
  try {
    canonicalRoot = await withAbort(signal, () => fs.realpath(repoRoot));
  } catch {
    signal.throwIfAborted();
    return { text: "", truncated: false };
  }

  for (const relPath of untrackedFiles) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const fullPath = path.resolve(canonicalRoot, relPath);
    let canonicalFile;
    let stat;
    try {
      canonicalFile = await withAbort(signal, () => fs.realpath(fullPath));
      if (!isWithinDirectory(canonicalFile, canonicalRoot)) {
        continue;
      }
      stat = await withAbort(signal, () => fs.stat(canonicalFile));
    } catch {
      signal.throwIfAborted();
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    let buf;
    try {
      const handle = await withAbort(signal, () => fs.open(canonicalFile, "r"));
      try {
        const readLimit = Math.min(maxUntrackedFileBytes, remaining) + 1;
        const chunk = Buffer.alloc(readLimit);
        const { bytesRead } = await withAbort(signal, () => handle.read(chunk, 0, readLimit, 0));
        buf = chunk.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      signal.throwIfAborted();
      continue;
    }
    if (buf.includes(0)) {
      sections.push(`### Untracked binary file: ${relPath} (${stat.size} bytes)`);
      continue;
    }
    const perFileLimit = Math.min(maxUntrackedFileBytes, remaining);
    const fileTruncated = buf.length > perFileLimit;
    const content = (fileTruncated ? buf.subarray(0, perFileLimit) : buf).toString("utf8").toWellFormed();
    remaining -= Math.min(buf.length, perFileLimit);
    if (fileTruncated) {
      truncated = true;
    }
    sections.push(
      `### Untracked file: ${relPath}\n${fencedBlock(`${content}${fileTruncated ? "\n... [file truncated]" : ""}`)}`
    );
  }
  return { text: sections.join("\n\n"), truncated };
}

export async function resolveReviewScope({ cwd, target = "uncommitted", base, commit }, signal) {
  if (target !== "base" && base !== undefined) {
    throw new Error("base can only be used when target is base.");
  }
  if (target !== "commit" && commit !== undefined) {
    throw new Error("commit can only be used when target is commit.");
  }
  const ref = { base, commit }[target];
  if (target !== "uncommitted" && ref === undefined) {
    throw new Error(`${target} is required when target is ${target}.`);
  }

  let insideWorkTree;
  try {
    ({ stdout: insideWorkTree } = await runGit(["--no-optional-locks", "rev-parse", "--is-inside-work-tree"], { cwd, signal }));
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`Cannot review ${JSON.stringify(cwd)}: not inside a Git repository.`, { cause: error });
  }
  if (insideWorkTree.trim() !== "true") {
    throw new Error(`Cannot review ${JSON.stringify(cwd)}: not inside a Git repository.`);
  }

  const { stdout: topLevelOut } = await runGit(["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd, signal });
  const repoRoot = topLevelOut.trim();

  if (target === "uncommitted") {
    const { stdout: statusOut } = await runGit(
      ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { cwd: repoRoot, signal }
    );
    const parsed = parsePorcelainZ(statusOut);
    const scope = {
      target: "uncommitted",
      ref: null,
      baseSha: null,
      headSha: null,
      commitSha: null,
      files: parsed.files,
      fileCount: parsed.files.length,
      staged: parsed.staged.length,
      unstaged: parsed.unstaged.length,
      untracked: parsed.untracked.length,
      diffTruncated: false
    };
    if (parsed.files.length === 0) {
      return { empty: true, scope, scopeLabel: "uncommitted", diffText: "", diffCommands: [] };
    }

    const parts = [];
    const diffCommands = [];
    let remainingBytes = maxInlineDiffBytes;
    let anyTruncated = false;
    if (parsed.staged.length > 0) {
      const { stdout } = await runGit(
        ["--no-optional-locks", "-c", "diff.relative=false", "diff", "--cached", "--no-ext-diff"],
        { cwd: repoRoot, signal }
      );
      const raw = stdout.trimEnd();
      if (raw) {
        const capped = truncateUtf8(raw, remainingBytes);
        remainingBytes = Math.max(0, remainingBytes - capped.bytes);
        anyTruncated ||= capped.truncated;
        parts.push(`### Staged diff\n${fencedBlock(capped.text, "diff")}`);
        diffCommands.push("git diff --cached");
      }
    }
    if (parsed.unstaged.length > 0) {
      const { stdout } = await runGit(
        ["--no-optional-locks", "-c", "diff.relative=false", "diff", "--no-ext-diff"],
        { cwd: repoRoot, signal }
      );
      const raw = stdout.trimEnd();
      if (raw) {
        const capped = truncateUtf8(raw, remainingBytes);
        remainingBytes = Math.max(0, remainingBytes - capped.bytes);
        anyTruncated ||= capped.truncated;
        parts.push(`### Unstaged diff\n${fencedBlock(capped.text, "diff")}`);
        diffCommands.push("git diff");
      }
    }
    if (parsed.untracked.length > 0) {
      const previews = await readUntrackedPreviews(repoRoot, parsed.untracked, signal, remainingBytes);
      anyTruncated ||= previews.truncated;
      if (previews.text) {
        parts.push(previews.text);
      }
      diffCommands.push("git status --short --untracked-files=all");
    }
    scope.diffTruncated = anyTruncated;
    return { empty: false, scope, scopeLabel: "uncommitted", diffText: parts.join("\n\n"), diffCommands };
  }

  let resolvedSha;
  try {
    const { stdout } = await runGit(["--no-optional-locks", "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repoRoot, signal });
    resolvedSha = stdout.trim();
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`Cannot resolve Git ref ${JSON.stringify(ref)} to a commit. ${error.message}`, { cause: error });
  }

  if (target === "base") {
    let headSha;
    try {
      const { stdout } = await runGit(["--no-optional-locks", "rev-parse", "--verify", "HEAD^{commit}"], { cwd: repoRoot, signal });
      headSha = stdout.trim();
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Cannot resolve HEAD commit for base diff against ${JSON.stringify(ref)}.`, { cause: error });
    }
    const range = `${resolvedSha}...${headSha}`;
    const { stdout: namesOut } = await runGit(
      ["--no-optional-locks", "-c", "diff.relative=false", "diff", "--name-only", "-z", "--no-ext-diff", range],
      { cwd: repoRoot, signal }
    );
    const files = [...new Set(namesOut.split("\0").filter(Boolean))];
    const scope = {
      target: "base",
      ref,
      baseSha: resolvedSha,
      headSha,
      commitSha: null,
      files,
      fileCount: files.length,
      diffTruncated: false
    };
    const scopeLabel = `base ${ref} (${resolvedSha.slice(0, 7)}...${headSha.slice(0, 7)})`;
    if (files.length === 0) {
      return { empty: true, scope, scopeLabel, diffText: "", diffCommands: [] };
    }
    const { stdout: rawDiff } = await runGit(
      ["--no-optional-locks", "-c", "diff.relative=false", "diff", "--no-ext-diff", range],
      { cwd: repoRoot, signal }
    );
    const capped = truncateUtf8(rawDiff.trimEnd(), maxInlineDiffBytes);
    scope.diffTruncated = capped.truncated;
    return { empty: false, scope, scopeLabel, diffText: fencedBlock(capped.text, "diff"), diffCommands: [`git diff ${range}`] };
  }

  // target === "commit": compare explicitly against first parent (or root tree) so enumeration and patch match for merges.
  let firstParentSha = null;
  try {
    const { stdout } = await runGit(["--no-optional-locks", "rev-parse", "--verify", `${resolvedSha}^1`], { cwd: repoRoot, signal });
    firstParentSha = stdout.trim() || null;
  } catch {
    signal.throwIfAborted();
  }
  const { stdout: namesOut } = firstParentSha
    ? await runGit(
        ["--no-optional-locks", "-c", "diff.relative=false", "diff", "--name-only", "-z", "--no-ext-diff", firstParentSha, resolvedSha],
        { cwd: repoRoot, signal }
      )
    : await runGit(
        ["--no-optional-locks", "-c", "diff.relative=false", "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", resolvedSha],
        { cwd: repoRoot, signal }
      );
  const files = [...new Set(namesOut.split("\0").filter(Boolean))];
  const scope = {
    target: "commit",
    ref,
    baseSha: null,
    headSha: null,
    commitSha: resolvedSha,
    files,
    fileCount: files.length,
    diffTruncated: false
  };
  const scopeLabel = `commit ${resolvedSha.slice(0, 7)}`;
  if (files.length === 0) {
    return { empty: true, scope, scopeLabel, diffText: "", diffCommands: [] };
  }
  const { stdout: rawDiff } = firstParentSha
    ? await runGit(
        ["--no-optional-locks", "-c", "diff.relative=false", "diff", "--no-ext-diff", firstParentSha, resolvedSha],
        { cwd: repoRoot, signal }
      )
    : await runGit(
        ["--no-optional-locks", "-c", "diff.relative=false", "show", "--format=", "--patch", "--no-ext-diff", resolvedSha],
        { cwd: repoRoot, signal }
      );
  const capped = truncateUtf8(rawDiff.trimEnd(), maxInlineDiffBytes);
  scope.diffTruncated = capped.truncated;
  const diffCommand = firstParentSha ? `git diff ${firstParentSha} ${resolvedSha}` : `git show --patch ${resolvedSha}`;
  return { empty: false, scope, scopeLabel, diffText: fencedBlock(capped.text, "diff"), diffCommands: [diffCommand] };
}

const standardRubric = [
  "Perform a thorough, read-only code review of ONLY the changes in the resolved scope below.",
  "Focus on:",
  "1. Correctness bugs, logic errors, and behavioral regressions.",
  "2. Broken error handling, edge cases, and invalid state transitions.",
  "3. Concurrency, resource leaks, and security or trust-boundary issues.",
  "4. Missing or weak test coverage for risky behavior.",
  "Ignore style nits and formatting preferences. Report only concrete, evidence-backed findings."
].join("\n");

const adversarialRubric = [
  "Perform a skeptical, adversarial read-only challenge review of ONLY the changes in the resolved scope below. Assume bugs are hiding until proven otherwise.",
  "Focus on:",
  "1. Flawed assumptions, broken invariants, and state-transition gaps.",
  "2. Concurrency, TOCTOU races, partial-failure handling, and resource leaks.",
  "3. Error handling, silent failures, and boundary/null/empty-input edge cases.",
  "4. Security, auth/permission boundaries, and injection or path-traversal risks.",
  "5. Behavioral regressions and missing or weak test coverage.",
  "Ignore style nits. Report only concrete, evidence-backed findings."
].join("\n");

export function normalizePriorFindings(priorFindings) {
  if (priorFindings === undefined) {
    return [];
  }
  if (!Array.isArray(priorFindings) || priorFindings.length === 0) {
    throw new Error("priorFindings must be a non-empty array of finding objects.");
  }
  return priorFindings.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`priorFindings[${index}] must be an object.`);
    }
    const file = typeof item.file === "string" ? item.file.trim() : "";
    const scenario = typeof item.scenario === "string" ? item.scenario.trim() : "";
    if (!file) {
      throw new Error(`priorFindings[${index}].file must be a non-empty string.`);
    }
    if (!scenario) {
      throw new Error(`priorFindings[${index}].scenario must be a non-empty string.`);
    }
    const severity = typeof item.severity === "string" ? item.severity.toUpperCase() : "P2";
    if (!reviewSeverities.includes(severity)) {
      throw new Error(`priorFindings[${index}].severity must be one of: ${reviewSeverities.join(", ")}.`);
    }
    const line = item.line === undefined || item.line === null ? null : item.line;
    if (line !== null && (!Number.isInteger(line) || line < 1)) {
      throw new Error(`priorFindings[${index}].line must be a positive integer.`);
    }
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
    return { severity, file, line, title, scenario };
  });
}

export function buildReviewPrompt({ mode = "standard", scope, scopeLabel, diffText, diffCommands, prompt, priorFindings = [] }) {
  const sections = [
    mode === "adversarial" ? adversarialRubric : standardRubric,
    [
      "## Resolved Review Scope (Authoritative)",
      `- Target: ${scopeLabel}`,
      `- Changed files (${scope.fileCount}): ${scope.files.join(", ")}`,
      ...(scope.diffTruncated && diffCommands.length > 0
        ? [`- Note: inline diff was truncated; inspect remaining scoped changes with: ${diffCommands.join(" ; ")}`]
        : []),
      "Do not review files or commits outside this scope."
    ].join("\n")
  ];

  if (priorFindings.length > 0) {
    const items = priorFindings.map((item, idx) => (
      `${idx + 1}. [${item.severity}] ${item.file}${item.line ? `:${item.line}` : ""}${item.title ? ` — ${item.title}` : ""}: ${item.scenario}`
    ));
    sections.push([
      "## Prior Findings to Re-Review",
      "Verify each prior finding against the current scoped changes and report whether it is `fixed`, `still_present`, or `partially_fixed`, plus any new regressions introduced by the fixes:",
      ...items
    ].join("\n"));
  }

  if (prompt !== undefined) {
    sections.push(`## Additional Focus\n${prompt}`);
  }

  if (diffText) {
    sections.push(`## Scoped Diff\n${diffText}`);
  }

  const schemaLines = [
    "## Output Format",
    "Respond with ONLY a single valid JSON object (no surrounding prose or markdown) using this schema:",
    "{",
    '  "summary": "Brief 1-2 sentence summary (use \\"No issues found.\\" when there are zero findings).",',
    '  "findings": [',
    "    {",
    '      "severity": "P0" | "P1" | "P2" | "P3",',
    '      "file": "relative/path/to/file",',
    '      "line": 42,',
    '      "title": "Short finding title",',
    '      "scenario": "Concrete failure scenario explaining how and why it breaks.",',
    '      "suggestion": "Concise fix suggestion"',
    "    }",
    "  ]"
  ];
  if (priorFindings.length > 0) {
    schemaLines.push(
      ',  "reReview": [',
      "    {",
      '      "file": "relative/path/to/file",',
      '      "line": 42,',
      '      "status": "fixed" | "still_present" | "partially_fixed",',
      '      "note": "Brief verification note"',
      "    }",
      "  ]"
    );
  }
  schemaLines.push("}");
  sections.push(schemaLines.join("\n"));

  return sections.join("\n\n");
}

function isReviewPayload(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.findings));
}

function scanBalancedJsonObjects(text) {
  const candidates = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) {
        start = i;
      }
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return candidates;
}

function tryExtractReviewPayload(text) {
  const cleaned = cleanOutput(text);
  if (!cleaned) {
    return null;
  }
  try {
    const direct = JSON.parse(cleaned);
    if (isReviewPayload(direct)) {
      return direct;
    }
  } catch {
    // Fall through to fenced and balanced object extraction.
  }

  let matched = null;
  const fencePattern = /(`{3,}|~{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\1/g;
  for (const block of cleaned.matchAll(fencePattern)) {
    try {
      const candidate = JSON.parse(block[2].trim());
      if (isReviewPayload(candidate)) {
        matched = candidate;
      }
    } catch {
      // Ignore non-JSON fenced blocks.
    }
  }
  if (matched) {
    return matched;
  }

  for (const slice of scanBalancedJsonObjects(cleaned)) {
    try {
      const candidate = JSON.parse(slice);
      if (isReviewPayload(candidate)) {
        matched = candidate;
      }
    } catch {
      // Ignore non-JSON brace slices.
    }
  }
  return matched;
}

export function parseReviewOutput(rawOutput) {
  const parsed = tryExtractReviewPayload(rawOutput);
  if (!parsed) {
    return { structured: false, summary: null, findings: [], reReview: [] };
  }
  const findings = [];
  for (const item of parsed.findings) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { structured: false, summary: null, findings: [], reReview: [] };
    }
    const file = typeof item.file === "string" ? item.file.trim() : "";
    const scenario = typeof item.scenario === "string" ? item.scenario.trim() : "";
    if (!file || !scenario) {
      return { structured: false, summary: null, findings: [], reReview: [] };
    }
    const rawSeverity = typeof item.severity === "string" ? item.severity.trim().toUpperCase() : "P2";
    const severity = reviewSeverities.includes(rawSeverity) ? rawSeverity : "P2";
    const line = Number.isInteger(item.line) && item.line > 0 ? item.line : null;
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
    const suggestion = typeof item.suggestion === "string" && item.suggestion.trim() ? item.suggestion.trim() : null;
    findings.push({
      severity,
      file,
      line,
      title,
      scenario,
      ...(suggestion ? { suggestion } : {})
    });
  }
  const reReview = [];
  if (Array.isArray(parsed.reReview)) {
    for (const item of parsed.reReview) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const file = typeof item.file === "string" ? item.file.trim() : "";
      const rawStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
      const note = typeof item.note === "string" ? item.note.trim() : "";
      if (!file || !reviewResolutions.includes(rawStatus)) {
        continue;
      }
      const line = Number.isInteger(item.line) && item.line > 0 ? item.line : null;
      reReview.push({ file, line, status: rawStatus, note });
    }
  }
  const summary = typeof parsed.summary === "string" && parsed.summary.trim()
    ? parsed.summary.trim()
    : (findings.length === 0 ? "No issues found." : `Found ${findings.length} issue${findings.length === 1 ? "" : "s"}.`);
  return { structured: true, summary, findings, reReview };
}

export function formatReviewText({ status, mode, scopeLabel, scope, summary, findings, reReview, structured, rawOutput }) {
  if (status === "empty") {
    return summary;
  }
  if (status === "incomplete") {
    return "Codex review finished without output.";
  }
  if (!structured) {
    return rawOutput;
  }
  const lines = [
    `Review (${mode}, ${scopeLabel}, ${scope.fileCount} file${scope.fileCount === 1 ? "" : "s"}): ${summary}`
  ];
  if (findings.length === 0) {
    if (!/no (?:issues|findings)/i.test(summary)) {
      lines.push("No issues found.");
    }
  } else {
    for (const finding of findings) {
      const location = `${finding.file}${finding.line ? `:${finding.line}` : ""}`;
      const heading = finding.title ? ` — ${finding.title}` : "";
      const fix = finding.suggestion ? ` (Fix: ${finding.suggestion})` : "";
      lines.push(`- [${finding.severity}] ${location}${heading}: ${finding.scenario}${fix}`);
    }
  }
  if (reReview.length > 0) {
    lines.push("", "Re-review:");
    for (const entry of reReview) {
      const location = `${entry.file}${entry.line ? `:${entry.line}` : ""}`;
      lines.push(`- [${entry.status}] ${location}${entry.note ? `: ${entry.note}` : ""}`);
    }
  }
  return lines.join("\n");
}
