import test from "node:test";
import assert from "node:assert/strict";
import { readExperimentalChain, writeExperimentalChain } from "./experimental-chain-store.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    size: () => map.size,
  };
}

test("the new chain is off by default", () => {
  assert.equal(readExperimentalChain("acct_a", memoryStorage()), false);
});

test("turning it on is remembered for that account only", () => {
  const s = memoryStorage();
  writeExperimentalChain("acct_a", true, s);
  assert.equal(readExperimentalChain("acct_a", s), true);
  assert.equal(readExperimentalChain("acct_b", s), false);
  assert.equal(readExperimentalChain("", s), false);
});

test("turning it off removes the saved choice", () => {
  const s = memoryStorage();
  writeExperimentalChain("acct_a", true, s);
  writeExperimentalChain("acct_a", false, s);
  assert.equal(readExperimentalChain("acct_a", s), false);
  assert.equal(s.size(), 0);
});

test("storage errors fall back to off and never throw", () => {
  const broken = {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("denied"); },
    removeItem: () => { throw new Error("denied"); },
  };
  assert.doesNotThrow(() => writeExperimentalChain("acct_a", true, broken));
  assert.equal(readExperimentalChain("acct_a", broken), false);
  assert.equal(readExperimentalChain("acct_a", undefined), false);
});
