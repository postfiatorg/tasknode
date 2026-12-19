import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { contextManifestInk } from "../../../../../server/context-publish.js";
import { linkL1WalletToAccount } from "../../../../../server/repositories/account-wallets.js";
import { openSealedContextPq, resolveTasknodeServiceXWingIdentity, verifyContextPqRawEnvelopeUpload } from "../../../../../server/l1/context-pq.js";
import { fastpayTransferLockIdV1, fastpayTransferOrderDigestV3 } from "../../../../../server/l1/fastpay-order.js";
import { computeRawCidV1 } from "../../../../../server/l1/message-protocol.js";
import { CONTEXT_ANCHOR_ATOMS, publishContextToL1 } from "../../../context/context-publish-l1.js";
import { sealPqDocGrantBrowser, sealPqEnvelopeBrowser } from "../../../collaboration/pq-doc-grants-browser.js";
import { deriveDeterministicXWingKeypair } from "./account-link.js";
import { CONTEXT_PQ_MAX_DOCUMENT_BYTES, sealContextDocumentBrowser } from "./context-seal.js";
import { transferOrderDigest } from "./fastpay-finality.js";

const CHAIN_ID = "postfiat-testnet-1";
const seed32 = (label) => createHash("sha256").update(`context-publish-l1:${label}`, "utf8").digest();
const address = (label) => `pf${seed32(`addr:${label}`).toString("hex")}`;
const hex = (bytes) => Buffer.from(bytes).toString("hex");

function walletKeys(label) {
  const seed = Array.from(seed32(`everyday:${label}`));
  return { everydayBackupJson: JSON.stringify({ seed }), publicKeyHex: hex(ml_dsa87.keygen(Uint8Array.from(seed)).publicKey), l1Address: address(label) };
}

function fastPayOrder({ ownerPubkeyHex, recipientPubkeyHex, memo, amount = 100 }) {
  const order = {
    domain: { schema: "postfiat-owned-certificate-domain-v3", chain_id: CHAIN_ID, genesis_hash: "11".repeat(48), protocol_version: 1, registry_id: "22".repeat(48) },
    recovery: { schema: "postfiat-fastpay-order-recovery-v1", owner_key_epoch: 1, committee_epoch: 1, lock_id: "00".repeat(48), valid_from_height: 1500, expires_at_height: 1510, recovery_closes_at_height: 1520 },
    inputs: [{ id: "ab".repeat(32), version: 40 }],
    outputs: [
      { owner_pubkey_hex: recipientPubkeyHex, value: amount, asset: "PFT" },
      { owner_pubkey_hex: ownerPubkeyHex, value: 6_900_000, asset: "PFT" },
    ],
    fee: 1471,
    nonce: 1,
    memos: memo ? [memo] : [],
  };
  order.recovery.lock_id = fastpayTransferLockIdV1(order);
  return order;
}

test("the browser's context envelope is the one the server verifies and Task Node can read", async () => {
  const keys = walletKeys("seal");
  const service = resolveTasknodeServiceXWingIdentity({ TASKNODE_SERVICE_XWING_SEED: "context-publish-l1-service" });
  const document = { title: "My context", body: "<p>What I am working on</p>", body_format: "html", revision: 7 };
  for (const keyEpoch of [1, 3]) {
    const sealed = await sealContextDocumentBrowser({
      ...keys, expectedEverydayPublicKeyHex: keys.publicKeyHex, chainId: CHAIN_ID, keyEpoch,
      contextDocument: document, tasknodeXWingPublicKeyHex: service.xwingPublicKeyHex, tasknodeAccount: service.serviceAccount,
    });
    assert.equal(sealed.cid, computeRawCidV1(Buffer.from(sealed.rawEnvelopeBytes)).multibaseCid);
    const checked = await verifyContextPqRawEnvelopeUpload({
      rawEnvelope: Buffer.from(sealed.rawEnvelopeBytes).toString("base64"), expectedChainId: CHAIN_ID,
      expectedSenderAccount: keys.l1Address, expectedSenderPubkeyHex: keys.publicKeyHex,
      requiredTasknodeXWingKeyIdHex: service.xwingKeyIdHex, contextId: "ctx_seal",
    });
    assert.equal(checked.ok, true, checked.error);
    assert.equal(checked.mode, "single");
    assert.equal(checked.cid.multibaseCid, sealed.cid);
    assert.equal(checked.header.senderKeyEpoch, keyEpoch);
    assert.ok(checked.memo.memo_data.includes(sealed.cidBinHex));
    // Both recipients open it: Task Node with its key, the wallet with the key it derives from its own seed.
    const own = await deriveDeterministicXWingKeypair({ everydayBackupJson: keys.everydayBackupJson, chainId: CHAIN_ID });
    assert.equal(sealed.ownXWingKeyIdHex, own.keyIdHex);
    for (const [secretKey, publicKey] of [[service.xwingSecretKey, service.xwingPublicKey], [own.secretKey, own.publicKey]]) {
      const opened = await openSealedContextPq({
        rawEnvelopeBytes: checked.rawEnvelopeBytes, recipientXWingSecretKey: Buffer.from(secretKey), recipientXWingPublicKey: Buffer.from(publicKey),
        expectedChainId: CHAIN_ID, expectedSenderAccount: keys.l1Address, expectedSenderPubkeyHex: keys.publicKeyHex,
      });
      assert.deepEqual(opened.document, { schema: "pf.context.v1", ...document });
    }
  }

  // Refused: another wallet's key, a wrong chain, an envelope not addressed to Task Node, a changed byte.
  const good = await sealContextDocumentBrowser({ ...keys, chainId: CHAIN_ID, keyEpoch: 1, contextDocument: document, tasknodeXWingPublicKeyHex: service.xwingPublicKeyHex });
  const verify = (rawEnvelopeBytes, overrides = {}) => verifyContextPqRawEnvelopeUpload({
    rawEnvelope: Buffer.from(rawEnvelopeBytes).toString("base64"), expectedChainId: CHAIN_ID, expectedSenderAccount: keys.l1Address,
    expectedSenderPubkeyHex: keys.publicKeyHex, requiredTasknodeXWingKeyIdHex: service.xwingKeyIdHex, ...overrides,
  });
  assert.equal((await verify(good.rawEnvelopeBytes)).ok, true);
  assert.equal((await verify(good.rawEnvelopeBytes, { expectedSenderPubkeyHex: walletKeys("other").publicKeyHex })).ok, false);
  assert.equal((await verify(good.rawEnvelopeBytes, { expectedChainId: "postfiat-other" })).ok, false);
  const stranger = resolveTasknodeServiceXWingIdentity({ TASKNODE_SERVICE_XWING_SEED: "someone-else" });
  const elsewhere = await sealContextDocumentBrowser({ ...keys, chainId: CHAIN_ID, keyEpoch: 1, contextDocument: document, tasknodeXWingPublicKeyHex: stranger.xwingPublicKeyHex });
  assert.equal((await verify(elsewhere.rawEnvelopeBytes)).error, "context_tasknode_recipient_missing");
  const flipped = Uint8Array.from(good.rawEnvelopeBytes);
  flipped[flipped.length - 1] ^= 1;
  assert.equal((await verify(flipped)).ok, false);

  await assert.rejects(sealContextDocumentBrowser({ ...keys, expectedEverydayPublicKeyHex: walletKeys("other").publicKeyHex, chainId: CHAIN_ID, contextDocument: document, tasknodeXWingPublicKeyHex: service.xwingPublicKeyHex }), /did not match/);
  await assert.rejects(sealContextDocumentBrowser({ ...keys, chainId: CHAIN_ID, contextDocument: document, tasknodeXWingPublicKeyHex: "abcd" }), /Task Node encryption key is not valid/);
  await assert.rejects(sealContextDocumentBrowser({ ...keys, l1Address: "pf1234", chainId: CHAIN_ID, contextDocument: document, tasknodeXWingPublicKeyHex: service.xwingPublicKeyHex }), /Option D/);
  await assert.rejects(sealContextDocumentBrowser({ ...keys, chainId: CHAIN_ID, contextDocument: { body: "x".repeat(CONTEXT_PQ_MAX_DOCUMENT_BYTES) }, tasknodeXWingPublicKeyHex: service.xwingPublicKeyHex }), /too large/);
});

test("the shared envelope sealer still gives the document-grant envelope its own header and errors", async () => {
  const keys = walletKeys("grant");
  const dsa = ml_dsa87.keygen(Uint8Array.from(JSON.parse(keys.everydayBackupJson).seed));
  const own = await deriveDeterministicXWingKeypair({ everydayBackupJson: keys.everydayBackupJson, chainId: CHAIN_ID });
  const args = { schemaName: "pf.docs.share_grant.v1", payload: { a: 1 }, recipients: [{ xwingPublicKey: own.publicKey }], senderAccount: keys.l1Address, senderKeyEpoch: 1, signerPublicKey: dsa.publicKey, signerSecretKey: dsa.secretKey, chainId: CHAIN_ID };
  const grant = await sealPqDocGrantBrowser(args);
  assert.equal(grant.envelope.envelope_cid, grant.cid.multibaseCid);
  await assert.rejects(sealPqDocGrantBrowser({ ...args, senderAccount: "pf12" }), /pq_doc_grant_option_d_sender_required/);
  await assert.rejects(sealPqDocGrantBrowser({ ...args, signerPublicKey: new Uint8Array(4) }), /pq_doc_grant_ml_dsa_87_signer_required/);
  await assert.rejects(sealPqDocGrantBrowser({ ...args, recipients: [] }), /pq_doc_grant_recipients_required/);
  await assert.rejects(sealPqDocGrantBrowser({ ...args, recipients: [{ xwingPublicKey: new Uint8Array(3) }] }), /pq_doc_grant_xwing_pubkey_invalid:3/);
  await assert.rejects(sealPqEnvelopeBrowser({ header: { chainId: CHAIN_ID }, plaintext: new Uint8Array(1), recipients: [], signerPublicKey: dsa.publicKey, signerSecretKey: dsa.secretKey }), /pq_envelope_recipients_required/);
});

test("the browser's order digest is the id the chain files a FastPay payment under", () => {
  const keys = walletKeys("digest");
  const memo = { memo_type: "70662e707472", memo_format: "7635", memo_data: "0a240155122001f5" };
  for (const order of [
    fastPayOrder({ ownerPubkeyHex: keys.publicKeyHex, recipientPubkeyHex: walletKeys("digest-to").publicKeyHex, memo }),
    fastPayOrder({ ownerPubkeyHex: keys.publicKeyHex, recipientPubkeyHex: keys.publicKeyHex, memo: null, amount: 1 }),
  ]) {
    assert.equal(transferOrderDigest(order), fastpayTransferOrderDigestV3(order));
    assert.match(transferOrderDigest(order), /^[0-9a-f]{96}$/);
  }
});

test("Publish on the new chain: config, seal, prepare, FastPay pointer, submit; one payment, nothing sent on a mismatch", async () => {
  const previous = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  const env = { TASKNODE_DATABASE_DISABLED: "true", TASKNODE_L1_ONLY: "true", TASKNODE_L1_CHAIN_ID: CHAIN_ID, TASKNODE_SERVICE_XWING_SEED: "context-publish-l1-flow" };
  const service = resolveTasknodeServiceXWingIdentity(env);
  const pinned = new Map();
  const pinBlockImpl = async ({ bytes }) => {
    const cid = computeRawCidV1(Buffer.from(bytes));
    pinned.set(cid.multibaseCid, Buffer.from(bytes));
    return { ok: true, cid: cid.multibaseCid, cidBin: cid.cidBin, cidBinHex: cid.cidBinHex, sha256: cid.sha256Hex, sizeBytes: bytes.length };
  };

  // One account, one linked wallet, and a chain that shows a payment in a block after some reads. The wallet and the
  // server read the same chain; `serverLag` makes the server see the block a few of its own reads later.
  async function setup(label, { serviceHasKey = true, blocksUntilAnchored = 2, serverLag = 0 } = {}) {
    const accountId = `acct_ctx_l1_${seed32(label).toString("hex").slice(0, 12)}`;
    const keys = walletKeys(label);
    const own = await deriveDeterministicXWingKeypair({ everydayBackupJson: keys.everydayBackupJson, chainId: CHAIN_ID });
    await linkL1WalletToAccount({ accountId, chainId: CHAIN_ID, l1Address: keys.l1Address, everydayPubkeyHex: keys.publicKeyHex, keyEpoch: 1, xwingPubkeyHex: own.publicKeyHex, xwingKeyId: own.keyIdHex });
    const stored = new Map();
    const state = { accountId, keys, payments: [], phases: [], progress: [], disposed: 0, walletReads: 0, serverReads: 0, waits: [], unlocks: 0, tamper: null, unlockAddress: keys.l1Address, blocksUntilAnchored, serverLag,
      storage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) }, stored };
    const anchored = new Map();
    const chain = async (method, params) => {
      if (method !== "tx") return null;
      state.serverReads += 1;
      const row = anchored.get(params.tx_id);
      if (!row || state.walletReads <= state.blocksUntilAnchored || state.serverReads <= state.serverLag) throw new Error("transaction has no receipt");
      return { chain_id: CHAIN_ID, tx_id: params.tx_id, confirmed: true, receipt: { accepted: true, code: "accepted", tx_id: params.tx_id }, transaction_rows: [row] };
    };
    const request = async (path, options) => {
      const payload = JSON.parse(options.body);
      state.phases.push(payload.phase);
      const res = await contextManifestInk(payload, options.method, { accountId }, { env, pinBlockImpl, rpc: chain });
      const answer = { ok: res.status >= 200 && res.status < 300, status: res.status, body: structuredClone(res.body) };
      return state.tamper ? state.tamper(payload.phase, answer) : answer;
    };
    const createWallet = async (id) => {
      assert.equal(id, accountId);
      const wallet = {
        address: null,
        unlock: async (passphrase) => {
          state.unlocks += 1;
          if (passphrase !== "correct horse") throw new Error("Incorrect passphrase");
          wallet.address = state.unlockAddress;
          return wallet.address;
        },
        sealContextDocument: (args) => sealContextDocumentBrowser({ ...keys, expectedEverydayPublicKeyHex: keys.publicKeyHex, chainId: CHAIN_ID, keyEpoch: 1, ...args }),
        call: async (method, params) => {
          if (method === "account") return { result: { address: params.address, public_key_hex: serviceHasKey ? "ab".repeat(2592) : null } };
          assert.equal(method, "tx");
          state.walletReads += 1;
          if (!anchored.has(params.tx_id) || state.walletReads <= state.blocksUntilAnchored) throw new Error("rpc_tx_not_found");
          return { result: { confirmed: true, receipt: { accepted: true }, tx_id: params.tx_id } };
        },
        sendFastPay: async (args) => {
          const order = fastPayOrder({ ownerPubkeyHex: keys.publicKeyHex, recipientPubkeyHex: keys.publicKeyHex, memo: args.memo, amount: Number(args.amountAtoms) });
          state.payments.push({ ...args, order });
          const digest = fastpayTransferOrderDigestV3(order);
          anchored.set(digest, { accepted: true, tx_id: digest, order_hash: digest, from: keys.l1Address, to: args.to, amount: Number(args.amountAtoms), block_height: 1502, batch_kind: "fastpay", memos: [args.memo] });
          return { status: "finalized", lane: "fastpay", txId: "cd".repeat(48), certificate: { order } };
        },
        dispose: () => { state.disposed += 1; },
      };
      return wallet;
    };
    const publish = (overrides = {}) => publishContextToL1({
      accountId, passphrase: "correct horse", context: { title: "  My context  ", body: "<p>Plans</p><script>alert(1)</script>", revision: 4, wordCount: 1 },
      request, createWallet, storage: state.storage, onProgress: (step) => state.progress.push(step), wait: async (ms) => { state.waits.push(ms); }, ...overrides,
    });
    return { state, publish };
  }
  const submits = (state) => state.phases.filter((phase) => phase === "submit").length;

  try {
    const paid = await setup("paid");
    let published = null;
    const result = await paid.publish({ onPublished: (body) => { published = body; } });
    assert.equal(result.ok, true);
    assert.equal(result.phase, "submitted");
    assert.equal(result.message, "Published to PFT.");
    assert.equal(result.pointerFormat, "v5");
    assert.equal(result.blockHeight, 1502);
    assert.equal(published.cid, result.cid);
    // The wait for the block is spent on the chain: two wallet reads found nothing, the third did, and only then was
    // the server asked, once. Three requests to the publish route in all, and one payment.
    assert.deepEqual(paid.state.phases, ["config", "prepare", "submit"]);
    assert.equal(paid.state.walletReads, 3);
    assert.deepEqual(paid.state.waits, [4000, 4000]);
    assert.equal(paid.state.payments.length, 1);
    const [payment] = paid.state.payments;
    assert.equal(payment.amountAtoms, CONTEXT_ANCHOR_ATOMS);
    assert.equal(payment.to, service.serviceAccount);
    assert.equal(result.destination, service.serviceAccount);
    assert.equal(result.txHash, fastpayTransferOrderDigestV3(payment.order));
    assert.equal(payment.memo.memo_type, "70662e707472");
    assert.equal(payment.memo.memo_format, "7635");
    // What was pinned is what the wallet sealed, and Task Node reads the sanitized document from it.
    const envelope = pinned.get(result.cid);
    assert.ok(envelope);
    assert.ok(payment.memo.memo_data.includes(computeRawCidV1(envelope).cidBinHex));
    const opened = await openSealedContextPq({ rawEnvelopeBytes: envelope, recipientXWingSecretKey: service.xwingSecretKey, recipientXWingPublicKey: service.xwingPublicKey, expectedChainId: CHAIN_ID, expectedSenderAccount: paid.state.keys.l1Address, expectedSenderPubkeyHex: paid.state.keys.publicKeyHex });
    assert.equal(opened.document.title, "My context");
    assert.equal(opened.document.body_format, "html");
    assert.equal(opened.document.revision, 4);
    assert.ok(opened.document.body.includes("Plans"));
    assert.ok(!opened.document.body.includes("<script"));
    assert.deepEqual(paid.state.progress, ["Unlocking wallet", "Encrypting", "Pinning to IPFS", "Signing the pointer", "Waiting for the chain", "Recording"]);
    assert.equal(paid.state.disposed, 1);
    assert.equal(paid.state.stored.size, 0);

    // Task Node's account cannot receive FastPay: the pointer payment goes back to the sender.
    const self = await setup("self", { serviceHasKey: false, blocksUntilAnchored: 0 });
    const selfResult = await self.publish();
    assert.equal(selfResult.ok, true);
    assert.equal(self.state.payments[0].to, self.state.keys.l1Address);
    assert.deepEqual(self.state.waits, []);

    // No passphrase, a wrong one, or another wallet in this browser: nothing is prepared and nothing is paid.
    const locked = await setup("locked");
    await assert.rejects(locked.publish({ passphrase: "" }), (error) => error.code === "l1_passphrase_required");
    assert.deepEqual(locked.state.phases, []);
    await assert.rejects(locked.publish({ passphrase: "wrong" }), /Incorrect passphrase/);
    locked.state.unlockAddress = address("another-wallet");
    await assert.rejects(locked.publish(), (error) => error.code === "context_publish_wallet_mismatch");
    assert.equal(locked.state.payments.length, 0);
    assert.ok(!locked.state.phases.includes("prepare"));
    assert.equal(locked.state.disposed, 2);

    // The server answers with a pointer to something else than the wallet sealed: the wallet signs nothing.
    for (const [label, tamper] of Object.entries({
      "another cid": (body) => { body.cid = computeRawCidV1(Buffer.from("victim")).multibaseCid; },
      "a memo for another block": (body) => { body.l1Anchor.memos[0].memo_data = body.l1Anchor.memos[0].memo_data.replace(/0155122[0-9a-f]{65}/, `01551220${"7".repeat(64)}`); },
      "a memo of another type": (body) => { body.l1Anchor.memos[0].memo_type = "deadbeef"; },
    })) {
      const tampered = await setup(`tampered-${label}`);
      tampered.state.tamper = (phase, answer) => { if (phase === "prepare") tamper(answer.body); return answer; };
      await assert.rejects(tampered.publish(), (error) => error.code === "context_publish_pointer_mismatch", label);
      assert.equal(tampered.state.payments.length, 0, label);
      assert.equal(submits(tampered.state), 0, label);
      assert.equal(tampered.state.stored.size, 0, label);
    }

    // The payment does not show up in a block while the client waits: one payment, a clear "pending", the server not
    // asked at all, and the pointer remembered. The next publish of the same text records it: no wallet, no payment.
    const pending = await setup("pending", { blocksUntilAnchored: 1000 });
    await assert.rejects(pending.publish({ blockAttempts: 3 }), (error) => error.code === "context_publish_anchor_pending"
      && error.cid && error.txHash === fastpayTransferOrderDigestV3(pending.state.payments[0].order));
    assert.equal(pending.state.payments.length, 1);
    assert.equal(submits(pending.state), 0);
    assert.deepEqual(pending.state.waits, [4000, 4000]);
    assert.equal(pending.state.stored.size, 1);
    // Still not in a block: asked once, still pending, still one payment.
    await assert.rejects(pending.publish(), (error) => error.code === "context_publish_anchor_pending");
    assert.deepEqual([submits(pending.state), pending.state.payments.length, pending.state.unlocks], [1, 1, 1]);
    pending.state.blocksUntilAnchored = 0;
    const resumed = await pending.publish();
    assert.equal(resumed.ok, true);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.txHash, fastpayTransferOrderDigestV3(pending.state.payments[0].order));
    assert.deepEqual([pending.state.payments.length, pending.state.unlocks, pending.state.stored.size], [1, 1, 0]);
    // Other text than the remembered pointer was for: that pointer is dropped and the new text is published afresh.
    const edited = await setup("edited", { blocksUntilAnchored: 1000 });
    await assert.rejects(edited.publish({ blockAttempts: 1 }), (error) => error.code === "context_publish_anchor_pending");
    edited.state.blocksUntilAnchored = 0;
    const fresh = await edited.publish({ context: { title: "My context", body: "<p>Other plans</p>", revision: 5 } });
    assert.equal(fresh.resumed, undefined);
    assert.equal(edited.state.payments.length, 2);
    assert.equal(fresh.txHash, fastpayTransferOrderDigestV3(edited.state.payments[1].order));

    // The wallet sees the block before the server's own read does: the server is asked again, a few times at most.
    const lagging = await setup("lagging", { blocksUntilAnchored: 0, serverLag: 1 });
    assert.equal((await lagging.publish()).ok, true);
    assert.deepEqual([submits(lagging.state), lagging.state.waits], [2, [8000]]);
    const slow = await setup("slow", { blocksUntilAnchored: 0, serverLag: 1000 });
    await assert.rejects(slow.publish(), (error) => error.code === "context_publish_anchor_pending");
    assert.deepEqual([submits(slow.state), slow.state.payments.length, slow.state.stored.size], [3, 1, 1]);
    // Too many requests is "not yet" as well: no further request, the pointer stays remembered.
    const limited = await setup("limited", { blocksUntilAnchored: 0 });
    limited.state.tamper = (phase, answer) => (phase === "submit"
      ? { ok: false, status: 429, body: { ok: false, error: "rate_limited", message: "Too many requests. Try again after the retry window." } }
      : answer);
    await assert.rejects(limited.publish(), (error) => error.code === "context_publish_anchor_pending" && !/Too many/.test(error.message));
    assert.deepEqual([submits(limited.state), limited.state.stored.size], [1, 1]);

    // A refusal at submit that is not "not yet" stops at once and is not remembered.
    const refused = await setup("refused", { blocksUntilAnchored: 0 });
    refused.state.tamper = (phase, answer) => (phase === "submit"
      ? { ok: false, status: 409, body: { ok: false, error: "context_publish_l1_sender_mismatch", message: "On-chain L1 transaction sender does not match the caller's linked Option D wallet." } }
      : answer);
    await assert.rejects(refused.publish(), (error) => error.code === "context_publish_l1_sender_mismatch" && /sender does not match/.test(error.message));
    assert.deepEqual([submits(refused.state), refused.state.stored.size], [1, 0]);

    // The server's errors are shown as errors; its "ready" text is never one. A server that answers for the old
    // chain means this account is not on the new chain here.
    const config = await setup("config");
    config.state.tamper = (phase, answer) => (phase === "config"
      ? { ok: false, status: 409, body: { ok: false, error: "context_l1_wallet_required", message: "Link an Option D postfiat-testnet-1 wallet with an X-Wing messaging key before publishing context." } }
      : answer);
    await assert.rejects(config.publish(), (error) => error.code === "context_l1_wallet_required" && /Link an Option D/.test(error.message));
    config.state.tamper = (phase, answer) => (phase === "config"
      ? { ok: true, status: 200, body: { ok: true, phase: "config", protocol: "legacy_v4", tasknodeEncryptionPubkey: "ED00", message: "Context publishing is ready." } }
      : answer);
    await assert.rejects(config.publish(), (error) => error.code === "context_publish_mode_mismatch" && !/ready/.test(error.message));
    assert.equal(config.state.payments.length, 0);
  } finally {
    if (previous === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = previous;
  }
});
