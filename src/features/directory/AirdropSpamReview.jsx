import "../tasks/reinstatement.css";
import { useCallback, useEffect, useState } from "react";
import { requestJson } from "../../api";

const path = "/api/operator/airdrop-spam";

// Only reviewers get entries back. Everyone else sees nothing here.
export function AirdropSpamReview() {
  const [rows, setRows] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const result = await requestJson(path).catch(() => null);
    if (result?.ok) setRows(result.body.entries);
  }, []);
  useEffect(() => { load(); }, [load]);
  async function reinstate(id) {
    setBusy(true);
    const result = await requestJson(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }).catch(() => null);
    if (result?.ok) { setRows(result.body.entries); setError(""); }
    else { setError(result?.body?.message || result?.body?.error || "That did not work. Try again."); await load(); }
    setBusy(false);
  }
  if (!rows.length && !error) return null;
  return <section className="reinstatement-card" aria-label="Flagged for spam">
    <h2>Flagged for spam · {rows.length}</h2>
    <p>These members get no daily airdrop. Reinstating one restores it, and the spam check leaves them alone for 14 days.</p>
    {error && <p role="alert">{error}</p>}
    {rows.map(row => <fieldset key={row.id} disabled={busy}>
      <p><strong>{row.handle ? `@${row.handle}` : row.account_id}</strong> · since {new Date(row.created_at).toLocaleDateString(undefined, { dateStyle: "medium" })}</p>
      <p>{row.reason}</p>
      {row.appeal ? <p className="reinstatement-airdrop"><strong>Appeal:</strong> {row.appeal}</p> : <p>No appeal yet.</p>}
      {row.appeal_verdict === "rejected" && <p>Kimi rejected it: {row.appeal_reason}</p>}
      <button type="button" onClick={() => reinstate(row.id)}>Reinstate</button>
    </fieldset>)}
  </section>;
}
