import { randomUUID } from "node:crypto";
import { databaseEnabled, query, transaction } from "../db/pool.js";
import { createValidatorChallenge, findRegisteredValidator, validatorError, verifyRegisteredValidatorProof } from "../validator-identity.js";
import { L1_NETWORK, verifyRegisteredL1Proof } from "../l1-validator-identity.js";
import { l1AccessRow, l1FeedState, l1UptimeFeedConfig, requireAgreementForNewBinding, requireFeedForNewBinding,
  shouldSuspendNewBinding } from "../l1-validator-access.js";

const bindingFields = "id, account_id, master_public_key, network, bound_at, chain_id, validator_id, ml_dsa_public_key, access_suspended_at";

export async function listValidatorBindings(accountId) {
  if (!databaseEnabled()) return [];
  return (await query(`SELECT ${bindingFields} FROM validator_bindings
    WHERE account_id=$1 AND revoked_at IS NULL ORDER BY bound_at`, [accountId])).rows;
}

// A binding suspended by the uptime feed (server/l1-validator-access.js) is
// still the operator's binding, and still listed, but it opens nothing.
export async function hasValidatorBinding(accountId) {
  return Boolean(accountId && (await listValidatorBindings(accountId)).some(binding => !binding.access_suspended_at));
}

// The public Validator badge is derived only from current, unrevoked bindings.
// Fetch the same projection in bulk for the directory without exposing keys.
export async function publicValidatorBindingsByAccount(accountIds = [], queryImpl = query) {
  if (!databaseEnabled() || !accountIds.length) return new Map();
  const rows = (await queryImpl(`SELECT account_id,network,bound_at FROM validator_bindings
    WHERE account_id=ANY($1::text[]) AND revoked_at IS NULL ORDER BY bound_at,id`, [accountIds])).rows;
  const result = new Map();
  for (const row of rows) {
    if (!result.has(row.account_id)) result.set(row.account_id, []);
    result.get(row.account_id).push({ network: row.network, boundAt: new Date(row.bound_at).toISOString() });
  }
  return result;
}

export async function issueValidatorChallenge(accountId) {
  const value = createValidatorChallenge(accountId);
  await query(`INSERT INTO validator_challenges(challenge,account_id,expires_at) VALUES($1,$2,$3)`,
    [value.challenge, accountId, value.expiresAt]);
  return { ...value, signCommand: `docker exec postfiatd validator-keys --keyfile /root/.ripple/validator-keys.json sign "${value.challenge}"` };
}

export async function bindValidator({ accountId, masterPublicKey, signingPublicKey, manifest, signature, challenge, network, validatorId, mlDsaPublicKey }, { lookup = findRegisteredValidator, registryOptions, consume, onBound, allowExisting = false } = {}) {
  const proof = await query(`SELECT 1 FROM validator_challenges WHERE challenge=$1 AND account_id=$2
    AND consumed_at IS NULL AND expires_at>now()`, [challenge, accountId]);
  if (!proof.rowCount) throw validatorError("validator_challenge_invalid_or_expired", 403);
  const l1 = network === L1_NETWORK;
  if ((l1 && [masterPublicKey, signingPublicKey, manifest].some(value => value !== undefined)) ||
      (!l1 && [network, validatorId, mlDsaPublicKey].some(value => value !== undefined))) {
    throw validatorError("validator_proof_network_invalid", 400);
  }
  // With the uptime feed enforced, no validator is bound while the feed is indeterminate.
  if (l1) await requireFeedForNewBinding();
  const registered = l1
    ? await verifyRegisteredL1Proof({ validatorId, publicKey: mlDsaPublicKey, signature, challenge }, registryOptions)
    : await verifyRegisteredValidatorProof({ masterPublicKey, signingPublicKey, manifest, signature, challenge }, lookup);
  try {
    return await transaction(async (client) => {
      const consumed = await client.query(`UPDATE validator_challenges SET consumed_at=now()
        WHERE challenge=$1 AND account_id=$2 AND consumed_at IS NULL AND expires_at>now() RETURNING challenge`, [challenge, accountId]);
      if (!consumed.rowCount) throw validatorError("validator_challenge_invalid_or_expired", 403);
      if (consume) await consume(client);
      if (allowExisting) {
        const existing = (await client.query(`SELECT ${bindingFields} FROM validator_bindings
          WHERE revoked_at IS NULL AND ${l1 ? "network=$1 AND ((chain_id=$2 AND validator_id=$3) OR ml_dsa_public_key=$4)" : "master_public_key=$1"}`,
        l1 ? [L1_NETWORK, registered.chainId, validatorId, mlDsaPublicKey] : [masterPublicKey])).rows[0];
        if (existing) {
          if (existing.account_id !== accountId || (l1 && (existing.validator_id !== validatorId || existing.ml_dsa_public_key !== mlDsaPublicKey))) {
            throw validatorError("validator_already_bound", 409);
          }
          if (onBound) await onBound(client, existing);
          return existing;
        }
      }
      // With the uptime feed enforced, no new binding for a validator the
      // observers do not currently agree on. Its old row stays as it was and
      // still decides nothing new; a validator the feed revoked is never bound
      // with access by this path.
      if (l1) await requireAgreementForNewBinding({ chainId: registered.chainId, validatorId }, client.query.bind(client));
      const result = await client.query(`INSERT INTO validator_bindings(id,account_id,master_public_key,network,signature,challenge,signing_public_key,manifest,chain_id,validator_id,ml_dsa_public_key,registry_evidence)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) RETURNING ${bindingFields}`,
      [`vb_${randomUUID()}`, accountId, masterPublicKey || null, registered.network, signature, challenge, signingPublicKey || null, manifest || null,
        registered.chainId || null, validatorId || null, mlDsaPublicKey || null, l1 ? JSON.stringify(registered.registryEvidence) : null]);
      let bound = result.rows[0];
      // A new binding starts where the feed says its validator stands: access
      // opens only when the latest applied read gave this validator and key a
      // current row with finance_hub_access. A validator the feed has revoked,
      // or has never named yet, binds suspended until a read grants it access.
      const feed = l1 ? l1UptimeFeedConfig() : null;
      if (l1 && feed.enforced) {
        const run = client.query.bind(client);
        const row = await l1AccessRow(bound, run);
        const state = await l1FeedState(feed.keyset.keyset_id, run);
        if (shouldSuspendNewBinding(row, state)) {
          const suspended = await client.query(`UPDATE validator_bindings SET access_suspended_at=now() WHERE id=$1
            RETURNING ${bindingFields}`, [bound.id]);
          if (suspended.rowCount) bound = suspended.rows[0];
        }
      }
      if (onBound) await onBound(client, bound);
      return bound;
    });
  } catch (error) {
    if (error.code === "23505") throw validatorError("validator_already_bound", 409);
    throw error;
  }
}

export async function revokeValidatorBinding(accountId, id) {
  return transaction(async (client) => {
    const result = await client.query(`UPDATE validator_bindings SET revoked_at=now()
      WHERE account_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING id`, [accountId, id]);
    // Existing viewer tokens must not survive an unbind/rebind cycle.
    await client.query(`UPDATE index_viewer_tokens SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL
      AND index_id IN (SELECT index_id FROM index_viewer_indices WHERE tier='validator')`, [accountId]);
    await client.query(`UPDATE research_api_keys SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM validator_bindings WHERE account_id=$1 AND revoked_at IS NULL)`, [accountId]);
    return result.rowCount > 0;
  });
}
