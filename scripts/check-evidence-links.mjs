#!/usr/bin/env node
// See what the review worker can open and read, before you submit evidence.
//   node scripts/check-evidence-links.mjs [--agent] LINK [commit:LINK ...]
// --agent: you submit through a connected agent, so your summary takes the first of the two places.
// commit:LINK checks a link you would send under "Commit" instead of "URL".
import { checkEvidenceLinks } from "../server/task-evidence-link-check.js";

const args = process.argv.slice(2);
const agent = args.includes("--agent");
const links = args.filter((arg) => arg !== "--agent");
if (!links.length) {
  console.error("Usage: node scripts/check-evidence-links.mjs [--agent] LINK [commit:LINK ...]");
  process.exit(2);
}
const evidence = links.map((link) => link.startsWith("commit:")
  ? { type: "github_commit", value: link.slice("commit:".length) }
  : { type: "url", value: link });
const results = await checkEvidenceLinks({ summary: agent ? "Your summary" : "", evidence });
const sent = agent ? ["Your summary", ...evidence.map((item) => item.value)] : evidence.map((item) => item.value);
for (const { index, outcome, message } of results) console.log(`${index}. ${outcome}: ${sent[index - 1]}\n   ${message}`);
console.log("This is what opens right now. The review happens later.");
process.exit(results.some((item) => ["dropped", "failed", "not_opened"].includes(item.outcome)) ? 1 : 0);
