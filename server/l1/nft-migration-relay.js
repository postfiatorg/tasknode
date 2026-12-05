// Runs on the relay host, beside the validators and the migration issuer key.
// Task Node (Fly) sends a claim the owner signed in their browser and the hash of the burn the
// owner made from their own wallet. This host re-checks both against the old chain itself, and
// only then signs the metadata and mints. A request without a real burn by the real owner
// produces nothing, whoever sends it.
//
// The new chain refuses a mint to an account that does not exist. So before Task Node lets a user
// sign or burn anything it asks this host (`account`) whether the user's new-chain account exists;
// if not, this host creates it by sending it the account reserve from the funding wallet, and
// answers "ready" only once all six validators show it. Every mint checks again first.
//
// Everything that touches the new chain runs one task at a time, account work first. A burned NFT
// that is not minted yet is retried by this host on its own, with growing pauses, so it never
// depends on the owner's browser being open.
import { DEFAULT_L1_CHAIN_ID, DEFAULT_OFFICIAL_COLLECTION_ID, LEGACY_SOURCE_CHAIN } from './nft-inventory.js';
import { FileMigrationLedgerStore, createBurnFirstNftMigrator } from './nft-burn-migrator.js';
import { connectNftMigrationTransports, createL1AccountTool, signerFromKeyFile } from './nft-migration-transports.js';
import { nftMigrationReasonCode } from '../../shared/nft-migration-reasons.js';

const HEX64 = '0123456789ABCDEF';
const isTokenId = value => typeof value === 'string' && value.length === 64 && [...value].every(ch => HEX64.includes(ch));
const isL1Account = value => typeof value === 'string' && value.length === 42 && value.startsWith('pf');
const text = (value, max) => String(value ?? '').slice(0, max);
const whole = (value, fallback) => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isInteger(n) && n >= 0 ? n : fallback;
};
// Reasons that mean "the account is missing or cannot be created yet": a successful account
// check releases items waiting on one of these at once instead of after their pause.
const ACCOUNT_REASONS = new Set(['missing_owner', 'below_account_reserve', 'l1_owner_account_not_ready', 'account_funding_daily_cap',
  'account_funding_retry_limit', 'funding_wallet_low', 'funding_wallet_unavailable', 'account_funding_failed', 'account_not_on_six',
  'account_read_failed']);

export function nftMigrationRelaySettings(env = process.env) {
  if (env.NFT_MIGRATION_ENABLED !== 'true') return null;
  const need = ['NFT_MIGRATION_ISSUER_KEY_FILE', 'NFT_MIGRATION_ISSUER_WALLET_DIR', 'NFT_MIGRATION_LEDGER_FILE',
    'NFT_MIGRATION_L1_TOOL', 'NFT_MIGRATION_OLD_CHAIN_WSS', 'NFT_MIGRATION_PINATA_KEYS_FILE'];
  for (const name of need) if (!env[name]) throw Error(`NFT migration relay configuration incomplete: ${name}`);
  return {
    issuerKeyFile: env.NFT_MIGRATION_ISSUER_KEY_FILE, issuerWalletDir: env.NFT_MIGRATION_ISSUER_WALLET_DIR,
    ledgerFile: env.NFT_MIGRATION_LEDGER_FILE, l1Tool: env.NFT_MIGRATION_L1_TOOL,
    oldChainWss: env.NFT_MIGRATION_OLD_CHAIN_WSS, pinataKeysFile: env.NFT_MIGRATION_PINATA_KEYS_FILE,
    chainId: env.NFT_MIGRATION_CHAIN_ID || DEFAULT_L1_CHAIN_ID,
    collectionId: env.NFT_MIGRATION_COLLECTION_ID || DEFAULT_OFFICIAL_COLLECTION_ID,
    // The wallet that creates new-chain accounts. Default: the migration issuer's wallet.
    fundingWalletDir: env.NFT_MIGRATION_FUNDING_WALLET_DIR || env.NFT_MIGRATION_ISSUER_WALLET_DIR,
    // Atoms sent to create an account. 0 = exactly the account reserve the node reports.
    fundingAmountAtoms: whole(env.NFT_MIGRATION_ACCOUNT_FUNDING_ATOMS, 0),
    // At most this many different accounts are created per UTC day (an abuse limit, not a cost limit).
    fundingDailyCap: whole(env.NFT_MIGRATION_ACCOUNT_FUNDING_DAILY_CAP, 50),
    // The funding wallet never goes below this many atoms by creating an account.
    fundingKeepAtoms: whole(env.NFT_MIGRATION_FUNDING_KEEP_ATOMS, 1000),
    // New moves are refused (nothing burned) while the issuer holds less than this: it pays every mint fee.
    issuerMinAtoms: whole(env.NFT_MIGRATION_ISSUER_MIN_ATOMS, 300),
    // Below this the relay logs a warning that the issuer wallet needs a top-up.
    issuerLowAtoms: whole(env.NFT_MIGRATION_ISSUER_LOW_BALANCE_ATOMS, 2000),
    retryEnabled: env.NFT_MIGRATION_RETRY_ENABLED !== 'false',
    retryTickMs: whole(env.NFT_MIGRATION_RETRY_TICK_MS, 30_000),
    retryBaseMs: whole(env.NFT_MIGRATION_RETRY_BASE_MS, 60_000),
    retryMaxMs: whole(env.NFT_MIGRATION_RETRY_MAX_MS, 600_000),
    accountWaitMs: whole(env.NFT_MIGRATION_ACCOUNT_WAIT_MS, 12_000),
  };
}

const DEFAULTS = {
  fundingAmountAtoms: 0, fundingDailyCap: 50, fundingKeepAtoms: 1000, issuerMinAtoms: 300, issuerLowAtoms: 2000,
  retryEnabled: false, retryTickMs: 30_000, retryBaseMs: 60_000, retryMaxMs: 600_000, accountWaitMs: 12_000,
};
const READY_TTL_MS = 10 * 60_000;
const REFUSED_TTL_MS = 60_000;
const FUNDING_ATTEMPTS_PER_ACCOUNT_PER_DAY = 3;

// `connect`, `ledgerStore`, `issuer`, `accounts`, `now` and `log` are injectable for tests.
export function createNftMigrationRelay(rawSettings, {
  connect = connectNftMigrationTransports, ledgerStore = null, issuer = null, accounts = null, now = Date.now, log = console.error,
} = {}) {
  const settings = { ...DEFAULTS, ...rawSettings };
  const store = ledgerStore || new FileMigrationLedgerStore(settings.ledgerFile);
  const signer = issuer || signerFromKeyFile(settings.issuerKeyFile);
  const l1 = accounts || createL1AccountTool({ l1Tool: settings.l1Tool, fundingWalletDir: settings.fundingWalletDir, issuerAccount: signer.account });
  const lastError = new Map(); // errors of requests that never reached the ledger
  const accountState = new Map(); // address -> { state, ready, reason, error, at, balance, accountReserve }
  const issuerSeen = { balance: null, at: null, warnedAt: 0 };

  // --- one task at a time; account work (priority 0) before mints (priority 1)
  const queue = [];
  const queued = new Map();
  let busy = false;
  let stopping = false;
  let idleWaiters = [];
  function enqueue(key, run, priority = 1) {
    if (queued.has(key)) return queued.get(key).promise;
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    const task = { key, run, priority, resolve, promise };
    const at = queue.findIndex(t => t.priority > priority);
    if (at === -1) queue.push(task); else queue.splice(at, 0, task);
    queued.set(key, task);
    void pump();
    return promise;
  }
  async function pump() {
    if (busy) return;
    busy = true;
    while (queue.length && !stopping) {
      const task = queue.shift();
      let out;
      try { out = await task.run(); } catch (error) { out = { ready: false, state: 'unknown', reason: nftMigrationReasonCode(error?.message) || 'relay_task_failed' }; }
      queued.delete(task.key);
      task.resolve(out);
    }
    busy = false;
    for (const wake of idleWaiters.splice(0)) wake();
  }
  const idle = () => (busy || (queue.length && !stopping) ? new Promise(r => idleWaiters.push(r)) : Promise.resolve());

  // --- new-chain accounts
  const today = () => new Date(now()).toISOString().slice(0, 10);
  function remember(address, patch) {
    const next = { ...patch, ready: patch.state === 'ready', at: now() };
    accountState.set(address, next);
    return next;
  }
  function noteIssuer(balance) {
    if (!Number.isFinite(balance)) return;
    issuerSeen.balance = balance;
    issuerSeen.at = new Date(now()).toISOString();
    if (balance < settings.issuerLowAtoms && now() - issuerSeen.warnedAt > 3_600_000) {
      issuerSeen.warnedAt = now();
      log(`nft-migration-relay WARNING issuer wallet ${signer.account} holds ${balance} atoms, below ${settings.issuerLowAtoms}: top it up`);
    }
  }
  function fundingRefusal(address, view) {
    const funder = view.funder || {};
    if (!Number.isFinite(funder.balance)) return 'funding_wallet_unavailable';
    const need = Math.max(settings.fundingAmountAtoms, Number(view.account_reserve) || 0);
    if (funder.balance < need + settings.fundingKeepAtoms) return 'funding_wallet_low';
    const day = today();
    const attemptsToday = (store.getFunding(address)?.attempts || []).filter(a => a.stage === 'started' && String(a.at).slice(0, 10) === day).length;
    if (attemptsToday >= FUNDING_ATTEMPTS_PER_ACCOUNT_PER_DAY) return 'account_funding_retry_limit';
    const accountsToday = store.fundingAccountsOnDay(day);
    if (!accountsToday.includes(address) && accountsToday.length >= settings.fundingDailyCap) return 'account_funding_daily_cap';
    return '';
  }
  function releaseWaitingItems(address) {
    for (const item of store.listItems()) {
      if (item.newOwnerAccount === address && item.status !== 'minted' && item.nextRetryAt && ACCOUNT_REASONS.has(item.lastReason)) {
        store.saveItem(item.nftokenId, { nextRetryAt: null });
      }
    }
  }
  const issuerBelowMin = () => Number.isFinite(issuerSeen.balance) && issuerSeen.balance < settings.issuerMinAtoms;
  // Record an existing account as ready for new moves, unless the issuer wallet is below its floor:
  // an owed mint still proceeds, while `/nft/account` must never cache or answer ready for a new burn.
  function rememberReady(address, facts) {
    if (issuerBelowMin()) {
      remember(address, { state: 'refused', reason: 'issuer_balance_low', ...facts });
      return { state: 'ready', ready: true, at: now(), ...facts };
    }
    return remember(address, { state: 'ready', ...facts });
  }
  // Must run inside the queue. `beforeBurn` adds the issuer check: no new burn while the issuer
  // cannot pay for mints. A mint for an NFT that is already burned is still attempted.
  async function ensureAccountNow(address, { beforeBurn = false, allowFunding = true } = {}) {
    remember(address, { state: 'checking' });
    const view = await l1.query(address).catch(error => ({ ok: false, reason: 'account_read_failed', error: text(error?.message, 200) }));
    if (!view?.ok) return remember(address, { state: 'unknown', reason: text(view?.reason || 'account_read_failed', 64), error: text(view?.error, 300) });
    const balance = view.issuer?.balance;
    if (!Number.isFinite(balance) || balance < 0) {
      issuerSeen.balance = null;
      if (beforeBurn) return remember(address, { state: 'unknown', reason: 'account_read_failed' });
    } else {
      noteIssuer(balance);
    }
    const facts = { balance: Number(view.balance) || 0, accountReserve: Number(view.account_reserve) || 0 };
    if (beforeBurn && issuerBelowMin()) {
      return remember(address, { state: 'refused', reason: 'issuer_balance_low', ...facts });
    }
    if (view.exists === true) {
      releaseWaitingItems(address);
      return rememberReady(address, facts);
    }
    if (!allowFunding) return remember(address, { state: 'unknown', reason: 'account_not_on_six', ...facts });
    const refusal = fundingRefusal(address, view);
    if (refusal) {
      log(`nft-migration-relay account ${address} not created: ${refusal}`);
      return remember(address, { state: 'refused', reason: refusal, ...facts });
    }
    remember(address, { state: 'funding', ...facts });
    store.recordFunding(address, { stage: 'started', amount: settings.fundingAmountAtoms || facts.accountReserve });
    const funded = await l1.fund(address, { amount: settings.fundingAmountAtoms, keepAtoms: settings.fundingKeepAtoms })
      .catch(error => ({ ok: false, reason: 'account_funding_failed', error: text(error?.message, 200) }));
    store.recordFunding(address, {
      stage: 'finished', ok: funded?.ok === true, reason: text(funded?.reason, 64), error: text(funded?.error, 300),
      txId: text(funded?.tx_id, 128), height: Number(funded?.height) || 0, amount: Number(funded?.amount) || 0,
    });
    if (funded?.ok === true && (funded.created || funded.already_exists)) {
      log(`nft-migration-relay account ${address} created with ${funded.amount ?? 'the reserve'} atoms at height ${funded.height ?? '?'}`);
      return ensureAccountNow(address, { beforeBurn, allowFunding: false });
    }
    const reason = text(funded?.reason || 'account_funding_failed', 64);
    log(`nft-migration-relay account ${address} funding failed: ${reason} ${text(funded?.error, 200)}`);
    return remember(address, { state: reason === 'funding_wallet_low' ? 'refused' : 'unknown', reason, error: text(funded?.error, 300), ...facts });
  }
  function publicAccount(address, state) {
    return { account: address, ready: state?.state === 'ready', state: state?.state || 'checking', reason: state?.reason || '',
      balance: state?.balance ?? null, accountReserve: state?.accountReserve ?? null };
  }
  // Task Node asks this before it lets a user sign or burn anything. Answers within
  // `accountWaitMs`; when the work takes longer the answer is "checking" or "funding" and Task Node asks again.
  async function account(body) {
    const address = text(body?.account, 64);
    if (!isL1Account(address)) throw Error('new_owner_account_invalid');
    const known = accountState.get(address);
    const pendingResult = known?.awaitingSubmit && now() - known.at < 30_000;
    if (known?.state === 'ready' && Number.isFinite(issuerSeen.balance) && !issuerBelowMin()
        && (body?.beforeSubmit ? pendingResult : now() - known.at < READY_TTL_MS)) {
      if (body?.beforeSubmit) known.awaitingSubmit = false;
      return publicAccount(address, known);
    }
    if (known?.state === 'refused' && now() - known.at < REFUSED_TTL_MS) return publicAccount(address, known);
    const task = enqueue(`account:${address}`, () => ensureAccountNow(address, { beforeBurn: true }), 0);
    let timer;
    const waited = new Promise(r => { timer = setTimeout(() => r(null), settings.accountWaitMs); });
    const answer = await Promise.race([task, waited]);
    clearTimeout(timer);
    if (answer) return publicAccount(address, answer);
    // A final check that outlasts the HTTP wait can deliver its result once on the next poll.
    if (body?.beforeSubmit) void task.then(result => {
      if (result?.ready && accountState.get(address) === result) result.awaitingSubmit = true;
    });
    const latest = accountState.get(address);
    return publicAccount(address, { ...latest, state: latest?.state === 'funding' ? 'funding' : 'checking', reason: '' });
  }

  // --- mints
  function parseJob(body) {
    const entry = body?.entry || {};
    const nftokenId = text(entry.nftokenId, 64).toUpperCase();
    if (!isTokenId(nftokenId)) throw Error('nft_token_id_invalid');
    if (!isL1Account(body?.newOwnerAccount)) throw Error('new_owner_account_invalid');
    const claim = Buffer.from(text(body?.claimEnvelopeBase64, 32768), 'base64');
    if (claim.length < 3000 || claim.length > 16384) throw Error('claim_envelope_invalid');
    const burnTxHash = text(body?.burnTxHash, 64).toUpperCase();
    if (!isTokenId(burnTxHash)) throw Error('burn_tx_hash_invalid');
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

  // A job rebuilt from the ledger for a retry. The claim is already recorded there (the burn was
  // checked against it), so only the NFT details are needed, and those only if metadata is not built yet.
  function jobFromLedger(item) {
    const saved = store.getJob(item.nftokenId);
    const entry = saved?.entry || (item.metadataUri && item.metadataHash
      ? { nftokenId: item.nftokenId, sourceChain: item.sourceChain || LEGACY_SOURCE_CHAIN, oldOwner: item.oldOwner, originalIssuer: item.oldOwner,
          originalUri: '', imageCid: '', title: '', description: '', attributes: [], mintTx: '', mintLedgerIndex: 0 }
      : null);
    if (!entry || !isL1Account(item.newOwnerAccount) || !item.claimHashHex) return null;
    return { nftokenId: item.nftokenId, newOwnerAccount: item.newOwnerAccount, claim: null, burnTxHash: item.burnTxHash || '', entry };
  }

  async function runJob(job) {
    const t = await connect({ oldChainWss: settings.oldChainWss, pinataKeysFile: settings.pinataKeysFile,
      l1Tool: settings.l1Tool, issuerWalletDir: settings.issuerWalletDir });
    try {
      const migrator = createBurnFirstNftMigrator({
        allowlist: { sourceChain: LEGACY_SOURCE_CHAIN, targetChainId: settings.chainId, targetCollectionId: settings.collectionId,
          migrationIssuerAccount: signer.account, cutoffLedgerIndex: 0, entries: [job.entry] },
        ledgerStore: store, targetChainId: settings.chainId, targetCollectionId: settings.collectionId,
        migrationIssuerSigner: signer, claimantAccount: job.newOwnerAccount, newOwnerAccount: job.newOwnerAccount,
        pinRawBlock: t.pinRawBlock, findOldChainBurn: t.findOldChainBurn, verifyOldChainBurn: t.verifyOldChainBurn,
        queryL1NftInfo: t.queryL1NftInfo, mintL1Nft: t.mintL1Nft, resolveImageDigest: t.resolveImageDigest,
        // Checked (and created if missing) right before every mint; this already runs inside the queue.
        ensureL1Account: owner => ensureAccountNow(owner),
        // No burnOldChainNft: this host never burns anything. The owner did, or nothing is minted.
      });
      const result = await migrator.migrateOne(job.nftokenId, { mode: 'burn_first', externalClaimEnvelopeBytes: job.claim, burnTxHash: job.burnTxHash });
      if (result?.ok === false) throw Error(result.error || 'migration_failed');
    } finally {
      await t.close();
    }
  }

  function backoffMs(attempts) {
    return Math.min(settings.retryMaxMs, settings.retryBaseMs * 2 ** Math.max(0, attempts - 1));
  }
  async function attempt(job) {
    try {
      await runJob(job);
      lastError.delete(job.nftokenId);
      const item = store.getItem(job.nftokenId);
      if (item && (item.lastError || item.attempts || item.nextRetryAt)) {
        store.saveItem(job.nftokenId, { lastError: '', lastReason: '', attempts: 0, nextRetryAt: null });
      }
    } catch (error) {
      const message = text(error?.message || error, 300);
      const item = store.getItem(job.nftokenId);
      if (!item) { lastError.set(job.nftokenId, message); return; }
      const attempts = (Number(item.attempts) || 0) + 1;
      const nextRetryAt = new Date(now() + backoffMs(attempts)).toISOString();
      store.saveItem(job.nftokenId, { lastError: message, lastReason: nftMigrationReasonCode(message), attempts,
        lastAttemptAt: new Date(now()).toISOString(), nextRetryAt });
      lastError.delete(job.nftokenId);
      log(`nft-migration-relay mint ${job.nftokenId} not finished (attempt ${attempts}): ${message.slice(0, 160)}; next try ${nextRetryAt}`);
    }
  }

  function start(body) {
    const job = parseJob(body);
    const item = store.getItem(job.nftokenId);
    // Keep what a later retry needs. A job whose burn this host already checked is never replaced.
    const savedJob = store.getJob(job.nftokenId);
    if (!savedJob || (!item?.burnValidated && savedJob.burnTxHash !== job.burnTxHash)) {
      store.saveJob(job.nftokenId, { entry: job.entry, newOwnerAccount: job.newOwnerAccount, burnTxHash: job.burnTxHash });
    }
    if (queued.has(job.nftokenId)) return { accepted: true, running: true };
    // A move this host is already retrying on its own keeps its pause; asking again does not skip it.
    if (item?.burnValidated && item.status !== 'minted' && item.nextRetryAt && Date.parse(item.nextRetryAt) > now()) {
      return { accepted: true, running: false, waiting: true, nextRetryAt: item.nextRetryAt };
    }
    lastError.delete(job.nftokenId);
    void enqueue(job.nftokenId, () => attempt(job));
    return { accepted: true, running: true };
  }

  // Burned (this host checked the burn) but not minted, not queued, and its pause is over.
  function retryCandidates() {
    return store.listItems()
      .filter(item => item.status !== 'minted' && item.burnValidated === true && !queued.has(item.nftokenId)
        && !store.isSerialUsed(item.targetNftId) && (!item.nextRetryAt || Date.parse(item.nextRetryAt) <= now()))
      .sort((a, b) => (Date.parse(a.nextRetryAt || a.updatedAt) || 0) - (Date.parse(b.nextRetryAt || b.updatedAt) || 0));
  }
  // One retry at a time, and only when nothing else is waiting.
  function retryTick() {
    if (stopping || busy || queue.length) return false;
    for (const item of retryCandidates()) {
      const job = jobFromLedger(item);
      if (!job) continue;
      void enqueue(item.nftokenId, () => attempt(job));
      return true;
    }
    return false;
  }
  const timer = settings.retryEnabled ? setInterval(retryTick, settings.retryTickMs) : null;
  timer?.unref?.();

  function status(body) {
    const nftokenId = text(body?.nftokenId, 64).toUpperCase();
    if (!isTokenId(nftokenId)) throw Error('nft_token_id_invalid');
    const item = store.getItem(nftokenId);
    const publicItem = item ? Object.fromEntries(['status', 'claimCid', 'claimHashHex', 'burnTxHash', 'burnLedgerIndex', 'metadataCid',
      'metadataUri', 'metadataHash', 'mintTxHash', 'mintedHeight', 'targetNftId', 'migratedSerial', 'newOwnerAccount', 'migrationIssuerAccount',
      'targetCollectionId', 'lastError', 'lastReason', 'attempts', 'lastAttemptAt', 'nextRetryAt'].filter(k => item[k] !== undefined && item[k] !== null).map(k => [k, item[k]])) : null;
    const error = lastError.get(nftokenId) || (item?.status !== 'minted' ? item?.lastError || '' : '');
    return { nftokenId, running: queued.has(nftokenId), error, reason: nftMigrationReasonCode(error), item: publicItem, issuer: signer.account,
      chainId: settings.chainId, collectionId: settings.collectionId };
  }

  function health() {
    const items = store.listItems();
    return {
      issuer: signer.account, funder: l1.funderAccount || '', issuerBalance: issuerSeen.balance, issuerBalanceAt: issuerSeen.at,
      issuerLow: Number.isFinite(issuerSeen.balance) && issuerSeen.balance < settings.issuerLowAtoms,
      queued: queue.length, busy, burnedNotMinted: items.filter(i => i.burnValidated === true && i.status !== 'minted').length,
      accountsFundedToday: store.fundingAccountsOnDay(today()).length, fundingDailyCap: settings.fundingDailyCap,
    };
  }

  // Graceful stop: take no new work, let the task in progress (a mint or an account) finish.
  async function stop() {
    stopping = true;
    if (timer) clearInterval(timer);
    if (busy) await new Promise(r => idleWaiters.push(r));
  }

  return { start, status, account, health, stop, retryTick, issuerAccount: signer.account, idle };
}
