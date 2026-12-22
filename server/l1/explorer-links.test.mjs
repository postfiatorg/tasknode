import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_L1_EXPLORER_URL as base,
  explorerBaseForNetworkMode,
  l1FastPayOrderExplorerUrl,
  runtimeL1ExplorerBase,
  transactionExplorerHref,
  walletExplorerHref,
} from "../../src/pftl-explorer.js";
import { decorateTerminalReward } from "./terminal-l1-parity.js";

const order = "ab".repeat(48);
const address = "pf" + "cd".repeat(32);
const active = { isL1: true };
const networkMode = "l1_testnet_1";

test("browser, runtime and terminal agree on order, account and consensus links", () => {
  for (const env of [{}, { L1_EXPLORER_URL: base + "/" }, { VITE_L1_EXPLORER_URL: base + "/#/" }]) {
    const l1ExplorerUrl = runtimeL1ExplorerBase(env);
    const browser = explorerBaseForNetworkMode({ networkMode, l1ExplorerUrl });
    const href = transactionExplorerHref(order.toUpperCase(), browser);
    assert.equal(href, `${base}/#/fastpay/${order}`);
    assert.equal(walletExplorerHref(address.toUpperCase(), browser), `${base}/#/account/${address}`);
    assert.equal(walletExplorerHref("invalid", browser), "");
    assert.equal(decorateTerminalReward({ metadata: { order_hash: order } }, { active, env }).explorerUrl, href);
    assert.equal(decorateTerminalReward({ txHash: order }, { active, env }).explorerUrl, href);
    const consensus = { txHash: order, metadata: { payment_lane: "consensus_pft" } };
    assert.equal(decorateTerminalReward(consensus, { active, env }).explorerUrl, `${base}/#/tx/${order}`);
  }
  assert.equal(l1FastPayOrderExplorerUrl("0".repeat(64)), "");
  assert.equal(transactionExplorerHref("g".repeat(96), "", { networkMode }), "");
});

test("legacy links retain case, encoding and template substitution even for long hashes", () => {
  const hash = order.toUpperCase();
  const env = { PFTL_EXPLORER_URL: "/archive/" };
  const expected = `/archive/transactions/${hash}`;
  assert.equal(transactionExplorerHref(hash, env.PFTL_EXPLORER_URL), expected);
  assert.equal(decorateTerminalReward({ txHash: hash }, { env }).explorerUrl, expected);
  assert.equal(transactionExplorerHref("ABC/xyz", "/old/{txHash}"), "/old/ABC%2Fxyz");
  assert.equal(walletExplorerHref("rCase", "/archive/"), "/archive/accounts/rCase");
  assert.equal(walletExplorerHref("rCase", "/old/{address}"), "/old/rCase");
});
