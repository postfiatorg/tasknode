import { identifyAsset } from './lib/asset-identity.js';

// Pure grouping of account lines for the portfolio view (display only).
const big = value => (value === null || value === undefined ? null : BigInt(value));

// Identify issued assets by id or chain-reported asset_family_id, never by ticker.
export function classifyLines(lines, registry) {
  const coins = Array.isArray(registry) ? registry : registry ? [registry] : [];
  const config = coins.length > 0;
  const out = { nav: null, pfusdc: null, pfusdcFamily: null, pfusdcBridged: 0n, others: [], matched: Boolean(config) };
  for (const line of lines) {
    const balance = big(line.balance ?? line.balance_atoms ?? 0) ?? 0n;
    const identity = identifyAsset(line, registry);
    if (identity.kind === 'nav') { out.nav = (out.nav ?? 0n) + balance; continue; }
    if (identity.kind === 'pfusdc') {
      out.pfusdc = (out.pfusdc ?? 0n) + balance;
      if (identity.isFamily) out.pfusdcFamily = (out.pfusdcFamily ?? 0n) + balance; else out.pfusdcBridged += balance;
      continue;
    }
    out.others.push({
      code: identity.ticker,
      label: identity.label,
      id: identity.id,
      shortId: identity.shortId,
      unverified: true,
      balance,
      precision: Number.isSafeInteger(line.precision) ? line.precision : 6,
    });
  }
  return out;
}
