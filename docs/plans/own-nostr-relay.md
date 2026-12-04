# Give Hive Chat a recoverable public relay

Today Hive can show a member that their post was delivered even when an independent Nostr reader can no longer find it. The web feed keeps a signed copy in Postgres, but the public copy may have lived on just one relay, whose operator decides how long to keep it.

**Decision.** Move public Hive Chat to one Post Fiat relay in Ashburn. Keep the original room roots, author keys and signed event IDs. Approve sole-relay operation only after the release owner sees a staging restore within 30 minutes and a full day of successful dual writes. Once the external mirrors stop receiving writes, a regional outage will queue new posts until the owned relay returns. Keep dual writes if that interruption is unacceptable.

## What ownership buys

The owned relay can restore signed history and restrict writers without holding anyone’s signing key. Keeping an external mirror permanently would preserve another read path, but every new post would still go to another operator under that operator’s retention policy. A second owned region would need independent storage and a tested replication and failover path. This release provisions one volume.

The fixed infrastructure estimate is **$8.20/month** before egress, chargeable snapshots, off-host backups and drill resources. Fly lists $6.70/month for the always-on 1 GB shared Machine in Ashburn and $1.50/month for a 10 GB volume. [Fly resource pricing](https://fly.io/docs/about/pricing/)

The transfer covers only public room events. Private Messages keep their NIP-17 inboxes and existing relays. Readers can verify the same BIP-340 signatures before and after the move. Enforcing a future post-quantum signature would require new keys and downgrade checks in both relays and readers. [Messages architecture](../wiki/architecture/nostr.md)

## What “delivered” means at each step

**OLD** is each room’s recorded relay list. The default is Primal, nos.lol and Damus. **OWN** is the permanent hostname of the new relay. Check the recorded lists before setting global overrides. A newly signed post points to the first read URL. Older signed hints and every room root keep their original values.

| Publish to | Read from | When a new send becomes delivered |
| --- | --- | --- |
| OLD | OLD | Any readable legacy relay acknowledges. |
| OWN and OLD | OLD | OWN and at least one legacy relay acknowledge. |
| OWN and OLD | OWN | The same two acknowledgements. Clients on either release can read the post. |
| OWN | OWN | OWN acknowledges. |

The API stores the signed post before sending it. Suppose OWN answers in 20 ms while all three legacy writes time out. During dual write, the sender still sees **pending**. The worker retries the same ID. When both sides acknowledge in a successful attempt, the sender gets a delivery sequence. A member can also bypass the API and post from a Nostr client. On OLD/OLD or OWN/OWN, the worker can mark that signed reply delivered because it just read it there. During dual write, the worker queues the reply until it can also publish it to the other side. A crash or a repeated API call can send the same ID twice. The immutable ID preserves one feed entry. [Delivery implementation](../../server/hive-group-worker.js)

## Who may write

The operator approves a specific account **and** signing key. Every five minutes a read-only Postgres query intersects those approvals with current public, discoverable identities and linked wallets, excludes active blacklists, and checks the separate Hive Board key against the stored room. The result is a file of grants that expire within ten minutes. The gateway checks it on every EVENT, including on existing connections. With a healthy job, removing an approval takes effect within one refresh interval, normally five minutes. Once the new file replaces the old one, the member’s very next write is refused, even on an open socket. If renewal stops, the last grant expires within ten minutes of issue. The public directory cannot grant access. [Roster query](../../ops/hive-relay/roster.sql)

Members may sign kind 1 posts under known room roots. The board can also publish its root and replaceable kind 0 profile. The gateway verifies signatures, refuses expiration tags and budgets 30 writes per author per rolling minute. The underlying storage process listens only on loopback. An operator can seed a former member’s exact signed post there without giving that member public write access.

Reading requires no account. Each address may open up to 16 gateway sockets, each using at most one of 32 SQLite readers. One address alone cannot reserve the whole pool. Several busy addresses can still exhaust it, so measure peak reads during the hold. Only the private listener exposes storage metrics. [Gateway](../../ops/hive-relay/gateway.mjs)

## Release gates

Use the [operator runbook](../../ops/hive-relay/RUNBOOK.md) for the commands. Each routing change belongs in the environment’s canonical release config and rolls all ten Task Node process groups. The release owner records the operator and the evidence before advancing.

1. **Before changing any route**, inventory room roots and copy all published roots, delivered public posts and the newest published board profile per author. Verify the signed IDs through the public gateway. Check removal on an existing connection. Take a backup and restore it to a separate private volume. Outstanding historical expiration tags need an operator decision. Already-expired posts are excluded from export.
2. **Before moving reads**, produce a fresh member post with receipts on both sides, drain the pending queue, then copy and verify a fresh Postgres manifest on OWN. Notify independent publishers. A post held exclusively on an external relay and never imported into Hive is outside that manifest.
3. **Before ending dual writes**, hold for at least 24 hours including a daily backup and restore. Check the API’s room IDs and read URLs, then fetch the events from OWN. Have a second browser observe a new signed post in the same room. Check each governance root and reply. After the final switch, confirm a fresh owned-only receipt and read-back.

### If the owned relay must be rolled back

Two sources can contain posts the other has missed. Postgres holds the API outbox. The owned volume can hold a member’s direct Nostr reply that the polling worker has yet to import. Keep the volume and its hostname throughout recovery.

| Order | Change | Evidence needed for the next step |
| --- | --- | --- |
| 1. Broaden reads | Add the other side to the read list. Continue requiring a write on the side that was readable before the roll. | Every serving release reads both OWN and OLD. |
| 2. Move publishers | Send new posts exclusively to OLD while readers still follow both. | No serving release requires an owned ACK. |
| 3. Establish a cutoff | Fence writes on OWN, restart the fenced Machine, then export its committed events. Import the signed posts into Postgres against their original roots. | The volume export is complete, including direct posts. Keep the outbox for sends that were pending at the cutoff. |
| 4. Remove OWN from reads | Copy the volume export and a fresh Postgres manifest to each legacy relay. Verify both manifests at each destination before narrowing reads. Repeat the final snapshot and verification after the roll. | Every legacy destination serves the same signed history. A missing volume, a refused event or an unreachable destination keeps both read routes in place until reconciled. |

## Recovery evidence and limits

In the local container drill, an approved writer lost access on the same socket. Re-seeding seven signed events left former authors denied. A 126,976-byte SQLite online backup restored to a second volume, passed integrity checking and served eight manifest entries. Two local runs took 18 and 97 seconds. Between capture and backup, the board published a new profile. The verifier accepted that newer signature for the same author, as Nostr replaces kind 0 profiles. Roots and posts required exact IDs. Two independent legacy fixtures each served all ten owned events after rollback, including a direct post missing from both before the drain. [Reproducible drill](../../scripts/hive-relay-drill.mjs)

The 30-minute target applies to restoring a snapshot and checking its signed contents. Rebuilding from individual posts has a different budget. At 150 ms between writes, 12,000 missing posts alone consume 30 minutes. The production count and seeded database size have yet to be measured. Record both in staging, together with daily growth and peak readers. Allow space for an online backup on the volume. Page on a failed backup or roster refresh, two failed minute probes or a pending post older than five minutes. Retain 14 days of Fly snapshots and store a daily SQLite backup independently.

**Routine recovery has a smaller scope.** Each worker pass checks the newest posts separately, so repeatedly refused old posts cannot make a new reply wait behind the whole archive. Room roots and the current profile have their own repair attempts. The older-post cursor moves through indexed pages even when previous authors have lost write access. Automatic repair includes rooms closed within seven days. Private seed and full signed-ID verification cover archived rooms and historical policy rejections. Enumerating rooms and scanning the polling time window still consume database time.

While an API or governance send awaits its ACK, a 15-second reservation usually keeps the worker from sending it again. If a process dies during that interval, the original signed event remains available for retry. Re-import leaves its first sequence and source intact. Fly grants the relay 30 seconds to shut down. The restore drill checks SQLite integrity before treating a recovered volume as readable. [Worker](../../server/hive-group-worker.js) · [History export](../../ops/hive-relay/history.sql)

**Sign-off remains with the release owner.** The local drill proves transfer of a known fixture. Advance to owned-only writes when the staging record shows the full room count and byte size, signed-ID verification, a timed restore within budget, member removal on an open socket, and a new post visible to a second reader after the 24-hour hold. Until those entries exist, the measured evidence supports continued rehearsal.
