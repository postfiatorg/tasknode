import "../../../../styles-theme.css";
import "../../../../app/l1-interface.css";
import { createRoot } from 'react-dom/client';
import WalletHome from '../WalletHome.jsx';
import Activity from '../Activity.jsx';
import { PFUSDC_ASSET_ID } from '../lib/utils.js';
import { SOLANA_TESTNET } from '../../../../../shared/solana-testnet.js';
import SolanaDeposit from './SolanaDeposit.jsx';
import Withdraw from './Withdraw.jsx';
import { burn, ready, recipient } from './withdraw-fixtures.mjs';
const rows = [], credit = 'cd'.repeat(48);
const client = {
  unlocked: true,
  async subscribe() { return () => {}; },
  address: 'pf' + '1'.repeat(64), chainId: 'postfiat-testnet-1', accountId: 'fixture-account',
  async getBalances() {
    const balance = [0, 30000, 10000][rows.length];
    return { pft: { sequence: 1 }, assets: { lines: [{ asset_id: PFUSDC_ASSET_ID, balance }] } };
  },
  async call(method, params) {
    if (method === 'account_tx') return { ok: true, result: { genesis_hash: SOLANA_TESTNET.genesis, rows: [...rows] } };
    if (method === 'receipts' && params.tx_id === credit) {
      rows.push({ transaction_kind: 'solana_deposit', tx_role: 'bridge_credit', to: this.address, amount: 30000, tx_id: credit, accepted: true, block_height: 100 });
      return { ok: true, result: [{ tx_id: credit, code: 'accepted', accepted: true }] };
    }
    if (method === 'vault_bridge_status' && params.asset_id === PFUSDC_ASSET_ID) {
      const settled = window.settled;
      return { ok: true, result: { ...params, redemptions: [{ ...params, owner: this.address, burn_tx_id: burn,
        amount_atoms: 20000, settled_atoms: settled ? 20000 : 0, state: settled ? 'settled' : 'pending' }] } };
    }
    if (method !== 'account_assets' || params.account !== this.address || params.asset_id !== ready.series_asset_id) throw Error('Unexpected RPC');
    return { ok: true, result: { assets: [{ asset_id: ready.asset_id, balance: '99000000' },
      { asset_id: ready.series_asset_id, asset_family_id: ready.asset_id, source_series_id: '7'.repeat(96),
        source_bucket_id: ready.bucket_id, issuer: ready.issuer, balance: '20000' }] } };
  },
  async quote(intent) { window.quoted = intent; return { minimum_fee: 1 }; },
  async sign(intent) {
    if (intent !== window.quoted) throw Error('Unexpected signing request');
    localStorage.setItem('test-signatures', String(Number(localStorage.getItem('test-signatures')) + 1));
    return { fixture: true };
  },
  async submit(signed) { if (!signed.fixture) throw Error('Unexpected submission'); return { txId: burn }; },
};
window.phantom = { solana: { publicKey: recipient, request() { throw Error('Unexpected Phantom signature'); } } };
createRoot(document.getElementById('root')).render(<Withdraw client={client} />);

// Model already open wallet views. Resume a synthetic deposit at its final receipt.
window.openWalletViews = () => {
  const panel = document.createElement('div');
  panel.hidden = true; document.body.append(panel);
  const root = createRoot(panel);
  const render = deposit => root.render(<>
    <WalletHome client={client} gallery={{ coins: [] }} /><Activity client={client} />
    {deposit && <SolanaDeposit client={client} />}
  </>);
  render(false);
  window.finishDeposit = () => {
    const record = { vault_program_id: SOLANA_TESTNET.program, pftl_recipient: client.address, owner: recipient, nonce: 'ab'.repeat(32),
      amount_atoms: '30000', started: Date.now(), signature: '2'.repeat(87), jobId: '0x' + 'dd'.repeat(32) };
    localStorage.setItem(`tn:l1:solana-vault:v1:${client.accountId}:${client.address}`, JSON.stringify(record));
    const fetch = window.fetch;
    window.fetch = (url, options) => String(url).endsWith('/solana/jobs/' + record.jobId)
      ? Response.json({ ok: true, status: 'accepted', job_id: record.jobId, signature: record.signature, receipts: [record],
        receipt_code: 'ACCEPTED', receipt_id: 'ab'.repeat(48), ledger_tx_id: credit })
      : fetch(url, options);
    render(true);
  };
  window.finishBurn = () => { rows.push({ transaction_kind: 'vault_bridge_burn_to_redeem', tx_role: 'solana_withdrawal',
    from: client.address, amount: 20000, tx_id: burn, accepted: true, block_height: 101 }); };
};
