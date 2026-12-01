// Try the triager by hand:
//   npm run triage -- "I was charged twice this month"
//   echo "..." | npm run triage
import { triageTicket } from "./triage.js";

let email = process.argv.slice(2).join(" ");
if (!email && !process.stdin.isTTY) {
  for await (const chunk of process.stdin) email += chunk;
}
if (!email.trim()) {
  console.error('Usage: npm run triage -- "<support email text>"');
  process.exit(1);
}

const { output, response } = await triageTicket(email);
console.log(JSON.stringify(output, null, 2));
console.error(`\n[${response.model} · stop=${response.stop_reason} · ${response.usage.input_tokens} in / ${response.usage.output_tokens} out]`);
