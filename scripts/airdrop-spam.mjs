// Airdrop spam check, operator CLI.
//   node scripts/airdrop-spam.mjs list
//   node scripts/airdrop-spam.mjs check <accountId>     asks the model, changes nothing
//   node scripts/airdrop-spam.mjs clear <accountId>     lifts a flag for 14 days
//   node scripts/airdrop-spam.mjs reviewers [add|remove <accountId> ...]   who can reinstate from the leaderboard
if (process.env.DATABASE_URL && !process.env.TASKNODE_DATABASE_ENABLED) process.env.TASKNODE_DATABASE_ENABLED = "true";
const { closePool, query } = await import("../server/db/pool.js");
const { clearSpamFlag, setReviewers, spamPacket, spamVerdict } = await import("../server/airdrop-spam.js");
const [, , command, account] = process.argv;
try {
  if (command === "list") console.table((await query("SELECT account_id,created_at,confidence,appeal_verdict,reason FROM airdrop_spam_reviews WHERE status='flagged' ORDER BY created_at")).rows);
  else if (command === "check" && account) {
    const packet = await spamPacket(account);
    console.log(JSON.stringify({ signals: packet.signals, ...(await spamVerdict(packet)) }, null, 2));
  } else if (command === "clear" && account) console.log((await clearSpamFlag(account, "operator")) ? "cleared" : "no active flag");
  else if (command === "reviewers") console.table(await setReviewers(account, process.argv.slice(4)));
  else throw new Error("usage: airdrop-spam.mjs list | check <accountId> | clear <accountId> | reviewers [add|remove <accountId> ...]");
} finally { await closePool(); }
