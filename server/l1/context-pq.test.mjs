import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CONTENT_KIND,
  MAX_PAYMENT_MEMO_DATA_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  POINTER_FLAG,
  POINTER_MEMO_FORMAT_V5_HEX,
  POINTER_MEMO_TYPE_HEX,
  POINTER_TARGET,
  SIGNATURE_ALGORITHM,
  computeRawCidV1,
  decodeAnyPointerMemo,
  decodeEnvelopeRaw,
  decodeXWingEncryptionHeader,
  encodeXWingEncryptionHeader,
  generateMlDsa87Keypair,
  generateXWingKeypair,
  signEnvelopeMlDsa87,
} from "./message-protocol.js";
import {
  CONTEXT_PQ_SCHEMA_NAME,
  fetchAndOpenContextDocumentPq,
  openSealedContextPq,
  publishContextDocumentPq,
  resolveTasknodeServiceXWingIdentity,
  sealContextDocumentPq,
} from "./context-pq.js";
import { verifyRawCidv1Block } from "../context-ipfs.js";
import { contextManifestInk } from "../context-publish.js";
import {
  delinkL1WalletFromAccount,
  linkL1WalletToAccount,
} from "../repositories/account-wallets.js";

const CHAIN_ID = "postfiat-testnet-1";

function seed32(label) {
  return createHash("sha256").update(`context-pq-test:${label}`, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`context-pq-addr:${label}`, "utf8").digest("hex")}`;
}

function createMemoryRawIpfs() {
  const blocks = new Map();
  return {
    blocks,
    async pinBlockImpl({ bytes }) {
      const buf = Buffer.from(bytes);
      const cid = computeRawCidV1(buf);
      blocks.set(cid.multibaseCid, buf);
      return {
        ok: true,
        provider: "memory_raw_cidv1",
        cid: cid.multibaseCid,
        cidBin: cid.cidBin,
        cidBinHex: cid.cidBinHex,
        sha256: cid.sha256Hex,
        sizeBytes: buf.length,
      };
    },
    async fetchBlockImpl({ cid }) {
      const buf = blocks.get(cid);
      if (!buf) return { ok: false, status: 404, error: "ipfs_raw_fetch_failed" };
      const verified = verifyRawCidv1Block(buf, cid);
      if (!verified.ok) return { ok: false, status: 502, error: verified.error };
      return { ok: true, status: 200, ...verified, bytes: buf };
    },
  };
}

test("Single-block PQ Context Doc seals, pins CIDv1 raw, encodes pf.ptr v5 memo, fetches and opens cleanly", async () => {
  const ipfs = createMemoryRawIpfs();
  const userAddr = optionDAddr("alice-context");
  const userDsa = generateMlDsa87Keypair(seed32("alice-mldsa87"), { account: userAddr });
  const userXWing = generateXWingKeypair(seed32("alice-xwing"));
  const tasknodeAddr = optionDAddr("tasknode-svc");
  const tasknodeXWing = generateXWingKeypair(seed32("tasknode-xwing"));
  const contextDoc = {
    title: "Alice Context v5",
    body: "Quantum-resistant Post Fiat Task Node context document.",
    revision: 7,
    wordCount: 7,
  };

  const published = await publishContextDocumentPq({
    contextDocument: contextDoc,
    contextId: "ctx_alice_single_01",
    chainId: CHAIN_ID,
    senderAccount: userAddr,
    signerPublicKey: userDsa.publicKey,
    signerSecretKey: userDsa.secretKey,
    recipients: [
      { account: userAddr, xwingPublicKey: userXWing.publicKey },
      { account: tasknodeAddr, xwingPublicKey: tasknodeXWing.publicKey },
    ],
    pinBlockImpl: ipfs.pinBlockImpl,
  });

  assert.equal(published.ok, true);
  assert.equal(published.mode, "single");
  assert.equal(published.chunkCids.length, 0);
  assert.equal(published.memo.memo_type, POINTER_MEMO_TYPE_HEX);
  assert.equal(published.memo.memo_format, POINTER_MEMO_FORMAT_V5_HEX);
  assert.equal(published.memo.memo_data, published.memo.memo_data.toLowerCase());
  assert.ok(published.memo.byteLength <= MAX_PAYMENT_MEMO_DATA_BYTES);

  const decodedMemo = decodeAnyPointerMemo(published.memo);
  assert.equal(decodedMemo.version, "v5");
  assert.equal(decodedMemo.cid, published.cid);
  assert.equal(decodedMemo.kind, CONTENT_KIND.CONTEXT);
  assert.equal(decodedMemo.target, POINTER_TARGET.CONTENT_BLOB);
  assert.equal(decodedMemo.contextId, "ctx_alice_single_01");
  assert.equal(decodedMemo.schemaName, CONTEXT_PQ_SCHEMA_NAME);
  assert.equal((decodedMemo.flags & POINTER_FLAG.PRIVATE) !== 0, true);
  assert.equal((decodedMemo.flags & POINTER_FLAG.MULTIPART) === 0, true);

  // Task Node decrypts and verifies Option D ML-DSA-87 + cek_commitment
  const openedByTasknode = await fetchAndOpenContextDocumentPq({
    pointerMemo: published.memo,
    fetchBlockImpl: ipfs.fetchBlockImpl,
    recipientXWingSecretKey: tasknodeXWing.secretKey,
    recipientXWingPublicKey: tasknodeXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: userAddr,
    resolveEverydayKey: async (addr) => (addr === userAddr ? { publicKeyHex: userDsa.publicKeyHex, keyEpoch: 1 } : null),
  });
  assert.equal(openedByTasknode.ok, true);
  assert.equal(openedByTasknode.mode, "single");
  assert.equal(openedByTasknode.signatureAlgorithm, SIGNATURE_ALGORITHM.ML_DSA_87);
  assert.equal(openedByTasknode.document.schema, CONTEXT_PQ_SCHEMA_NAME);
  assert.equal(openedByTasknode.document.title, contextDoc.title);
  assert.equal(openedByTasknode.document.body, contextDoc.body);
  assert.equal(openedByTasknode.cekCommitmentHex.length, 64);

  // User also decrypts their own copy
  const openedByUser = await fetchAndOpenContextDocumentPq({
    cid: published.cid,
    fetchBlockImpl: ipfs.fetchBlockImpl,
    recipientXWingSecretKey: userXWing.secretKey,
    recipientXWingPublicKey: userXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderPubkeyHex: userDsa.publicKeyHex,
  });
  assert.equal(openedByUser.document.revision, 7);
});

test("Multi-chunk (> 1 MiB) PQ Context Doc automatically uses Manifest, pins raw blocks, and round-trips", async () => {
  const ipfs = createMemoryRawIpfs();
  const userAddr = optionDAddr("bob-large-context");
  const userDsa = generateMlDsa87Keypair(seed32("bob-mldsa87"), { account: userAddr });
  const tasknodeXWing = generateXWingKeypair(seed32("tasknode-large-xwing"));

  // > 1 MiB payload (~1.25 MiB) triggers automatic Manifest chunking
  const largeBody = "PostFiatContextChunk-".repeat(62_500);
  assert.ok(Buffer.byteLength(largeBody, "utf8") > MAX_SINGLE_ENVELOPE_BYTES);

  const published = await publishContextDocumentPq({
    contextDocument: {
      title: "Large Multi-Chunk Context",
      body: largeBody,
      revision: 12,
    },
    contextId: "ctx_bob_multipart_01",
    chainId: CHAIN_ID,
    senderAccount: userAddr,
    signerPublicKey: userDsa.publicKey,
    signerSecretKey: userDsa.secretKey,
    recipients: [{ account: optionDAddr("tasknode-svc"), xwingPublicKey: tasknodeXWing.publicKey }],
    pinBlockImpl: ipfs.pinBlockImpl,
  });

  assert.equal(published.mode, "manifest");
  assert.equal(published.chunkCids.length, 2);
  assert.equal(published.pointer.target, POINTER_TARGET.MANIFEST);
  assert.equal((published.pointer.flags & POINTER_FLAG.MULTIPART) !== 0, true);
  assert.ok(published.memo.byteLength <= MAX_PAYMENT_MEMO_DATA_BYTES);

  // Every pinned block (root + chunks) is <= 1 MiB
  for (const buf of ipfs.blocks.values()) {
    assert.ok(buf.length <= MAX_SINGLE_ENVELOPE_BYTES);
  }

  const opened = await fetchAndOpenContextDocumentPq({
    pointerMemo: published.memo,
    fetchBlockImpl: ipfs.fetchBlockImpl,
    recipientXWingSecretKey: tasknodeXWing.secretKey,
    recipientXWingPublicKey: tasknodeXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: userAddr,
    expectedSenderPubkeyHex: userDsa.publicKeyHex,
  });
  assert.equal(opened.mode, "manifest");
  assert.equal(opened.manifest.chunks.length, 2);
  assert.equal(opened.document.title, "Large Multi-Chunk Context");
  assert.equal(opened.document.body, largeBody);

  // Tampering a single byte in chunk 1 is rejected by zero-trust CIDv1 verification
  const tamperedChunkCid = published.chunkCids[1];
  const tamperedBuf = Buffer.from(ipfs.blocks.get(tamperedChunkCid));
  tamperedBuf[16] ^= 0xff;
  ipfs.blocks.set(tamperedChunkCid, tamperedBuf);
  await assert.rejects(
    () => fetchAndOpenContextDocumentPq({
      pointerMemo: published.memo,
      fetchBlockImpl: ipfs.fetchBlockImpl,
      recipientXWingSecretKey: tasknodeXWing.secretKey,
      recipientXWingPublicKey: tasknodeXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: userDsa.publicKeyHex,
    }),
    /ipfs_cidv1_raw_digest_mismatch/
  );
});

test("PQ Context Doc rejects root tamper, cek_commitment tamper, and wrong everyday key", async () => {
  const ipfs = createMemoryRawIpfs();
  const userAddr = optionDAddr("carol-tamper");
  const userDsa = generateMlDsa87Keypair(seed32("carol-mldsa87"), { account: userAddr });
  const wrongDsa = generateMlDsa87Keypair(seed32("mallory-mldsa87"), { account: userAddr });
  const tasknodeXWing = generateXWingKeypair(seed32("tasknode-tamper-xwing"));

  const published = await publishContextDocumentPq({
    contextDocument: { title: "Integrity", body: "immutable content" },
    contextId: "ctx_carol_tamper",
    chainId: CHAIN_ID,
    senderAccount: userAddr,
    signerPublicKey: userDsa.publicKey,
    signerSecretKey: userDsa.secretKey,
    recipients: [{ xwingPublicKey: tasknodeXWing.publicKey }],
    pinBlockImpl: ipfs.pinBlockImpl,
  });

  // Wrong everyday pubkey rejected
  await assert.rejects(
    () => fetchAndOpenContextDocumentPq({
      pointerMemo: published.memo,
      fetchBlockImpl: ipfs.fetchBlockImpl,
      recipientXWingSecretKey: tasknodeXWing.secretKey,
      recipientXWingPublicKey: tasknodeXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: wrongDsa.publicKeyHex,
    }),
    /sender_pubkey_mismatch/
  );

  // Tampered cek_commitment (even re-signed by sender) is rejected
  const rawEnv = decodeEnvelopeRaw(published.sealed.rawEnvelopeBytes);
  const encHdr = decodeXWingEncryptionHeader(rawEnv.encryptionHeaderBytes);
  const badCommitment = Buffer.from(encHdr.cekCommitment);
  badCommitment[0] ^= 0x5a;
  const resigned = signEnvelopeMlDsa87({
    version: 1,
    headerBytes: rawEnv.headerBytes,
    encryptionHeaderBytes: encodeXWingEncryptionHeader({ ...encHdr, cekCommitment: badCommitment }),
    bodyBytes: rawEnv.bodyBytes,
    publicKey: userDsa.publicKey,
    secretKey: userDsa.secretKey,
  });
  await assert.rejects(
    () => openSealedContextPq({
      rawEnvelopeBytes: resigned.rawEnvelopeBytes,
      recipientXWingSecretKey: tasknodeXWing.secretKey,
      recipientXWingPublicKey: tasknodeXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: userDsa.publicKeyHex,
    }),
    /envelope_cek_commitment_mismatch/
  );

  // Corrupted root block in IPFS fails CIDv1 SHA-256 verification
  const rootBuf = Buffer.from(ipfs.blocks.get(published.cid));
  rootBuf[rootBuf.length - 1] ^= 0x01;
  ipfs.blocks.set(published.cid, rootBuf);
  await assert.rejects(
    () => fetchAndOpenContextDocumentPq({
      pointerMemo: published.memo,
      fetchBlockImpl: ipfs.fetchBlockImpl,
      recipientXWingSecretKey: tasknodeXWing.secretKey,
      recipientXWingPublicKey: tasknodeXWing.publicKey,
      expectedChainId: CHAIN_ID,
      expectedSenderPubkeyHex: userDsa.publicKeyHex,
    }),
    /ipfs_cidv1_raw_digest_mismatch/
  );
});

test("contextManifestInk uses PQ Option D pf.msg.v1/pf.ptr v5 when L1 wallet is linked or TASKNODE_L1_ONLY=true", async () => {
  const prevDbDisabled = process.env.TASKNODE_DATABASE_DISABLED;
  process.env.TASKNODE_DATABASE_DISABLED = "true";
  const accountId = `acct_ctx_pq_${createHash("sha256").update("ctx-ink-test").digest("hex").slice(0, 12)}`;
  const userAddr = optionDAddr("ink-option-d");
  const userDsa = generateMlDsa87Keypair(seed32("ink-mldsa87"), { account: userAddr });
  const userXWing = generateXWingKeypair(seed32("ink-xwing"));
  const testEnv = {
    TASKNODE_DATABASE_DISABLED: "true",
    TASKNODE_L1_ONLY: "true",
    TASKNODE_L1_CHAIN_ID: CHAIN_ID,
    TASKNODE_SERVICE_XWING_SEED: "unit-test-service-pq-seed-context",
  };
  const servicePq = resolveTasknodeServiceXWingIdentity(testEnv);
  const ipfs = createMemoryRawIpfs();

  try {
    // TASKNODE_L1_ONLY=true without a linked L1 wallet fails closed with 409
    const missingRes = await contextManifestInk({ phase: "config" }, "POST", { accountId }, { env: testEnv });
    assert.equal(missingRes.status, 409);
    assert.equal(missingRes.body.error, "context_l1_wallet_required");

    // Link Option D L1 wallet + X-Wing key
    const linked = await linkL1WalletToAccount({
      accountId,
      chainId: CHAIN_ID,
      l1Address: userAddr,
      everydayPubkeyHex: userDsa.publicKeyHex,
      keyEpoch: 1,
      xwingPubkeyHex: userXWing.publicKey.toString("hex"),
      xwingKeyId: userXWing.keyIdHex,
    });
    assert.equal(linked.ok, true);

    // 1. config phase returns PQ X-Wing config + v5 pointer metadata
    const cfg = await contextManifestInk({ phase: "config" }, "POST", { accountId }, { env: testEnv });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.protocol, "pf.msg.v1");
    assert.equal(cfg.body.pointerFormat, "v5");
    assert.equal(cfg.body.tasknodeXWingPubkeyHex, servicePq.xwingPublicKeyHex);
    assert.equal(cfg.body.tasknodeXWingKeyId, servicePq.xwingKeyIdHex);

    // 2. prepare phase verifies uploaded Option D envelope, pins CIDv1 raw block, and returns pf.ptr v5 memo
    const sealed = await sealContextDocumentPq({
      contextDocument: { title: "Anchored Context", body: "Verified Option D context doc" },
      contextId: "ctx_ink_01",
      chainId: CHAIN_ID,
      senderAccount: userAddr,
      signerPublicKey: userDsa.publicKey,
      signerSecretKey: userDsa.secretKey,
      recipients: [
        { account: userAddr, xwingPublicKey: userXWing.publicKey },
        { account: servicePq.serviceAccount, xwingPublicKey: servicePq.xwingPublicKey },
      ],
    });
    const prepared = await contextManifestInk(
      {
        phase: "prepare",
        title: "Anchored Context",
        body: "Verified Option D context doc",
        pqEnvelopeBase64: sealed.rawEnvelopeBytes.toString("base64"),
      },
      "POST",
      { accountId },
      { env: testEnv, pinBlockImpl: ipfs.pinBlockImpl }
    );
    assert.equal(prepared.status, 200);
    assert.equal(prepared.body.protocol, "pf.msg.v1");
    assert.equal(prepared.body.pointerFormat, "v5");
    assert.equal(prepared.body.cid, sealed.cid.multibaseCid);
    assert.equal(prepared.body.memo.memo_type, POINTER_MEMO_TYPE_HEX);
    assert.equal(prepared.body.memo.memo_format, POINTER_MEMO_FORMAT_V5_HEX);
    assert.equal(prepared.body.l1Anchor.fromAddress, userAddr);

    // 3. submit phase fails closed without L1 RPC, and succeeds only with chain-verified TxFinalityReport
    const l1TxHash = createHash("sha256").update("l1-context-anchor-tx-1").digest("hex");
    const unverified = await contextManifestInk(
      {
        phase: "submit",
        cid: prepared.body.cid,
        txHash: l1TxHash,
        blockHeight: 4201,
        pointer: prepared.body.pointer,
        context: prepared.body.context,
      },
      "POST",
      { accountId },
      { env: testEnv }
    );
    assert.equal(unverified.status, 503);
    assert.equal(unverified.body.error, "context_publish_l1_verification_unavailable");

    const mockL1Rpc = async (method, params) => {
      assert.equal(method, "tx");
      assert.equal(params.tx_id, l1TxHash);
      return {
        schema: "postfiat.tx_finality_report.v1",
        chain_id: CHAIN_ID,
        tx_id: l1TxHash,
        confirmed: true,
        receipt: { accepted: true, code: "accepted" },
        block: { header: { height: 4209 } },
        transaction_rows: [
          {
            tx_id: l1TxHash,
            block_height: 4209,
            transaction_index: 0,
            transaction_kind: "payment_v2",
            from: userAddr,
            to: servicePq.serviceAccount,
            amount: 1,
            fee: 100,
            sequence: 1,
            memos: [
              {
                memo_type: prepared.body.memo.memo_type,
                memo_format: prepared.body.memo.memo_format,
                memo_data: prepared.body.memo.memo_data,
              },
            ],
            accepted: true,
            receipt_code: "accepted",
          },
        ],
      };
    };
    const submitted = await contextManifestInk(
      {
        phase: "submit",
        cid: prepared.body.cid,
        txHash: l1TxHash,
        blockHeight: 999999,
        pointer: prepared.body.pointer,
        context: prepared.body.context,
      },
      "POST",
      { accountId },
      { env: testEnv, rpc: mockL1Rpc }
    );
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.protocol, "pf.msg.v1");
    assert.equal(submitted.body.pointerFormat, "v5");
    assert.equal(submitted.body.txHash, l1TxHash);
    assert.equal(submitted.body.blockHeight, 4209);
  } finally {
    await delinkL1WalletFromAccount({ accountId, chainId: CHAIN_ID }).catch(() => {});
    if (prevDbDisabled === undefined) delete process.env.TASKNODE_DATABASE_DISABLED;
    else process.env.TASKNODE_DATABASE_DISABLED = prevDbDisabled;
  }
});
