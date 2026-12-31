import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";

const tempDir = mkdtempSync(path.join(tmpdir(), "tasknode-context-restore-"));
process.env.TASKNODE_STORE_PATH = path.join(tempDir, "store.json");
process.env.TASKNODE_DATABASE_DISABLED = "true";
process.env.TASKNODE_L1_ENABLED = "true";
process.env.TASKNODE_L1_ONLY = "false";
delete process.env.TASKNODE_DATABASE_ENABLED;
delete process.env.TASKNODE_POSTGRES_ENABLED;

const { computeRawCidV1 } = await import("./wire-codec.js");
const { linkL1WalletToAccount, linkWalletToAccount } = await import("../repositories/account-wallets.js");
const { saveContextHistoryProjection } = await import("../repositories/context.js");
const { contextHistoryIpfsFetch } = await import("../product-context-contracts.js");
const { setAccountNetworkMode } = await import("./account-network-mode.js");
const { ML_DSA_87_PUBLIC_KEY_BYTES, XWING_PUBKEY_BYTES } = await import("./message-protocol.js");

const suffix = randomUUID().slice(0, 8);
const accountId = `acct_ctx_restore_${suffix}`;
const l1Address = `pf${createHash("sha256").update(`ctx-restore-l1:${suffix}`).digest("hex")}`;
const legacyAddress = `rLegacyRestoreWallet${suffix}`;
const legacy = await linkWalletToAccount({
  accountId,
  address: legacyAddress,
  publicKey: "legacy-public-key",
  proofPurpose: "wallet_link",
  signature: "legacy-signature",
});
const l1 = await linkL1WalletToAccount({
  accountId,
  chainId: "postfiat-testnet-1",
  l1Address,
  everydayPubkeyHex: "ab".repeat(ML_DSA_87_PUBLIC_KEY_BYTES),
  keyEpoch: 1,
  xwingPubkeyHex: "cd".repeat(XWING_PUBKEY_BYTES),
});
assert.equal(legacy.ok, true);
assert.equal(l1.ok, true);
const l1Wallet = l1.wallet;

function projectContextPointer(walletAddress, label) {
  const bytes = Buffer.from(`sealed-context-envelope-${label}-${suffix}`);
  const cid = computeRawCidV1(bytes);
  return { bytes, cid };
}

const l1Pointer = projectContextPointer(l1Address, "l1");
const legacyPointer = projectContextPointer(legacyAddress, "legacy");
await saveContextHistoryProjection({
  accountId,
  projection: {
    source: "tasknodeofficial_context_publish",
    walletAddress: l1Address,
    contextRevisions: [{
      id: `l1:${suffix}:0`,
      cid: l1Pointer.cid.multibaseCid,
      tx_hash: createHash("sha256").update(`l1-tx:${suffix}`).digest("hex"),
      tx_timestamp: "2026-12-28T10:00:00.000Z",
      ledger_index: 101,
      memo_index: 0,
      context_version: 3,
      schema: 1,
      source: "l1_v5.context_publish",
      word_count: 9,
      account: l1Address,
      direction: "self",
    }],
  },
});
await saveContextHistoryProjection({
  accountId,
  projection: {
    source: "tasknodeofficial_context_publish",
    walletAddress: legacyAddress,
    contextRevisions: [{
      id: `legacy:${suffix}:0`,
      cid: legacyPointer.cid.multibaseCid,
      tx_hash: createHash("sha256").update(`legacy-tx:${suffix}`).digest("hex"),
      tx_timestamp: "2026-12-27T10:00:00.000Z",
      memo_index: 0,
      context_version: 2,
      schema: 1,
      source: "pftl_cache.context_publish",
      word_count: 5,
      account: legacyAddress,
      direction: "self",
    }],
  },
});

const gateway = createServer((req, res) => {
  const requested = decodeURIComponent(String(req.url || "").split("/").pop() || "");
  const match = [l1Pointer, legacyPointer].find((entry) => entry.cid.multibaseCid === requested);
  if (!match) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": "application/octet-stream" });
  res.end(match.bytes);
});
await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const port = gateway.address().port;
process.env.TASKNODE_IPFS_GATEWAY = `http://127.0.0.1:${port}/ipfs/`;

try {
  await setAccountNetworkMode(accountId, "l1_testnet_1");
  const l1Restore = await contextHistoryIpfsFetch({ cid: l1Pointer.cid.multibaseCid }, "GET", { accountId });
  assert.equal(l1Restore.status, 200, JSON.stringify(l1Restore.body));
  assert.equal(l1Restore.body.fetchMode, "pq_context_v5");
  assert.equal(l1Restore.body.cid, l1Pointer.cid.multibaseCid);
  assert.equal(l1Restore.body.payload.format, "pf.context.v1");
  assert.equal(l1Restore.body.payload.envelopeBase64, l1Pointer.bytes.toString("base64"));
  assert.equal(l1Restore.body.payload.senderAccount, l1Address);


  // L1-mode restore must not use the legacy wallet's separate history namespace.
  const crossWallet = await contextHistoryIpfsFetch({ cid: legacyPointer.cid.multibaseCid }, "GET", { accountId });
  assert.equal(crossWallet.status, 404);
  assert.equal(crossWallet.body.error, "context_cid_not_cached");

  // Switching the account to legacy resolves the legacy pointer namespace consistently too.
  await setAccountNetworkMode(accountId, "legacy");
  const legacyRestore = await contextHistoryIpfsFetch({ cid: legacyPointer.cid.multibaseCid }, "GET", { accountId });
  assert.equal(legacyRestore.status, 200, JSON.stringify(legacyRestore.body));
  assert.equal(legacyRestore.body.fetchMode, "pq_context_v5");
  assert.equal(legacyRestore.body.payload.senderAccount, legacyAddress);

  const wrongMode = await contextHistoryIpfsFetch({ cid: l1Pointer.cid.multibaseCid }, "GET", { accountId });
  assert.equal(wrongMode.status, 404);
  assert.equal(wrongMode.body.error, "context_cid_not_cached");
} finally {
  await new Promise((resolve) => gateway.close(resolve));
  rmSync(tempDir, { recursive: true, force: true });
}
