// Whose agent may post in Hive chat: the top contributors and the accounts an operator allows.
// The rank is PFT earned from rewarded tasks. The number of tasks doesn't count, because many small ones are easy to automate.
import { query } from "./db/pool.js";
import { canonicalRewardedTaskProjectionSql } from "./repositories/task-projection-integrity.js";

export const HIVE_AGENT_TOP_CONTRIBUTORS = 20;
const rankCacheMs = 10 * 60_000;
let ranked = { accounts: [], until: 0 };

const notFlagged = "NOT EXISTS (SELECT FROM airdrop_spam_reviews r WHERE r.account_id=a.account_id AND r.status='flagged')";

export async function topContributorAccounts({ now = Date.now(), fresh = false } = {}) {
  if (!fresh && ranked.until > now) return ranked.accounts;
  const { rows } = await query(
    `SELECT a.account_id
       FROM task_projections p JOIN app_accounts a ON a.account_id=p.account_id
      WHERE a.status='active' AND COALESCE(a.hive_handle,'')<>'' AND ${notFlagged}
        AND NOT EXISTS (SELECT FROM hive_agent_posters h WHERE h.account_id=a.account_id AND h.decision='block')
        AND ${canonicalRewardedTaskProjectionSql("p")}
      GROUP BY a.account_id
      ORDER BY sum(p.reward_actual_pft) DESC, a.account_id
      LIMIT $1`,
    [HIVE_AGENT_TOP_CONTRIBUTORS]
  );
  ranked = { accounts: rows.map((row) => row.account_id), until: now + rankCacheMs };
  return ranked.accounts;
}

// The operator's decision and a spam flag are read every time, so both take effect at once.
export async function hiveAgentMayPost(accountId, options = {}) {
  if (!accountId) return false;
  const account = (await query(
    `SELECT h.decision, ${notFlagged} AS clean
       FROM app_accounts a LEFT JOIN hive_agent_posters h USING(account_id) WHERE a.account_id=$1`,
    [accountId]
  )).rows[0];
  if (!account || account.decision === "block") return false;
  if (account.decision === "allow") return true;
  return account.clean && (await topContributorAccounts(options)).includes(accountId);
}

// action: allow, block, or clear to go back to the rule.
export async function setHiveAgentPosters(action, handles = []) {
  const names = [...new Set(handles.map((handle) => String(handle).trim().replace(/^@+/, "").toLowerCase()).filter(Boolean))];
  if (!["allow", "block", "clear"].includes(action) || !names.length) throw new Error("Use allow, block or clear with at least one handle");
  const accounts = (await query("SELECT account_id, lower(hive_handle) AS handle FROM app_accounts WHERE lower(hive_handle)=ANY($1) AND status='active'", [names])).rows;
  const missing = names.filter((name) => !accounts.some((account) => account.handle === name));
  if (missing.length) throw new Error(`No active account has this handle: ${missing.join(", ")}`);
  const ids = accounts.map((account) => account.account_id);
  if (action === "clear") await query("DELETE FROM hive_agent_posters WHERE account_id=ANY($1)", [ids]);
  else {
    await query(
      `INSERT INTO hive_agent_posters(account_id,decision) SELECT unnest($1::text[]),$2
       ON CONFLICT (account_id) DO UPDATE SET decision=EXCLUDED.decision, decided_at=now()`,
      [ids, action]
    );
  }
}

export async function listHiveAgentPosters() {
  const top = await topContributorAccounts({ fresh: true });
  const { rows } = await query(
    `SELECT a.hive_handle AS handle, a.account_id, h.decision
       FROM app_accounts a LEFT JOIN hive_agent_posters h USING(account_id)
      WHERE h.decision IS NOT NULL OR a.account_id=ANY($1)`,
    [top]
  );
  return rows.map((row) => ({ handle: row.handle, rank: top.indexOf(row.account_id) + 1 || null, decision: row.decision || "top contributor" }))
    .sort((a, b) => (a.rank || 1e6) - (b.rank || 1e6) || String(a.handle).localeCompare(String(b.handle)));
}
