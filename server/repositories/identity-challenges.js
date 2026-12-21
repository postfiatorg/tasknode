import { createHash, randomBytes } from "node:crypto";
import { databaseEnabled, query, transactionCommand } from "../db/pool.js";
import { recordAuthEvent } from "../runtime-store.js";
import { recordUserObservabilityEvent } from "./user-observability.js";

// Separate namespaces from provider login, device grants and terminal sessions.
// Bind before lookup so even a valid reference cannot consume a different flow.
const local = new Map();
const hash = (value) => createHash("sha256").update(value).digest("hex");
const bindingHash = (binding) => hash(JSON.stringify(binding));

async function issue(kind, binding, payload, ttlSeconds) {
  const reference = (kind === "identity_code" ? "tnic_" : "") + randomBytes(32).toString("base64url");
  const key = hash(reference);
  const secret = bindingHash(binding);
  if (!databaseEnabled()) {
    const now = Date.now();
    for (const [id, entry] of local) if (entry.expiresAt <= now) local.delete(id);
    if (local.size >= 5000) local.delete(local.keys().next().value);
    local.set(key, { kind, secret, payload, expiresAt: now + ttlSeconds * 1000 });
  } else {
    await query(
      `INSERT INTO auth_challenges (challenge_hash, kind, subject_key, secret_hash, payload_json, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, now() + make_interval(secs => $6))`,
      [key, kind, payload.accountId || "", secret, JSON.stringify(payload), ttlSeconds]
    );
  }
  return reference;
}

async function consume(kind, reference, binding) {
  const key = hash(reference);
  const secret = bindingHash(binding);
  if (!databaseEnabled()) {
    const entry = local.get(key);
    if (!entry || entry.kind !== kind || entry.secret !== secret) return null;
    local.delete(key);
    return entry.expiresAt > Date.now() ? entry.payload : null;
  }
  // Checking all bindings and removing the row in a single statement gives
  // exactly one caller the payload, even across concurrent web processes.
  const result = await query(
    `DELETE FROM auth_challenges
      WHERE challenge_hash = $1 AND kind = $2 AND secret_hash = $3
        AND consumed_at IS NULL AND replaced_at IS NULL AND expires_at > clock_timestamp()
      RETURNING payload_json`,
    [key, kind, secret]
  );
  return result.rows[0]?.payload_json || null;
}

export const saveIdentityRequest = (request, browserKey) => issue("identity_resume", [browserKey], request, 600);
export const resumeIdentityRequest = (reference, browserKey) =>
  browserKey ? consume("identity_resume", reference, [browserKey]) : null;
export const createConsent = (session, request) =>
  issue("identity_consent", [session.id, session.accountId], { ...request, accountId: session.accountId }, 600);
export const consumeConsent = (session, csrf) => consume("identity_consent", csrf, [session.id, session.accountId]);

export function createIdentityCode({ accountId, client_id, redirect_uri, code_challenge, nonce }) {
  const issueCode = () => issue("identity_code", [client_id, redirect_uri, code_challenge], { accountId, nonce }, 60);
  const metadata = { clientId: client_id };
  if (!databaseEnabled()) {
    recordAuthEvent({ eventType: "identity_sign_in_approved", accountId, decision: "approve", metadata });
    return issueCode();
  }
  // Both repositories use the command's connection. Never release an unaudited code.
  return transactionCommand(async () => {
    const code = await issueCode();
    const event = await recordUserObservabilityEvent({
      eventType: "user.identity_sign_in.approved", accountId, metadata,
      sourceSurface: "identity_oauth", sourceRoute: "server/identity-sign-in.js::decide",
      resultStatus: "approved", privacyClass: "security",
    }, { bestEffort: false });
    if (!event.ok) throw new Error("identity_approval_audit_unavailable");
    return code;
  });
}

export function consumeIdentityCode({ code, client_id, redirect_uri, code_verifier }) {
  const challenge = createHash("sha256").update(code_verifier).digest("base64url");
  return consume("identity_code", code, [client_id, redirect_uri, challenge]);
}
