// Saved per account, per browser. Off unless this person turned it on here.
const STORAGE_PREFIX = "tasknode:experimental-chain:v1:";

function storageKey(accountId) {
  return `${STORAGE_PREFIX}${accountId || "signed-out"}`;
}

export function readExperimentalChain(accountId, storage = globalThis.localStorage) {
  try {
    return storage?.getItem(storageKey(accountId)) === "on";
  } catch {
    return false;
  }
}

export function writeExperimentalChain(accountId, on, storage = globalThis.localStorage) {
  try {
    if (on) storage?.setItem(storageKey(accountId), "on");
    else storage?.removeItem(storageKey(accountId));
  } catch {
    /* Private browsing: the choice lasts for this visit only. */
  }
}
