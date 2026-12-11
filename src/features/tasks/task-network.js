// The task config route is authoritative for the envelope format. Never send a
// draft to a different wallet if the account network changed in another tab.
export const LEGACY_TASK_FIELDS = Object.freeze({ protocol: "tasknode.pftl", chain: "pftl-testnet" });

export function taskNetworkFields(config, address) {
  const l1 = config?.networkMode === "l1_testnet_1";
  if (l1) {
    if (!address || config.l1Address !== address || !config.chainId ||
        config.protocol !== "pf.msg.v1" || !config.offchainLifecycle?.enabled || config.offchainLifecycle.dualWrite) {
      throw new Error("The L1 task wallet or network changed. Refresh Task Node and try again.");
    }
    return { protocol: config.protocol, chain: config.chainId };
  }
  if (address?.startsWith("pf") || config?.offchainLifecycle?.writeSource === "l1_pq_direct_write") {
    throw new Error("The task network changed. Refresh Task Node and try again.");
  }
  return LEGACY_TASK_FIELDS;
}
