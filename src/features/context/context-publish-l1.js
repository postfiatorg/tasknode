// Publishing the context document on the new chain. The old-chain flow lives untouched in context-publish.js; the
// app picks one or the other by the account's network mode.
//
// Steps, each one the server's or the wallet's existing path:
//   1. config   - the server names the linked wallet and Task Node's X-Wing key;
//   2. seal     - the wallet's everyday key signs a private pf.context.v1 envelope for the wallet and for Task Node;
//   3. prepare  - the server verifies the envelope, pins it and returns the pf.ptr v5 memo that commits to its CID;
//   4. anchor   - the wallet sends a FastPay payment carrying that memo, as the Wallet tab's Send does;
//   5. submit   - once the wallet sees the payment in a block, the server verifies it there and records the context.
//
// The publish route allows few requests per account, so the wait for the block is spent on the chain, through the
// wallet, and the server is asked once the payment is there. A pointer that was paid but not yet recorded is kept in
// this browser and recorded by the next publish of the same text, instead of being paid for twice.
import { requestJson } from "../../api.js";
import { sanitizeContextHtml } from "../../../shared/context-html.js";

// The smallest payment the anchor carries. It goes to Task Node's account when that account can receive FastPay,
// otherwise back to the sender.
export const CONTEXT_ANCHOR_ATOMS = "100";
const POINTER_MEMO_TYPE_HEX = "70662e707472";
const POINTER_MEMO_FORMAT_V5_HEX = "7635";
// Answers of the submit step that only mean "not yet": not in a block, the chain read failed, or too many requests.
const SUBMIT_WAIT_ERRORS = new Set(["context_publish_l1_tx_not_confirmed", "context_publish_l1_verification_unavailable", "rate_limited"]);
const PENDING_KEY_PREFIX = "tasknode.context.l1.pending-anchor:";
const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function publishError(message, code = "") {
  return Object.assign(new Error(message), code ? { code } : {});
}

async function postPhase(request, path, body) {
  return request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function defaultCreateWallet(accountId) {
  const { L1WalletCore } = await import("../wallet/l1/core.js");
  return new L1WalletCore(accountId);
}

async function defaultOrderDigest(order) {
  const { transferOrderDigest } = await import("../wallet/l1/lib/fastpay-finality.js");
  return transferOrderDigest(order);
}

async function textDigest(text) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readPending(storage, accountId) {
  try {
    const parsed = JSON.parse(storage?.getItem?.(`${PENDING_KEY_PREFIX}${accountId}`) || "null");
    return parsed && typeof parsed === "object" && parsed.cid && parsed.txHash ? parsed : null;
  } catch {
    return null;
  }
}

function writePending(storage, accountId, record) {
  try {
    if (record) storage?.setItem?.(`${PENDING_KEY_PREFIX}${accountId}`, JSON.stringify(record));
    else storage?.removeItem?.(`${PENDING_KEY_PREFIX}${accountId}`);
  } catch {
    // Without storage a paid pointer that is not recorded in this session is simply paid for again next time.
  }
}

function pendingError(record) {
  return Object.assign(
    publishError("The pointer was sent but is not recorded yet. Publish again once it is in a block.", "context_publish_anchor_pending"),
    { txHash: record.txHash, cid: record.cid },
  );
}

// True once the chain shows the payment in a block; false while it does not have it yet.
async function paymentInBlock(wallet, txHash) {
  try {
    const answer = await wallet.call("tx", { tx_id: txHash });
    const result = answer?.result ?? answer;
    return result?.confirmed === true || result?.receipt?.accepted === true;
  } catch {
    return false;
  }
}

// Task Node's account can be paid by FastPay only when the chain shows a key for it.
async function anchorDestination(wallet, serviceAddress) {
  if (!serviceAddress || serviceAddress === wallet.address) return wallet.address;
  try {
    const answer = await wallet.call("account", { address: serviceAddress });
    const result = answer?.result ?? answer;
    const account = result?.account || result;
    const key = account?.root_authority?.everyday_public_key_hex || account?.everyday_public_key_hex || account?.public_key_hex;
    return key ? serviceAddress : wallet.address;
  } catch {
    return wallet.address;
  }
}

export async function publishContextToL1({
  accountId = "",
  passphrase = "",
  context = {},
  path = "/api/context/manifest/ink",
  onPublished = null,
  onProgress = () => {},
  request = requestJson,
  createWallet = defaultCreateWallet,
  orderDigest = defaultOrderDigest,
  storage = globalThis.localStorage,
  blockAttempts = 60,
  blockIntervalMs = 4000,
  submitAttempts = 3,
  submitIntervalMs = 8000,
  now = () => Date.now(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!accountId) throw publishError("Sign in before publishing.");
  if (!passphrase) throw publishError("Enter your L1 wallet passphrase to publish.", "l1_passphrase_required");

  const config = await postPhase(request, path, { phase: "config" });
  if (!config.ok || config.body?.ok !== true) {
    throw publishError(config.body?.message || "Context publishing is not configured.", config.body?.error || "");
  }
  if (config.body.protocol !== "pf.msg.v1" || !config.body.tasknodeXWingPubkeyHex || !config.body.l1Address) {
    throw publishError("This account is not set to the new chain. Switch networks and publish again.", "context_publish_mode_mismatch");
  }

  const body = sanitizeContextHtml(context.body || "");
  const title = String(context.title || "Task Node Context").trim().slice(0, 120) || "Task Node Context";
  const digest = await textDigest(`${title}\n${body}`);
  const submitOnce = (record) => postPhase(request, path, {
    phase: "submit", cid: record.cid, txHash: record.txHash, pointer: record.pointer, context: record.context,
  });
  const finish = async (submitted, extra = {}) => {
    writePending(storage, accountId, null);
    await onPublished?.(submitted.body);
    return { ...submitted.body, ...extra };
  };

  // A pointer this browser already paid for, for this very text and wallet: record it instead of paying again.
  const pending = readPending(storage, accountId);
  if (pending && pending.digest === digest && pending.l1Address === config.body.l1Address && now() - Number(pending.savedAt || 0) < PENDING_MAX_AGE_MS) {
    onProgress("Recording the pointer already sent");
    const resumed = await submitOnce(pending);
    if (resumed.ok && resumed.body?.ok === true) return finish(resumed, { destination: pending.destination, resumed: true });
    if (SUBMIT_WAIT_ERRORS.has(resumed.body?.error)) throw pendingError(pending);
  }
  writePending(storage, accountId, null);

  const wallet = await createWallet(accountId);
  try {
    onProgress("Unlocking wallet");
    const address = await wallet.unlock(passphrase);
    if (address !== config.body.l1Address) {
      throw publishError("The wallet in this browser is not the one linked to your account. Open the Wallet tab to link it.", "context_publish_wallet_mismatch");
    }

    onProgress("Encrypting");
    const sealed = await wallet.sealContextDocument({
      contextDocument: {
        title,
        body,
        body_format: "html",
        revision: Number(context.revision || 0),
        published_at: new Date().toISOString(),
      },
      tasknodeXWingPublicKeyHex: config.body.tasknodeXWingPubkeyHex,
      tasknodeAccount: config.body.tasknodeServiceAddress || "",
    });

    onProgress("Pinning to IPFS");
    const prepared = await postPhase(request, path, {
      phase: "prepare",
      pqEnvelopeBase64: bytesToBase64(sealed.rawEnvelopeBytes),
      title,
      body,
      wordCount: context.wordCount || 0,
    });
    if (!prepared.ok || prepared.body?.ok !== true) {
      throw publishError(prepared.body?.message || "Context could not be prepared for publishing.", prepared.body?.error || "");
    }
    // The wallet signs only a pointer to the envelope it sealed itself.
    const memo = prepared.body.l1Anchor?.memos?.[0] || prepared.body.memo || {};
    const memoData = String(memo.memo_data || "").toLowerCase();
    if (
      prepared.body.cid !== sealed.cid
      || memo.memo_type !== POINTER_MEMO_TYPE_HEX
      || memo.memo_format !== POINTER_MEMO_FORMAT_V5_HEX
      || !memoData.includes(sealed.cidBinHex)
    ) {
      throw publishError("The server's pointer does not match the encrypted document. Nothing was sent.", "context_publish_pointer_mismatch");
    }

    onProgress("Signing the pointer");
    const destination = await anchorDestination(wallet, prepared.body.l1Anchor?.destination || config.body.tasknodeServiceAddress || "");
    const payment = await wallet.sendFastPay({
      to: destination,
      amountAtoms: CONTEXT_ANCHOR_ATOMS,
      memo: { memo_type: POINTER_MEMO_TYPE_HEX, memo_format: POINTER_MEMO_FORMAT_V5_HEX, memo_data: memoData },
    });
    if (payment?.applyCompletion) await payment.applyCompletion.catch(() => null);
    const order = payment?.certificate?.order;
    if (!order) throw publishError("The pointer payment returned no order. Check the Wallet tab before publishing again.", "context_publish_anchor_unknown");
    const txHash = await orderDigest(order);
    // From here the pointer is paid for. It is remembered until the server has recorded it.
    const record = { cid: prepared.body.cid, txHash, pointer: prepared.body.pointer, context: prepared.body.context, digest, destination, l1Address: address, savedAt: now() };
    writePending(storage, accountId, record);

    onProgress("Waiting for the chain");
    let inBlock = false;
    for (let attempt = 0; attempt < blockAttempts && !inBlock; attempt += 1) {
      inBlock = await paymentInBlock(wallet, txHash);
      if (!inBlock && attempt + 1 < blockAttempts) await wait(blockIntervalMs);
    }
    if (!inBlock) throw pendingError(record);

    onProgress("Recording");
    let submitted = null;
    for (let attempt = 0; attempt < submitAttempts; attempt += 1) {
      submitted = await submitOnce(record);
      if (submitted.ok && submitted.body?.ok === true) break;
      if (!SUBMIT_WAIT_ERRORS.has(submitted.body?.error)) {
        writePending(storage, accountId, null);
        throw publishError(submitted.body?.message || "Context publish could not be recorded.", submitted.body?.error || "");
      }
      if (submitted.body?.error === "rate_limited") break;
      if (attempt + 1 < submitAttempts) await wait(submitIntervalMs);
    }
    if (!submitted?.ok || submitted.body?.ok !== true) throw pendingError(record);
    return await finish(submitted, { destination });
  } finally {
    wallet.dispose?.();
  }
}
