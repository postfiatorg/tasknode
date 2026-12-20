#!/usr/bin/env python3
"""Quote, sign, and settle NFT transactions on postfiat-testnet-1 (Option D).

Uses Option D `postfiat-root-account sign nft` (ML-DSA-87 appointed everyday key)
and direct `rpc-serve` JSON-RPC calls across the validator fleet — no legacy
ML-DSA-65 wallets, no `train-a-r9` paths, and no SSH `validator_keys.json` rounds.

Usage:
  l1-nft-settle.py [--rpc-urls URL,...] submit --wallet-dir DIR --operation-json JSON [--dry-run]
  l1-nft-settle.py [--rpc-urls URL,...] info --nft-id ID
  l1-nft-settle.py [--rpc-urls URL,...] issuer-nfts --issuer ADDR [--collection-id ID]
  l1-nft-settle.py [--rpc-urls URL,...] account-nfts --account ADDR
  l1-nft-settle.py [--rpc-urls URL,...] status
  l1-nft-settle.py [--rpc-urls URL,...] submit-ready
  l1-nft-settle.py [--rpc-urls URL,...] mint-ready --wallet-dir DIR --operation-json JSON
Prints one JSON object. Private backup seeds never leave this machine or appear in output.
"""
from __future__ import annotations

import argparse
import hashlib
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

DEFAULT_CHAIN_ID = os.environ.get("POSTFIAT_CHAIN_ID", "postfiat-testnet-1")
DEFAULT_GENESIS_HASH = os.environ.get(
    "POSTFIAT_GENESIS_HASH",
    "80f4659518a4c8addc1e265a2c26bfab4cf055e75d5b66cf17342df897e5c614d8023a818c839002286ff7dd05171a98",
)
DEFAULT_PROTOCOL_VERSION = int(os.environ.get("POSTFIAT_PROTOCOL_VERSION", "1"))
DEFAULT_ADDRESS_NAMESPACE = "postfiat.address.v1"
DEFAULT_CHAIN_HASH = "SHA3-384"
DEFAULT_SIGNATURE_ALGORITHM = "ML-DSA-87"
DEFAULT_SIGNER_BIN = os.environ.get(
    "POSTFIAT_ROOT_ACCOUNT_BIN",
    "/opt/postfiat/releases/pq-testnet-1-r3/postfiat-root-account",
)
DEFAULT_SUBMIT_METHOD = "mempool_submit_signed_nft_transaction_finality"
FALLBACK_SUBMIT_METHOD = "mempool_submit_signed_nft_transaction"
RPC_PROTOCOL_VERSION = "postfiat-local-rpc-v1"

OPTION_D_ADDRESS_RE = re.compile(r"^pf[0-9a-f]{64}$")
ML_DSA_87_PUBLIC_HEX_LEN = 2592 * 2


class SettleError(RuntimeError):
    """Structured error raised during Option D NFT settlement."""


def parse_rpc_urls(raw: str | None) -> list[str]:
    source = raw if raw is not None else (
        os.environ.get("POSTFIAT_NFT_RPC_URLS")
        or os.environ.get("POSTFIAT_RPC_URLS")
        or os.environ.get("POSTFIAT_RPC_URL")
        or ""
    )
    return [part.strip() for part in source.split(",") if part.strip()]


def is_option_d_address(value: Any) -> bool:
    return isinstance(value, str) and bool(OPTION_D_ADDRESS_RE.fullmatch(value))


def _read_json_file(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def load_option_d_wallet(
    wallet_dir: Path | None,
    *,
    source_override: str = "",
    everyday_backup_override: str = "",
    key_epoch_override: int = 0,
) -> dict[str, Any]:
    everyday_path: Path | None = Path(everyday_backup_override) if everyday_backup_override else None
    source = source_override.strip()
    key_epoch = int(key_epoch_override or 0)
    public_hex = ""

    if wallet_dir is not None:
        if everyday_path is None:
            for candidate in ("everyday.backup.json", "everyday-0.backup.json", "everyday_backup.json"):
                path = wallet_dir / candidate
                if path.is_file():
                    everyday_path = path
                    break
        if not source or key_epoch <= 0:
            for candidate in ("issuer.json", "root-account.json", "root.backup.json", "account.json"):
                path = wallet_dir / candidate
                if not path.is_file():
                    continue
                meta = _read_json_file(path)
                if not source:
                    source = str(meta.get("root_address") or meta.get("address") or "").strip()
                if key_epoch <= 0:
                    raw_epoch = meta.get("key_epoch") or meta.get("epoch") or 0
                    if isinstance(raw_epoch, int) and raw_epoch > 0:
                        key_epoch = raw_epoch

    if everyday_path is not None and everyday_path.is_file():
        backup = _read_json_file(everyday_path)
        scheme = str(backup.get("scheme") or "")
        if scheme and scheme != DEFAULT_SIGNATURE_ALGORITHM:
            raise SettleError(f"unsupported everyday backup scheme: {scheme}")
        public_hex = str(backup.get("public_hex") or "").strip().lower()
        if public_hex and len(public_hex) != ML_DSA_87_PUBLIC_HEX_LEN:
            raise SettleError("everyday backup public_hex has invalid ML-DSA-87 length")
        if not source:
            source = str(backup.get("root_address") or backup.get("address") or "").strip()

    if not is_option_d_address(source):
        raise SettleError("option_d_source_address_invalid: expected 66-char lowercase pf<64-hex>")

    return {
        "source": source,
        "everyday_backup": str(everyday_path) if everyday_path is not None else "",
        "public_hex": public_hex,
        "key_epoch": key_epoch,
    }


def rpc_call(
    url: str,
    method: str,
    params: dict[str, Any] | None = None,
    *,
    timeout: float = 60.0,
    bearer_token: str = "",
) -> dict[str, Any]:
    parsed = urlparse(url)
    payload = {
        "version": RPC_PROTOCOL_VERSION,
        "id": f"nft-settle-{secrets.token_hex(6)}",
        "method": method,
        "params": params or {},
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")

    if parsed.scheme == "tcp":
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port
        if not port:
            raise SettleError(f"rpc tcp url missing port: {url}")
        with socket.create_connection((host, port), timeout=timeout) as sock:
            sock.settimeout(timeout)
            sock.sendall(encoded + b"\n")
            chunks: list[bytes] = []
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
                if b"\n" in chunk:
                    break
        raw = b"".join(chunks).split(b"\n", 1)[0]
        if not raw:
            raise SettleError(f"empty tcp rpc response from {url} for {method}")
        return json.loads(raw.decode("utf-8"))

    if parsed.scheme in ("http", "https"):
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if bearer_token:
            headers["Authorization"] = f"Bearer {bearer_token}"
        req = Request(url, data=encoded, headers=headers, method="POST")
        try:
            with urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
        except HTTPError as err:
            body = err.read().decode("utf-8", errors="replace")[-400:]
            raise SettleError(f"rpc http {err.code} from {url} for {method}: {body}") from err
        except URLError as err:
            raise SettleError(f"rpc connection failed for {url} ({method}): {err.reason}") from err
        return json.loads(raw.decode("utf-8"))

    raise SettleError(f"unsupported rpc url scheme: {parsed.scheme}")


def rpc_all(
    rpc_urls: list[str],
    method: str,
    params: dict[str, Any] | None = None,
    *,
    timeout: float = 60.0,
    bearer_token: str = "",
    allow_error: bool = False,
) -> list[dict[str, Any]]:
    if not rpc_urls:
        raise SettleError("rpc_urls_required")

    def call_one(url: str) -> dict[str, Any]:
        try:
            return rpc_call(url, method, params, timeout=timeout, bearer_token=bearer_token)
        except Exception as exc:  # noqa: BLE001
            if allow_error:
                return {"ok": False, "error": str(exc)}
            raise

    with ThreadPoolExecutor(max_workers=len(rpc_urls)) as pool:
        return list(pool.map(call_one, rpc_urls))


def _unwrap_result(response: dict[str, Any], stage: str) -> dict[str, Any]:
    if response.get("ok") is True and isinstance(response.get("result"), dict):
        return response["result"]
    if "result" in response and isinstance(response["result"], dict) and not response.get("error"):
        return response["result"]
    raise SettleError(f"{stage} rpc failed: {json.dumps(response)[-500:]}")


def fleet_status(
    rpc_urls: list[str],
    *,
    genesis_hash: str,
    rows: list[dict[str, Any]] | None = None,
    timeout: float = 30.0,
    bearer_token: str = "",
) -> dict[str, Any]:
    if rows is None:
        raw_rows = rpc_all(rpc_urls, "status", {}, timeout=timeout, bearer_token=bearer_token)
        rows = [_unwrap_result(r, "status") for r in raw_rows]
    heights = {int(row["block_height"]) for row in rows}
    tips = {str(row["block_tip_hash"]) for row in rows}
    roots = {str(row["state_root"]) for row in rows}
    geneses = {str(row.get("genesis_hash", "")) for row in rows}
    if len(heights) != 1 or len(tips) != 1 or len(roots) != 1:
        raise SettleError("validators are not at exact fleet convergence")
    if genesis_hash and geneses != {genesis_hash}:
        raise SettleError("genesis differs from configured postfiat-testnet-1 authority")
    return {
        "schema": "pft-option-d-fleet-status-v1",
        "ok": True,
        "height": heights.pop(),
        "block_tip_hash": tips.pop(),
        "state_root": roots.pop(),
        "genesis_hash": geneses.pop(),
        "validator_count": len(rows),
    }


def appointed_everyday_key(acct: Any) -> str:
    """The account's appointed everyday key, or "" when the answer does not establish one.

    Same rules as shared/l1-everyday-key.js. Current answers list appointments in
    root_authority.epochs and carry the active key at the top of the account: exactly one row for
    the current epoch, not superseded, ML-DSA-87 on both levels, equal to the top-level key and to
    a named key if one is given. Older answers named the key on root_authority.
    """
    root = acct.get("root_authority") if isinstance(acct, dict) else None
    if not isinstance(root, dict):
        return ""
    epoch = root.get("epoch")
    if type(epoch) is not int or epoch < 1:
        return ""

    def lower_hex(value: Any) -> str:
        return str(value or "").strip().lower()

    # Every place the answer names the key must name the same one.
    names = {
        lower_hex(value)
        for value in (
            root.get("everyday_public_key_hex"), root.get("everydayPubkeyHex"),
            acct.get("everyday_public_key_hex"), acct.get("everydayPubkeyHex"),
        )
        if lower_hex(value)
    }
    if len(names) > 1:
        return ""
    named = names.pop() if names else ""
    if "epochs" not in root:
        # Oldest shape: the key on root_authority itself. If it is also named, both must agree.
        legacy = lower_hex(root.get("public_key_hex"))
        if named and legacy and named != legacy:
            return ""
        return named or legacy
    epochs = root.get("epochs")
    if not isinstance(epochs, list):
        return ""
    # `type(...) is int` on purpose: JSON true is not epoch 1.
    matches = [row for row in epochs if isinstance(row, dict) and type(row.get("epoch")) is int and row["epoch"] == epoch]
    if len(matches) != 1:
        return ""
    current = matches[0]
    if "superseded_at_height" not in current or current["superseded_at_height"] is not None:
        return ""
    if current.get("everyday_scheme") != DEFAULT_SIGNATURE_ALGORITHM or root.get("everyday_scheme") != DEFAULT_SIGNATURE_ALGORITHM:
        return ""
    key = lower_hex(current.get("public_key_hex"))
    if not key or key != lower_hex(acct.get("public_key_hex")) or (named and named != key):
        return ""
    return key


def settled_fleet_status(
    rpc_urls: list[str],
    *,
    genesis_hash: str,
    timeout: float = 30.0,
    bearer_token: str = "",
    wait_s: float = 15.0,
) -> dict[str, Any]:
    """fleet_status, asked again for a short while when the validators are mid-block.

    For a moment around each block the validators report different heights. That is not a fault,
    so it is waited out. A wrong genesis, or disagreement that lasts, is still refused.
    """
    deadline = time.monotonic() + wait_s
    while True:
        try:
            return fleet_status(rpc_urls, genesis_hash=genesis_hash, timeout=timeout, bearer_token=bearer_token)
        except SettleError as exc:
            if "exact fleet convergence" not in str(exc) or time.monotonic() >= deadline:
                raise
            time.sleep(1.0)


def verify_option_d_account(
    rpc_url: str,
    source: str,
    *,
    expected_public_hex: str = "",
    key_epoch_override: int = 0,
    timeout: float = 30.0,
    bearer_token: str = "",
    key_out: list[str] | None = None,
) -> int:
    resp = rpc_call(rpc_url, "account", {"address": source}, timeout=timeout, bearer_token=bearer_token)
    result = _unwrap_result(resp, "account")
    acct = result.get("account") if isinstance(result.get("account"), dict) else result
    # Every address the answer carries must be the issuer's, and there must be at least one.
    answered_for = {
        str(acct.get(key)).strip().lower() for key in ("address", "account_address") if acct.get(key)
    } if isinstance(acct, dict) else set()
    if answered_for != {source.lower()}:
        raise SettleError("option_d_account_answer_is_for_another_account")
    authority = acct.get("root_authority") if isinstance(acct, dict) else None
    raw_epoch = (authority or {}).get("epoch")
    epoch = raw_epoch if type(raw_epoch) is int else 0
    if epoch < 1:
        raise SettleError("option_d_everyday_key_not_appointed: root_authority.epoch < 1")
    if key_epoch_override > 0 and epoch != key_epoch_override:
        raise SettleError(f"option_d_key_epoch_mismatch: on-chain {epoch} != configured {key_epoch_override}")
    onchain_pub = appointed_everyday_key(acct)
    if key_out is not None:
        key_out.append(onchain_pub)
    if expected_public_hex:
        # The issuer's key is known here, so the chain must name the same one. An appointment that
        # cannot be read is a refusal, not a pass.
        if not onchain_pub:
            raise SettleError("option_d_everyday_key_unresolved_on_chain")
        if onchain_pub != expected_public_hex.lower():
            raise SettleError("option_d_everyday_pubkey_mismatch_with_onchain_authority")
    return epoch


def validate_operation_json(operation: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(operation, dict) or not operation.get("operation"):
        raise SettleError("operation_json_invalid")
    kind = str(operation["operation"])
    if kind == "nft_mint":
        for field in ("issuer", "owner"):
            if not is_option_d_address(operation.get(field)):
                raise SettleError(f"operation_{field}_must_be_option_d_pf64")
        serial = int(operation.get("serial") or 0)
        if serial <= 0:
            raise SettleError("operation_serial_must_be_positive")
    return operation


def build_unsigned_nft_transaction(
    quote: dict[str, Any],
    *,
    source: str,
    epoch: int,
    chain_hash: str = DEFAULT_CHAIN_HASH,
) -> dict[str, Any]:
    operation = quote.get("operation")
    if not isinstance(operation, dict):
        raise SettleError("nft_fee_quote_missing_operation")
    unsigned: dict[str, Any] = {
        "everyday_intent": {
            "chain_hash": chain_hash,
            "epoch": int(epoch),
        },
        "chain_id": str(quote["chain_id"]),
        "genesis_hash": str(quote["genesis_hash"]),
        "protocol_version": int(quote["protocol_version"]),
        "address_namespace": DEFAULT_ADDRESS_NAMESPACE,
        "transaction_kind": str(quote.get("transaction_kind") or operation.get("operation") or "nft_mint"),
        "signature_algorithm_id": DEFAULT_SIGNATURE_ALGORITHM,
        "source": source,
        "fee": int(quote["minimum_fee"]),
        "sequence": int(quote["sequence"]),
    }
    unsigned.update(operation)
    return unsigned


def sign_unsigned_nft_transaction(
    signer_bin: str,
    everyday_backup_path: str,
    epoch: int,
    unsigned_tx: dict[str, Any],
) -> dict[str, Any]:
    if not everyday_backup_path or not Path(everyday_backup_path).is_file():
        raise SettleError("everyday_backup_file_required_for_signing")
    with tempfile.TemporaryDirectory() as tmp:
        unsigned_file = Path(tmp) / "unsigned-nft.json"
        signed_file = Path(tmp) / "signed-nft.json"
        unsigned_file.write_text(json.dumps(unsigned_tx, separators=(",", ":")), encoding="utf-8")
        cmd = [signer_bin, "sign", "nft", everyday_backup_path, str(int(epoch)), str(unsigned_file), str(signed_file)]
        done = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if done.returncode != 0:
            raise SettleError(f"root_account_sign_nft_failed: {(done.stderr or done.stdout)[-600:]}")
        return json.loads(signed_file.read_text(encoding="utf-8"))


def extract_explicit_receipt(tx_id: str, payload: Any) -> dict[str, Any] | None:
    candidates: list[Any] = []
    if isinstance(payload, dict):
        finality = payload.get("finality") if isinstance(payload.get("finality"), dict) else {}
        candidates.append(finality.get("receipt"))
        candidates.append(payload.get("receipt"))
        for key in ("local_hot_finality",):
            for source in (finality, payload):
                rows = source.get(key)
                if isinstance(rows, list):
                    for row in rows:
                        if isinstance(row, dict):
                            candidates.append(row.get("receipt"))
        if isinstance(payload.get("receipts"), list):
            candidates.extend(payload["receipts"])
    elif isinstance(payload, list):
        candidates.extend(payload)
    for item in candidates:
        if isinstance(item, dict) and item.get("tx_id") == tx_id and isinstance(item.get("accepted"), bool):
            return item
    return None


def _admitted_but_not_final_tx_id(response: Any) -> str:
    """The transaction id from a `rpc_finality_timeout` answer, or "".

    That answer means the transaction was admitted and stays pending: it may still be included.
    Submitting again would be a second transaction, so the caller waits for this one's receipt.
    """
    if not isinstance(response, dict) or response.get("ok") is not False:
        return ""
    error = response.get("error")
    if not isinstance(error, dict) or error.get("code") != "rpc_finality_timeout":
        return ""
    parts = str(error.get("message") or "").split("`")
    tx_id = parts[1] if len(parts) >= 3 else ""
    return tx_id if len(tx_id) == 96 and all(ch in "0123456789abcdef" for ch in tx_id) else ""


def _is_method_unavailable(method: str, response: Any) -> bool:
    """The validator says, as an explicit failure, that it does not have or does not serve `method`.

    Used both to decide whether a submit falls back to the plain method and whether the readiness
    probe looks at the plain method, so the two cannot disagree. Only these exact answers count:
    the code rpc_method_not_allowed; the chain's own message naming this very method; or the bare
    strings older servers sent. A failure about anything else is not "no such method".
    """
    if not isinstance(response, dict) or response.get("ok") is not False:
        return False
    error = response.get("error")
    if isinstance(error, dict):
        if error.get("code") == "rpc_method_not_allowed":
            return True
        return error.get("code") == "rpc_error" and error.get("message") == f"unknown rpc method `{method}`"
    return isinstance(error, str) and error in ("unknown method", "unsupported method", "method_not_found")


def _is_method_not_allowed_error(response: Any) -> bool:
    if not isinstance(response, dict) or response.get("ok") is not False:
        return False
    error = response.get("error")
    return isinstance(error, dict) and error.get("code") == "rpc_method_not_allowed"


# What a validator that serves a submit method answers when the transaction is left out. Only
# these exact answers count as "served": anything else, including an error that merely mentions
# the parameter, is not proof of anything.
SERVED_ANSWERS = {
    DEFAULT_SUBMIT_METHOD: ("rpc_protocol_error", "missing or empty signed_nft_transaction_json"),
    FALLBACK_SUBMIT_METHOD: ("rpc_error", "missing --signed-nft-transaction-json"),
}


def _serves_submit_method(method: str, response: Any) -> bool:
    if not isinstance(response, dict) or response.get("ok") is not False:
        return False
    error = response.get("error")
    return isinstance(error, dict) and (error.get("code"), error.get("message")) == SERVED_ANSWERS[method]


def _answer_label(response: Any) -> str:
    error = response.get("error") if isinstance(response, dict) else None
    if isinstance(error, dict):
        return str(error.get("code") or "error_without_code")[:80]
    return "unexpected_answer"


def choose_submit_method(rpc_url: str, *, timeout: float = 30.0, bearer_token: str = "") -> tuple[str, dict[str, str]]:
    """Which submit method this validator serves, found without submitting anything.

    Follows the order `submit` uses: the finality method first, and the plain method only when
    the finality method is unknown or not allowed. Returns ("", answers) when neither is served.
    """
    answers: dict[str, str] = {}
    first = rpc_call(rpc_url, DEFAULT_SUBMIT_METHOD, {}, timeout=timeout, bearer_token=bearer_token)
    answers[DEFAULT_SUBMIT_METHOD] = _answer_label(first)
    if _serves_submit_method(DEFAULT_SUBMIT_METHOD, first):
        return DEFAULT_SUBMIT_METHOD, answers
    if not _is_method_unavailable(DEFAULT_SUBMIT_METHOD, first):
        return "", answers
    second = rpc_call(rpc_url, FALLBACK_SUBMIT_METHOD, {}, timeout=timeout, bearer_token=bearer_token)
    answers[FALLBACK_SUBMIT_METHOD] = _answer_label(second)
    if _serves_submit_method(FALLBACK_SUBMIT_METHOD, second):
        return FALLBACK_SUBMIT_METHOD, answers
    return "", answers


def submit_ready(rpc_urls: list[str], *, timeout: float = 30.0, bearer_token: str = "") -> dict[str, Any]:
    """Ask, without submitting anything, whether the validator takes NFT transactions over RPC."""
    if not rpc_urls:
        raise SettleError("rpc_urls_required")
    method, answers = choose_submit_method(rpc_urls[0], timeout=timeout, bearer_token=bearer_token)
    if not method:
        return {"ok": False, "error": "nft_submit_not_enabled_on_validators", "answers": answers}
    return {"ok": True, "submit_method": method}


def mint_ready(
    *,
    wallet_dir: Path | None,
    operation: dict[str, Any],
    rpc_urls: list[str],
    chain_id: str,
    genesis_hash: str,
    signer_bin: str,
    timeout: float = 30.0,
    bearer_token: str = "",
) -> dict[str, Any]:
    """Everything that can be checked about a mint without submitting anything.

    The validators agree and are on the configured chain and genesis; the issuer's key in this
    wallet is the one appointed on chain; the chain quotes this operation and the issuer can pay
    for it; the signer a real mint would use runs and signs with that appointed key; and the
    validator serves a submit method. Raises SettleError naming the first failure.

    The signer is tried on a copy of the transaction bound to an all-zero genesis, which no
    chain accepts, so the trial leaves nothing that could be submitted.
    """
    validate_operation_json(operation)
    if not rpc_urls:
        raise SettleError("rpc_urls_required")
    wallet = load_option_d_wallet(wallet_dir)
    if operation.get("issuer") != wallet["source"]:
        raise SettleError("mint_issuer_is_not_this_wallet")
    if not wallet["public_hex"]:
        raise SettleError("issuer_wallet_public_key_required")
    status = settled_fleet_status(rpc_urls, genesis_hash=genesis_hash, timeout=timeout, bearer_token=bearer_token)
    if not genesis_hash or status.get("genesis_hash") != genesis_hash:
        raise SettleError("genesis differs from configured postfiat-testnet-1 authority")
    appointed: list[str] = []
    epoch = verify_option_d_account(
        rpc_urls[0],
        wallet["source"],
        expected_public_hex=wallet["public_hex"],
        key_epoch_override=wallet["key_epoch"],
        timeout=timeout,
        bearer_token=bearer_token,
        key_out=appointed,
    )
    quote = _unwrap_result(
        rpc_call(
            rpc_urls[0],
            "nft_fee_quote",
            {"source": wallet["source"], "operation_json": json.dumps(operation, separators=(",", ":"))},
            timeout=timeout,
            bearer_token=bearer_token,
        ),
        "nft_fee_quote",
    )
    if quote.get("chain_id") != chain_id or quote.get("genesis_hash") != genesis_hash:
        raise SettleError(f"nft_fee_quote domain mismatch: expected {chain_id}/{genesis_hash}")
    if quote.get("sender_meets_reserve_after_fee") is not True:
        raise SettleError("insufficient_pft_for_nft_fee_and_reserve")
    trial = build_unsigned_nft_transaction(quote, source=wallet["source"], epoch=epoch)
    trial["genesis_hash"] = "00" * 48
    try:
        signed_trial = sign_unsigned_nft_transaction(signer_bin, wallet["everyday_backup"], epoch, trial)
    except (OSError, ValueError) as exc:
        raise SettleError(f"issuer_signer_unusable:{type(exc).__name__}") from exc
    except SettleError as exc:
        raise SettleError("issuer_signer_unusable:sign_failed") from exc
    signer_key = str(signed_trial.get("public_key_hex") or "").strip().lower() if isinstance(signed_trial, dict) else ""
    if not signer_key or not signed_trial.get("signature_hex") or signer_key != appointed[0]:
        raise SettleError("issuer_signer_key_is_not_the_appointed_key")
    method, answers = choose_submit_method(rpc_urls[0], timeout=timeout, bearer_token=bearer_token)
    if not method:
        return {"ok": False, "error": "nft_submit_not_enabled_on_validators", "answers": answers}
    return {
        "ok": True,
        "submit_method": method,
        "chain_id": chain_id,
        "genesis_hash": genesis_hash,
        "height": status["height"],
        "key_epoch": epoch,
        "fee": quote.get("minimum_fee"),
        # Lets the caller check that the key it signs metadata with is this same appointed key.
        "issuer_public_key_sha256": hashlib.sha256(bytes.fromhex(signer_key)).hexdigest(),
    }


def submit(
    *,
    wallet_dir: Path | None,
    operation: dict[str, Any],
    rpc_urls: list[str],
    chain_id: str,
    genesis_hash: str,
    signer_bin: str,
    submit_method: str = DEFAULT_SUBMIT_METHOD,
    source_override: str = "",
    everyday_backup_override: str = "",
    key_epoch_override: int = 0,
    dry_run: bool = False,
    timeout: float = 60.0,
    bearer_token: str = "",
) -> dict[str, Any]:
    validate_operation_json(operation)
    wallet = load_option_d_wallet(
        wallet_dir,
        source_override=source_override,
        everyday_backup_override=everyday_backup_override,
        key_epoch_override=key_epoch_override,
    )
    source = wallet["source"]
    clock, timings = time.monotonic(), {}

    def lap(name: str) -> None:
        nonlocal clock
        now = time.monotonic()
        timings[name] = round(now - clock, 3)
        clock = now

    if dry_run and not rpc_urls:
        epoch = wallet["key_epoch"] or 1
        preview_quote = {
            "chain_id": chain_id,
            "genesis_hash": genesis_hash,
            "protocol_version": DEFAULT_PROTOCOL_VERSION,
            "transaction_kind": str(operation.get("operation") or "nft_mint"),
            "minimum_fee": 0,
            "sequence": 1,
            "operation": operation,
        }
        unsigned_tx = build_unsigned_nft_transaction(preview_quote, source=source, epoch=epoch)
        return {
            "ok": True,
            "dry_run": True,
            "offline": True,
            "chain_id": chain_id,
            "genesis_hash": genesis_hash,
            "source": source,
            "key_epoch": epoch,
            "submit_method": submit_method,
            "signer_bin": signer_bin,
            "signer_args_template": [signer_bin, "sign", "nft", wallet["everyday_backup"] or "<everyday.backup.json>", str(epoch), "<unsigned.json>", "<signed.json>"],
            "unsigned_tx": unsigned_tx,
        }

    if not rpc_urls:
        raise SettleError("rpc_urls_required_for_live_or_quoted_submit")

    status = settled_fleet_status(rpc_urls, genesis_hash=genesis_hash, timeout=timeout, bearer_token=bearer_token)
    target_height = int(status["height"]) + 1
    lap("status_s")

    epoch = verify_option_d_account(
        rpc_urls[0],
        source,
        expected_public_hex=wallet["public_hex"],
        key_epoch_override=wallet["key_epoch"],
        timeout=timeout,
        bearer_token=bearer_token,
    )
    lap("account_s")

    quote_resp = rpc_call(
        rpc_urls[0],
        "nft_fee_quote",
        {"source": source, "operation_json": json.dumps(operation, separators=(",", ":"))},
        timeout=timeout,
        bearer_token=bearer_token,
    )
    quote = _unwrap_result(quote_resp, "nft_fee_quote")
    if quote.get("chain_id") != chain_id or quote.get("genesis_hash") != genesis_hash:
        raise SettleError(f"nft_fee_quote domain mismatch: expected {chain_id}/{genesis_hash}")
    if quote.get("sender_meets_reserve_after_fee") is False:
        raise SettleError("insufficient_pft_for_nft_fee_and_reserve")
    unsigned_tx = build_unsigned_nft_transaction(quote, source=source, epoch=epoch)
    lap("quote_s")

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "offline": False,
            "chain_id": chain_id,
            "genesis_hash": genesis_hash,
            "source": source,
            "key_epoch": epoch,
            "height": status["height"],
            "fee": quote.get("minimum_fee"),
            "sequence": quote.get("sequence"),
            "submit_method": submit_method,
            "signer_bin": signer_bin,
            "unsigned_tx": unsigned_tx,
            "timings": timings,
        }

    signed = sign_unsigned_nft_transaction(signer_bin, wallet["everyday_backup"], epoch, unsigned_tx)
    lap("sign_s")

    params = {"signed_nft_transaction_json": json.dumps(signed, separators=(",", ":"))}
    used_method = submit_method
    admit = rpc_call(rpc_urls[0], used_method, params, timeout=max(timeout, 120.0), bearer_token=bearer_token)
    if used_method == DEFAULT_SUBMIT_METHOD and _is_method_unavailable(used_method, admit):
        used_method = FALLBACK_SUBMIT_METHOD
        admit = rpc_call(rpc_urls[0], used_method, params, timeout=max(timeout, 120.0), bearer_token=bearer_token)
    if _is_method_not_allowed_error(admit):
        # The validators answered, and their RPC does not take NFT transactions from outside.
        # Nothing was submitted. This is a chain setting, not a fault in this request.
        raise SettleError(f"nft_submit_not_enabled_on_validators:{used_method}")
    pending_tx_id = _admitted_but_not_final_tx_id(admit)
    result = {"tx_id": pending_tx_id} if pending_tx_id else _unwrap_result(admit, used_method)
    tx_id = str(result.get("tx_id") or admit.get("tx_id") or "")
    if not tx_id:
        raise SettleError("nft_submit_missing_tx_id")
    lap("submit_s")

    receipt = extract_explicit_receipt(tx_id, result)
    deadline = time.monotonic() + 90.0
    while receipt is None and time.monotonic() < deadline:
        rec_resp = rpc_call(rpc_urls[0], "receipts", {"tx_id": tx_id}, timeout=timeout, bearer_token=bearer_token)
        if rec_resp.get("ok") is True:
            receipt = extract_explicit_receipt(tx_id, rec_resp.get("result"))
        if receipt is None:
            time.sleep(1.0)
    lap("receipt_s")

    if receipt is None:
        return {
            "ok": False,
            "error": "nft_receipt_timeout",
            "chain_id": chain_id,
            "tx_id": tx_id,
            "source": source,
            "key_epoch": epoch,
            "submit_method": used_method,
            "timings": timings,
        }
    if receipt.get("accepted") is not True:
        reason = receipt.get("reject_reason") or receipt.get("code") or receipt.get("message") or "execution_rejected"
        return {
            "ok": False,
            "error": f"nft_execution_rejected:{reason}",
            "chain_id": chain_id,
            "tx_id": tx_id,
            "source": source,
            "key_epoch": epoch,
            "submit_method": used_method,
            "receipt": receipt,
            "timings": timings,
        }

    settled_height = int(receipt.get("block_height") or target_height)
    reached = False
    conv_deadline = time.monotonic() + 90.0
    while time.monotonic() < conv_deadline:
        try:
            st = fleet_status(rpc_urls, genesis_hash=genesis_hash, timeout=timeout, bearer_token=bearer_token)
            if int(st["height"]) >= settled_height:
                settled_height = int(st["height"])
                reached = True
                break
        except SettleError:
            pass
        time.sleep(1.0)
    lap("converge_s")

    return {
        "ok": reached,
        "chain_id": chain_id,
        "genesis_hash": genesis_hash,
        "height": settled_height,
        "source": source,
        "key_epoch": epoch,
        "tx_id": tx_id,
        "fee": quote.get("minimum_fee"),
        "submit_method": used_method,
        "receipt": receipt,
        "timings": timings,
    }


def query_info(
    rpc_urls: list[str],
    nft_id: str,
    *,
    genesis_hash: str,
    timeout: float = 30.0,
    bearer_token: str = "",
) -> dict[str, Any]:
    def both(url: str) -> tuple[dict[str, Any], dict[str, Any]]:
        try:
            st = rpc_call(url, "status", {}, timeout=timeout, bearer_token=bearer_token)
        except Exception as exc:  # noqa: BLE001
            st = {"ok": False, "error": str(exc)}
        try:
            info = rpc_call(url, "nft_info", {"nft_id": nft_id}, timeout=timeout, bearer_token=bearer_token)
        except Exception as exc:  # noqa: BLE001
            info = {"ok": False, "error": str(exc)}
        return st, info

    with ThreadPoolExecutor(max_workers=len(rpc_urls)) as pool:
        pairs = list(pool.map(both, rpc_urls))
    views = [row.get("result") if row.get("ok") is True else None for _, row in pairs]
    status_rows = [st.get("result") for st, _ in pairs if st.get("ok") is True and isinstance(st.get("result"), dict)]
    try:
        height = (
            fleet_status(rpc_urls, genesis_hash=genesis_hash, rows=status_rows)["height"]
            if len(status_rows) == len(rpc_urls)
            else None
        )
    except (SettleError, KeyError, TypeError, ValueError):
        height = None
    unique = {json.dumps(v, sort_keys=True) for v in views}
    return {
        "ok": all(v is not None for v in views) and len(unique) == 1,
        "agree": len(unique),
        "views": views[:1],
        "present": sum(v is not None for v in views),
        "validator_count": len(rpc_urls),
        "height": height,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Option D postfiat-testnet-1 NFT settlement helper")
    parser.add_argument("--rpc-urls", default=None, help="Comma-separated rpc-serve endpoints (tcp:// or http(s)://)")
    parser.add_argument("--rpc-token", default=os.environ.get("POSTFIAT_RPC_TOKEN", ""), help="Optional Bearer token")
    parser.add_argument("--chain-id", default=DEFAULT_CHAIN_ID)
    parser.add_argument("--genesis-hash", default=DEFAULT_GENESIS_HASH)
    parser.add_argument("--signer-bin", default=DEFAULT_SIGNER_BIN)
    parser.add_argument("--timeout", type=float, default=60.0)
    sub = parser.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("submit")
    s.add_argument("--wallet-dir", default="")
    s.add_argument("--operation-json", required=True)
    s.add_argument("--source", default="")
    s.add_argument("--everyday-backup", default="")
    s.add_argument("--key-epoch", type=int, default=0)
    s.add_argument("--submit-method", default=DEFAULT_SUBMIT_METHOD)
    s.add_argument("--dry-run", action="store_true")

    i = sub.add_parser("info")
    i.add_argument("--nft-id", required=True)

    n = sub.add_parser("issuer-nfts")
    n.add_argument("--issuer", required=True)
    n.add_argument("--collection-id")

    a = sub.add_parser("account-nfts")
    a.add_argument("--account", required=True)

    sub.add_parser("status")
    sub.add_parser("submit-ready")
    m = sub.add_parser("mint-ready")
    m.add_argument("--wallet-dir", required=True)
    m.add_argument("--operation-json", required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    rpc_urls = parse_rpc_urls(args.rpc_urls)
    try:
        if args.cmd == "submit":
            out = submit(
                wallet_dir=Path(args.wallet_dir) if args.wallet_dir else None,
                operation=json.loads(args.operation_json),
                rpc_urls=rpc_urls,
                chain_id=args.chain_id,
                genesis_hash=args.genesis_hash,
                signer_bin=args.signer_bin,
                submit_method=args.submit_method,
                source_override=args.source,
                everyday_backup_override=args.everyday_backup,
                key_epoch_override=args.key_epoch,
                dry_run=args.dry_run,
                timeout=args.timeout,
                bearer_token=args.rpc_token,
            )
        elif args.cmd == "info":
            if not rpc_urls:
                raise SettleError("rpc_urls_required")
            out = query_info(
                rpc_urls,
                args.nft_id,
                genesis_hash=args.genesis_hash,
                timeout=args.timeout,
                bearer_token=args.rpc_token,
            )
        elif args.cmd == "issuer-nfts":
            if not rpc_urls:
                raise SettleError("rpc_urls_required")
            params = {"issuer": args.issuer, **({"collection_id": args.collection_id} if args.collection_id else {})}
            out = rpc_call(rpc_urls[0], "issuer_nfts", params, timeout=args.timeout, bearer_token=args.rpc_token)
        elif args.cmd == "mint-ready":
            out = mint_ready(
                wallet_dir=Path(args.wallet_dir),
                operation=json.loads(args.operation_json),
                rpc_urls=rpc_urls,
                chain_id=args.chain_id,
                genesis_hash=args.genesis_hash,
                signer_bin=args.signer_bin,
                timeout=args.timeout,
                bearer_token=args.rpc_token,
            )
        elif args.cmd == "submit-ready":
            out = submit_ready(rpc_urls, timeout=args.timeout, bearer_token=args.rpc_token)
        elif args.cmd == "account-nfts":
            if not rpc_urls:
                raise SettleError("rpc_urls_required")
            out = rpc_call(rpc_urls[0], "account_nfts", {"account": args.account}, timeout=args.timeout, bearer_token=args.rpc_token)
        else:
            if not rpc_urls:
                raise SettleError("rpc_urls_required")
            out = fleet_status(rpc_urls, genesis_hash=args.genesis_hash, timeout=args.timeout, bearer_token=args.rpc_token)
    except SettleError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    print(json.dumps(out))
    return 0 if out.get("ok", True) is not False else 1


if __name__ == "__main__":
    sys.exit(main())
