#!/usr/bin/env node

import { readFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";
import { terminateActiveCommands } from "./codex-command.mjs";
import {
  createProgressReporter, defaultSandbox, defaultTimeoutMs, doctorTimeoutMs, efforts, maxTimeoutMs, minTimeoutMs,
  reviewModes, reviewSeverities, runDoctor, runExec, runOperation, runResume, runReview, sandboxes
} from "./codex-ops.mjs";

const cwdProperty = { type: "string", minLength: 1, description: "Working directory for Codex." };
const promptProperty = { type: "string", minLength: 1, description: "Prompt to send to Codex on stdin." };
const sandboxProperty = { type: "string", enum: sandboxes, default: defaultSandbox };
const effortProperty = {
  type: "string", enum: efforts, description: "Override Codex model reasoning effort."
};
const timeoutProperty = {
  type: "integer", minimum: minTimeoutMs, maximum: maxTimeoutMs, default: defaultTimeoutMs,
  description: "Time limit in milliseconds for the tool's commands."
};
const supportedProtocolVersions = ["2025-06-18", "2024-11-05"];
const version = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
const activeCalls = new Map();

const tools = [
  {
    name: "codex_review",
    description: "Run a read-only code review of uncommitted changes, a branch diff, or a commit with shared empty-diff preflight, enforced scope, structured findings, and optional targeted re-review.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdProperty,
        target: { type: "string", enum: ["uncommitted", "base", "commit"], default: "uncommitted" },
        base: { type: "string", minLength: 1, description: "Required when target is base." },
        commit: { type: "string", minLength: 1, description: "Required when target is commit." },
        mode: { type: "string", enum: reviewModes, default: "standard", description: "Review rubric: standard or adversarial." },
        prompt: promptProperty,
        priorFindings: {
          type: "array",
          minItems: 1,
          description: "Prior findings to verify during a targeted re-review.",
          items: {
            type: "object",
            properties: {
              severity: { type: "string", enum: reviewSeverities },
              file: { type: "string", minLength: 1 },
              line: { type: ["integer", "null"], minimum: 1 },
              title: { type: ["string", "null"], minLength: 1 },
              scenario: { type: "string", minLength: 1 },
              suggestion: { type: ["string", "null"], minLength: 1 }
            },
            required: ["file", "scenario"],
            additionalProperties: false
          }
        },
        effort: effortProperty,
        timeoutMs: timeoutProperty
      },
      required: ["cwd"],
      allOf: [
        {
          if: { properties: { target: { const: "base" } }, required: ["target"] },
          then: { required: ["base"] }
        },
        {
          if: { properties: { target: { const: "commit" } }, required: ["target"] },
          then: { required: ["commit"] }
        }
      ],
      additionalProperties: false
    },
    run: runReview
  },
  {
    name: "codex_exec",
    description: "Run a Codex prompt and return sessionId, resumable, repoRoot, worktreePath, and finalMessage.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdProperty,
        prompt: promptProperty,
        sandbox: sandboxProperty,
        model: { type: "string", minLength: 1 },
        worktree: { type: "boolean", description: "Run in a new managed Git worktree." },
        ephemeral: { type: "boolean", description: "Run without persisting session files." },
        effort: effortProperty,
        timeoutMs: timeoutProperty
      },
      required: ["cwd", "prompt"],
      additionalProperties: false
    },
    run: runExec
  },
  {
    name: "codex_resume",
    description: "Continue a specific Codex session by explicit sessionId (recommended), or pass last: true to opt into "
      + "resuming the most recent session in cwd. If the prior run returned worktreePath, pass it as cwd (or codex_resume "
      + "routes to the owned worktree when discoverable in the repo). Requires fresh write authorization before upgrading "
      + "a read-only session to workspace-write. Returns sessionId, resumable, repoRoot, worktreePath, and finalMessage.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdProperty,
        prompt: promptProperty,
        sessionId: {
          type: "string",
          minLength: 1,
          description: "Exact session ID (or thread name) from a prior run. Required unless last is true."
        },
        last: {
          type: "boolean",
          description: "Explicitly opt in to resuming the most recent session in cwd instead of a specific sessionId."
        },
        sandbox: sandboxProperty,
        effort: effortProperty,
        timeoutMs: timeoutProperty
      },
      required: ["cwd", "prompt"],
      additionalProperties: false
    },
    run: runResume
  },
  {
    name: "codex_doctor",
    description: "Inspect the MCP launch environment: resolved node and codex paths/versions, auth state, Git/worktree readiness, and remediation steps.",
    inputSchema: {
      type: "object",
      properties: { cwd: cwdProperty, timeoutMs: { ...timeoutProperty, default: doctorTimeoutMs } },
      additionalProperties: false
    },
    run: (args, signal, onEvent) => runDoctor({ ...args, route: "mcp" }, signal, onEvent)
  }
];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateValue(name, value, property) {
  const types = Array.isArray(property.type) ? property.type : [property.type];
  if (value === null) {
    if (types.includes("null")) {
      return;
    }
    const primary = types[0];
    const typeName = primary === "integer" ? "an integer" : `a ${primary}`;
    throw new Error(`${name} must be ${typeName}.`);
  }
  const primaryType = types.find((t) => t !== "null");
  if (primaryType === "array") {
    if (!Array.isArray(value)) {
      throw new Error(`${name} must be an array.`);
    }
    if (property.minItems !== undefined && value.length < property.minItems) {
      throw new Error(`${name} must contain at least ${property.minItems} item(s).`);
    }
    if (property.items) {
      for (let i = 0; i < value.length; i++) {
        validateValue(`${name}[${i}]`, value[i], property.items);
      }
    }
    return;
  }
  if (primaryType === "object") {
    if (!isObject(value)) {
      throw new Error(`${name} must be an object.`);
    }
    validateObject(value, property, `${name}.`);
    return;
  }
  const validType = primaryType === "integer" ? Number.isInteger(value) : typeof value === primaryType;
  if (!validType) {
    const typeName = primaryType === "integer" ? "an integer" : `a ${primaryType}`;
    throw new Error(`${name} must be ${typeName}.`);
  }
  if (property.minLength && value.length < property.minLength) {
    throw new Error(`${name} must not be empty.`);
  }
  if (property.enum && !property.enum.includes(value)) {
    throw new Error(`${name} must be one of: ${property.enum.join(", ")}.`);
  }
  if (property.minimum !== undefined && value < property.minimum) {
    throw new Error(`${name} must be at least ${property.minimum}.`);
  }
  if (property.maximum !== undefined && value > property.maximum) {
    throw new Error(`${name} must be at most ${property.maximum}.`);
  }
}

function validateObject(args, schema, prefix = "") {
  for (const name of schema.required ?? []) {
    if (!Object.hasOwn(args, name)) {
      throw new Error(`${prefix}${name} is required.`);
    }
  }
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, name)) {
      throw new Error(`Unknown argument: ${prefix}${name}.`);
    }
    validateValue(`${prefix}${name}`, value, schema.properties[name]);
  }
}

function validateArguments(args, schema) {
  if (!isObject(args)) {
    throw new Error("Tool arguments must be an object.");
  }
  validateObject(args, schema);
}

function toolResult(text, { isError = false, structuredContent } = {}) {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    isError
  };
}

async function callTool(tool, args = {}, signal, onEvent) {
  try {
    validateArguments(args, tool.inputSchema);
    const timeoutMs = args.timeoutMs ?? tool.inputSchema.properties.timeoutMs.default;
    const outcome = await runOperation(tool.run, args, { name: tool.name, signal, onEvent, timeoutMs });
    return toolResult(outcome.text, { isError: outcome.isError, structuredContent: outcome.structuredContent });
  } catch (error) {
    return toolResult(error.message, {
      isError: true,
      structuredContent: { status: "error", error: error.message }
    });
  }
}

function notify(method, params) {
  if (!shuttingDown) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }
}

function progressReporter(id, controller, progressToken) {
  let progress = 0;
  return createProgressReporter((message) => {
    if (controller.signal.aborted || activeCalls.get(id) !== controller) {
      return;
    }
    notify("notifications/progress", { progressToken, progress: ++progress, message });
  });
}

function respond(id, payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
}

function rpcError(id, code, message) {
  respond(id, { error: { code, message } });
}

async function handleLine(line) {
  if (shuttingDown || !line.trim()) {
    return;
  }
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    rpcError(null, -32700, "Parse error");
    return;
  }
  if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    rpcError(null, -32600, "Invalid request");
    return;
  }

  const { id, method, params } = request;
  if (id === undefined) {
    if (method === "notifications/cancelled" && isObject(params)) {
      activeCalls.get(params.requestId)?.abort();
    }
    return;
  }
  if (typeof id !== "string" && !Number.isFinite(id)) {
    rpcError(null, -32600, "Invalid request ID");
    return;
  }
  if (params !== undefined && !isObject(params)) {
    rpcError(id, -32602, "Invalid params");
    return;
  }

  switch (method) {
    case "initialize": {
      const { protocolVersion = "2024-11-05" } = params ?? {};
      if (typeof protocolVersion !== "string") {
        rpcError(id, -32602, "protocolVersion must be a string");
        return;
      }
      respond(id, {
        result: {
          protocolVersion: supportedProtocolVersions.includes(protocolVersion)
            ? protocolVersion
            : supportedProtocolVersions[0],
          capabilities: { tools: {} },
          serverInfo: { name: "codex-cli", version }
        }
      });
      break;
    }
    case "ping":
      respond(id, { result: {} });
      break;
    case "tools/list": {
      const definitions = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
      respond(id, { result: { tools: definitions } });
      break;
    }
    case "tools/call": {
      const tool = tools.find(({ name }) => name === params?.name);
      if (!tool) {
        rpcError(id, -32602, "Unknown or missing tool name");
        return;
      }
      if (activeCalls.has(id)) {
        return;
      }
      const controller = new AbortController();
      activeCalls.set(id, controller);
      const progressToken = params?._meta?.progressToken;
      const onEvent = typeof progressToken === "string" || Number.isSafeInteger(progressToken)
        ? progressReporter(id, controller, progressToken)
        : undefined;
      try {
        const result = await callTool(tool, params.arguments, controller.signal, onEvent);
        if (!controller.signal.aborted) {
          respond(id, { result });
        }
      } finally {
        activeCalls.delete(id);
      }
      break;
    }
    default:
      rpcError(id, -32601, "Method not found");
  }
}

let shuttingDown = false;

async function shutdown(exitCode) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const controller of activeCalls.values()) {
    controller.abort();
  }
  await terminateActiveCommands();
  process.exit(exitCode);
}

process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));
process.stdout.on("error", () => shutdown(1));

const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
input.on("line", (line) => {
  // Keep reading requests while Codex is running so that pings can still be answered.
  handleLine(line).catch((error) => process.stderr.write(`MCP server error: ${error.message}\n`));
});
input.once("close", () => shutdown(0));
