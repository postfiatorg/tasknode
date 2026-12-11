import { CHAIN_ID } from "./lib/utils.js";
import { Notice } from "./ui.jsx";

// Shown on every L1 wallet and NAVCoin page while the network is a test network.
export default function Experimental() {
  return <div className="l1-experimental" data-testid="l1-experimental"><Notice tone="warning" title="Testnet">Use small amounts on {CHAIN_ID}. Services may change or pause without notice.</Notice></div>;
}
