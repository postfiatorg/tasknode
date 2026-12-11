import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { discoverMigrationNames } from "../db/migrate.js";
import { handleAccountRoute } from "../account-routes.js";
import { computeDagPbCidV0, unpinIpfsCid } from "../context-ipfs.js";
import { encryptTasknodePayload, tasknodeServiceIdentityFromEnv } from "../task-payloads.js";
import {
  __resetHistoryPortCheckpointsForTests,
  buildAndPinHistoryArchive,
  collectAccountLegacyHistory,
  confirmHistoryPortAnchor,
  createInMemoryHistoryPortStore,
  getAccountHistoryPortStatus,
  HISTORY_ARCHIVE_SCHEMA,
  readAndVerifyHistoryArchive,
  runAccountHistoryPort,
  unpinVerifiedLegacyBlobs,
} from "./history-port.js";
import {
  MAX_PAYMENT_MEMO_DATA_BYTES,
  MAX_SINGLE_ENVELOPE_BYTES,
  POINTER_FLAG,
  POINTER_TARGET,
  computeRawCidV1,
  decodeAnyPointerMemo,
  decodeEnvelopeRaw,
  decodeXWingEncryptionHeader,
  encodeEnvelope,
  encodeXWingEncryptionHeader,
  generateMlDsa87Keypair,
  generateXWingKeypair,
  signEnvelopeMlDsa87,
} from "./message-protocol.js";

const CHAIN_ID = "postfiat-testnet-1";

function seed32(label) {
  return createHash("sha256").update(label, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(label, "utf8").digest("hex")}`;
}

function txHash64(label) {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

function txHash96(label) {
  return createHash("sha384").update(label, "utf8").digest("hex");
}

function createMemoryRawIpfs() {
  const blocks = new Map();
  let pinCalls = 0;
  return {
    blocks,
    get pinCalls() {
      return pinCalls;
    },
    async pinBlockFn({ bytes }) {
      pinCalls += 1;
      const buf = Buffer.from(bytes);
      const computed = computeRawCidV1(buf);
      blocks.set(computed.multibaseCid, buf);
      return {
        ok: true,
        provider: "memory_raw",
        cid: computed.multibaseCid,
        cidBin: computed.cidBin,
        cidBinHex: computed.cidBinHex,
        sha256: computed.sha256Hex,
        sizeBytes: buf.length,
      };
    },
    async fetchBlockFn({ cid }) {
      const buf = blocks.get(cid);
      if (!buf) return { ok: false, error: "not_found" };
      return { ok: true, cid, bytes: buf };
    },
  };
}

function createTestIdentities(tag = "default") {
  const userAddress = optionDAddr(`user:${tag}`);
  const serviceAddress = optionDAddr(`service:${tag}`);
  const userXWing = generateXWingKeypair(seed32(`user-xwing:${tag}`));
  const serviceXWing = generateXWingKeypair(seed32(`service-xwing:${tag}`));
  const serviceDsa = generateMlDsa87Keypair(seed32(`service-mldsa87:${tag}`), { account: serviceAddress });
  return {
    userAddress,
    serviceAddress,
    userXWing,
    serviceXWing,
    serviceSigner: {
      account: serviceAddress,
      publicKey: serviceDsa.publicKey,
      secretKey: serviceDsa.secretKey,
      publicKeyHex: serviceDsa.publicKeyHex,
    },
  };
}

function makeFakeRes() {
  const state = { status: 0, body: null, headers: {} };
  return {
    state,
    json(_res, status, body, headers = {}) {
      state.status = status;
      state.body = body;
      state.headers = headers;
    },
  };
}

test("migration 183_account_history_port_checkpoints.sql is discovered and defines idempotent checkpoint schema", async () => {
  const names = await discoverMigrationNames();
  assert.ok(names.includes("183_account_history_port_checkpoints.sql"));
  const sql = await readFile(
    new URL("../db/migrations/183_account_history_port_checkpoints.sql", import.meta.url),
    "utf8"
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS account_history_port_checkpoints/i);
  assert.match(sql, /CHECK \(status IN \('pending', 'pinned', 'anchored', 'unpinned', 'failed'\)\)/i);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS account_history_port_checkpoints_idempotent_idx/i);
  assert.match(sql, /ON account_history_port_checkpoints \(account_id, provenance_hash\)/i);
});

test("collectAccountLegacyHistory gathers context/task/clientDocs, decrypts readable v4 blobs, and skips unreachable blobs cleanly", async () => {
  const env = { TASKNODE_SERVICE_SEED: "sEd7historyPortUnitSeedForTesting1234" };
  const serviceIdentity = await tasknodeServiceIdentityFromEnv(env);
  assert.ok(serviceIdentity?.publicKeyBase64);

  const encryptedTaskBlob = await encryptTasknodePayload({
    plaintext: JSON.stringify({
      schema: "pf.task.update.v1",
      task_id: "task_1",
      wallet_address: "rLegacyUserWallet1111111111111111",
      summary: "Shipped L1 cutover",
    }),
    recipientPublicKeys: [serviceIdentity.publicKeyBase64],
  });
  const encryptedTaskBytes = Buffer.from(JSON.stringify(encryptedTaskBlob), "utf8");
  const legacyCtxPayload = { title: "Context v1", body: "Alpha focus" };
  const legacyCtxBytes = Buffer.from(JSON.stringify(legacyCtxPayload), "utf8");

  const cidReadable = computeDagPbCidV0(encryptedTaskBytes);
  const cidUnreachable = "QmT5NvUtoM5nWFfrQdVrFtvGfKFmG7AHE8P34isapyhCxX";
  const cidLegacyCtx = computeDagPbCidV0(legacyCtxBytes);

  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_collect: { address: "rLegacyUserWallet1111111111111111" } },
    contextHistoryByAccount: {
      acct_collect: {
        contextUpdates: [
          {
            cid: cidLegacyCtx,
            contextId: "ctx_v1",
            txHash: txHash64("legacy-ctx-tx"),
            createdAt: "2026-08-01T10:00:00.000Z",
            version: 1,
            wordCount: 420,
          },
        ],
        taskEvents: [
          {
            cid: cidReadable,
            eventId: "ev_1",
            taskId: "task_1",
            txHash: txHash64("legacy-task-tx-1"),
            createdAt: "2026-08-02T10:00:00.000Z",
            title: "Ship L1 cutover",
            status: "rewarded",
          },
          {
            cid: cidUnreachable,
            eventId: "ev_2",
            taskId: "task_2",
            txHash: txHash64("legacy-task-tx-2"),
            createdAt: "2026-08-03T10:00:00.000Z",
            title: "Ancient offline blob",
            status: "rewarded",
          },
        ],
      },
    },
  });

  const collected = await collectAccountLegacyHistory("acct_collect", {
    store,
    env,
    clientDocs: [
      {
        id: "doc_private_1",
        title: "Personal research notes",
        timestamp: "2026-08-04T12:00:00.000Z",
        content: "Private browser-decrypted prompt library notes",
      },
    ],
    fetchIpfsJsonFn: async ({ cid }) => {
      if (cid === cidReadable) return { ok: true, cid, payload: encryptedTaskBlob, rawBytes: encryptedTaskBytes, cidVerified: true };
      if (cid === cidLegacyCtx) return { ok: true, cid, payload: legacyCtxPayload, rawBytes: legacyCtxBytes, cidVerified: true };
      return { ok: false, error: "gateway_timeout" };
    },
  });

  assert.equal(collected.sourceWallet, "rLegacyUserWallet1111111111111111");
  assert.equal(collected.counts.context, 1);
  assert.equal(collected.counts.task, 2);
  assert.equal(collected.counts.doc, 1);
  assert.equal(collected.counts.total, 4);
  assert.equal(collected.counts.legacyCidCount, 3);
  assert.equal(collected.counts.skippedHydrationCount, 1);

  const readableItem = collected.items.find((entry) => entry.priorCidV4 === cidReadable);
  assert.equal(readableItem.content.hydrationStatus, "decrypted");
  assert.equal(readableItem.content.payload.summary, "Shipped L1 cutover");

  const unreachableItem = collected.items.find((entry) => entry.priorCidV4 === cidUnreachable);
  assert.equal(unreachableItem.content.hydrationStatus, "metadata_only_unreachable");
  assert.equal(unreachableItem.content.hydrationError, "gateway_timeout");

  // Re-collecting the same data yields the exact same deterministic provenanceHash.
  const collectedAgain = await collectAccountLegacyHistory("acct_collect", {
    store,
    env,
    clientDocs: [
      {
        id: "doc_private_1",
        title: "Personal research notes",
        timestamp: "2026-08-04T12:00:00.000Z",
        content: "Private browser-decrypted prompt library notes",
      },
    ],
    fetchIpfsJsonFn: async ({ cid }) => {
      if (cid === cidReadable) return { ok: true, cid, payload: encryptedTaskBlob, rawBytes: encryptedTaskBytes, cidVerified: true };
      if (cid === cidLegacyCtx) return { ok: true, cid, payload: legacyCtxPayload, rawBytes: legacyCtxBytes, cidVerified: true };
      return { ok: false, error: "gateway_timeout" };
    },
  });
  assert.equal(collectedAgain.provenanceHash, collected.provenanceHash);
});

test("single-block archive (<= 1 MiB) seals, pins, verifies CIDv1 + ML-DSA-87 + cek_commitment, and round-trips", async () => {
  const ids = createTestIdentities("single");
  const ipfs = createMemoryRawIpfs();
  const items = [
    {
      kind: "context",
      id: "ctx_1",
      timestamp: "2026-08-01T00:00:00.000Z",
      priorCidV4: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
      priorTxHash: txHash64("tx-1"),
      content: { title: "My Context", body: "Focus on Post Fiat L1." },
    },
    {
      kind: "task",
      id: "task_1",
      timestamp: "2026-08-02T00:00:00.000Z",
      priorCidV4: "QmT5NvUtoM5nWFfrQdVrFtvGfKFmG7AHE8P34isapyhCxX",
      priorTxHash: txHash64("tx-2"),
      content: { title: "Build history port", status: "rewarded", pft: 2500 },
    },
  ];

  const built = await buildAndPinHistoryArchive({
    accountId: "acct_single",
    sourceWallet: "rLegacySingle1111111111111111111",
    targetL1Address: ids.userAddress,
    recipientXWingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
    items,
    legacyCids: items.map((i) => i.priorCidV4),
    chainId: CHAIN_ID,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    tasknodeXWingPublicKey: ids.serviceXWing.publicKey,
    tasknodeAccount: ids.serviceAddress,
  });

  assert.equal(built.mode, "single");
  assert.equal(built.chunkCids.length, 0);
  assert.equal(built.recipientPolicy, "user_and_tasknode_service");
  assert.ok(built.rawEnvelopeBytesLength <= MAX_SINGLE_ENVELOPE_BYTES);
  assert.ok(built.memo.byteLength <= MAX_PAYMENT_MEMO_DATA_BYTES);

  const decodedPtr = decodeAnyPointerMemo({
    memo_type: built.memo.memo_type,
    memo_format: built.memo.memo_format,
    memo_data: built.pointerV5MemoHex,
  });
  assert.equal(decodedPtr.version, "v5");
  assert.equal(decodedPtr.cid, built.manifestCid);
  assert.equal(decodedPtr.cidBin.length, 36);
  assert.equal(decodedPtr.target, POINTER_TARGET.CONTENT_BLOB);
  assert.equal(Boolean(decodedPtr.flags & POINTER_FLAG.PRIVATE), true);

  // User decrypts and verifies full round-trip with zero postfiatd dependency.
  const restoredByUser = await readAndVerifyHistoryArchive({
    manifestCid: built.manifestCid,
    pointerMemo: built.memo,
    fetchBlockFn: ipfs.fetchBlockFn,
    recipientXWingSecretKey: ids.userXWing.secretKey,
    recipientXWingPublicKey: ids.userXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ids.serviceAddress,
    expectedSenderPubkeyHex: ids.serviceSigner.publicKeyHex,
  });
  assert.equal(restoredByUser.ok, true);
  assert.equal(restoredByUser.mode, "single");
  assert.equal(restoredByUser.archive.schema, HISTORY_ARCHIVE_SCHEMA);
  assert.equal(restoredByUser.archive.items.length, 2);
  assert.equal(restoredByUser.archive.items[0].content.body, "Focus on Post Fiat L1.");

  // Task Node service key can also decrypt Task/Context-only archive per Pillar 2.
  const restoredByService = await readAndVerifyHistoryArchive({
    manifestCid: built.manifestCid,
    fetchBlockFn: ipfs.fetchBlockFn,
    recipientXWingSecretKey: ids.serviceXWing.secretKey,
    recipientXWingPublicKey: ids.serviceXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ids.serviceAddress,
    expectedSenderPubkeyHex: ids.serviceSigner.publicKeyHex,
  });
  assert.equal(restoredByService.archive.items.length, 2);
});

test("multi-chunk Manifest (> 1 MiB) pins raw CIDv1 chunks + signed Manifest and restores 100% identically", async () => {
  const ids = createTestIdentities("manifest");
  const ipfs = createMemoryRawIpfs();

  // Create ~1.35 MiB of archive plaintext so it genuinely exceeds the 1 MiB single-block ceiling.
  const largeBody = "postfiat-v5-pq-history-block-".repeat(48_000);
  assert.ok(Buffer.byteLength(largeBody, "utf8") > MAX_SINGLE_ENVELOPE_BYTES);

  const items = [
    {
      kind: "context",
      id: "ctx_big_1",
      timestamp: "2026-08-05T00:00:00.000Z",
      priorCidV4: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
      priorTxHash: txHash64("big-tx-1"),
      content: { title: "Large Context Archive", body: largeBody },
    },
    {
      kind: "doc",
      id: "doc_user_only_1",
      timestamp: "2026-08-06T00:00:00.000Z",
      priorCidV4: "",
      priorTxHash: "",
      content: { title: "User-only secret note", body: "Strictly encrypted to user X-Wing key only." },
    },
  ];

  const built = await buildAndPinHistoryArchive({
    accountId: "acct_manifest",
    sourceWallet: "rLegacyBig111111111111111111111",
    targetL1Address: ids.userAddress,
    recipientXWingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
    items,
    legacyCids: ["QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG"],
    chainId: CHAIN_ID,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    tasknodeXWingPublicKey: ids.serviceXWing.publicKey,
    tasknodeAccount: ids.serviceAddress,
  });

  assert.equal(built.mode, "manifest");
  assert.equal(built.recipientPolicy, "user_only");
  assert.ok(built.chunkCids.length >= 2, `expected >= 2 chunks, got ${built.chunkCids.length}`);
  assert.equal(ipfs.blocks.size, built.chunkCids.length + 1);
  for (const chunkCid of built.chunkCids) {
    const chunkBuf = ipfs.blocks.get(chunkCid);
    assert.ok(chunkBuf.length <= MAX_SINGLE_ENVELOPE_BYTES);
    assert.equal(computeRawCidV1(chunkBuf).multibaseCid, chunkCid);
  }

  const decodedPtr = decodeAnyPointerMemo({
    memo_type: built.memo.memo_type,
    memo_format: built.memo.memo_format,
    memo_data: built.pointerV5MemoHex,
  });
  assert.equal(decodedPtr.target, POINTER_TARGET.MANIFEST);
  assert.equal(Boolean(decodedPtr.flags & POINTER_FLAG.PRIVATE), true);
  assert.equal(Boolean(decodedPtr.flags & POINTER_FLAG.MULTIPART), true);

  // Full round-trip restore by user succeeds.
  const restored = await readAndVerifyHistoryArchive({
    manifestCid: built.manifestCid,
    pointerMemo: built.memo,
    fetchBlockFn: ipfs.fetchBlockFn,
    recipientXWingSecretKey: ids.userXWing.secretKey,
    recipientXWingPublicKey: ids.userXWing.publicKey,
    expectedChainId: CHAIN_ID,
    expectedSenderAccount: ids.serviceAddress,
    expectedSenderPubkeyHex: ids.serviceSigner.publicKeyHex,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.mode, "manifest");
  assert.deepEqual(restored.chunkCids, built.chunkCids);
  assert.equal(restored.archive.items.length, 2);
  assert.equal(restored.archive.items.find((i) => i.id === "ctx_big_1").content.body, largeBody);
  assert.equal(
    restored.archive.items.find((i) => i.id === "doc_user_only_1").content.body,
    "Strictly encrypted to user X-Wing key only."
  );

  // Pillar 2: Task Node service key MUST NOT be able to decrypt an archive containing user-only docs.
  await assert.rejects(
    () =>
      readAndVerifyHistoryArchive({
        manifestCid: built.manifestCid,
        fetchBlockFn: ipfs.fetchBlockFn,
        recipientXWingSecretKey: ids.serviceXWing.secretKey,
        recipientXWingPublicKey: ids.serviceXWing.publicKey,
        expectedChainId: CHAIN_ID,
        expectedSenderAccount: ids.serviceAddress,
        expectedSenderPubkeyHex: ids.serviceSigner.publicKeyHex,
      }),
    /envelope_recipient_wrap_not_found/
  );

  // Explicit includeTasknodeReader: true with user-only docs fails closed.
  await assert.rejects(
    () =>
      buildAndPinHistoryArchive({
        accountId: "acct_manifest",
        targetL1Address: ids.userAddress,
        recipientXWingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
        items,
        chainId: CHAIN_ID,
        pinBlockFn: ipfs.pinBlockFn,
        serviceSigner: ids.serviceSigner,
        includeTasknodeReader: true,
        tasknodeXWingPublicKey: ids.serviceXWing.publicKey,
      }),
    (err) => err?.status === 400 && err?.code === "pillar2_tasknode_reader_forbidden_for_user_docs"
  );

  // Tampered chunk block fails CIDv1 verification!
  const tamperedChunkCid = built.chunkCids[0];
  const originalChunk = Buffer.from(ipfs.blocks.get(tamperedChunkCid));
  const corruptedChunk = Buffer.from(originalChunk);
  corruptedChunk[0] ^= 0xff;
  ipfs.blocks.set(tamperedChunkCid, corruptedChunk);

  await assert.rejects(
    () =>
      readAndVerifyHistoryArchive({
        manifestCid: built.manifestCid,
        fetchBlockFn: ipfs.fetchBlockFn,
        recipientXWingSecretKey: ids.userXWing.secretKey,
        recipientXWingPublicKey: ids.userXWing.publicKey,
        expectedChainId: CHAIN_ID,
        expectedSenderAccount: ids.serviceAddress,
        expectedSenderPubkeyHex: ids.serviceSigner.publicKeyHex,
      }),
    /ipfs_cidv1_raw_digest_mismatch/
  );
  ipfs.blocks.set(tamperedChunkCid, originalChunk);
});

test("tampered cek_commitment fails verification in readAndVerifyHistoryArchive", async () => {
  const ids = createTestIdentities("cek-tamper");
  const ipfs = createMemoryRawIpfs();
  const built = await buildAndPinHistoryArchive({
    accountId: "acct_cek",
    targetL1Address: ids.userAddress,
    recipientXWingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
    items: [
      {
        kind: "context",
        id: "ctx_cek_1",
        timestamp: "2026-08-01T00:00:00.000Z",
        priorCidV4: "",
        priorTxHash: "",
        content: { body: "Check CEK commitment" },
      },
    ],
    chainId: CHAIN_ID,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
  });

  // Re-sign an envelope whose cekCommitment has a flipped bit to verify reader checks cek_commitment.
  const raw = ipfs.blocks.get(built.manifestCid);
  const envDecoded = decodeEnvelopeRaw(raw);
  const encHeader = decodeXWingEncryptionHeader(envDecoded.encryptionHeaderBytes);
  const badCommit = Buffer.from(encHeader.cekCommitment);
  badCommit[0] ^= 0xff;
  const tamperedEncHeaderBytes = encodeXWingEncryptionHeader({
    ...encHeader,
    cekCommitment: badCommit,
  });
  const resigned = signEnvelopeMlDsa87({
    version: 1,
    headerBytes: envDecoded.headerBytes,
    encryptionHeaderBytes: tamperedEncHeaderBytes,
    bodyBytes: envDecoded.bodyBytes,
    publicKey: ids.serviceSigner.publicKey,
    secretKey: ids.serviceSigner.secretKey,
  });
  // Verify unsigned re-encoded bytes also fail if not re-signed, and re-signed bad commitment fails cek_commitment check.
  const tamperedCid = resigned.cid.multibaseCid;
  ipfs.blocks.set(tamperedCid, resigned.rawEnvelopeBytes);

  await assert.rejects(
    () =>
      readAndVerifyHistoryArchive({
        manifestCid: tamperedCid,
        fetchBlockFn: ipfs.fetchBlockFn,
        recipientXWingSecretKey: ids.userXWing.secretKey,
        recipientXWingPublicKey: ids.userXWing.publicKey,
        expectedChainId: CHAIN_ID,
        expectedSenderAccount: ids.serviceAddress,
        expectedSenderPubkeyHex: ids.serviceSigner.publicKeyHex,
      }),
    /envelope_cek_commitment_mismatch/
  );

  // Also ensure raw byte corruption fails signature/CID check.
  const mutatedRaw = encodeEnvelope({
    version: envDecoded.version,
    headerBytes: envDecoded.headerBytes,
    encryptionHeaderBytes: envDecoded.encryptionHeaderBytes,
    bodyBytes: envDecoded.bodyBytes,
    signatureAlgorithm: envDecoded.signatureAlgorithm,
    senderPubkey: envDecoded.senderPubkey,
    signature: Buffer.concat([Buffer.from([envDecoded.signature[0] ^ 0xff]), envDecoded.signature.subarray(1)]),
  });
  const badSigCid = computeRawCidV1(mutatedRaw).multibaseCid;
  ipfs.blocks.set(badSigCid, mutatedRaw);
  await assert.rejects(
    () =>
      readAndVerifyHistoryArchive({
        manifestCid: badSigCid,
        fetchBlockFn: ipfs.fetchBlockFn,
        recipientXWingSecretKey: ids.userXWing.secretKey,
        recipientXWingPublicKey: ids.userXWing.publicKey,
        expectedChainId: CHAIN_ID,
        expectedSenderAccount: ids.serviceAddress,
        expectedSenderPubkeyHex: ids.serviceSigner.publicKeyHex,
      }),
    /invalid_ml_dsa_87_signature/
  );
});

test("idempotency, fail-closed unpin gates, and shared-CID protection work end to end", async () => {
  __resetHistoryPortCheckpointsForTests();
  const ids = createTestIdentities("lifecycle");
  const ipfs = createMemoryRawIpfs();
  const ownPayload = { body: "content:own" };
  const ownBytes = Buffer.from(JSON.stringify(ownPayload), "utf8");
  const ownCid = computeDagPbCidV0(ownBytes);
  const sharedPayload = { body: "content:shared" };
  const sharedBytes = Buffer.from(JSON.stringify(sharedPayload), "utf8");
  const sharedCid = computeDagPbCidV0(sharedBytes);

  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_life: { address: "rLegacyLife11111111111111111111" } },
    contextHistoryByAccount: {
      acct_life: {
        contextUpdates: [
          { cid: ownCid, contextId: "ctx_own", createdAt: "2026-08-01T00:00:00.000Z" },
          { cid: sharedCid, contextId: "ctx_shared", createdAt: "2026-08-02T00:00:00.000Z" },
        ],
        taskEvents: [],
      },
    },
    sharedCidsByOtherAccounts: [sharedCid],
  });

  const getLinkedL1WalletFn = async () => ({
    status: "linked",
    chainId: CHAIN_ID,
    l1Address: ids.userAddress,
    xwingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
  });

  // 1. First run hydrates server-owned v4 blobs, pins archive, and creates checkpoint.
  const firstRun = await runAccountHistoryPort("acct_life", {
    store,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    getLinkedL1WalletFn,
    fetchLegacyBlobs: true,
    fetchIpfsJsonFn: async ({ cid }) => {
      if (cid === ownCid) return { ok: true, cid, payload: ownPayload, rawBytes: ownBytes, cidVerified: true };
      if (cid === sharedCid) return { ok: true, cid, payload: sharedPayload, rawBytes: sharedBytes, cidVerified: true };
      return { ok: false, error: "not_found" };
    },
  });
  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.idempotent, false);
  assert.equal(firstRun.checkpoint.status, "pinned");
  assert.equal(ipfs.pinCalls, 1);

  // 2. Second run with identical history returns existing checkpoint with ZERO duplicate pins (even if legacy blobs are now offline!).
  const secondRun = await runAccountHistoryPort("acct_life", {
    store,
    pinBlockFn: ipfs.pinBlockFn,
    serviceSigner: ids.serviceSigner,
    getLinkedL1WalletFn,
    fetchLegacyBlobs: true,
    fetchIpfsJsonFn: async () => {
      throw new Error("should_not_fetch_legacy_ipfs_on_idempotent_retry");
    },
  });
  assert.equal(secondRun.ok, true);
  assert.equal(secondRun.idempotent, true);
  assert.equal(secondRun.checkpoint.portId, firstRun.checkpoint.portId);
  assert.equal(ipfs.pinCalls, 1);

  // 3. Fail-closed: unpin refused before anchored!
  const storedBeforeAnchor = store.checkpoints.get(firstRun.checkpoint.portId);
  await assert.rejects(
    () =>
      unpinVerifiedLegacyBlobs({
        accountId: "acct_life",
        checkpoint: storedBeforeAnchor,
        store,
        unpinCidFn: async () => ({ ok: true }),
      }),
    (err) => err?.status === 409 && err?.code === "history_port_unpin_requires_anchor"
  );

  // 4. Anchor verification failure rejects confirm-anchor.
  const anchorHash = txHash96("anchor-tx-life");
  await assert.rejects(
    () =>
      confirmHistoryPortAnchor("acct_life", {
        portId: firstRun.checkpoint.portId,
        anchorTxHash: anchorHash,
        unpinLegacy: false,
        store,
        verifyAnchorTxFn: async () => ({ ok: false, reason: "anchor_tx_not_found_on_l1" }),
      }),
    (err) => err?.status === 409 && err?.code === "history_port_anchor_verification_failed"
  );

  // 5. Confirm anchor with verified tx, then unpin: ownCid is unpinned, sharedCid is NEVER unpinned!
  const unpinnedCalls = [];
  const confirmed = await confirmHistoryPortAnchor("acct_life", {
    portId: firstRun.checkpoint.portId,
    anchorTxHash: anchorHash,
    unpinLegacy: true,
    store,
    verifyAnchorTxFn: async ({ expectedMemoHex }) => {
      assert.equal(expectedMemoHex, firstRun.pointerV5MemoHex);
      return { ok: true };
    },
    verifyManifestPinnedFn: async ({ manifestCid }) => ipfs.blocks.has(manifestCid),
    unpinCidFn: async ({ cid }) => {
      unpinnedCalls.push(cid);
      return { ok: true, alreadyUnpinned: false };
    },
  });

  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.anchorVerifiedOnChain, true);
  assert.equal(confirmed.checkpoint.status, "unpinned");
  assert.equal(confirmed.checkpoint.anchorTxHash, anchorHash);
  assert.deepEqual(unpinnedCalls, [ownCid]);
  assert.deepEqual(confirmed.checkpoint.unpinnedCids, [ownCid]);
  assert.equal(confirmed.unpin.unpinnedCount, 1);
  assert.equal(confirmed.unpin.skippedCount, 1);
  assert.equal(confirmed.unpin.failedCount, 0);
});

test("fail-closed: unlinked Option D wallet returns 409 and invalid anchor tx hash returns 400", async () => {
  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_unlinked: { address: "rLegacyUnlinked111111111111111" } },
    contextHistoryByAccount: {
      acct_unlinked: {
        contextUpdates: [{ cid: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG", contextId: "ctx_1" }],
        taskEvents: [],
      },
    },
  });

  await assert.rejects(
    () =>
      runAccountHistoryPort("acct_unlinked", {
        store,
        getLinkedL1WalletFn: async () => ({ status: "not_linked", l1Address: null, xwingPubkeyHex: "" }),
      }),
    (err) => err?.status === 409 && err?.code === "history_port_l1_wallet_required"
  );

  await assert.rejects(
    () =>
      confirmHistoryPortAnchor("acct_unlinked", {
        portId: "hport_missing",
        anchorTxHash: "not-a-valid-hex-hash",
        store,
      }),
    (err) => err?.status === 400 && err?.code === "history_port_invalid_anchor_tx_hash"
  );
});

test("API routes enforce auth, method checks, cross-account expectedAccountId guard, and full status/run/confirm flow", async () => {
  const ids = createTestIdentities("routes");
  const ipfs = createMemoryRawIpfs();
  const routePayload = { body: "route:content" };
  const routeBytes = Buffer.from(JSON.stringify(routePayload), "utf8");
  const legacyCid = computeDagPbCidV0(routeBytes);
  const store = createInMemoryHistoryPortStore({
    linkedWalletsByAccount: { acct_route: { address: "rLegacyRoute111111111111111111" } },
    contextHistoryByAccount: {
      acct_route: {
        contextUpdates: [{ cid: legacyCid, contextId: "ctx_route_1", createdAt: "2026-08-01T00:00:00.000Z" }],
        taskEvents: [{ eventId: "ev_route_1", taskId: "task_route_1", createdAt: "2026-08-02T00:00:00.000Z" }],
      },
    },
  });

  const historyPortDeps = {
    store,
    pinBlockFn: ipfs.pinBlockFn,
    fetchBlockFn: ipfs.fetchBlockFn,
    serviceSigner: ids.serviceSigner,
    fetchLegacyBlobs: true,
    fetchIpfsJsonFn: async ({ cid }) => ({ ok: true, cid, payload: routePayload, rawBytes: routeBytes, cidVerified: true }),
    getLinkedL1WalletFn: async ({ accountId }) =>
      accountId === "acct_route"
        ? {
            status: "linked",
            chainId: CHAIN_ID,
            l1Address: ids.userAddress,
            xwingPubkeyHex: ids.userXWing.publicKey.toString("hex"),
          }
        : { status: "not_linked", l1Address: null, xwingPubkeyHex: "" },
    unpinCidFn: async () => ({ ok: true }),
    verifyAnchorTxFn: async () => ({ ok: true }),
  };

  // Unauthenticated -> 401 on all 3 routes.
  for (const [method, pathname] of [
    ["GET", "/api/account/history-port/status"],
    ["POST", "/api/account/history-port/run"],
    ["POST", "/api/account/history-port/confirm-anchor"],
  ]) {
    const out = makeFakeRes();
    const handled = await handleAccountRoute({
      req: { method },
      res: {},
      url: new URL(`http://127.0.0.1${pathname}`),
      session: null,
      json: out.json,
      readJson: async () => ({}),
      historyPortDeps,
    });
    assert.equal(handled, true);
    assert.equal(out.state.status, 401);
    assert.equal(out.state.body.error, "history_port_login_required");
  }

  // Wrong HTTP method -> 405.
  {
    const out = makeFakeRes();
    await handleAccountRoute({
      req: { method: "POST" },
      res: {},
      url: new URL("http://127.0.0.1/api/account/history-port/status"),
      session: { accountId: "acct_route" },
      json: out.json,
      readJson: async () => ({}),
      historyPortDeps,
    });
    assert.equal(out.state.status, 405);
  }

  // Cross-account expectedAccountId mismatch -> 409 on both POST routes.
  for (const pathname of ["/api/account/history-port/run", "/api/account/history-port/confirm-anchor"]) {
    const out = makeFakeRes();
    await handleAccountRoute({
      req: { method: "POST" },
      res: {},
      url: new URL(`http://127.0.0.1${pathname}`),
      session: { accountId: "acct_route" },
      json: out.json,
      readJson: async () => ({ expectedAccountId: "acct_other", portId: "p1", anchorTxHash: txHash64("a") }),
      historyPortDeps,
    });
    assert.equal(out.state.status, 409);
    assert.equal(out.state.body.error, "history_port_account_changed");
  }

  // Unlinked L1 wallet via POST /run -> 409.
  {
    const out = makeFakeRes();
    await handleAccountRoute({
      req: { method: "POST" },
      res: {},
      url: new URL("http://127.0.0.1/api/account/history-port/run"),
      session: { accountId: "acct_no_l1" },
      json: out.json,
      readJson: async () => ({ expectedAccountId: "acct_no_l1" }),
      historyPortDeps,
    });
    assert.equal(out.state.status, 409);
    assert.equal(out.state.body.error, "history_port_l1_wallet_required");
  }

  // GET /status -> 200 with inventory & linked wallet.
  {
    const out = makeFakeRes();
    await handleAccountRoute({
      req: { method: "GET" },
      res: {},
      url: new URL("http://127.0.0.1/api/account/history-port/status"),
      session: { accountId: "acct_route" },
      json: out.json,
      readJson: async () => ({}),
      historyPortDeps,
    });
    assert.equal(out.state.status, 200);
    assert.equal(out.state.body.l1WalletLinked, true);
    assert.equal(out.state.body.xwingKeyReady, true);
    assert.equal(out.state.body.legacy.contextCount, 1);
    assert.equal(out.state.body.legacy.taskCount, 1);
    assert.equal(out.state.body.legacy.legacyCidCount, 1);
  }

  // POST /run -> 200 pinned checkpoint with pf.ptr v5 memo.
  let portId = "";
  {
    const out = makeFakeRes();
    await handleAccountRoute({
      req: { method: "POST" },
      res: {},
      url: new URL("http://127.0.0.1/api/account/history-port/run"),
      session: { accountId: "acct_route" },
      json: out.json,
      readJson: async () => ({ expectedAccountId: "acct_route" }),
      historyPortDeps,
    });
    assert.equal(out.state.status, 200);
    assert.equal(out.state.body.ok, true);
    assert.equal(out.state.body.checkpoint.status, "pinned");
    assert.ok(out.state.body.pointerV5MemoHex.length > 72);
    portId = out.state.body.checkpoint.portId;
  }

  // POST /confirm-anchor -> 200 anchored + unpinned.
  const anchorHash = txHash64("route-anchor-tx");
  {
    const out = makeFakeRes();
    await handleAccountRoute({
      req: { method: "POST" },
      res: {},
      url: new URL("http://127.0.0.1/api/account/history-port/confirm-anchor"),
      session: { accountId: "acct_route" },
      json: out.json,
      readJson: async () => ({
        expectedAccountId: "acct_route",
        portId,
        anchorTxHash: anchorHash,
        unpinLegacy: true,
      }),
      historyPortDeps,
    });
    assert.equal(out.state.status, 200);
    assert.equal(out.state.body.checkpoint.status, "unpinned");
    assert.equal(out.state.body.checkpoint.anchorTxHash, anchorHash);
    assert.equal(out.state.body.checkpoint.unpinnedCount, 1);
  }

  // Direct status helper reflects final unpinned checkpoint.
  const finalStatus = await getAccountHistoryPortStatus("acct_route", historyPortDeps);
  assert.equal(finalStatus.checkpoint.status, "unpinned");
  assert.equal(finalStatus.checkpoint.unpinnedCount, 1);
});

test("unpinIpfsCid supports Kubo + Pinata and treats 404/not-pinned as alreadyUnpinned", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method });
    if (String(url).includes("/api/v0/pin/rm")) {
      return new Response(JSON.stringify({ Message: "not pinned" }), { status: 500 });
    }
    if (String(url).includes("api.pinata.cloud/pinning/unpin/")) {
      return new Response("OK", { status: 200 });
    }
    return new Response("unexpected", { status: 404 });
  };

  const result = await unpinIpfsCid({
    cid: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
    env: {
      IPFS_API_URL: "http://127.0.0.1:5001",
      IPFS_API_USER: "kubo-user",
      IPFS_API_PASS: "kubo-pass",
      PINATA_JWT: "unit-test-token",
    },
    fetchImpl: fakeFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].alreadyUnpinned, true);
  assert.equal(result.attempts[1].alreadyUnpinned, false);
  assert.equal(calls.length, 2);
});

test("task archives distinguish offers from actual payouts without rounding", async () => {
  const store = createInMemoryHistoryPortStore({
    taskProjectionsByAccount: {
      user: [
        { task_id: "open", status: "offered", reward_offer_pft: "125.000000", reward_actual_pft: "0.000000" },
        { task_id: "paid", status: "rewarded", reward_offer_pft: "125.000000", reward_actual_pft: "105.000001" },
        { task_id: "zero", status: "completed", reward_offer_pft: "125.000000", reward_actual_pft: "0.000000" },
        { task_id: "old", status: "rewarded", reward_pft: 15 },
      ],
    },
  });
  const { items } = await collectAccountLegacyHistory("user", { store, fetchLegacyBlobs: false });
  const tasks = Object.fromEntries(items.map(({ id, content }) => [id, content]));
  assert.equal(tasks.open.rewardPft, "125.000000");
  assert.equal(tasks.open.rewardActualPft, "0.000000");
  assert.equal(tasks.paid.rewardOfferPft, "125.000000");
  assert.equal(tasks.paid.rewardActualPft, "105.000001");
  assert.equal(tasks.paid.rewardPft, "105.000001");
  assert.equal(tasks.zero.rewardPft, "0.000000");
  assert.equal(tasks.old.rewardPft, 15);
});
