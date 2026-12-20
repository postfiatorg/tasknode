import { useEffect, useMemo, useState } from "react";
import { Amount, KV, Notice, Spinner } from "../ui.jsx";
import { BridgeStages } from "./DepositView.jsx";
import { notifyWallet } from "./wallet-refresh.js";
import { payoutJob, payoutPace, payoutSettled, payoutSteps, STAGES, trackedSince } from "./solana-withdrawal.js";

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
      if (!document.hidden) timer = setTimeout(check, payoutPace(since, Date.now(), "settling").delay);
    }
    if (!manual) limit = setTimeout(() => stop("stopped"), Math.max(0, deadline - Date.now()));
    document.addEventListener("visibilitychange", check);
    void check();
    return () => stop();
  }, [client, job, visible, since, paidAt, state]);
  return { settled: state === "settled", stopped: state === "stopped", readError, recheck: () => setState("manual") };
}

export default function SolanaPayout({ burn, owner, client, visible = true, create, onDone }) {
  const [job, setJob] = useState(null), [error, setError] = useState("");
  const [retry, setRetry] = useState(0), [now, setNow] = useState(() => Date.now());
  const since = useMemo(() => trackedSince(burn), [burn]);
  useEffect(() => {
    let active = true, timer, stage;
    async function poll(register) {
      try {
        let value;
        try { value = await payoutJob(burn, register, owner); }
        catch (failure) {
          if (register || failure.status !== 404) throw failure;
          value = await payoutJob(burn, true, owner);
        }
        if (!active) return;
        setJob(value); setError(""); setNow(Date.now());
        if (value.stage === "paid" || value.stage === "failed") return;
        stage = value.stage;
      } catch (failure) {
        if (!active) return;
        // An answer from the service is shown as it is. A timeout or lost connection says nothing about the payout.
        setError(failure.status ? failure.message : "Still waiting for the payout service to answer."); setNow(Date.now());
      }
      timer = setTimeout(() => void poll(false), payoutPace(since, Date.now(), stage).delay);
    }
    void poll(create && retry === 0);
    return () => { active = false; clearTimeout(timer); };
  }, [burn, owner, create, retry, since]);
  useEffect(() => {
    if (job?.stage === "paid" && client) notifyWallet(client);
  }, [job, client]);
  // The last payout response time stays fixed while the paid panel is hidden.
  const { settled, stopped, readError, recheck } = useSettlement(client, job, visible, since, now);
  const { late } = payoutPace(since, now, job?.stage);
  return <div className="l1-stack">
    {client && <BridgeStages stagesLabel="Solana withdrawal stages" rows={payoutSteps(job, settled)} />}
    {job?.stage === "paid" ? <Notice tone="success" role="status" title={STAGES.paid}>
      {job.amount_atoms ? <Amount atoms={job.amount_atoms} unit="USDC" /> : "USDC"} was sent{job.recipient && ` to ${job.recipient}`}.
      <p>Solana signature <a className="l1-mono" style={{ overflowWrap: "anywhere" }} href={`https://explorer.solana.com/tx/${job.solana_tx}`} target="_blank" rel="noopener noreferrer">{job.solana_tx}</a></p>
      {client && (settled ? "Settled on Post Fiat." : !stopped && "Checking settlement on Post Fiat. Do not burn again.")}
    </Notice> : job?.stage === "failed" ? <Notice tone="danger" title={STAGES.failed}>
      {job.error || job.detail || "The payout service stopped."} Your PFUSDC burn is recorded. Payment status needs review. Do not burn again.
    </Notice> : job?.reconciling ? <Notice tone="warning" title="Checking your Solana payout">
      Your burn is recorded. We’re verifying the transfer. Do not burn again.
    </Notice> : <><p className="l1-status-line" role="status"><Spinner size={14} />{STAGES[job?.stage] || "Registering your payout"}…</p>
      <p className="l1-muted">A payout usually takes 6 to 10 minutes. It continues whether or not this screen stays open.</p></>}
    {client && (readError || stopped) && <Notice tone="warning" role="status"
      action={stopped && <button type="button" className="l1-btn" onClick={recheck}>Check again</button>}>
      {readError && "Could not read settlement status from Post Fiat. "}
      {stopped && "Still settling on Post Fiat. Automatic checks have stopped. Do not burn again."}
    </Notice>}
    {late && <Notice tone="warning" title="This is taking longer than usual">
      We still cannot confirm the result after 30 minutes. Do not burn again. This screen keeps checking once a minute. If you ask for help, quote burn ID {burn}.
    </Notice>}
    <KV rows={[[ "Burn on Post Fiat", <span className="l1-mono" style={{ overflowWrap: "anywhere" }}>{burn}</span> ]]} />
    {error && job?.stage !== "paid" && <Notice tone="info" role="status">{error} We could not check the payout for this burn ID. Do not burn again. Checking again in {late ? "a minute" : "eight seconds"}.</Notice>}
    {job?.stage === "failed" && <button type="button" className="l1-btn" onClick={() => { setJob(null); setRetry(n => n + 1); }}>Check payout status</button>}
    {job?.stage === "paid" && <button type="button" className="l1-btn" onClick={onDone}>{client && !settled ? "Back to withdrawals" : "Start another withdrawal"}</button>}
  </div>;
}
