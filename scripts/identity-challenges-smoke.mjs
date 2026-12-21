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
  const browserKey = randomBytes(32).toString("base64url");
  const reference = await saveIdentityRequest(request, browserKey);
  assert.equal(await resumeIdentityRequest(reference, randomUUID()), null);
  assert.deepEqual(await resumeIdentityRequest(reference, browserKey), request);
  assert.equal(await resumeIdentityRequest(reference, browserKey), null);
  const csrf = await createConsent(session, request);
  assert.equal(await consumeConsent({ ...session, id: randomUUID() }, csrf), null);
  const decisions = await Promise.all([consumeConsent(session, csrf), consumeConsent(session, csrf)]);
  assert.equal(decisions.filter(Boolean).length, 1);
  const approval = decisions.find(Boolean);
  const code = await createIdentityCode(approval);
  const events = await query(
    `SELECT event_type, source_surface, result_status, privacy_class, metadata_json
       FROM user_observability_events WHERE account_id = $1`, [session.accountId]
  );
  assert.deepEqual(events.rows, [{
    event_type: "user.identity_sign_in.approved", source_surface: "identity_oauth",
    result_status: "approved", privacy_class: "security", metadata_json: { clientId: request.client_id },
  }]);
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

  // Reject only the test account's new event inserts, after its code insert has run.
  await query(`ALTER TABLE user_observability_events ADD CONSTRAINT reject_fixture_approval
    CHECK (account_id <> '${session.accountId}') NOT VALID`);
  try {
    await assert.rejects(createIdentityCode(approval), { code: "23514", constraint: "reject_fixture_approval" });
  } finally {
    await query("ALTER TABLE user_observability_events DROP CONSTRAINT reject_fixture_approval");
  }
  process.env.TASKNODE_USER_OBSERVABILITY_DISABLED = "true";
  try {
    await assert.rejects(createIdentityCode(approval), /identity_approval_audit_unavailable/);
  } finally {
    delete process.env.TASKNODE_USER_OBSERVABILITY_DISABLED;
  }
  const orphaned = await query(
    "SELECT 1 FROM auth_challenges WHERE kind = 'identity_code' AND subject_key = $1", [session.accountId]
  );
  assert.equal(orphaned.rowCount, 0);

  const expired = await createIdentityCode(approval);
  await query("UPDATE auth_challenges SET expires_at = now() - interval '1 second' WHERE challenge_hash=$1", [hash(expired)]);
  assert.equal(await consumeIdentityCode({ ...form, code: expired }), null);
  console.log("Identity challenges passed PostgreSQL audit, rollback, binding, single-use, concurrency and expiry checks");
} finally {
  await closePool();
}
