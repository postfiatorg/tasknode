// Identify issued assets by asset_id or chain-reported asset_family_id for a known family,
// never by creator-chosen ticker, name, or display_name.
import {
  CHAIN_ID,
  PFUSDC_ASSET_ID,
  PFUSDC_SOLANA_SERIES_ID,
  pinnedPfusdcIds,
} from '../../../../../shared/l1-domain.js';
import { shortId } from '../format.js';

function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0 ? value : '';
}

function sanitizeTicker(value) {
  const cleaned = Array.from(String(value ?? ''))
    .filter(ch => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('')
    .trim()
    .slice(0, 32);
  return cleaned;
}

function normalizeRegistry(registry) {
  if (Array.isArray(registry)) return registry.filter(Boolean);
  if (registry && typeof registry === 'object') {
    return [registry, ...(Array.isArray(registry.retired_assets) ? registry.retired_assets : [])].filter(Boolean);
  }
  return [];
}

function hasRegistryAnswer(registry) {
  return Array.isArray(registry) || Boolean(registry && typeof registry === 'object');
}

export function knownAssetIds(registry = null, options = {}) {
  const chainId = typeof options === 'string' ? options : (options?.chainId || CHAIN_ID);
  const coins = normalizeRegistry(registry);
  const navById = new Map();
  const pfusdcFamilyIds = new Set();
  const pfusdcSeriesIds = new Set();

  const pinned = pinnedPfusdcIds(chainId);
  if (nonEmpty(pinned.family)) pfusdcFamilyIds.add(pinned.family);
  for (const seriesId of pinned.series) {
    if (nonEmpty(seriesId)) pfusdcSeriesIds.add(seriesId);
  }
  if (chainId === CHAIN_ID) {
    if (nonEmpty(PFUSDC_ASSET_ID)) pfusdcFamilyIds.add(PFUSDC_ASSET_ID);
    if (nonEmpty(PFUSDC_SOLANA_SERIES_ID)) pfusdcSeriesIds.add(PFUSDC_SOLANA_SERIES_ID);
  }

  for (const coin of coins) {
    const navId = nonEmpty(coin.nav_asset_id || coin.asset_id);
    if (navId) navById.set(navId, coin);
    if (nonEmpty(coin.pfusdc_asset_id)) pfusdcFamilyIds.add(coin.pfusdc_asset_id);
    if (nonEmpty(coin.market_quote_asset_id)) pfusdcSeriesIds.add(coin.market_quote_asset_id);
    for (const sourceId of Array.isArray(coin.pfusdc_source_asset_ids) ? coin.pfusdc_source_asset_ids : []) {
      if (nonEmpty(sourceId)) pfusdcSeriesIds.add(sourceId);
    }
  }
  return { navById, pfusdcFamilyIds, pfusdcSeriesIds };
}

export function identifyAsset(asset, registry = null, options = {}) {
  const id = typeof asset === 'string'
    ? nonEmpty(asset)
    : nonEmpty(asset?.asset_id ?? asset?.id);
  const familyId = typeof asset === 'object' && asset
    ? nonEmpty(asset.asset_family_id)
    : '';
  const ticker = typeof asset === 'object' && asset
    ? sanitizeTicker(asset.code ?? asset.asset_code ?? asset.currency)
    : '';
  const short = id ? shortId(id) : '';
  const registryAnswered = hasRegistryAnswer(registry);
  const { navById, pfusdcFamilyIds, pfusdcSeriesIds } = knownAssetIds(registry, options);

  if (id && navById.has(id)) {
    const coin = navById.get(id);
    const symbol = coin.symbol || coin.name || 'NAVCoin';
    return {
      verified: true,
      registryPending: false,
      kind: 'nav',
      id,
      shortId: short,
      ticker: ticker || null,
      label: coin.name || symbol,
      subtitle: 'NAVCoin',
      symbol,
      name: coin.name || symbol,
      slug: coin.slug || null,
      retired: coin.retired === true,
      coin,
      isFamily: false,
      isBridged: false,
    };
  }

  if (id && pfusdcFamilyIds.has(id)) {
    return {
      verified: true,
      registryPending: false,
      kind: 'pfusdc',
      id,
      shortId: short,
      ticker: ticker || null,
      label: 'PFUSDC',
      subtitle: 'USDC on Post Fiat',
      symbol: 'PFUSDC',
      name: 'USDC on Post Fiat',
      slug: 'pfusdc',
      retired: false,
      coin: null,
      isFamily: true,
      isBridged: false,
    };
  }

  if (id && (pfusdcSeriesIds.has(id) || (familyId && pfusdcFamilyIds.has(familyId)))) {
    return {
      verified: true,
      registryPending: false,
      kind: 'pfusdc',
      id,
      shortId: short,
      ticker: ticker || null,
      label: 'PFUSDC',
      subtitle: 'USDC on Post Fiat',
      symbol: 'PFUSDC',
      name: 'USDC on Post Fiat',
      slug: 'pfusdc',
      retired: false,
      coin: null,
      isFamily: false,
      isBridged: true,
    };
  }

  const registryPending = !registryAnswered;
  return {
    verified: false,
    registryPending,
    kind: registryPending ? 'pending' : 'unverified',
    id: id || null,
    shortId: short,
    ticker: ticker || null,
    label: ticker || 'Asset',
    subtitle: registryPending ? 'Price not available right now' : 'Unverified coin',
    symbol: null,
    name: null,
    slug: null,
    retired: false,
    coin: null,
    isFamily: false,
    isBridged: false,
  };
}

export function selectSendablePfusdcLines(held, registry = null, options = {}) {
  const list = Array.isArray(held) ? held : [];
  return list
    .filter(item => identifyAsset(item, registry, options).kind === 'pfusdc'
      && /^[0-9a-f]{96}$/.test(item.asset_id || '')
      && /^pf(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(item.issuer || '')
      && BigInt(item.balance ?? 0) > 0n
      && item.frozen !== true)
    .sort((x, y) => Number(Boolean(y.asset_family_id)) - Number(Boolean(x.asset_family_id)));
}
