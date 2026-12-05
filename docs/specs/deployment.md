# Which process should answer?

Task Node can serve HTTP and run background jobs in separate processes. When the web page opens but tasks stop appearing, check the worker that generates tasks. A heartbeat is a timestamp recorded by a process when its timer ticks. It tells an operator which process is still updating its own status. Code revision: `344abc6`.

**Rule 1. Resolve the startup role.** Read `TASKNODE_PROCESS_ROLE`, then `FLY_PROCESS_GROUP`, then use `all`. Trim and lowercase the chosen value. A whitespace-only value normalizes to `all`. Implementation in `server/process-role.js:17-21`. No test cited for whitespace-only input.

**Rule 2. Start only the work allowed by that role.** The predicates at `server/process-role.js:1-36` give these examples. The container fixture checks the dedicated worker entry point at `scripts/container-entrypoint-smoke.mjs:43-46`. No test cited for the unrecognized-role case.

| Resolved role | HTTP | Background work |
| --- | --- | --- |
| `all` | Yes | Includes task generation |
| `web` | Yes | None |
| `worker:taskgen` | No | Task generation |
| Unrecognized value | No | None |

**Rule 3. Measure age at the observing process.** An observed heartbeat is stale only when its age exceeds the threshold. Exactly five minutes is still fresh for task generation under the defaults. One millisecond later it is stale. Hive has a ten-minute default and the web group has two minutes. A missing heartbeat reports `stale: true`, `availability: missing` and no age. Implementation in `server/background-worker-liveness.js:58-70` and `:124-153`. The clock fixture exercises missing, advancing and stopped heartbeats at `scripts/fleet-heartbeat-smoke.mjs:65-94`.

## Service level

1. Read `workerHeartbeats` from `/api/system/status`. Each row has a group (the process that owns the timer) and coverage (which process supplied this observation). The startup role `worker:taskgen` maps to group `worker-taskgen`. See `server/system-status.js:189-198` and `:270-277`, and `server/background-worker-liveness.js:78-91`.
2. On a row with `coverage: self`, check that `lastTickAt` advances between observations and `ageMs` stays within `thresholdMs`. For example, a generation tick aged 300,001 ms exceeds its default threshold of 300,000 ms. A fresh tick passes the process check. Whether a task actually progressed is a separate observation on the job.
3. A web-only process can return `group: worker-taskgen`, `coverage: unobserved`, `availability: missing`. This process has no generation-worker timestamp. That row cannot establish a worker outage. Run `node scripts/fleet-heartbeat-smoke.mjs` to reproduce fresh, stale and unobserved cases with a fixture clock. The web-only example is at `scripts/fleet-heartbeat-smoke.mjs:151-159`.
