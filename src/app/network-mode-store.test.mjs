import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_L1_CHAIN_ID,
  LEGACY_CHAIN_ID,
  NETWORK_MODES,
  applyOptimisticNetworkMode,
  fetchAccountNetworkMode,
  normalizeNetworkModeState,
  saveAccountNetworkMode,
} from "./network-mode-store.js";
import {
  explorerBaseForNetworkMode,
  transactionExplorerHref,
} from "../pftl-explorer.js";

test("network mode defaults to legacy and hydrates server bootstrap accurately", () => {
  const defaultState = normalizeNetworkModeState(null, { available: true });
  assert.equal(defaultState.available, true);
  assert.equal(defaultState.mode, NETWORK_MODES.LEGACY);
  assert.equal(defaultState.isL1, false);
  assert.equal(defaultState.chainId, LEGACY_CHAIN_ID);
  assert.equal(defaultState.l1WalletLinked, false);

  const l1State = normalizeNetworkModeState(
    {
      available: true,
      forcedL1Only: false,
      mode: "l1_testnet_1",
      chainId: DEFAULT_L1_CHAIN_ID,
      l1ChainId: DEFAULT_L1_CHAIN_ID,
      l1WalletLinked: true,
      l1Address: `pf${"a".repeat(64)}`,
    },
    { available: true }
  );
  assert.equal(l1State.mode, NETWORK_MODES.L1_TESTNET_1);
  assert.equal(l1State.isL1, true);
  assert.equal(l1State.chainId, DEFAULT_L1_CHAIN_ID);
  assert.equal(l1State.l1WalletLinked, true);
  assert.equal(l1State.l1Address, `pf${"a".repeat(64)}`);

  const forced = normalizeNetworkModeState(
    { forcedL1Only: true, mode: "legacy" },
    { available: false }
  );
  assert.equal(forced.available, true);
  assert.equal(forced.forcedL1Only, true);
  assert.equal(forced.isL1, true);
  assert.equal(forced.mode, NETWORK_MODES.L1_TESTNET_1);

  const unavailable = normalizeNetworkModeState({ mode: "l1_testnet_1" }, { available: false });
  assert.equal(unavailable.isL1, false);
  assert.equal(unavailable.mode, NETWORK_MODES.LEGACY);
});

test("optimistic toggle updates mode immediately and PUT persists to /api/account/network-mode", async () => {
  const initial = normalizeNetworkModeState({ mode: "legacy", available: true }, { available: true });
  const optimistic = applyOptimisticNetworkMode(initial, NETWORK_MODES.L1_TESTNET_1);
  assert.equal(optimistic.mode, NETWORK_MODES.L1_TESTNET_1);
  assert.equal(optimistic.isL1, true);
  assert.equal(optimistic.chainId, DEFAULT_L1_CHAIN_ID);

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (init.method === "GET") {
      return {
        ok: true,
        json: async () => ({ ok: true, available: true, mode: "l1_testnet_1", chainId: DEFAULT_L1_CHAIN_ID }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        ok: true,
        available: true,
        mode: JSON.parse(init.body).mode,
        chainId: DEFAULT_L1_CHAIN_ID,
      }),
    };
  };

  const fetched = await fetchAccountNetworkMode(mockFetch);
  assert.equal(fetched.mode, "l1_testnet_1");
  const saved = await saveAccountNetworkMode(NETWORK_MODES.L1_TESTNET_1, mockFetch);
  assert.equal(saved.mode, "l1_testnet_1");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "/api/account/network-mode");
  assert.equal(calls[1].init.method, "PUT");
  assert.equal(calls[1].init.body, JSON.stringify({ mode: "l1_testnet_1" }));

  // Error response throws cleanly so UI rolls back optimistic state
  await assert.rejects(
    () => saveAccountNetworkMode(NETWORK_MODES.L1_TESTNET_1, async () => ({
      ok: false,
      json: async () => ({ ok: false, error: "l1_network_mode_unavailable", message: "L1 disabled" }),
    })),
    /L1 disabled/
  );
});

test("explorer routing switches cleanly between postfiatd and postfiat-testnet-1 by network mode", () => {
  const legacyBase = explorerBaseForNetworkMode({
    networkMode: "legacy",
    pftlExplorerUrl: "https://explorer.testnet.postfiat.org",
    l1ExplorerUrl: "https://explorer.postfiat.org",
  });
  assert.equal(legacyBase, "https://explorer.testnet.postfiat.org");
  assert.equal(
    transactionExplorerHref("ABCDEF123456", legacyBase),
    "https://explorer.testnet.postfiat.org/transactions/ABCDEF123456"
  );

  const l1Base = explorerBaseForNetworkMode({
    networkMode: "l1_testnet_1",
    pftlExplorerUrl: "https://explorer.testnet.postfiat.org",
    l1ExplorerUrl: "https://explorer.postfiat.org",
    chainId: "postfiat-testnet-1",
  });
  assert.equal(l1Base, "https://explorer.postfiat.org/l1/postfiat-testnet-1");

  const tx64 = "a".repeat(64);
  const fastpay96 = "b".repeat(96);
  assert.equal(
    transactionExplorerHref(tx64, l1Base),
    `https://explorer.postfiat.org/l1/postfiat-testnet-1/tx/${tx64}`
  );
  assert.equal(
    transactionExplorerHref(fastpay96, l1Base),
    `https://explorer.postfiat.org/l1/postfiat-testnet-1/fastpay/orders/${fastpay96}`
  );
  assert.equal(transactionExplorerHref("offchain:req_1", l1Base), "");
});
