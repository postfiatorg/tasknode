import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closePool, databaseEnabled, query } from "../server/db/pool.js";
import {
  createConsent, consumeConsent, saveIdentityRequest, resumeIdentityRequest, createIdentityCode, consumeIdentityCode,
} from "../server/repositories/identity-challenges.js";
import { getTerminalSessionByToken } from "../server/repositories/terminal-auth.js";

assert.ok(databaseEnabled());
assert.match(new URL(process.env.DATABASE_URL).pathname, /_test$/);
const hash = (value, encoding = "hex") => createHash("sha256").update(value).digest(encoding);
const verifier = randomBytes(32).toString("base64url");
const session = { id: randomUUID(), accountId: randomUUID() };
const request = {
  client_id: "fixture", redirect_uri: "https://client.example/callback", nonce: randomUUID(),
  state: randomUUID(), code_challenge: hash(verifier, "base64url"),
};
try {
  const reference = await saveIdentityRequest(request);
  assert.deepEqual(await resumeIdentityRequest(reference), request);
  assert.equal(await resumeIdentityRequest(reference), null);
  const csrf = await createConsent(session, request);
  assert.equal(await consumeConsent({ ...session, id: randomUUID() }, csrf), null);
  const decisions = await Promise.all([consumeConsent(session, csrf), consumeConsent(session, csrf)]);
  assert.equal(decisions.filter(Boolean).length, 1);
  const approval = decisions.find(Boolean);
  const code = await createIdentityCode(approval);
  const stored = (await query(
    "SELECT *, expires_at - created_at AS ttl FROM auth_challenges WHERE kind='identity_code' AND challenge_hash=$1",
    [hash(code)]
  )).rows[0];
  assert.equal(stored.ttl.minutes, 1);
  assert.deepEqual(stored.payload_json, { accountId: session.accountId, nonce: request.nonce });
  for (const value of [code, csrf, session.id, verifier, request.state]) assert.ok(!JSON.stringify(stored).includes(value));
  assert.equal(await getTerminalSessionByToken(code), null);
  const form = { ...request, code, code_verifier: verifier };
  for (const field of ["client_id", "redirect_uri", "code_verifier"]) {
    assert.equal(await consumeIdentityCode({ ...form, [field]: form[field] + "x" }), null);
  }
  const results = await Promise.all(Array.from({ length: 16 }, () => consumeIdentityCode(form)));
  assert.deepEqual(results.filter(Boolean), [stored.payload_json]);
  assert.equal(await consumeIdentityCode(form), null);

  const expired = await createIdentityCode(approval);
  await query("UPDATE auth_challenges SET expires_at = now() - interval '1 second' WHERE challenge_hash=$1", [hash(expired)]);
  assert.equal(await consumeIdentityCode({ ...form, code: expired }), null);
  console.log("Identity challenges passed PostgreSQL binding, single-use, concurrency and expiry checks");
} finally {
  await closePool();
}
