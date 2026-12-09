import { Notice } from "./ui.jsx";

// Shown on every L1 wallet and NAVCoin page while the network is a test network.
export default function Experimental() {
  return <div className="l1-experimental" data-testid="l1-experimental"><Notice tone="warning" title="Testnet">Running on the Post Fiat post-quantum testnet (postfiat-testnet-1) with FastPay and Solana (Phantom) / Ethereum USDC bridging. Features can change or pause without notice, so use small amounts.</Notice></div>;
}
