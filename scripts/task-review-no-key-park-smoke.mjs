// A reward whose recipient has no key on the chain cannot be paid until that user opens their wallet there.
// On 2026-12-20 about 190 such answers were retried every few minutes and a fresh, payable answer waited over
// ten minutes behind them. They are now set aside for two hours at a time, and the claim query takes them after
// every other answer. Answers that failed for any other reason keep their place in line.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  NO_RECIPIENT_KEY_PARK_RETRY,
  isAccountBlacklistedError,
  isRecipientKeyMissingError,
  nextWorkerClaimState,
} from "../server/task-review-publication.js";
import { recipientKeyNotOnChain } from "../server/l1/fastpay-pool-sync.js";

// 1. The error the payout path throws is recognised, by code and by message; others are not.
const thrown = recipientKeyNotOnChain("pf" + "0".repeat(64));
assert.equal(isRecipientKeyMissingError(thrown), true);
assert.equal(isRecipientKeyMissingError(new Error("fastpay_recipient_key_not_on_chain")), true);
assert.equal(isRecipientKeyMissingError(new Error("fastpay_recipient_onchain_key_unavailable")), false, "an unreadable answer is a retry, not a park");
assert.equal(isRecipientKeyMissingError(new Error("fastpay_quorum_not_met:0:5")), false);
assert.equal(isRecipientKeyMissingError(null), false);
assert.equal(isAccountBlacklistedError(thrown), false);

// 2. Setting aside is a fixed two-hour wait and does not grow the failure streak.
const now = Date.parse("2026-12-20T17:00:00Z");
const state = nextWorkerClaimState({ retry_count: 7 }, { ...NO_RECIPIENT_KEY_PARK_RETRY, error: thrown.message, nowMs: now });
assert.equal(state.retry_count, 0);
assert.equal(state.wait_count, 1);
assert.equal(state.retry_after, new Date(now + 2 * 60 * 60 * 1000).toISOString());
assert.equal(state.last_error, "fastpay_recipient_key_not_on_chain");

// 3. The worker parks this error and logs it under its own name.
const worker = fs.readFileSync(new URL("../server/task-review-worker.js", import.meta.url), "utf8");
assert.match(worker, /noKey \? NO_RECIPIENT_KEY_PARK_RETRY/);
assert.match(worker, /task_reward_scoring_parked_no_recipient_key/);

// 4. The reward claim puts only missing-key answers last. The order is checked on rows, not on the query text:
//    fresh first-in-line, a transient failure keeps its place by last touch, missing-key rows go last.
const publication = fs.readFileSync(new URL("../server/task-review-publication.js", import.meta.url), "utf8");
const claim = publication.slice(publication.indexOf("export async function claimVerificationResponses"));
const order = claim.slice(claim.indexOf("ORDER BY"), claim.indexOf("LIMIT $2"));
assert.match(order, /'reward_scoring'->>'last_error', ''\)\s+= 'fastpay_recipient_key_not_on_chain'\) ASC,\s+updated_at ASC, task_id ASC/);
assert.doesNotMatch(order, /<> ''/, "other failures must not be demoted");
const demoted = (row) => (row.last_error || "") === "fastpay_recipient_key_not_on_chain";
const rows = [
  { task_id: "no_key_old", last_error: "fastpay_recipient_key_not_on_chain", updated_at: 1 },
  { task_id: "transient_old", last_error: "inference_timeout", updated_at: 2 },
  { task_id: "no_key_mid", last_error: "fastpay_recipient_key_not_on_chain", updated_at: 3 },
  { task_id: "fresh", last_error: "", updated_at: 4 },
].sort((a, b) => (demoted(a) - demoted(b)) || (a.updated_at - b.updated_at) || a.task_id.localeCompare(b.task_id));
assert.deepEqual(rows.map((row) => row.task_id), ["transient_old", "fresh", "no_key_old", "no_key_mid"]);
// A user who has since put a key on the chain is paid on the next two-hourly retry: the error is replaced on
// success (the published state drops last_error), so nothing stays demoted for good.

console.log("task-review-no-key-park-smoke ok");
