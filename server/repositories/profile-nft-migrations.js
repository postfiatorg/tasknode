// Postgres record of user NFT migrations (old chain -> postfiatl1v2).
import { query } from "../db/pool.js";

const COLUMNS = [
  "account_id",
  "profile_nft_id",
  "old_owner",
  "new_owner_account",
  "new_owner_pubkey_hex",
  "status",
  "target_chain_id",
  "target_collection_id",
  "migration_issuer_account",
  "migrated_serial",
  "target_nft_id",
  "claim_header_hex",
  "claim_body_hex",
  "claim_envelope_b64",
  "claim_cid",
  "claim_hash_hex",
  "burn_tx_hash",
  "burn_ledger_index",
  "burn_attempts",
  "burn_refusals",
  "metadata_uri",
  "metadata_hash",
  "mint_tx_hash",
  "minted_height",
  "last_error",
];

export async function getNftMigration(nftokenId) {
  const res = await query("SELECT * FROM profile_nft_migrations WHERE nftoken_id = $1", [
    String(nftokenId || "").toUpperCase(),
  ]);
  return res.rows[0] || null;
}

export async function listNftMigrationsForAccount(accountId) {
  const res = await query(
    "SELECT * FROM profile_nft_migrations WHERE account_id = $1 ORDER BY updated_at DESC LIMIT 500",
    [accountId]
  );
  return res.rows;
}

// Creates the row, or updates the named columns of an existing one. Returns the row.
// Two guards make an update conditional. `unlessStatus` names statuses that must not be
// overwritten. `onlyIf` names columns that must still hold the given values. If a guard fails
// when the update runs, nothing is written and the row is returned as it stands; the caller
// compares it with what it meant to write. The check and the write are one statement, so a
// request that read the row earlier cannot undo or mix into a later one.
export async function saveNftMigration(nftokenId, patch = {}, { unlessStatus = [], onlyIf = null } = {}) {
  const tokenId = String(nftokenId || "").toUpperCase();
  const keys = COLUMNS.filter((key) => key in patch);
  const guarded = Array.isArray(unlessStatus) ? unlessStatus.map(String) : [];
  const required = onlyIf && typeof onlyIf === "object" ? COLUMNS.filter((key) => key in onlyIf) : [];
  if (onlyIf && typeof onlyIf === "object" && required.length !== Object.keys(onlyIf).length) {
    throw new Error("profile_nft_migration_unknown_guard_column");
  }
  const existing = await getNftMigration(tokenId);
  if (existing) {
    if (!keys.length) return existing;
    const params = [tokenId, ...keys.map((key) => patch[key])];
    const sets = [...keys.map((key, i) => `${key} = $${i + 2}`), "updated_at = now()"].join(", ");
    let where = "nftoken_id = $1";
    if (guarded.length) {
      params.push(guarded);
      where += ` AND NOT (status = ANY($${params.length}::text[]))`;
    }
    for (const key of required) {
      params.push(onlyIf[key]);
      where += ` AND ${key} = $${params.length}`;
    }
    const res = await query(`UPDATE profile_nft_migrations SET ${sets} WHERE ${where} RETURNING *`, params);
    return res.rows[0] || getNftMigration(tokenId);
  }
  // No row yet: a write that requires existing values has nothing to apply to.
  if (required.length) return null;
  const values = [tokenId, ...keys.map((key) => patch[key])];
  const res = await query(
    `INSERT INTO profile_nft_migrations(${["nftoken_id", ...keys].join(", ")})
     VALUES (${values.map((_, i) => `$${i + 1}`).join(", ")})
     ON CONFLICT (nftoken_id) DO NOTHING RETURNING *`,
    values
  );
  return res.rows[0] || getNftMigration(tokenId);
}

// Compare-and-set: updates the row only while every column in `onlyIf` still holds the given
// value, in one statement. Returns the updated row, or null when nothing was written. Unlike
// saveNftMigration, the answer says whether THIS call made the change, so a caller can tell its
// own write from another request's identical one.
export async function casNftMigration(nftokenId, patch = {}, onlyIf = {}) {
  const tokenId = String(nftokenId || "").toUpperCase();
  const keys = COLUMNS.filter((key) => key in patch);
  const required = COLUMNS.filter((key) => key in onlyIf);
  if (!keys.length || !required.length || required.length !== Object.keys(onlyIf).length) {
    throw new Error("profile_nft_migration_unknown_guard_column");
  }
  const params = [tokenId, ...keys.map((key) => patch[key])];
  const sets = [...keys.map((key, i) => `${key} = $${i + 2}`), "updated_at = now()"].join(", ");
  let where = "nftoken_id = $1";
  for (const key of required) {
    params.push(onlyIf[key]);
    where += ` AND ${key} = $${params.length}`;
  }
  const res = await query(`UPDATE profile_nft_migrations SET ${sets} WHERE ${where} RETURNING *`, params);
  return res.rows[0] || null;
}

// Records that the old chain definitively refused one recorded burn attempt for this claim, and,
// in the same statement, puts the claim back if that was the last attempt not yet refused. One
// UPDATE: the count cannot be lost between two requests and the release cannot be missed because
// another request changed the status from burn_submitted to minting in between. It applies only
// while the row is owed for this claim and no burn has been seen validated. Returns the row, or
// null when it did not apply.
export async function refuseNftMigrationBurn(nftokenId, claimHashHex, message = "") {
  const res = await query(
    `UPDATE profile_nft_migrations SET
       status        = CASE WHEN burn_refusals + 1 >= burn_attempts THEN 'claim_signed' ELSE status END,
       burn_tx_hash  = CASE WHEN burn_refusals + 1 >= burn_attempts THEN '' ELSE burn_tx_hash END,
       last_error    = CASE WHEN burn_refusals + 1 >= burn_attempts THEN '' ELSE $3 END,
       burn_attempts = CASE WHEN burn_refusals + 1 >= burn_attempts THEN 0 ELSE burn_attempts END,
       burn_refusals = CASE WHEN burn_refusals + 1 >= burn_attempts THEN 0 ELSE burn_refusals + 1 END,
       updated_at    = now()
     WHERE nftoken_id = $1 AND claim_hash_hex = $2 AND burn_ledger_index = 0
       AND status IN ('burn_submitted', 'minting') AND burn_attempts > 0
     RETURNING *`,
    [String(nftokenId || "").toUpperCase(), String(claimHashHex || ""), String(message || "").slice(0, 300)]
  );
  return res.rows[0] || null;
}
