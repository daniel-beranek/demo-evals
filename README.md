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

### Gotchas when using Claude Code

- **It uses your plan's limits.** Every test email is 2 calls (the app and the judge). A full run is about 126 calls. Start with **Quick**.
- **It's slower.** Each call starts `claude`, so a full run takes several minutes.
- **The cost shown is not a bill.** It's what the same calls would cost on the API.
- **A key in your shell wins.** If `ANTHROPIC_API_KEY` is set, the API is used, not your login.
- **Personal use only.** Run it on your own machine with your own login. Anyone else who runs it uses their own login. Don't host it so other people's calls use yours – use an API key for that.

## How the eval suite works

The feature being tested is `src/triage.js`. It reads a support email and returns a category, a priority and a reply. Everything else is the eval suite, built from 9 parts.

**1. Success criteria** (the rules in `src/triage.js`)
Clear rules for what "correct" means, for example "a wrong charge is *high*" or "never promise a refund". Without them, nobody can say whether an answer is right.

**2. Test cases** (`evals/tickets.json`)
21 emails, each with the right answer and a note on *why* it's right. Most are normal cases. Some are tricky on purpose: angry customers, vague emails, Czech, two problems in one email, and emails that try to hack the AI ("ignore your instructions…").

**3. Code graders** (`evals/graders.js`)
Simple checks with one right answer. Is the output in the right format? Is the category right? Is the priority right? They're fast, free and always give the same result.

**4. AI judge** (`evals/graders.js`)
The reply has no single right answer, so a second AI grades it on 4 yes/no checks:
- Does it answer the customer's actual question?
- Is it polite?
- Does it avoid promising things it shouldn't?
- Is it in the customer's language?

The judge is a different model from the app, so it doesn't grade its own work. It explains its reasoning before giving a verdict.

**5. Repeated tries** (`evals/run.js`)
The AI can answer differently each time, so every email runs several times. That shows whether a pass was luck. *pass@3* = right at least once, *pass^3* = right every time.

**6. Runner and saved results** (`evals/run.js` → `runs/`)
Runs everything in parallel and saves every answer and every judge verdict with its reasoning. Technical errors (timeouts, network problems) are kept separate, so they never count as the AI being wrong.

**7. Report** (UI right half, or the terminal)
- the overall score, with an error bar (how much to trust it)
- a score for each grader
- scores for the tricky groups
- every failing case, with the reason

**8. Grader check** (`evals/sanity.js`)
Tests the tests:
- Correct answers must score 100%.
- Empty answers must score 0%.
- Always guessing the most common answer must score low.
- The judge must reject bad replies.

If these fail, the score can't be trusted.

**9. Pass/fail gate**
The run fails if the score is below 90%. In CI this blocks a change that makes the AI worse.

### Why this makes it complete

Each part answers a question you'd ask before trusting an AI feature:

| Question | Part |
|---|---|
| What counts as a good answer? | Success criteria |
| Good on which inputs, including the hard ones? | Test cases |
| How is each answer judged? | Code graders and AI judge |
| Was a pass just luck? | Repeated tries and the error bar |
| Can I trust the score itself? | Grader check |
| Where exactly does it fail, and why? | Saved results and report |
| Will it catch a change that makes things worse? | Pass/fail gate |

Remove any one part and there's a question you can't answer.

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
