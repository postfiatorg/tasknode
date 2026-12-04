# Rehearsing the Hive Chat relay migration

**Release decision, 4 December 2026.** Keep Hive Chat on Primal, nos.lol and Damus. Give the release lead a staging window to prove a Post Fiat relay can keep a public thread readable at the same address after losing its storage. Test the way back before asking anyone to move a real room.

Today Hive marks a signed reply delivered when any one of the three public relays accepts it. If that one drops the reply, the website still has a copy in Postgres. Another Nostr client can be missing part of the conversation. We have no production count of missing replies. The reason to own an address is control: Post Fiat can restore the discussion there and revoke a writer’s access there, regardless of which company hosts it.

## Before moving a room

**Release the web service on its current routes.** The new version can record a receipt for each destination and configure reading separately from publishing. Leaving all four relay settings unset keeps the old addresses. The release lead still has five changes to sign off:

| Default that changes | Acceptance evidence |
| --- | --- |
| A database migration records writer approvals and delivery refusals. | A populated upgrade kept existing messages and receipts. The approval list started empty and refusal counts at zero. An idle upgrade of 100,000 rows took 0.136 seconds. Rehearse the lock time inside the maintenance window. |
| The website and importer check the writer’s account and linked wallet. | An ordinary member posted without approval. Both paths rejected an account blacklist, a linked-wallet blacklist and an identity tied to a former wallet. |
| Delivery retries can end. | A temporary failure kept the signed reply pending. Three consecutive definitive refusals on the original routes stopped retries. Loss of eligibility stopped them immediately. The failed reply was visible only to its sender, and resubmitting it returned 409. |
| A bad saved address is skipped. | Removing a room’s last read or publish address stopped member, board and governance posts before saving them. Other rooms kept working. |
| Startup validates the private publishing connection. | With both private settings absent it selected public delivery. The three original addresses stayed in use, with special approval and copying old history disabled. |

Run the address audit across **all rooms**, including archived ones. Require zero unsafe addresses before releasing even the default configuration. [Database tests](../../scripts/hive-group-smoke.mjs) · [Startup tests](../../scripts/hive-relay-boundaries.test.mjs) · [Audit command](../../ops/hive-relay/RUNBOOK.md)

**Establish the transfer record.** An opening post and its replies are signed Nostr text events (kind 1). Their IDs cannot change. A board profile (kind 0) can be superseded by a valid newer profile from the same author. Freeze the list of published openings, delivered replies and current profiles. Record count and bytes. Ask each current relay for every text event twice. In each pass count events found at zero, one, two and three destinations. Repeat incomplete queries. Responses from two providers establish that a reader can lose either one and still find the reply. A post that never reached Hive or any accessible relay is outside this inventory. [Export query](../../ops/hive-relay/history.sql)

If redundancy alone would meet the owner’s need, repair any missing copies and test requiring two acknowledgements on the existing routes. If the owner needs the Post Fiat address and writer policy, proceed with the trial even if both inventory passes are complete.

## What counts as a passing rehearsal

The relay operator runs the open-source nostr-rs-relay store and its gateway on one 1 GB Fly machine in Ashburn. The gateway is the public entrance. Anyone may read. It checks the signature, thread and author on every write and allows 30 posts per author per rolling minute. A private entrance reserves capacity for Hive. Use a staging domain, fixture accounts, three controlled mirrors and a room matching the measured inventory in count and bytes.

| Proposed service limit | Test and stop condition |
| --- | --- |
| Entire thread verified within 30 minutes of requesting replacement storage | Lose the volume. Restore an off-host backup and check the signed events through the original address with a second client. Record detection, first readable reply and final verification separately. Keep the mirrors if the full-size test exceeds the limit. |
| Writer removed from Hive immediately and from the gateway at the next refresh | Remove the test account/key pair. The next website post must save nothing. Refresh the approved keys and send on a connection opened before removal. The next write must fail. Approve a second member and verify its reply from outside while public connections are occupied. |
| Failed approval renewal closes writes within 25 minutes | Stop the five-minute refresh. Ten minutes after the last success the independent monitor must page the on-call contact. At 25 minutes from creation the old list must authorize no writes. Earlier key expirations take precedence. Confirm that public reads still work. |
| Up to one day of direct posts at risk | Hive saves website posts first. It polls every five seconds for posts written directly to the relay, but can miss one. A failed volume can lose those unimported posts since the last independent backup. Require a successful off-host backup every day and keep 14 days of snapshots. A missed backup blocks the move. |

**Local recovery evidence.** On a local machine limited to one CPU and 1 GB, the replacement volume served its first signed reply in 1.56 seconds. The full 1,024-event inventory verified in 34.95 seconds from a 1.71 MB backup. A previous run verified all 1,024 in 35.49 seconds. The reader checked 64 IDs at a time. Each batch uses two of the gateway’s 60 subscription-control messages per minute, so the reader pauses 2.05 seconds between batches. Its 15 pauses consumed at least 30.75 seconds. Above 56,256 IDs the pauses alone exceed half an hour. In that case, qualify another verification procedure before booking a full-size restore. Remote transfer and Fly provisioning are still unmeasured. [Verifier](../../scripts/hive-relay-session.mjs)

## Change one route at a time

| Phase | Publish to | Read from | Proceed when |
| --- | --- | --- | --- |
| Add owned destination | Owned and old | Old | The owned relay and at least one old relay acknowledge a fresh signed reply. Read it from both. If a required side is down, keep the same reply queued. |
| Move readers | Owned and old | Owned | Announce the new address to outside clients. Hold both publishers for at least 24 hours. Complete a daily backup and restore, verify the inventory and reconcile pending and failed posts. |
| Try owned alone | Owned | Owned | Obtain a receipt for an owned-only post. Read it from the original hostname and complete the return below. |

**To return**, the lead gives every serving instance both read routes before switching every publisher to the old ones. Only when the last publisher moves may the operator freeze owned writes. Flush the store and export its final events. Import any direct replies into their rooms, then export Hive’s database. Each mirror must return every signed ID from **both** exports. If even one refuses, keep both read routes and the volume. The smaller local drill recovered all ten events on each of two simulated destinations, including a direct-only reply. Staging must prove all three. [Routing and rollback commands](../../ops/hive-relay/RUNBOOK.md#switch-routing)

## Authority and cost

The service owner approves up to $1,600 for the inventory and trial. Assign eight active hours each to the lead and operator, plus four shared hours for inventory, membership approval and on-call response. At $75/hour that leaves $100 for expenses. Book two sessions spanning a full 24 hours after readers switch. Stop at the cap or a failed gate.

Compare hosts that pass the same recovery, admission and return tests. Flotilla advertises a custom domain and export/import at $300 a year before labor. Get a quote for retaining original signatures and adapting Hive’s private publisher. For Fly, budget $14 per month for the 1 GB machine, a 10 GB volume, 100 GB outgoing traffic, billable snapshots and off-host backup. Four staff hours per month give a first-year total of $3,768 plus setup. Nine additional staff minutes use up the $11 monthly hosting advantage. Use actual hours and integration quotes on both sides. [Flotilla terms](https://flotilla.social/articles/hosting-with-flotilla) · [Fly prices](https://docs.fly.io/about/pricing)

Ask for a production decision only with a complete staging return, an accepted first-year price and the owner’s signature on the interruption and loss limits. Repeat the gates with actual providers before retiring a production mirror. Private Messages retain their encrypted routes. Public events still use secp256k1 Schnorr signatures. Quantum-resistant chat would need new author keys, reader support and protection against falling back to the old scheme.
