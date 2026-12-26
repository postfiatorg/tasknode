import { SOLANA_TESTNET } from '../../../../shared/solana-testnet.js';
import { identifyAsset } from './lib/asset-identity.js';
import { routeSymbols } from './market/constants.js';

// Identify issued assets by id or chain-reported asset_family_id, never by ticker.
export function labelActivity(rows, config) {
  const routes = config ? routeSymbols(config) : {};
  return rows.map(row => {
    const kind = row.kind || row.transaction_kind;
    const next = { ...row };
    let changed = false;
    if (row.asset_id) {
      const identity = identifyAsset(row, config);
      if (identity.verified) {
        next.unit = identity.symbol;
        changed = true;
      } else if (kind === 'issued_payment' || kind === 'issued_payment_v2' || row.unverified_asset) {
        delete next.unit;
        next.unverified_asset = true;
        next.asset_label = identity.label;
        next.asset_short_id = identity.shortId;
        changed = true;
      }
    }
    if (['pftl_uniswap_primary_redeem', 'pftl_uniswap_order_reserve', 'pftl_uniswap_primary_subscribe_v2', 'pftl_uniswap_order_release'].includes(kind) && routes[row.route_id]) {
      next.unit = routes[row.route_id];
      changed = true;
    }
    if (kind === 'offer_create') {
      const buying = row.taker_pays_asset_id ? identifyAsset(row.taker_pays_asset_id, config) : null;
      const selling = row.taker_gets_asset_id ? identifyAsset(row.taker_gets_asset_id, config) : null;
      if (buying?.kind === 'nav') { next.market_side = 'buy'; next.market_symbol = buying.symbol; changed = true; }
      else if (selling?.kind === 'nav') { next.market_side = 'sell'; next.market_symbol = selling.symbol; changed = true; }
    }
    return changed ? next : row;
  });
}

// The index selects the newest page but returns it in ledger order.
export function activityPage(result, config) {
  const rows = labelActivity(Array.isArray(result) ? result : result?.rows || result?.transactions || [], config);
  if (result?.genesis_hash !== SOLANA_TESTNET.genesis) {
    const coverage = result?.source === 'committed_archive' ? `Recent history from blocks ${result.from_height}–${result.to_height}. ${result.coverage}` : '';
    return { rows, coverage };
  }
  const recent = rows.map(row => {
    const kind = row.kind || row.transaction_kind;
    if (kind === 'solana_deposit' && row.tx_role === 'bridge_credit') return { ...row, solanaBridge: true, unit: 'PFUSDC' };
    if (kind === 'vault_bridge_burn_to_redeem' && row.tx_role === 'solana_withdrawal') {
      return { ...row, solanaBridge: true, withdraw_chain: 'Solana', unit: 'PFUSDC' };
    }
    return row;
  }).sort((a, b) => b.block_height - a.block_height || b.transaction_index - a.transaction_index);
  const coverage = result.index_used === false ? 'History is limited to recent blocks while the account index is unavailable.' : '';
  return { rows: recent, coverage, limited: result.index_used === false };
}
