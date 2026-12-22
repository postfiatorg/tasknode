import { useEffect, useMemo, useRef, useState } from "react";
import { Amount, KV, Notice, Spinner } from "../ui.jsx";
import { BridgeStages } from "./DepositView.jsx";
import { notifyWallet } from "./wallet-refresh.js";
import { payoutDelay, payoutJob, payoutSettled, payoutSteps, payoutTiming, savedEstimate, STAGES, trackedSince, updateEstimate } from "./solana-withdrawal.js";

const SETTLEMENT_LIMIT_MS = 60 * 60 * 1000;

// The payout job is already paid. Even a manual recheck only reads the redemption.
function useSettlement(client, job, visible, since, paidAt) {
  const [state, setState] = useState("checking");
  const [readError, setReadError] = useState(false);
  useEffect(() => {
    if (job?.stage !== "paid" || !client || !visible || state === "settled" || state === "stopped") return undefined;
    const manual = state === "manual";
    const deadline = paidAt + SETTLEMENT_LIMIT_MS;
    let active = true, reading = false, timer, limit;
    function stop(next) {
      active = false;
      clearTimeout(timer);
      clearTimeout(limit);
      document.removeEventListener("visibilitychange", check);
      if (next) setState(next);
    }
    async function check() {
      clearTimeout(timer);
      if (!active || reading || document.hidden) return;
      if (!manual && Date.now() >= deadline) return stop("stopped");
      reading = true;
      let confirmed, failed = false;
      try { confirmed = await payoutSettled(client, job); }
      catch { failed = true; }
      reading = false;
      if (!active) return;
      setReadError(failed);
      if (confirmed) return stop("settled");
      if (manual) return stop("stopped");
      if (!document.hidden) timer = setTimeout(check, payoutDelay(since, Date.now()));
    }
    if (!manual) limit = setTimeout(() => stop("stopped"), Math.max(0, deadline - Date.now()));
    document.addEventListener("visibilitychange", check);
    void check();
    return () => stop();
  }, [client, job, visible, since, paidAt, state]);
  return { settled: state === "settled", stopped: state === "stopped", readError, recheck: () => setState("manual") };
}

const holds = {
  prover_offline: "The withdrawal service is offline. Your withdrawal stays queued until it’s back online.",
  stopped: "Withdrawals are paused. Your withdrawal stays queued until they resume.",
  expired: "The withdrawal window has ended. Your withdrawal stays queued for the next window.",
  closing: "The withdrawal window is closing. Your withdrawal stays queued.",
};

function progress(job) {
  if (!job) return "Checking your withdrawal";
  if (job.reconciling) return "Checking your Solana payout";
  if (job.stage === "queued") {
    if (job.phase === "confirming") return "Waiting for checkpoint confirmation";
    if (job.phase === "checkpoint" || job.code === "checkpoint") return "Waiting for the Solana checkpoint";
  }
  return STAGES[job.stage];
}

export default function SolanaPayout({ burn, owner, client, visible = true, create, initialEstimate, onDone }) {
  const [job, setJob] = useState(null), [error, setError] = useState(false);
  const [estimate, setEstimate] = useState(() => savedEstimate(burn) ?? initialEstimate);
  const latest = useRef(estimate);
  const [retry, setRetry] = useState(0), [now, setNow] = useState(() => Date.now());
  const since = useMemo(() => trackedSince(burn), [burn]);
  useEffect(() => {
    let active = true, timer;
    async function poll(register) {
      try {
        let value;
        try { value = await payoutJob(burn, register, owner); }
        catch (failure) {
          if (register || failure.status !== 404) throw failure;
          value = await payoutJob(burn, true, owner);
        }
        if (!active) return;
        const at = Date.now();
        setJob(value); setError(false); setNow(at);
        if (value.stage === "paid" || value.stage === "failed") return;
        latest.current = updateEstimate(burn, latest.current, value.eta_minutes, at);
        setEstimate(latest.current);
      } catch {
        if (!active) return;
        setError(true); setNow(Date.now());
      }
      timer = setTimeout(() => void poll(false), payoutDelay(since, Date.now()));
    }
    void poll(create && retry === 0);
    return () => { active = false; clearTimeout(timer); };
  }, [burn, owner, create, retry, since]);
  useEffect(() => {
    if (job?.stage === "paid" && client) notifyWallet(client);
  }, [job, client]);
  // The last payout response time stays fixed while the paid panel is hidden.
  const { settled, stopped, readError, recheck } = useSettlement(client, job, visible, since, now);
  const hold = ["queued", "reading", "proving"].includes(job?.stage) && holds[job.code];
  const recorded = job || initialEstimate;
  return <div className="l1-stack">
    {client && <BridgeStages stagesLabel="Solana withdrawal stages" rows={payoutSteps(hold || (!job && initialEstimate) ? { stage: "queued" } : job, settled)} />}
    {job?.stage === "paid" ? <Notice tone="success" role="status" title={STAGES.paid}>
      {job.amount_atoms ? <Amount atoms={job.amount_atoms} unit="USDC" /> : "USDC"} was sent{job.recipient && ` to ${job.recipient}`}.
      <p>Solana signature <a className="l1-mono" style={{ overflowWrap: "anywhere" }} href={`https://explorer.solana.com/tx/${job.solana_tx}`} target="_blank" rel="noopener noreferrer">{job.solana_tx}</a></p>
      {client && (settled ? "Settled on Post Fiat." : !stopped && "Checking settlement on Post Fiat. Do not burn again.")}
    </Notice> : job?.stage === "failed" ? <Notice tone="danger" title={STAGES.failed}>
      Your withdrawal is recorded. Do not burn again. Keep your burn ID for review.
    </Notice> : <>
      <p className="l1-status-line" role="status"><Spinner size={14} />{hold ? STAGES.queued : progress(job)}…</p>
      {hold ? <p className="l1-muted">{hold}</p> : recorded && estimate && <p className="l1-muted">{payoutTiming(estimate, now)}</p>}
      {recorded && <p>Your withdrawal is recorded. Do not burn again.</p>}
    </>}
    {client && (readError || stopped) && <Notice tone="warning" role="status"
      action={stopped && <button type="button" className="l1-btn" onClick={recheck}>Check again</button>}>
      {readError && "Could not read settlement status from Post Fiat. "}
      {stopped && "Still settling on Post Fiat. Automatic checks have stopped. Do not burn again."}
    </Notice>}
    <KV rows={[[ "Burn on Post Fiat", <span className="l1-mono" style={{ overflowWrap: "anywhere" }}>{burn}</span> ]]} />
    {error && job?.stage !== "paid" && <Notice tone="info" role="status">We couldn’t check this payout. We’ll keep trying.{!recorded && " Do not burn again."}</Notice>}
    {job?.stage === "failed" && <button type="button" className="l1-btn" onClick={() => { setJob(null); setRetry(n => n + 1); }}>Check payout status</button>}
    {job?.stage === "paid" && <button type="button" className="l1-btn" onClick={onDone}>{client && !settled ? "Back to withdrawals" : "Start another withdrawal"}</button>}
  </div>;
}
