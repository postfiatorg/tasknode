import { SCALE } from "../market/constants.js";
import { atoms, integer, safeInteger, nonce } from "../market/amounts.js";
import { balanceDeltas, lineBalance } from "../market/model.js";
import { effectiveVaultSafetyActivationHeight, redeemBaseAtoms, redeemBaseRounding, confirmedRedeemRounding, redeemMinimumRounding, vaultSafetyActivationHeight } from "./rounding.js";
export function facilityReady(config, state) {
  if (config.redemption_mode === "unsupported") throw new Error("Native cash-in is not supported by this wallet for this route; use the order book");
  if (!config.g1_passed) throw new Error("Redemption facility is blocked until G1 deployment is verified");
  if (!config.management_address || state.pool.spread_recipient !== config.management_address) throw new Error("Management recipient is not installed on the live route");
  if (!state.pool.live_value_enabled || state.pool.paused || state.pool.invariant_holds !== true) throw new Error("Redemption facility is unavailable or its supply invariant is not verified");
}
export function redemptionQuote(config, state, quantity) {
  facilityReady(config, state);
  if (!config.management_address || state.pool.spread_recipient !== config.management_address) throw new Error("Live management recipient has not been verified");
  if (!state.nav) throw new Error("Finalized NAV matching the route policy is unavailable");
  const amount = BigInt(atoms(quantity, `${config.symbol || "NAVCoin"} redemption`)), pool = state.pool;
  const nav = integer(state.nav.nav_per_unit, "NAV"), bps = integer(pool.redeem_multiplier_bps, "Redemption multiplier");
  if (nav === 0n || bps < 9500n || bps > 10000n) throw new Error("Invalid NAV or redemption fee");
  if (amount > integer(pool.available_redeem_atoms) || amount > integer(pool.max_order_atoms) || amount < integer(pool.min_order_atoms)) throw new Error("Amount is outside the currently redeemable capacity and order bounds");
  const height = integer(state.proof.current_height), expiry = integer(pool.policy_expires_at_height);
  if (height < integer(pool.policy_valid_from_height) || height >= expiry - 1n) throw new Error("Redemption policy is inactive or expired");
  const baseRounding = redeemBaseRounding(pool, height + 1n), minimumRounding = redeemMinimumRounding(pool);
  const gross = redeemBaseAtoms(amount, nav, SCALE, baseRounding), holder = gross * bps / 10000n, management = gross - holder;
  const minGross = redeemBaseAtoms(amount, nav, SCALE, minimumRounding), minHolder = minGross * bps / 10000n;
  if (gross > integer(pool.settlement_reserve_atoms)) throw new Error("Reserve cannot cover this redemption");
  if (holder === 0n || minHolder === 0n) throw new Error("Redemption amount is too small to settle");
  return { amount: safeInteger(amount), gross: safeInteger(gross), holder: safeInteger(holder), minHolder: safeInteger(minHolder), baseRounding, management: safeInteger(management), feeBps: Number(10000n - bps), expiry: safeInteger(height + 100n < expiry ? height + 100n : expiry - 1n) };
}
export function buildRedeem(config, address, state, quantity, redemptionNonce = nonce()) {
  const quote = redemptionQuote(config, state, quantity), pool = state.pool;
  return { quote, intent: { kind: "asset", operation: {
    operation: "pftl_uniswap_primary_redeem", owner: address, settlement_recipient: address,
    route_id: config.route_id, redemption_nonce: redemptionNonce, nav_amount_atoms: quote.amount,
    min_settlement_value_atoms: quote.minHolder, route_epoch: safeInteger(pool.route_epoch), policy_epoch: safeInteger(pool.policy_epoch),
    policy_hash: pool.policy_hash, pricing_nav_epoch: safeInteger(pool.pricing_nav_epoch), pricing_reserve_packet_hash: pool.pricing_reserve_packet_hash,
    expires_at_height: quote.expiry,
  } } };
}
export function redeemPreflight(config, intent, current, prepared) {
  facilityReady(config, current);
  for (const key of ["route_epoch", "policy_epoch", "policy_hash", "pricing_nav_epoch", "pricing_reserve_packet_hash", "spread_recipient"]) {
    if (current.pool[key] !== prepared.pool[key]) throw new Error("Redemption policy changed; review a new quote");
  }
  if (vaultSafetyActivationHeight(current.pool) !== vaultSafetyActivationHeight(prepared.pool)) throw new Error("Redemption rounding activation changed; review a new quote");
  if (!current.nav) throw new Error("Finalized NAV matching the route policy is unavailable");
  if (integer(current.proof.current_height) >= integer(intent.operation.expires_at_height)) throw new Error("Redemption quote expired");
  if (integer(current.pool.available_redeem_atoms) < integer(intent.operation.nav_amount_atoms)) throw new Error("Redemption capacity fell; review a new quote");
  const expectedGross = redeemBaseAtoms(integer(intent.operation.nav_amount_atoms), integer(current.nav.nav_per_unit, "NAV"), SCALE, redeemBaseRounding(current.pool, integer(current.proof.current_height) + 1n));
  const expectedHolder = expectedGross * integer(current.pool.redeem_multiplier_bps, "Redemption multiplier") / 10000n;
  if (expectedHolder < integer(intent.operation.min_settlement_value_atoms)) throw new Error("Redemption output fell below signed minimum; review a new quote");
}
export function verifyRedeem(config, intent, before, after, receipt) {
  const op = intent.operation, credit = receipt.redemption_settlement;
  if (!credit) throw new Error("Accepted receipt lacks the two-credit redemption settlement");
  if (credit.settlement_recipient !== op.settlement_recipient || credit.spread_recipient !== config.management_address || credit.settlement_asset_id !== config.pfusdc_asset_id) throw new Error("Redemption credit recipients or payout asset mismatch");
  const holder = integer(credit.settlement_value_atoms), management = integer(credit.spread_value_atoms), gross = holder + management;
  const expectedGross = redeemBaseAtoms(integer(op.nav_amount_atoms), integer(before.nav.nav_per_unit), SCALE, confirmedRedeemRounding(effectiveVaultSafetyActivationHeight(after.pool, before.pool), receipt.block_height));
  const expectedHolder = expectedGross * integer(before.pool.redeem_multiplier_bps) / 10000n;
  if (gross !== expectedGross || holder !== expectedHolder || holder < integer(op.min_settlement_value_atoms)) throw new Error("Receipt credits do not match the reviewed NAV-minus-fee quote");
  const deltas = balanceDeltas(before, after, config);
  const payoutDelta = lineBalance(after.balances.assets, credit.settlement_asset_id) - lineBalance(before.balances.assets, credit.settlement_asset_id);
  const managerDelta = lineBalance(after.managementLines, credit.settlement_asset_id) - lineBalance(before.managementLines, credit.settlement_asset_id);
  const walletCredit = op.settlement_recipient === config.management_address ? gross : holder;
  const expectedManagerDelta = op.settlement_recipient === config.management_address ? gross : management;
  if (BigInt(deltas.NAVCoin) !== -integer(op.nav_amount_atoms) || payoutDelta !== walletCredit || managerDelta !== expectedManagerDelta) throw new Error("Both actual payout balances and NAVCoin debit must match the receipt");
  if (integer(before.supply) - integer(after.supply) !== integer(op.nav_amount_atoms) || integer(before.pool.settlement_reserve_atoms) - integer(after.pool.settlement_reserve_atoms) !== gross) throw new Error("Redemption supply or reserve delta mismatch");
  return { deltas: { ...deltas, PFUSDC: String(payoutDelta) }, payoutAssetId: credit.settlement_asset_id, credits: credit, managementDelta: String(managerDelta), message: "Redemption verified: holder and management credits, NAVCoin burn, and reserve decrease match." };
}
