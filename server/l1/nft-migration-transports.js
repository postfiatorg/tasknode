// The real connections a burn-first NFT migration needs: the old chain (look up and verify a
// burn, and optionally make one), IPFS pinning, and postfiatl1v2 (mint and six-validator read).
// Used by the command-line migrator and by the relay host that finishes user migrations.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Client } from "xrpl";
import {
  ML_DSA_87_PUBLIC_KEY_BYTES,
  SIGNATURE_ALGORITHM,
  isHexString,
  isOptionDAddress,
} from "./message-protocol.js";
import { appointedEverydayKey } from "../../shared/l1-everyday-key.js";
import { localRpc, readRpc } from "./read-rpc.js";

const run = promisify(execFile);
export const CLAIM_MEMO_TYPE_HEX = Buffer.from("pf.nft.claim.v1", "utf8").toString("hex").toUpperCase();
// Task Node's first-party gateway holds the profile images; the others are fallbacks.
const GATEWAYS = [
  "https://pft-ipfs-testnet-clean.fly.dev/ipfs/",
  "https://ipfs-testnet.postfiat.org/ipfs/",
  "https://gateway.pinata.cloud/ipfs/",
];

export function signerFromKeyFile(path, { account: accountOverride = "", keyEpoch: epochOverride = 0 } = {}) {
  const key = JSON.parse(readFileSync(path, "utf8"));
  // Option D EverydayBackup JSON ({ profile, scheme: "ML-DSA-87", seed: [32 bytes] | seed_hex, public_hex, root_address/address, key_epoch })
  if (key.scheme === "ML-DSA-87" || key.algorithm === "ML-DSA-87" || key.algorithm_id === "ML-DSA-87") {
    const account = String(accountOverride || key.root_address || key.rootAddress || key.address || "").trim();
    if (!isOptionDAddress(account)) throw new Error("option_d_signer_root_address_required");
    let publicKey;
    let secretKey;
    if (key.private_key_hex && key.public_key_hex) {
      publicKey = Buffer.from(key.public_key_hex, "hex");
      secretKey = Buffer.from(key.private_key_hex, "hex");
    } else {
      const seedBytes = Array.isArray(key.seed)
        ? Uint8Array.from(key.seed)
        : typeof key.seed_hex === "string"
          ? Buffer.from(key.seed_hex, "hex")
          : null;
      if (!seedBytes || seedBytes.length !== 32) throw new Error("option_d_everyday_backup_seed_invalid");
      const kp = ml_dsa87.keygen(seedBytes);
      publicKey = Buffer.from(kp.publicKey);
      secretKey = Buffer.from(kp.secretKey);
      if (key.public_hex && publicKey.toString("hex") !== String(key.public_hex).toLowerCase()) {
        throw new Error("option_d_everyday_backup_pubkey_mismatch");
      }
    }
    const keyEpoch = Number(epochOverride || key.key_epoch || key.keyEpoch || key.epoch || 1);
    return { account, publicKey, secretKey, algorithm: SIGNATURE_ALGORITHM.ML_DSA_87, keyEpoch };
  }
  return {
    account: key.address,
    publicKey: Buffer.from(key.public_key_hex, "hex"),
    secretKey: Buffer.from(key.private_key_hex, "hex"),
    algorithm: SIGNATURE_ALGORITHM.ML_DSA_65,
  };
}

async function fetchIpfsBytes(cid) {
  let lastError = null;
  for (const gateway of GATEWAYS) {
    try {
      const response = await fetch(`${gateway}${cid}`, { signal: AbortSignal.timeout(90_000) });
      if (!response.ok) throw new Error(`gateway_status_${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`ipfs_fetch_failed:${cid}:${lastError?.message || "unknown"}`);
}

export function burnProofFromTx(tx, meta, { validated, hash, ledgerIndex }) {
  if (!tx || tx.TransactionType !== "NFTokenBurn") return null;
  if (validated !== true || meta?.TransactionResult !== "tesSUCCESS") return null;
  const memo = (tx.Memos || []).map((m) => m.Memo || {}).find((m) => String(m.MemoType || "").toUpperCase() === CLAIM_MEMO_TYPE_HEX);
  return {
    validated: true,
    account: tx.Account,
    nftokenId: tx.NFTokenID,
    claimHashHex: String(memo?.MemoData || "").toLowerCase(),
    txHash: hash,
    ledgerIndex,
  };
}

export function parseEverydayKeyFromAccountRpc(raw, expectedAccount = "") {
  if (!raw || typeof raw !== "object" || raw.ok === false) return null;
  const inner = "result" in raw ? raw.result : raw;
  const acct = inner?.account && typeof inner.account === "object" ? inner.account : inner;
  if (!acct || typeof acct !== "object") return null;
  const normalizedExpected = String(expectedAccount || "").trim().toLowerCase();
  const returnedAddress = String(acct.address || acct.account_address || "").trim().toLowerCase();
  if (normalizedExpected && returnedAddress && returnedAddress !== normalizedExpected) return null;
  const rootAuth = acct.root_authority && typeof acct.root_authority === "object" ? acct.root_authority : null;
  if (!rootAuth) return null;
  const epoch = Number(rootAuth.epoch ?? 0);
  if (!Number.isInteger(epoch) || epoch < 1) return null;
  // The chain now lists appointments in root_authority.epochs and carries the active key at the
  // top of the account; older answers named it on root_authority. The shared reader accepts both
  // and refuses a superseded or inconsistent appointment.
  // The oldest answers carried the key as root_authority.public_key_hex and had no epochs list.
  // If that shape also names the key, the two must agree.
  const legacyKeyHex = rootAuth.epochs === undefined ? String(rootAuth.public_key_hex || "").trim().toLowerCase() : "";
  const namedKeyHex = appointedEverydayKey(acct);
  if (namedKeyHex && legacyKeyHex && namedKeyHex !== legacyKeyHex) return null;
  const publicKeyHex = namedKeyHex || legacyKeyHex;
  if (publicKeyHex.length !== ML_DSA_87_PUBLIC_KEY_BYTES * 2 || !isHexString(publicKeyHex)) return null;
  return {
    account: returnedAddress || normalizedExpected,
    publicKeyHex,
    epoch,
  };
}

async function queryAccountOverRpcUrl(urlStr, address, { fetchImpl = fetch, timeoutMs = 15_000, bearerToken = "" } = {}) {
  const endpoint = new URL(urlStr);
  if (endpoint.protocol === "tcp:") {
    return readRpc(endpoint, "account", { address }, timeoutMs);
  }
  if (endpoint.protocol === "http:" || endpoint.protocol === "https:") {
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const response = await fetchImpl(urlStr, {
      method: "POST",
      headers,
      body: JSON.stringify({
        version: "postfiat-local-rpc-v1",
        id: `nft-everyday-key-${Date.now()}`,
        method: "account",
        params: { address },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`l1_account_rpc_http_${response.status}`);
    return response.json();
  }
  throw new Error(`l1_account_rpc_unsupported_protocol:${endpoint.protocol}`);
}

export function createL1EverydayKeyResolver({
  rpc = null,
  rpcUrls = [],
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = 15_000,
} = {}) {
  const cleanUrls = Array.isArray(rpcUrls) ? rpcUrls.map((u) => String(u || "").trim()).filter(Boolean) : [];
  let fallbackRpc = null;
  if (typeof rpc !== "function" && cleanUrls.length === 0) {
    try {
      if (env?.L1_RELAY_URL || env?.L1_HISTORY_RPC_URL) {
        fallbackRpc = localRpc(env, timeoutMs);
      }
    } catch {
      fallbackRpc = null;
    }
  }
  if (typeof rpc !== "function" && cleanUrls.length === 0 && typeof fallbackRpc !== "function") {
    return null;
  }
  const bearerToken = String(env?.POSTFIAT_RPC_TOKEN || "").trim();
  return async function resolveEverydayKey(account) {
    const addr = String(account || "").trim().toLowerCase();
    if (!isOptionDAddress(addr)) return null;
    if (typeof rpc === "function") {
      const raw = await rpc("account", { address: addr }).catch(() => null);
      return parseEverydayKeyFromAccountRpc(raw, addr);
    }
    if (cleanUrls.length > 0) {
      for (const urlStr of cleanUrls) {
        try {
          const raw = await queryAccountOverRpcUrl(urlStr, addr, { fetchImpl, timeoutMs, bearerToken });
          const parsed = parseEverydayKeyFromAccountRpc(raw, addr);
          if (parsed) return parsed;
        } catch {
          // Try next configured L1 RPC endpoint.
        }
      }
      return null;
    }
    if (typeof fallbackRpc === "function") {
      const raw = await fallbackRpc("account", { address: addr }).catch(() => null);
      return parseEverydayKeyFromAccountRpc(raw, addr);
    }
    return null;
  };
}

// Runs l1-nft-settle.py and returns the one JSON object it prints. A success is believed only
// from a clean exit. When the tool exits non-zero it has printed its refusal: that answer is kept
// (the bare exec error carries the command line and hides the reason), but only as a refusal.
// A timeout, a signal, unreadable output, or "ok" beside a failed exit is a plain failure.
async function runL1NftTool(l1Tool, args, label, { timeoutMs = 600_000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  let stdout = "";
  let failed = null;
  try {
    ({ stdout } = await run(l1Tool, args, { maxBuffer, timeout: timeoutMs }));
  } catch (error) {
    failed = error;
    stdout = String(error?.stdout || "");
  }
  let out = null;
  try {
    out = JSON.parse(stdout);
  } catch {
    out = null;
  }
  const isObject = out !== null && typeof out === "object" && !Array.isArray(out);
  if (!failed) {
    if (!isObject) throw new Error(`l1_nft_tool_failed:${label}:unreadable_answer`);
    return out;
  }
  const exited = typeof failed.code === "number" && !failed.killed && !failed.signal;
  if (exited && isObject && out.ok === false) return out;
  throw new Error(`l1_nft_tool_failed:${label}:${exited ? `exit_${failed.code}` : "did_not_finish"}`);
}

const L1_NFT_SUBMIT_METHODS = ["mempool_submit_signed_nft_transaction_finality", "mempool_submit_signed_nft_transaction"];

// Asks, without signing or submitting anything, whether this mint can be made now: validators
// agreed and on the configured chain and genesis, the issuer's key appointed, the operation
// quoted and affordable, and a submit method served. The relay asks this before it tells anyone
// a claim is good, because the next thing the owner does is destroy the old copy.
// `operation` is the nft_mint operation with `serial` as a decimal string.
// `issuerPublicKeyHex` is the key this relay signs metadata with: the answer is yes only if the
// tool's signer holds that same key and the chain has it appointed for the issuer.
export async function queryL1NftMintReady({
  l1Tool, rpcUrls = [], chainId = "", issuerWalletDir = "", operation = null, issuerPublicKeyHex = "", signerBin = "", timeoutMs = 60_000,
} = {}) {
  if (!l1Tool || !issuerWalletDir || !Array.isArray(rpcUrls) || !rpcUrls.length || !operation || !issuerPublicKeyHex) {
    return { ok: false, error: "nft_mint_readiness_unconfigured" };
  }
  const issuerKeyDigest = createHash("sha256").update(Buffer.from(String(issuerPublicKeyHex), "hex")).digest("hex");
  const operationJson = JSON.stringify({ ...operation, serial: "__SERIAL__" }).replace('"__SERIAL__"', String(BigInt(operation.serial)));
  const args = [
    ...(chainId ? ["--chain-id", String(chainId)] : []),
    "--rpc-urls", rpcUrls.join(","),
    ...(signerBin ? ["--signer-bin", String(signerBin)] : []),
    "mint-ready", "--wallet-dir", issuerWalletDir, "--operation-json", operationJson,
  ];
  let out;
  try {
    out = await runL1NftTool(l1Tool, args, "mint-ready", { timeoutMs, maxBuffer: 1024 * 1024 });
  } catch {
    return { ok: false, error: "nft_mint_readiness_unknown" };
  }
  if (out.ok === true && L1_NFT_SUBMIT_METHODS.includes(out.submit_method) && (!chainId || out.chain_id === chainId)) {
    if (out.issuer_public_key_sha256 !== issuerKeyDigest) return { ok: false, error: "issuer_signer_key_is_not_the_relay_key" };
    return { ok: true, submitMethod: out.submit_method };
  }
  return { ok: false, error: out.ok === false ? String(out.error || "nft_mint_readiness_unknown").slice(0, 80) : "nft_mint_readiness_unknown" };
}

// `l1Tool` is the path of l1-nft-settle.py; `issuerWalletDir` holds the migration issuer's wallet.
export async function connectNftMigrationTransports({
  oldChainWss = "",
  pinataKeysFile,
  l1Tool,
  issuerWalletDir,
  oldWallet = null,
  rpcUrls = [],
  chainId = "",
  genesisHash = "",
  signerBin = "",
  keyEpoch = 0,
  env = process.env,
} = {}) {
  const [pinataKey, pinataSecret] = readFileSync(pinataKeysFile, "utf8").trim().split(":");
  const client = oldChainWss ? new Client(oldChainWss) : null;
  if (client) await client.connect();
  const baseToolFlags = [
    ...(chainId ? ["--chain-id", String(chainId)] : []),
    ...(genesisHash ? ["--genesis-hash", String(genesisHash)] : []),
    ...(Array.isArray(rpcUrls) && rpcUrls.length ? ["--rpc-urls", rpcUrls.join(",")] : []),
    // A tool-wide flag: it has to come before the sub-command.
    ...(signerBin ? ["--signer-bin", String(signerBin)] : []),
  ];
  const tool = async (args) => {
    const started = Date.now();
    const out = await runL1NftTool(l1Tool, [...baseToolFlags, ...args], args[0]);
    // One line per call, so a slow move can be explained from the log. No secrets pass through here.
    console.error(`nft-l1-tool ${args[0]} ${Date.now() - started}ms${out.timings ? ` ${JSON.stringify(out.timings)}` : ""}`);
    return out;
  };

  const pinRawBlock = async ({ bytes, cid, kind }) => {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), `${kind}-${cid}.bin`);
    form.append("pinataOptions", JSON.stringify({ cidVersion: 1 }));
    form.append("pinataMetadata", JSON.stringify({ name: `pf-nft-migration-${kind}-${cid.slice(0, 16)}` }));
    const response = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers: { pinata_api_key: pinataKey, pinata_secret_api_key: pinataSecret },
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`pin_failed:${response.status}`);
    if (body.IpfsHash !== cid) throw new Error(`pin_cid_mismatch:${body.IpfsHash}:${cid}`);
    return { cid };
  };

  const verifyOldChainBurn = client
    ? async ({ txHash }) => {
        const res = await client.request({ command: "tx", transaction: txHash }).catch(() => null);
        const r = res?.result;
        if (!r) return null;
        const tx = r.tx_json || r;
        return burnProofFromTx(tx, r.meta, { validated: r.validated, hash: r.hash || txHash, ledgerIndex: r.ledger_index });
      }
    : undefined;

  const findOldChainBurn = client
    ? async ({ nftokenId, oldOwner, claimHashHex }) => {
        let marker;
        do {
          const res = await client.request({ command: "account_tx", account: oldOwner, limit: 200, marker, ledger_index_min: -1, ledger_index_max: -1 });
          for (const row of res.result.transactions || []) {
            const tx = row.tx_json || row.tx || {};
            if (tx.TransactionType !== "NFTokenBurn" || String(tx.NFTokenID).toUpperCase() !== nftokenId) continue;
            const proof = burnProofFromTx(tx, row.meta, { validated: row.validated, hash: row.hash || tx.hash, ledgerIndex: row.ledger_index || tx.ledger_index });
            if (proof && proof.claimHashHex === String(claimHashHex).toLowerCase()) return proof;
          }
          marker = res.result.marker;
        } while (marker);
        return null;
      }
    : undefined;

  // Present only when a local old-chain wallet was supplied (command-line use). The relay never burns.
  const burnOldChainNft = oldWallet && client
    ? async ({ nftokenId, oldOwner, claimHashHex }) => {
        if (oldOwner !== oldWallet.classicAddress) throw new Error("old_owner_is_not_the_loaded_wallet");
        // The old chain rejects a transaction that does not name its network.
        const info = await client.request({ command: "server_info" });
        const networkId = Number(info.result.info.network_id || 0);
        const prepared = await client.autofill({
          TransactionType: "NFTokenBurn",
          Account: oldWallet.classicAddress,
          NFTokenID: nftokenId,
          ...(networkId > 1024 ? { NetworkID: networkId } : {}),
          Memos: [{ Memo: { MemoType: CLAIM_MEMO_TYPE_HEX, MemoData: String(claimHashHex).toUpperCase() } }],
        });
        const signed = oldWallet.sign(prepared);
        const result = await client.submitAndWait(signed.tx_blob);
        const code = result.result.meta?.TransactionResult;
        if (code !== "tesSUCCESS") throw new Error(`old_chain_burn_failed:${code}`);
        return { txHash: result.result.hash || signed.hash };
      }
    : undefined;

  const queryL1NftInfo = async (nftId) => {
    const out = await tool(["info", "--nft-id", nftId]);
    const expectedValidators = Number(out.validator_count || 6);
    if (!out.ok || Number(out.present) !== expectedValidators) throw new Error("l1_nft_info_not_agreed_by_validators");
    const view = out.views?.[0];
    if (!view?.found || !view.nft) return null;
    const height = out.height ?? (await tool(["status"])).height;
    return { ...view.nft, final: true, height: Number(height) };
  };

  const mintL1Nft = async (payload) => {
    // The migrated serial has bit 63 set, beyond a JavaScript number, so its digits are spliced in as text.
    const operation = JSON.stringify({
      operation: "nft_mint",
      issuer: payload.issuer,
      collection_id: payload.collection_id,
      serial: "__SERIAL__",
      owner: payload.owner,
      metadata_hash: payload.metadata_hash,
      metadata_uri: payload.metadata_uri,
      flags: payload.flags,
    }).replace('"__SERIAL__"', String(BigInt(payload.serial)));
    const submitArgs = [
      "submit",
      "--wallet-dir", issuerWalletDir,
      "--operation-json", operation,
      ...(keyEpoch > 0 ? ["--key-epoch", String(keyEpoch)] : []),
    ];
    const out = await tool(submitArgs);
    if (!out.ok) return { ok: false, error: `l1_round_not_settled:${out.round_error || out.error || "unknown"}` };
    return { ok: true, txHash: out.tx_id, height: out.height };
  };

  const resolveImageDigest = async ({ imageCid }) => {
    if (!imageCid) return null;
    return createHash("sha3-384").update(await fetchIpfsBytes(imageCid)).digest();
  };

  const accountNfts = async (account) => {
    const out = await tool(["account-nfts", "--account", account]);
    if (out?.ok === false) throw new Error("l1_account_nfts_unavailable");
    return out?.result?.nfts || [];
  };

  const resolveEverydayKey = createL1EverydayKeyResolver({ rpcUrls, env });

  return {
    pinRawBlock,
    verifyOldChainBurn,
    findOldChainBurn,
    burnOldChainNft,
    queryL1NftInfo,
    mintL1Nft,
    resolveImageDigest,
    accountNfts,
    resolveEverydayKey,
    close: () => (client ? client.disconnect().catch(() => null) : Promise.resolve(null)),
  };
}
