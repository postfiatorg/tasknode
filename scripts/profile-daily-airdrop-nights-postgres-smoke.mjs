// A night that was scored but never paid stays on the owner's profile after the
// next night is scored (#550). Reads through the profile route, as the page does.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { migrateDatabase } from "../server/db/migrate.js";
import { closePool, query } from "../server/db/pool.js";
import { listOrphanedDailyAirdropRuns, listRetryableDailyAirdropIssuances } from "../server/profile-daily-airdrop-issuance.js";
import { handleProfileRoute } from "../server/profile-routes.js";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the daily airdrop nights smoke.");
process.env.TASKNODE_DATABASE_ENABLED ||= "true";
await migrateDatabase();

const suffix = randomUUID().slice(0, 8), owner = `acct_nights_${suffix}`, stranger = `acct_other_${suffix}`, refused = `acct_refused_${suffix}`, spent = `acct_spent_${suffix}`;
const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
const secret = `internal-${suffix}`;

async function night(accountId, ago, { pft = 0, score = 80, mode = "production", status = "completed", eligible = true, raised = "", recipient = secret, payout = null }) {
  const id = `airdrop_${randomUUID()}`, runDate = day(ago), at = `${runDate}T00:30:00Z`;
  await query(
    `INSERT INTO profile_daily_airdrop_runs
       (id, account_id, run_date, run_mode, status, daily_airdrop_pft, retention_value_score, what_raised_today,
        eligibility_status, input_snapshot, output_json, completed_at, updated_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $12)`,
    [id, accountId, runDate, mode, status, pft, score, raised, eligible ? "eligible" : "ineligible", { private: secret, airdrop_recipient: { wallet_address: recipient } }, { private: secret, feedback_review: { status: "completed" } }, at]
  );
  if (payout) await query(
    `INSERT INTO profile_daily_airdrop_issuances
       (id, account_id, run_id, run_date, recipient_wallet, source_wallet, amount_pft, amount_drops, status, attempt_count,
        last_error_message, tx_hash, submitted_at, completed_at, signed_tx_hash)
     VALUES ($1, $2, $3, $4, $5, $5, $6, '0', $7, $8, $5, $9, $10, $11, $12)`,
    [`issue_${randomUUID()}`, accountId, id, runDate, secret, pft, payout.status, payout.attempts || 1, payout.tx || "", payout.tx ? at : null, at, payout.signed || ""]
  );
  return id;
}

async function profile(accountId) {
  let reply;
  const handled = await handleProfileRoute({
    json: (_res, status, body) => { reply = { status, body: JSON.parse(JSON.stringify(body)) }; },
    req: { method: "GET" }, res: {}, session: { accountId }, url: new URL("http://localhost/api/profile/daily-airdrop"),
  });
  assert.equal(handled, true);
  assert.equal(reply.status, 200);
  return reply.body;
}

// The nights the worker would still try to pay, by its own two queries.
async function workerRetries(accountId, catchupDays) {
  const found = [];
  for (let ago = 0; ago <= catchupDays; ago += 1) {
    const runDate = day(ago);
    found.push(...await listRetryableDailyAirdropIssuances({ runDate, limit: 100, maxAttempts: 5 }), ...await listOrphanedDailyAirdropRuns({ runDate, limit: 100 }));
  }
  return found.filter((row) => row.accountId === accountId).map((row) => row.runDate).sort().reverse();
}

const PAID = "AB".repeat(32), nights = [
  [0, { pft: 100, score: 85, payout: { status: "failed_before_submit", attempts: 2 } }],
  [1, { pft: 1200, score: 94, payout: { status: "submitted", tx: PAID } }],
  [2, { pft: 750, score: 90, raised: "Shipped the reader.", payout: { status: "failed_before_submit", attempts: 5 } }],
  [3, { pft: 400, score: 70, payout: { status: "failed_before_submit", attempts: 1 } }],
  [4, { pft: 250, score: 66 }],
  [5, { pft: 0, score: 10 }],
  [6, { pft: 300, score: 60, payout: { status: "submit_unknown" } }],
  [7, { pft: 0, score: 0, eligible: false }],
  // Not shown: a trial run, a failed scoring run and a night older than the window.
  [8, { pft: 5, mode: "dry_run" }],
  [9, { pft: 6, status: "failed" }],
  [40, { pft: 7, score: 1, payout: { status: "submitted", tx: "CD".repeat(32) } }],
];

try {
  process.env.TASKNODE_DAILY_AIRDROP_CATCHUP_DAYS = "0"; // the deployed setting in fly.toml
  process.env.TASKNODE_DAILY_AIRDROP_WORKER_ENABLED = "true";
  for (const [ago, row] of nights) await night(owner, ago, row);
  await night(spent, 0, { pft: 20, payout: { status: "failed_before_submit", attempts: 5 } });
  // Unpaid, recent and with attempts left, but the worker will not pay the first three.
  const held = await night(refused, 0, { pft: 11, payout: { status: "failed_before_submit" } });
  await night(refused, 1, { pft: 12, payout: { status: "failed_before_submit", signed: "12".repeat(32) } });
  await night(refused, 2, { pft: 13, recipient: "" });
  await night(refused, 3, { pft: 14, payout: { status: "failed_before_submit" } });
  await night(stranger, 1, { pft: 999, score: 50, payout: { status: "submitted", tx: "EF".repeat(32) } });

  const mine = await profile(owner), shown = mine.nights || [mine.latest];
  console.log(`the owner has 8 scored nights in 30 days; the profile returns ${shown.length}: ${shown.map((row) => `${row.runDate} ${row.amountPft ?? row.dailyAirdropPft} PFT`).join(", ")}`);
  assert.equal(shown.length, 8, "the profile returns every scored night of the last 30 days");

  assert.deepEqual(mine.nights.map((row) => [row.runDate, row.amountPft, row.workQuality, row.payoutStatus, row.retryStopped]), [
    [day(0), 100, 85, "failed_before_submit", false],
    [day(1), 1200, 94, "submitted", false],
    [day(2), 750, 90, "failed_before_submit", true],
    [day(3), 400, 70, "failed_before_submit", true],
    [day(4), 250, 66, "scored", true],
    [day(5), 0, 10, "none", false],
    [day(6), 300, 60, "submit_unknown", false],
    [day(7), 0, 0, "none", false],
  ]);
  assert.equal(mine.nights[1].txHash, PAID);
  assert.equal(mine.nights[2].whatRaisedToday, "Shipped the reader.");
  for (const [i, row] of mine.nights.entries()) console.log(`  night ${i}: ${row.amountPft} PFT, work quality ${row.workQuality}, ${row.payoutStatus}${row.retryStopped ? ", no automatic retry" : ""}${row.countsInAlignment ? "" : ", not counted in Alignment"}`);
  console.log("paid, unpaid, never sent, unconfirmed and zero nights keep their own status and feedback");

  for (const catchupDays of [0, 7]) {
    process.env.TASKNODE_DAILY_AIRDROP_CATCHUP_DAYS = String(catchupDays);
    const pending = (await profile(owner)).nights.filter((row) => ["scored", "pending", "failed_before_submit"].includes(row.payoutStatus) && !row.retryStopped).map((row) => row.runDate);
    const selected = await workerRetries(owner, catchupDays);
    console.log(`catch-up days ${catchupDays}: page ${pending.join(" ")} | worker ${selected.join(" ")}`);
    assert.deepEqual(pending, selected);
    assert.equal(pending.length, catchupDays ? 3 : 1);
    console.log(`catch-up days ${catchupDays}: the page expects a retry for exactly the ${pending.length} unpaid ${pending.length === 1 ? "night" : "nights"} the worker selects`);
  }

  process.env.TASKNODE_DAILY_AIRDROP_HELD_RUN_IDS = held;
  assert.deepEqual((await profile(refused)).nights.map((row) => [row.amountPft, row.retryStopped]), [[11, true], [12, true], [13, true], [14, false]]);
  assert.deepEqual((await profile(spent)).nights.map((row) => row.retryStopped), [true], "attempts used up on the night itself");
  console.log("a held run, a payment that may have been sent and a night without a wallet expect no retry; the reason is not returned");

  const counted = mine.nights.filter((row) => row.countsInAlignment);
  assert.deepEqual([counted.length, mine.alignment.scoredDays], [7, 7]);
  assert.equal(Math.round(counted.reduce((sum, row) => sum + row.workQuality, 0) / counted.length), mine.alignment.score0To100);
  console.log(`the ${counted.length} nights that count average to the Alignment shown, ${mine.alignment.score0To100}`);

  const theirs = await profile(stranger);
  console.log(`the other member has ${theirs.nights.map((row) => `${row.runDate} ${row.amountPft} PFT`).join(", ")}; rows of 999 PFT in the owner's reply: ${mine.nights.filter((row) => row.amountPft === 999).length}`);
  assert.deepEqual(theirs.nights.map((row) => row.amountPft), [999]);
  assert.equal(JSON.stringify([mine.nights, theirs.nights]).includes(secret), false);
  console.log("each account gets only its own nights, without wallets, model output or error text");
} finally {
  await query("DELETE FROM profile_daily_airdrop_runs WHERE account_id = ANY($1)", [[owner, stranger, refused, spent]]);
  await closePool();
}
