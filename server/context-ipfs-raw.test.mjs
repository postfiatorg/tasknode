import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  MAX_RAW_CIDV1_BLOCK_BYTES,
  fetchRawCidv1Block,
  pinRawCidv1Block,
  verifyRawCidv1Block,
} from "./context-ipfs.js";
import { computeRawCidV1 } from "./l1/wire-codec.js";

test("pinRawCidv1Block computes deterministic CIDv1 raw locally, pins via Kubo add/block_put and Pinata, and rejects mismatched CIDs", async () => {
  const payload = Buffer.from("postfiat-raw-cidv1-envelope-block-v5", "utf8");
  const expected = computeRawCidV1(payload);
  assert.deepEqual(expected.cidBin.subarray(0, 4), Buffer.from([0x01, 0x55, 0x12, 0x20]));
  assert.equal(expected.sha256Hex, createHash("sha256").update(payload).digest("hex"));

  // 1. First-party Kubo add with cid-version=1&raw-leaves=true
  const seenUrls = [];
  const kuboAdd = await pinRawCidv1Block(payload, {
    name: "envelope-v5.bin",
    skipReplication: true,
    env: {
      IPFS_API_URL: "https://ipfs-node.example",
      IPFS_API_USERNAME: "u",
      IPFS_API_PASSWORD: "p",
    },
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return new Response(`${JSON.stringify({ Hash: expected.multibaseCid, Size: String(payload.length) })}\n`, { status: 200 });
    },
  });
  assert.equal(kuboAdd.ok, true);
  assert.equal(kuboAdd.provider, "first_party_ipfs");
  assert.equal(kuboAdd.cid, expected.multibaseCid);
  assert.deepEqual(kuboAdd.cidBin, expected.cidBin);
  assert.match(seenUrls[0], /\/api\/v0\/add\?pin=true&cid-version=1&raw-leaves=true/);

  // 2. First-party Kubo block/put raw upload mode
  const kuboPut = await pinRawCidv1Block(payload, {
    uploadMode: "block_put",
    skipReplication: true,
    env: {
      IPFS_API_URL: "https://ipfs-node.example",
      IPFS_API_USERNAME: "u",
      IPFS_API_PASSWORD: "p",
    },
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return new Response(JSON.stringify({ Key: expected.multibaseCid, Size: payload.length }), { status: 200 });
    },
  });
  assert.equal(kuboPut.cid, expected.multibaseCid);
  assert.match(seenUrls[1], /\/api\/v0\/block\/put\?cid-codec=raw&mhtype=sha2-256&pin=true/);

  // 3. Pinata cidVersion: 1 fallback when first-party is not configured
  const pinataPin = await pinRawCidv1Block(payload, {
    skipReplication: true,
    env: { PINATA_API_KEY: "k", PINATA_API_SECRET: "s" },
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://api.pinata.cloud/pinning/pinFileToIPFS");
      assert.equal(JSON.parse(init.body.get("pinataOptions")).cidVersion, 1);
      return new Response(JSON.stringify({ IpfsHash: expected.multibaseCid }), { status: 200 });
    },
  });
  assert.equal(pinataPin.provider, "pinata");
  assert.equal(pinataPin.cid, expected.multibaseCid);

  // 4. Rejects mismatched CID returned by remote pinning server (e.g. CIDv0 or wrong digest)
  await assert.rejects(
    () => pinRawCidv1Block(payload, {
      skipReplication: true,
      env: {
        IPFS_API_URL: "https://ipfs-node.example",
        IPFS_API_USERNAME: "u",
        IPFS_API_PASSWORD: "p",
      },
      fetchImpl: async () => new Response(JSON.stringify({ Hash: "Qm11111111111111111111111111111111111111111111" }), { status: 200 }),
    }),
    /ipfs_raw_cidv1_pin_mismatch/
  );

  // 5. Rejects empty or oversized blocks
  await assert.rejects(() => pinRawCidv1Block(Buffer.alloc(0), { skipReplication: true, env: {} }), /ipfs_raw_block_empty/);
  await assert.rejects(
    () => pinRawCidv1Block(Buffer.alloc(MAX_RAW_CIDV1_BLOCK_BYTES + 1), { skipReplication: true, env: {} }),
    /ipfs_raw_block_too_large/
  );
});

test("fetchRawCidv1Block enforces zero-trust SHA-256 verification, rejects tampered blocks, and falls back to honest gateways", async () => {
  const authentic = Buffer.from("authentic-zero-trust-block", "utf8");
  const tampered = Buffer.from("tampered-zero-trust-block!", "utf8");
  const { multibaseCid, sha256Hex } = computeRawCidV1(authentic);

  // Synchronous verifier check
  assert.equal(verifyRawCidv1Block(authentic, multibaseCid).ok, true);
  const badSync = verifyRawCidv1Block(tampered, multibaseCid);
  assert.equal(badSync.ok, false);
  assert.equal(badSync.error, "ipfs_cidv1_raw_digest_mismatch");

  // Invalid non-CIDv1-raw CID returns 400
  const invalid = await fetchRawCidv1Block("Qm11111111111111111111111111111111111111111111", {
    env: { TASKNODE_IPFS_GATEWAYS: "https://gw1.example/ipfs/" },
    fetchImpl: async () => { throw new Error("should not fetch invalid CID"); },
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.error, "ipfs_cidv1_raw_invalid");

  // All gateways returning tampered bytes => rejected with ipfs_cidv1_raw_digest_mismatch
  const allTampered = await fetchRawCidv1Block(multibaseCid, {
    env: { TASKNODE_IPFS_GATEWAYS: "https://evil1.example/ipfs/,https://evil2.example/ipfs/" },
    fetchImpl: async () => new Response(tampered, { status: 200 }),
  });
  assert.equal(allTampered.ok, false);
  assert.equal(allTampered.status, 502);
  assert.equal(allTampered.error, "ipfs_cidv1_raw_digest_mismatch");

  // Malicious gateway serving tampered bytes + honest fallback gateway => recovers authentic block
  const recovered = await fetchRawCidv1Block(multibaseCid, {
    env: { TASKNODE_IPFS_GATEWAYS: "https://evil.example/ipfs/,https://honest.example/ipfs/" },
    fetchImpl: async (url) => {
      if (String(url).startsWith("https://evil.example/ipfs/")) {
        return new Response(tampered, { status: 200 });
      }
      if (String(url).startsWith("https://honest.example/ipfs/")) {
        return new Response(authentic, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.gateway, "https://honest.example/ipfs/");
  assert.equal(recovered.sha256, sha256Hex);
  assert.deepEqual(recovered.bytes, authentic);
});
