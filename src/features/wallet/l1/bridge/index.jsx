import { useState } from "react";
import { useL1Wallet } from "../client.jsx";
import { Card } from "../ui.jsx";
import Withdraw from "./Withdraw.jsx";
import { takeBridgeDirection } from "./direction.js";
import SolanaDeposit from "./SolanaDeposit.jsx";

export default function BridgeTab() {
  const client = useL1Wallet();
  const [direction, setDirection] = useState(takeBridgeDirection);
  if (!client.unlocked || !client.address) return <p>Unlock your Post Fiat wallet to bridge USDC.</p>;
  // Both halves stay mounted, so a deposit or payout in progress keeps being tracked while hidden.
  return <>
    <Card as="div" className="l1-view l1-source">
      <span className="l1-eyebrow">What do you want to do</span>
      <div className="l1-seg" role="radiogroup" aria-label="Deposit or withdraw">
        {[["deposit", "Deposit USDC"], ["withdraw", "Withdraw USDC"]].map(([id, label]) => <label key={id}>
          <input type="radio" name="bridge-direction" value={id} checked={direction === id} onChange={() => setDirection(id)} />
          <span>{label}</span></label>)}
      </div>
    </Card>
    <div className="l1-source-pane" hidden={direction !== "deposit"}>
      <SolanaDeposit key={`s:${client.accountId}:${client.address}`} client={client} />
    </div>
    <div hidden={direction !== "withdraw"}><Withdraw key={`w:${client.chainId}:${client.accountId}:${client.address}`} client={client} visible={direction === "withdraw"} /></div>
  </>;
}
