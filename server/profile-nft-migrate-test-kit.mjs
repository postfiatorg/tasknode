// Test doubles for profile NFT migration tests.

// Stands in for server/repositories/profile-nft-migrations.js with the same two guards as
// saveNftMigration: `unlessStatus` (never overwrite a row in one of these statuses) and `onlyIf`
// (write only while these columns still hold these values). A refused write returns the row as it
// stands; a guarded write with no row returns null. Unset columns read as the table's defaults.
// An unset column reads as the table's default: "" for text, 0 for the numeric ones.
const same = (stored, wanted) => String(stored ?? (typeof wanted === "number" ? 0 : "")) === String(wanted ?? "");

export function migrationStore(rows = new Map()) {
  return {
    get: async (id) => (rows.has(id) ? { ...rows.get(id) } : null),
    save: async (id, patch, { unlessStatus = [], onlyIf = null } = {}) => {
      const current = rows.get(id);
      if (current && unlessStatus.includes(current.status)) return { ...current };
      if (onlyIf) {
        if (!current) return null;
        const holds = Object.entries(onlyIf).every(([key, value]) => same(current[key], value));
        if (!holds) return { ...current };
      }
      const next = { nftoken_id: id, ...(current || {}), ...patch, updated_at: "now" };
      rows.set(id, next);
      return { ...next };
    },
    // casNftMigration: the updated row, or null when this call wrote nothing.
    cas: async (id, patch, onlyIf) => {
      const current = rows.get(id);
      if (!current) return null;
      if (!Object.entries(onlyIf).every(([key, value]) => same(current[key], value))) return null;
      const next = { ...current, ...patch, updated_at: "now" };
      rows.set(id, next);
      return { ...next };
    },
  };
}

// The tests burn with placeholder blobs, which have no real transaction hash.
export const TEST_BURN_TX_HASH = "CD".repeat(32);
export const testBurnHash = () => TEST_BURN_TX_HASH;
