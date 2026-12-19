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
// `unlessStatus` names statuses that must not be overwritten: if the row is in one of them when
// the update runs, nothing is written and the row is returned as it stands. The check and the
// write are one statement, so a request that read the row earlier cannot undo a later one.
export async function saveNftMigration(nftokenId, patch = {}, { unlessStatus = [] } = {}) {
  const tokenId = String(nftokenId || "").toUpperCase();
  const keys = COLUMNS.filter((key) => key in patch);
  const guarded = Array.isArray(unlessStatus) ? unlessStatus.map(String) : [];
  const existing = await getNftMigration(tokenId);
  if (existing) {
    if (!keys.length) return existing;
    const sets = [...keys.map((key, i) => `${key} = $${i + 2}`), "updated_at = now()"].join(", ");
    const guard = guarded.length ? ` AND NOT (status = ANY($${keys.length + 2}::text[]))` : "";
    const res = await query(`UPDATE profile_nft_migrations SET ${sets} WHERE nftoken_id = $1${guard} RETURNING *`, [
      tokenId,
      ...keys.map((key) => patch[key]),
      ...(guarded.length ? [guarded] : []),
    ]);
    return res.rows[0] || getNftMigration(tokenId);
  }
  const values = [tokenId, ...keys.map((key) => patch[key])];
  const res = await query(
    `INSERT INTO profile_nft_migrations(${["nftoken_id", ...keys].join(", ")})
     VALUES (${values.map((_, i) => `$${i + 1}`).join(", ")})
     ON CONFLICT (nftoken_id) DO NOTHING RETURNING *`,
    values
  );
  return res.rows[0] || getNftMigration(tokenId);
}
