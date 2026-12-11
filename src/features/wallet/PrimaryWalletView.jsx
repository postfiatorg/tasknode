import { lazy, Suspense, useState } from "react";
import { ArrowLeft, History } from "lucide-react";

const L1WalletView = lazy(() => import("./l1/L1WalletView.jsx"));
const WalletView = lazy(() => import("./WalletView").then((module) => ({ default: module.WalletView })));

export default function PrimaryWalletView({
  l1Enabled,
  forcedL1Only = false,
  l1AccountId,
  isAccountCurrent,
  onL1WalletLinked = null,
  legacyProps,
}) {
  const [showLegacy, setShowLegacy] = useState(false);

  if (!l1Enabled) {
    return (
      <Suspense fallback={<div className="status-banner">Loading wallet</div>}>
        <WalletView {...legacyProps} />
      </Suspense>
    );
  }

  if (showLegacy && !forcedL1Only) {
    return (
      <div className="l1-legacy-wrap">
        <div className="l1-legacy-bar" role="region" aria-label="Legacy wallet notice">
          <span>
            <History size={14} aria-hidden />
            <strong>Legacy wallet</strong> · <code>postfiatd</code> · Transactions here use your <code>r…</code> address.
          </span>
          <button type="button" className="l1-btn is-sm is-primary" onClick={() => setShowLegacy(false)}>
            <ArrowLeft size={14} aria-hidden />
            Back to L1 / FastPay wallet
          </button>
        </div>
        <Suspense fallback={<div className="status-banner">Loading legacy wallet</div>}>
          <WalletView {...legacyProps} />
        </Suspense>
      </div>
    );
  }

  return (
    <Suspense fallback={<div className="status-banner">Loading wallet</div>}>
      <L1WalletView
        key={l1AccountId || "signed-out"}
        accountId={l1AccountId}
        isAccountCurrent={isAccountCurrent}
        onOpenLegacyWallet={forcedL1Only ? null : () => setShowLegacy(true)}
        onL1WalletLinked={onL1WalletLinked}
      />
    </Suspense>
  );
}
