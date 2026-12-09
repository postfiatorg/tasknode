export const L1_OPTION_D_CHAIN_ID = "postfiat-testnet-1";
export const DEFAULT_L1_EXPLORER_URL = "https://explorer.postfiat.org";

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
  const explicit = trimTrailingSlashes(explorerBase);
  if (explicit) return explicit;
  const viteBase =
    typeof import.meta !== "undefined" && import.meta?.env?.VITE_L1_EXPLORER_URL
      ? trimTrailingSlashes(import.meta.env.VITE_L1_EXPLORER_URL)
      : "";
  return viteBase || DEFAULT_L1_EXPLORER_URL;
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
  if (!base) return "";
  const encodedTx = encodeURIComponent(cleanTx);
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
  if (!base) return "";
  const encodedAddress = encodeURIComponent(cleanAddress);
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
  if (!isL1HexDigest(cleanOrderHash)) return "";
  const cleanChain = String(chainId || L1_OPTION_D_CHAIN_ID).trim() || L1_OPTION_D_CHAIN_ID;
  const base = resolveL1ExplorerBase(explorerBase);
  if (!base) return "";
  const encodedHash = encodeURIComponent(cleanOrderHash);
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

// Legacy XRPL / postfiatd transaction explorer helper preserved for read-only historical rows.
export function transactionExplorerHref(txHash = "", explorerBase = "") {
  const hash = String(txHash || "").trim();
  const base = String(explorerBase || "").trim();
  if (!hash || !base) return "";
  const encoded = encodeURIComponent(hash);
  if (base.includes("{txHash}")) return base.replace("{txHash}", encoded);
  if (base.includes("{tx}")) return base.replace("{tx}", encoded);
  if (base.includes("{hash}")) return base.replace("{hash}", encoded);
  return `${trimTrailingSlashes(base)}/transactions/${encoded}`;
}
