# When a Hive message counts as delivered

Hive marks a member's message delivered after a relay that readers use has accepted the signed event. If the channel also publishes to relays outside its read list, one of those must accept it too. The database then assigns the event a delivery sequence. Follow the event ID across these steps to find out why a sender can see a message that another member cannot. Code revision: `344abc6`.

## Delivery rules

1. **Choose where to send and where to read.** The channel has separate publish and read lists. Setting only the publish override leaves readers on the stored list. A malformed explicit override raises an error. Code: `server/hive-relay-config.js:10-29` and `:54-60`. Test: `scripts/hive-relays.test.mjs:13-22`.

2. **Match the acknowledgement to the event.** A relay's OK frame counts as acceptance only when it names the outgoing event ID and carries the boolean true. Code: `server/hive-group-relay.js:65-76`. Acceptance and rejection fixture: `scripts/hive-relays.test.mjs:41-56`.

3. **Wait for each required set.** Consider a channel that sends to A and B, but reads only from A. If A accepts and B refuses, publication fails. If B accepts and A times out, it also fails. If both accept, publication returns A regardless of arrival order. With no publish-only relay, one readable acceptance is sufficient. Code: `server/hive-group-relay.js:78-89`. Both orders: `scripts/hive-relay-boundaries.test.mjs:27-40`. Single-set case: `scripts/hive-relays.test.mjs:41-56`.

4. **Expose delivered messages to other readers.** On success the worker records delivery. A pending or failed row gets a sequence from PostgreSQL. A repeat update on an already delivered row returns the existing row. The message-list query also lets a signed-in sender see their own undelivered rows. Code: `server/hive-group-worker.js:36-43`, `server/repositories/hive-group.js:184-196`. Pending message absent from a second member's view: `scripts/hive-group-smoke.mjs:146-155`. No test cited for sequence preservation on duplicate acknowledgement.

5. **Distinguish refusal from interruption.** On an approval-requiring route the relay admits approved writers. Task Node uses its longer refusal policy when the publish list includes the configured owned relay, or, without an explicit owned relay, a custom publish list includes a nondefault relay. On those routes six consecutive permanent refusals mark the pending message failed. A temporary failure resets that count. On other routes the row stays pending and retries in 15 seconds. Code: `server/hive-relay-config.js:68-71`, `server/hive-group-relay.js:80-87`, `server/hive-group-worker.js:43-53`. Retry and sixth-refusal fixtures: `scripts/hive-group-smoke.mjs:408-436`.

6. **Decide whether the board bot should answer.** After classification, the selected message must mention `@hive-board` and omit `@governance`, ignoring case. Otherwise the worker suppresses both the reply and the handoff to the board. If the model call fails, the worker releases the claim on that batch so another attempt can process it. See `server/hive-group-worker.js:79-102`. The fixture supplies its own decision and reply at `scripts/hive-group-smoke.mjs:158-196`. No test cited for credit exhaustion in this worker.

## Service level

For public chat, check **read**, **delivery** and **reply** separately.

| Check | Passing observation | If it stops there |
| --- | --- | --- |
| Read | The health probe receives end-of-stored-events for its own subscription. | A WebSocket upgrade can succeed while reads hang. Code: `server/hive-group-relay.js:92-107`. Test: `scripts/hive-relays.test.mjs:59-63`. |
| Delivery | A message has a delivery sequence and another member can read its event ID. | Inspect its delivery state, attempt count and next publish time. Approval-requiring routes also store a result for each relay (`server/hive-group-worker.js:20-53`). Use rule 3 when only one relay acknowledges. |
| Board reply | The bot records the requested answer to an eligible message. | First check the mention rule. If the member's message was delivered but the model provider ran out of credit, the delivery receipt still stands. Diagnose the model call under rule 6. |
