// Local UI: left half is the app, right half is the eval report.
//   npm run ui   ->  http://localhost:3100
//
// No framework: node:http + static files from ui/. Binds to localhost only.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { triageTicket } from "./src/triage.js";
import { DEFAULT_JUDGE_MODEL } from "./evals/graders.js";
import { PROVIDER } from "./src/llm.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = path.join(root, "runs");
const PORT = Number(process.env.PORT ?? 3100);
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
};

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 100_000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });

const readJsonl = (file) =>
  fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];

// A run name is a directory under runs/. Reject anything that could escape it.
const safeRunDir = (name) => {
  if (!/^[\w.-]+$/.test(name)) return null;
  const dir = path.join(RUNS_DIR, name);
  return fs.existsSync(path.join(dir, "results.jsonl")) ? dir : null;
};

let activeEval = null; // one eval run at a time

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    // ---- static files
    if (req.method === "GET" && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      return res.end(fs.readFileSync(path.join(root, "ui", file)));
    }

    // ---- app: triage one email
    if (req.method === "POST" && url.pathname === "/api/triage") {
      const { email, model } = JSON.parse(await readBody(req));
      if (typeof email !== "string" || !email.trim()) return json(res, 400, { error: "Email text is required." });
      if (!MODELS.includes(model)) return json(res, 400, { error: "Unknown model." });
      const t0 = performance.now();
      const { output, response } = await triageTicket(email, { model });
      return json(res, 200, {
        output,
        model: response.model,
        stop_reason: response.stop_reason,
        usage: response.usage,
        latency_s: Number(((performance.now() - t0) / 1000).toFixed(2)),
      });
    }

    // ---- example tickets (the eval dataset doubles as demo input)
    if (req.method === "GET" && url.pathname === "/api/cases") {
      return json(res, 200, JSON.parse(fs.readFileSync(path.join(root, "evals", "tickets.json"), "utf8")));
    }

    if (req.method === "GET" && url.pathname === "/api/models") {
      return json(res, 200, { models: MODELS, defaultJudge: DEFAULT_JUDGE_MODEL, provider: PROVIDER, running: activeEval?.variant ?? null });
    }

    // ---- eval runs on disk
    if (req.method === "GET" && url.pathname === "/api/runs") {
      const runs = fs.existsSync(RUNS_DIR)
        ? fs
            .readdirSync(RUNS_DIR)
            .filter((name) => safeRunDir(name))
            .map((name) => {
              const summaryFile = path.join(RUNS_DIR, name, "summary.json");
              const summary = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, "utf8")) : null;
              return { name, summary, mtime: fs.statSync(path.join(RUNS_DIR, name, "results.jsonl")).mtimeMs };
            })
            .sort((a, b) => b.mtime - a.mtime)
        : [];
      return json(res, 200, runs);
    }

    const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (req.method === "GET" && runMatch) {
      const dir = safeRunDir(decodeURIComponent(runMatch[1]));
      if (!dir) return json(res, 404, { error: "Run not found." });
      const summaryFile = path.join(dir, "summary.json");
      return json(res, 200, {
        summary: fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, "utf8")) : null,
        rows: readJsonl(path.join(dir, "results.jsonl")),
        errors: readJsonl(path.join(dir, "errors.jsonl")),
      });
    }

    // ---- run an eval: every option of `npm run eval`, streamed as server-sent events
    if (req.method === "GET" && url.pathname === "/api/eval") {
      const p = url.searchParams;
      const model = p.get("model");
      const judge = p.get("judge") || (model === DEFAULT_JUDGE_MODEL ? "claude-opus-5-5" : DEFAULT_JUDGE_MODEL);
      if (!MODELS.includes(model) || !MODELS.includes(judge)) return json(res, 400, { error: "Unknown model." });

      // Validate every value - they become command-line arguments.
      const int = (name, min, max) => {
        const raw = p.get(name);
        if (raw === null || raw === "") return null;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < min || n > max) throw new BadRequest(`${name} must be a whole number from ${min} to ${max}.`);
        return n;
      };
      const caseIds = loadCases().map((c) => c.id);
      const reps = int("reps", 1, 10) ?? 3;
      const limit = int("limit", 1, caseIds.length);
      const threshold = int("threshold", 0, 100) ?? 90;
      const concurrency = int("concurrency", 1, 8) ?? 4;
      const only = p.get("only") || null;
      if (only && !caseIds.includes(only)) throw new BadRequest("Unknown case.");
      let variant = p.get("variant") || null;
      if (variant && !/^[\w.-]{1,60}$/.test(variant)) throw new BadRequest("Run name: letters, numbers, dot, dash, underscore only.");

      // Auto name: model + what ran, e.g. claude-haiku-5-5-5x1, claude-opus-5-5-21x3, claude-opus-5-5-account-takeover-x3
      const n = limit && limit < caseIds.length ? limit : caseIds.length;
      variant ??= only ? `${model}-${only}-x${reps}` : `${model}-${n}x${reps}`;

      const args = ["evals/run.js", "--model", model, "--judge-model", judge, "--reps", String(reps),
        "--threshold", String(threshold / 100), "--concurrency", String(concurrency), "--variant", variant];
      if (only) args.push("--only", only);
      else if (limit) args.push("--limit", String(limit));

      return streamJob(res, { label: variant, args });
    }

    // ---- check the graders (npm run eval:check [-- --judge])
    if (req.method === "GET" && url.pathname === "/api/check") {
      const args = ["evals/sanity.js"];
      if (url.searchParams.get("judge") === "1") args.push("--judge");
      return streamJob(res, { label: "grader check", args });
    }

    json(res, 404, { error: "Not found." });
  } catch (err) {
    if (err instanceof BadRequest) return json(res, 400, { error: err.message });
    console.error(err);
    json(res, 500, { error: err.message });
  }
});

class BadRequest extends Error {}

const loadCases = () => JSON.parse(fs.readFileSync(path.join(root, "evals", "tickets.json"), "utf8"));

// Run one node script (one job at a time) and stream its output line by line.
// Closing the page doesn't stop the job - eval results still land in runs/.
function streamJob(res, { label, args }) {
  if (activeEval) return json(res, 409, { error: `Already running: ${activeEval.variant}.` });

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("start", { variant: label, command: `node ${args.join(" ")}` });

  const child = spawn(process.execPath, args, { cwd: root, env: process.env });
  activeEval = { variant: label, child };
  let buffer = "";
  const onData = (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) send("log", line);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", (code) => {
    if (buffer) send("log", buffer);
    send("done", { variant: label, code });
    activeEval = null;
    res.end();
  });
}

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Evals demo UI: http://localhost:${PORT}`);
  console.log(
    PROVIDER === "api"
      ? "LLM calls: Claude API (ANTHROPIC_API_KEY)"
      : "LLM calls: Claude Code CLI with your login (no API key set)",
  );
});
