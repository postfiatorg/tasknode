// Operator read of the FastPay payout orders that are stored but not settled, so the cancel tool
// (scripts/l1-fastpay-cancel-order.mjs) can run where the chain's filing encoder is, without a database connection.
//
// It answers with the owner-signed order as the validators were given it, the payout it belongs to and the account it
// pays: what the chain publishes for a payment once it is in a block. The encrypted reward envelope, its keys and
// every other column stay in the database. Orders younger than ten minutes are left out, so nothing still in flight
// leaves the server. The route changes nothing.
import { createHmac, timingSafeEqual } from "node:crypto";
import { databaseEnabled } from "../db/pool.js";
import { PostgresFastPayPayoutStore } from "./fastpay-payout-postgres.js";
import { safeText } from "./fastpay-order.js";
import { wireSignedOrder } from "./fastpay-stuck-orders.js";

export const FASTPAY_STUCK_ORDERS_PATH = "/api/operator/fastpay/stuck-orders";
const TOKEN_DOMAIN = "postfiat.tasknode.fastpay-stuck-orders.v1";
const MIN_SECRET_LENGTH = 32;

// The bearer the route takes: TASKNODE_FASTPAY_OPERATOR_TOKEN when it is set; otherwise a value derived, one way, from
// the relay token the server and the relay machine already share. The relay token itself is never sent to this route.
export function fastPayOperatorToken(env = process.env) {
  const own = String(env?.TASKNODE_FASTPAY_OPERATOR_TOKEN || "").trim();
  if (own) return own.length >= MIN_SECRET_LENGTH ? own : "";
  const relay = String(env?.L1_RELAY_TOKEN || "").trim();
  if (relay.length < MIN_SECRET_LENGTH) return "";
  return createHmac("sha256", relay).update(TOKEN_DOMAIN).digest("hex");
}

function bearerToken(header = "") {
  const text = safeText(header, 2000);
  return text.toLowerCase().startsWith("bearer ") ? text.slice("bearer ".length).trim() : "";
}

function sameText(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function stuckOrderEntry(payout = {}) {
  const signedOrder = payout.signedOrder;
  if (!signedOrder?.order || !signedOrder.owner_pubkey_hex || !signedOrder.owner_signature_hex) return null;
  return {
    payout_id: payout.payoutId,
    status: payout.status,
    updated_at: payout.updatedAt,
    order_hash: payout.orderHash,
    recipient_account: safeText(payout.recipientAccount, 120),
    signed_order: wireSignedOrder(signedOrder),
  };
}

export async function handleFastPayStuckOrdersRoute({ json, req, res, url, env = process.env, store = null } = {}) {
  if (url.pathname !== FASTPAY_STUCK_ORDERS_PATH || req.method !== "GET") return false;
  const expected = fastPayOperatorToken(env);
  if (!expected) {
    json(res, 409, { ok: false, error: "fastpay_operator_not_configured" });
    return true;
  }
  const actual = bearerToken(req.headers?.authorization || "");
  if (!actual || !sameText(actual, expected)) {
    json(res, 401, { ok: false, error: "fastpay_operator_unauthorized" });
    return true;
  }
  const source = store || (databaseEnabled() ? new PostgresFastPayPayoutStore() : null);
  if (!source) {
    json(res, 503, { ok: false, error: "database_not_configured" });
    return true;
  }
  const payouts = await source.listUnsettledOrders();
  json(res, 200, { ok: true, orders: payouts.map(stuckOrderEntry).filter(Boolean) });
  return true;
}
