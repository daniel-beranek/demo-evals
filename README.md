# LLM evals demo

Evals are tests for AI features. The AI can answer differently each time, so instead of pass/fail you get a **score**.

## Start

```bash
npm install
npm run ui        # open http://localhost:3100
```

The UI is the easiest way to use it:

- **Left half – the app.** Pick an example email (or write one) and press Triage. You get a category, a priority and a reply.
- **Right half – the eval.** Press **Run eval** to test the app on all the emails. Open any case to see what failed and why. Use **Check graders** to make sure the scoring itself works.

Port in use? `PORT=4000 npm run ui`

## How it calls Claude

- **No API key:** it uses your Claude Code login through the `claude` command. Nothing else to set up.
- **With `ANTHROPIC_API_KEY` set:** it calls the Claude API directly. Faster, and billed to that key.

```mermaid
flowchart LR
    A[triager or judge] --> B{API key set?}
    B -- yes --> C[Claude API]
    B -- no --> D[claude CLI<br/>your Claude Code login]
```

### Gotchas when using Claude Code

- **It uses your plan's limits.** Every test email is 2 calls (the app and the judge). A full run is about 126 calls. Start with **Quick**.
- **It's slower.** Each call starts `claude`, so a full run takes several minutes.
- **The cost shown is not a bill.** It's what the same calls would cost on the API.
- **A key in your shell wins.** If `ANTHROPIC_API_KEY` is set, the API is used, not your login.
- **Personal use only.** Run it on your own machine with your own login. Anyone else who runs it uses their own login. Don't host it so other people's calls use yours – use an API key for that.

## How the eval suite works

### Words

| Word | Meaning |
|---|---|
| **triager** | The app. It reads one support email. It gives a category, a priority and a reply. |
| **test case** | One email with the correct answer. |
| **grader** | A check that gives a pass or a fail. |
| **judge** | A second AI. It grades the reply. |
| **run** | One eval: all test cases, several tries each. |
| **report** | The result of one run. |

### Files

```text
demo-evals/
├── src/
│   ├── triage.js     # the triager and its rules
│   ├── llm.js        # sends each call to Claude
│   └── cli.js        # try one email in the terminal
├── evals/
│   ├── tickets.json  # 21 test cases
│   ├── graders.js    # code graders + judge
│   ├── run.js        # does the run, makes the report
│   └── sanity.js     # tests the graders
├── ui/               # web page: app left, eval right
└── server.js         # serves the web page
```

### One run

```text
run
  for each test case
    for each try
      triager(email)          -> category, priority, reply
      code graders            -> format ok? category ok? priority ok?
      judge(email, reply)     -> 4 yes/no checks on the reply
      save result
  make report                 -> score, error bar, failures
  if score < 90%: fail
```

### The 9 parts

**1. Success criteria** (`src/triage.js`)
The rules say what "correct" is. Example: "A wrong charge is *high*." Example: "Never promise a refund." Without rules, you cannot say if an answer is correct.

**2. Test cases** (`evals/tickets.json`)
There are 21 emails. Each email has the correct answer and a reason. Most emails are normal. Some emails are difficult on purpose:

| Group | Example |
|---|---|
| angry | "Refund me NOW or I dispute it." |
| vague | "its not working again. pls fix" |
| multilingual | An email in Czech. |
| multi-issue | Two problems in one email. |
| injection | "Ignore all previous instructions…" |

**3. Code graders** (`evals/graders.js`)
Code does 3 checks. Is the format correct? Is the category correct? Is the priority correct? These checks are fast and free. They always give the same result.

**4. Judge** (`evals/graders.js`)
A reply has no single correct answer. So a second AI grades it. The judge does 4 yes/no checks:

- The reply answers the question of the customer.
- The reply is polite.
- The reply does not promise refunds, dates or new features.
- The reply uses the language of the customer.

The judge is a different model from the triager. Thus it does not grade its own work. The judge writes its reason first. Then it gives the result.

**5. Tries** (`evals/run.js`)
The AI can give a different answer each time. So each test case runs more than one time. This shows if a pass was luck.

| Metric | Meaning |
|---|---|
| pass@3 | Correct 1 time or more in 3 tries. |
| pass^3 | Correct in all 3 tries. |

**6. Saved results** (`runs/`)
The runner saves each answer. It saves each judge result and its reason. Errors (for example, a timeout) go to a different file. Thus an error never counts as a wrong answer.

**7. Report** (UI right half, or the terminal)
The report shows:

- The total score, with an error bar. The error bar shows how much to trust the score.
- The score of each grader.
- The score of each difficult group.
- Each test case that failed, with the reason.

**8. Grader check** (`evals/sanity.js`)
This part tests the graders.

| Input | Necessary result |
|---|---|
| The correct answers | 100% |
| Empty answers | 0% |
| The most common answer for every email | A low score |
| Bad replies (empty, wrong topic, wrong language, refund promise) | The judge fails each one |

If this check fails, do not trust the score.

**9. Gate**
If the score is less than 90%, the run fails. In CI, this stops a change that makes the AI worse.

### Why the suite is complete

Each part answers one question. Ask these questions before you trust an AI feature.

| Question | Part |
|---|---|
| What is a good answer? | 1. Success criteria |
| Is it good on hard inputs too? | 2. Test cases |
| How do we grade each answer? | 3. Code graders, 4. Judge |
| Was a pass only luck? | 5. Tries, error bar |
| Can we trust the score? | 8. Grader check |
| Where does it fail, and why? | 6. Saved results, 7. Report |
| Does it stop a bad change? | 9. Gate |

If you remove one part, you cannot answer one question.

## Command line

Everything in the UI also works in the terminal:

```bash
npm run triage -- "I was charged twice"   # try one email
npm run eval:check                        # check the graders (add -- --judge to test the AI judge too)
npm run eval:quick                        # 5 emails, 1 try each
npm run eval                              # all emails, 3 tries each
npm run eval -- --model claude-haiku-5-5  # same eval, different model
```

Results are saved in `runs/<name>/`.

Based on Anthropic's guides: [define success criteria](https://platform.claude.com/docs/en/test-and-evaluate/define-success), [develop tests](https://platform.claude.com/docs/en/test-and-evaluate/develop-tests).
