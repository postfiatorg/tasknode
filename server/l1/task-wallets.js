// Task Node keeps one wallet and one task list per network. These helpers find the right wallet for the network an
// account is on, and tell an account whose list looks empty that its work is on the other network.
import { getLinkedL1Wallet, getLinkedWallet as readLinkedWallet } from "../repositories/account-wallets.js";
import { getAccountNetworkModeSnapshot, NETWORK_MODES } from "./account-network-mode.js";

export const L1_TASKS_UNAVAILABLE = Object.freeze({
  code: "l1_tasks_unavailable",
  message: "Your Post Fiat L1 tasks can't be loaded right now, so only your Legacy tasks are shown. Try again in a minute.",
});
const linkedAddress = (wallet) => (wallet?.status === "linked" ? String(wallet.address || "") : "");

// { active, other, legacy }: the wallet of the current network, of the other one, and the old-network wallet.
// If the L1 wallet can't be read, the old-network list still loads, and `notice` says that the rest is missing.
export async function taskWalletsForAccount({
  accountId = "",
  getLinkedWallet = readLinkedWallet,
  getSnapshot = getAccountNetworkModeSnapshot,
} = {}) {
  const legacy = linkedAddress(await getLinkedWallet({ accountId }));
  if (!accountId) return { active: legacy, other: "", legacy };
  let snapshot;
  try {
    snapshot = await getSnapshot(accountId, { throwOnWalletError: true });
  } catch (error) {
    console.warn("task_wallets_l1_read_failed", { code: error?.code || "error" });
    return { active: legacy, other: "", legacy, notice: L1_TASKS_UNAVAILABLE };
  }
  const l1 = snapshot.l1WalletLinked ? String(snapshot.l1Address || "") : "";
  return snapshot.mode === NETWORK_MODES.L1_TESTNET_1
    ? { active: l1, other: legacy, legacy }
    : { active: legacy, other: l1, legacy };
}

// For agents: null unless this network's list is empty while the other network has work.
export async function workOnOtherNetwork({ accountId, isL1, counts, listCounts, getLegacy = readLinkedWallet, getL1 = getLinkedL1Wallet }) {
  const total = (value) => Object.values(value || {}).reduce((sum, count) => sum + Number(count || 0), 0);
  if (total(counts) > 0) return null;
  const wallet = isL1 ? await getLegacy({ accountId }) : await getL1({ accountId });
  const address = isL1 ? linkedAddress(wallet) : wallet?.status === "linked" ? String(wallet.l1Address || "") : "";
  if (!address) return null;
  const tasks = total((await listCounts({ accountId, walletAddress: address })).counts);
  if (!tasks) return null;
  const name = isL1 ? "Legacy" : "Post Fiat L1";
  const here = isL1 ? "Post Fiat L1" : "Legacy";
  return {
    networkMode: isL1 ? NETWORK_MODES.LEGACY : NETWORK_MODES.L1_TESTNET_1,
    walletAddress: address,
    tasks,
    message: `This account is on ${here}, where it has no tasks. Its wallet and ${tasks === 200 ? "200 or more" : tasks} task${tasks === 1 ? "" : "s"} are on ${name}. Each network keeps its own tasks. Ask the user before switching.`,
  };
}
