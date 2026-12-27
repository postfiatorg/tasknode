import assert from "node:assert/strict";
import { closePool, query } from "../server/db/pool.js";
import { activeSpamFlag, clearSpamFlag, runSpamChecks, reinstate, reviewerQueue, setReviewers, spamRequestLimit, spamStatus, spamVerdict, submitAppeal } from "../server/airdrop-spam.js";
import { spamSignals, titlePattern } from "../server/airdrop-spam-signals.js";
import { listDailyAirdropCandidateAccounts } from "../server/repositories/profile-daily-airdrop.js";

assert.match(new URL(process.env.DATABASE_URL).pathname, /_test$/, "use a disposable test database");
const quiet = { warn() {} };
const say = (verdict, confidence = 95) => ({ verdict, confidence, reason: "Seventy tasks share one title pattern.", model: "fixture", digest: "d" });
const seed = async (account, n) => {
  for (let i = 0; i < n; i += 1) {
    const id = `${account}-${i}`;
    await query("INSERT INTO task_projections(task_id,account_id,status,title,task_kind,reward_actual_pft,last_event_at,event_count,last_event_tx_hash,last_event_cid) VALUES ($1,$2,'rewarded',$3,'personal',5,now(),1,'tx','cid')", [id, account, `Build PR${i} Offline Checker`]);
    await query("INSERT INTO task_events(id,source_tx_hash,source_cid,task_id,account_id,event_type,payload_json,created_at,occurred_at) VALUES ($1,$1,$1,$2,$3,'pf.task.submission.v1',$4,now()-$5::int*interval '1 minute',now())",
      [`e-${id}`, id, account, { evidence: { evidence_items: [{ value: "fixture output" }] } }, i * 5]);
  }
};
try {
  assert.equal(titlePattern("Build PR404 Offline QA CLI"), titlePattern("Build PR7 Offline Other Tool"));
  const signals = spamSignals([0, 5, 10].map(m => ({ at: new Date(1e12 + m * 60000), title: `Build PR${m} Offline Tool`, review: m === 0, commit: false, kind: "personal" })));
  assert.equal(signals.median_minutes_between, 5);
  assert.equal(signals.most_common_title_share_pct, 100);
  assert.equal(signals.tasks_linking_a_review_or_comment_pct, 33);

  // Both runs must agree, with confidence.
  const seq = list => async () => list.shift();
  assert.equal((await spamVerdict({}, {}, seq([say("spam"), say("spam")]))).flagged, true);
  assert.equal((await spamVerdict({}, {}, seq([say("spam"), say("unsure")]))).flagged, false);
  assert.equal((await spamVerdict({}, {}, seq([say("spam", 60)]))).flagged, false);
  assert.equal((await spamVerdict({}, {}, seq([say("not_spam")]))).flagged, false);

  await seed("busy", 70); await seed("small", 10); await seed("broken", 65);
  for (const [i, account] of ["busy", "small"].entries()) await query("INSERT INTO pftl_sync_wallets(wallet_address,account_id,role,status) VALUES ($1,$2,'user','active')", [`rFixture${i}`, account]);
  const candidates = async () => (await listDailyAirdropCandidateAccounts({ limit: 50 })).map(row => row.accountId).sort();
  assert.deepEqual(await candidates(), ["busy", "small"]);

  // A failing model call flags nobody and stops nobody else.
  const ask = async ({ input }) => { if (input.signals.submissions_7d === 65) throw new Error("provider down"); return say("spam"); };
  const run = await runSpamChecks({ logger: quiet, ask });
  assert.deepEqual(run.flagged, ["busy"]);
  assert.equal(await activeSpamFlag("broken"), null);
  assert.deepEqual(await candidates(), ["small"], "a flagged account gets no airdrop");
  await runSpamChecks({ logger: quiet, ask: async ({ input }) => { assert.equal(input.signals.submissions_7d, 65, "a checked account waits a day"); throw new Error("down"); } });

  // Appeal: once, then rejected with a wait, then accepted.
  await assert.rejects(submitAppeal("busy", "short"), { status: 400 });
  await assert.rejects(submitAppeal("small", "I was never flagged for anything here."), { status: 409 });
  await submitAppeal("busy", "These tools were requested by the maintainers.");
  await assert.rejects(submitAppeal("busy", "Sending a second appeal while the first waits."), { status: 409 });
  const decide = verdict => async ({ input }) => { if (!("appeal" in input)) throw new Error("not an appeal"); return { verdict, reason: "Explained here.", confidence: 0 }; };
  await runSpamChecks({ logger: quiet, ask: decide("rejected") });
  const rejected = await spamStatus("busy");
  assert.equal(rejected.appeal_verdict, "rejected"); assert.equal(rejected.can_appeal, false);
  await query("UPDATE airdrop_spam_reviews SET appeal_decided_at=now()-interval '8 days' WHERE account_id='busy'");
  await submitAppeal("busy", "Here is the merged work that used these tools.");
  await runSpamChecks({ logger: quiet, ask: decide("accepted") });
  assert.equal(await activeSpamFlag("busy"), null);
  assert.equal((await spamStatus("busy")).status, "clear");
  assert.deepEqual(await candidates(), ["busy", "small"]);
  await query("UPDATE airdrop_spam_reviews SET checked_at=now()-interval '2 days'");
  await runSpamChecks({ logger: quiet, ask });
  assert.equal(await activeSpamFlag("busy"), null, "an accepted appeal protects the account for 14 days");

  // A flag ends when the volume does, and an operator can clear one.
  await query("INSERT INTO airdrop_spam_reviews(account_id,verdict,status) VALUES ('small','spam','flagged'),('broken','spam','flagged')");
  await runSpamChecks({ logger: quiet, ask: async () => { throw new Error("down"); } });
  assert.equal(await activeSpamFlag("small"), null);
  assert.ok(await activeSpamFlag("broken"));

  // A flagged account may ask for five tasks a day. Repeating one request is not a sixth.
  for (let i = 0; i < 5; i += 1) await query("INSERT INTO task_requests(request_id,account_id) VALUES ($1,'broken')", [`req-${i}`]);
  assert.equal((await spamRequestLimit("broken", "req-9")).status, 429);
  assert.equal(await spamRequestLimit("broken", "req-4"), null);
  assert.equal(await spamRequestLimit("busy", "req-9"), null);

  // One reviewer reinstates, never themselves.
  for (const id of ["reviewer", "broken"]) await query("INSERT INTO app_accounts(account_id,account_json) VALUES ($1,'{}')", [id]);
  assert.equal((await setReviewers("add", ["reviewer"])).length, 1);
  const [waiting] = await reviewerQueue();
  assert.equal(waiting.account_id, "broken");
  await assert.rejects(reinstate("broken", waiting.id), { status: 409 });
  await reinstate("reviewer", waiting.id);
  assert.equal(await activeSpamFlag("broken"), null);
  assert.equal((await spamStatus("broken")).cleared_by, "reviewer");
  assert.equal((await reviewerQueue()).length, 0);
  await query("INSERT INTO airdrop_spam_reviews(account_id,verdict,status) VALUES ('broken','spam','flagged')");
  assert.equal(await clearSpamFlag("broken", "operator"), true);
  console.log("airdrop spam smoke ok");
} finally { await closePool(); }
