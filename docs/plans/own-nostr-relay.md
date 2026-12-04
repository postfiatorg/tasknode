# Hive Chat relay ownership decision

**Authorize a staging rehearsal. Keep production on its current routes.** The proposed destination is a Post Fiat relay in Ashburn where anyone can read a public room, only approved authors can post, and Post Fiat can restore the signed history at the same address. These last two guarantees require control of the relay. Buying more copies from independent operators does not buy that control.

Hive Chat currently sends to Primal, nos.lol and Damus. As soon as one acknowledges a post, the web service marks it delivered. If that operator drops its copy, Hive’s feed can still show the signed reply from Postgres while another Nostr client finds nothing. This is a possible failure. The number of affected production replies is unknown.

### What would justify the move?

The release lead starts with a read-only baseline, before seeding or rebroadcasting anything. Freeze the list of delivered public replies. Ask each legacy relay for those signed IDs twice and record the times. Count IDs with zero, one, two or three verified copies on each pass. Keep a separate unknown count for incomplete queries. Zero confirmed missing replies is the retention target; a reply seen at only one destination is vulnerable to that relay’s loss.

| Decision | Criterion | Action |
| --- | --- | --- |
| Is better coverage enough? | The service owner needs copies but can rely on outside operators for admission and recovery. | If each reply has at least two copies, keep the legacy service. Otherwise evaluate requiring two acknowledgements and rebroadcasting missing signed IDs from Postgres. Recheck the same list before paying for new infrastructure. |
| Does Hive need its own recovery and writer policy? | The owner requires a public address where Hive can restore history and revoke write access. This is the stated objective. | Rehearse the owned relay even if the baseline has no gaps. Use the baseline to size the transfer and distinguish pre-existing gaps from migration losses. |
| Can one region be the sole destination? | The owner accepts the interruption and loss budgets below, and the rehearsal passes. | Move to owned-only after production verification. If independent reads must survive a regional outage, keep dual publishing and a legacy read route while planning a second owned region. |

**Time to recover.** Allow 30 minutes from starting replacement volume provisioning through reading the last expected reply and verifying its signature. Record incident detection time separately.

**History at risk.** A post sent through Hive survives relay loss in Postgres. Someone using another Nostr client can publish directly to a relay. Until Hive imports that post, the relay may hold its only copy. With successful daily independent backups, losing the volume could lose up to 24 hours of unimported direct posts. A missed backup extends the exposure and blocks cutover.

### Cost and authority

Allow two calendar days in staging, including a 24-hour observation period. The release lead and relay operator each budget two active hours; the membership approver budgets half an hour. At an illustrative $75/hour that is $337.50 of staff time. The two-day base infrastructure cost is about $0.55 before backup, transfer and the temporary restore machine. The lead records actuals and the service owner signs a separate decision about production.

Run the pinned nostr-rs-relay in a dedicated Fly app. The 1 GB Machine and 10 GB volume cost $8.20 per 30 days in Ashburn. For a monthly planning scenario, add $2 for 100 GB egress, $0.80 for 10 GB billable snapshots, $3 for off-host backup and drills, and two hours at $75. That gives **$164 per month**. Replace the assumptions with a storage quote, observed workload and the team’s on-call rate before approval. [Fly prices](https://fly.io/docs/about/pricing/)

### How a room moves

A room root is the signed opening post that identifies the thread. Copy it and its signed replies without changing any ID. The Hive Board bot’s author profile can be updated: verify either its expected signature or a valid newer profile from the same author. Private Messages keep their encrypted inboxes and existing routes. Public events still use secp256k1 Schnorr signatures. Operating the relay can support later signature-format trials. Quantum resistance would require new author keys, reader verification and downgrade protection. [Messages architecture](../wiki/architecture/nostr.md)

| Phase | Publish to | Read from | When a new API post becomes delivered |
| --- | --- | --- | --- |
| Existing service | Legacy | Legacy | Any legacy relay acknowledges |
| Add owned copy | Owned + legacy | Legacy | Owned and at least one legacy relay acknowledge |
| Move readers | Owned + legacy | Owned | The same two acknowledgements |
| Retire mirrors | Owned | Owned | Owned acknowledges |

Suppose the owned relay answers in 20 ms but no legacy relay answers. During either dual phase the API keeps the same signed post pending. The worker retries it with backoff. Three consecutive permanent refusals from a required side leave a failed post for review. A best-effort mirror would avoid the legacy acknowledgement dependency but could omit exactly the reply a legacy reader needs during the move.

### Tests that release each phase

| Before… | Who checks | Evidence required |
| --- | --- | --- |
| Adding the owned publisher | Relay operator | Validate every stored room URL, including archived rooms. Seed all published roots, delivered replies and current bot profiles. Restore a production-sized backup to a separate volume. Retrieve 100% of the signed inventory within the recovery budget. |
| Moving reads | Release lead | Verify the same fresh member reply through both destinations and both receipts in Postgres. Reconcile failed sends and drain pending ones. Notify independent publishers. A post never observed by Hive on any relay lies outside its export. |
| Trusting the writer policy | Membership approver | Remove one approved account/key pair from the database. Its next API send must insert zero rows. Have the operator run the refresh job and verify refusal on the same open connection. A second approved writer can still post over the server’s reserved private connection when the public connections are occupied. An anonymous reader retrieves that post. |
| Ending dual publishing | Release lead | Hold both publishers for at least 24 hours after moving reads. Complete a daily backup and restore. Read an opening post and a reply in each governance discussion. Verify the full inventory again and record peak readers, volume growth and full-copy time. Test an owned-only post and its receipt. |
| Authorizing production | Service owner | Review the staging results, complete rollback, actual costs, on-call assignment and loss budget. Run the same gates on production before retiring its mirrors. |

### What happens when a member loses access?

The approver records a member’s account ID and signing key together. Task Node checks that approval, the public identity, its linked wallet and active blacklists before saving a send. The gateway, the service that accepts Nostr connections in front of storage, enforces the same policy using a short-lived file of public keys. Both its public and private connections allow at most 30 admitted writes per author in any rolling minute.

Every five minutes the operator’s scheduled job reads the database and replaces that file. For an urgent revocation the operator runs the job immediately. The API sees the database change first. Once the gateway has the new file, the removed key’s next write fails even on a connection opened yesterday. Room openings and closures use the same refresh. Until it runs, a new room can wait and a just-closed room can still accept a direct post.

If refresh fails, the operator gets an alert. An independent monitor pages when the last success is ten minutes old. Twenty-five minutes after issue, the old file can authorize no more writes. An identity that expires earlier loses permission at its own expiry time.

### Returning to legacy with both copies of history

Postgres holds API posts. The owned relay can hold a direct reply that Postgres has never seen. Recover both before narrowing reads.

1. **Give all readers a legacy path.** From owned-only, serve both read routes while keeping owned publishing. Once every serving instance offers both routes, move publishers to legacy. From the initial legacy-read phase, move directly to legacy publishing with both read routes.
2. **Establish the cutoff.** When the last publisher has moved, freeze writes on the owned relay and restart it to flush storage. Export the committed events. Import direct replies into their original rooms.
3. **Prove the handback.** Copy the frozen export and a fresh Postgres export to each legacy relay. Require each destination to serve both lists. Then narrow reads to legacy, verify again and remove the temporary routing settings. A refusing destination keeps both read routes and the owned volume in place.

If Ashburn is unreachable, preserve the volume and queue API posts. Restore the last independent backup privately. Record which interval it does not cover. Declare recovery complete only after accounting for direct posts from that interval. Keep 14 days of volume snapshots alongside the daily independent backup. [Operator commands and sign-off record](../../ops/hive-relay/RUNBOOK.md)

**Evidence in hand.** The local drill restored a 126,976-byte database and served all eight expected events. Two simulated legacy relays each served all ten entries in the later rollback drain, including a direct-only reply. This establishes the procedure on that fixture. The production-sized restore clock and public operators’ acceptance remain open. [Repeatable drill](../../scripts/hive-relay-drill.mjs)
