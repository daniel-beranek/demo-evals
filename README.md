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

## What's inside

- `src/triage.js` – the feature: reads an email, returns category, priority and reply.
- `evals/tickets.json` – 21 test emails with the right answers, including tricky ones.
- `evals/graders.js` – code checks the category and priority. A second AI (the judge) checks the reply.
- `evals/run.js` – runs every email several times, scores it, and fails below 90%.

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
