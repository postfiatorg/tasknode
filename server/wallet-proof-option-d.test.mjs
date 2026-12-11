import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import * as rippleKeypairs from "ripple-keypairs";
import {
  BODY_ENCODING,
  CONTENT_KIND,
  SCHEMA_ID,
  VISIBILITY,
  encodeMessageHeader,
  generateMlDsa65Keypair,
  generateMlDsa87Keypair,
  generateXWingKeypair,
  signEnvelopeMlDsa87,
  signMessageKeyBinding,
  verifyEnvelopeRawAsync,
} from "./l1/message-protocol.js";
import {
  messageToHex,
  verifyOptionDMessageKeyBinding,
  verifyOptionDWalletBootstrap,
  verifyOptionDWalletChallenge,
  verifyWalletSignature,
} from "./wallet-proof.js";
import {
  DEFAULT_OPTION_D_CHAIN_ID,
  delinkL1WalletFromAccount,
  findLinkedL1WalletOwner,
  getLinkedL1Wallet,
  linkL1WalletToAccount,
  resolveLinkedL1EverydayKey,
} from "./repositories/account-wallets.js";
import { discoverMigrationNames } from "./db/migrate.js";

function seed32(label) {
  return createHash("sha256").update(`wallet-proof-optd:${label}`, "utf8").digest();
}

function optionDAddr(label) {
  return `pf${createHash("sha256").update(`wallet-proof-root:${label}`, "utf8").digest("hex")}`;
}

test("Existing XRPL ripple-keypairs verifyWalletSignature remains intact and backward compatible", () => {
  const seed = rippleKeypairs.generateSeed({ entropy: seed32("xrpl-compat-seed").subarray(0, 16) });
  const kp = rippleKeypairs.deriveKeypair(seed);
  const address = rippleKeypairs.deriveAddress(kp.publicKey);
  const message = "Task Node login challenge: compat-check";
  const sig = rippleKeypairs.sign(messageToHex(message), kp.privateKey);

  assert.equal(verifyWalletSignature({ message, signature: sig, publicKey: kp.publicKey, address }), true);
  assert.equal(verifyWalletSignature({ message: `${message}-tampered`, signature: sig, publicKey: kp.publicKey, address }), false);
});

test("verifyOptionDWalletChallenge verifies ML-DSA-87 challenge signatures and fails closed without key binding", async () => {
  const address = optionDAddr("alice-challenge");
  const everyday = generateMlDsa87Keypair(seed32("alice-challenge-87"), { account: address });
  const stranger = generateMlDsa87Keypair(seed32("stranger-challenge-87"));
  const message = "postfiat-testnet-1:wallet_link:nonce_001";
  const sigHex = Buffer.from(ml_dsa87.sign(Buffer.from(message, "utf8"), everyday.secretKey)).toString("hex");

  // Fails closed when no everyday key binding is supplied
  const unbound = await verifyOptionDWalletChallenge({
    message,
    signatureHex: sigHex,
    publicKeyHex: everyday.publicKeyHex,
    address,
  });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.reason, "everyday_key_binding_required");

  // Succeeds with expectedEverydayPubkeyHex
  const boundOk = await verifyOptionDWalletChallenge({
    message,
    signatureHex: sigHex,
    publicKeyHex: everyday.publicKeyHex,
    address,
    expectedEverydayPubkeyHex: everyday.publicKeyHex,
  });
  assert.equal(boundOk.ok, true);
  assert.equal(boundOk.algorithm, "ML-DSA-87");
  assert.equal(boundOk.address, address);

  // Succeeds with async resolveEverydayKey
  const asyncOk = await verifyOptionDWalletChallenge({
    message,
    signatureHex: sigHex,
    publicKeyHex: everyday.publicKeyHex,
    address,
    resolveEverydayKey: async (addr) => (addr === address ? { publicKeyHex: everyday.publicKeyHex, keyEpoch: 3 } : null),
  });
  assert.equal(asyncOk.ok, true);
  assert.equal(asyncOk.keyEpoch, 3);

  // Wrong resolved key fails
  const wrongKey = await verifyOptionDWalletChallenge({
    message,
    signatureHex: sigHex,
    publicKeyHex: everyday.publicKeyHex,
    address,
    expectedEverydayPubkeyHex: stranger.publicKeyHex,
  });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.reason, "everyday_pubkey_mismatch");

  // Tampered message fails signature check
  const tampered = await verifyOptionDWalletChallenge({
    message: `${message}:tampered`,
    signatureHex: sigHex,
    publicKeyHex: everyday.publicKeyHex,
    address,
    expectedEverydayPubkeyHex: everyday.publicKeyHex,
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.reason, "invalid_ml_dsa_87_signature");

  // Legacy pf<40-hex> address rejected
  const legacyAddr = await verifyOptionDWalletChallenge({
    message,
    signatureHex: sigHex,
    publicKeyHex: everyday.publicKeyHex,
    address: `pf${"a".repeat(40)}`,
    expectedEverydayPubkeyHex: everyday.publicKeyHex,
  });
  assert.equal(legacyAddr.ok, false);
  assert.equal(legacyAddr.reason, "invalid_option_d_address");
});

test("verifyOptionDWalletBootstrap + account-wallets L1 persistence enforce ownership, epoch monotonicity, and envelope resolution", async () => {
  process.env.TASKNODE_DATABASE_DISABLED = "true";

  const l1Address = optionDAddr("alice-bootstrap");
  const everyday = generateMlDsa87Keypair(seed32("alice-bootstrap-87"), { account: l1Address });
  const xwing1 = generateXWingKeypair(seed32("alice-bootstrap-xwing-1"));
  const xwing2 = generateXWingKeypair(seed32("alice-bootstrap-xwing-2"));
  const challengeMessage = "postfiat-testnet-1:bootstrap:session-42";
  const challengeSigHex = Buffer.from(ml_dsa87.sign(Buffer.from(challengeMessage, "utf8"), everyday.secretKey)).toString("hex");

  const { bytes: bindingBytes } = signMessageKeyBinding({
    chainId: DEFAULT_OPTION_D_CHAIN_ID,
    account: l1Address,
    xwingPublicKey: xwing1.publicKey,
    createdAtUnixMs: 1_750_000_000_000,
    keyEpoch: 1,
    accountPubkey: everyday.publicKey,
    accountSecretKey: everyday.secretKey,
  });

  // Strict Option D binding verifier rejects legacy ML-DSA-65 by default
  const legacyKp = generateMlDsa65Keypair(seed32("legacy-bootstrap-65"));
  const { bytes: legacyBindingBytes } = signMessageKeyBinding({
    chainId: DEFAULT_OPTION_D_CHAIN_ID,
    account: legacyKp.account,
    xwingPublicKey: xwing1.publicKey,
    createdAtUnixMs: 1_750_000_000_000,
    keyEpoch: 1,
    accountPubkey: legacyKp.publicKey,
    accountSecretKey: legacyKp.secretKey,
  });
  const legacyRejected = await verifyOptionDMessageKeyBinding(legacyBindingBytes, { expectedChainId: DEFAULT_OPTION_D_CHAIN_ID });
  assert.equal(legacyRejected.ok, false);
  assert.equal(legacyRejected.reason, "legacy_ml_dsa_65_not_allowed");

  // Full bootstrap verification succeeds
  const boot = await verifyOptionDWalletBootstrap({
    challengeMessage,
    challengeSignatureHex: challengeSigHex,
    bindingOrBytes: bindingBytes,
    expectedChainId: DEFAULT_OPTION_D_CHAIN_ID,
    expectedAddress: l1Address,
    expectedEverydayPubkeyHex: everyday.publicKeyHex,
    minKnownEpoch: 1,
  });
  assert.equal(boot.ok, true);
  assert.equal(boot.l1Address, l1Address);
  assert.equal(boot.xwingKeyId, xwing1.keyIdHex);
  assert.equal(boot.keyEpoch, 1);

  // Persist into account-wallets L1 repository
  const acct1 = "acct_optd_bootstrap_1";
  const acct2 = "acct_optd_bootstrap_2";
  const linked = await linkL1WalletToAccount({
    accountId: acct1,
    l1Address: boot.l1Address,
    chainId: boot.chainId,
    everydayPubkeyHex: boot.everydayPubkeyHex,
    keyEpoch: boot.keyEpoch,
    xwingPubkeyHex: boot.xwingPubkeyHex,
    xwingKeyId: boot.xwingKeyId,
    xwingBindSigHex: boot.xwingBindSigHex,
    proof: { purpose: "l1_bootstrap" },
  });
  assert.equal(linked.ok, true);
  assert.equal(linked.wallet.l1Address, l1Address);
  assert.equal(linked.wallet.xwingKeyId, xwing1.keyIdHex);

  const fetched = await getLinkedL1Wallet({ accountId: acct1 });
  assert.equal(fetched.status, "linked");
  assert.equal(fetched.l1Address, l1Address);

  const owner = await findLinkedL1WalletOwner({ l1Address });
  assert.equal(owner.accountId, acct1);

  // Second account cannot hijack active l1Address
  const conflict = await linkL1WalletToAccount({
    accountId: acct2,
    l1Address,
    everydayPubkeyHex: everyday.publicKeyHex,
    keyEpoch: 1,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error, "l1_wallet_owned_by_other_account");

  // Rotate to epoch 2 succeeds; rollback to epoch 1 rejected with 409
  const rotated = await linkL1WalletToAccount({
    accountId: acct1,
    l1Address,
    everydayPubkeyHex: everyday.publicKeyHex,
    keyEpoch: 2,
    xwingPubkeyHex: xwing2.publicKey.toString("hex"),
  });
  assert.equal(rotated.ok, true);
  assert.equal(rotated.wallet.keyEpoch, 2);
  assert.equal(rotated.wallet.xwingKeyId, xwing2.keyIdHex);

  const rollback = await linkL1WalletToAccount({
    accountId: acct1,
    l1Address,
    everydayPubkeyHex: everyday.publicKeyHex,
    keyEpoch: 1,
  });
  assert.equal(rollback.ok, false);
  assert.equal(rollback.status, 409);
  assert.equal(rollback.error, "l1_key_epoch_rollback");

  // Wire resolveLinkedL1EverydayKey directly into verifyEnvelopeRawAsync
  const headerBytes = encodeMessageHeader({
    protocolVersion: 1,
    chainId: DEFAULT_OPTION_D_CHAIN_ID,
    schemaName: "pf.message.text.v1",
    schemaId: SCHEMA_ID.MESSAGE_TEXT_V1,
    kind: CONTENT_KIND.CHAT,
    visibility: VISIBILITY.PUBLIC,
    bodyEncoding: BODY_ENCODING.RAW_UTF8,
    senderAccount: l1Address,
  });
  const env = signEnvelopeMlDsa87({
    headerBytes,
    bodyBytes: Buffer.from("resolved-from-account-l1-wallets"),
    publicKey: everyday.publicKey,
    secretKey: everyday.secretKey,
  });
  const verifiedEnv = await verifyEnvelopeRawAsync(env.rawEnvelopeBytes, {
    expectedChainId: DEFAULT_OPTION_D_CHAIN_ID,
    resolveEverydayKey: (addr) => resolveLinkedL1EverydayKey({ l1Address: addr }),
  });
  assert.equal(verifiedEnv.ok, true);
  assert.equal(verifiedEnv.senderAccount, l1Address);

  // Delink cleans up cleanly
  const delinked = await delinkL1WalletFromAccount({ accountId: acct1 });
  assert.equal(delinked.ok, true);
  assert.equal((await getLinkedL1Wallet({ accountId: acct1 })).status, "not_linked");
  assert.equal(await resolveLinkedL1EverydayKey({ l1Address }), null);

  delete process.env.TASKNODE_DATABASE_DISABLED;
});

test("Migration 181_account_l1_wallets.sql is discovered in order", async () => {
  const migrations = await discoverMigrationNames();
  assert.ok(migrations.includes("181_account_l1_wallets.sql"));
  assert.ok(migrations.indexOf("181_account_l1_wallets.sql") > migrations.indexOf("180_hive_outbox_index.sql"));
});
