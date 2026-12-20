import { SOLANA_TESTNET } from '../../../../shared/solana-testnet.js';
import { assetSymbols, routeSymbols } from './market/constants.js';

// Label current and historical assets by ID; a reused ticker is not identity.
export function labelActivity(rows, config) {
  if (!config) return rows;
  const symbols = assetSymbols(config);
  const routes = routeSymbols(config);
  return rows.map(row => {
    const next = { ...row }, kind = row.kind || row.transaction_kind;
    if (symbols[row.asset_id]) next.unit = symbols[row.asset_id];
    if (['pftl_uniswap_primary_redeem', 'pftl_uniswap_order_reserve', 'pftl_uniswap_primary_subscribe_v2', 'pftl_uniswap_order_release'].includes(kind) && routes[row.route_id]) next.unit = routes[row.route_id];
    if (kind === 'offer_create') {
      const buying = symbols[row.taker_pays_asset_id], selling = symbols[row.taker_gets_asset_id];
      if (buying && buying !== 'PFUSDC') { next.market_side = 'buy'; next.market_symbol = buying; }
      else if (selling && selling !== 'PFUSDC') { next.market_side = 'sell'; next.market_symbol = selling; }
    }
    return next;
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
