import assert from "node:assert/strict";
import { closePool, query } from "../server/db/pool.js";
import { appendUsageCredit } from "../server/repositories/chat-billing.js";
import { usageSummary } from "../server/repositories/chat-billing-read.js";
import { chargeTaskRequest, taskRequestAllowance, taskRequestPaymentGate } from "../server/task-request-charges.js";

assert.match(new URL(process.env.DATABASE_URL).pathname, /_test$/, "use a disposable test database");
const add = (id, kind = "personal", status = "proposed", age = "0") => query("INSERT INTO task_requests(request_id,account_id,requested_task_kind,status,created_at) VALUES ($1,'heavy',$2,$3,now()-$4::interval)", [id, kind, status, age]);
const spend = [{ provider: "vercel", model: "moonshotai/kimi-k3.1-pro", providerCostUsd: 0.03, inputTokens: 900, outputTokens: 100, totalTokens: 1000 }, { provider: "vercel", model: "deepseek/deepseek-v4.1-flash-1214", providerCostUsd: 0.002, inputTokens: 90, outputTokens: 10, totalTokens: 100 }];
const charge = requestId => chargeTaskRequest({ accountId: "heavy", requestId, completions: spend });
const spent = async () => (await usageSummary({ accountId: "heavy" })).currentSpendUsd;
try {
  for (let i = 1; i <= 24; i += 1) await add(`r${String(i).padStart(2, "0")}`);
  await add("yesterday", "personal", "proposed", "2 days"); await add("assigned", "network");
  assert.equal((await taskRequestAllowance("heavy")).freeLeft, 1, "older and assigned tasks don't count");
  await add("r25");
  assert.equal(await charge("r25"), null, "the 25th request is free");
  assert.equal(await charge("assigned"), null, "a task the network assigned is free");

  // Without a balance the 26th is refused. Repeating request 25 is not a 26th.
  assert.equal((await taskRequestPaymentGate("heavy", "r26")).status, 402);
  assert.equal(await taskRequestPaymentGate("heavy", "r25"), null);
  assert.equal(await taskRequestPaymentGate("someone", "x"), null);

  await appendUsageCredit({ accountId: "heavy", amountUsd: 0.12, source: "ethereum_deposit", uniqueKey: "deposit-1" });
  assert.equal(await taskRequestPaymentGate("heavy", "r26"), null);
  await add("r26");
  assert.equal(Number((await charge("r26")).amount_usd), 0.032, "charged exactly what the provider charged");
  assert.equal(await charge("r26"), null, "never charged twice");
  assert.equal(await spent(), 0.032);
  assert.equal(await chargeTaskRequest({ accountId: "heavy", requestId: "r26", completions: [] }), null);

  // Requests still being generated hold back their share of the balance.
  await add("r27", "personal", "queued"); await add("r28", "personal", "queued");
  assert.equal((await taskRequestPaymentGate("heavy", "r29")).status, 402);
  console.log("task request charges smoke ok");
} finally { await closePool(); }
