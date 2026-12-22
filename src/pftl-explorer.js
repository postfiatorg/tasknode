import { CHAIN_ID as L1_OPTION_D_CHAIN_ID } from "../shared/l1-domain.js";
export { L1_OPTION_D_CHAIN_ID };
export const DEFAULT_L1_EXPLORER_URL = "https://postfiat.org/explorer";

function trimTrailingSlashes(value = "") {
  let out = String(value || "").trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function isLowerHex(value = "") {
  if (!value) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isLowerAf = code >= 97 && code <= 102;
    if (!isDigit && !isLowerAf) return false;
  }
  return true;
}

function isL1HexDigest(value = "") {
  return (value.length === 64 || value.length === 96) && isLowerHex(value);
}

function isL1AccountAddress(value = "") {
  if (!value.startsWith("pf")) return false;
  const body = value.slice(2);
  return (body.length === 64 || body.length === 40) && isLowerHex(body);
}

function resolveL1ExplorerBase(explorerBase = "") {
  const base = trimTrailingSlashes(explorerBase) || trimTrailingSlashes(import.meta.env?.VITE_L1_EXPLORER_URL);
  // Older runtime settings can include the retired host and its chain prefix.
  if (!base || /^https?:\/\/explorer\.postfiat\.org(?:\/|$)/i.test(base)) return DEFAULT_L1_EXPLORER_URL;
  return base === `${DEFAULT_L1_EXPLORER_URL}/#` ? DEFAULT_L1_EXPLORER_URL : base;
}

export function runtimeL1ExplorerBase(env = {}) {
  return resolveL1ExplorerBase(env.VITE_L1_EXPLORER_URL || env.L1_EXPLORER_URL);
}

function applyTemplate(template = "", replacements = {}) {
  let out = template;
  let matched = false;
  for (const [token, value] of Object.entries(replacements)) {
    if (out.includes(token)) {
      out = out.split(token).join(value);
      if (token !== "{chainId}") matched = true;
    }
  }
  return { out, matched };
}

export function l1TxExplorerUrl(
  txId = "",
  explorerBase = "",
  { chainId = L1_OPTION_D_CHAIN_ID } = {}
) {
  const cleanTx = String(txId || "").trim().toLowerCase();
  if (!isL1HexDigest(cleanTx)) return "";
  const cleanChain = String(chainId || L1_OPTION_D_CHAIN_ID).trim() || L1_OPTION_D_CHAIN_ID;
  const base = resolveL1ExplorerBase(explorerBase);
  const encodedTx = encodeURIComponent(cleanTx);
  if (base === DEFAULT_L1_EXPLORER_URL) return `${base}/#/tx/${encodedTx}`;
  const encodedChain = encodeURIComponent(cleanChain);
  const templated = applyTemplate(base, {
    "{chainId}": encodedChain,
    "{txId}": encodedTx,
    "{tx_id}": encodedTx,
    "{txHash}": encodedTx,
    "{tx}": encodedTx,
    "{hash}": encodedTx,
  });
  if (templated.matched) return templated.out;
  return `${templated.out}/l1/${encodedChain}/tx/${encodedTx}`;
}

export function l1AddressExplorerUrl(
  address = "",
  explorerBase = "",
  { chainId = L1_OPTION_D_CHAIN_ID } = {}
) {
  const cleanAddress = String(address || "").trim().toLowerCase();
  if (!isL1AccountAddress(cleanAddress)) return "";
  const cleanChain = String(chainId || L1_OPTION_D_CHAIN_ID).trim() || L1_OPTION_D_CHAIN_ID;
  const base = resolveL1ExplorerBase(explorerBase);
  const encodedAddress = encodeURIComponent(cleanAddress);
  if (base === DEFAULT_L1_EXPLORER_URL) return `${base}/#/account/${encodedAddress}`;
  const encodedChain = encodeURIComponent(cleanChain);
  const templated = applyTemplate(base, {
    "{chainId}": encodedChain,
    "{address}": encodedAddress,
    "{account}": encodedAddress,
  });
  if (templated.matched) return templated.out;
  return `${templated.out}/l1/${encodedChain}/accounts/${encodedAddress}`;
}

export function l1FastPayOrderExplorerUrl(
  orderHash = "",
  explorerBase = "",
  { chainId = L1_OPTION_D_CHAIN_ID } = {}
) {
  const cleanOrderHash = String(orderHash || "").trim().toLowerCase();
  if (cleanOrderHash.length !== 96 || !isLowerHex(cleanOrderHash)) return "";
  const cleanChain = String(chainId || L1_OPTION_D_CHAIN_ID).trim() || L1_OPTION_D_CHAIN_ID;
  const base = resolveL1ExplorerBase(explorerBase);
  const encodedHash = encodeURIComponent(cleanOrderHash);
  if (base === DEFAULT_L1_EXPLORER_URL) return `${base}/#/fastpay/${encodedHash}`;
  const encodedChain = encodeURIComponent(cleanChain);
  const templated = applyTemplate(base, {
    "{chainId}": encodedChain,
    "{orderHash}": encodedHash,
    "{order_hash}": encodedHash,
    "{order}": encodedHash,
  });
  if (templated.matched) return templated.out;
  return `${templated.out}/l1/${encodedChain}/fastpay/orders/${encodedHash}`;
}

export function explorerBaseForNetworkMode({
  networkMode = "legacy",
  pftlExplorerUrl = "",
  l1ExplorerUrl = "",
  chainId = L1_OPTION_D_CHAIN_ID,
} = {}) {
  if (String(networkMode || "").trim().toLowerCase() === "l1_testnet_1") {
    const cleanChain = String(chainId || L1_OPTION_D_CHAIN_ID).trim() || L1_OPTION_D_CHAIN_ID;
    const base = resolveL1ExplorerBase(l1ExplorerUrl);
    if (base === DEFAULT_L1_EXPLORER_URL) return `${base}/#`;
    if (base.includes("/l1/") || base.includes("{")) return base;
    return `${base}/l1/${encodeURIComponent(cleanChain)}`;
  }
  return String(pftlExplorerUrl || "").trim();
}

function parseL1BaseAndChain(explorerBase = "", fallbackChainId = L1_OPTION_D_CHAIN_ID) {
  const clean = trimTrailingSlashes(explorerBase);
  const match = clean.match(/^(https?:\/\/[^/]+)\/l1\/([^/]+)$/);
  if (match) return { rootBase: match[1], chainId: decodeURIComponent(match[2]) };
  return { rootBase: clean, chainId: fallbackChainId };
}

// Components that only receive a base recognize the public hash router or a
// custom /l1/ path. Legacy hashes and templates retain their original case.
export function transactionExplorerHref(txHash = "", explorerBase = "", options = {}) {
  const hash = String(txHash || "").trim();
  const base = String(explorerBase || "").trim();
  if (!hash) return "";
  const isL1Mode =
    String(options?.networkMode || "").trim().toLowerCase() === "l1_testnet_1" ||
    base === `${DEFAULT_L1_EXPLORER_URL}/#` || base.includes("/l1/");
  if (isL1Mode) {
    const clean = hash.toLowerCase();
    if (!isL1HexDigest(clean)) return "";
    const { rootBase, chainId } = parseL1BaseAndChain(
      options?.l1ExplorerBase || base,
      options?.chainId || L1_OPTION_D_CHAIN_ID
    );
    const build = clean.length === 96 ? l1FastPayOrderExplorerUrl : l1TxExplorerUrl;
    return build(clean, rootBase, { chainId });
  }
  if (!base) return "";
  const encoded = encodeURIComponent(hash);
  if (base.includes("{txHash}")) return base.replace("{txHash}", encoded);
  if (base.includes("{tx}")) return base.replace("{tx}", encoded);
  if (base.includes("{hash}")) return base.replace("{hash}", encoded);
  return `${trimTrailingSlashes(base)}/transactions/${encoded}`;
}

export function walletExplorerHref(walletAddress = "", explorerBase = "") {
  const address = String(walletAddress || "").trim();
  const base = String(explorerBase || "").trim();
  if (!address || !base) return "";
  if (base === `${DEFAULT_L1_EXPLORER_URL}/#`) return l1AddressExplorerUrl(address, base);
  if (base.includes("{address}")) return base.replace("{address}", encodeURIComponent(address));
  // The PFTL explorer routes accounts at /accounts/<address>; a bare address 404s.
  return `${base.replace(/\/+$/, "")}/accounts/${encodeURIComponent(address)}`;
}
