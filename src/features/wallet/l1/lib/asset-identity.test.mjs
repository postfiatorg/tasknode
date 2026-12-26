// Identify issued assets by id or chain-reported asset_family_id, never by ticker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transformWithOxc } from 'vite';
import navcoinMetadata from '../../../../../server/l1/navcoin-metadata.json' with { type: 'json' };
import {
  PFUSDC_ASSET_ID,
  PFUSDC_IDS_BY_CHAIN,
  PFUSDC_SOLANA_SERIES_ID,
  pinnedPfusdcIds,
} from '../../../../../shared/l1-domain.js';
import { SOLANA_TESTNET } from '../../../../../shared/solana-testnet.js';
import { identifyAsset, selectSendablePfusdcLines } from './asset-identity.js';
import { classifyLines, summarizePortfolio } from '../portfolio.js';
import {
  clearLastGoodRegistry,
  heldNavValues,
  lastGoodRegistry,
  loadRegistry,
  loadRegistryWithFallback,
} from '../gallery/model.js';
import { labelActivity } from '../activity-model.js';
import { projectHistory } from '../../../../../server/l1/history.js';
import { discoverRegistry } from '../../../../../server/l1/navcoin-registry.js';
import { REACT, RUNTIME } from '../bridge/react-harness.mjs';

const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const hooksUrl = moduleUrl(REACT);
const runtimeUrl = moduleUrl(RUNTIME);
const uiStubUrl = moduleUrl(`
export function Amount({ atoms, unit }) { return { type: 'amount', props: { atoms, unit, children: [String(atoms ?? ''), unit ? ' ' + unit : ''] } }; }
export function Badge({ children }) { return { type: 'badge', props: { children } }; }
export function Card({ children }) { return { type: 'card', props: { children } }; }
export function CopyButton() { return null; }
export function Empty({ title, children }) { return { type: 'empty', props: { children: [title, children] } }; }
export function Mono({ value }) { return { type: 'mono', props: { children: value } }; }
export function Notice({ title, children }) { return { type: 'notice', props: { children: [title, children] } }; }
export function Skeleton() { return null; }
export function Spinner() { return null; }
`);
const lucideStubUrl = moduleUrl(`
const Icon = () => null;
export const ArrowDownLeft = Icon;
export const ArrowUpRight = Icon;
export const ArrowLeftRight = Icon;
export const CircleX = Icon;
export const History = Icon;
export const RefreshCw = Icon;
`);

async function loadActivityModule() {
  const file = new URL('../Activity.jsx', import.meta.url);
  const { code } = await transformWithOxc(await readFile(file, 'utf8'), '../Activity.jsx', { jsx: { runtime: 'automatic' } });
  const source = code.replace(/import ({[^}]+}) from "([^"]+)"/g, (_, names, spec) => {
    const url = spec === 'react' ? hooksUrl
      : spec === 'react/jsx-runtime' ? runtimeUrl
      : spec === 'lucide-react' ? lucideStubUrl
      : spec === './ui.jsx' ? uiStubUrl
      : new URL(spec, file).href;
    return `import ${names} from "${url}"`;
  });
  return import(moduleUrl(source));
}

function flattenText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  if (typeof node.type === 'function') return flattenText(node.type(node.props || {}));
  return flattenText(node.props?.children);
}

const TESTNET_FAMILY = 'c72ae06a60d65e7e4c637baf8733737576b483347ef8f09c4fb580b49e8d4125a2e101d963e5efb9566c14dffc525a8c';
const TESTNET_SERIES = [
  '3d899d64078ae14e00a940061476365d54e4d339fe05b96ae30b98ea2b6247c9f9faac2265b2266f783c82277aa47610',
  '10a7fff42fb3f79dd62198423d9ebad5f1c37558ef45aa122ab6ab5a074e931dd58b1f8cd02cae8b9c18191ad18891f2',
  '51285f49cf8b68583d5cdd8a96c65400caa737db9e6966ec0b6cd5583391ff6a42d7b612a64737ab185d3af3e7b9af46',
];
const WAN_FAMILY = '02c46a36eb0da3516b4d8affea8f4028ad3f36825a3e8f0e009ea9dbbbcfb3c233f6830bd5221fe2717fb6a1a7005d7b';
const WAN_SERIES = 'e90627502bea5857aefd003d80af518f0ccb44ad2be8098ec6db2025ccaf8390e8bef31e7538b398a3c94f019d7b3b0f';

const ISSUER = 'pf' + '11'.repeat(20);
const FOREIGN_ISSUER = 'pf' + '99'.repeat(20);
const HOLDER = 'pf' + '33'.repeat(20);

function liveRegistry() {
  return navcoinMetadata.map((entry, index) => ({
    ...entry,
    nav_asset_id: entry.asset_id,
    symbol: entry.name,
    pfusdc_asset_id: PFUSDC_ASSET_ID,
    market_quote_asset_id: PFUSDC_SOLANA_SERIES_ID,
    pfusdc_source_asset_ids: [PFUSDC_SOLANA_SERIES_ID, SOLANA_TESTNET.series],
    asset: { precision: 6 },
    latest: { nav_per_unit: String((index + 1) * 1_000_000) },
  }));
}

function portfolioTotal(lines, coins) {
  const held = classifyLines(lines, coins);
  const navHoldings = heldNavValues(lines, coins);
  const pfusdcValue = held.pfusdc ?? 0n;
  const navValue = navHoldings
    .filter(item => !item.coin.retired)
    .reduce((sum, item) => sum + (item.value ?? 0n), 0n);
  return { held, navHoldings, total: pfusdcValue + navValue };
}

test('foreign PFUSDC with copied code, name, and picture is unverified and has no value', () => {
  const coins = liveRegistry();
  const foreignId = 'de'.repeat(48);
  const copied = {
    asset_id: foreignId,
    issuer: FOREIGN_ISSUER,
    code: 'PFUSDC',
    asset_code: 'PFUSDC',
    currency: 'PFUSDC',
    name: 'USDC on Post Fiat',
    display_name: 'USDC on Post Fiat',
    picture: '$',
    icon: 'usdc',
    balance: 50_000_000_000,
    precision: 6,
  };

  for (const registry of [coins, []]) {
    const identity = identifyAsset(copied, registry);
    assert.equal(identity.verified, false);
    assert.equal(identity.registryPending, false);
    assert.equal(identity.kind, 'unverified');
    assert.equal(identity.label, 'PFUSDC');
    assert.equal(identity.subtitle, 'Unverified coin');
    assert.equal(identity.shortId, 'dedede…dede');
    assert.equal(identity.symbol, null);

    const held = classifyLines([copied], registry);
    assert.equal(held.pfusdc, null);
    assert.equal(held.nav, null);
    assert.equal(held.others.length, 1);
    assert.equal(held.others[0].unverified, true);
    assert.equal(held.others[0].statusLabel, 'Unverified coin');
    assert.equal(held.others[0].label, 'PFUSDC');
    assert.equal(held.others[0].shortId, 'dedede…dede');
  }

  const pendingIdentity = identifyAsset(copied, null);
  assert.equal(pendingIdentity.verified, false);
  assert.equal(pendingIdentity.registryPending, true);
  assert.equal(pendingIdentity.subtitle, 'Price not available right now');
  assert.equal(pendingIdentity.symbol, null);
  const pendingSummary = summarizePortfolio([copied], null);
  assert.equal(pendingSummary.held.pfusdc, null);
  assert.equal(pendingSummary.total, null);
  assert.equal(pendingSummary.others[0].unverified, false);
  assert.equal(pendingSummary.others[0].statusLabel, 'Price not available right now');

  const navHoldings = heldNavValues([copied], coins);
  assert.ok(navHoldings.every(item => item.balance === 0n && (item.coin.retired ? item.value === null : item.value === 0n)));
});

test('lower/upper case, look-alike letters, and foreign asset_family_id stay unverified', () => {
  const coins = liveRegistry();
  const tickers = [
    'PFUSDC', 'pfusdc', 'pfUSDC', 'PfUsDc',
    '\u0420FUSDC', // Cyrillic Er
    '\u03A1FUSDC', // Greek Rho
    'PFUSD\u0421', // Cyrillic Es
    'PF\u200bUSDC', // zero-width space
    'B24', 'b24', '\u039224', // Greek Beta
    'BMNRC', 'bmnrc', '\u0412MNRC', // Cyrillic Ve
    'A666', 'a666', '\u0410666', // Cyrillic A
    'A651', 'a651', 'B23',
  ];

  const foreignLines = tickers.map((code, i) => ({
    asset_id: i.toString(16).padStart(2, '0').repeat(48),
    asset_family_id: i % 2 === 0 ? '' : 'fa'.repeat(48),
    issuer: FOREIGN_ISSUER,
    code,
    display_name: code,
    balance: 1_000_000_000,
    precision: 6,
  }));

  for (const line of foreignLines) {
    const id = identifyAsset(line, coins);
    assert.equal(id.verified, false, `expected ${line.code} with foreign id to be unverified`);
    assert.equal(id.kind, 'unverified');
    assert.equal(id.subtitle, 'Unverified coin');
  }

  const { held, total } = portfolioTotal(foreignLines, coins);
  assert.equal(held.pfusdc, null);
  assert.equal(held.nav, null);
  assert.equal(total, 0n);
  assert.equal(held.others.length, foreignLines.length);
});

test('real PFUSDC family, Solana series, chain family member, and live NAVCoins remain unchanged', () => {
  const coins = liveRegistry();
  const chainSeriesId = '5e'.repeat(48);

  const family = identifyAsset({ asset_id: PFUSDC_ASSET_ID, code: 'PFUSDC' }, null);
  assert.equal(family.verified, true);
  assert.equal(family.kind, 'pfusdc');
  assert.equal(family.isFamily, true);
  assert.equal(family.symbol, 'PFUSDC');

  const solanaConfigured = identifyAsset({ asset_id: PFUSDC_SOLANA_SERIES_ID, code: 'PFUSDC' }, null);
  assert.equal(solanaConfigured.verified, true);
  assert.equal(solanaConfigured.kind, 'pfusdc');
  assert.equal(solanaConfigured.isBridged, true);

  const solanaPinned = identifyAsset({ asset_id: SOLANA_TESTNET.series, code: 'PFUSDC' }, null);
  assert.equal(solanaPinned.verified, true);
  assert.equal(solanaPinned.kind, 'pfusdc');
  assert.equal(solanaPinned.isBridged, true);

  const chainFamilyMember = identifyAsset({
    asset_id: chainSeriesId,
    asset_family_id: PFUSDC_ASSET_ID,
    code: 'PFUSDC',
  }, null);
  assert.equal(chainFamilyMember.verified, true);
  assert.equal(chainFamilyMember.kind, 'pfusdc');
  assert.equal(chainFamilyMember.isBridged, true);

  for (const entry of navcoinMetadata) {
    const nav = identifyAsset({ asset_id: entry.asset_id, code: entry.name }, coins);
    assert.equal(nav.verified, true);
    assert.equal(nav.kind, 'nav');
    assert.equal(nav.symbol, entry.name);
    assert.equal(nav.slug, entry.slug);
    assert.equal(nav.retired, entry.retired);
  }
});

test('portfolio total is identical for a normal wallet with or without foreign coins present', () => {
  const coins = liveRegistry();
  const b24 = coins.find(c => c.slug === 'b24');
  const a666 = coins.find(c => c.slug === 'a666');
  const bmnrc = coins.find(c => c.slug === 'bmnrc');
  const b23 = coins.find(c => c.slug === 'b23');

  const normalLines = [
    { asset_id: PFUSDC_ASSET_ID, code: 'PFUSDC', issuer: ISSUER, balance: 150_000_000, precision: 6 },
    { asset_id: PFUSDC_SOLANA_SERIES_ID, asset_family_id: PFUSDC_ASSET_ID, code: 'PFUSDC', issuer: ISSUER, balance: 250_000_000, precision: 6 },
    { asset_id: SOLANA_TESTNET.series, asset_family_id: PFUSDC_ASSET_ID, code: 'PFUSDC', issuer: ISSUER, balance: 100_000_000, precision: 6 },
    { asset_id: b24.asset_id, code: 'B24', issuer: ISSUER, balance: 10_000_000, precision: 6 },
    { asset_id: a666.asset_id, code: 'A666', issuer: ISSUER, balance: 5_000_000, precision: 6 },
    { asset_id: bmnrc.asset_id, code: 'BMNRC', issuer: ISSUER, balance: 2_000_000, precision: 6 },
    { asset_id: b23.asset_id, code: 'B23', issuer: ISSUER, balance: 99_000_000, precision: 6 },
  ];

  // Expected: PFUSDC 500 + B24 (10 * $1) + A666 (5 * $2) + BMNRC (2 * $3) = $526.00 (B23 retired excluded)
  const expectedTotal = 526_000_000n;
  const clean = portfolioTotal(normalLines, coins);
  assert.equal(clean.held.pfusdc, 500_000_000n);
  assert.equal(clean.held.pfusdcFamily, 150_000_000n);
  assert.equal(clean.held.pfusdcBridged, 350_000_000n);
  assert.equal(clean.held.others.length, 0);
  assert.equal(clean.total, expectedTotal);

  const foreignLines = [
    { asset_id: 'de'.repeat(48), code: 'PFUSDC', display_name: 'USDC on Post Fiat', issuer: FOREIGN_ISSUER, balance: 999_000_000_000, precision: 6 },
    { asset_id: 'ef'.repeat(48), code: 'B24', display_name: 'B24', issuer: FOREIGN_ISSUER, balance: 500_000_000_000, precision: 6 },
    { asset_id: 'fe'.repeat(48), code: 'BMNRC', display_name: 'BMNRC', issuer: FOREIGN_ISSUER, balance: 500_000_000_000, precision: 6 },
  ];

  const withForeign = portfolioTotal([...normalLines, ...foreignLines], coins);
  assert.equal(withForeign.held.pfusdc, clean.held.pfusdc);
  assert.equal(withForeign.held.nav, clean.held.nav);
  assert.equal(withForeign.total, clean.total);
  assert.equal(withForeign.held.others.length, 3);
  assert.ok(withForeign.held.others.every(item => item.unverified === true));
});

test('activity and archive history label verified ids and mark foreign issued payments unverified', () => {
  const coins = liveRegistry();
  const foreignId = 'de'.repeat(48);
  const b24 = coins.find(c => c.slug === 'b24');

  const labeled = labelActivity([
    { tx_id: 't1', transaction_kind: 'issued_payment', asset_id: foreignId, code: 'PFUSDC', unit: 'PFUSDC', amount: 10_000_000 },
    { tx_id: 't2', transaction_kind: 'issued_payment', asset_id: PFUSDC_ASSET_ID, amount: 5_000_000 },
    { tx_id: 't3', transaction_kind: 'issued_payment', asset_id: SOLANA_TESTNET.series, amount: 7_000_000 },
    { tx_id: 't4', transaction_kind: 'issued_payment', asset_id: b24.asset_id, amount: 3_000_000 },
  ], coins);

  assert.equal(labeled[0].unit, undefined);
  assert.equal(labeled[0].unverified_asset, true);
  assert.equal(labeled[0].asset_label, 'PFUSDC');
  assert.equal(labeled[0].asset_short_id, 'dedede…dede');
  assert.equal(labeled[1].unit, 'PFUSDC');
  assert.equal(labeled[2].unit, 'PFUSDC');
  assert.equal(labeled[3].unit, 'B24');

  const archive = {
    blocks: [{ header: { height: 12, batch_kind: 'transparent', batch_id: 'b1' }, receipt_ids: ['tx-foreign', 'tx-real'] }],
    archives: [{
      batch_kind: 'transparent',
      batch_id: 'b1',
      payload_json: JSON.stringify({
        batch_id: 'b1',
        asset_transactions: [
          { unsigned: { source: FOREIGN_ISSUER, from: FOREIGN_ISSUER, to: HOLDER, operation: 'issued_payment', asset_id: foreignId, code: 'PFUSDC', amount: 99_000_000 } },
          { unsigned: { source: ISSUER, from: ISSUER, to: HOLDER, operation: 'issued_payment', asset_id: PFUSDC_SOLANA_SERIES_ID, amount: 12_000_000 } },
        ],
      }),
    }],
    receipts: [
      { tx_id: 'tx-foreign', accepted: true, code: 'accepted' },
      { tx_id: 'tx-real', accepted: true, code: 'accepted' },
    ],
  };

  const history = projectHistory(archive, HOLDER, 50, {}, {}, coins);
  const foreignRow = history.rows.find(row => row.tx_id === 'tx-foreign');
  const realRow = history.rows.find(row => row.tx_id === 'tx-real');
  assert.equal(foreignRow.unit, undefined);
  assert.equal(foreignRow.unverified_asset, true);
  assert.equal(foreignRow.asset_label, 'PFUSDC');
  assert.equal(foreignRow.asset_short_id, 'dedede…dede');
  assert.equal(realRow.unit, 'PFUSDC');
  assert.equal(realRow.unverified_asset, undefined);
});

test('per-chain pinned pfUSDC ids cover family and all three testnet Solana series offline without asset_family_id', () => {
  assert.equal(PFUSDC_IDS_BY_CHAIN['postfiat-testnet-1'].family, TESTNET_FAMILY);
  assert.deepEqual(PFUSDC_IDS_BY_CHAIN['postfiat-testnet-1'].series, TESTNET_SERIES);
  assert.equal(pinnedPfusdcIds('postfiat-testnet-1').family, TESTNET_FAMILY);
  assert.deepEqual(pinnedPfusdcIds('postfiat-testnet-1').series, TESTNET_SERIES);

  // Chain isolation: WAN ids do not match on testnet-1, testnet-1 ids do not match on WAN.
  assert.equal(identifyAsset({ asset_id: WAN_FAMILY, code: 'PFUSDC' }, [], { chainId: 'postfiat-testnet-1' }).verified, false);
  assert.equal(identifyAsset({ asset_id: WAN_SERIES, code: 'PFUSDC' }, [], { chainId: 'postfiat-testnet-1' }).verified, false);
  assert.equal(identifyAsset({ asset_id: TESTNET_FAMILY, code: 'PFUSDC' }, [], { chainId: 'postfiat-wan-devnet-2' }).verified, false);
  assert.equal(identifyAsset({ asset_id: TESTNET_SERIES[0], code: 'PFUSDC' }, [], { chainId: 'postfiat-wan-devnet-2' }).verified, false);
  assert.equal(identifyAsset({ asset_id: WAN_FAMILY, code: 'PFUSDC' }, null, { chainId: 'postfiat-wan-devnet-2' }).kind, 'pfusdc');
  assert.equal(identifyAsset({ asset_id: WAN_SERIES, code: 'PFUSDC' }, null, { chainId: 'postfiat-wan-devnet-2' }).kind, 'pfusdc');

  const allTestnetIds = [TESTNET_FAMILY, ...TESTNET_SERIES];
  const lines = allTestnetIds.map((asset_id, idx) => ({
    asset_id,
    issuer: ISSUER,
    balance: (idx + 1) * 1_000_000,
    precision: 6,
    frozen: false,
  }));

  for (const id of allTestnetIds) {
    const identity = identifyAsset({ asset_id: id }, null);
    assert.equal(identity.verified, true, `expected ${id.slice(0, 8)} to verify offline without family field`);
    assert.equal(identity.kind, 'pfusdc');
    assert.equal(identity.symbol, 'PFUSDC');
  }

  // Portfolio total includes all real pfUSDC balances even when registry is offline (null).
  const summary = summarizePortfolio(lines, null);
  assert.equal(summary.held.pfusdc, 10_000_000n);
  assert.equal(summary.pfusdcValue, 10_000_000n);
  assert.equal(summary.total, 10_000_000n);
  assert.equal(summary.others.length, 0);

  // Sendable offline without asset_family_id; foreign PFUSDC excluded.
  const foreignLine = { asset_id: 'de'.repeat(48), code: 'PFUSDC', issuer: FOREIGN_ISSUER, balance: 99_000_000, frozen: false };
  const sendable = selectSendablePfusdcLines([...lines, foreignLine], null);
  assert.deepEqual(sendable.map(l => l.asset_id).sort(), [...allTestnetIds].sort());

  // Activity rows and archive history label all four ids as PFUSDC offline without asset_family_id.
  const labeled = labelActivity(allTestnetIds.map((asset_id, idx) => ({
    tx_id: `tx-${idx}`,
    transaction_kind: 'issued_payment',
    asset_id,
    amount: 500_000,
  })), null);
  assert.ok(labeled.every(row => row.unit === 'PFUSDC' && !row.unverified_asset && !row.asset_pending));

  const archive = {
    blocks: [{ header: { height: 20, batch_kind: 'transparent', batch_id: 'b2' }, receipt_ids: allTestnetIds.map((_, i) => `h-${i}`) }],
    archives: [{
      batch_kind: 'transparent',
      batch_id: 'b2',
      payload_json: JSON.stringify({
        batch_id: 'b2',
        asset_transactions: allTestnetIds.map(asset_id => ({
          unsigned: { source: ISSUER, from: ISSUER, to: HOLDER, operation: 'issued_payment', asset_id, amount: 250_000 },
        })),
      }),
    }],
    receipts: allTestnetIds.map((_, i) => ({ tx_id: `h-${i}`, accepted: true, code: 'accepted' })),
  };
  const history = projectHistory(archive, HOLDER, 50, {}, {}, null);
  assert.equal(history.rows.length, 4);
  assert.ok(history.rows.every(row => row.unit === 'PFUSDC' && !row.unverified_asset));
});

test('offline or slow registry never calls real NAVCoins Unverified coin, reuses last good registry, and never values unknown ids', async () => {
  const coins = liveRegistry();
  const b24 = coins.find(c => c.slug === 'b24');
  const bmnrc = coins.find(c => c.slug === 'bmnrc');
  const foreignId = 'de'.repeat(48);

  const lines = [
    { asset_id: TESTNET_SERIES[0], issuer: ISSUER, balance: 25_000_000, precision: 6 },
    { asset_id: b24.asset_id, code: 'B24', issuer: ISSUER, balance: 10_000_000, precision: 6 },
    { asset_id: bmnrc.asset_id, code: 'BMNRC', issuer: ISSUER, balance: 5_000_000, precision: 6 },
    { asset_id: foreignId, code: 'PFUSDC', issuer: FOREIGN_ISSUER, balance: 50_000_000_000, precision: 6 },
  ];

  // State 1: registry has not answered (null) -> PFUSDC stays in total; others show "Price not available right now", never "Unverified coin", never valued.
  const pending = summarizePortfolio(lines, null);
  assert.equal(pending.registryAnswered, false);
  assert.equal(pending.pfusdcValue, 25_000_000n);
  assert.equal(pending.total, 25_000_000n);
  assert.equal(pending.others.length, 3);
  assert.ok(pending.others.every(item => item.unverified === false && item.registryPending === true && item.statusLabel === 'Price not available right now'));
  assert.doesNotMatch(pending.othersSummary, /Unverified/i);

  // Unknown id alone while pending: never a dollar value.
  const foreignOnlyPending = summarizePortfolio([lines[3]], null);
  assert.equal(foreignOnlyPending.total, null);

  // State 2: last good registry is saved on success and reused when registry goes offline.
  const store = new Map();
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };
  clearLastGoodRegistry(storage);
  assert.equal(lastGoodRegistry(storage), null);

  const loaded = await loadRegistry(async () => Response.json({ coins }), { storage });
  assert.equal(loaded.length, coins.length);
  assert.equal(lastGoodRegistry(storage).length, coins.length);

  // Simulate page reload (in-memory cleared) while registry endpoint is offline -> storage cache still serves last good registry.
  clearLastGoodRegistry(null);
  const recovered = await loadRegistryWithFallback(async () => { throw new Error('offline'); }, { storage });
  assert.equal(recovered.length, coins.length);

  const withCached = summarizePortfolio(lines, recovered);
  assert.equal(withCached.registryAnswered, true);
  assert.equal(withCached.navHoldings.find(h => h.coin.slug === 'b24').balance, 10_000_000n);
  assert.equal(withCached.navHoldings.find(h => h.coin.slug === 'bmnrc').balance, 5_000_000n);
  assert.equal(withCached.others.length, 1);
  assert.equal(withCached.others[0].id, foreignId);
  assert.equal(withCached.others[0].unverified, true);
  assert.equal(withCached.others[0].statusLabel, 'Unverified coin');
  assert.equal(withCached.total, 25_000_000n + 10_000_000n + 15_000_000n);

  clearLastGoodRegistry(storage);
});

test('activity keeps server labels offline and clears stale unverified flags once asset id is known', async () => {
  const { ActivityRows } = await loadActivityModule();
  const coins = liveRegistry();
  const b24 = coins.find(c => c.slug === 'b24');
  const foreignId = 'de'.repeat(48);

  // Offline (config = null): server-provided B24 label is preserved, not stripped or marked unverified.
  const serverB24 = {
    tx_id: 'tx-srv-b24',
    transaction_kind: 'issued_payment',
    from: ISSUER,
    to: HOLDER,
    asset_id: b24.asset_id,
    amount: 3_000_000,
    unit: 'B24',
    accepted: true,
  };
  const offlineLabeled = labelActivity([serverB24], null);
  assert.equal(offlineLabeled[0].unit, 'B24');
  assert.equal(offlineLabeled[0].unverified_asset, undefined);
  const offlineText = flattenText(ActivityRows({ rows: offlineLabeled, address: HOLDER }));
  assert.match(offlineText, /B24/);
  assert.doesNotMatch(offlineText, /Unverified coin/);

  // Raw account_tx B24 row offline (no server unit): shows Price not available right now, NOT Unverified coin.
  const rawB24 = {
    tx_id: 'tx-raw-b24',
    transaction_kind: 'issued_payment',
    from: ISSUER,
    to: HOLDER,
    asset_id: b24.asset_id,
    code: 'B24',
    amount: 2_000_000,
    accepted: true,
  };
  const rawOffline = labelActivity([rawB24], null);
  assert.equal(rawOffline[0].unverified_asset, undefined);
  assert.equal(rawOffline[0].asset_pending, true);
  assert.equal(rawOffline[0].unit, undefined);
  const rawOfflineText = flattenText(ActivityRows({ rows: rawOffline, address: HOLDER }));
  assert.match(rawOfflineText, /Price not available right now/);
  assert.doesNotMatch(rawOfflineText, /Unverified coin/);

  // Stale unverified_asset flag disappears as soon as id is known (both NAVCoin via registry and pinned PFUSDC offline).
  const staleB24 = {
    ...serverB24,
    tx_id: 'tx-stale-b24',
    unit: undefined,
    unverified_asset: true,
    asset_label: 'B24',
    asset_short_id: 'fbaf50…09dc',
  };
  const staleSeries = {
    tx_id: 'tx-stale-pfusdc',
    transaction_kind: 'issued_payment',
    from: ISSUER,
    to: HOLDER,
    asset_id: TESTNET_SERIES[2],
    amount: 4_000_000,
    unverified_asset: true,
    asset_label: 'PFUSDC',
    asset_short_id: '51285f…af46',
    accepted: true,
  };
  const verifiedRows = labelActivity([staleB24, staleSeries], coins);
  for (const [row, expectedUnit] of [[verifiedRows[0], 'B24'], [verifiedRows[1], 'PFUSDC']]) {
    assert.equal(row.unit, expectedUnit);
    assert.equal(row.unverified_asset, undefined);
    assert.equal(row.asset_label, undefined);
    assert.equal(row.asset_short_id, undefined);
  }
  const verifiedText = flattenText(ActivityRows({ rows: verifiedRows, address: HOLDER }));
  assert.match(verifiedText, /B24/);
  assert.match(verifiedText, /PFUSDC/);
  assert.doesNotMatch(verifiedText, /Unverified coin/);

  // Once registry answers, a genuinely unknown id IS marked unverified and omits unit.
  const foreignRow = labelActivity([{
    tx_id: 'tx-foreign',
    transaction_kind: 'issued_payment',
    from: FOREIGN_ISSUER,
    to: HOLDER,
    asset_id: foreignId,
    code: 'PFUSDC',
    unit: 'PFUSDC',
    amount: 7_000_000,
    accepted: true,
  }], coins);
  assert.equal(foreignRow[0].unverified_asset, true);
  assert.equal(foreignRow[0].unit, undefined);
  const foreignText = flattenText(ActivityRows({ rows: foreignRow, address: HOLDER }));
  assert.match(foreignText, /Unverified coin/);
  assert.match(foreignText, /dedede…dede/);
  assert.doesNotMatch(foreignText, /7000000 PFUSDC/);
});

test('discoverRegistry exports only settlement sources accepted by asset_info family and precision checks', async () => {
  const navId = 'a'.repeat(96);
  const familyId = 'e'.repeat(96);
  const goodSource = '1'.repeat(96);
  const wrongFamily = '2'.repeat(96);
  const wrongPrecision = '3'.repeat(96);
  const missingSource = '4'.repeat(96);
  const wrongId = '5'.repeat(96);
  const metadata = [{ asset_id: navId, slug: 'testcoin', name: 'TestCoin', retired: false }];
  const route = {
    route_id: 'route-test',
    native_nav_asset_id: navId,
    settlement_asset_id: familyId,
    ethereum_chain_id: 1,
    handoff_controller: '0x' + '1'.repeat(40),
  };
  const packets = [{
    state: 'finalized',
    epoch: 1,
    reserve_packet_hash: 'f'.repeat(96),
    submitted_at_height: 100,
    nav_per_unit: 1_000_000,
    verified_net_assets: 1_000_000,
    circulating_supply: 1_000_000,
  }];

  const makeRpc = custodySources => async (method, params) => {
    if (method === 'status') return { block_tip_hash: 'tip', active_nav_profiles: [{ asset_id: navId }] };
    if (method === 'navcoin_bridge_routes') return { routes: [route] };
    if (method === 'asset_info') {
      if (params.asset_id === navId) return { asset: { asset_id: navId, code: 'TEST', issuer: ISSUER, precision: 6, outstanding_supply: 1_000_000 } };
      if (params.asset_id === goodSource) return { asset: { asset_id: goodSource, code: 'PFUSDC', issuer: ISSUER, precision: 6, asset_family_id: familyId } };
      if (params.asset_id === wrongFamily) return { asset: { asset_id: wrongFamily, code: 'PFUSDC', issuer: FOREIGN_ISSUER, precision: 6, asset_family_id: 'b'.repeat(96) } };
      if (params.asset_id === wrongPrecision) return { asset: { asset_id: wrongPrecision, code: 'PFUSDC', issuer: ISSUER, precision: 8, asset_family_id: familyId } };
      if (params.asset_id === missingSource) return { asset: null };
      if (params.asset_id === wrongId) return { asset: { asset_id: '9'.repeat(96), code: 'PFUSDC', issuer: ISSUER, precision: 6, asset_family_id: familyId } };
    }
    if (method === 'nav_reserve_proof_status') return { asset_id: navId, current_height: 110, active_profile: { profile_id: 'f'.repeat(96) }, packets };
    if (method === 'navcoin_bridge_supply_status') {
      return {
        ...route,
        live_value_enabled: true,
        paused: false,
        invariant_holds: true,
        pricing_nav_epoch: 1,
        pricing_reserve_packet_hash: 'f'.repeat(96),
        policy_valid_from_height: 100,
        policy_expires_at_height: 1000,
        max_nav_age_blocks: 1000,
        issue_multiplier_bps: 10050,
        redeem_multiplier_bps: 9995,
        source_settlement_custody: custodySources,
        settlement_reserve_atoms: 0,
      };
    }
    if (method === 'book_offers') return { ...params, offers: [] };
    throw new Error(`unexpected rpc ${method}`);
  };

  const [mixed] = await discoverRegistry(makeRpc([
    { asset_id: goodSource, enabled_for_issue: true },
    { asset_id: wrongFamily, enabled_for_issue: true },
    { asset_id: wrongPrecision, enabled_for_issue: true },
    { asset_id: missingSource, enabled_for_issue: true },
    { asset_id: wrongId, enabled_for_issue: true },
  ]), metadata);
  assert.deepEqual(mixed.pfusdc_source_asset_ids, [goodSource]);
  assert.equal(mixed.pfusdc_asset_id, familyId);
  assert.equal(identifyAsset({ asset_id: goodSource }, [mixed]).kind, 'pfusdc');
  for (const rejected of [wrongFamily, wrongPrecision, missingSource, wrongId]) {
    assert.equal(identifyAsset({ asset_id: rejected }, [mixed]).verified, false);
  }

  const [noneAccepted] = await discoverRegistry(makeRpc([
    { asset_id: wrongFamily, enabled_for_issue: true },
  ]), metadata);
  assert.deepEqual(noneAccepted.pfusdc_source_asset_ids, []);
  assert.equal(noneAccepted.market_quote_asset_id, null);
  assert.equal(noneAccepted.pfusdc_asset_id, null);
  assert.equal(identifyAsset({ asset_id: familyId }, [noneAccepted]).verified, false);
});
