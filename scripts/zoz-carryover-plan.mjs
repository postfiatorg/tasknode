#!/usr/bin/env node
// Deterministic ZOZ NFT carry-over planner for postfiat-testnet-1 (Option D).
//
// Reads a historical devnet-2 relay-ledger.json (194 minted + 1 confirmed-burned
// claim_signed_and_pinned = 195 owed items) and a 4-owner pf.nft.owner_map.v1
// mapping file, validates every record, preserves bit-63 migratedSerial + IPFS
// claim/metadata CIDs & hashes, recomputes postfiat-testnet-1 Option D targetNftIds,
// and writes a deterministic carry-over manifest ready for live settlement once
// all 4 owners sign their pf<64-hex> targets.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_L1_CHAIN_ID, DEFAULT_OFFICIAL_COLLECTION_ID } from "../server/l1/nft-inventory.js";
import {
  buildCarryoverManifest,
  buildPlaceholderOwnerMap,
} from "../server/l1/nft-carryover.js";

const DEFAULT_LEDGER_PATH = "/home/postfiat/var/nft-migration/relay-ledger.json";

function argValue(name, fallback = "") {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index !== -1 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--")) {
    return process.argv[index + 1];
  }
  return fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function usage() {
  console.log([
    "Usage:",
    "  node scripts/zoz-carryover-plan.mjs [--ledger <relay-ledger.json>]",
    "    [--owner-map <owner-mapping-testnet-1.json> | --dry-run-placeholders]",
    "    [--migration-issuer <pf64-hex>] [--target-chain-id postfiat-testnet-1]",
    "    [--collection-id TASKNODE-PROFILE-V1] [--hydration <hydration.json>]",
    "    [--write-owner-map-template <path>] [--output <manifest.json>] [--summary-only] [--pretty]",
    "",
    "Validates all 195 ZOZ carry-over records (194 devnet-2 minted + 1 burned pending mint),",
    "verifies bit-63 migratedSerials and IPFS CIDs/hashes, verifies pf.nft.owner_map.v1 proofs,",
    "and emits a deterministic dry-run carry-over manifest for postfiat-testnet-1.",
  ].join("\n"));
}

function deterministicPlaceholderIssuer(chainId, collectionId) {
  const hex = createHash("sha256")
    .update(`postfiat.carryover.dryrun.issuer.v1\0${chainId}\0${collectionId}`, "utf8")
    .digest("hex");
  return `pf${hex}`;
}

async function main() {
  if (hasFlag("help") || hasFlag("h")) {
    usage();
    return;
  }

  const ledgerPath = argValue("ledger", DEFAULT_LEDGER_PATH);
  const ownerMapPath = argValue("owner-map", "");
  const hydrationPath = argValue("hydration", "");
  const targetChainId = argValue("target-chain-id", DEFAULT_L1_CHAIN_ID);
  const targetCollectionId = argValue("collection-id", DEFAULT_OFFICIAL_COLLECTION_ID);
  const usePlaceholders = hasFlag("dry-run-placeholders") || !ownerMapPath;
  const migrationIssuerAccount =
    argValue("migration-issuer", process.env.NFT_MIGRATION_ISSUER_ACCOUNT || "") ||
    (usePlaceholders ? deterministicPlaceholderIssuer(targetChainId, targetCollectionId) : "");
  const outputPath = argValue("output", "");
  const templateOutPath = argValue("write-owner-map-template", "");
  const summaryOnly = hasFlag("summary-only");
  const pretty = hasFlag("pretty");

  const sourceLedger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  const ownerMap = ownerMapPath
    ? JSON.parse(readFileSync(ownerMapPath, "utf8"))
    : buildPlaceholderOwnerMap(sourceLedger, { targetChainId });

  if (templateOutPath) {
    mkdirSync(path.dirname(path.resolve(templateOutPath)), { recursive: true });
    writeFileSync(templateOutPath, `${JSON.stringify(ownerMap, null, 2)}\n`, "utf8");
  }

  const hydrationRecords = hydrationPath ? JSON.parse(readFileSync(hydrationPath, "utf8")) : {};
  const result = await buildCarryoverManifest({
    sourceLedger,
    ownerMap,
    targetChainId,
    targetCollectionId,
    migrationIssuerAccount,
    hydrationRecords,
    allowUnsignedPlaceholders: usePlaceholders,
    verifyProofs: !usePlaceholders,
  });

  if (outputPath) {
    mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(result.manifest, null, 2)}\n`, "utf8");
  }

  const payload = summaryOnly
    ? {
        ok: result.ok,
        errors: result.errors,
        dryRunPlaceholders: usePlaceholders,
        targetChainId: result.manifest.targetChainId,
        targetCollectionId: result.manifest.targetCollectionId,
        migrationIssuerAccount: result.manifest.migrationIssuerAccount,
        policy: result.manifest.policy,
        summary: result.manifest.summary,
        owners: result.manifest.owners,
        manifestDigestSha256: result.manifest.manifestDigestSha256,
        ...(outputPath ? { outputPath } : {}),
      }
    : {
        ok: result.ok,
        errors: result.errors,
        dryRunPlaceholders: usePlaceholders,
        manifest: result.manifest,
      };

  console.log(JSON.stringify(payload, null, pretty ? 2 : 0));
  if (!result.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error?.message || String(error));
  process.exitCode = 1;
});
