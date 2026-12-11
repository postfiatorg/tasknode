import { lazy, Suspense, useEffect, useState } from "react";
import { Archive, Radio, Wallet, X } from "lucide-react";
import "./network-mode.css";

// Loaded on demand so the main application bundle stays inside its gzip budget.
const HistoryPortModal = lazy(() => import("./HistoryPortModal.jsx"));

export function NetworkModeSwitch({
  available,
  forcedL1Only = false,
  isL1,
  l1ChainId = "postfiat-testnet-1",
  saving = false,
  error = "",
  onToggle,
  sidebarOpen,
}) {
  if (!available || !sidebarOpen) return null;
  const sublabel = forcedL1Only
    ? `${l1ChainId} · locked`
    : isL1
      ? l1ChainId
      : "Switch network";
  return (
    <div className={isL1 ? "network-mode-switch is-on" : "network-mode-switch"}>
      <span className="network-mode-copy">
        <strong>Post Fiat L1</strong>
        <small title={error || sublabel}>{error || sublabel}</small>
      </span>
      <button
        aria-checked={isL1}
        aria-label={`Post Fiat L1 (${l1ChainId})`}
        className={isL1 ? "toggle-switch on" : "toggle-switch"}
        disabled={saving || forcedL1Only}
        onClick={() => onToggle()}
        role="switch"
        type="button"
      >
        <span />
      </button>
    </div>
  );
}

export function NetworkModeBanner({
  accountId = "",
  isL1,
  forcedL1Only = false,
  chainId = "postfiat-testnet-1",
  l1WalletLinked = false,
  l1ExplorerUrl = "",
  saving = false,
  error = "",
  onSwitchToLegacy,
  onOpenWallet,
}) {
  const [portOpen, setPortOpen] = useState(false);
  useEffect(() => {
    setPortOpen(false);
  }, [accountId, chainId]);
  if (!isL1) return null;
  return (
    <>
      <div className="network-mode-banner" role="status">
        <Radio size={14} strokeWidth={1.75} aria-hidden />
        <span>
          <strong>Post Fiat L1 ({chainId})</strong> — Wallet, Tasks (<code>pf.msg.v1</code> / <code>pf.ptr</code> v5),
          FastPay rewards, and Context Doc are running on the new network.
          {!l1WalletLinked && " Link your Option D wallet to sign and receive FastPay payouts."}
          {error && ` ${error}`}
        </span>
        {!l1WalletLinked && typeof onOpenWallet === "function" && (
          <button className="is-accent" onClick={() => onOpenWallet()} type="button">
            <Wallet size={14} aria-hidden />
            Set up wallet
          </button>
        )}
        {l1WalletLinked && (
          <button className="is-accent" onClick={() => setPortOpen(true)} type="button">
            <Archive size={14} aria-hidden />
            Port history
          </button>
        )}
        {!forcedL1Only && (
          <button disabled={saving} onClick={() => onSwitchToLegacy()} type="button">
            <X size={14} aria-hidden />
            Switch to legacy
          </button>
        )}
      </div>
      {portOpen && (
        <Suspense fallback={null}>
          <HistoryPortModal
            key={`${accountId}:${chainId}`}
            accountId={accountId}
            chainId={chainId}
            l1ExplorerUrl={l1ExplorerUrl}
            onClose={() => setPortOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}
