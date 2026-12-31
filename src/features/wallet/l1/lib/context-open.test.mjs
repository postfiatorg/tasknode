import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { openContextDocumentBrowser } from "./context-open.js";
import { resolveTasknodeServiceXWingIdentity } from "../../../../../server/l1/context-pq.js";
import { sealContextDocumentBrowser } from "./context-seal.js";

const CHAIN_ID = "postfiat-testnet-1";
const seed32 = (label) => createHash("sha256").update(`context-open:${label}`, "utf8").digest();
const address = (label) => `pf${seed32(`addr:${label}`).toString("hex")}`;
const hex = (bytes) => Buffer.from(bytes).toString("hex");

function walletKeys(label) {
  const seed = Array.from(seed32(`everyday:${label}`));
  return {
    everydayBackupJson: JSON.stringify({ seed }),
    publicKeyHex: hex(ml_dsa87.keygen(Uint8Array.from(seed)).publicKey),
    l1Address: address(label),
  };
}

async function sealedFixture() {
  const keys = walletKeys("restore");
  const service = resolveTasknodeServiceXWingIdentity({ TASKNODE_SERVICE_XWING_SEED: "context-open-service" });
  const document = {
    schema: "pf.context.v1",
    title: "Historical Context",
    body: "<p>Restored historical context text</p>",
    body_format: "html",
    revision: 7,
    published_at: "2026-12-28T00:00:00.000Z",
  };
  const sealed = await sealContextDocumentBrowser({
    ...keys,
    expectedEverydayPublicKeyHex: keys.publicKeyHex,
    chainId: CHAIN_ID,
    keyEpoch: 3,
    contextDocument: document,
    tasknodeXWingPublicKeyHex: service.xwingPublicKeyHex,
    tasknodeAccount: service.serviceAccount,
  });
  return { keys, document, sealed, envelopeBase64: Buffer.from(sealed.rawEnvelopeBytes).toString("base64") };
}

test("a published pf.context.v1 envelope opens locally and recovers the historical context document", async () => {
  const { keys, document, sealed, envelopeBase64 } = await sealedFixture();
  const opened = await openContextDocumentBrowser({
    everydayBackupJson: keys.everydayBackupJson,
    expectedEverydayPublicKeyHex: keys.publicKeyHex,
    l1Address: keys.l1Address,
    chainId: CHAIN_ID,
    envelopeBase64,
    expectedCid: sealed.cid,
    expectedSenderAccount: keys.l1Address,
    expectedContextId: "",
  });

  assert.equal(opened.ok, true);
  assert.equal(opened.cid, sealed.cid);
  assert.equal(opened.senderAccount, keys.l1Address);
  assert.deepEqual(opened.payload, document);
  assert.match(opened.plaintext, /Historical Context/);
});

test("restored context envelope opening rejects wrong wallet, chain, CID, sender, and tampering", async () => {
  const { keys, sealed, envelopeBase64 } = await sealedFixture();
  const open = (overrides = {}) => openContextDocumentBrowser({
    everydayBackupJson: keys.everydayBackupJson,
    expectedEverydayPublicKeyHex: keys.publicKeyHex,
    l1Address: keys.l1Address,
    chainId: CHAIN_ID,
    envelopeBase64,
    expectedCid: sealed.cid,
    ...overrides,
  });

  const other = walletKeys("other");
  await assert.rejects(
    open({ everydayBackupJson: other.everydayBackupJson, expectedEverydayPublicKeyHex: other.publicKeyHex }),
    /not the key that sealed|signer does not match/
  );
  await assert.rejects(open({ chainId: "postfiat-other" }), /different chain/);
  await assert.rejects(open({ expectedCid: "bafywrongcid" }), /does not match the requested CID/);
  await assert.rejects(open({ expectedSenderAccount: other.l1Address }), /cached pointer/);
  await assert.rejects(open({ l1Address: other.l1Address }), /sender does not match this wallet/);

  const bytes = Buffer.from(envelopeBase64, "base64");
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(open({ envelopeBase64: bytes.toString("base64"), expectedCid: "" }), /signature is invalid|does not match/);
});
