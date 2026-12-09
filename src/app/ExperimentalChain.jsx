import { useCallback, useEffect, useState } from "react";
import { readExperimentalChain, writeExperimentalChain } from "./experimental-chain-store.js";

// The new post-quantum chain is opt-in, one person at a time. The current
// postfiatd Task Node stays the default. Turning this on shows the new-chain
// wallet in place of the current one; turning it off goes straight back.
// Nothing on the current chain is changed, frozen or migrated by this switch.

// Returns [on, setOn]. `available` is the server-wide setting: when the new
// chain is not offered at all, the switch is always off and hidden.
export function useExperimentalChain(accountId, available) {
  const [on, setOnState] = useState(() => available && readExperimentalChain(accountId));
  useEffect(() => {
    setOnState(available && readExperimentalChain(accountId));
  }, [accountId, available]);
  const setOn = useCallback((next) => {
    writeExperimentalChain(accountId, next);
    setOnState(Boolean(available && next));
  }, [accountId, available]);
  return [Boolean(available && on), setOn];
}
