# Move public Hive Chat to a Post Fiat relay

Hive currently marks a post delivered as soon as **any** public relay accepts it. If that relay later discards the post, Task Node can still show the signed copy in Postgres, but an independent Nostr reader may find nothing. Move publication to a Post Fiat relay and preserve the room root, author, event ID and signature of every delivered post.

Run nostr-rs-relay on a separate Fly app with one always-on Machine and its own volume. This gives the operator a relay database to restore without coupling its release or disk to Task Node. Postgres remains the source for the feed and the delivery queue.

The final switch matters when destinations disagree. During dual write, a stale roster on our relay can reject Alice while Primal accepts her. Alice sees “delivered” in Hive, but a Nostr client subscribed only to ours misses her post. Requiring our ACK while mirroring elsewhere would fix the status, but it would still send every new post to other operators for storage under their policies. The requested end state stops that automatic distribution. Independent readers remain free to copy public messages. An outage of our sole relay now queues sends, so the release operator must prove recovery before removing the mirrors.

## What runs today

At base commit `638d425`, the server copies **Primal** (`wss://relay.primal.net`), **nos.lol** (`wss://nos.lol`) and **Damus** (`wss://relay.damus.io`) into new Hive channel rows, in that order. Each plays the same read and write role. Previously created rooms, including governance rooms, use their stored list. Inspect that list before assuming the defaults apply to an installation. The checked-in Fly config enables Hive and Messages. The bot uses `TASKNODE_HIVE_NOSTR_SECRET_KEY`; its public handle uses `TASKNODE_NOSTR_NIP05_DOMAIN`. There was no Hive relay-list environment variable.

| Event | Publisher and destination | Reader and failure behavior |
| --- | --- | --- |
| Kind 1 signed room root and kind 0 bot profile | Worker publishes both when opening a room. Kind 0 is replaceable per author. | One positive ACK for each makes a room ready. They can come from different relays. Losing the only copy breaks external discovery or profile lookup. Postgres retains the signed originals. |
| Kind 1 member messages, replies, board and governance posts | Browser signs member posts and sends them to the Task Node API. Bots use their server signing path. The server stores the signed event before publishing to every channel relay. | A matching positive ACK from any relay marks delivery and assigns a sequence. If all fail, the row stays pending and the sender can see it. The worker retries. One relay outage usually leaves the other copies readable. |
| Incoming kind 1 replies tagged with the room root | Other Nostr clients can send directly to a relay. | The worker and browser subscribe with `kinds:[1]` and `#e:[rootId]`. Both check member identity, root and signature. The browser also polls the Postgres-backed API every five seconds. A direct post held only on a failed relay can disappear before import. |
| Private Messages, separate surface | The browser sends NIP-17 kind 1059 gift wraps using Messages relay preferences. Inside are a kind 13 seal and kind 14 rumor. | Private inbox subscriptions and decryption stay in the browser. This migration copies public Hive data only. |

The general worker's normal catch-up window overlaps the last delivered timestamp by ten minutes. Governance uses the session opening window. Each request is bounded to 200 results. Neither proves complete public-relay history. See [Hive room persistence](../../server/repositories/hive-group.js), [worker](../../server/hive-group-worker.js), [browser](../../src/features/hive/HiveGroupChat.jsx) and [Messages architecture](../wiki/architecture/nostr.md).

## Delivery, history and repair

Set `TASKNODE_HIVE_PUBLISH_RELAYS` and `TASKNODE_HIVE_READ_RELAYS` independently. Each accepts one to five public WSS URLs in CSV order. Unset variables preserve each room's stored list. The API, browser subscription, browser security policy and Hive Board NIP-05 hint follow the read list. New replies name its first URL in the signed root tag. Old tags keep their original hints.

| Condition | Task Node behavior |
| --- | --- |
| One relay accepts | The API returns on the first durably recorded positive ACK. Slower writes finish independently. `hive_relay_publish_results` keeps the event ID, URL, attempts, last outcome/time and first acceptance for each pair. |
| All relays fail | The signed row stays pending. The worker retries the same ID. Rejections, timeouts and unavailable connections have distinct outcomes. |
| A secondary accepts while the primary is down, or a process dies before storing a receipt | With a configured write list the worker repairs up to five delivered messages per active room per pass on the first destination. Failed targets cool down for five minutes. |
| A relay loses its database after acknowledging a write | An ACK cannot detect eviction. The operator fetches each ID from a consistent history snapshot and republishes the original signed event if missing. This also covers roots and archived rooms. |

**Transfer set.** Copy every delivered Hive message, every published room root, and the latest published kind 0 per bot key. Leave pending messages in the outbox. Superseded profiles remain in Postgres. Existing public copies stay public. History held exclusively by a public relay and never imported into Hive stays there. Before the read switch, the release operator gives independent publishers the new URL and asks them to include it in their publish list.

## Admission, retention and recovery

The pinned 0.10.0 relay accepts anonymous reads. A writer proves authorship with the event signature. Only kinds 0 and 1 from allowlisted public keys qualify. Keeping NIP-42 connection authentication off lets Task Node forward a member's signature without having the member's signing key. Hive's client and worker still enforce membership and the room root; an allowed author could otherwise write an unrelated kind 1. [Container](../../ops/hive-relay/Dockerfile), [config](../../ops/hive-relay/config.toml) and [upstream relay](https://github.com/scsibug/nostr-rs-relay/tree/0.10.0).

The empty default list denies all writers. While the Machine has no public IP, seed it with the authors in the signed history, including former members. Replace that list with the current directory before exposing the relay. The refresh job checks the pinned Hive Board identity every five minutes. New and revoked authors must see the correct write decision within 15 minutes in staging. If replay later needs a revoked author, privately seed a replacement instead of granting that author public write access.

**Size for the room.** Start with a 10 GB volume and retain kind 1 posts for the room's lifetime. The rate limits are starting budgets: 10 writes/second across the relay, 60 new subscriptions/minute per connection, up to 32 active subscriptions per connection, 64 KiB events and 200 proxy connections. During rehearsal, measure the seeded database **with indexes**, daily volume growth, peak writes and simultaneous subscriptions. For example, growth of 50 MB/day consumes another 1.5 GB in 30 days. Expand before projected usage reaches 85%. Alert at 75% or on a sustained pending backlog. Until measured, these settings are not a production capacity estimate.

**Recover on a second volume.** The on-call relay operator owns the roster, disk alerts, daily 14-day Fly snapshots and off-host SQLite backups. The release operator times the drill from creation of a fresh private app through signed-ID verification on the restored volume. Proposed gate: every manifest ID present within 30 minutes. Later writes must still be replayable from Postgres. A 10 writes/second limit allows roughly 18,000 writes in 30 minutes before network and read-back overhead; the snapshot restore avoids rebuilding the entire room at that rate. Keep dual writes if the measured recovery time exceeds the budget. [Fly snapshots](https://fly.io/docs/volumes/snapshots/).

## Cutover runbook

Follow the [operator runbook](../../ops/hive-relay/RUNBOOK.md) from the release checkout. It contains the commands to provision the app, copy history, refresh the roster, restore the database and verify each phase.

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

Seven fixture events were missing before seeding. All seven verified after restart and on a second volume restored from a SQLite online backup. A repeat copy wrote zero. In a separate two-relay rehearsal, rollback found exactly one owned-only post and copied it back. All four signed IDs then verified on both relays. Fly networking, real membership churn and backup scheduling still need the staging rehearsal.

## Quantum resistance is a later protocol decision

Owning the relay gives Post Fiat somewhere to enforce a future verification rule. Today all event signatures still use BIP-340 Schnorr on secp256k1, which a sufficiently capable quantum computer could forge. A later design needs a separately enrolled post-quantum key, a signature binding the author, message and room, and rejection of classical-only downgrades by relays **and readers**. Existing events retain their original assurance. Public Hive content stays readable; transport encryption and private Messages require separate work. [Nostr event signatures](https://github.com/nostr-protocol/nips/blob/master/01.md).
