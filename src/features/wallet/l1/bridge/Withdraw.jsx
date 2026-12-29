import { lazy, Suspense, useEffect, useState } from "react";
import { savedBurn, solanaOffered, trackingKey } from "./solana-offer.js";

const SolanaWithdraw = lazy(() => import("./SolanaWithdraw.jsx"));
const checking = <p role="status">Checking availability…</p>;

export default function Withdraw({ client, visible = true }) {
  const key = trackingKey(client);
  // Keep tracking a recorded burn even when the service stops offering new withdrawals.
  const [offered, setOffered] = useState(() => savedBurn(key) ? true : null);
  useEffect(() => {
    if (offered !== null) return;
    let active = true;
    void solanaOffered().then(on => { if (active) setOffered(on); });
    return () => { active = false; };
  }, [offered]);
  if (offered === null) return checking;
  if (!offered) return <p role="status">Solana withdrawals are unavailable. Check again later.</p>;
  return <div className="l1-source-pane"><Suspense fallback={checking}>
    <SolanaWithdraw client={client} storageKey={key} visible={visible} />
  </Suspense></div>;
}
