// The profile lists past nights and never calls a payout "Retry pending" after the
// worker has stopped retrying it (#550).
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { dailyAirdropRetryStopped } from "../server/profile-daily-airdrop-issuance-state.js";

const stopped = (runDate, status, attemptCount, env = {}) => dailyAirdropRetryStopped({ runDate, status, attemptCount }, { today: "2026-12-20", env: { TASKNODE_DAILY_AIRDROP_WORKER_ENABLED: "true", ...env } });
assert.equal(stopped("2026-12-20", "failed_before_submit", 4), false, "a retry is still coming");
assert.equal(stopped("2026-12-20", "failed_before_submit", 5), true, "the attempt limit is used up");
assert.equal(stopped("2026-12-18", "scored", 0), false, "two catch-up days by default");
assert.equal(stopped("2026-12-17", "scored", 0), true, "older than the catch-up days");
assert.equal(stopped("2026-12-19", "pending", 0, { TASKNODE_DAILY_AIRDROP_CATCHUP_DAYS: "0" }), true);
assert.equal(stopped("2026-12-20", "pending", 5, { TASKNODE_DAILY_AIRDROP_MAX_ISSUANCE_ATTEMPTS: "8" }), false);
assert.equal(stopped("2026-12-20", "pending", 0, { TASKNODE_DAILY_AIRDROP_AUTO_ISSUE: "false" }), true, "automatic payouts are switched off");
assert.equal(stopped("2026-12-20", "pending", 0, { TASKNODE_DAILY_AIRDROP_WORKER_ENABLED: "false" }), true, "the worker is switched off");
for (const status of ["submitted", "submitting", "submit_unknown", "cancelled", "none"]) assert.equal(stopped("2026-12-01", status, 9), false, `${status} is not a stopped retry`);

const night = (runDate, extra) => ({ runDate, amountPft: 0, workQuality: 80, countsInAlignment: true, payoutStatus: "submitted", retryStopped: false, txHash: "", ...extra });
const paid = night("2026-12-18", { amountPft: 1200, workQuality: 94, txHash: "ABCDEF0123456789" });
const unpaid = night("2026-12-17", { amountPft: 750, workQuality: 90, payoutStatus: "failed_before_submit", retryStopped: true, whatRaisedToday: "Shipped the reader." });
const zero = night("2026-12-16", { workQuality: 0, countsInAlignment: false, payoutStatus: "none" });
const alignment = { score0To100: 92, scoredDays: 2, windowDays: 30 };
const latest = { runDate: "2026-12-18", runMode: "production", dailyAirdropPft: 1200, retentionValueScore: 94, completedAt: "2026-12-18T01:07:00Z", issuance: { status: "submitted", amountPft: 1200, txHash: paid.txHash, submittedAt: "2026-12-18T01:07:50Z" } };

const server = await createServer({ appType: "custom", logLevel: "error", optimizeDeps: { entries: [], noDiscovery: true }, server: { middlewareMode: true } });
try {
  const { TodaysBriefing } = await server.ssrLoadModule("/src/features/profile/ProfileBriefing.jsx");
  const text = (props) => renderToStaticMarkup(React.createElement(TodaysBriefing, props)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  const shown = text({ airdrop: latest, alignment, nights: [paid, unpaid, zero] });
  console.log(shown);
  const linked = renderToStaticMarkup(React.createElement(TodaysBriefing, { airdrop: latest, alignment, nights: [paid, unpaid, zero], pftlExplorerUrl: "https://explorer.example" }));
  const links = linked.split("pf-nights")[1].match(/href="[^"]+"/g);
  assert.deepEqual([links.length, links[0].includes(paid.txHash)], [1, true], "only the paid night links to its transaction");
  console.log(`transaction link in the list: ${links[0]}`);
  assert.match(shown, /Last 30 days · 3 nights · 1 not paid Alignment 92 is the average work quality of the 2 nights that count\. Dates are UTC\./);
  assert.match(shown, /Dec 18 1,200 PFT Paid Work quality 94 \/ 100 Tx ABCDEF01…/, "a UTC date in every time zone");
  assert.match(shown, /Dec 17 750 PFT Not paid, no automatic retry Work quality 90 \/ 100 Feedback What contributed Shipped the reader\./);
  assert.match(shown, /Dec 16 0 PFT No payout Work quality 0 \/ 100, not counted in Alignment/);

  const failing = { ...latest, runDate: "2026-12-17", issuance: { status: "failed_before_submit" } };
  const headline = (props) => text(props).split("Last 30 days")[0];
  assert.match(headline({ airdrop: failing, nights: [unpaid] }), /Not paid, no automatic retry/);
  assert.match(headline({ airdrop: failing, nights: [{ ...unpaid, retryStopped: false }] }), /Retry pending/, "a retry that is still coming keeps its text");
  assert.match(headline({ airdrop: { ...latest, runDate: "2026-12-16", dailyAirdropPft: 0, issuance: null }, nights: [zero] }), /No payout/, "a zero night is not a pending payout");
  assert.match(text({ airdrop: latest, nights: null }), /1,200 ?PFT.*Past nights could not be loaded/, "the latest airdrop still shows");
  assert.doesNotMatch(text({ airdrop: latest }), /Last 30 days|Past nights/, "an older server reply still renders");
} finally {
  await server.close();
}
console.log("daily airdrop nights render smoke ok");
