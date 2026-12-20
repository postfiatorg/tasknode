// Home and Activity read on mount. Notify already-open views (including other
// tabs) to read from the chain too. No amounts or receipts travel on the channel.
export function bridgeWallet(client) {
  return client.chainId === "postfiat-testnet-1" && /^pf[0-9a-f]{64}$/.test(client.address);
}

function channel(client) {
  if (!bridgeWallet(client) || typeof BroadcastChannel === "undefined") return null;
  try { return new BroadcastChannel(`l1-bridge:${client.chainId}:${client.accountId}:${client.address}`); }
  catch { return null; }
}

export function notifyWallet(client) {
  const updates = channel(client);
  if (!updates) return;
  updates.postMessage("refresh");
  updates.close();
}

export function watchWallet(client, refresh) {
  const updates = channel(client);
  if (!updates) return undefined;
  updates.onmessage = () => refresh();
  return () => updates.close();
}
