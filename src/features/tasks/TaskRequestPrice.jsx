import { useEffect, useState } from "react";
import { requestJson } from "../../api.js";

const usd = value => `$${Number(value || 0).toFixed(2)}`;

// Says when a request is no longer free, before the member sends it.
export function TaskRequestPrice() {
  const [allowance, setAllowance] = useState(null);
  useEffect(() => {
    let live = true;
    requestJson("/api/tasks/request-allowance").then(result => { if (live && result.ok) setAllowance(result.body.allowance); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (!allowance || allowance.freeLeft > 5) return null;
  if (allowance.freeLeft) return <p className="task-request-wallet-note">{allowance.freeLeft} free {allowance.freeLeft === 1 ? "request" : "requests"} left today. After that you pay the model cost.</p>;
  return <p className="task-request-wallet-note" role="status">{allowance.canRequest
    ? `You have used your 25 free requests today. This one costs about ${usd(allowance.costUsd)} from your balance of ${usd(allowance.availableUsd)}.`
    : `You have used your 25 free requests today. The next costs about ${usd(allowance.costUsd)}, and your balance is ${usd(allowance.availableUsd)}. Add USDC, or wait until 00:00 UTC.`}</p>;
}
