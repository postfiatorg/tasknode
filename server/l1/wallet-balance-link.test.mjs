import assert from "node:assert/strict";
import test from "node:test";
import { appointedEverydayKey } from "../../shared/l1-everyday-key.js";
import { fetchOptionDL1UnifiedBalance } from "./terminal-balance.js";

const address = "pf" + "42".repeat(32);
const key = "12".repeat(2592);
const active = { epoch: 2, everyday_scheme: "ML-DSA-87", public_key_hex: key, superseded_at_height: null };
const account = {
  address, balance: 17998000, public_key_hex: key,
  root_authority: {
    epoch: 2, everyday_scheme: "ML-DSA-87",
    epochs: [{ ...active, epoch: 1, public_key_hex: "34".repeat(2592), superseded_at_height: 101 }, active],
  },
};

test("use only the matching current appointment for an Option D account", () => {
  assert.equal(appointedEverydayKey(account), key);
  assert.equal(appointedEverydayKey({ root_authority: { epoch: 2, everyday_public_key_hex: key } }), key);
  assert.equal(appointedEverydayKey({ ...account, public_key_hex: "56".repeat(2592) }), "");
  for (const epochs of [[], [active, active], [{ ...active, superseded_at_height: 999 }], [{ ...active, epoch: 1 }]]) {
    assert.equal(appointedEverydayKey({ ...account, root_authority: { ...account.root_authority, epochs } }), "");
  }
});

test("read the same public-key inventory as the browser and never publish partial totals", async () => {
  const rpc = async (method, params) => {
    if (method === "account") return account;
    assert.equal(method, "owned_objects");
    assert.equal(params.owner_public_key_hex, key);
    return { objects: [9999972, 1500000, 2000000].map(value => ({ value, asset: "PFT" })) };
  };
  const total = await fetchOptionDL1UnifiedBalance({ l1Address: address, rpc });
  assert.equal(total.balancePft, "31.497972");
  assert.equal(total.fastpayObjectCount, 3);
  for (const failed of ["account", "owned_objects"]) {
    const result = await fetchOptionDL1UnifiedBalance({
      l1Address: address, everydayPubkeyHex: key,
      rpc: async (method, params) => {
        if (method === failed) throw new Error("read timed out");
        return rpc(method, params);
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.balancePft, undefined);
  }
});
