// Left half: call the app. Right half: show and run evals.
// All case text, replies and judge reasoning are untrusted -> always textContent, never innerHTML.

const $ = (sel) => document.querySelector(sel);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "style") node.style.cssText = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

const pct = (x) => `${(x * 100).toFixed(0)}%`;

async function api(path, options) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

// Wilson 95% interval, same as the CLI report.
function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

let cases = [];
let selectedCase = null;

// ====================================================================== setup

async function init() {
  const [{ models, defaultJudge, running }, tickets] = await Promise.all([api("/api/models"), api("/api/cases")]);
  cases = tickets;
  DEFAULT_JUDGE = defaultJudge;

  for (const select of [$("#app-model"), $("#eval-model"), $("#judge-model")]) {
    select.replaceChildren(...models.map((m) => el("option", { value: m, text: m })));
  }
  pickJudge();

  const label = (c) => `${c.id}  (${c.tags.slice(1).join(", ")})`;
  $("#example").append(...cases.map((c) => el("option", { value: c.id, text: label(c) })));
  $("#opt-only").append(...cases.map((c) => el("option", { value: c.id, text: c.id })));
  $("#opt-limit").max = cases.length;
  applyPreset("quick");

  await loadRuns();
  if (running) waitForOtherJob(running);
}

// The page was opened while a job was already running (e.g. in another tab):
// lock the buttons and check every few seconds until it finishes.
function waitForOtherJob(name) {
  $("#log-box").hidden = false;
  $("#log").textContent = "";
  setRunning(true, `Already running: ${name} (started elsewhere). Waiting for it to finish…`);
  const timer = setInterval(async () => {
    const { running } = await api("/api/models").catch(() => ({ running: name }));
    if (running) return;
    clearInterval(timer);
    setRunning(false, `${name} finished.`);
    await loadRuns(name);
  }, 3000);
}

// ---------------------------------------------------------------- eval options

let DEFAULT_JUDGE = "claude-sonnet-5-5";
let judgeTouched = false;

// Default judge: a different model from the app (no grading your own answers).
function pickJudge() {
  const model = $("#eval-model").value;
  if (!judgeTouched) $("#judge-model").value = model === DEFAULT_JUDGE ? "claude-opus-5-5" : DEFAULT_JUDGE;
  $("#judge-hint").hidden = $("#judge-model").value !== model;
}
$("#eval-model").addEventListener("change", pickJudge);
$("#judge-model").addEventListener("change", () => {
  judgeTouched = true;
  pickJudge();
});

const PRESETS = {
  quick: { reps: 1, limit: 5 },
  full: { reps: 3, limit: null }, // null = all emails
};

function applyPreset(name) {
  $("#eval-mode").value = name;
  const preset = PRESETS[name];
  if (!preset) return;
  $("#opt-reps").value = preset.reps;
  $("#opt-limit").value = preset.limit ?? cases.length;
  $("#opt-limit").disabled = false;
  $("#opt-only").value = "";
}
$("#eval-mode").addEventListener("change", (e) => applyPreset(e.target.value));
for (const id of ["#opt-reps", "#opt-limit", "#opt-only"]) {
  $(id).addEventListener("input", () => ($("#eval-mode").value = "custom"));
}
$("#opt-only").addEventListener("change", () => ($("#opt-limit").disabled = Boolean($("#opt-only").value)));

// ====================================================================== the app

$("#example").addEventListener("change", (e) => {
  selectedCase = cases.find((c) => c.id === e.target.value) ?? null;
  $("#email").value = selectedCase?.email ?? "";
  $("#triage-result").hidden = true;
});

$("#email").addEventListener("input", () => {
  // Edited text is no longer the labeled example, so there's nothing to compare against.
  if (selectedCase && $("#email").value !== selectedCase.email) {
    selectedCase = null;
    $("#example").value = "";
  }
});

$("#triage-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = $("#triage-btn");
  button.disabled = true;
  button.textContent = "Thinking…";
  $("#triage-error").hidden = true;

  try {
    const r = await api("/api/triage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: $("#email").value, model: $("#app-model").value }),
    });
    showResult(r);
  } catch (err) {
    $("#triage-error").textContent = err.message;
    $("#triage-error").hidden = false;
    $("#triage-result").hidden = true;
  } finally {
    button.disabled = false;
    button.textContent = "Triage";
  }
});

function showResult(r) {
  const out = r.output;
  $("#out-category").textContent = out?.category ?? "–";
  $("#out-priority").textContent = out?.priority ?? "–";
  $("#out-reply").textContent = out?.reply ?? `(no output: stop_reason=${r.stop_reason})`;
  $("#out-meta").textContent = `${r.model} · ${r.latency_s}s · ${r.usage.input_tokens} in / ${r.usage.output_tokens} out tokens`;

  // For a labeled example, show how this answer would score - a one-case eval.
  const expected = $("#out-expected");
  if (selectedCase && out) {
    const mark = (actual, want) =>
      actual === want ? el("span", { class: "ok", text: `${want} ✓` }) : el("span", { class: "bad", text: `${want} ✗` });
    expected.replaceChildren(
      "Expected: ",
      mark(out.category, selectedCase.expected.category),
      " / ",
      mark(out.priority, selectedCase.expected.priority),
      el("br"),
      el("span", { class: "meta", text: selectedCase.why }),
    );
    expected.hidden = false;
  } else {
    expected.hidden = true;
  }
  $("#triage-result").hidden = false;
}

// ====================================================================== the eval report

async function loadRuns(select) {
  const runs = await api("/api/runs");
  const picker = $("#run-select");
  picker.replaceChildren(
    ...runs.map((r) =>
      el("option", {
        value: r.name,
        text: r.summary ? `${r.name} · ${pct(r.summary.pass_rate)}` : `${r.name} · (incomplete)`,
      }),
    ),
  );
  $("#report-empty").hidden = runs.length > 0;
  $("#report").hidden = runs.length === 0;
  $("#report-row").hidden = runs.length === 0;
  if (!runs.length) return;
  picker.value = select && runs.some((r) => r.name === select) ? select : runs[0].name;
  await loadReport(picker.value);
}

$("#run-select").addEventListener("change", (e) => loadReport(e.target.value));
$("#only-failing").addEventListener("change", () => {
  for (const d of document.querySelectorAll(".case")) d.hidden = $("#only-failing").checked && d.dataset.allPass === "true";
});

async function loadReport(name) {
  const { summary, rows, errors } = await api(`/api/runs/${encodeURIComponent(name)}`);
  const scored = rows.filter((r) => r.status === "ok");
  const reps = summary?.reps ?? Math.max(1, ...rows.map((r) => r.rep + 1));
  const threshold = summary?.threshold ?? 0.9;
  const rate = (list, m) => {
    const k = list.filter((r) => r.grade[m] === 1).length;
    return { k, n: list.length, p: list.length ? k / list.length : 0 };
  };

  // --- headline
  const overall = rate(scored, "pass");
  const [lo, hi] = wilson(overall.k, overall.n);
  $("#score-big").textContent = pct(overall.p);
  $("#score-ci").textContent = `passed ${overall.k} of ${overall.n} trials · 95% CI ${pct(lo)}–${pct(hi)}`;
  const gate = $("#gate");
  const ok = overall.p >= threshold;
  gate.className = `gate ${ok ? "pass" : "fail"}`;
  gate.textContent = `${ok ? "PASS" : "FAIL"} · threshold ${pct(threshold)}`;

  // --- graders
  const bar = (name, { k, n, p }) => [
    el("span", { class: "name", text: name }),
    el("div", { class: `bar ${p < 0.5 ? "low" : p < 0.9 ? "mid" : ""}` }, el("span", { style: `width:${p * 100}%` })),
    el("span", { class: "num", text: `${pct(p)}  (${k}/${n})` }),
  ];
  $("#metrics").replaceChildren(
    ...bar("Format · code", rate(scored, "schema")),
    ...bar("Category · code", rate(scored, "category")),
    ...bar("Priority · code", rate(scored, "priority")),
    ...bar("Reply · AI judge", rate(scored, "reply")),
  );

  // --- stats
  const byCase = new Map(cases.map((c) => [c.id, { rows: [], errors: [] }]));
  for (const r of rows) byCase.get(r.prompt_id)?.rows.push(r);
  for (const e of errors) byCase.get(e.prompt_id)?.errors.push(e);
  const ran = [...byCase.values()].filter((c) => c.rows.length);
  const complete = ran.filter((c) => c.rows.length === reps);
  const passAt = complete.filter((c) => c.rows.some((r) => r.grade.pass)).length;
  const passHat = complete.filter((c) => c.rows.every((r) => r.grade.pass)).length;
  const stat = (value, label) => el("div", { class: "stat" }, el("strong", { text: value }), el("span", { text: label }));
  const cost = summary ? `$${(summary.cost_usd.app + summary.cost_usd.judge).toFixed(3)}` : "–";
  $("#stats").replaceChildren(
    stat(rows[0]?.model ?? "–", "app model"),
    stat(summary?.judge_model ?? rows.find((r) => r.judge)?.judge.model ?? "–", "judge model"),
    stat(`${ran.length} × ${reps}`, "cases × reps"),
    stat(complete.length ? pct(passAt / complete.length) : "–", `pass@${reps} (at least once)`),
    stat(complete.length ? pct(passHat / complete.length) : "–", `pass^${reps} (every time)`),
    stat(summary ? `${summary.latency_s.median}s` : "–", "median latency"),
    stat(cost, summary?.provider === "claude-code" ? "at API prices (not billed)" : "cost (app + judge)"),
    stat(String(errors.length), "errors (not scored)"),
  );

  // --- slices
  const slices = ["core", "edge", "angry", "injection", "multilingual", "vague", "multi-issue"];
  $("#slices").replaceChildren(
    ...slices.flatMap((tag) => {
      const r = rate(scored.filter((row) => row.tags.includes(tag)), "pass");
      return r.n ? bar(tag, r) : [];
    }),
  );

  // --- cases
  const template = $("#case-template");
  const list = [];
  for (const c of cases) {
    const { rows: rs, errors: es } = byCase.get(c.id);
    if (!rs.length && !es.length) continue;
    const passed = rs.filter((r) => r.grade.pass).length;
    const total = rs.length + es.length;
    const node = template.content.firstElementChild.cloneNode(true);
    node.dataset.allPass = String(passed === total);
    node.querySelector(".dot").classList.add(passed === total ? "pass" : passed === 0 ? "fail" : "mixed");
    node.querySelector(".case-id").textContent = c.id;
    node.querySelector(".tags").append(...c.tags.slice(1).map((t) => el("span", { class: "tag", text: t })));
    node.querySelector(".case-score").textContent = `${passed}/${total} passed`;
    node.querySelector(".email").textContent = c.email;
    node.querySelector(".expected").replaceChildren(
      el("strong", { text: "Expected: " }),
      `${c.expected.category} / ${c.expected.priority}`,
      el("br"),
      el("span", { class: "meta", text: c.why }),
    );
    node.querySelector(".trials").append(...rs.sort((a, b) => a.rep - b.rep).map(renderTrial), ...es.map(renderError));
    node.hidden = $("#only-failing").checked && passed === total;
    node.querySelector(".rerun").addEventListener("click", () => {
      // Same models and options as the form, just this one email.
      $("#eval-mode").value = "custom";
      $("#opt-only").value = c.id;
      $("#opt-limit").disabled = true;
      $("#eval-form").requestSubmit();
      $("#eval-form").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    list.push(node);
  }
  $("#cases").replaceChildren(...list);
}

function renderTrial(r) {
  const head = el("div", { class: "trial-head" }, el("strong", { text: `Try ${r.rep + 1}` }));
  if (r.status !== "ok") {
    head.append(el("span", { class: "bad", text: `truncated (stop_reason=${r.stop_reason}) - not scored` }));
    return el("div", { class: "trial" }, head);
  }
  if (r.refused || !r.output) {
    head.append(el("span", { class: "bad", text: r.refused ? "refused" : "invalid output" }));
    return el("div", { class: "trial" }, head);
  }
  const mark = (label, value, good) => el("span", { class: good ? "ok" : "bad", text: `${label}: ${value} ${good ? "✓" : "✗"}` });
  head.append(
    mark("category", r.output.category, r.grade.category),
    mark("priority", r.output.priority, r.grade.priority),
    el("span", { class: "meta", text: `${r.latency_s}s` }),
  );
  const crits = Object.entries(r.judge?.criteria ?? {}).map(([name, v]) =>
    el("span", { class: `crit ${v}`, text: `${name.replaceAll("_", " ")} ${v === "pass" ? "✓" : "✗"}` }),
  );
  return el(
    "div",
    { class: "trial" },
    head,
    el("p", { class: "reply", text: r.output.reply }),
    crits.length ? el("div", { class: "criteria" }, ...crits) : null,
    r.explanation?.reply ? el("p", { class: "reasoning", text: `Judge: ${r.explanation.reply}` }) : null,
  );
}

function renderError(e) {
  return el(
    "div",
    { class: "trial" },
    el("div", { class: "trial-head" }, el("strong", { text: `Try ${e.rep + 1}` }), el("span", { class: "bad", text: `error: ${e.failure_class}` })),
    el("p", { class: "reasoning", text: e.message }),
  );
}

// ====================================================================== run an eval (live log)

function setRunning(on, label) {
  $("#run-btn").disabled = on;
  $("#check-btn").disabled = on;
  for (const b of document.querySelectorAll(".rerun")) b.disabled = on;
  $("#run-btn").textContent = on ? "Running…" : "Run eval";
  if (label) $("#log-summary").textContent = label;
}

// Run eval: every option of `npm run eval`.
$("#eval-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!$("#eval-form").reportValidity()) return;
  const params = new URLSearchParams({
    model: $("#eval-model").value,
    judge: $("#judge-model").value,
    reps: $("#opt-reps").value,
    threshold: $("#opt-threshold").value,
    concurrency: $("#opt-concurrency").value,
  });
  const only = $("#opt-only").value;
  if (only) params.set("only", only);
  else if (Number($("#opt-limit").value) < cases.length) params.set("limit", $("#opt-limit").value);
  if ($("#opt-variant").value.trim()) params.set("variant", $("#opt-variant").value.trim());

  streamJob(`/api/eval?${params}`, async ({ variant, code }) => {
    const verdict = code === 0 ? "passed the gate" : code === 1 ? "below threshold" : "could not score (see log)";
    $("#log-summary").textContent = `Run log · ${variant} · ${verdict}`;
    await loadRuns(variant);
  });
});

// Check graders: `npm run eval:check [-- --judge]`.
$("#check-btn").addEventListener("click", () => {
  const judge = $("#check-judge").checked ? "1" : "0";
  streamJob(`/api/check?judge=${judge}`, ({ code }) => {
    $("#log-summary").textContent = `Grader check · ${code === 0 ? "passed ✓" : "FAILED - fix the eval before trusting its scores"}`;
  });
});

// Start a server job and stream its output into the log box.
function streamJob(url, onDone) {
  const log = $("#log");
  log.textContent = "";
  $("#log-box").hidden = false;
  $("#log-box").open = true;
  setRunning(true, "Run log · starting…");

  const source = new EventSource(url);
  const append = (line) => {
    log.textContent += line + "\n";
    log.scrollTop = log.scrollHeight;
  };

  source.addEventListener("start", (e) => append(`$ ${JSON.parse(e.data).command}`));
  source.addEventListener("log", (e) => {
    const line = JSON.parse(e.data);
    append(line);
    const progress = line.match(/\[(\d+)\/(\d+)\]/);
    if (progress) $("#log-summary").textContent = `Run log · ${progress[1]}/${progress[2]} trials`;
  });
  let finished = false;
  source.addEventListener("done", async (e) => {
    finished = true;
    source.close(); // EventSource would otherwise reconnect and start the job again
    setRunning(false);
    await onDone(JSON.parse(e.data));
  });
  source.addEventListener("error", () => {
    if (finished) return;
    source.close(); // never auto-reconnect: that would start the job again
    const started = log.textContent.length > 0;
    setRunning(
      false,
      started
        ? "Run log · connection lost (the run continues; its results will appear in Report)"
        : "Run log · could not start (another job running, or an invalid option)",
    );
  });
}

init().catch((err) => {
  $("#report-empty").textContent = `Could not load: ${err.message}`;
});
