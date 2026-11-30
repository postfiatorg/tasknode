// "Move all": the first portrait goes all the way before any other is burned, and burning stops as
// soon as a burned portrait cannot be created for a reason that will not clear by itself.
import test from "node:test";
import assert from "node:assert/strict";
import { NftMintStuckError, runNftMigrationBatch, signAndBurnNft } from "./nft-migration.js";

const nfts = ["a", "b", "c", "d"].map((id) => ({ id, title: id }));
const noSleep = async () => {};

function recorder() {
  const events = [];
  const rows = new Map();
  const onRow = (index, patch) => rows.set(index, { ...(rows.get(index) || {}), ...patch });
  return { events, rows, onRow };
}

test("The first portrait is confirmed on the new chain before the second is burned", async () => {
  const { events, rows, onRow } = recorder();
  const statuses = new Map();
  const result = await runNftMigrationBatch({
    nfts: nfts.slice(0, 3),
    onRow,
    sleep: noSleep,
    signAndBurn: async ({ nft }) => {
      events.push(`burn:${nft.id}`);
      statuses.set(nft.id, "minting");
      return { phase: "minting", migration: { burned: true } };
    },
    waitForMint: async ({ nft, stopOnStuck }) => {
      events.push(`confirmed:${nft.id}:${stopOnStuck}`);
      statuses.set(nft.id, "minted");
      return { targetNftId: nft.id };
    },
    request: async ({ nftId }) => {
      // the later ones finish on the chain while the rest are signed
      statuses.set(nftId, "minted");
      return { ok: true, body: { ok: true, phase: "minted", migration: { targetNftId: nftId } } };
    },
  });
  assert.deepEqual(events.slice(0, 3), ["burn:a", "confirmed:a:true", "burn:b"]);
  assert.equal(result.halted, "");
  assert.deepEqual([0, 1, 2].map((i) => rows.get(i).state), ["done", "done", "done"]);
});

test("A first portrait that cannot be created stops the batch: nothing else is burned", async () => {
  const { events, rows, onRow } = recorder();
  const stuck = { burned: true, errorReason: "missing_owner", errorTransient: false, errorMessage: "Your new-chain account does not exist yet." };
  const result = await runNftMigrationBatch({
    nfts,
    onRow,
    sleep: noSleep,
    signAndBurn: async ({ nft }) => {
      events.push(`burn:${nft.id}`);
      return { phase: "minting", migration: { burned: true } };
    },
    waitForMint: async () => {
      throw new NftMintStuckError(stuck);
    },
    request: async () => assert.fail("no status call is needed"),
  });
  assert.deepEqual(events, ["burn:a"]);
  assert.match(result.halted, /does not exist yet/);
  assert.equal(rows.get(0).state, "running", "the burned one keeps going on the relay");
  assert.deepEqual([1, 2, 3].map((i) => rows.get(i).state), ["stopped", "stopped", "stopped"]);
  assert.match(rows.get(1).error, /^Not started/);
});

test("After the first, a mint stuck for a lasting reason stops further burns; a busy chain does not", async () => {
  const { events, rows, onRow } = recorder();
  const answers = {
    b: { phase: "minting", migration: { burned: true, errorReason: "storage_writer_busy", errorTransient: true, errorMessage: "busy" } },
    c: { phase: "minting", migration: { burned: true, errorReason: "funding_wallet_low", errorTransient: false, errorMessage: "Your new-chain account must be created first." } },
  };
  const result = await runNftMigrationBatch({
    nfts,
    onRow,
    sleep: noSleep,
    signAndBurn: async ({ nft }) => {
      events.push(`burn:${nft.id}`);
      return { phase: "minting", migration: { burned: true } };
    },
    waitForMint: async ({ nft }) => ({ targetNftId: nft.id }),
    request: async ({ nftId }) => ({ ok: true, body: { ok: true, ...answers[nftId] } }),
  });
  assert.deepEqual(events, ["burn:a", "burn:b", "burn:c"], "d is never burned");
  assert.match(result.halted, /must be created first/);
  assert.equal(rows.get(3).state, "stopped");
  assert.match(rows.get(2).error, /must be created first/);
});

test("A refusal before the burn (the account cannot be created) stops the rest", async () => {
  const { events, rows, onRow } = recorder();
  await runNftMigrationBatch({
    nfts,
    onRow,
    sleep: noSleep,
    signAndBurn: async ({ nft }) => {
      events.push(`try:${nft.id}`);
      if (nft.id === "b") throw Object.assign(new Error("Moving is paused. Nothing was destroyed."), { refused: true });
      return { phase: "minted", migration: {} };
    },
    waitForMint: async () => assert.fail("a minted first portrait needs no wait"),
    request: async () => assert.fail("nothing is being created"),
  });
  assert.deepEqual(events, ["try:a", "try:b"]);
  assert.deepEqual([0, 1, 2, 3].map((i) => rows.get(i).state), ["done", "failed", "stopped", "stopped"]);
});

test("Signing waits while the new-chain account is being created, and gives up without destroying anything", async () => {
  const mnemonic = "abandon ".repeat(11) + "about";
  const progress = [];
  const calls = [];
  let pending = 2;
  const request = async (payload) => {
    calls.push(payload.phase);
    if (payload.phase === "start") {
      if (pending > 0) {
        pending -= 1;
        return { ok: true, body: { ok: true, phase: "account_pending", message: "We are creating your new-chain account first. Nothing has been destroyed." } };
      }
      return { ok: true, body: { ok: true, phase: "claim_pending", claimPreimageHex: "00".repeat(32) } };
    }
    return { ok: true, body: { ok: true, phase: "minting", migration: { burned: true } } };
  };
  const step = await signAndBurnNft({
    nft: { id: "a" }, mnemonic, linkedWalletAddress: "r1", request, sleep: noSleep,
    onProgress: (key, record, note) => progress.push([key, note || ""]),
  });
  assert.equal(step.phase, "minting");
  assert.deepEqual(calls, ["start", "start", "start", "claim"], "no claim is signed while the account is pending");
  assert.ok(progress.some(([key, note]) => key === "account" && note.includes("Nothing has been destroyed")));

  const never = async () => ({ ok: true, body: { ok: true, phase: "account_pending" } });
  await assert.rejects(
    signAndBurnNft({ nft: { id: "a" }, mnemonic, linkedWalletAddress: "r1", request: never, sleep: noSleep, accountTimeoutMs: -1 }),
    (error) => error.refused === true && /Nothing was destroyed/.test(error.message)
  );
});
