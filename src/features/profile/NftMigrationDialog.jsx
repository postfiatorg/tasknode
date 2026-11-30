import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Circle, ExternalLink, Loader2, TriangleAlert, X } from "lucide-react";
import { requestJson } from "../../api";
import { transactionExplorerHref } from "../../pftl-explorer.js";
import { MIGRATION_STEPS, deriveNewChainAccount, runNftMigrationBatch, signAndBurnNft, waitForNftMint } from "./nft-migration.js";
import { profileNftImageCandidates } from "./profile-nft-images.js";
import "./profile-nft-migration.css";

const imageCandidatesForNft = (nft) => profileNftImageCandidates(nft);

const NEW_CHAIN_EXPLORER = "https://postfiat.org/explorer/#/nft/";

function postMigrate(payload) {
  return requestJson("/api/profile/nft/migrate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(90_000),
  });
}

function StepIcon({ state }) {
  if (state === "done") return <Check aria-label="done" size={14} />;
  if (state === "active") return <Loader2 aria-label="in progress" className="pf-mig-spin" size={14} />;
  if (state === "failed") return <TriangleAlert aria-label="failed" size={14} />;
  return <Circle aria-label="waiting" size={14} />;
}

function stepState(row, index) {
  const at = MIGRATION_STEPS.findIndex((s) => s.key === row.step);
  if (row.state === "done") return "done";
  if (row.state === "stopped") return "waiting";
  if (at === -1) return "waiting";
  if (index < at) return "done";
  if (index === at) return row.state === "failed" ? "failed" : row.state === "running" ? "active" : "waiting";
  return "waiting";
}

function MigrationRow({ row, pftlExplorerUrl }) {
  // Try each image source in turn, the same way the gallery tile does.
  const candidates = useMemo(() => imageCandidatesForNft(row.nft), [row.nft]);
  const [imageIndex, setImageIndex] = useState(0);
  const image = candidates[imageIndex] || "";
  const burnHref = row.migration?.burnTxHash ? transactionExplorerHref(row.migration.burnTxHash, pftlExplorerUrl) : "";
  const nftHref = row.migration?.targetNftId && row.state === "done" ? `${NEW_CHAIN_EXPLORER}${row.migration.targetNftId}` : "";
  return (
    <li className={`pf-mig-row is-${row.state}`}>
      <div className="pf-mig-thumb">
        {image && <img alt="" onError={() => setImageIndex((index) => index + 1)} src={image} />}
      </div>
      <div className="pf-mig-body">
        <strong>{row.nft.title || "Portrait"}</strong>
        <ol className="pf-mig-steps">
          {MIGRATION_STEPS.map((step, index) => {
            const state = stepState(row, index);
            return (
              <li className={`is-${state}`} key={step.key}>
                <StepIcon state={state} />
                <span>{step.label}</span>
              </li>
            );
          })}
        </ol>
        {row.state === "done" && (
          <p className="pf-mig-proof">
            Moved.{" "}
            {burnHref && (
              <a href={burnHref} rel="noreferrer" target="_blank">
                Old copy destroyed <ExternalLink size={11} />
              </a>
            )}{" "}
            {nftHref && (
              <a href={nftHref} rel="noreferrer" target="_blank">
                New copy <ExternalLink size={11} />
              </a>
            )}
          </p>
        )}
        {row.note && !row.error && row.state === "running" && <p className="pf-mig-note">{row.note}</p>}
        {row.error && <p className={row.state === "stopped" ? "pf-mig-note" : "pf-mig-error"} role={row.state === "stopped" ? undefined : "alert"}>{row.error}</p>}
      </div>
    </li>
  );
}

// `nfts` is the list to move (one, or all). The dialog runs them one after another.
export function NftMigrationDialog({
  nfts = [],
  linkedWalletAddress = "",
  walletSecret = null,
  onWalletUnlock = null,
  onClose,
  onFinished = null,
  pftlExplorerUrl = "",
  signAndBurn = signAndBurnNft,
  waitForMint = waitForNftMint,
} = {}) {
  const [rows, setRows] = useState(() => nfts.map((nft) => ({ nft, state: "waiting", step: "", migration: null, error: "", note: "" })));
  // confirm -> moving (the first portrait all the way, then the rest; needs the user to stay) -> finished
  const [phase, setPhase] = useState("confirm");
  const [halted, setHalted] = useState("");
  const [newAccount, setNewAccount] = useState("");
  const running = useRef(false);
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);
  const mnemonic = walletSecret?.mnemonic || "";
  const walletReady = Boolean(mnemonic && linkedWalletAddress);

  useEffect(() => {
    let cancelled = false;
    if (!mnemonic) return undefined;
    deriveNewChainAccount(mnemonic)
      .then(({ account }) => {
        if (!cancelled) setNewAccount(account.account);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mnemonic]);

  const patchRow = useCallback((index, patch) => {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }, []);

  const start = useCallback(async () => {
    if (running.current || !walletReady) return;
    running.current = true;
    setPhase("moving");
    setHalted("");
    // The first portrait goes all the way before any other is destroyed; a problem that will not
    // clear by itself stops further burns. See runNftMigrationBatch.
    const order = rows.map((_, index) => index).filter((index) => rows[index].state !== "done");
    const outcome = await runNftMigrationBatch({
      nfts: order.map((index) => rows[index].nft),
      signAndBurn,
      waitForMint,
      request: postMigrate,
      mnemonic,
      linkedWalletAddress,
      cancelled: () => closed.current,
      onRow: (k, patch) => patchRow(order[k], patch),
    });
    running.current = false;
    if (closed.current) return;
    setHalted(outcome.halted || "");
    setPhase("finished");
    if (typeof onFinished === "function") onFinished();
  }, [linkedWalletAddress, mnemonic, onFinished, patchRow, rows, signAndBurn, waitForMint, walletReady]);

  // Closing while new copies are still being created is fine: they finish on their own.
  const close = useCallback(() => {
    closed.current = true;
    if (phase === "moving" && typeof onFinished === "function") onFinished();
    onClose();
  }, [onClose, onFinished, phase]);

  const doneCount = useMemo(() => rows.filter((row) => row.state === "done").length, [rows]);
  const failedCount = useMemo(() => rows.filter((row) => row.state === "failed").length, [rows]);
  const openCount = useMemo(() => rows.filter((row) => row.state !== "done").length, [rows]);
  const burnedCount = useMemo(() => rows.filter((row) => row.state === "running" && row.migration?.burned).length, [rows]);
  const many = rows.length > 1;

  return (
    <div aria-labelledby="pf-mig-title" aria-modal="true" className="pf-mig-backdrop" role="dialog">
      <div className="pf-mig-dialog">
        <header>
          <h2 id="pf-mig-title">Move to the new chain</h2>
          <button aria-label="Close" className="pf-mig-close" onClick={close} type="button">
            <X size={16} />
          </button>
        </header>

        {phase === "confirm" && (
          <div className="pf-mig-intro">
            <p>
              This moves {many ? `${rows.length} portraits` : "this portrait"} from the old chain to postfiatl1v2.
              Your new-chain account is prepared first. Then the old copy is destroyed and the new copy is created in your
              new-chain account, with the same image.
              {many && " The first portrait is moved all the way before any other is touched."}
            </p>
            <p><strong>This cannot be undone.</strong></p>
            {newAccount && (
              <p className="pf-mig-account">
                Your new-chain account, from the same 24 words: <span className="tn-mono">{newAccount}</span>
              </p>
            )}
          </div>
        )}

        {phase === "finished" && (
          <p className={`pf-mig-summary ${openCount ? "has-failed" : "is-ok"}`} role="status">
            {openCount === 0
              ? `Done. ${doneCount} ${doneCount === 1 ? "portrait is" : "portraits are"} now on the new chain.`
              : `${doneCount} moved, ${openCount} not finished.${halted ? ` Stopped: ${halted}` : ""}${
                  burnedCount
                    ? ` ${burnedCount === 1 ? "One portrait is" : `${burnedCount} portraits are`} already destroyed on the old chain: ${
                        burnedCount === 1 ? "it is" : "they are"
                      } safe and will be created on the new chain without you doing anything again.`
                    : ""
                }${failedCount || halted ? " You can try the unfinished ones again; nothing is destroyed twice." : ""}`}
          </p>
        )}

        <ul className="pf-mig-list">
          {rows.map((row) => (
            <MigrationRow key={row.nft.id} pftlExplorerUrl={pftlExplorerUrl} row={row} />
          ))}
        </ul>

        <footer>
          {!walletReady && (
            <>
              <span className="pf-mig-note">Unlock your wallet to sign.</span>
              {typeof onWalletUnlock === "function" && (
                <button className="pf-button" onClick={onWalletUnlock} type="button">Unlock wallet</button>
              )}
            </>
          )}
          {walletReady && phase === "confirm" && (
            <button className="pf-button is-primary" onClick={() => void start()} type="button">
              {many ? `Move ${rows.length} portraits` : "Move this portrait"}
            </button>
          )}
          {phase === "moving" && (
            <span className="pf-mig-note">
              {many
                ? "Keep this window open while the portraits are signed. If you close it, portraits already destroyed are still created on the new chain on their own; the others are left untouched."
                : "Keep this window open while the portrait is signed. Once the old copy is destroyed, the new copy is created on its own, even if you close this window."}
            </span>
          )}
          {walletReady && phase === "finished" && (failedCount > 0 || Boolean(halted)) && (
            <button className="pf-button is-primary" onClick={() => void start()} type="button">Try again</button>
          )}
          <button className="pf-button" onClick={close} type="button">{phase === "confirm" ? "Cancel" : "Close"}</button>
        </footer>
      </div>
    </div>
  );
}
