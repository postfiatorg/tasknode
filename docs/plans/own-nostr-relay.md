# Move public Hive Chat to a Post Fiat relay

Today Hive can tell a member “delivered” after an outside relay accepts the only relay copy. That operator chooses how long to keep it. Post Fiat should run the relay that acknowledges delivery to the sender. The migration keeps the existing rooms, authors, signatures and event IDs.

Use one always-on shared-CPU Fly Machine, a 10 GB SQLite volume and the upstream nostr-rs-relay image. A separate app keeps relay upgrades and disk recovery independent of the Task Node web and worker releases. Postgres continues to queue messages and serve the feed.

**Why end dual writes?** Suppose Post Fiat's relay refuses a new member because its roster is stale. During dual write, Damus can accept the post, the API reports delivery, and Post Fiat's relay readers miss it. With only the owned destination, that post stays pending until our relay accepts the same signed ID. That gives admission and delivery the same meaning. The cost is that an owned-relay outage now queues every send. The release owner keeps dual writes if staging cannot restore all signed IDs and resume reads within the proposed 30-minute recovery budget.

**Acceptance** requires three pieces of evidence from the release operator: a complete signed-ID scan on the owned relay, the same scan on a restored volume, and a new member post acknowledged solely by the owned relay. This pull request changes no live destinations.

## What runs today

At base commit `638d425`, the server copies **Primal** (`wss://relay.primal.net`), **nos.lol** (`wss://nos.lol`) and **Damus** (`wss://relay.damus.io`) into new Hive channel rows, in that order. Each plays the same read and write role. Previously created rooms, including governance rooms, use their stored list. Inspect that list before assuming the defaults apply to an installation. The checked-in Fly config enables Hive and Messages. The bot uses `TASKNODE_HIVE_NOSTR_SECRET_KEY`; its public handle uses `TASKNODE_NOSTR_NIP05_DOMAIN`. There was no Hive relay-list environment variable.

| Event | Publisher and destination | Reader and failure behavior |
| --- | --- | --- |
| Kind 1 signed room root and kind 0 bot profile | Worker publishes both when opening a room. Kind 0 is replaceable per author. | One positive ACK for each makes a room ready. They can come from different relays. Losing the only copy breaks external discovery or profile lookup. Postgres retains the signed originals. |
| Kind 1 member messages, replies, board and governance posts | Browser signs member posts and sends them to the Task Node API. Bots use their server signing path. The server stores the signed event before publishing to every channel relay. | A matching positive ACK from any relay marks delivery and assigns a sequence. If all fail, the row stays pending and the sender can see it. The worker retries. One relay outage usually leaves the other copies readable. |
| Incoming kind 1 replies tagged with the room root | Other Nostr clients can send directly to a relay. | The worker and browser subscribe with `kinds:[1]` and `#e:[rootId]`. Both check member identity, root and signature. The browser also polls the Postgres-backed API every five seconds. A direct post held only on a failed relay can disappear before import. |
| Private Messages, separate surface | The browser sends NIP-17 kind 1059 gift wraps using Messages relay preferences. Inside are a kind 13 seal and kind 14 rumor. | Private inbox subscriptions and decryption stay in the browser. This migration copies public Hive data only. |

The general worker's normal catch-up window overlaps the last delivered timestamp by ten minutes. Governance uses the session opening window. Each request is bounded to 200 results. Neither proves complete public-relay history. See [Hive room persistence](../../server/repositories/hive-group.js), [worker](../../server/hive-group-worker.js), [browser](../../src/features/hive/HiveGroupChat.jsx) and [Messages architecture](../wiki/architecture/nostr.md).

## Routing and recovery contract

* Set `TASKNODE_HIVE_PUBLISH_RELAYS` and `TASKNODE_HIVE_READ_RELAYS` independently. Each accepts one to five distinct public WSS URLs in CSV order. Unset means use that room's stored list. When signing a new reply, the client puts the first read URL in its root tag so other clients know where to fetch the thread. Existing event hints, roots, signatures and rows survive a switch. The API, Hive Board NIP-05 hint, browser subscription and browser connection policy follow the read configuration.
* Every normal publish attempts all write targets concurrently. `hive_relay_publish_results` records event ID, relay URL, attempt count, last outcome/time and first positive ACK. Outcomes are accepted, rejected, timeout or unavailable. The first durably recorded ACK releases the sender. Slower sockets finish independently. A process crash can leave a missing receipt. An ACK proves a relay accepted the event at that time. Fetch the signed ID to prove it still serves that event.
* With an explicit write list the worker also repairs up to five previously delivered messages per active room per pass on the **first** write target, including imported posts and missing receipts. A failed per-target attempt cools down for five minutes. All-target failures follow the existing pending outbox. For old roots, archived rooms, later targets, or recovery after relay data loss, use the explicit copy and verify pass below.
* The transfer set is every **delivered** Hive message across all rooms, every published room root, and the latest published kind 0 per bot key from one Postgres statement snapshot. Pending messages stay in the outbox with their original IDs. Relay-only history that never reached Postgres stays on its original relays. Superseded metadata stays in the channel rows. Old public copies remain public. Direct publishers must switch before old reads stop. There is no lossless guarantee for independent clients that keep publishing exclusively elsewhere.

## Relay operations

Use the upstream 0.10.0 image pinned by digest in [the container definition](../../ops/hive-relay/Dockerfile). Fly terminates TLS. Reads are anonymous. Event signatures authenticate authors. The relay permits kinds 0 and 1 from the configured hex public keys. The checked-in allowlist denies all writes. NIP-42 connection authentication is off so signed-out readers and the server forwarding a member's already-signed event both work. Allowlisted authors can publish these kinds outside the room too. The normal Hive client and worker enforce membership and thread rules. [Upstream relay](https://github.com/scsibug/nostr-rs-relay/tree/0.10.0) and [configuration](../../ops/hive-relay/config.toml).

Start with 10 writes/second globally, 60 new subscriptions/minute per connection, the upstream cap of 32 active subscriptions per connection, 64 KiB events and 200 concurrent proxy connections. Keep kind 1 history for the life of the room. Alert at 75% volume use and expand before 85%. Public reads and the author list do not prevent a connection flood. Monitor read latency, rejected writes, pending row age and disk usage. The single volume is a failure domain. Daily snapshots retained 14 days, a separate off-host backup and a restore drill are required before sole-relay operation. [Fly snapshot behavior](https://fly.io/docs/volumes/snapshots/).

## Cutover runbook

Follow the [operator runbook](../../ops/hive-relay/RUNBOOK.md) from the release checkout. It contains the complete Fly, Postgres, backup and recovery commands. Start the relay without public IPs, copy the signed history, install the active-author roster, and only then expose the WebSocket. This lets a former member's historical message survive without restoring that member's write access. The roster refresh job checks for changes every five minutes. In staging, require both a newly activated author and a revoked author to see the correct write decision within 15 minutes.

Once the private seed, public endpoint and restore drill pass, use the runbook's shell functions to switch both Task Node process groups. `OLD` is the verified inventory, `OWN` is the owned WSS URL and `DUAL` is the owned URL followed by the legacy URLs. The two arguments to `phase` are the **write** list and the **read** list, in that order.

| Release | Operator command | Evidence before advancing |
| --- | --- | --- |
| Add our copy | `phase "$DUAL" "$OLD"` | Run `catch_up` to copy and verify every delivered ID. Send a public member post and run `check_post "$POST_ID" dual` to require receipts from ours and a legacy relay. |
| Move subscriptions | `phase "$DUAL" "$OWN"` | `check_reads "$OWN"` checks the read set and the original roots across all rooms. Reload a signed-out browser and observe a new signed post. Keep dual writes for 24 hours, including a successful backup and restore. |
| End public writes | `phase "$OWN" "$OWN"` | Drain the outbox and run `catch_up` again. A different new post must pass `check_post "$OWNED_POST_ID" owned`. Persist both URL lists in the normal release configuration. |
| Roll back | `phase "$DUAL" "$OLD"`, then `phase "$OLD" "$OLD"` | Between commands, copy a fresh snapshot to a healthy legacy relay and fetch every signed ID from it. Repeat after the switch to cover in-flight posts. Retain the owned volume. |

If any check fails, stay in the last working phase. The release operator can restore old reads without changing a signature or dropping a queued post. After rollback, public relays can again acknowledge a post independently of ours.

## Evidence before deployment

The [WebSocket tests](../../scripts/hive-relays.test.mjs) check independent read and write overrides, first-ACK latency, rejection, timeout and subscription-specific EOSE. The [Postgres smoke](../../scripts/hive-group-smoke.mjs) runs the API and worker against local relay fixtures, including a partial failure with both receipts recorded. The [operator CLI](../../scripts/hive-relay-ops.mjs) reads the [snapshot query](../../ops/hive-relay/history.sql) output one event at a time. Its verify command exits nonzero on empty input, bad signatures, missing IDs or failed reads.

A disposable seven-event Hive snapshot exercised the pinned relay image: seven missing on first read, seven copied, zero copied on repeat, seven verified after restart and seven verified on a separate volume restored from an SQLite online backup. Fly networking, real membership churn and operator backup scheduling still require the staging rehearsal.

## Quantum resistance is a later protocol decision

Ownership gives Post Fiat control of admission, persistence and client rollout. Today's event authors still use BIP-340 Schnorr signatures on secp256k1. A sufficiently capable quantum computer could forge those signatures. Public Hive content is readable by design. Owning the relay changes neither signature security nor privacy. [Nostr event format and signatures](https://github.com/nostr-protocol/nips/blob/master/01.md).

A later design could bind an independently enrolled post-quantum verification key to a member and sign the same canonical message and room context with both keys. Clients, relays, archives and governance verifiers would need an activation rule, downgrade rejection, key recovery and interoperability tests. Historical Schnorr-only events do not gain post-quantum provenance retroactively. Transport key exchange and end-to-end encryption for private Messages are separate protocol decisions.
