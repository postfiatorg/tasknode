# Task Node startup and liveness

For the operator bringing up a Task Node process, check both the startup role and the heartbeat label. With neither role variable set, startup resolves to `all` and both entrypoints refuse to start. If the variables disagree, a running job can record fresh ticks under the wrong group. Set the two values to identify the same service. These rules describe revision `344abc6`.

| To start | Example command |
| --- | --- |
| Web server | `TASKNODE_PROCESS_ROLE=web node server/index.js` |
| Task-generation worker | `TASKNODE_PROCESS_ROLE=worker:taskgen node server/worker-entry.js` |

## Startup rules

**Role selection.** Startup chooses the first nonempty value from `TASKNODE_PROCESS_ROLE`, then `FLY_PROCESS_GROUP`. It trims and lowercases the selected value. Missing settings or a selected whitespace-only value resolve to `all`; whitespace does not cause selection to fall through to the other variable.

**Entrypoint acceptance.**

| Resolved role | Entrypoint that accepts it |
| --- | --- |
| `web`, `app`, `api` | `server/index.js`, which serves HTTP |
| `worker:` followed by `pftl`, `taskgen`, `task-review`, `context-rewrite`, `hive`, `memory-profile`, `airdrop`, `nft-renderer` or `validator-research` | `server/worker-entry.js`, which runs background jobs without an HTTP listener |
| `worker`, `background` | Worker entrypoint, subject to the production restriction below |
| `all` or an unknown role | Neither; both entrypoints throw before serving requests or starting jobs |

**Combined workers in production.** Starting `worker` or `background` in production requires `TASKNODE_ALLOW_MONOLITH_WORKER=true`.

`server/process-role.js:1-29`, `server/index.js:954-959`, `server/worker-entry.js:10-23`, and `server/background-workers.js` at lines 28–33 and 86–91.

## Heartbeat rules

**Label selection.** Heartbeats use `FLY_PROCESS_GROUP` first, then `TASKNODE_PROCESS_ROLE`, with a default of `app`. This precedence is the reverse of startup selection.

**Label and threshold.** After choosing the heartbeat input, the normalizer trims and lowercases it. The listed split roles map to hyphenated labels. The threshold follows the *label*, even when startup selected a different role.

| Heartbeat input | Reported group | Default stale after |
| --- | --- | --- |
| `web`, `api`, `app` | `app` | 2 min |
| `worker:pftl` | `worker-pftl` | 5 min |
| `worker:taskgen` | `worker-taskgen` | 5 min |
| `worker:task-review` | `worker-task-review` | 5 min |
| `worker:context-rewrite` | `worker-context-rewrite` | 10 min |
| `worker:hive` | `worker-hive` | 10 min |
| `worker:memory-profile` | `worker-memory-profile` | 10 min |
| `worker:airdrop` | `worker-airdrop` | 30 min |
| `worker:validator-research` | `worker-validator-research` | 5 min |
| `worker:nft-renderer`, `worker`, `background` | Pass through as written | Omitted from the default status group list |

A hyphenated group name passes through directly. For a listed group, a missing tick gives `ageMs: null` and `stale: true`. The timer records a tick at startup and every 60 seconds by default. A tick at exactly the threshold is fresh. It becomes stale once its age exceeds the threshold.

`server/background-worker-liveness.js:47-70`, `server/background-worker-liveness.js:78-100`, `server/background-worker-liveness.js:118-155`, `server/background-worker-liveness.js:218-247`, `server/background-worker-liveness.js:280-301`.

### Pinned worked example

An operator finds a task-generation process labelled as Hive. Reproduce the disagreement from the repository root with the real resolvers. This command prints the startup role followed by the heartbeat group.

```sh
TASKNODE_PROCESS_ROLE=worker:taskgen FLY_PROCESS_GROUP=worker-hive node --input-type=module <<'NODE'
import { tasknodeProcessRole } from './server/process-role.js';
import { inferWorkerGroup } from './server/background-worker-liveness.js';
console.log(tasknodeProcessRole(), inferWorkerGroup());
NODE
```

Expected output is `worker:taskgen worker-hive`. The process runs task generation but records ticks under the Hive label, with Hive’s ten-minute threshold. A fresh tick there establishes nothing about Hive job progress. Align the group with `worker-taskgen` and repeat the check.

## Operator verification

### Web process

1. Read `GET /api/system/status` and find the row in `workerHeartbeats` marked `coverage: "self"`.
2. With the default 60-second heartbeat timer, wait **65 seconds**, then read status from the **same web process** again.
3. Confirm that the second `lastTickAt` is later than the first and that the tick’s age remains within `thresholdMs`—120 seconds under the web default.

If the heartbeat timer has been changed, wait longer than its configured interval instead of blindly using 65 seconds, and check freshness against the reported threshold.

The web process reports its own tick. An `unobserved` task-generation row provides no heartbeat reading from that worker; it is not evidence that the worker is healthy or unhealthy. See `server/system-status.js:189-199` and `server/system-status.js:270-278`.

### Worker without HTTP

1. Check machine inventory:

   ```sh
   node scripts/fleet-watch.mjs --dry-run --app APP
   ```

   Replace `APP` with the deployment’s app name. Confirm that the expected group has a started primary machine. A standby alone produces `missing_started_machine`.

2. Find the startup log line **`tasknodeofficial worker started`** and check its `role` and `startedWorkerGroups` fields against the intended worker (`server/background-worker-liveness.js:27-33`).
3. Check useful work. For task generation, record a request ID returned by the web API’s `GET /api/tasks/requests`, then check that the same `requestId` reaches `status: "proposed"` with a `generatedTaskId` (the fixture asserts both in `scripts/taskgen-credit-outage-retry-smoke.mjs:175-185`).

Machine inventory checks availability; the startup log checks the selected role; job progress checks useful work. None substitutes for the others. See `scripts/fleet-watch.mjs:148-167` and `server/worker-entry.js:15-23`.

## Local fixtures

Run from the repository root:

```sh
node scripts/container-entrypoint-smoke.mjs
node scripts/fleet-heartbeat-smoke.mjs
```

**Coverage.** The container fixture checks split-worker entrypoint selection. The heartbeat fixture checks a missing tick becoming stale, an advancing tick being fresh, a stopped timer eventually becoming stale, and the web self-reporting case. Evidence: `scripts/container-entrypoint-smoke.mjs:43-46` and `scripts/fleet-heartbeat-smoke.mjs` at lines 58–95 and 172–193.

**Gaps.** The whitespace-only startup fallback is untested. These checks do not establish useful job progress or worker health from an `unobserved` status row; verify deployed work separately.
