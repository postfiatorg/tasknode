// Identify issued assets by id or chain-reported asset_family_id, never by ticker.
import test from 'node:test';
import assert from 'node:assert/strict';
import navcoinMetadata from '../../../../../server/l1/navcoin-metadata.json' with { type: 'json' };
import { PFUSDC_ASSET_ID, PFUSDC_SOLANA_SERIES_ID } from '../../../../../shared/l1-domain.js';
import { SOLANA_TESTNET } from '../../../../../shared/solana-testnet.js';
import { identifyAsset } from './asset-identity.js';
import { classifyLines } from '../portfolio.js';
import { heldNavValues } from '../gallery/model.js';
import { labelActivity } from '../activity-model.js';
import { projectHistory } from '../../../../../server/l1/history.js';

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

  for (const registry of [coins, null]) {
    const identity = identifyAsset(copied, registry);
    assert.equal(identity.verified, false);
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
    assert.equal(held.others[0].label, 'PFUSDC');
    assert.equal(held.others[0].shortId, 'dedede…dede');
  }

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
