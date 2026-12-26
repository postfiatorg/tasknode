import { identifyAsset } from './lib/asset-identity.js';
import { heldNavValues } from './gallery/model.js';

// Pure grouping of account lines for the portfolio view (display only).
const big = value => (value === null || value === undefined ? null : BigInt(value));

// Identify issued assets by id or chain-reported asset_family_id, never by ticker.
export function classifyLines(lines, registry) {
  const registryAnswered = Array.isArray(registry) || Boolean(registry && typeof registry === 'object');
  const out = {
    nav: null, pfusdc: null, pfusdcFamily: null, pfusdcBridged: 0n,
    others: [], matched: registryAnswered, registryAnswered,
  };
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
      unverified: !identity.registryPending,
      registryPending: identity.registryPending,
      statusLabel: identity.subtitle,
      balance,
      precision: Number.isSafeInteger(line.precision) ? line.precision : 6,
    });
  }
  return out;
}

export function summarizePortfolio(lines, coins, { balancesLoaded = true } = {}) {
  const registryAnswered = Array.isArray(coins);
  const held = classifyLines(lines, coins);
  const navHoldings = registryAnswered ? heldNavValues(lines, coins) : null;
  const pfusdcValue = balancesLoaded ? (held.pfusdc ?? 0n) : null;
  const others = held.others.filter(item => item.balance > 0n && !(registryAnswered && coins.some(coin => coin.asset_id === item.id)));
  let total = null;
  if (balancesLoaded) {
    if (registryAnswered) {
      const activeNav = navHoldings.filter(item => !item.coin.retired);
      if (activeNav.every(item => item.value !== null)) {
        total = (pfusdcValue ?? 0n) + activeNav.reduce((sum, item) => sum + item.value, 0n);
      }
    } else if ((held.pfusdc ?? 0n) > 0n || others.length === 0) {
      // Real PFUSDC balances remain in the total offline; unknown or pending coins never get a dollar value.
      total = held.pfusdc ?? 0n;
    }
  }
  return {
    held,
    navHoldings,
    pfusdcValue,
    total,
    others,
    registryAnswered,
    pendingPrices: !registryAnswered && others.length > 0,
    othersSummary: registryAnswered ? `Unverified coins (${others.length})` : `Other assets (${others.length})`,
  };
}
