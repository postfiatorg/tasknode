// The NFT settlement tool (scripts/l1-nft-settle.py) and the relay's wrapper around it: quoting,
// signing, submitting, the "can this mint be made now" check, and reading the chain's account
// answer. Split from nft-migration-option-d.test.mjs, which covers the migration flow itself.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_OFFICIAL_COLLECTION_ID } from "./nft-inventory.js";
import { connectNftMigrationTransports, parseEverydayKeyFromAccountRpc, queryL1NftMintReady } from "./nft-migration-transports.js";
import { POSTFIAT_TESTNET_1_CHAIN_ID, POSTFIAT_TESTNET_1_GENESIS_HASH } from "./nft-carryover.js";

const execFileAsync = promisify(execFile);

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`option-d-root:${label}`, "utf8").digest("hex")}`;
}

test("scripts/l1-nft-settle.py handles Option D dry-run, live mock rpc-serve finality/fallback, and fails closed on rejected receipt", async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "tn-settle-py-"));
  const issuerAccount = optionDAddr("py-issuer");
  const ownerAccount = optionDAddr("py-owner");
  const pubHex = "ab".repeat(2592);
  const walletDir = path.join(tmpDir, "wallet");
  writeFileSync(path.join(tmpDir, "placeholder"), "");
  const scriptPath = new URL("../../scripts/l1-nft-settle.py", import.meta.url).pathname;

  // Create mock Option D wallet directory + mock postfiat-root-account signer binary.
  const { mkdirSync } = await import("node:fs");
  mkdirSync(walletDir, { recursive: true });
  writeFileSync(path.join(walletDir, "issuer.json"), JSON.stringify({ root_address: issuerAccount, key_epoch: 1 }));
  writeFileSync(
    path.join(walletDir, "everyday.backup.json"),
    JSON.stringify({ profile: 1, scheme: "ML-DSA-87", seed: new Array(32).fill(7), public_hex: pubHex })
  );
  const mockSigner = path.join(tmpDir, "mock-root-account.py");
  writeFileSync(
    mockSigner,
    [
      "#!/usr/bin/env python3",
      "import json, sys",
      "assert sys.argv[1:3] == ['sign', 'nft']",
      "unsigned = json.loads(open(sys.argv[5]).read())",
      "signed = {'unsigned': unsigned, 'algorithm_id': 'ML-DSA-87', 'public_key_hex': 'ab'*2592, 'signature_hex': 'cd'*4627}",
      "open(sys.argv[6], 'w').write(json.dumps(signed))",
      `open(${JSON.stringify(path.join(tmpDir, "signer-saw.jsonl"))}, 'a').write(json.dumps({'genesis_hash': unsigned.get('genesis_hash')}) + '\\n')`,
    ].join("\n") + "\n"
  );
  chmodSync(mockSigner, 0o755);
  const signerSaw = () => readFileSync(path.join(tmpDir, "signer-saw.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const otherKeySigner = path.join(tmpDir, "other-key-signer.py");
  writeFileSync(
    otherKeySigner,
    [
      "#!/usr/bin/env python3",
      "import json, sys",
      "signed = {'unsigned': json.loads(open(sys.argv[5]).read()), 'algorithm_id': 'ML-DSA-87', 'public_key_hex': 'ee'*2592, 'signature_hex': 'cd'*4627}",
      "open(sys.argv[6], 'w').write(json.dumps(signed))",
    ].join("\n") + "\n"
  );
  chmodSync(otherKeySigner, 0o755);

  const opJson = JSON.stringify({
    operation: "nft_mint",
    issuer: issuerAccount,
    collection_id: DEFAULT_OFFICIAL_COLLECTION_ID,
    serial: 10324154210382092850,
    owner: ownerAccount,
    metadata_hash: "11".repeat(48),
    metadata_uri: "ipfs://bafkreitest",
    flags: 1,
  });

  // 1. Offline --dry-run produces exact Option D UnsignedNftTransaction.
  const offline = spawnSync("python3", [scriptPath, "submit", "--wallet-dir", walletDir, "--operation-json", opJson, "--dry-run"], { encoding: "utf8" });
  assert.equal(offline.status, 0, offline.stderr);
  const offlineOut = JSON.parse(offline.stdout);
  assert.equal(offlineOut.ok, true);
  assert.equal(offlineOut.dry_run, true);
  assert.equal(offlineOut.chain_id, POSTFIAT_TESTNET_1_CHAIN_ID);
  assert.equal(offlineOut.unsigned_tx.everyday_intent.chain_hash, "SHA3-384");
  assert.equal(offlineOut.unsigned_tx.signature_algorithm_id, "ML-DSA-87");

  // 2. Mock HTTP rpc-serve endpoint tests quoted dry-run, fallback submit + receipt verification, and rejected receipt fail-closed.
  let height = 50;
  let acceptReceipt = true;
  let submitNotAllowed = false;
  const statusHeights = [];
  let finalitySubmitAnswer = { ok: false, error: "unknown method" };
  let receiptTxId = "tx_optd_1";
  // What the mock validator answers when a submit method is called with no transaction.
  const emptyAnswers = {
    mempool_submit_signed_nft_transaction_finality: { ok: false, error: "unknown method" },
    mempool_submit_signed_nft_transaction: { ok: false, result: null, error: { code: "rpc_error", message: "missing --signed-nft-transaction-json" } },
  };
  let currentAccountAnswer = null;
  const methodsSeen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      methodsSeen.push(body.method);
      const reply = (obj) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (body.method === "status") {
        if (statusHeights.length) return reply({ ok: true, result: { block_height: statusHeights.shift(), block_tip_hash: "aa".repeat(48), state_root: "bb".repeat(48), genesis_hash: POSTFIAT_TESTNET_1_GENESIS_HASH } });
        return reply({ ok: true, result: { block_height: height, block_tip_hash: "aa".repeat(48), state_root: "bb".repeat(48), genesis_hash: POSTFIAT_TESTNET_1_GENESIS_HASH } });
      }
      if (body.method === "account") {
        if (currentAccountAnswer) return reply({ ok: true, result: currentAccountAnswer });
        return reply({ ok: true, result: { account: { address: issuerAccount, root_authority: { epoch: 1, everyday_public_key_hex: pubHex } } } });
      }
      if (submitNotAllowed && body.method.startsWith("mempool_submit_signed_nft_transaction")) {
        return reply({ ok: false, result: null, error: { code: "rpc_method_not_allowed", message: `rpc method \`${body.method}\` is not enabled on the read-only remote server` } });
      }
      if (body.method === "nft_fee_quote") {
        return reply({
          ok: true,
          result: {
            chain_id: POSTFIAT_TESTNET_1_CHAIN_ID,
            genesis_hash: POSTFIAT_TESTNET_1_GENESIS_HASH,
            protocol_version: 1,
            transaction_kind: "nft_mint",
            source: issuerAccount,
            minimum_fee: 42,
            sequence: 7,
            sender_meets_reserve_after_fee: true,
            operation: JSON.parse(body.params.operation_json),
          },
        });
      }
      if (body.method in emptyAnswers && !body.params.signed_nft_transaction_json) {
        return reply(emptyAnswers[body.method]);
      }
      if (body.method === "mempool_submit_signed_nft_transaction_finality") {
        return reply(finalitySubmitAnswer);
      }
      if (body.method === "mempool_submit_signed_nft_transaction") {
        height += 1;
        return reply({ ok: true, result: { tx_id: "tx_optd_1" } });
      }
      if (body.method === "receipts") {
        return reply({
          ok: true,
          result: {
            receipts: [{ tx_id: receiptTxId, accepted: acceptReceipt, block_height: height, ...(acceptReceipt ? {} : { reject_reason: "serial_already_used" }) }],
          },
        });
      }
      return reply({ ok: false, error: "unexpected" });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    // Live submit with fallback + accepted receipt -> ok: true.
    const live = await execFileAsync(
      "python3",
      [scriptPath, "--rpc-urls", url, "--signer-bin", mockSigner, "submit", "--wallet-dir", walletDir, "--operation-json", opJson],
      { encoding: "utf8" }
    );
    const liveOut = JSON.parse(live.stdout);
    assert.equal(liveOut.ok, true);
    assert.equal(liveOut.tx_id, "tx_optd_1");
    assert.equal(liveOut.fee, 42);
    assert.equal(liveOut.submit_method, "mempool_submit_signed_nft_transaction");
    assert.equal(liveOut.receipt.accepted, true);
    assert.ok(methodsSeen.includes("mempool_submit_signed_nft_transaction_finality"));
    assert.ok(methodsSeen.includes("mempool_submit_signed_nft_transaction"));

    // Rejected receipt fails closed (exit 1, ok: false).
    acceptReceipt = false;
    let rejectedErr = null;
    try {
      await execFileAsync(
        "python3",
        [scriptPath, "--rpc-urls", url, "--signer-bin", mockSigner, "submit", "--wallet-dir", walletDir, "--operation-json", opJson],
        { encoding: "utf8" }
      );
    } catch (err) {
      rejectedErr = err;
    }
    assert.ok(rejectedErr, "rejected receipt must exit non-zero");
    assert.equal(rejectedErr.code, 1);
    const rejOut = JSON.parse(rejectedErr.stdout);
    assert.equal(rejOut.ok, false);
    assert.match(rejOut.error, /nft_execution_rejected:serial_already_used/);

    // ---- Is this mint possible now? Asked without signing or submitting anything. ----
    const mintOperation = { ...JSON.parse(opJson), serial: "10324154210382092850" };
    const readyQuery = { l1Tool: scriptPath, rpcUrls: [url], chainId: POSTFIAT_TESTNET_1_CHAIN_ID, issuerWalletDir: walletDir, operation: mintOperation, issuerPublicKeyHex: pubHex, signerBin: mockSigner };
    const mintReady = (over = {}) => queryL1NftMintReady({ ...readyQuery, ...over });
    const toolAnswer = (args) => execFileAsync("python3", [scriptPath, "--rpc-urls", url, "--signer-bin", mockSigner, ...args], { encoding: "utf8" })
      .then((done) => ({ code: 0, out: JSON.parse(done.stdout) }), (err) => ({ code: err.code, out: JSON.parse(err.stdout) }));
    const dryRun = ["submit", "--dry-run", "--wallet-dir", walletDir, "--operation-json", opJson];
    const heightBefore = height;
    methodsSeen.length = 0;
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    assert.equal(height, heightBefore, "nothing was submitted");
    assert.deepEqual(methodsSeen, ["status", "account", "nft_fee_quote", "mempool_submit_signed_nft_transaction_finality", "mempool_submit_signed_nft_transaction"]);
    // The signer was tried, on a transaction bound to a genesis no chain has.
    assert.deepEqual(signerSaw().at(-1), { genesis_hash: "00".repeat(48) });

    // Around each block the validators report different heights for a moment. That is waited out,
    // not refused.
    statusHeights.push(height, height + 1);
    assert.deepEqual(await mintReady({ rpcUrls: [url, url] }), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    assert.equal(statusHeights.length, 0);

    // The signer a real mint would use must run and must hold the key the chain has appointed,
    // and that key must be the one this relay signs metadata with.
    assert.deepEqual(await mintReady({ signerBin: path.join(tmpDir, "no-such-signer") }), { ok: false, error: "issuer_signer_unusable:FileNotFoundError" });
    assert.deepEqual(await mintReady({ signerBin: otherKeySigner }), { ok: false, error: "issuer_signer_key_is_not_the_appointed_key" });
    assert.deepEqual(await mintReady({ issuerPublicKeyHex: "ee".repeat(2592) }), { ok: false, error: "issuer_signer_key_is_not_the_relay_key" });
    assert.deepEqual(await mintReady({ issuerPublicKeyHex: "" }), { ok: false, error: "nft_mint_readiness_unconfigured" });
    writeFileSync(path.join(walletDir, "everyday.backup.json"), JSON.stringify({ profile: 1, scheme: "ML-DSA-87", seed: new Array(32).fill(7) }));
    assert.deepEqual(await mintReady(), { ok: false, error: "issuer_wallet_public_key_required" });
    writeFileSync(path.join(walletDir, "everyday.backup.json"), JSON.stringify({ profile: 1, scheme: "ML-DSA-87", seed: new Array(32).fill(7), public_hex: pubHex }));
    assert.deepEqual((await toolAnswer(["submit-ready"])).out, { ok: true, submit_method: "mempool_submit_signed_nft_transaction" });

    // Only the exact answer of a served method counts. An error that merely mentions the parameter,
    // an answer without `ok`, or a success with no transaction in it, proves nothing.
    const servedFinality = { ok: false, result: null, error: { code: "rpc_protocol_error", message: "missing or empty signed_nft_transaction_json" } };
    const originalEmpty = { ...emptyAnswers };
    const notServed = { ok: false, error: "nft_submit_not_enabled_on_validators" };
    for (const misleading of [
      { ok: false, error: { code: "rpc_permission_denied", message: "signed_nft_transaction_json is not permitted for this caller" } },
      { ok: false, error: { code: "rpc_protocol_error", message: "signed_nft_transaction_json too large" } },
      { error: { code: "rpc_protocol_error", message: "missing or empty signed_nft_transaction_json" } },
      { ok: true, result: { tx_id: "x" } },
      { ok: false, error: "missing or empty signed_nft_transaction_json" },
      // Words that look like "no such method" in the wrong place: a success, or another failure.
      { ok: true, result: { warning: "unknown method in configuration" } },
      { ok: false, error: { code: "rpc_permission_denied", message: "unknown method for this caller" } },
      { error: "unknown method" },
      // "No such method", but about some other method, or under another code.
      { ok: false, error: { code: "rpc_error", message: "unknown rpc method `unrelated_method`" } },
      { ok: false, error: { code: "rpc_internal", message: "unknown rpc method `mempool_submit_signed_nft_transaction_finality`" } },
    ]) {
      emptyAnswers.mempool_submit_signed_nft_transaction_finality = misleading;
      methodsSeen.length = 0;
      assert.deepEqual(await mintReady(), notServed, JSON.stringify(misleading));
      // The plain method is asked only when the finality method is unknown or not allowed, exactly
      // as a real submit would fall back. Here it is neither, so the working plain method is not used.
      assert.ok(!methodsSeen.includes("mempool_submit_signed_nft_transaction"), JSON.stringify(misleading));
    }
    // The chain's own "unknown method" answer naming this very method does lead to the plain method.
    emptyAnswers.mempool_submit_signed_nft_transaction_finality = { ok: false, error: { code: "rpc_error", message: "unknown rpc method `mempool_submit_signed_nft_transaction_finality`" } };
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    emptyAnswers.mempool_submit_signed_nft_transaction_finality = servedFinality;
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction_finality" });
    emptyAnswers.mempool_submit_signed_nft_transaction_finality = originalEmpty.mempool_submit_signed_nft_transaction_finality;
    for (const misleading of [
      { ok: false, error: { code: "rpc_error", message: "missing --signed-nft-transaction-json and more" } },
      { ok: false, error: { code: "rpc_method_not_allowed", message: "missing --signed-nft-transaction-json" } },
    ]) {
      emptyAnswers.mempool_submit_signed_nft_transaction = misleading;
      assert.deepEqual(await mintReady(), notServed, JSON.stringify(misleading));
    }
    Object.assign(emptyAnswers, originalEmpty);

    // A mint for another issuer than this wallet's is not this relay's to make.
    assert.deepEqual(await mintReady({ operation: { ...mintOperation, issuer: ownerAccount } }), { ok: false, error: "mint_issuer_is_not_this_wallet" });
    // Without validator addresses, a wallet or a tool, the answer is no.
    for (const missing of [{ rpcUrls: [] }, { issuerWalletDir: "" }, { l1Tool: "" }, { operation: null }]) {
      assert.deepEqual(await mintReady(missing), { ok: false, error: "nft_mint_readiness_unconfigured" }, JSON.stringify(missing));
    }

    // ---- The account answer of the current chain: appointments in root_authority.epochs, active key at the top. ----
    acceptReceipt = true;
    const epochRow = { epoch: 1, everyday_scheme: "ML-DSA-87", guard: false, active_from_height: 3, superseded_at_height: null };
    const currentShape = (key, { top = key, epochs = [{ ...epochRow, public_key_hex: key }], rootOver = {} } = {}) => ({
      address: issuerAccount, balance: 5, sequence: 0, public_key_hex: top,
      root_authority: { epoch: 1, everyday_scheme: "ML-DSA-87", root_public_key_hex: "cd".repeat(8), epochs, ...rootOver },
    });
    currentAccountAnswer = currentShape(pubHex);
    assert.equal((await toolAnswer(dryRun)).out.key_epoch, 1);
    assert.deepEqual(await mintReady(), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction" });
    // A different key appointed on chain is noticed in that shape too, before anything is signed.
    currentAccountAnswer = currentShape("ee".repeat(2592));
    assert.match((await toolAnswer(dryRun)).out.error, /option_d_everyday_pubkey_mismatch_with_onchain_authority/);
    assert.deepEqual(await mintReady(), { ok: false, error: "option_d_everyday_pubkey_mismatch_with_onchain_authority" });
    // An appointment that cannot be read is a refusal, never a pass: superseded, listed twice, missing,
    // not the account's active key, another scheme, or contradicted by a named key.
    for (const [label, answer] of [
      ["superseded", currentShape(pubHex, { epochs: [{ ...epochRow, superseded_at_height: 40, public_key_hex: pubHex }] })],
      ["no supersession field", currentShape(pubHex, { epochs: [{ epoch: 1, everyday_scheme: "ML-DSA-87", public_key_hex: pubHex }] })],
      ["listed twice", currentShape(pubHex, { epochs: [{ ...epochRow, public_key_hex: pubHex }, { ...epochRow, public_key_hex: pubHex }] })],
      ["not listed", currentShape(pubHex, { epochs: [] })],
      ["not the active key", currentShape(pubHex, { top: "ee".repeat(2592) })],
      ["another scheme", currentShape(pubHex, { rootOver: { everyday_scheme: "SLH-DSA-SHAKE-256s" } })],
      ["contradicting named key", currentShape(pubHex, { rootOver: { everyday_public_key_hex: "ee".repeat(2592) } })],
      ["contradicting named key, other spelling", currentShape(pubHex, { rootOver: { everydayPubkeyHex: "ee".repeat(2592) } })],
      ["epoch given as true", currentShape(pubHex, { epochs: [{ ...epochRow, epoch: true, public_key_hex: pubHex }] })],
      ["two named keys that disagree, one of them right", { ...currentShape(pubHex, { rootOver: { everyday_public_key_hex: pubHex } }), everyday_public_key_hex: "ee".repeat(2592) }],
    ]) {
      currentAccountAnswer = answer;
      const refusedKey = await toolAnswer(dryRun);
      assert.equal(refusedKey.code, 1, label);
      assert.equal(refusedKey.out.error, "option_d_everyday_key_unresolved_on_chain", label);
      assert.deepEqual(await mintReady(), { ok: false, error: "option_d_everyday_key_unresolved_on_chain" }, label);
    }
    // An answer about another account, even one with the right key appointed, is not this issuer's.
    currentAccountAnswer = { ...currentShape(pubHex), address: ownerAccount };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_account_answer_is_for_another_account");
    assert.deepEqual(await mintReady(), { ok: false, error: "option_d_account_answer_is_for_another_account" });
    currentAccountAnswer = { ...currentShape(pubHex), account_address: ownerAccount };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_account_answer_is_for_another_account", "two addresses that disagree");
    currentAccountAnswer = { ...currentShape(pubHex), address: undefined };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_account_answer_is_for_another_account");
    // The oldest shape naming two different keys is not read as either.
    currentAccountAnswer = { address: issuerAccount, everyday_public_key_hex: "ee".repeat(2592), root_authority: { epoch: 1, public_key_hex: pubHex } };
    assert.equal((await toolAnswer(dryRun)).out.error, "option_d_everyday_key_unresolved_on_chain");
    assert.equal(parseEverydayKeyFromAccountRpc({ ok: true, result: currentAccountAnswer }, issuerAccount), null);
    // The oldest answer, with the key only as root_authority.public_key_hex, is still read.
    currentAccountAnswer = { address: issuerAccount, root_authority: { epoch: 1, public_key_hex: pubHex } };
    assert.equal((await toolAnswer(dryRun)).out.key_epoch, 1);
    assert.deepEqual(parseEverydayKeyFromAccountRpc({ ok: true, result: currentAccountAnswer }, issuerAccount), { account: issuerAccount, publicKeyHex: pubHex, epoch: 1 });
    currentAccountAnswer = currentShape(pubHex);

    // ---- A finality submit that times out was admitted and stays pending: its receipt is awaited. ----
    const pendingTx = "9c".repeat(48);
    finalitySubmitAnswer = { ok: false, result: null, error: { code: "rpc_finality_timeout", message: `transaction \`${pendingTx}\` was admitted but is not final after 30000 ms; it stays pending` } };
    receiptTxId = pendingTx;
    methodsSeen.length = 0;
    const waited = await toolAnswer(["submit", "--wallet-dir", walletDir, "--operation-json", opJson]);
    assert.equal(waited.code, 0, JSON.stringify(waited.out));
    assert.equal(waited.out.tx_id, pendingTx);
    assert.equal(waited.out.submit_method, "mempool_submit_signed_nft_transaction_finality");
    assert.equal(waited.out.receipt.accepted, true);
    assert.ok(!methodsSeen.includes("mempool_submit_signed_nft_transaction"), "no second transaction is submitted");
    // A timeout answer that does not name a transaction is an error like any other.
    finalitySubmitAnswer = { ok: false, result: null, error: { code: "rpc_finality_timeout", message: "timed out" } };
    assert.equal((await toolAnswer(["submit", "--wallet-dir", walletDir, "--operation-json", opJson])).code, 1);
    finalitySubmitAnswer = { ok: false, error: "unknown method" };
    receiptTxId = "tx_optd_1";

    // ---- Validators that do not take NFT transactions over RPC: a plain named refusal, nothing submitted. ----
    submitNotAllowed = true;
    const refused = await toolAnswer(["submit", "--wallet-dir", walletDir, "--operation-json", opJson]);
    assert.equal(refused.code, 1, "a refused submit must exit non-zero");
    assert.equal(refused.out.error, "nft_submit_not_enabled_on_validators:mempool_submit_signed_nft_transaction");
    const notReady = await toolAnswer(["submit-ready"]);
    assert.equal(notReady.code, 1);
    assert.deepEqual(notReady.out, {
      ok: false, error: "nft_submit_not_enabled_on_validators",
      answers: { mempool_submit_signed_nft_transaction_finality: "rpc_method_not_allowed", mempool_submit_signed_nft_transaction: "rpc_method_not_allowed" },
    });
    assert.deepEqual(await mintReady(), notServed);
    // The relay's transport reports that reason, not the command line it ran.
    const pinataKeysFile = path.join(tmpDir, "pinata.keys");
    writeFileSync(pinataKeysFile, "k:s");
    const transports = await connectNftMigrationTransports({
      pinataKeysFile, l1Tool: scriptPath, issuerWalletDir: walletDir, rpcUrls: [url], signerBin: mockSigner,
    });
    const mint = await transports.mintL1Nft(mintOperation);
    assert.equal(mint.ok, false);
    assert.equal(mint.error, "l1_round_not_settled:nft_submit_not_enabled_on_validators:mempool_submit_signed_nft_transaction");
    await transports.close();

    // ---- A tool that fails is never read as a yes. ----
    const fakeTool = (name, body) => {
      const file = path.join(tmpDir, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return file;
    };
    const keyDigest = createHash("sha256").update(Buffer.from(pubHex, "hex")).digest("hex");
    const yes = `{"ok": true, "submit_method": "mempool_submit_signed_nft_transaction_finality", "chain_id": "postfiat-testnet-1", "issuer_public_key_sha256": "${keyDigest}"}`;
    const askWith = (l1Tool, timeoutMs = 60_000) => mintReady({ l1Tool, timeoutMs });
    assert.deepEqual(await askWith(fakeTool("yes.sh", `echo '${yes}'`)), { ok: true, submitMethod: "mempool_submit_signed_nft_transaction_finality" });
    assert.deepEqual(await askWith(fakeTool("yes-but-failed.sh", `echo '${yes}'; exit 3`)), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("yes-then-hang.sh", `echo '${yes}'; sleep 30`), 300), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("garbage.sh", "echo not-json")), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("silent.sh", "true")), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("other-method.sh", `echo '{"ok": true, "submit_method": "something_else", "chain_id": "postfiat-testnet-1", "issuer_public_key_sha256": "${keyDigest}"}'`)), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(fakeTool("other-chain.sh", `echo '{"ok": true, "submit_method": "mempool_submit_signed_nft_transaction", "chain_id": "postfiat-wan-devnet-2", "issuer_public_key_sha256": "${keyDigest}"}'`)), { ok: false, error: "nft_mint_readiness_unknown" });
    assert.deepEqual(await askWith(path.join(tmpDir, "no-such-tool")), { ok: false, error: "nft_mint_readiness_unknown" });
    // The same holds for the mint itself: "ok" beside a failed exit is a failure, with no command line in it.
    const failing = await connectNftMigrationTransports({
      pinataKeysFile, l1Tool: fakeTool("mint-yes-but-failed.sh", `echo '{"ok": true, "tx_id": "T", "height": 9}'; exit 3`), issuerWalletDir: walletDir, rpcUrls: [url],
    });
    await assert.rejects(() => failing.mintL1Nft(mintOperation), (error) => error.message === "l1_nft_tool_failed:submit:exit_3");
    await failing.close();
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("The everyday key is read from the account answer of the current chain and of earlier ones", () => {
  const account = optionDAddr("resolver-owner");
  const key = "ab".repeat(2592);
  const row = { epoch: 2, everyday_scheme: "ML-DSA-87", guard: false, active_from_height: 9, superseded_at_height: null, public_key_hex: key };
  const current = (over = {}, rootOver = {}) => ({
    ok: true,
    result: {
      address: account, balance: 1, sequence: 0, public_key_hex: key,
      root_authority: {
        epoch: 2, everyday_scheme: "ML-DSA-87", root_public_key_hex: "cd".repeat(8),
        epochs: [{ ...row, epoch: 1, superseded_at_height: 9, public_key_hex: "ee".repeat(2592) }, row], ...rootOver,
      },
      ...over,
    },
  });
  assert.deepEqual(parseEverydayKeyFromAccountRpc(current(), account), { account, publicKeyHex: key, epoch: 2 });
  // Earlier shape: the key named on root_authority, with or without an `account` wrapper.
  assert.deepEqual(
    parseEverydayKeyFromAccountRpc({ ok: true, result: { account: { address: account, root_authority: { epoch: 1, everyday_public_key_hex: key } } } }, account),
    { account, publicKeyHex: key, epoch: 1 }
  );
  // No appointment, a superseded one, a key that is not the account's active key, another account: no key.
  assert.equal(parseEverydayKeyFromAccountRpc(current({}, { epoch: 0 }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current({}, { epochs: [{ ...row, superseded_at_height: 12 }] }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current({ public_key_hex: "ee".repeat(2592) }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current({}, { epochs: [] }), account), null);
  assert.equal(parseEverydayKeyFromAccountRpc(current(), optionDAddr("someone-else")), null);
  assert.equal(parseEverydayKeyFromAccountRpc({ ok: false, error: "x" }, account), null);
});
