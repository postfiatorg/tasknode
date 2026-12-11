import { registerCustodyMaterial, clearCustodyMaterialRegistry } from './lib/custody-boundary.js';
import { initWasm } from './lib/wasm-loader.js';
import { encryptVault, decryptVault, loadVault, saveVault } from './lib/vault.js';
import { TxBuilder } from './lib/tx-builder.js';
import { RpcClient, isL1TransportError, isL1UnsupportedMethodError, l1ReadRetryDelayMs, rpcResult } from './lib/rpc-client.js';
import { assertL1CallAllowed, L1_SUBMIT_METHODS } from './lib/rpc-methods.js';
import {
  aggregateFastPayBalances,
  executeFastPayMerge,
  executeFastPayTransfer,
  executeUnwrapFromFastPay,
  executeWrapToFastPay,
  fetchOwnedObjects,
  waitForAccountSync,
} from './lib/fastpay.js';
import { CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION } from './lib/utils.js';

const APPOINT_FEE_ATOMS = 1000;

async function deriveEverydaySeedFromRoot(rootEntropyHex) {
  const bytes = new TextEncoder().encode(`postfiat.everyday.v1:${CHAIN_ID}:${rootEntropyHex}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function parseSeedMaterial(decrypted) {
  const trimmed = String(decrypted || '').trim();
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    if (parsed?.v === 2 && /^[0-9a-f]{64}$/.test(parsed.rootEntropy || '') && /^[0-9a-f]{64}$/.test(parsed.everydaySeed || '')) {
      return { rootEntropy: parsed.rootEntropy, everydaySeed: parsed.everydaySeed };
    }
    throw new Error('Invalid post-quantum wallet vault format');
  }
  if (/^[0-9a-f]{64}$/.test(trimmed)) {
    return { rootEntropy: trimmed, everydaySeed: await deriveEverydaySeedFromRoot(trimmed) };
  }
  throw new Error('Invalid recovery seed (expected 64 lowercase hex characters)');
}

// A controller belongs to exactly one mounted Task Node account and chain. Private
// signing material never enters React props, storage in plaintext, or RPC.
export class L1WalletCore {
  #builder = null;
  #rpc = null;
  #rootBackup = null;
  #everydayBackup = null;
  #everydayPublicKeyHex = null;
  #keyEpoch = 0;
  #lastFastPayAtoms = 0n;
  #fastPayReadSeq = 0;
  #fastPayAppliedSeq = 0;
  #pendingBalanceSync = null;
  #appointing = null;
  #generation = 0;
  #disposed = false;
  constructor(accountId, isCurrent = () => true) {
    if (!accountId) throw new Error('Sign in first');
    this.accountId = accountId;
    this.vaultKey = `${accountId}:${CHAIN_ID}`;
    this.isCurrent = isCurrent;
    this.address = null;
  }
  get unlocked() { return Boolean(this.#rootBackup && this.#everydayBackup) && !this.#disposed && this.isCurrent(); }
  assertCurrent(generation = this.#generation) {
    if (this.#disposed || !this.isCurrent() || generation !== this.#generation) throw new Error('L1 account session changed or locked');
  }
  lock() {
    clearCustodyMaterialRegistry();
    this.#generation += 1;
    this.#rootBackup = null;
    this.#everydayBackup = null;
    this.#everydayPublicKeyHex = null;
    this.#keyEpoch = 0;
    this.#lastFastPayAtoms = 0n;
    this.#fastPayReadSeq = 0;
    this.#fastPayAppliedSeq = 0;
    this.#pendingBalanceSync = null;
    this.#appointing = null;
    this.address = null;
    this.#rpc?.close();
    this.#rpc = null;
    this.#builder = null;
  }
  dispose() { this.lock(); this.#disposed = true; }
  async call(method, params = {}, timeoutMs) {
    const generation = this.#generation;
    this.assertCurrent(generation);
    assertL1CallAllowed(method, this.unlocked);
    this.#rpc ||= new RpcClient();
    const effectiveTimeout = timeoutMs ?? (method.startsWith('mempool_submit_') && method.endsWith('_finality') ? 180000 : undefined);
    const started = Date.now(), log = (globalThis.__l1Timings ||= []);
    let result;
    for (let attempt = 0; ; attempt++) {
      try { result = await this.#rpc.call(method, params, effectiveTimeout); break; }
      catch (error) {
        const msg = String(error?.message || error);
        log.push({ method, ms: Date.now() - started, attempt, error: msg.slice(0, 120) }); if (log.length > 80) log.shift();
        const retryDelayMs = l1ReadRetryDelayMs({ method, attempt, error, submitMethods: L1_SUBMIT_METHODS });
        if (retryDelayMs === null) throw error;
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        this.assertCurrent(generation);
      }
    }
    log.push({ method, ms: Date.now() - started }); if (log.length > 80) log.shift();
    this.assertCurrent(generation);
    return result;
  }
  async status() {
    const generation = this.#generation;
    this.assertCurrent(generation);
    const vault = await loadVault(this.vaultKey);
    this.assertCurrent(generation);
    return vault;
  }
  requireUnlocked() { this.assertCurrent(); if (!this.#rootBackup || !this.#everydayBackup || !this.address) throw new Error('Unlock your L1 wallet'); }
  builder() {
    this.requireUnlocked();
    this.#rpc ||= new RpcClient();
    const generation = this.#generation;
    this.#builder ||= new TxBuilder(this.#rpc, () => { this.assertCurrent(generation); this.requireUnlocked(); });
    return this.#builder;
  }
  async getFastPayBalance() {
    this.requireUnlocked();
    const generation = this.#generation;
    const readSeq = ++this.#fastPayReadSeq;
    try {
      const ownedObjects = await fetchOwnedObjects(
        (method, params) => this.call(method, params),
        { address: this.address, ownerPublicKeyHex: this.#everydayPublicKeyHex || '' },
      );
      this.assertCurrent(generation);
      const aggregated = aggregateFastPayBalances({ consensusAtoms: 0n, ownedObjects });
      if (readSeq > this.#fastPayAppliedSeq) {
        this.#fastPayAppliedSeq = readSeq;
        this.#lastFastPayAtoms = aggregated.fastpayAtoms;
      }
      return { ...aggregated, fastpayAvailable: true };
    } catch (error) {
      this.assertCurrent(generation);
      if (
        isL1TransportError(error)
        || this.#lastFastPayAtoms > 0n
        || !isL1UnsupportedMethodError(error)
      ) {
        throw error;
      }
      return { ...aggregateFastPayBalances({ consensusAtoms: 0n, ownedObjects: [] }), fastpayAvailable: false };
    }
  }
  async getBalances() {
    this.requireUnlocked();
    const generation = this.#generation;
    if (this.#pendingBalanceSync) {
      await this.#pendingBalanceSync.catch(() => {});
      this.assertCurrent(generation);
    }
    const address = this.address;
    const [pft, assets, fastpay] = await Promise.all([
      this.call('account', { address }),
      this.call('account_lines', { account: address }),
      this.getFastPayBalance(),
    ]);
    const pftResult = rpcResult(pft);
    const acct = pftResult?.account || pftResult;
    const epoch = Number(acct?.root_authority?.epoch ?? 0);
    if (epoch >= 1) this.#keyEpoch = epoch;
    const aggregated = aggregateFastPayBalances({
      consensusAtoms: acct?.balance ?? 0,
      ownedObjects: fastpay.ownedObjects,
    });
    return {
      address,
      pft: pftResult,
      assets: rpcResult(assets),
      ...aggregated,
      fastpayAvailable: fastpay.fastpayAvailable,
    };
  }
  async ensureEverydayAppointed() {
    this.requireUnlocked();
    const generation = this.#generation;
    const acctRes = rpcResult(await this.call('account', { address: this.address }));
    const acct = acctRes?.account || acctRes;
    const currentEpoch = Number(acct?.root_authority?.epoch ?? 0);
    if (currentEpoch >= 1) {
      this.#keyEpoch = currentEpoch;
      return { appointed: true, epoch: currentEpoch };
    }
    if (BigInt(acct?.balance ?? 0) < BigInt(APPOINT_FEE_ATOMS)) {
      return { appointed: false, reason: 'unfunded' };
    }
    if (this.#appointing) return this.#appointing;
    const run = (async () => {
      const wasm = await initWasm();
      this.assertCurrent(generation);
      const signed = wasm.root_wallet_appoint_everyday(
        CHAIN_ID,
        GENESIS_HASH,
        PROTOCOL_VERSION,
        this.#rootBackup,
        this.#everydayBackup,
        BigInt(APPOINT_FEE_ATOMS),
      );
      this.assertCurrent(generation);
      let txId = null;
      try {
        const submitRes = rpcResult(await this.#rpc.call(
          'mempool_submit_signed_asset_transaction_finality',
          { signed_asset_transaction_json: JSON.stringify(signed) },
          180000,
        ));
        txId = submitRes?.tx_id || null;
      } catch (err) {
        if (!/timeout|finality/i.test(String(err?.message || ''))) throw err;
      }
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        this.assertCurrent(generation);
        try {
          const checkRes = rpcResult(await this.call('account', { address: this.address }));
          const checkAcct = checkRes?.account || checkRes;
          const ep = Number(checkAcct?.root_authority?.epoch ?? 0);
          if (ep >= 1) {
            this.#keyEpoch = ep;
            return { appointed: true, epoch: ep, txId };
          }
        } catch {
          // Transient RPC read error; keep polling until deadline.
        }
        await new Promise(resolve => setTimeout(resolve, 4000));
      }
      throw new Error('Everyday key appointment submitted; waiting for finality. Refresh shortly.');
    })().finally(() => {
      if (this.#appointing === run) this.#appointing = null;
    });
    this.#appointing = run;
    return run;
  }
  quote(intent) { return this.builder().quote(intent, this.address); }
  async sign(intent, quote) {
    const generation = this.#generation;
    if (this.#keyEpoch < 1) {
      const appointed = await this.ensureEverydayAppointed();
      if (!appointed.appointed) {
        throw new Error('Starter PFT is still arriving to activate your post-quantum everyday key. Please wait a moment and try again.');
      }
    }
    const builder = this.builder();
    const wasm = await initWasm();
    this.assertCurrent(generation);
    return builder.sign(intent, quote, this.address, { everydayBackup: this.#everydayBackup, keyEpoch: this.#keyEpoch }, wasm);
  }
  submit(handle, options) { return this.builder().submit(handle, options); }
  async #prepareEverydayContext() {
    this.requireUnlocked();
    const generation = this.#generation;
    if (this.#keyEpoch < 1) {
      const appointed = await this.ensureEverydayAppointed();
      if (!appointed.appointed) {
        throw new Error('Starter PFT is still arriving to activate your post-quantum everyday key. Please wait a moment and try again.');
      }
    }
    const wasm = await initWasm();
    this.assertCurrent(generation);
    return {
      generation,
      wasm,
      call: (method, params, timeoutMs) => this.call(method, params, timeoutMs),
      address: this.address,
      ownerPublicKeyHex: this.#everydayPublicKeyHex,
      everydayBackup: this.#everydayBackup,
      keyEpoch: this.#keyEpoch,
    };
  }
  #trackBalanceSync(syncPromise) {
    const prev = this.#pendingBalanceSync;
    const tracked = Promise.all([prev?.catch(() => {}), syncPromise]).then(() => {});
    this.#pendingBalanceSync = tracked;
    tracked.finally(() => {
      if (this.#pendingBalanceSync === tracked) this.#pendingBalanceSync = null;
    });
    return syncPromise;
  }
  async wrapToFastPay(amountAtoms) {
    const ctx = await this.#prepareEverydayContext();
    const result = await executeWrapToFastPay({ ...ctx, amountAtoms });
    this.assertCurrent(ctx.generation);
    let accountSynced = true;
    if (Number.isSafeInteger(result?.sequence) && result.sequence >= 1) {
      accountSynced = await this.#trackBalanceSync(waitForAccountSync({
        call: ctx.call,
        address: ctx.address,
        predicate: account => Number(account?.sequence ?? 0) >= result.sequence,
        timeoutMs: 6_000,
        intervalMs: 500,
        assertCurrent: () => this.assertCurrent(ctx.generation),
      }));
    }
    this.assertCurrent(ctx.generation);
    return { ...result, accountSynced };
  }
  async sendFastPay({ to = '', recipientPubkeyHex = '', amountAtoms, memo = null }) {
    const ctx = await this.#prepareEverydayContext();
    const ownedObjects = await fetchOwnedObjects(ctx.call, { address: ctx.address, ownerPublicKeyHex: ctx.ownerPublicKeyHex });
    this.assertCurrent(ctx.generation);
    const result = await executeFastPayTransfer({ ...ctx, recipientAddress: to, recipientPubkeyHex, amountAtoms, ownedObjects, memo });
    this.assertCurrent(ctx.generation);
    return result;
  }
  async mergeFastPay() {
    const ctx = await this.#prepareEverydayContext();
    const ownedObjects = await fetchOwnedObjects(ctx.call, { address: ctx.address, ownerPublicKeyHex: ctx.ownerPublicKeyHex });
    this.assertCurrent(ctx.generation);
    const result = await executeFastPayMerge({ ...ctx, ownedObjects });
    this.assertCurrent(ctx.generation);
    return result;
  }
  async unwrapFromFastPay(amountAtoms, toAddress = this.address) {
    const ctx = await this.#prepareEverydayContext();
    const targetAddress = toAddress || ctx.address;
    const isSelfUnwrap = targetAddress === ctx.address;
    const [ownedObjects, preAcctResp] = await Promise.all([
      fetchOwnedObjects(ctx.call, { address: ctx.address, ownerPublicKeyHex: ctx.ownerPublicKeyHex }),
      isSelfUnwrap ? ctx.call('account', { address: targetAddress }).catch(() => null) : Promise.resolve(null),
    ]);
    this.assertCurrent(ctx.generation);
    let preBalance = null;
    if (preAcctResp?.ok) {
      try {
        const preAcct = preAcctResp.result?.account || preAcctResp.result;
        preBalance = BigInt(preAcct?.balance ?? 0);
      } catch {
        preBalance = null;
      }
    }
    const result = await executeUnwrapFromFastPay({ ...ctx, toAddress: targetAddress, amountAtoms, ownedObjects });
    this.assertCurrent(ctx.generation);
    let accountSynced = true;
    if (preBalance !== null) {
      const expectedCredit = typeof result?.amountAtoms === 'bigint' && result.amountAtoms > 0n
        ? result.amountAtoms
        : 1n;
      const targetBalance = preBalance + expectedCredit;
      accountSynced = await this.#trackBalanceSync(waitForAccountSync({
        call: ctx.call,
        address: targetAddress,
        predicate: account => {
          try { return BigInt(account?.balance ?? 0) >= targetBalance; }
          catch { return false; }
        },
        timeoutMs: 4_000,
        intervalMs: 500,
        assertCurrent: () => this.assertCurrent(ctx.generation),
      }));
    }
    this.assertCurrent(ctx.generation);
    return { ...result, accountSynced };
  }
  async subscribe(handler) {
    this.requireUnlocked();
    const generation = this.#generation;
    const response = rpcResult(await this.call('wallet_subscribe', { address: this.address, include_assets: true, interval_ms: 10000 }));
    if (!response.subscription_id) throw new Error('Wallet subscription unavailable');
    this.assertCurrent(generation);
    const off = this.#rpc.onNotification(event => {
      if (!this.unlocked || generation !== this.#generation) return;
      if (event.method === 'wallet_update' && event.params?.subscription_id === response.subscription_id) handler(event.params.snapshot);
    });
    return () => { off(); if (this.unlocked && generation === this.#generation) void this.call('wallet_unsubscribe', { subscription_id: response.subscription_id }).catch(() => {}); };
  }
  async create(passphrase, seed = null) {
    const generation = this.#generation;
    this.assertCurrent(generation);
    if (passphrase.length < 10) throw new Error('Use at least 10 characters');
    if (await loadVault(this.vaultKey)) throw new Error('An L1 wallet already exists for this account');
    const wasm = await initWasm();
    this.assertCurrent(generation);
    let rootEntropy, everydaySeed;
    if (seed) {
      ({ rootEntropy, everydaySeed } = await parseSeedMaterial(seed));
    } else {
      rootEntropy = wasm.random_master_seed();
      everydaySeed = wasm.random_master_seed();
    }
    const result = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, rootEntropy, everydaySeed);
    const vaultPayload = JSON.stringify({ v: 2, rootEntropy, everydaySeed });
    const blob = await encryptVault(vaultPayload, passphrase);
    this.assertCurrent(generation);
    const metadata = {
      profile: 'option-d-pq-v1',
      address: result.address,
      checksummed_address: result.checksummed_address,
      public_key_hex: result.everyday_public_key_hex,
      root_public_key_hex: result.root_public_key_hex,
      chain_id: CHAIN_ID,
    };
    await saveVault(this.vaultKey, blob, metadata);
    this.assertCurrent(generation);
    registerCustodyMaterial({
      seed: rootEntropy,
      backupJson: result.root_backup_json,
      passphrase,
      extra: [everydaySeed, vaultPayload, result.everyday_backup_json],
    });
    this.#rootBackup = result.root_backup_json;
    this.#everydayBackup = result.everyday_backup_json;
    this.#everydayPublicKeyHex = result.everyday_public_key_hex;
    this.#keyEpoch = 0;
    this.address = result.address;
    return this.address;
  }
  async unlock(passphrase) {
    const generation = this.#generation;
    const stored = await this.status();
    if (!stored) throw new Error('No L1 wallet found');
    const decrypted = await decryptVault(stored.blob, passphrase);
    const { rootEntropy, everydaySeed } = await parseSeedMaterial(decrypted);
    const wasm = await initWasm();
    this.assertCurrent(generation);
    const result = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, rootEntropy, everydaySeed);
    if (result.address !== stored.metadata?.address || (stored.metadata.chain_id && stored.metadata.chain_id !== CHAIN_ID)) {
      throw new Error(`Backup address or chain does not match ${CHAIN_ID}`);
    }
    registerCustodyMaterial({
      seed: rootEntropy,
      backupJson: result.root_backup_json,
      passphrase,
      extra: [everydaySeed, decrypted, result.everyday_backup_json],
    });
    this.#rootBackup = result.root_backup_json;
    this.#everydayBackup = result.everyday_backup_json;
    this.#everydayPublicKeyHex = result.everyday_public_key_hex;
    this.#keyEpoch = 0;
    this.address = result.address;
    return this.address;
  }
  async importBackup(backup, passphrase) {
    const generation = this.#generation;
    this.assertCurrent(generation);
    if (await loadVault(this.vaultKey)) throw new Error('An L1 wallet already exists for this account');
    if (!backup?.vault || !backup?.metadata?.address) throw new Error('Invalid encrypted wallet backup');
    if (backup.metadata.chain_id && backup.metadata.chain_id !== CHAIN_ID) throw new Error('Backup belongs to a different chain');
    const decrypted = await decryptVault(backup.vault, passphrase);
    const { rootEntropy, everydaySeed } = await parseSeedMaterial(decrypted);
    const wasm = await initWasm();
    this.assertCurrent(generation);
    const result = wasm.root_wallet_keygen(CHAIN_ID, GENESIS_HASH, PROTOCOL_VERSION, rootEntropy, everydaySeed);
    if (result.address !== backup.metadata.address) throw new Error('Backup address does not match its seed');
    const metadata = {
      profile: 'option-d-pq-v1',
      address: result.address,
      checksummed_address: result.checksummed_address,
      public_key_hex: result.everyday_public_key_hex,
      root_public_key_hex: result.root_public_key_hex,
      chain_id: CHAIN_ID,
    };
    const { salt, iv, ciphertext } = backup.vault;
    await saveVault(this.vaultKey, { salt, iv, ciphertext }, metadata);
    this.assertCurrent(generation);
    registerCustodyMaterial({
      seed: rootEntropy,
      backupJson: result.root_backup_json,
      passphrase,
      extra: [everydaySeed, decrypted, result.everyday_backup_json],
    });
    this.#rootBackup = result.root_backup_json;
    this.#everydayBackup = result.everyday_backup_json;
    this.#everydayPublicKeyHex = result.everyday_public_key_hex;
    this.#keyEpoch = 0;
    this.address = result.address;
    return this.address;
  }
  async exportBackup() {
    const stored = await this.status();
    if (!stored) throw new Error('No L1 wallet found');
    return { version: 2, vault: stored.blob, metadata: stored.metadata };
  }
}
