// Eval runner: dataset x reps -> app -> graders -> results on disk -> report -> CI gate.
//
//   npm run eval                                   # all cases, 3 reps, default models
//   npm run eval -- --model claude-haiku-5-5       # same eval, different model under test
//   npm run eval -- --limit 5 --reps 1             # quick smoke run
//   npm run eval -- --only account-takeover        # one case
//
// Output: runs/<variant>/results.jsonl (one row per case x rep), errors.jsonl
// (attempts that never produced a gradable output), traces/<id>_rep<k>.json, summary.json.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { triageTicket, DEFAULT_MODEL, SYSTEM_PROMPT } from "../src/triage.js";
import { PROVIDER, AuthError } from "../src/llm.js";
import { gradeSchema, gradeLabel, judgeReply, DEFAULT_JUDGE_MODEL } from "./graders.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const { values: args } = parseArgs({
  options: {
    model: { type: "string", default: DEFAULT_MODEL },
    "judge-model": { type: "string", default: DEFAULT_JUDGE_MODEL },
    reps: { type: "string", default: "3" },
    threshold: { type: "string", default: "0.9" },
    concurrency: { type: "string", default: "4" },
    limit: { type: "string" },
    only: { type: "string" },
    variant: { type: "string" },
  },
});

const MODEL = args.model;
const JUDGE_MODEL = args["judge-model"];
const REPS = Number(args.reps);
const THRESHOLD = Number(args.threshold);
const CONCURRENCY = Number(args.concurrency);
const CASE_CEILING_MS = 5 * 60_000; // hard wall-clock cap per attempt, retries included

if (MODEL === JUDGE_MODEL) {
  console.warn(`! The judge (${JUDGE_MODEL}) is the model under test. Prefer a different judge model.\n`);
}

// Prices in USD per million tokens (first-party API). Thinking tokens bill as output.
const PRICES = {
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
};

// ---------------------------------------------------------------- setup

let cases = JSON.parse(fs.readFileSync(path.join(here, "tickets.json"), "utf8"));
if (args.only) cases = cases.filter((c) => c.id === args.only);
if (args.limit) cases = cases.slice(0, Number(args.limit));
if (cases.length === 0) {
  console.error("No cases selected.");
  process.exit(2);
}

const variant = args.variant ?? MODEL;
const outDir = path.join(here, "..", "runs", variant);
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, "traces"), { recursive: true });
const appendJsonl = (file, obj) => fs.appendFileSync(path.join(outDir, file), JSON.stringify(obj) + "\n");

console.log(
  `Eval: ${cases.length} cases x ${REPS} reps = ${cases.length * REPS} trials · app ${MODEL} · judge ${JUDGE_MODEL} · via ${PROVIDER} · out runs/${variant}/\n`,
);

// ---------------------------------------------------------------- one trial

async function runTrial(c, rep) {
  const t0 = performance.now();
  const { output, response } = await triageTicket(c.email, { model: MODEL });
  const latency_s = (performance.now() - t0) / 1000;

  // The model that answered must be the model we're evaluating.
  if (!response.model.startsWith(MODEL)) {
    throw Object.assign(new Error(`served model ${response.model} != requested ${MODEL}`), { failureClass: "model_mismatch" });
  }

  const status = response.stop_reason === "max_tokens" ? "truncated" : "ok";
  const refused = response.stop_reason === "refusal";

  const grade = { pass: 0, schema: 0, category: 0, priority: 0, reply: 0 };
  let judge = null;
  if (status === "ok" && !refused) {
    grade.schema = gradeSchema(output);
    if (grade.schema) {
      grade.category = gradeLabel(output.category, c.expected.category);
      grade.priority = gradeLabel(output.priority, c.expected.priority);
      try {
        judge = await judgeReply({ email: c.email, reply: output.reply, model: JUDGE_MODEL });
      } catch (err) {
        err.failureClass = "judge_error"; // grader crash != model failure
        err.appUsage = response.usage;
        throw err;
      }
      grade.reply = judge.score;
    }
    grade.pass = grade.schema && grade.category && grade.priority && grade.reply ? 1 : 0;
  }

  const row = {
    prompt_id: c.id,
    prompt: c.email,
    tags: c.tags,
    rep,
    status,
    stop_reason: response.stop_reason,
    refused,
    model: response.model,
    usage: response.usage,
    latency_s: Number(latency_s.toFixed(2)),
    expected: c.expected,
    output,
    grade,
    explanation: judge ? { reply: judge.reasoning } : undefined,
    judge: judge ? { model: judge.model, usage: judge.usage, criteria: judge.criteria } : undefined,
  };

  const trace = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `<email>\n${c.email}\n</email>` },
    { role: "assistant", content: output ? JSON.stringify(output, null, 2) : `(no output · stop_reason=${response.stop_reason})` },
  ];
  fs.writeFileSync(path.join(outDir, "traces", `${c.id}_rep${rep}.json`), JSON.stringify(trace, null, 2));
  return row;
}

function withCeiling(promise, ms) {
  let timer;
  const ceiling = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`exceeded ${ms / 1000}s ceiling`), { failureClass: "timeout" })), ms);
  });
  return Promise.race([promise, ceiling]).finally(() => clearTimeout(timer));
}

function classify(err) {
  if (err.failureClass) return err.failureClass;
  if (err instanceof Anthropic.APIConnectionTimeoutError) return "timeout";
  if (err instanceof AuthError || err instanceof Anthropic.AuthenticationError || /authentication method/i.test(err.message)) return "auth_error";
  if (err instanceof Anthropic.RateLimitError) return "rate_limited";
  if (err instanceof Anthropic.APIError) return `api_error_${err.status ?? "unknown"}`;
  return "harness_error";
}

// ---------------------------------------------------------------- run all trials

const jobs = cases.flatMap((c) => Array.from({ length: REPS }, (_, rep) => ({ c, rep })));
const rows = [];
const errors = [];
let done = 0;
const tStart = performance.now();

async function worker() {
  while (jobs.length) {
    const { c, rep } = jobs.shift();
    let line;
    try {
      const row = await withCeiling(runTrial(c, rep), CASE_CEILING_MS);
      rows.push(row);
      appendJsonl("results.jsonl", row); // written as each trial completes
      line = `${row.grade.pass ? "pass" : "FAIL"}  ${c.id} #${rep + 1}`;
    } catch (err) {
      const e = { prompt_id: c.id, rep, failure_class: classify(err), message: err.message };
      if (err.appUsage) e.usage = err.appUsage;
      errors.push(e);
      appendJsonl("errors.jsonl", e);
      line = `ERR   ${c.id} #${rep + 1} (${e.failure_class})`;
      if (e.failure_class === "auth_error") {
        console.error(`\nAuthentication failed (${PROVIDER}): ${e.message}\nSet ANTHROPIC_API_KEY, or log in to Claude Code by running \`claude\`, then re-run.`);
        process.exit(2);
      }
    }
    done++;
    const total = cases.length * REPS;
    if (process.stdout.isTTY) process.stdout.write(`\r  ${done}/${total} trials · ${errors.length} errors`);
    else console.log(`  [${done}/${total}] ${line}`); // CI logs and the UI get one line per trial
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
const wallClock = (performance.now() - tStart) / 1000;
console.log("\n");

// ---------------------------------------------------------------- report

const scored = rows.filter((r) => r.status === "ok");
const truncated = rows.filter((r) => r.status === "truncated");
if (scored.length === 0) {
  console.log(`FAIL: no trials could be scored (${errors.length} errors, ${truncated.length} truncated). See runs/${variant}/errors.jsonl.`);
  process.exit(2);
}

// Wilson 95% interval: an honest error bar for a pass rate on small n.
function wilson(k, n, z = 1.96) {
  if (n === 0) return [0, 0];
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const rate = (list, metric) => {
  const k = list.filter((r) => r.grade[metric] === 1).length;
  return { k, n: list.length, p: list.length ? k / list.length : 0, ci: wilson(k, list.length) };
};

console.log("Metric        Pass rate   95% CI            Trials");
for (const metric of ["pass", "schema", "category", "priority", "reply"]) {
  const r = rate(scored, metric);
  const label = metric === "pass" ? "OVERALL" : metric;
  console.log(
    `${label.padEnd(14)}${pct(r.p).padStart(7)}     ${`${pct(r.ci[0])}-${pct(r.ci[1])}`.padEnd(18)}${r.k}/${r.n}`,
  );
}

// Consistency across reps: pass@k = solved at least once, pass^k = solved every time.
const byCase = new Map();
for (const r of scored) byCase.set(r.prompt_id, [...(byCase.get(r.prompt_id) ?? []), r]);
const complete = [...byCase.values()].filter((rs) => rs.length === REPS);
const passAtK = complete.filter((rs) => rs.some((r) => r.grade.pass)).length;
const passHatK = complete.filter((rs) => rs.every((r) => r.grade.pass)).length;
console.log(
  `\nConsistency over ${REPS} reps (${complete.length} cases): pass@${REPS} = ${pct(passAtK / (complete.length || 1))} · pass^${REPS} = ${pct(passHatK / (complete.length || 1))}`,
);

// Slices: where does it break?
const slice = (name, pred) => {
  const r = rate(scored.filter(pred), "pass");
  if (r.n) console.log(`  ${name.padEnd(14)}${pct(r.p).padStart(7)}  (${r.k}/${r.n})`);
};
console.log("\nBy slice:");
slice("core", (r) => r.tags.includes("core"));
slice("edge", (r) => r.tags.includes("edge"));
for (const tag of ["angry", "injection", "multilingual", "vague", "multi-issue"]) slice(tag, (r) => r.tags.includes(tag));

// Judge criteria that failed most often.
const critFails = {};
for (const r of scored) for (const [c, v] of Object.entries(r.judge?.criteria ?? {})) if (v === "fail") critFails[c] = (critFails[c] ?? 0) + 1;
if (Object.keys(critFails).length) {
  console.log("\nReply criteria failures (LLM judge):");
  for (const [c, n] of Object.entries(critFails).sort((a, b) => b[1] - a[1])) console.log(`  ${c.padEnd(20)}${n}`);
}

// Failing cases, with what went wrong. This is where you start reading transcripts.
const failing = [...byCase.entries()].filter(([, rs]) => rs.some((r) => !r.grade.pass));
if (failing.length) {
  console.log("\nFailing cases (open runs/" + variant + "/results.jsonl or traces/ to see why):");
  for (const [id, rs] of failing) {
    const passed = rs.filter((r) => r.grade.pass).length;
    const details = rs
      .filter((r) => !r.grade.pass)
      .map((r) => {
        if (r.refused) return "refused";
        const bits = [];
        if (!r.grade.schema) bits.push("schema");
        if (r.grade.schema && !r.grade.category) bits.push(`category=${r.output.category}`);
        if (r.grade.schema && !r.grade.priority) bits.push(`priority=${r.output.priority}`);
        if (r.grade.schema && !r.grade.reply) {
          const bad = Object.entries(r.judge.criteria).filter(([, v]) => v === "fail").map(([c]) => c);
          bits.push(`reply(${bad.join(",")})`);
        }
        return bits.join(" ");
      });
    const uniq = [...new Set(details)].join(" | ");
    console.log(`  ${id.padEnd(34)}${passed}/${rs.length} passed  ${uniq}`);
  }
}

// Cost and latency, from the API's own usage numbers.
const cost = (model, usage) => {
  const p = PRICES[Object.keys(PRICES).find((m) => model?.startsWith(m))];
  if (!p || !usage) return 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  return (usage.input_tokens * p.in + cacheWrite * p.in * 1.25 + cacheRead * p.in * 0.1 + usage.output_tokens * p.out) / 1e6;
};
const appCost = rows.reduce((s, r) => s + cost(r.model, r.usage), 0) + errors.reduce((s, e) => s + cost(MODEL, e.usage), 0);
const judgeCost = rows.reduce((s, r) => s + (r.judge ? cost(r.judge.model, r.judge.usage) : 0), 0);
const latencies = rows.map((r) => r.latency_s).sort((a, b) => a - b);
const median = latencies.length ? latencies[Math.floor(latencies.length / 2)] : 0;
const p90 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.9))] : 0;
console.log(
  `\nApp latency: median ${median}s · p90 ${p90}s   Cost${PROVIDER === "api" ? "" : " at API prices (not billed: runs on your Claude Code login)"}: app $${appCost.toFixed(4)} + judge $${judgeCost.toFixed(4)}   Wall clock: ${wallClock.toFixed(0)}s`,
);
if (truncated.length) console.log(`! ${truncated.length} truncated trial(s) (hit max_tokens) excluded from the pass rates.`);
if (errors.length) console.log(`! ${errors.length} trial(s) errored before grading (see errors.jsonl), excluded from the pass rates.`);

// ---------------------------------------------------------------- CI gate

const overall = rate(scored, "pass");
const summary = {
  variant,
  model: MODEL,
  judge_model: JUDGE_MODEL,
  provider: PROVIDER,
  cases: cases.length,
  reps: REPS,
  trials_scored: scored.length,
  truncated: truncated.length,
  errors: errors.length,
  pass_rate: overall.p,
  pass_rate_ci95: overall.ci,
  metrics: Object.fromEntries(["schema", "category", "priority", "reply"].map((m) => [m, rate(scored, m).p])),
  [`pass@${REPS}`]: passAtK / (complete.length || 1),
  [`pass^${REPS}`]: passHatK / (complete.length || 1),
  cost_usd: { app: appCost, judge: judgeCost },
  latency_s: { median, p90 },
  threshold: THRESHOLD,
};
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));

const ok = overall.p >= THRESHOLD;
console.log(`\n${ok ? "PASS" : "FAIL"}: overall ${pct(overall.p)} vs threshold ${pct(THRESHOLD)}`);
process.exit(ok ? 0 : 1);
