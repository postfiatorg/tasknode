// A task opens on the network it belongs to, and an account whose list looks empty learns where its work is.
import assert from "node:assert/strict";
import { handleTaskReadRoute } from "../server/task-routes.js";
import { taskWalletsForAccount, workOnOtherNetwork } from "../server/l1/task-wallets.js";
import { hiveBoardBotEnabled } from "../server/hive-group-worker.js";

const failures = [];
async function check(name, run) {
  try { await run(); console.log(`ok   ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${String(error.message).split("\n")[0]}`); }
}
const old = "rOldWallet", fresh = `pf${"a".repeat(64)}`;
const getLinkedWallet = async () => ({ status: "linked", address: old });
const snapshot = (mode, linked = true) => async () => ({ mode, l1WalletLinked: linked, l1Address: linked ? fresh : null });
const tasks = { [fresh]: "task_new", [old]: "task_old" };
async function open(taskId, mode, linked = true) {
  let answer;
  await handleTaskReadRoute({
    getLinkedWallet, session: { accountId: "acct_fixture" }, req: { method: "GET" }, res: {}, readJson: async () => ({}),
    url: new URL(`https://fixture.invalid/api/tasks/detail?taskId=${taskId}`), json: (_, status, body) => { answer = { status, body }; },
    getTaskWallets: (args) => taskWalletsForAccount({ ...args, getSnapshot: snapshot(mode, linked) }),
    getTaskDetailFn: async ({ walletAddress }) => (tasks[walletAddress] === taskId ? { ok: true, task: { status: "rewarded" }, walletAddress } : null),
  });
  return answer;
}
await check("a task on the new network opens, with its forensics", async () => {
  const { status, body } = await open("task_new", "l1_testnet_1");
  assert.equal(status, 200, body.error); assert.equal(body.walletAddress, fresh);
});
await check("a task opens from the other network too", async () => {
  assert.equal((await open("task_old", "l1_testnet_1")).status, 200);
  assert.equal((await open("task_new", "legacy")).status, 200);
  assert.equal((await open("task_old", "l1_testnet_1", false)).status, 200);
});
await check("a task that is not the account's stays closed", async () => {
  assert.equal((await open("task_of_someone_else", "l1_testnet_1")).status, 404);
});
await check("a failed read of the new wallet keeps the old list, and does not call a task missing", async () => {
  const getSnapshot = async () => { throw Object.assign(new Error("l1_wallet_storage_unavailable"), { status: 503 }); };
  const wallets = await taskWalletsForAccount({ accountId: "a", getLinkedWallet, getSnapshot });
  assert.equal(wallets.active, old); assert.ok(wallets.notice.message.includes("Legacy tasks are shown"));
  const answer = async (taskId) => {
    let status;
    await handleTaskReadRoute({ getLinkedWallet, session: { accountId: "a" }, req: { method: "GET" }, res: {}, readJson: async () => ({}), url: new URL(`https://fixture.invalid/api/tasks/detail?taskId=${taskId}`),
      json: (_, code) => { status = code; }, getTaskWallets: async () => wallets, getTaskDetailFn: async ({ walletAddress }) => (tasks[walletAddress] === taskId ? { ok: true, task: {} } : null) });
    return status;
  };
  assert.deepEqual([await answer("task_old"), await answer("task_new")], [200, 503]);
});
const listCounts = (n) => async ({ walletAddress }) => ({ counts: walletAddress === old ? { outstanding: 0, rewarded: n } : { outstanding: 0, rewarded: 0 } });
const none = { outstanding: 0, rewarded: 0 };
await check("an empty new network points to the work on the old one", async () => {
  const hint = await workOnOtherNetwork({ accountId: "a", isL1: true, counts: none, listCounts: listCounts(31), getLegacy: getLinkedWallet });
  assert.equal(hint.networkMode, "legacy"); assert.equal(hint.tasks, 31); assert.ok(hint.message.includes("31 tasks are on Legacy"));
});
await check("no hint when there is work here, or nothing there", async () => {
  assert.equal(await workOnOtherNetwork({ accountId: "a", isL1: true, counts: { outstanding: 1 }, listCounts: listCounts(31), getLegacy: getLinkedWallet }), null);
  assert.equal(await workOnOtherNetwork({ accountId: "a", isL1: true, counts: none, listCounts: listCounts(0), getLegacy: getLinkedWallet }), null);
});
await check("the automatic Hive answers can be switched off", () => {
  assert.equal(hiveBoardBotEnabled({ TASKNODE_HIVE_BOARD_BOT_ENABLED: "false" }), false);
  assert.equal(hiveBoardBotEnabled({}), true);
});
console.log(failures.length ? `${failures.length} failed` : "l1 task details smoke passed");
process.exitCode = failures.length ? 1 : 0;
