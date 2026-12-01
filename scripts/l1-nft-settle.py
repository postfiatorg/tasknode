#!/home/postfiat/.pft/venv/bin/python3
"""Quote, sign and settle one NFT transaction on postfiat-wan-devnet-2, then confirm it on all six validators.

Usage:
  l1_nft.py submit --wallet-dir DIR --operation-json JSON
  l1_nft.py info --nft-id ID
  l1_nft.py issuer-nfts --issuer ADDR [--collection-id ID]
  l1_nft.py account-nfts --account ADDR
  l1_nft.py account --address ADDR [--funder ADDR] [--issuer ADDR]
  l1_nft.py fund --wallet-dir DIR --address ADDR [--amount ATOMS] [--keep-atoms ATOMS]
Prints one JSON object. The wallet backup never leaves this machine; only the signed transaction is uploaded.
A refused or failed command prints {"ok": false, "reason": <short code>, "error": <the node's first error line>}.
"""
from __future__ import annotations

import argparse
import json
import secrets
import shlex
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

try:
    from pft_wallet import ce22
    from pft_wallet.config import load_config
    Ce22Error = ce22.Ce22Error
except ImportError:  # the tests load this file without the wallet package
    ce22 = None
    load_config = None

    class Ce22Error(RuntimeError):
        pass

SDK = "/home/postfiat/var/train-a-r1/target/release/postfiat-rpc-sdk"

# Codes the node uses for refusals that matter to a migration. A code not listed here is still
# found when the node prints it in backticks or as its own `code:` segment.
KNOWN_REASONS = (
    "missing_owner", "below_account_reserve", "storage_writer_busy", "insufficient_reserve",
    "insufficient_funds", "fee_too_low", "bad_sequence", "duplicate_nft", "nft_serial_already_used",
    "bad_nft_definition", "wrong_transaction_kind", "not_converged", "mempool_not_empty",
)
SNAKE = set("abcdefghijklmnopqrstuvwxyz0123456789_")


def first_error_line(text: str) -> str:
    """The line that says what went wrong. The node prints it first, then its whole usage text."""
    body = (text or "").strip()
    for marker in ("\nusage:", "\nUsage:"):
        if marker in body:
            body = body.split(marker, 1)[0]
    lines = [line.strip() for line in body.splitlines() if line.strip()]
    for line in lines:
        if line.lower().startswith("error"):
            return line[:600]
    return (lines[0] if lines else "the command failed without a message")[:600]


def _is_code(word: str) -> bool:
    return "_" in word and len(word) <= 64 and all(ch in SNAKE for ch in word)


def reason_code(text: str) -> str:
    """A short machine-readable reason, for example `missing_owner`, from a node error text."""
    body = text or ""
    if "held by another process" in body:
        return "storage_writer_busy"
    if "not at exact-six convergence" in body:
        return "not_converged"
    if "mempool is not empty" in body:
        return "mempool_not_empty"
    for code in KNOWN_REASONS:
        if code in body:
            return code
    for segment in body.split("`")[1::2]:
        if _is_code(segment.strip()):
            return segment.strip()
    for segment in body.split(":"):
        words = segment.strip().split()
        if len(words) == 1 and _is_code(words[0]):
            return words[0]
    return "node_error"


class NodeCommandError(Ce22Error):
    """A failed remote command. `definitive` is True when the node itself answered with an error
    (it ran and refused), False when the validator could not be reached or did not answer in time."""

    def __init__(self, validator_index, text, *, definitive):
        self.first_line = first_error_line(text)
        self.reason = reason_code(text) if definitive else "validator_unreachable"
        self.definitive = definitive
        super().__init__(f"validator-{validator_index} command failed: {self.first_line}")


def failure(stage: str, reason: str, error: str, **extra) -> dict:
    return {"ok": False, "stage": stage, "reason": reason, "error": str(error)[:600], **extra}


def rt(config):
    # The validators run train-a-r9; the wallet tool's configured runtime path is older.
    return "/opt/postfiat/releases/train-a-r9/postfiat-node"


def topology(config):
    return "/etc/postfiat/releases/train-a-r9/topology.json"


# One login per validator is kept open and reused, also by the next run of this script.
# A fresh login costs about three seconds; a reused one costs almost nothing.
SSH_SHARE_DIR = Path.home() / ".ssh"
SSH_SHARE = [
    "-o", "ControlMaster=auto", "-o", f"ControlPath={SSH_SHARE_DIR}/nftmig-%C", "-o", "ControlPersist=600",
]


def ssh(validator, command, *, timeout=120):
    try:
        done = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", *SSH_SHARE, validator.user_host, shlex.join(command)],
            text=True, capture_output=True, timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired:
        raise NodeCommandError(validator.index, f"no answer within {timeout} s", definitive=False) from None
    if done.returncode != 0:
        # ssh itself exits 255 when it cannot reach the validator; anything else is the node's own answer.
        raise NodeCommandError(validator.index, done.stderr or done.stdout, definitive=done.returncode != 255)
    return done.stdout


def on_all(config, call):
    # Ask the six validators at the same time instead of one after another.
    fleet = ce22.validators(config)
    with ThreadPoolExecutor(max_workers=len(fleet)) as pool:
        return list(pool.map(call, fleet))


def six_status(config, rows=None):
    # Same checks as the wallet tool's exact-six status, read from all six at once.
    if rows is None:
        rows = on_all(config, lambda v: node(config, v, ["status", "--data-dir", v.data_dir]))
    heights = {int(row["block_height"]) for row in rows}
    tips = {str(row["block_tip_hash"]) for row in rows}
    roots = {str(row["state_root"]) for row in rows}
    if len(heights) != 1 or len(tips) != 1 or len(roots) != 1:
        raise Ce22Error("validators are not at exact-six convergence")
    if {str(row.get("genesis_hash", "")) for row in rows} != {config.require("ce22.genesis_hash")}:
        raise Ce22Error("genesis differs from configured authority")
    if any(int(row.get("mempool_pending", -1)) != 0 for row in rows):
        raise Ce22Error("mempool is not empty")
    return {
        "schema": "pft-ce22-exact-six-status-v1", "ok": True, "height": heights.pop(),
        "block_tip_hash": tips.pop(), "state_root": roots.pop(), "validator_count": 6,
    }


def node(config, validator, args, *, as_postfiat=False, timeout=120, allow_error=False):
    cmd = (["sudo", "-u", "postfiat"] if as_postfiat else []) + [rt(config), *args]
    last = None
    for attempt in range(6):
        try:
            out = ssh(validator, cmd, timeout=timeout)
            return json.loads(out)
        except NodeCommandError as error:
            last = error
            if error.reason == "storage_writer_busy":
                time.sleep(2 + attempt)
                continue
            if allow_error:
                return {"ok": False, "error": error.first_line, "reason": error.reason, "definitive": error.definitive}
            raise
    if allow_error:
        return {"ok": False, "error": last.first_line, "reason": last.reason, "definitive": last.definitive}
    raise last


def rpc(config, validator, method, flags, **kw):
    return node(config, validator, ["rpc", "--method", method, "--data-dir", validator.data_dir, *flags], **kw)


def rpc_error(row) -> tuple[str, str]:
    """(reason, first line) for a failed rpc answer: either the node's JSON error or a command failure."""
    error = row.get("error")
    if isinstance(error, dict):
        text = str(error.get("message") or error.get("code") or "rpc error")
    else:
        text = str(error or "rpc error")
    reason = row.get("reason") or reason_code(text)
    return reason, first_error_line(text)


def six(config, method, flags):
    return on_all(config, lambda validator: rpc(config, validator, method, flags, allow_error=True))


def nft_info_six(config, nft_id):
    rows = six(config, "nft_info", ["--nft-id", nft_id])
    views = []
    for row in rows:
        result = row.get("result") if row.get("ok") is True else None
        views.append(result)
    return views


def account_view(config, address, funder="", issuer=""):
    """Whether `address` exists on the new chain, read from all six validators.

    Missing accounts read as zero balance and sequence. Transfer quotes include pending
    transfers, but their sender must already exist before pending transfers are applied.
    Use that sender lookup to disambiguate an existing empty account from pending funding.
    """
    def read(validator):
        # One after another on each validator: two reads at once fight over the storage lock.
        row = {"account": rpc(config, validator, "account", ["--address", address], allow_error=True)}
        if funder:
            row["quote"] = rpc(config, validator, "transfer_fee_quote", [
                "--from", funder, "--to", address, "--amount", "1"], allow_error=True)
            account = row["account"].get("result") or {}
            quote = row["quote"].get("result") or {}
            if quote.get("recipient_exists") is True and int(account.get("balance") or 0) == 0 and int(account.get("sequence") or 0) == 0:
                row["owner_quote"] = rpc(config, validator, "transfer_fee_quote", [
                    "--from", address, "--to", funder, "--amount", "1"], allow_error=True)
        else:
            row["server"] = rpc(config, validator, "server_info", [], allow_error=True)
        if issuer and issuer != funder:
            row["issuer"] = rpc(config, validator, "account", ["--address", issuer], allow_error=True)
        return row

    rows = on_all(config, read)
    if len(rows) != 6:
        return failure("account", "account_not_on_six", "expected six validator account reads", present=len(rows))
    views = []
    for row in rows:
        if funder and row["quote"].get("ok") is not True:
            reason, line = rpc_error(row["quote"])
            return failure("account", reason, line)
        # The reserve as the node reports it: in the transfer quote, else in server_info's fees.
        reserve_source = (row["quote"]["result"] if row.get("quote", {}).get("ok") is True
                          else ((row.get("server") or {}).get("result") or {}).get("fees") if (row.get("server") or {}).get("ok") is True
                          else None)
        if row["account"].get("ok") is not True or reserve_source is None:
            bad = row["account"] if row["account"].get("ok") is not True else row.get("server") or {"error": "no reserve read"}
            reason, line = rpc_error(bad)
            return failure("account", reason, line)
        account = row["account"]["result"]
        reserve = int(reserve_source.get("account_reserve") or 0)
        view = {"balance": int(account.get("balance") or 0), "sequence": int(account.get("sequence") or 0),
                "account_reserve": reserve, "exists_rule": "balance_at_least_reserve"}
        view["exists"] = reserve > 0 and view["balance"] >= reserve
        if funder:
            result = row["quote"]["result"]
            if not isinstance(result.get("recipient_exists"), bool):
                return failure("account", "account_read_failed", "transfer quote omitted recipient existence")
            # A quote includes pending transfers. A missing account reads as zero balance and
            # zero sequence, so require positive evidence from the account read before any burn.
            if result["recipient_exists"] and view["balance"] == 0 and view["sequence"] == 0 and (row.get("owner_quote") or {}).get("ok") is not True:
                return failure("account", "account_not_on_six", "waiting for the funded account to appear in the ledger")
            if not result["recipient_exists"] and (view["balance"] > 0 or view["sequence"] > 0):
                return failure("account", "validators_disagree", "account and quote disagree about the recipient")
            view["exists"] = result["recipient_exists"]
            view["exists_rule"] = "confirmed_account_and_transfer_quote"
            if result.get("sender_balance") is None:
                return failure("account", "account_read_failed", "transfer quote omitted funder balance")
            try:
                sender_balance = int(result["sender_balance"])
            except (TypeError, ValueError):
                return failure("account", "account_read_failed", "transfer quote returned non-integer funder balance")
            view["funder"] = {"address": funder, "balance": sender_balance,
                              "sequence": int(result.get("sender_sequence") or 0)}
        if issuer:
            if issuer == funder and "balance" in view.get("funder", {}):
                view["issuer"] = {"address": issuer, "balance": view["funder"]["balance"]}
            elif "issuer" in row and row["issuer"].get("ok") is True:
                view["issuer"] = {"address": issuer, "balance": int(row["issuer"]["result"].get("balance") or 0)}
            else:
                reason, line = rpc_error(row.get("issuer") or {"error": "issuer not read"})
                view["issuer"] = {"address": issuer, "error": line, "reason": reason}
        views.append(view)
    agree = len({json.dumps(v, sort_keys=True) for v in views})
    if agree != 1:
        return failure("account", "validators_disagree", "the six validators do not agree on this account yet",
                       agree=agree, present=len(views))
    return {"ok": True, "address": address, "present": len(views), "agree": 1, **views[0]}


def wait_for_height(config, height, seconds):
    deadline = time.monotonic() + seconds
    while True:
        try:
            if int(six_status(config)["height"]) >= height:
                return True
        except Ce22Error:
            pass
        if time.monotonic() >= deadline:
            return False
        time.sleep(1)


def find_proposer(config, fleet, height):
    probe = node(config, fleet[0], ["block-proposer", "--data-dir", fleet[0].data_dir, "--height", str(height), "--view", "0"])
    name = str(probe.get("proposer") or "")
    index = name[len("validator-"):] if name.startswith("validator-") else ""
    if len(index) != 1 or not index.isdigit() or int(index) >= len(fleet):
        return None
    return fleet[int(index)]


def settle_round(config, proposer, height, root, admit, timings, lap):
    """Run the block round for the one admitted transaction. A refused admission or a failed round
    returns at once with the reason; only a round that reports success waits for all six."""
    if admit.get("ok") is False:
        reason, line = rpc_error(admit)
        if admit.get("definitive", True):
            return failure("admit", reason, line, height=height, proposer=f"validator-{proposer.index}", timings=timings)
    round_report, round_error = None, None
    try:
        round_report = node(config, proposer, [
            "transport-peer-certified-mempool-round", "--data-dir", proposer.data_dir,
            "--topology", topology(config),
            "--key-file", f"{proposer.data_dir}/validator_keys.json",
            "--proposal-key-file", f"{proposer.data_dir}/validator_keys.json",
            "--require-local-proposer", "--quorum-early-full-propagation", "--local-apply-before-certified-send",
            "--artifact-dir", f"{root}/artifacts", "--height", str(height), "--view", "0",
            "--timeout-ms", "60000", "--send-retries", "2", "--retry-backoff-ms", "100",
            "--max-transactions", "1",
        ], as_postfiat=True, timeout=240)
    except NodeCommandError as error:
        round_error = error
    lap("block_round_s")
    # The round can fail after the block was made, so look once; never wait for a block after an error.
    failed = round_error is not None or (round_report or {}).get("round_ok") is False
    reached = wait_for_height(config, height, 2 if failed else 90)
    lap("wait_for_six_s")
    common = {
        "timings": timings, "height": height, "proposer": f"validator-{proposer.index}",
        "tx_id": ((admit.get("result") or {}).get("tx_id") or admit.get("tx_id") or (round_report or {}).get("submitted_tx_id")),
        "round_ok": None if round_report is None else round_report.get("round_ok"), "artifact_dir": root,
    }
    if reached:
        return {"ok": True, **common}
    if round_error is not None:
        return failure("round", round_error.reason, round_error.first_line, **common)
    if failed:
        return failure("round", "round_not_ok", "the block round reported it did not finish", **common)
    return failure("wait", "not_on_six", "the block did not reach all six validators in time", **common)


def submit(config, wallet_dir: Path, operation: dict) -> dict:
    key = json.loads((wallet_dir / "transparent-0.key.json").read_text())
    source = key["address"]
    fleet = ce22.validators(config)
    clock, timings = time.monotonic(), {}

    def lap(name):
        nonlocal clock
        now = time.monotonic()
        timings[name] = round(now - clock, 1)
        clock = now

    status = six_status(config)
    height = int(status["height"]) + 1
    lap("height_s")
    quote = rpc(config, fleet[0], "nft_fee_quote", [
        "--source", source, "--operation-json", json.dumps(operation, separators=(",", ":")),
    ], allow_error=True)
    if quote.get("ok") is not True:
        reason, line = rpc_error(quote)
        return failure("quote", reason, line, source=source, timings=timings)
    lap("quote_s")
    with tempfile.TemporaryDirectory() as tmp:
        quote_file = Path(tmp) / "quote.json"
        signed_file = Path(tmp) / "signed.json"
        quote_file.write_text(json.dumps(quote))
        done = subprocess.run([
            SDK, "wallet-sign-nft-transaction", "--backup-file", str(wallet_dir / "transparent-0.backup.json"),
            "--quote-response", str(quote_file), "--output", str(signed_file),
        ], capture_output=True, text=True)
        if done.returncode != 0:
            return failure("sign", "sign_failed", first_error_line(done.stderr), source=source, timings=timings)
        signed = json.loads(signed_file.read_text())
    proposer = find_proposer(config, fleet, height)
    if proposer is None:
        return failure("proposer", "proposer_unknown", "the next block proposer could not be read", timings=timings)
    root = str(PurePosixPath(proposer.data_dir) / "pft-wallet" / f"nft-migration-{secrets.token_hex(6)}")
    # The signed transaction goes to the node on its command line; only the artifact folder is needed there.
    ssh(proposer, ["install", "-d", "-o", "postfiat", "-g", "postfiat", "-m", "700", root])
    lap("sign_and_find_proposer_s")
    admit = node(config, proposer, [
        "mempool-submit-signed-nft-transaction", "--data-dir", proposer.data_dir,
        "--signed-nft-transaction-json", json.dumps(signed, separators=(",", ":")),
    ], as_postfiat=True, allow_error=True)
    lap("admit_s")
    out = settle_round(config, proposer, height, root, admit, timings, lap)
    out.update({"source": source, "fee": (quote.get("result") or {}).get("minimum_fee"),
                "admit": {k: admit.get(k) for k in ("ok", "tx_id", "error", "reason", "schema", "status") if k in admit}})
    return out


def fund(config, wallet_dir: Path, address: str, amount: int, keep_atoms: int) -> dict:
    """Create `address` on the new chain by sending it the account reserve (or `amount`, if larger)
    from the wallet in `wallet_dir`, then confirm all six validators show it."""
    key = json.loads((wallet_dir / "transparent-0.key.json").read_text())
    source = key["address"]
    if source == address:
        return failure("fund", "funder_is_recipient", "the funding wallet cannot fund itself")
    fleet = ce22.validators(config)
    clock, timings = time.monotonic(), {}

    def lap(name):
        nonlocal clock
        now = time.monotonic()
        timings[name] = round(now - clock, 1)
        clock = now

    before = account_view(config, address, funder=source)
    if before.get("ok") is not True:
        return before
    if before.get("exists"):
        return {"ok": True, "already_exists": True, "address": address, "account": before}
    reserve = int(before["account_reserve"])
    send = max(int(amount or 0), reserve)
    if send <= 0:
        return failure("fund", "reserve_unknown", "the node did not report an account reserve")
    status = six_status(config)
    height = int(status["height"]) + 1
    lap("height_s")
    request_id = f"nft-account-{secrets.token_hex(6)}"
    quote = rpc(config, fleet[0], "transfer_fee_quote", [
        "--id", request_id, "--from", source, "--to", address, "--amount", str(send)], allow_error=True)
    if quote.get("ok") is not True:
        reason, line = rpc_error(quote)
        return failure("quote", reason, line, source=source)
    result = quote["result"]
    if result.get("recipient_exists"):
        confirmed = account_view(config, address, funder=source)
        if confirmed.get("ok") and confirmed["exists"]:
            return {"ok": True, "already_exists": True, "address": address, "account": confirmed}
        return failure("confirm", "account_not_on_six", "waiting for the funded account on all six validators")
    after = result.get("sender_balance_after_amount_and_fee")
    if after is None or not result.get("sender_meets_reserve_after_transfer") or int(after) < keep_atoms:
        return failure("quote", "funding_wallet_low",
                       f"funding wallet holds {result.get('sender_balance')} atoms; sending {send} plus a fee of "
                       f"{result.get('minimum_fee')} would leave less than the {keep_atoms} atoms it must keep",
                       source=source, funder_balance=result.get("sender_balance"))
    if not result.get("recipient_meets_reserve_after_transfer"):
        return failure("quote", "below_account_reserve", f"{send} atoms would not meet the account reserve {reserve}")
    lap("quote_s")
    with tempfile.TemporaryDirectory() as tmp:
        request_file, quote_file, signed_file = (Path(tmp) / name for name in ("request.json", "quote.json", "signed.json"))
        made = subprocess.run([SDK, "request", "--method", "transfer_fee_quote", "--id", request_id, "--output", str(request_file),
                               "--from", source, "--to", address, "--amount", str(send)], capture_output=True, text=True)
        if made.returncode != 0:
            return failure("sign", "sign_failed", first_error_line(made.stderr))
        quote_file.write_text(json.dumps(quote))
        done = subprocess.run([
            SDK, "wallet-sign-quote", "--backup-file", str(wallet_dir / "transparent-0.backup.json"),
            "--quote-request", str(request_file), "--quote-response", str(quote_file), "--output", str(signed_file),
        ], capture_output=True, text=True)
        if done.returncode != 0:
            return failure("sign", "sign_failed", first_error_line(done.stderr))
        signed = json.loads(signed_file.read_text())
    proposer = find_proposer(config, fleet, height)
    if proposer is None:
        return failure("proposer", "proposer_unknown", "the next block proposer could not be read")
    root = str(PurePosixPath(proposer.data_dir) / "pft-wallet" / f"nft-account-{secrets.token_hex(6)}")
    ssh(proposer, ["install", "-d", "-o", "postfiat", "-g", "postfiat", "-m", "700", root])
    lap("sign_and_find_proposer_s")
    admit = rpc(config, proposer, "mempool_submit_signed_transfer", [
        "--signed-transfer-json", json.dumps(signed, separators=(",", ":"))], as_postfiat=True, allow_error=True)
    if admit.get("ok") is False and "definitive" not in admit:
        admit["definitive"] = True  # the node answered with a JSON refusal
    lap("admit_s")
    settled = settle_round(config, proposer, height, root, admit, timings, lap)
    if settled.get("ok") is not True:
        return {**settled, "address": address, "amount": send}
    confirmed = account_view(config, address, funder=source)
    if confirmed.get("ok") is not True or not confirmed.get("exists"):
        return failure("confirm", confirmed.get("reason") or "account_not_on_six",
                       confirmed.get("error") or "the new account is not yet shown by all six validators",
                       address=address, amount=send, height=settled.get("height"))
    return {"ok": True, "created": True, "address": address, "amount": send, "fee": result.get("minimum_fee"),
            "height": settled.get("height"), "tx_id": settled.get("tx_id"), "timings": timings, "account": confirmed}


def main() -> None:
    SSH_SHARE_DIR.mkdir(mode=0o700, exist_ok=True)
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("submit"); s.add_argument("--wallet-dir", required=True); s.add_argument("--operation-json", required=True)
    i = sub.add_parser("info"); i.add_argument("--nft-id", required=True)
    n = sub.add_parser("issuer-nfts"); n.add_argument("--issuer", required=True); n.add_argument("--collection-id")
    a = sub.add_parser("account-nfts"); a.add_argument("--account", required=True)
    c = sub.add_parser("account"); c.add_argument("--address", required=True); c.add_argument("--funder", default=""); c.add_argument("--issuer", default="")
    f = sub.add_parser("fund"); f.add_argument("--wallet-dir", required=True); f.add_argument("--address", required=True)
    f.add_argument("--amount", type=int, default=0); f.add_argument("--keep-atoms", type=int, default=0)
    sub.add_parser("status")
    args = parser.parse_args()
    config = load_config()
    try:
        out = run(config, args)
    except NodeCommandError as error:
        out = failure(args.cmd, error.reason, error.first_line)
    except Ce22Error as error:
        out = failure(args.cmd, reason_code(str(error)), first_error_line(str(error)))
    print(json.dumps(out))


def run(config, args) -> dict:
    if args.cmd == "submit":
        return submit(config, Path(args.wallet_dir), json.loads(args.operation_json))
    if args.cmd == "fund":
        return fund(config, Path(args.wallet_dir), args.address, args.amount, args.keep_atoms)
    if args.cmd == "account":
        return account_view(config, args.address, funder=args.funder, issuer=args.issuer)
    if args.cmd == "info":
        # The NFT view and the chain height are read together, so the caller needs one run, not two.
        # On each validator the two reads run one after the other: two at once fight over the storage lock.
        def both(validator):
            status = node(config, validator, ["status", "--data-dir", validator.data_dir], allow_error=True)
            row = rpc(config, validator, "nft_info", ["--nft-id", args.nft_id], allow_error=True)
            return status, row
        pairs = on_all(config, both)
        views = [row.get("result") if row.get("ok") is True else None for _, row in pairs]
        try:
            height = six_status(config, [status for status, _ in pairs])["height"]
        except (Ce22Error, KeyError, TypeError, ValueError):
            height = None
        return {"ok": all(v is not None for v in views) and len({json.dumps(v, sort_keys=True) for v in views}) == 1,
                "agree": len({json.dumps(v, sort_keys=True) for v in views}), "views": views[:1], "present": sum(v is not None for v in views), "height": height}
    if args.cmd == "issuer-nfts":
        flags = ["--issuer", args.issuer] + (["--collection-id", args.collection_id] if args.collection_id else [])
        return rpc(config, ce22.validators(config)[0], "issuer_nfts", flags, allow_error=True)
    if args.cmd == "account-nfts":
        return rpc(config, ce22.validators(config)[0], "account_nfts", ["--account", args.account], allow_error=True)
    return six_status(config)


if __name__ == "__main__":
    main()
