// l1-nft-settle.py against a stand-in fleet: six validators answered by a fake `ssh`, a fake
// signing tool. Checks that a refused or failed mint comes back at once with the node's reason and
// its first error line, and how the account read tells a missing account from an existing one.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./l1-nft-settle.py", import.meta.url));

const HARNESS = String.raw`
import importlib.util, json, shlex, sys, tempfile, time, types
from pathlib import Path

spec = importlib.util.spec_from_file_location("settle", sys.argv[1])
settle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(settle)
scenario = sys.argv[2]

USAGE = "\nusage:\n" + "  postfiat-node something [--flag]\n" * 400
state = {"height": 100, "round_calls": 0, "accounts": {"pfexisting": 25}, "commands": []}

class Done:
    def __init__(self, code, out="", err=""):
        self.returncode, self.stdout, self.stderr = code, out, err

def node_answer(args):
    cmd = args[1] if args[0] == "sudo" else args[0]
    rest = args[4:] if args[0] == "sudo" else args[1:]
    state["commands"].append(rest[0])
    if rest[0] == "status":
        return Done(0, json.dumps({"block_height": state["height"], "block_tip_hash": "t", "state_root": "r", "genesis_hash": "g", "mempool_pending": 0}))
    if rest[0] == "block-proposer":
        return Done(0, json.dumps({"proposer": "validator-2"}))
    if rest[0] == "rpc":
        method = rest[rest.index("--method") + 1]
        state["commands"].append(method)
        if method == "nft_fee_quote":
            return Done(0, json.dumps({"ok": True, "result": {"minimum_fee": 33}}))
        if method == "server_info":
            return Done(0, json.dumps({"ok": True, "result": {"fees": {"account_reserve": 10}}}))
        if method == "account":
            address = rest[rest.index("--address") + 1]
            return Done(0, json.dumps({"ok": True, "result": {"address": address, "balance": state["accounts"].get(address, 0), "sequence": 0}}))
        if method == "transfer_fee_quote":
            if scenario == "pending_transfer" and rest[rest.index("--from") + 1] == "pfowner":
                return Done(0, json.dumps({"ok": False, "error": "sender not found"}))
            to = rest[rest.index("--to") + 1]
            amount = int(rest[rest.index("--amount") + 1])
            balance = 300 if scenario == "fund_low" else 9352
            after = balance - amount - 33
            return Done(0, json.dumps({"ok": True, "id": "x", "result": {
                "recipient_exists": (scenario in ("pending_transfer", "existing_empty_account") or to in state["accounts"]), "sender_balance": balance, "sender_sequence": 4, "account_reserve": 10,
                "minimum_fee": 33, "sender_balance_after_amount_and_fee": after, "sender_meets_reserve_after_transfer": after >= 10,
                "recipient_meets_reserve_after_transfer": amount >= 10, "will_create_recipient_account": to not in state["accounts"]}}))
        if method == "mempool_submit_signed_transfer":
            state["pending_account"] = "pfowner"
            return Done(0, json.dumps({"ok": True, "result": {"tx_id": "FUNDTX"}}))
    if rest[0] == "mempool-submit-signed-nft-transaction":
        if scenario == "admit_refused":
            return Done(1, "", "error: mempool-submit-signed-nft-transaction failed: mempool admission rejected ` + "`missing_owner`" + String.raw`: nft owner ` + "`pfowner`" + String.raw` does not exist" + USAGE)
        return Done(0, json.dumps({"tx_id": "TX1"}))
    if rest[0] == "transport-peer-certified-mempool-round":
        state["round_calls"] += 1
        if scenario == "round_error":
            return Done(1, "", "error: transport-peer-certified-mempool-round failed: quorum not reached before timeout" + USAGE)
        state["height"] += 1
        if state.get("pending_account"):
            state["accounts"][state.pop("pending_account")] = 10
        return Done(0, json.dumps({"round_ok": True, "submitted_tx_id": "TX1"}))
    return Done(0, "{}")

def fake_run(argv, **kw):
    if argv[0] == "ssh":
        command = shlex.split(argv[-1])
        if command[0] == "install":
            return Done(0, "")
        return node_answer(command)
    # the signing tool: write a signed transaction where asked
    out = argv[argv.index("--output") + 1]
    Path(out).write_text(json.dumps({"signed": True}))
    return Done(0, "")

settle.subprocess = types.SimpleNamespace(run=fake_run, TimeoutExpired=TimeoutError)
settle.time = types.SimpleNamespace(monotonic=time.monotonic, sleep=lambda s: None)
settle.ce22 = types.SimpleNamespace(validators=lambda config: [types.SimpleNamespace(index=i, user_host=f"root@v{i}", data_dir=f"/d{i}") for i in range(5 if scenario == "short_fleet" else 6)])
config = types.SimpleNamespace(require=lambda key: "g")

started = time.monotonic()
if scenario in ("admit_refused", "round_error", "ok"):
    with tempfile.TemporaryDirectory() as tmp:
        Path(tmp, "transparent-0.key.json").write_text(json.dumps({"address": "pfissuer"}))
        out = settle.submit(config, Path(tmp), {"operation": "nft_mint", "owner": "pfowner"})
elif scenario in ("fund", "fund_low"):
    with tempfile.TemporaryDirectory() as tmp:
        Path(tmp, "transparent-0.key.json").write_text(json.dumps({"address": "pfissuer"}))
        out = settle.fund(config, Path(tmp), "pfowner", 0, 1000)
        out["_signing"] = [c for c in state["commands"] if c in ("mempool_submit_signed_transfer",)]
elif scenario in ("account_missing", "pending_transfer", "short_fleet", "existing_empty_account"):
    out = settle.account_view(config, "pfowner", funder="pfissuer", issuer="pfissuer")
elif scenario == "account_existing":
    out = settle.account_view(config, "pfexisting", funder="pfissuer")
elif scenario == "account_no_funder":
    out = {"missing": settle.account_view(config, "pfowner"), "existing": settle.account_view(config, "pfexisting")}
out["_elapsed"] = time.monotonic() - started
out["_round_calls"] = state["round_calls"]
print(json.dumps(out))
`;

function run(scenario) {
  const stdout = execFileSync("python3", ["-B", "-c", HARNESS, SCRIPT, scenario], { encoding: "utf8", timeout: 60_000 });
  return JSON.parse(stdout);
}

test("A refused admission returns at once with the node's reason and first error line, no block round, no 90-second wait", () => {
  const out = run("admit_refused");
  assert.equal(out.ok, false);
  assert.equal(out.stage, "admit");
  assert.equal(out.reason, "missing_owner");
  assert.equal(out.error, "error: mempool-submit-signed-nft-transaction failed: mempool admission rejected `missing_owner`: nft owner `pfowner` does not exist");
  assert.ok(!out.error.includes("usage"));
  assert.equal(out._round_calls, 0);
  assert.ok(out._elapsed < 5, `took ${out._elapsed} s`);
});

test("A failed block round returns its reason after one look at the chain, not after waiting 90 seconds", () => {
  const out = run("round_error");
  assert.equal(out.ok, false);
  assert.equal(out.stage, "round");
  assert.equal(out.error, "error: transport-peer-certified-mempool-round failed: quorum not reached before timeout");
  assert.equal(out._round_calls, 1);
  assert.ok(out._elapsed < 10, `took ${out._elapsed} s`);
});

test("A mint that settles waits for all six and reports the height", () => {
  const out = run("ok");
  assert.equal(out.ok, true);
  assert.equal(out.height, 101);
  assert.equal(out.tx_id, "TX1");
});

test("The account read says whether the new-chain account exists, with the reserve read from the node", () => {
  const missing = run("account_missing");
  assert.equal(missing.ok, true);
  assert.equal(missing.exists, false);
  assert.equal(missing.exists_rule, "confirmed_account_and_transfer_quote");
  assert.equal(missing.balance, 0);
  assert.equal(missing.account_reserve, 10);
  assert.equal(missing.funder.balance, 9352);
  assert.equal(missing.issuer.balance, 9352);
  const existing = run("account_existing");
  assert.equal(existing.exists, true);
  assert.equal(existing.balance, 25);
  // Without a funder: balance >= reserve, the same line the node draws.
  const plain = run("account_no_funder");
  assert.equal(plain.missing.exists, false);
  assert.equal(plain.existing.exists, true);
  assert.equal(plain.existing.exists_rule, "balance_at_least_reserve");
});

test("fund creates a missing account with the reserve, then confirms it on all six; a low funding wallet sends nothing", () => {
  const out = run("fund");
  assert.equal(out.ok, true);
  assert.equal(out.created, true);
  assert.equal(out.amount, 10, "0 asked = the reserve the node reports");
  assert.equal(out.account.exists, true);
  assert.equal(out.height, 101);
  assert.deepEqual(out._signing, ["mempool_submit_signed_transfer"]);
  const low = run("fund_low");
  assert.equal(low.ok, false);
  assert.equal(low.reason, "funding_wallet_low");
  assert.equal(low._round_calls, 0);
});


test("A pending transfer or an incomplete fleet cannot confirm the recipient", () => {
  assert.equal(run("existing_empty_account").exists, true);
  for (const scenario of ["pending_transfer", "short_fleet"]) {
    const answer = run(scenario);
    assert.equal(answer.ok, false);
    assert.equal(answer.reason, "account_not_on_six");
    assert.equal(answer._round_calls, 0);
  }
});
