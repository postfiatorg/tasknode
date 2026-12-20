// Runs on the relay host, beside the validators and the migration issuer key.
// Task Node (Fly) sends a claim the owner signed in their browser and the hash of the burn the
// owner made from their own wallet. This host re-checks both against the old chain itself, and
// only then signs the metadata and mints. A request without a real burn by the real owner
// produces nothing, whoever sends it.
import {
  computeRawCidV1,
  decodeEnvelopeRaw,
  isL1Address,
  isOptionDAddress,
  sha256Bytes,
  verifyEnvelopeRawAsync,
} from './message-protocol.js';
import { DEFAULT_L1_CHAIN_ID, DEFAULT_OFFICIAL_COLLECTION_ID, LEGACY_SOURCE_CHAIN } from './nft-inventory.js';
import { FileMigrationLedgerStore, createBurnFirstNftMigrator } from './nft-burn-migrator.js';
import { RETIREMENT_MODE, computeMigratedSerial, decodeMigrationClaim } from './nft-protocol.js';
import {
  connectNftMigrationTransports,
  createL1EverydayKeyResolver,
  queryL1NftMintReady,
  signerFromKeyFile,
} from './nft-migration-transports.js';

const HEX64 = '0123456789ABCDEF';
const isTokenId = value => typeof value === 'string' && value.length === 64 && [...value].every(ch => HEX64.includes(ch));
const isL1AccountForChain = (value, chainId) => (chainId === DEFAULT_L1_CHAIN_ID ? isOptionDAddress(value) : isL1Address(value));
const text = (value, max) => String(value ?? '').slice(0, max);

export function nftMigrationRelaySettings(env = process.env) {
  if (env.NFT_MIGRATION_ENABLED !== 'true') return null;
  const need = ['NFT_MIGRATION_ISSUER_KEY_FILE', 'NFT_MIGRATION_ISSUER_WALLET_DIR', 'NFT_MIGRATION_LEDGER_FILE',
    'NFT_MIGRATION_L1_TOOL', 'NFT_MIGRATION_OLD_CHAIN_WSS', 'NFT_MIGRATION_PINATA_KEYS_FILE'];
  for (const name of need) if (!env[name]) throw Error(`NFT migration relay configuration incomplete: ${name}`);
  return {
    issuerKeyFile: env.NFT_MIGRATION_ISSUER_KEY_FILE, issuerWalletDir: env.NFT_MIGRATION_ISSUER_WALLET_DIR,
    issuerAccount: env.NFT_MIGRATION_ISSUER_ACCOUNT || '',
    ledgerFile: env.NFT_MIGRATION_LEDGER_FILE, l1Tool: env.NFT_MIGRATION_L1_TOOL,
    oldChainWss: env.NFT_MIGRATION_OLD_CHAIN_WSS, pinataKeysFile: env.NFT_MIGRATION_PINATA_KEYS_FILE,
    carryoverMapFile: env.NFT_MIGRATION_CARRYOVER_MAP_FILE || '',
    rpcUrls: String(env.NFT_MIGRATION_L1_RPC_URLS || '').split(',').map(s => s.trim()).filter(Boolean),
    chainId: env.NFT_MIGRATION_CHAIN_ID || DEFAULT_L1_CHAIN_ID,
    collectionId: env.NFT_MIGRATION_COLLECTION_ID || DEFAULT_OFFICIAL_COLLECTION_ID,
  };
}

// `connect`, `ledgerStore`, `issuer`, `resolveEverydayKey` and `checkMintReady` are injectable for tests.
export function createNftMigrationRelay(
  settings,
  { connect = connectNftMigrationTransports, ledgerStore = null, issuer = null, resolveEverydayKey = null, checkMintReady = null, env = process.env } = {}
) {
  // On postfiat-testnet-1 a claim is called good only while this exact mint can be made: the
  // owner destroys the old copy next. The check is not optional there; if it cannot be run, the
  // claim is refused. A relay for an earlier network asks nothing, as before.
  const mintReadinessRequired = settings.chainId === DEFAULT_L1_CHAIN_ID;
  const mintReady = !mintReadinessRequired
    ? null
    : checkMintReady
      || ((operation, issuerPublicKeyHex) => queryL1NftMintReady({
        l1Tool: settings.l1Tool, rpcUrls: settings.rpcUrls || [], chainId: settings.chainId,
        issuerWalletDir: settings.issuerWalletDir, operation, issuerPublicKeyHex,
      }));
  const store = ledgerStore || new FileMigrationLedgerStore(settings.ledgerFile);
  const signer = issuer || signerFromKeyFile(settings.issuerKeyFile, { account: settings.issuerAccount || '' });
  const defaultResolveEverydayKey = resolveEverydayKey || createL1EverydayKeyResolver({ rpcUrls: settings.rpcUrls || [], env });
  const running = new Set();
  const lastError = new Map();
  let chain = Promise.resolve();

  // Nothing has been found burned, or done after a burn, for the claim this record holds.
  const unburned = (item) => item.burnValidated !== true && !item.metadataCid && !item.mintTxHash
    && ['claim_signed_and_pinned', 'burn_submitted'].includes(item.status);

  function parseClaimRequest(body, { requireBurnTxHash = true } = {}) {
    const entry = body?.entry || {};
    const nftokenId = text(entry.nftokenId, 64).toUpperCase();
    if (!isTokenId(nftokenId)) throw Error('nft_token_id_invalid');
    if (!isL1AccountForChain(body?.newOwnerAccount, settings.chainId)) throw Error('new_owner_account_invalid');
    const claim = Buffer.from(text(body?.claimEnvelopeBase64, 40960), 'base64');
    if (claim.length < 3000 || claim.length > 24576) throw Error('claim_envelope_invalid');
    const burnTxHash = text(body?.burnTxHash, 64).toUpperCase();
    if (requireBurnTxHash && !isTokenId(burnTxHash)) throw Error('burn_tx_hash_invalid');
    return {
      nftokenId, newOwnerAccount: body.newOwnerAccount, claim, burnTxHash,
      entry: {
        nftokenId, sourceChain: LEGACY_SOURCE_CHAIN,
        oldOwner: text(entry.oldOwner, 64), originalIssuer: text(entry.originalIssuer || entry.oldOwner, 64),
        originalUri: text(entry.originalUri, 300), imageCid: text(entry.imageCid, 120),
        title: text(entry.title, 160), description: text(entry.description, 600),
        attributes: Array.isArray(entry.attributes) ? entry.attributes.slice(0, 24)
          .map(a => ({ trait_type: text(a?.trait_type, 80), value: text(a?.value, 200) })) : [],
        mintTx: '', mintLedgerIndex: 0,
      },
    };
  }

  function parseJob(body) {
    return parseClaimRequest(body, { requireBurnTxHash: true });
  }

  async function preflight(body) {
    if (!signer?.account || !signer?.publicKey || !signer?.secretKey) {
      throw Error('migration_issuer_signer_unavailable');
    }
    const parsed = parseClaimRequest(body, { requireBurnTxHash: false });
    const activeResolver = resolveEverydayKey || defaultResolveEverydayKey;
    const check = await verifyEnvelopeRawAsync(parsed.claim, {
      expectedSenderAccount: parsed.newOwnerAccount,
      expectedChainId: settings.chainId,
      resolveEverydayKey: activeResolver,
    });
    if (!check.ok) throw Error(`claim_envelope_invalid:${check.reason}`);
    const claim = decodeMigrationClaim(decodeEnvelopeRaw(parsed.claim).bodyBytes);
    const expectedSerial = computeMigratedSerial(LEGACY_SOURCE_CHAIN, parsed.nftokenId);
    const mismatch =
      text(claim.nftokenId, 64).toUpperCase() !== parsed.nftokenId ? 'nftoken_id'
      : (parsed.entry.oldOwner && claim.oldOwner !== parsed.entry.oldOwner) ? 'old_owner'
      : claim.newOwnerAccount !== parsed.newOwnerAccount ? 'new_owner'
      : claim.migrationIssuerAccount !== signer.account ? 'migration_issuer'
      : claim.targetCollectionId !== settings.collectionId ? 'collection'
      : claim.targetChainId !== settings.chainId ? 'chain'
      : claim.sourceChain !== LEGACY_SOURCE_CHAIN ? 'source_chain'
      : BigInt(claim.migratedSerial) !== expectedSerial ? 'serial'
      : Number(claim.retirementMode) !== RETIREMENT_MODE.BURN_FIRST ? 'retirement_mode'
      : '';
    if (mismatch) throw Error(`claim_field_mismatch:${mismatch}`);
    if (mintReady) {
      // The metadata is signed only after the burn, so its hash and address are stand-ins of the
      // real size here. Issuer, collection, serial and owner are the real ones.
      const ready = await mintReady({
        operation: 'nft_mint', issuer: signer.account, collection_id: settings.collectionId,
        serial: expectedSerial.toString(), owner: parsed.newOwnerAccount,
        metadata_hash: '00'.repeat(48), metadata_uri: `ipfs://${'b'.repeat(59)}`, flags: 1,
      }, Buffer.from(signer.publicKey).toString('hex'));
      if (ready?.ok !== true) throw Error(text(ready?.error || 'nft_mint_readiness_unknown', 80));
    }
    const cid = computeRawCidV1(parsed.claim);
    const claimHashHex = sha256Bytes(parsed.claim).toString('hex');
    let existing = store.getItem(parsed.nftokenId);
    if (existing?.claimHashHex) {
      const sameClaim = String(existing.claimHashHex).toLowerCase() === claimHashHex
        && (!existing.newOwnerAccount || existing.newOwnerAccount === parsed.newOwnerAccount);
      if (!sameClaim) {
        // A different claim is already recorded for this NFT. Preflight never displaces it: a
        // burn for it may be on its way. If nothing has been found burned for it yet, this claim
        // is checked and kept beside it as a candidate, and the answer is yes; whichever claim
        // the owner's burn actually carries is the one that gets minted (see runJob). Once a burn
        // or anything later is recorded for the earlier claim, a different claim is refused.
        if (!unburned(existing)) throw Error('preflight_claim_conflict');
        const candidates = (Array.isArray(existing.candidateClaims) ? existing.candidateClaims : [])
          .filter((c) => c?.claimHashHex !== claimHashHex);
        candidates.push({
          claimHashHex, claimCid: cid.multibaseCid, claimEnvelopeBase64: parsed.claim.toString('base64'),
          newOwnerAccount: parsed.newOwnerAccount, preflightVerifiedAt: new Date().toISOString(),
        });
        store.saveItem(parsed.nftokenId, { ...store.getItem(parsed.nftokenId), candidateClaims: candidates.slice(-8) });
        return {
          nftokenId: parsed.nftokenId, newOwnerAccount: parsed.newOwnerAccount, claimCid: cid.multibaseCid, claimHashHex,
          verified: true, issuer: signer.account, chainId: settings.chainId, collectionId: settings.collectionId,
        };
      }
    }
    if (!existing) {
      store.saveItem(parsed.nftokenId, {
        sourceChain: LEGACY_SOURCE_CHAIN,
        oldOwner: parsed.entry.oldOwner || '',
        newOwnerAccount: parsed.newOwnerAccount,
        targetChainId: settings.chainId,
        targetCollectionId: settings.collectionId,
        migrationIssuerAccount: signer.account,
        migratedSerial: expectedSerial.toString(),
        status: 'claim_signed_and_pinned',
        claimCid: cid.multibaseCid,
        claimCidBinHex: cid.cidBinHex,
        claimByteLength: cid.byteLength,
        claimHashHex,
        claimEnvelopeBase64: parsed.claim.toString('base64'),
        preflightVerifiedAt: new Date().toISOString(),
      });
    } else if (!existing.claimHashHex && !['burn_submitted', 'old_burned', 'metadata_signed_and_pinned', 'mint_submitted', 'minted'].includes(existing.status)) {
      store.saveItem(parsed.nftokenId, {
        ...existing,
        newOwnerAccount: parsed.newOwnerAccount,
        targetChainId: settings.chainId,
        targetCollectionId: settings.collectionId,
        migrationIssuerAccount: signer.account,
        migratedSerial: expectedSerial.toString(),
        status: 'claim_signed_and_pinned',
        claimCid: cid.multibaseCid,
        claimCidBinHex: cid.cidBinHex,
        claimByteLength: cid.byteLength,
        claimHashHex,
        claimEnvelopeBase64: parsed.claim.toString('base64'),
        preflightVerifiedAt: new Date().toISOString(),
      });
    }
    return {
      nftokenId: parsed.nftokenId,
      newOwnerAccount: parsed.newOwnerAccount,
      claimCid: cid.multibaseCid,
      claimHashHex,
      verified: true,
      issuer: signer.account,
      chainId: settings.chainId,
      collectionId: settings.collectionId,
    };
  }

  async function runJob(job) {
    const t = await connect({
      oldChainWss: settings.oldChainWss, pinataKeysFile: settings.pinataKeysFile,
      l1Tool: settings.l1Tool, issuerWalletDir: settings.issuerWalletDir,
      rpcUrls: settings.rpcUrls || [], chainId: settings.chainId, env,
    });
    try {
      // The record may hold a different claim for this NFT than the one this job carries (the
      // owner signed again before burning). The claim that counts is the one the owner's burn
      // carries. If the old chain shows this job's burn, by its hash, with this job's claim in the
      // memo, and nothing was found burned for the recorded claim, the record is handed over to
      // this job's claim; the migrator then checks that claim in full before using it. The
      // recorded claim is kept. Otherwise the record stands and the migrator proceeds with it.
      const jobClaimHash = sha256Bytes(job.claim).toString('hex');
      let burnTxHash = job.burnTxHash;
      const recorded = store.getItem(job.nftokenId);
      if (recorded?.claimHashHex && String(recorded.claimHashHex).toLowerCase() !== jobClaimHash && unburned(recorded)) {
        // First by the hash the job names; failing that, by scanning the owner's history for a
        // burn of this NFT carrying this job's claim (a repeat burn whose answer was lost has a
        // hash nobody recorded).
        const lookup = { nftokenId: job.nftokenId, oldOwner: job.entry.oldOwner, expectedOldOwner: job.entry.oldOwner, claimHashHex: jobClaimHash, expectedClaimHashHex: jobClaimHash };
        const named = typeof t.verifyOldChainBurn === 'function' ? await t.verifyOldChainBurn({ ...lookup, txHash: job.burnTxHash }) : null;
        const namedMatches = named?.validated === true && String(named.claimHashHex || '').toLowerCase() === jobClaimHash;
        const proof = namedMatches ? named : (typeof t.findOldChainBurn === 'function' ? await t.findOldChainBurn(lookup) : null);
        if (
          proof?.validated === true && String(proof.claimHashHex || '').toLowerCase() === jobClaimHash
          && String(proof.nftokenId || '').toUpperCase() === job.nftokenId && proof.account === job.entry.oldOwner
        ) {
          // The burn that was actually found is the one the migrator is given.
          if (proof.txHash) burnTxHash = String(proof.txHash).toUpperCase();
          const { claimCid, claimHashHex, claimEnvelopeBase64 } = recorded;
          // The ledger store merges, so the earlier claim's fields are blanked, not omitted.
          store.saveItem(job.nftokenId, {
            claimCid: '', claimCidBinHex: '', claimByteLength: 0, claimHashHex: '', claimEnvelopeBase64: '',
            burnTxHash: '', burnLedgerIndex: 0,
            newOwnerAccount: job.newOwnerAccount,
            status: 'claim_replaced_by_burned_claim',
            candidateClaims: (Array.isArray(recorded.candidateClaims) ? recorded.candidateClaims : []).filter((c) => c?.claimHashHex !== jobClaimHash),
            replacedClaims: [...(Array.isArray(recorded.replacedClaims) ? recorded.replacedClaims : []), {
              claimHashHex, claimCid: claimCid || '', claimEnvelopeBase64: claimEnvelopeBase64 || '',
              newOwnerAccount: recorded.newOwnerAccount || '', replacedAt: new Date().toISOString(),
            }].slice(-8),
          });
        }
      }
      const migrator = createBurnFirstNftMigrator({
        allowlist: { sourceChain: LEGACY_SOURCE_CHAIN, targetChainId: settings.chainId, targetCollectionId: settings.collectionId,
          migrationIssuerAccount: signer.account, cutoffLedgerIndex: 0, entries: [job.entry] },
        ledgerStore: store, targetChainId: settings.chainId, targetCollectionId: settings.collectionId,
        migrationIssuerSigner: signer, migrationIssuerAccount: signer.account,
        claimantAccount: job.newOwnerAccount, newOwnerAccount: job.newOwnerAccount,
        resolveEverydayKey: resolveEverydayKey || t.resolveEverydayKey || defaultResolveEverydayKey || null,
        pinRawBlock: t.pinRawBlock, findOldChainBurn: t.findOldChainBurn, verifyOldChainBurn: t.verifyOldChainBurn,
        queryL1NftInfo: t.queryL1NftInfo, mintL1Nft: t.mintL1Nft, resolveImageDigest: t.resolveImageDigest,
        // No burnOldChainNft: this host never burns anything. The owner did, or nothing is minted.
      });
      const result = await migrator.migrateOne(job.nftokenId, { mode: 'burn_first', externalClaimEnvelopeBytes: job.claim, burnTxHash });
      if (result?.ok === false) throw Error(result.error || 'migration_failed');
    } finally {
      await t.close();
    }
  }

  function start(body) {
    const job = parseJob(body);
    if (running.has(job.nftokenId)) return { accepted: true, running: true };
    running.add(job.nftokenId);
    lastError.delete(job.nftokenId);
    // One at a time: each mint is its own block round on the fleet.
    chain = chain.then(() => runJob(job)).catch(error => { lastError.set(job.nftokenId, text(error?.message || error, 300)); })
      .finally(() => { running.delete(job.nftokenId); });
    return { accepted: true, running: true };
  }

  function status(body) {
    const nftokenId = text(body?.nftokenId, 64).toUpperCase();
    if (!isTokenId(nftokenId)) throw Error('nft_token_id_invalid');
    const item = store.getItem(nftokenId);
    const publicItem = item ? Object.fromEntries(['status', 'claimCid', 'claimHashHex', 'burnTxHash', 'burnLedgerIndex', 'metadataCid',
      'metadataUri', 'metadataHash', 'mintTxHash', 'mintedHeight', 'targetNftId', 'migratedSerial', 'newOwnerAccount', 'migrationIssuerAccount',
      'targetCollectionId'].filter(k => item[k] !== undefined).map(k => [k, item[k]])) : null;
    return { nftokenId, running: running.has(nftokenId), error: lastError.get(nftokenId) || '', item: publicItem, issuer: signer.account,
      chainId: settings.chainId, collectionId: settings.collectionId };
  }

  return { start, status, preflight, issuerAccount: signer.account, chainId: settings.chainId, collectionId: settings.collectionId, idle: () => chain };
}
