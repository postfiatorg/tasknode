// The real connections a burn-first NFT migration needs: the old chain (look up and verify a
// burn, and optionally make one), IPFS pinning, and postfiatl1v2 (mint and six-validator read).
// Used by the command-line migrator and by the relay host that finishes user migrations.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Client } from "xrpl";
import { SIGNATURE_ALGORITHM, isOptionDAddress } from "./message-protocol.js";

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
} = {}) {
  const [pinataKey, pinataSecret] = readFileSync(pinataKeysFile, "utf8").trim().split(":");
  const client = oldChainWss ? new Client(oldChainWss) : null;
  if (client) await client.connect();
  const baseToolFlags = [
    ...(chainId ? ["--chain-id", String(chainId)] : []),
    ...(genesisHash ? ["--genesis-hash", String(genesisHash)] : []),
    ...(Array.isArray(rpcUrls) && rpcUrls.length ? ["--rpc-urls", rpcUrls.join(",")] : []),
  ];
  const tool = async (args) => {
    const started = Date.now();
    const { stdout } = await run(l1Tool, [...baseToolFlags, ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 600_000 });
    const out = JSON.parse(stdout);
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
      ...(signerBin ? ["--signer-bin", signerBin] : []),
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
    return out?.result?.nfts || [];
  };

  return {
    pinRawBlock,
    verifyOldChainBurn,
    findOldChainBurn,
    burnOldChainNft,
    queryL1NftInfo,
    mintL1Nft,
    resolveImageDigest,
    accountNfts,
    close: () => (client ? client.disconnect().catch(() => null) : Promise.resolve(null)),
  };
}
