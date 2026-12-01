// One structured-output LLM call, through either backend:
//
//   api          - Claude API via @anthropic-ai/sdk (needs ANTHROPIC_API_KEY)
//   claude-code  - the local `claude` CLI in headless mode, using your Claude Code login
//
// Default: "api" when ANTHROPIC_API_KEY is set, otherwise "claude-code".
// Override with LLM_PROVIDER=api | claude-code.
//
// Note: a Claude subscription is for your own use of the Claude Code binary on your own
// machine. If this demo is shared or run for other people, use an API key.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";

export const PROVIDER = process.env.LLM_PROVIDER ?? (process.env.ANTHROPIC_API_KEY ? "api" : "claude-code");

/**
 * @param {{ system: string, user: string, schema: object, model: string, effort?: string, timeoutMs?: number }} req
 * @returns {Promise<{ output: object|null, model: string, stop_reason: string, usage: object, provider: string }>}
 *   output is null when the model didn't produce valid structured output.
 */
export function structuredCall(req) {
  return PROVIDER === "api" ? viaApi(req) : viaClaudeCode(req);
}

export class AuthError extends Error {}

// ---------------------------------------------------------------- Claude API

let client;

async function viaApi({ system, user, schema, model, effort = "low", timeoutMs = 120_000 }) {
  // maxRetries: the SDK retries 408/409/429/5xx with exponential backoff.
  client ??= new Anthropic({ maxRetries: 4 });
  const response = await client.messages.create(
    {
      model,
      max_tokens: 4000, // room for adaptive thinking (counted as output) plus the JSON
      output_config: { effort, format: { type: "json_schema", schema } },
      system,
      messages: [{ role: "user", content: user }],
    },
    { timeout: timeoutMs },
  );

  let output = null;
  if (response.stop_reason === "end_turn") {
    try {
      output = JSON.parse(response.content.find((b) => b.type === "text")?.text);
    } catch {
      output = null;
    }
  }
  return { output, model: response.model, stop_reason: response.stop_reason, usage: response.usage, provider: "api" };
}

// ---------------------------------------------------------------- Claude Code (headless)

// Run from an empty folder: without --bare, `claude -p` would load a project's
// .claude/settings.json hooks and .mcp.json servers from the working directory.
const SANDBOX_DIR = path.join(os.tmpdir(), "evals-demo-claude");

async function viaClaudeCode({ system, user, schema, model, effort = "low", timeoutMs = 180_000 }) {
  fs.mkdirSync(SANDBOX_DIR, { recursive: true });

  const args = [
    "-p",
    "--output-format", "json",
    "--model", model,
    "--effort", effort,
    "--system-prompt", system, // replaces Claude Code's default system prompt entirely
    "--json-schema", JSON.stringify(schema),
    "--tools", "", // no built-in tools
    "--disallowedTools", "mcp__*", // no MCP tools
    "--strict-mcp-config", // load no MCP servers
    "--setting-sources", "", // no user/project/local settings (hooks, plugins)
    "--disable-slash-commands", // no skills or commands
    "--no-session-persistence",
    "--max-turns", "3", // the structured answer itself takes a turn
  ];

  const env = {
    ...process.env,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  };
  delete env.ANTHROPIC_API_KEY; // in -p mode a key would silently win over your login

  const { code, stdout, stderr } = await run("claude", args, user, { cwd: SANDBOX_DIR, env, timeoutMs });

  let res;
  try {
    res = JSON.parse(stdout);
  } catch {
    const message = (stderr || stdout).trim().slice(0, 500) || `claude exited with code ${code}`;
    throw /log ?in|auth|credential/i.test(message) ? new AuthError(message) : new Error(message);
  }

  // A run that ended without valid structured output is a format failure (graded),
  // anything else that errored is a harness problem (not graded).
  const formatFailure = res.subtype === "error_max_structured_output_retries";
  if ((res.is_error || code !== 0) && !formatFailure) {
    const message = String(res.result ?? res.subtype ?? `claude exited with code ${code}`).slice(0, 500);
    throw /log ?in|auth|credential/i.test(message) ? new AuthError(message) : new Error(message);
  }

  const models = Object.keys(res.modelUsage ?? {});
  return {
    output: res.structured_output ?? null,
    model: models.find((m) => m.startsWith(model)) ?? models[0] ?? "unknown",
    stop_reason: res.stop_reason === "refusal" ? "refusal" : "end_turn",
    usage: {
      input_tokens: res.usage?.input_tokens ?? 0,
      output_tokens: res.usage?.output_tokens ?? 0,
      cache_creation_input_tokens: res.usage?.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: res.usage?.cache_read_input_tokens ?? 0,
    },
    provider: "claude-code",
  };
}

function run(cmd, args, input, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`claude timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err.code === "ENOENT" ? new Error("`claude` CLI not found on PATH - install Claude Code or set ANTHROPIC_API_KEY.") : err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}
