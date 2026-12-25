import test from 'node:test';
import assert from 'node:assert/strict';
import { config, address, fixture } from './fixtures.js';
import { creationQuote, defaultBuyMode, createPlan, primaryPreflight, subscriberQuote, subscriberRedeem, verifyPrimary } from './model.js';
import { snapshot } from '../market/model.js';
import { NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD, divideRounded, effectiveVaultSafetyActivationHeight, redeemBaseAtoms, redeemBaseRounding, redeemMinimumRounding, vaultSafetyActivationHeight } from '../redeem/rounding.js';

test('creation rounds NAV principal and fee upward, respects exact bounds and source', () => {
  const { state } = fixture(); assert.deepEqual(creationQuote(config, state, '1'), { amount: 1000000, gross: 1000000, due: 1005000, fee: 5000, feeBps: 50, expiry: 110 });
  state.nav.nav_per_unit = 1000001; const q = creationQuote(config, state, '1.000001'); assert.equal(q.gross, 1000003); assert.equal(q.due, 1005004);
  assert.throws(() => creationQuote(config, state, '0.1'), /bounds/); state.proof.current_height = 1002; assert.throws(() => creationQuote(config, state, '1'), /stale/);
  state.proof.current_height = 10; state.pool.source_settlement_custody[0].enabled_for_issue = false; assert.throws(() => creationQuote(config, state, '1'), /not enabled/);
});
test('default switches only beyond a complete book; explicit choice remains UI-owned', () => {
  assert.equal(defaultBuyMode(1000001n, 1000000n, true), 'create'); assert.equal(defaultBuyMode(1000000n, 1000000n, true), 'book'); assert.equal(defaultBuyMode(1n, 0n, true), 'create'); assert.equal(defaultBuyMode(2n, 1n, true, true), 'book'); assert.equal(defaultBuyMode(2n, 1n, false), 'book');
});
test('reservation, subscription, release and cash-in have exact source-aware deltas', async () => {
  const { client, state } = fixture(), plan = await createPlan(client, config, '1');
  assert.equal(plan.steps[0].intent.operation.settlement_source_asset_id, config.market_quote_asset_id);
  assert.equal(plan.steps[1].intent.operation.settlement_asset_id, config.pfusdc_asset_id);
  assert.equal(plan.steps.some(s => s.intent.operation.operation.includes('export_debit')), false);
  for (const step of plan.steps) { const before = await snapshot(client, config); primaryPreflight(config, plan, step, before, before); const result = await client.submit(step.intent); const after = await snapshot(client, config); await verifyPrimary(client, config, plan, step, before, after, result.receipt, result.txId);
    const bad = structuredClone(after); bad.supply++; await assert.rejects(verifyPrimary(client, config, plan, step, before, bad, result.receipt, result.txId), /do not match/);
  }
  assert.equal(state.pool.export_entitlement_count, 0);
  const before = await snapshot(client, config), redemption = subscriberRedeem(config, before, '1', address);
  assert.equal(redemption.quote.holder, 999500); const result = await client.submit(redemption.intent);
  await verifyPrimary(client, config, { quote: redemption.quote }, { kind: 'redeem', intent: redemption.intent }, before, await snapshot(client, config), result.receipt, result.txId);
  assert.equal(state.balances.assets.lines[1].balance, 9994500); assert.equal(state.pool.non_nav_spread_atoms, 5500); assert.equal(state.pool.settlement_reserve_atoms, 20000000);
});
test('book holdings and mismatched reserve cannot cash in; changed policy fails before signing', async () => {
  const { state, client } = fixture(); state.balances.assets.lines[0].balance = 1000000;
  assert.throws(() => subscriberQuote(config, state, '1', address), /Only your tracked/);
  state.pool.native_spendable_balances = [{ wallet: address, amount_atoms: 1000000 }]; assert.throws(() => subscriberQuote(config, state, '1', address), /matching PFUSDC/);
  const plan = await createPlan(client, config, '1'); state.pool.policy_epoch++;
  assert.throws(() => primaryPreflight(config, plan, plan.steps[0], state, state), /changed/);
});
test('accepted execution without confirmation never verifies', async () => {
  const { client } = fixture(), plan = await createPlan(client, config, '1'), step = plan.steps[0], before = await snapshot(client, config), result = await client.submit(step.intent), after = await snapshot(client, config);
  client.call = async () => ({ tx_id: result.txId, receipt: result.receipt, confirmed: false });
  await assert.rejects(verifyPrimary(client, config, plan, step, before, after, result.receipt, result.txId), /not accepted and confirmed/);
});
test('insufficient receiving limit offers only setup; funded creation cannot run early', async () => {
  const { client, state } = fixture(); state.balances.assets.lines[1].balance = 999999; state.balances.assets.lines[1].limit = 1000000;
  const setup = await createPlan(client, config, '1'); assert.equal(setup.fundingOnly, true); assert.equal(setup.steps.length, 1); assert.equal(setup.steps[0].intent.operation.limit, 1005000);
  await client.submit(setup.steps[0].intent); await assert.rejects(createPlan(client, config, '1'), /Not enough market PFUSDC/);
});
test('rounding helpers follow navcoin_vault_safety_v1_activation_height semantics', () => {
  assert.equal(NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD, 'navcoin_vault_safety_v1_activation_height');
  for (const pool of [undefined, null, {}, { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: null }, { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 0 }, { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: '0' }, { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 0n }]) {
    assert.equal(vaultSafetyActivationHeight(pool), null);
    assert.equal(redeemBaseRounding(pool, 1000n), 'ceil');
    assert.equal(redeemMinimumRounding(pool), 'ceil');
  }
  const scheduled = { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 12 };
  assert.equal(vaultSafetyActivationHeight(scheduled), 12n);
  assert.equal(redeemBaseRounding(scheduled, 11n), 'ceil');
  assert.equal(redeemBaseRounding(scheduled, 12n), 'floor');
  assert.equal(redeemBaseRounding(scheduled, null), 'ceil');
  assert.equal(redeemMinimumRounding(scheduled), 'floor');
  assert.equal(divideRounded(0n, 1000000n, 'ceil'), 0n);
  assert.equal(divideRounded(0n, 1000000n, 'floor'), 0n);
  assert.equal(divideRounded(1000002000001n, 1000000n, 'ceil'), 1000003n);
  assert.equal(divideRounded(1000002000001n, 1000000n, 'floor'), 1000002n);
  assert.equal(redeemBaseAtoms(1000001n, 1000001n, 1000000n, 'ceil'), 1000003n);
  assert.equal(redeemBaseAtoms(1000001n, 1000001n, 1000000n, 'floor'), 1000002n);
  assert.throws(() => divideRounded(10n, 0n, 'floor'), /zero/);
  assert.throws(() => divideRounded(10n, 2n, 'nearest'), /Unsupported rounding/);
  for (const invalid of [-1, '-1', 12.5, Number.MAX_SAFE_INTEGER + 1, '']) {
    assert.throws(() => vaultSafetyActivationHeight({ [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: invalid }));
  }
  assert.equal(effectiveVaultSafetyActivationHeight(null, undefined, {}), null);
  assert.equal(effectiveVaultSafetyActivationHeight({ [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 20 }, {}), 20n);
  assert.equal(effectiveVaultSafetyActivationHeight({}, { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 20 }), 20n);
  assert.equal(effectiveVaultSafetyActivationHeight({ [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 15 }, { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 20 }), 15n);
  assert.equal(effectiveVaultSafetyActivationHeight({ [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 20 }, { [NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD]: 15 }), 15n);
});
test('subscriber redeem follows vault safety activation height while creation stays ceil', async () => {
  const setupTracked = (activationHeight, height = 10) => {
    const f = fixture();
    f.state.nav.nav_per_unit = 1000001;
    f.state.proof.current_height = height;
    f.state.balances.assets.lines[0].balance = 2000002;
    f.state.pool.native_spendable_balances = [{ wallet: address, amount_atoms: 2000002 }];
    f.state.pool.source_settlement_custody[0].principal_atoms = 10000000;
    if (activationHeight !== undefined) f.state.pool[NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD] = activationHeight;
    return f;
  };
  // (a) Unset / null / 0 activation (older nodes): ceil quote and ceil min.
  for (const activation of [undefined, null, 0]) {
    const { state } = setupTracked(activation, 10);
    const { quote, intent } = subscriberRedeem(config, state, '1.000001', address);
    assert.equal(quote.baseRounding, 'ceil');
    assert.equal(quote.gross, 1000003);
    assert.equal(quote.holder, 999502);
    assert.equal(quote.minHolder, 999502);
    assert.equal(intent.operation.min_settlement_value_atoms, 999502);
  }
  // (b) Scheduled H before activation (current_height + 1 < H): ceil quote and floor min.
  {
    const { state } = setupTracked(15, 10);
    const { quote, intent } = subscriberRedeem(config, state, '1.000001', address);
    assert.equal(quote.baseRounding, 'ceil');
    assert.equal(quote.gross, 1000003);
    assert.equal(quote.holder, 999502);
    assert.equal(quote.minHolder, 999501);
    assert.equal(intent.operation.min_settlement_value_atoms, 999501);
  }
  // (c) Boundary-crossing tx quoted before H (height 10, H=12) and executed at H (block 12).
  {
    const { client, state } = setupTracked(12, 10);
    const before = await snapshot(client, config);
    const { quote, intent } = subscriberRedeem(config, before, '1.000001', address);
    assert.equal(quote.baseRounding, 'ceil');
    assert.equal(quote.holder, 999502);
    assert.equal(quote.minHolder, 999501);
    assert.equal(intent.operation.min_settlement_value_atoms, 999501);
    // Advance one block so submission executes in block 12 === H.
    state.proof.current_height = 11;
    const result = await client.submit(intent);
    assert.equal(result.receipt.block_height, 12);
    const after = await snapshot(client, config);
    const verified = await verifyPrimary(client, config, { quote }, { kind: 'redeem', intent }, before, after, result.receipt, result.txId);
    assert.equal(verified.deltas.PFUSDC, '999501');
    assert.equal(verified.feeRetained, '501');
  }
  // Pre-activation execution (block 11 < H=12) still verifies as ceil even if snapshot reads block 12
  // and receipt omits block_height (relying solely on committed.block.header.height from tx RPC).
  {
    const { client, state } = setupTracked(12, 10);
    const before = await snapshot(client, config);
    const { quote, intent } = subscriberRedeem(config, before, '1.000001', address);
    const result = await client.submit(intent);
    assert.equal(result.receipt.block_height, 11);
    const receiptWithoutHeight = { tx_id: result.txId, accepted: true, code: 'accepted' };
    const baseCall = client.call;
    client.call = async (method, params) => {
      const res = await baseCall(method, params);
      if (method === 'tx') return { ...res, receipt: receiptWithoutHeight };
      return res;
    };
    state.proof.current_height = 12;
    const after = await snapshot(client, config);
    const verified = await verifyPrimary(client, config, { quote }, { kind: 'redeem', intent }, before, after, receiptWithoutHeight, result.txId);
    assert.equal(verified.deltas.PFUSDC, '999502');
    await assert.rejects(verifyPrimary(client, config, { quote }, { kind: 'redeem', intent }, before, after, { ...receiptWithoutHeight, block_height: 12 }, result.txId), /heights disagree/);
    client.call = async (method, params) => {
      const response = await baseCall(method, params);
      return method === 'tx' ? { ...response, receipt: receiptWithoutHeight, block: {} } : response;
    };
    await assert.rejects(verifyPrimary(client, config, { quote }, { kind: 'redeem', intent }, before, after, receiptWithoutHeight, result.txId), /block height is unavailable/);
  }
  // Effective activation across before.pool and after.pool: unset in before, set in after (and vice versa).
  {
    const { client, state } = setupTracked(undefined, 10);
    const before = await snapshot(client, config);
    const { quote, intent } = subscriberRedeem(config, before, '1.000001', address);
    intent.operation.min_settlement_value_atoms = 999501;
    state.pool[NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD] = 12;
    state.proof.current_height = 11;
    const result = await client.submit(intent);
    const after = await snapshot(client, config);
    const verified = await verifyPrimary(client, config, { quote }, { kind: 'redeem', intent }, before, after, result.receipt, result.txId);
    assert.equal(verified.deltas.PFUSDC, '999501');
    const afterOmittingH = structuredClone(after);
    delete afterOmittingH.pool[NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD];
    const beforeWithH = structuredClone(before);
    beforeWithH.pool[NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD] = 12;
    const verifiedMixedNode = await verifyPrimary(client, config, { quote }, { kind: 'redeem', intent }, beforeWithH, afterOmittingH, result.receipt, result.txId);
    assert.equal(verifiedMixedNode.deltas.PFUSDC, '999501');
  }
  // Dust redemption where ceil holder === 1n and floor minHolder === 0n must reject when H is scheduled.
  {
    const { state } = setupTracked(15, 10);
    state.pool.min_order_atoms = 1;
    assert.throws(() => subscriberQuote(config, state, '0.000001', address), /too small to settle/);
    assert.throws(() => subscriberRedeem(config, state, '0.000001', address), /too small to settle/);
    delete state.pool[NAVCOIN_VAULT_SAFETY_ACTIVATION_FIELD];
    const dustBeforeSchedule = subscriberQuote(config, state, '0.000001', address);
    assert.equal(dustBeforeSchedule.holder, 1);
    assert.equal(dustBeforeSchedule.minHolder, 1);
  }
  // (d) Active H (current_height + 1 >= H): floor quote and floor min.
  {
    const { client, state } = setupTracked(12, 11);
    const before = await snapshot(client, config);
    const { quote, intent } = subscriberRedeem(config, before, '1.000001', address);
    assert.equal(quote.baseRounding, 'floor');
    assert.equal(quote.gross, 1000002);
    assert.equal(quote.holder, 999501);
    assert.equal(quote.minHolder, 999501);
    assert.equal(intent.operation.min_settlement_value_atoms, 999501);
    const result = await client.submit(intent);
    const after = await snapshot(client, config);
    const verified = await verifyPrimary(client, config, { quote }, { kind: 'redeem', intent }, before, after, result.receipt, result.txId);
    assert.equal(verified.deltas.PFUSDC, '999501');
    // (e) Creation stays ceil after activation H.
    state.proof.current_height = 20;
    const created = creationQuote(config, state, '1.000001');
    assert.equal(created.gross, 1000003);
    assert.equal(created.due, 1005004);
  }
});
