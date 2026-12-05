# Hive message delivery and automated replies

At revision `344abc6`, a sender can see a message that nobody else in Hive can read yet.

A message is a member-signed Nostr kind-1 event, the network’s text-message format. A relay stores and serves events. During a migration, Hive may publish to a new relay while readers still use the old one. Relay acceptance, visibility to another reader, and an automated reply are separate steps.

## Operator checks

1. **Check relay readability.**

   ```sh
   node scripts/hive-relay-ops.mjs health
   ```

   A readable relay returns the end-of-stored-events frame for the probe’s subscription. This checks readability, not message delivery. A health response or relay echo does not prove that another Hive reader can see the message.

   Evidence: `server/hive-group-relay.js:92-108`.

2. **Check delivery as a second reader.** Look for the same event through `GET /api/hive/group`, signed in as someone other than the sender. If it is missing, inspect its row in PostgreSQL table `hive_group_messages`, specifically:
   - `delivery_state`
   - `sequence`
   - `publish_attempts`
   - `next_publish_at`

   Use Rules 4 and 5 to interpret a pending row’s retry timing. The sender’s view is not sufficient evidence of delivery; Rule 3 explains why.

3. **Check an automated reply separately.** For a missing board reply, check the selected incoming message against Rule 6 and check the model provider’s credit balance. A failed participation call logs only `participation_failed`, including when exhausted credit produces HTTP 402.

   Evidence: `server/hive-group-worker.js:237`.

## Delivery rules

### 1. Read and publish lists are independent

The **read list** identifies the relays used for reads. The **publish list** identifies the write targets. Both default to the channel’s stored relay list.

An explicit publish list changes only the write targets. An invalid explicit list raises an error.

`server/hive-relay-config.js:10-29`, `server/hive-relay-config.js:54-60`.

### 2. Every required acceptance set must succeed

An acknowledgement counts only when it is an OK frame naming this event ID and carrying boolean `true`.

The publish targets form these **required acceptance sets**:

- **Readable publish targets:** targets also present in the read list. At least one must accept. An empty intersection makes delivery impossible on this attempt.
- **Other publish targets:** targets outside the read list. If this set is nonempty, at least one must accept.

The returned relay is a readable publish target. Acceptance by only an unreadable publish target is not enough.

`server/hive-group-relay.js:65-89`.

### 3. Delivery controls visibility to other readers

PostgreSQL assigns a **sequence** on first delivery. Repeated delivery returns the existing row rather than creating another delivered message.

Other readers see delivered messages. A signed-in sender can also see their own pending and failed rows, so seeing a message in the sender’s view does not establish delivery.

`server/hive-group-worker.js:36-43`, `server/repositories/hive-group.js:184-196`, sender visibility of failed rows is checked at `scripts/hive-group-smoke.mjs:439`.

### 4. Route classification selects the retry policy

Hive’s own relay can require approval before a member may publish. For this contract, an **owned route** means an **approval-requiring route**, selected as follows:

- If Hive’s own relay address is configured, including it in the publish list selects the approval-requiring policy in Rule 5.
- Otherwise, an explicit publish list containing a nondefault relay selects that policy.

All remaining routes are **other routes**. They retry unsuccessful publishes every 15 seconds. Permanent refusals on these routes leave the row pending, keep the permanent-failure streak at zero, and do not trigger the sixth-refusal failure limit.

Route selection evidence: `server/hive-relay-config.js:68-71`. Retry evidence: `server/hive-group-worker.js:43-53`.

### 5. Approval-requiring routes back off and limit consecutive permanent failures

This rule applies only to the approval-requiring routes selected by Rule 4.

The publisher flags a failure as permanent if every target in at least one nonempty required set returns a definitive rejection. A timeout or an unavailable relay does not count as a definitive rejection. The **permanent-failure streak** counts consecutive permanent publish failures. The sixth consecutive permanent failure marks the row failed.

A temporary failure resets that streak to zero. It does not reset the total `publish_attempts`.

For a row that remains pending, the retry delay is:

```text
15 * 2^min(publish_attempts, 8) seconds
```

Here, `publish_attempts` is the total count **before the current failure updates the row**, not the permanent-failure streak.

From a fresh row, five consecutive permanent failures therefore schedule waits of 15, 30, 60, 120, and 240 seconds. The sixth marks the row failed, which removes it from the pending retry queue.

The maximum delay is `15 * 256` seconds: **3,840 seconds, or 64 minutes**. For a fresh row kept on the same owned route, this cap is reached only when temporary errors reset the refusal streak while `publish_attempts` continues growing. An uninterrupted run of permanent failures reaches the failure limit before it can reach the delay cap.

`server/hive-group-relay.js:80-87`, `server/hive-group-worker.js:43-53`.

### 6. The model selects an incoming message for a reply or escalation

The model selects an incoming message from the batch to reply to or escalate to the board manager, who handles task decisions.

That selected incoming message’s text must include `@hive-board` and omit `@governance`; both checks ignore case. These checks concern the incoming message, not the generated reply.

If the model call fails, the worker releases its claim on the batch. A delivered incoming message does not by itself establish that a bot has answered it.

`server/hive-group-worker.js:69-102`.

## Worked example at `344abc6`

Assume Hive’s configured relay is B. Compare two fresh pending rows, each starting with `publish_attempts = 0` and a permanent-failure streak of zero:

| Row | Read list | Publish list | Rule 4 policy |
|---|---|---|---|
| Approval-requiring | A | A, B | Owned: Rule 5 |
| Other | A | A | Fixed 15-second retries |

For successful delivery, the approval-requiring row needs acceptance from both A and B. Its returned relay is A, whichever acknowledges first. The other row needs acceptance only from A.

If A refuses on all six attempts, the first row waits 15, 30, 60, 120 and 240 seconds and then fails. The second stays pending after all six, with a zero refusal streak and another 15-second wait.

If attempt six on the owned route times out instead, its refusal streak resets. On a permanent refusal at attempt nine, after two more refusals, the streak is only three but the pre-update attempt count is eight. The message stays pending for 3,840 seconds.

## Run the local relay fixtures

From the repository root:

```sh
node scripts/hive-relays.test.mjs && node scripts/hive-relay-boundaries.test.mjs
```

For the worker cases, run `node scripts/hive-group-smoke.mjs` with its disposable PostgreSQL fixture named `tasknode_hive_20260906`.

### Fixture coverage and gaps

**Covered:**

- Relay-list handling, acceptance requirements, and the readability probe: `scripts/hive-relays.test.mjs:13-23`, `scripts/hive-relays.test.mjs:41-56`, `scripts/hive-relays.test.mjs:59-63`.
- Acceptance boundaries: `scripts/hive-relay-boundaries.test.mjs:27-40`.
- The separate group smoke fixture checks visibility and retained relay URL at `scripts/hive-group-smoke.mjs:146-155` and `scripts/hive-group-smoke.mjs:259-261`; sender visibility of failed rows at `scripts/hive-group-smoke.mjs:439`; and retries, sixth-refusal failure, and backoff at `scripts/hive-group-smoke.mjs:408-436` and `scripts/hive-group-smoke.mjs:449-457`. Its model decision and reply are stubbed at `scripts/hive-group-smoke.mjs:164-173`.

**Gaps:** No test covers retaining the sequence on repeat delivery, resetting the consecutive-failure streak after a temporary failure, mention suppression, claim release after model failure, or exhausted credit in the board worker.

## Related Hive workers

Once the event is visible, follow the worker responsible for the missing output.

- **Secretary summaries:** Match the advertised content digest to the secretary job and report for issue #377 (`server/hive-secretary-worker.js:208-229`). Issue #320 concerns an invalid token count during report generation.
- **Context entries:** Use `GET /api/hive/context` to inspect which context entries the reader actually receives; this is the concern of issue #376.
- **Governance turns:** For a missing governance answer, check whether the recorded turn reached chat (`server/hive-governance-turns.js:571`).
