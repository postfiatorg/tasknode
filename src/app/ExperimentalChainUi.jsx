import { FlaskConical, X } from "lucide-react";
import "./experimental-chain.css";

// Loaded on demand so the main page bundle stays inside its size budget.

export function ExperimentalChainSwitch({ available, on, onChange, sidebarOpen }) {
  if (!available || !sidebarOpen) return null;
  return (
    <div className={on ? "experimental-chain-switch is-on" : "experimental-chain-switch"}>
      <span className="experimental-chain-copy">
        <strong>New chain</strong>
        <small>Experimental</small>
      </span>
      <button
        aria-checked={on}
        aria-label="Use the new chain (experimental)"
        className={on ? "toggle-switch on" : "toggle-switch"}
        onClick={() => onChange(!on)}
        role="switch"
        type="button"
      >
        <span />
      </button>
    </div>
  );
}

// Shown across the top of every screen while the new chain is switched on.
export function ExperimentalChainBanner({ on, onTurnOff }) {
  if (!on) return null;
  return (
    <div className="experimental-chain-banner" role="status">
      <FlaskConical size={14} strokeWidth={1.75} aria-hidden />
      <span>
        <strong>New chain (experimental) is on.</strong> Your wallet shows the new test chain. Tasks, rewards and
        your Context Doc still use the current chain.
      </span>
      <button onClick={() => onTurnOff()} type="button">
        <X size={14} aria-hidden />
        Turn off
      </button>
    </div>
  );
}
