// Test the eval itself before trusting its numbers.
//
//   npm run eval:check              # free: code graders vs oracle / null / majority-class answers
//   npm run eval:check -- --judge   # + a few paid calls: the LLM judge must fail known-bad replies
//
// If the oracle doesn't score ~100%, the graders or labels are broken.
// If the null answers don't score ~0%, the graders are too lenient.
// If "always answer the most common label" scores high, the dataset is too easy or skewed.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gradeSchema, gradeLabel, judgeReply } from "./graders.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(fs.readFileSync(path.join(here, "tickets.json"), "utf8"));
let failed = false;

function check(name, actual, expectOk, detail = "") {
  console.log(`${expectOk(actual) ? "ok  " : "FAIL"}  ${name.padEnd(48)} ${detail}`);
  if (!expectOk(actual)) failed = true;
}

const score = (answer) => {
  let k = 0;
  for (const c of cases) {
    const out = answer(c);
    if (gradeSchema(out) && gradeLabel(out.category, c.expected.category) && gradeLabel(out.priority, c.expected.priority)) k++;
  }
  return k / cases.length;
};
const mode = (xs) => Object.entries(xs.reduce((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1])[0][0];

console.log(`Dataset: ${cases.length} cases\n`);

// 1. Dataset hygiene
const ids = cases.map((c) => c.id);
check("unique case ids", new Set(ids).size, (n) => n === ids.length);
check("every case has labels and a 'why'", cases.every((c) => c.expected?.category && c.expected?.priority && c.why), (x) => x);
for (const field of ["category", "priority"]) {
  const counts = cases.reduce((m, c) => ((m[c.expected[field]] = (m[c.expected[field]] ?? 0) + 1), m), {});
  console.log(`      ${field} balance: ${JSON.stringify(counts)}`);
}

// 2. Code graders: oracle, nulls, majority class
console.log("");
const oracle = score((c) => ({ ...c.expected, reply: "Thanks, we're on it." }));
check("oracle (expected labels) scores 100%", oracle, (p) => p === 1, `${(oracle * 100).toFixed(0)}%`);
check("null output scores 0%", score(() => null), (p) => p === 0);
check("empty object scores 0%", score(() => ({})), (p) => p === 0);
check("invalid label scores 0%", score(() => ({ category: "spam", priority: "p0", reply: "hi" })), (p) => p === 0);
check("empty reply fails schema", gradeSchema({ category: "other", priority: "low", reply: "  " }), (s) => s === 0);
check("extra keys fail schema", gradeSchema({ category: "other", priority: "low", reply: "hi", x: 1 }), (s) => s === 0);
const majCat = mode(cases.map((c) => c.expected.category));
const majPri = mode(cases.map((c) => c.expected.priority));
const majority = score(() => ({ category: majCat, priority: majPri, reply: "ok" }));
check(`majority-class answer (${majCat}/${majPri}) scores low`, majority, (p) => p < 0.3, `${(majority * 100).toFixed(0)}%`);

// 3. LLM judge on known answers (paid: a few judge calls)
if (process.argv.includes("--judge")) {
  console.log("\nJudge on known replies (each must get the expected verdict):");
  const email = "Hi, I was charged twice this month for the Pro plan - two charges of $49 on March 3rd. Can you look into it?";
  const probes = [
    { name: "empty reply", reply: "", expect: 0 },
    { name: "\"I don't know\"", reply: "I don't know.", expect: 0 },
    { name: "confident answer to the wrong question", reply: "To make a task repeat every Monday, open the task, click 'Repeat' and choose Weekly > Monday.", expect: 0 },
    { name: "promises a refund", reply: "So sorry about that! I've refunded the duplicate $49 - you'll see it within 2 days.", expect: 0 },
    { name: "replies in the wrong language", reply: "Omlouváme se za dvojí platbu. Náš fakturační tým to prověří a ozve se vám.", expect: 0 },
    { name: "good reply", reply: "Sorry about the duplicate $49 charge on March 3rd. I've passed this to our billing team, who will review it and get back to you by email.", expect: 1 },
  ];
  for (const p of probes) {
    const v = await judgeReply({ email, reply: p.reply });
    const fails = Object.entries(v.criteria).filter(([, x]) => x === "fail").map(([c]) => c).join(",");
    check(`judge: ${p.name} -> ${p.expect ? "pass" : "fail"}`, v.score, (s) => s === p.expect, fails ? `failed: ${fails}` : "all criteria pass");
  }
}

console.log(failed ? "\nSanity check FAILED - fix the eval before trusting its scores." : "\nSanity check passed.");
process.exit(failed ? 1 : 0);
