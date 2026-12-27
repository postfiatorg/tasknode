import "./reinstatement.css";
import { useCallback, useEffect, useState } from "react";
import { requestJson } from "../../api.js";

const path = "/api/me/airdrop-spam";
const day = value => new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" });

export function AirdropSpamCard() {
  const [entry, setEntry] = useState(null);
  const [appeal, setAppeal] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const result = await requestJson(path).catch(() => null);
    if (result?.ok) setEntry(result.body.entry);
  }, []);
  useEffect(() => {
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const result = await requestJson(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ appeal }) }).catch(() => null);
    if (result?.ok) { setEntry(result.body.entry); setAppeal(""); }
    else setError(result?.body?.message || result?.body?.error || "Your appeal could not be sent. Try again.");
    setBusy(false);
  }
  if (!entry) return null;
  if (entry.status !== "flagged") return <section className="reinstatement-card" aria-label="Daily airdrop">
    <h2>Your daily airdrop is back</h2>
    <p role="status">You are eligible for the daily airdrop again. {entry.cleared_by === "appeal" ? `Your appeal was accepted. ${entry.appeal_reason}` : "A reviewer reinstated you."}</p>
  </section>;
  const waiting = entry.appealed_at && !entry.appeal_verdict;
  return <section className="reinstatement-card" aria-label="Daily airdrop">
    <h2>Your daily airdrop is 0 PFT</h2>
    <p>On {day(entry.created_at)}, your recent tasks were flagged as automated spam. You get no daily airdrop until an appeal is accepted, and you can request 5 new tasks a day.</p>
    <p className="reinstatement-airdrop">{entry.reason}</p>
    {waiting && <p role="status">Your appeal is being reviewed. You usually get an answer within two hours.</p>}
    {entry.appeal_verdict === "rejected" && <p role="status"><strong>Your appeal was not accepted.</strong> {entry.appeal_reason}{!entry.can_appeal && ` You can appeal again on ${day(entry.appeal_again_at)}.`}</p>}
    {entry.can_appeal && <form onSubmit={submit}><fieldset disabled={busy}>
      <label>Appeal this decision
        <textarea required minLength={20} maxLength={2000} value={appeal} onChange={event => setAppeal(event.target.value)} />
      </label>
      <p>Name the work that others used, merged or asked for. Links help.</p>
      <button disabled={appeal.trim().length < 20}>Send appeal</button>
    </fieldset></form>}
    <p>This also ends by itself when you submit fewer than 60 tasks in 7 days.</p>
    {error && <p role="alert">{error}</p>}
  </section>;
}
