import { integer } from "../market/amounts.js";

export const NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD = "navcoin_vault_safety_v1_activation_height";

export function vaultSafetyActivationHeight(pool) {
  const raw = pool?.[NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD];
  if (raw === undefined || raw === null) return null;
  const height = integer(raw, "Vault safety activation height");
  return height > 0n ? height : null;
}

export function effectiveVaultSafetyActivationHeight(...pools) {
  let effective = null;
  for (const pool of pools) {
    const height = vaultSafetyActivationHeight(pool);
    if (height !== null && (effective === null || height < effective)) effective = height;
  }
  return effective;
}

export function redeemBaseRoundingForActivation(activation, executionHeight) {
  if (activation === null || activation === undefined || executionHeight === undefined || executionHeight === null) return "ceil";
  return integer(executionHeight, "Execution height") >= integer(activation, "Vault safety activation height") ? "floor" : "ceil";
}

// A later wallet snapshot can cross activation after the transaction executes.
export function confirmedRedeemHeight(...heights) {
  const reported = heights.filter(value => value != null).map(value => integer(value, "Redemption block height"));
  if (reported.some(height => height !== reported[0])) throw new Error("Redemption block heights disagree");
  return reported[0];
}

export function confirmedRedeemRounding(activation, height) {
  if (activation !== null && height == null) throw new Error("Confirmed redemption block height is unavailable");
  return redeemBaseRoundingForActivation(activation, height);
}

export function redeemBaseRounding(pool, executionHeight) {
  return redeemBaseRoundingForActivation(vaultSafetyActivationHeight(pool), executionHeight);
}

export function redeemMinimumRounding(pool) {
  return vaultSafetyActivationHeight(pool) === null ? "ceil" : "floor";
}

export function divideRounded(numerator, denominator, rounding) {
  const num = integer(numerator, "Numerator"), den = integer(denominator, "Denominator");
  if (den === 0n) throw new Error("Division by zero");
  if (rounding === "floor") return num / den;
  if (rounding === "ceil") return (num + den - 1n) / den;
  throw new Error(`Unsupported rounding mode: ${rounding}`);
}

export function redeemBaseAtoms(amountAtoms, navPerUnit, scale, rounding) {
  return divideRounded(integer(amountAtoms, "Amount") * integer(navPerUnit, "NAV"), integer(scale, "Scale"), rounding);
}
