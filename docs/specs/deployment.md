# Which Task Node process starts?

For an HTTP server, launch `TASKNODE_PROCESS_ROLE=web node server/index.js`. For task generation, launch `TASKNODE_PROCESS_ROLE=worker:taskgen node server/worker-entry.js`. The web entrypoint serves HTTP. The worker entrypoint runs background jobs without an HTTP listener. Both reject the default role, `all`. These rules describe revision `344abc6`.

**Role selection.** Startup takes the first nonempty value of `TASKNODE_PROCESS_ROLE` and `FLY_PROCESS_GROUP`, in that order. It trims and lowercases that value. Missing settings or a selected value consisting only of whitespace resolve to `all`. The whitespace-only fallback has no test. See `server/process-role.js:17-21`.

| Resolved role | Entrypoint that accepts it |
| --- | --- |
| `web`, `app`, `api` | `server/index.js` |
| `worker:` followed by `pftl`, `taskgen`, `task-review`, `context-rewrite`, `hive`, `memory-profile`, `airdrop`, `nft-renderer` or `validator-research` | `server/worker-entry.js` |
| `worker`, `background` | Worker entrypoint. In production, starting these combined workers requires `TASKNODE_ALLOW_MONOLITH_WORKER=true`. |
| `all` or an unknown role | Neither. Each entrypoint throws before serving requests or starting jobs. |

The role lists are in `server/process-role.js:1-29`. The decisive checks are in `server/index.js:954-959`, `server/worker-entry.js:10-19` and `server/background-workers.js:28-33` and `:86-91`. The container fixture checks split-worker entrypoint selection at `scripts/container-entrypoint-smoke.mjs:43-46`.

**Heartbeat labels.** A heartbeat records the time a process last ticked. Its group label takes `FLY_PROCESS_GROUP` first, then `TASKNODE_PROCESS_ROLE`, with a default of `app`. A web role appears as `app` and task generation as `worker-taskgen`. For example, with startup role `web` and Fly group `api`, startup selects `web` but heartbeat labeling selects `api` and displays `app`. See `server/background-worker-liveness.js:78-98`.

**Freshness.** A tick becomes stale when its age exceeds the group's threshold. Defaults are two minutes for web, five for task generation and ten for the Hive chat worker. A missing tick has no age and is marked stale. See `server/background-worker-liveness.js:59-70` and `:124-155`. The fixture checks that a missing tick is stale, an advancing tick is fresh and a stopped timer eventually goes stale at `scripts/fleet-heartbeat-smoke.mjs:58-95`.

## Service level checks for web and workers

Read `GET /api/system/status` twice. On the row marked `coverage: self`, look for an advancing `lastTickAt` within `thresholdMs`. A web process reports its own tick. Its `unobserved` task-generation row supplies no reading from that worker. See `server/system-status.js:189-199` and `:270-278`. Reproduce the web case with `node scripts/fleet-heartbeat-smoke.mjs` (`scripts/fleet-heartbeat-smoke.mjs:172-193`).

For a worker without HTTP, use `node scripts/fleet-watch.mjs --dry-run --app APP` to check that its group has a started machine. Check the worker's startup log for the expected role, then follow a queued job until that worker advances it. Inventory checks machine availability. Job progress checks useful work. Commit `b755012` added a second web machine so one crash would no longer take HTTP down. See `scripts/fleet-watch.mjs:148-167` and `server/worker-entry.js:15-23`.
