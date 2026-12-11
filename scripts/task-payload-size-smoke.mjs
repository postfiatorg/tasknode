import assert from "node:assert/strict";
import { computeDagPbCidV0, fetchContextIpfsJson, MAX_IPFS_JSON_BYTES, pinContextIpfsJson } from "../server/context-ipfs.js";

const payload = { schema: "pf.reward.forensics.v1", evidence: "Detailed evidence. ".repeat(100_000) };
const cid = computeDagPbCidV0(Buffer.from(JSON.stringify(payload), "utf8"));
let stored = "";
const pinned = await pinContextIpfsJson({ payload, env: { PINATA_JWT: "synthetic-key" }, fetchImpl: async (_url, init) => {
  stored = await init.body.get("file").text();
  return Response.json({ IpfsHash: cid });
} });
assert.equal(pinned.cid, cid);
assert.ok(stored.length > 1_048_576);
const fetched = await fetchContextIpfsJson({ cid, fetchImpl: async () => new Response(stored, { headers: { "content-type": "application/json" } }) });
assert.equal(fetched.ok, true);
assert.equal(fetched.cidVerified, true);
assert.deepEqual(fetched.payload, payload);
const tampered = await fetchContextIpfsJson({ cid, env: { TASKNODE_IPFS_GATEWAYS: "https://one.example/ipfs/" }, fetchImpl: async () => new Response(JSON.stringify({ tampered: true }), { status: 200 }) });
assert.equal(tampered.ok, false);
assert.equal(tampered.error, "ipfs_cid_digest_mismatch");
await assert.rejects(pinContextIpfsJson({ payload: { evidence: "x".repeat(MAX_IPFS_JSON_BYTES) }, env: { PINATA_JWT: "synthetic-key" }, fetchImpl: () => { throw new Error("oversized_payload_reached_provider"); } }), { message: "context_ipfs_payload_too_large" });
console.log(JSON.stringify({ ok: true, roundTripBytes: stored.length, maxBytes: MAX_IPFS_JSON_BYTES }));
