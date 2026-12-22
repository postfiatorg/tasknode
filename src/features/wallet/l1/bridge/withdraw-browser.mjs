// Run with the same headless Chrome and CDP driver as the repo's other browser checks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'vite';
import { browserFixture } from '../../../../../scripts/browser-fixture-driver.mjs';
import { registerL1Gateway } from '../../../../../server/l1/gateway.js';
import { burn, ready, recipient, signature } from './withdraw-fixtures.mjs';

const json = (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
const posts = [];
let stage, hints = {}, open = false, epoch = ready.epoch;
const payout = createServer(async (req, res) => {
  // Also the stub Solana RPC: the recipient has no account yet, which is a fresh wallet.
  if (req.method === 'POST' && req.url === '/') return json(res, 200, { jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: null } });
  if (req.url === '/solana/withdrawals/readiness') return json(res, open ? 200 : 503, open ? { ...ready, epoch, phase: 'checkpoint', eta_minutes: 24 } : { ok: false, ready: false, code: 'prover_offline', message: 'private' });
  if (req.method === 'POST' && req.url === '/solana/withdrawals') {
    const chunks = []; for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks));
    if (JSON.stringify(body) !== JSON.stringify({ burn_tx_id: burn })) return json(res, 400, { error: 'bad burn' });
    posts.push(body);
    // The worker accepted the job but the gateway lost its acknowledgement.
    stage = 'queued';
    return json(res, 502, { error: 'Payout acknowledgement unavailable.' });
  } else if (req.url !== '/solana/withdrawals/' + burn || !stage) return json(res, 404, { error: 'unknown burn' });
  json(res, req.method === 'POST' && stage !== 'paid' ? 202 : 200, { burn_tx_id: burn, stage: stage === 'checking' ? 'paying' : stage, reconciling: stage === 'checking', detail: null,
    error: stage === 'failed' ? 'Proof worker offline.' : null, amount_atoms: '20000', recipient,
    ...hints, burn_height: 101, solana_tx: stage === 'paid' ? signature : null });
});

// The L1 read the gateway uses to check that the burn is this wallet's accepted burn.
const chain = createTcpServer(socket => socket.once('data', chunk => {
  const { id, method, params } = JSON.parse(String(chunk).split('\n')[0]);
  const row = { tx_id: burn, transaction_kind: 'vault_bridge_burn_to_redeem', from: 'pf' + '1'.repeat(64), accepted: true };
  socket.end(JSON.stringify({ ok: method === 'tx' && params.tx_id === burn, id,
    result: { tx_id: burn, confirmed: true, receipt: { tx_id: burn, accepted: true }, transaction_rows: [row] } }) + '\n');
}));
const artifacts = join(process.cwd(), 'artifacts', 'solana-withdrawal');
await mkdir(artifacts, { recursive: true });
const profile = await mkdtemp(join(artifacts, 'profile-'));
let server, gateway, chrome, browser;
try {
  payout.listen(0, '127.0.0.1'); await once(payout, 'listening');
  chain.listen(0, '127.0.0.1'); await once(chain, 'listening');
  const { output } = await build({ configFile: false, logLevel: 'warn', build: { write: false,
    rolldownOptions: { input: 'src/features/wallet/l1/bridge/withdraw-fixture.jsx' } } });
  const entry = output.find(asset => asset.isEntry).fileName;
  const styles = output.filter(asset => asset.fileName.endsWith('.css'))
    .map(asset => `<link rel="stylesheet" href="/${asset.fileName}">`).join('');
  server = createServer((req, res) => {
    if (req.url === '/fixture') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${styles}
        <style>body{margin:0;background:var(--tn-bg)}</style><body class="app-shell" data-l1><div class="l1w" id="root"></div><script type="module" src="/${entry}"></script>`);
      return;
    }
    const asset = output.find(item => '/' + item.fileName === req.url);
    if (!asset) return json(res, 404, {});
    res.setHeader('Content-Type', asset.type === 'chunk' ? 'text/javascript' : 'text/css');
    res.end(asset.code ?? asset.source);
  });
  const claims = new Set();
  const getWithdrawalStore = () => ({
    ready: async () => {},
    linked: async () => ({ status: 'linked', l1Address: 'pf' + '1'.repeat(64) }),
    allow: async () => true,
    claim: async id => !claims.has(id) && Boolean(claims.add(id)),
  });
  gateway = registerL1Gateway(server, { getWithdrawalStore, env: { TASKNODE_L1_ENABLED: 'true', L1_SOLANA_WITHDRAWALS_ENABLED: 'true', L1_SOLANA_READINESS_FRESH_MS: '0',
    L1_SOLANA_WITHDRAW_SERVICE_URL: 'http://127.0.0.1:' + payout.address().port, L1_SOLANA_RPC_URL: 'http://127.0.0.1:' + payout.address().port,
    L1_HISTORY_RPC_URL: 'tcp://127.0.0.1:' + chain.address().port },
    getSession: async () => ({ accountId: 'fixture', authenticated: true }), cookieValue: () => '', json,
    readJson: async req => { const chunks = []; for await (const part of req) chunks.push(part); return JSON.parse(Buffer.concat(chunks)); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  chrome = spawn(process.env.CHROME_BIN || 'google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  const chromeExit = once(chrome, 'exit');
  const port = await Promise.race([chromeExit.then(() => { throw Error('Chrome exited before startup'); }), (async () => {
    for (let i = 0; i < 100; i++) {
      try { return Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch { await delay(100); }
    }
    throw Error('Chrome did not start');
  })()]);
  browser = await browserFixture({ port });
  const page = await browser.page({ url: 'http://127.0.0.1:' + server.address().port + '/fixture',
    intercept: req => req.url.endsWith('/api/l1/bridge/withdrawals/readiness') ? { body: { ok: true, ready: true, series_asset_id: '9'.repeat(96) } } : null });
  async function screenshots(name) {
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      await page.command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
      assert.equal(await page.evaluate('document.documentElement.scrollWidth'), width);
      const { data } = await page.command('Page.captureScreenshot', { captureBeyondViewport: true });
      await writeFile(join(artifacts, name + '-' + width + '.png'), Buffer.from(data, 'base64'));
    }
  }
  const visible = text => page.until(`document.body?.innerText.includes(${JSON.stringify(text)})`);
  async function click(text) {
    const find = `[...document.querySelectorAll('button')].find(b => b.offsetWidth && b.textContent === ${JSON.stringify(text)} && !b.disabled)`;
    await page.until(find + ' !== undefined'); await page.evaluate(find + '.click()');
  }
  const reload = async () => {
    const previous = await page.evaluate('performance.timeOrigin');
    await page.command('Page.reload');
    await page.until(`performance.timeOrigin !== ${previous} && document.readyState === 'complete'`);
  };
  const select = async () => {
    const radio = `document.querySelector('[aria-label="Withdraw to Solana"]')`;
    await page.until(`!!${radio}`); await page.evaluate(radio + '.click()');
  };
  await visible('Available from Ethereum deposits'); await select();
  await visible('withdrawal service is offline');
  await screenshots('closed');
  open = true;
  await reload(); await select(); await visible('You can withdraw up to');
  assert.match(await page.evaluate('document.body.innerText'), /0\.02/);
  await click('Use my Phantom address');
  await page.evaluate(`const input = document.querySelector('[aria-label="Solana USDC withdrawal"] input[inputmode="decimal"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '.02');
    input.dispatchEvent(new Event('input', { bubbles: true }));`);
  epoch++;
  await click('Review withdrawal'); await visible('You receive on Solana');
  assert.equal(await page.evaluate('window.quoted.operation.epoch'), epoch);
  assert.equal(await page.evaluate('window.quoted.operation.destination_ref'), ready.destination_prefix + '00'.repeat(32));
  epoch++;
  await click('Confirm and burn'); await visible('The reserve changed.');
  assert.equal(await page.evaluate('localStorage.getItem("test-signatures")'), null);
  await click('Review withdrawal'); await visible('You receive on Solana');
  await visible('About 24 minutes');
  await screenshots('review');
  await click('Confirm and burn'); await visible('We couldn’t check this payout');
  await visible('Your withdrawal is recorded. Do not burn again.');
  assert.doesNotMatch(await page.evaluate('document.body.innerText'), /acknowledgement/);
  await reload(); await visible('Withdrawal queued');
  await visible('About 24 minutes remaining.');
  await visible('Your withdrawal is recorded. Do not burn again.');
  hints = { code: 'prover_offline' };
  await reload(); await visible('stays queued');
  assert.doesNotMatch(await page.evaluate('document.body.innerText'), /remaining|later than expected/);
  await screenshots('offline');
  hints = { phase: 'confirming', eta_minutes: 13 };
  await reload(); await visible('Waiting for checkpoint confirmation'); await visible('About 13 minutes remaining.');
  hints = {};
  const steps = 'document.querySelectorAll(\'[aria-label="Solana withdrawal stages"] li\')';
  assert.deepEqual(await page.evaluate(`[...${steps}].map(row => row.querySelector('b').textContent)`), ['Burn accepted', 'Proof', 'Payout', 'Settled']);
  stage = 'proving'; await reload(); await visible('Building the payout proof');
  assert.equal(await page.evaluate(`${steps}[1].classList.contains('is-running')`), true);
  await visible('About 13 minutes remaining.');
  await screenshots('proving');
  await page.evaluate(`const key = 'l1-withdrawal:solana:estimate:${burn}';
    const estimate = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...estimate, at: Date.now() - 14 * 60000 }));`);
  await reload(); await visible('later than expected');
  await screenshots('late');
  stage = 'failed'; await visible('Payout stopped');
  assert.doesNotMatch(await page.evaluate('document.body.innerText'), /Proof worker offline/);
  stage = 'queued'; await click('Check payout status'); await visible('Withdrawal queued');
  for (const [next, label] of [['reading', 'Reading your burn'], ['paying', 'Sending USDC on Solana'], ['checking', 'Checking your Solana payout']]) {
    stage = next; await visible(label);
  }
  await visible('Do not burn again');
  assert.equal(await page.evaluate(`${steps}[2].classList.contains('is-running')`), true);
  assert.equal(await page.evaluate('document.querySelectorAll(\'[href*="explorer.solana.com"]\').length'), 0);
  const balance = 'document.querySelector(".l1-home .l1-asset-val .l1-amt")?.textContent';
  const history = 'document.querySelectorAll(".l1-activity-list")';
  await page.evaluate('window.openWalletViews()');
  await page.until(`${balance} === "0.00"`);
  await page.evaluate('window.finishDeposit()');
  await page.until(`${balance} === "0.03" && ${history}.length === 2 && [...${history}].every(list => list.textContent.includes("Deposit from Solana"))`);
  await page.evaluate('window.finishBurn()');
  stage = 'paid'; await visible('USDC paid on Solana'); await visible('Checking settlement on Post Fiat');
  await page.until(`${balance} === "0.01" && [...${history}].every(list => list.firstChild.textContent.includes("Withdrawal to Solana"))`);
  assert.equal(await page.evaluate(`${steps}[3].classList.contains('is-pending')`), true);
  assert.equal(await page.evaluate('document.querySelector(".l1-notice.is-success [data-unit=USDC]").textContent'), '0.02');
  assert.equal(await page.evaluate('document.querySelector(".l1-notice.is-success a").textContent'), signature);
  await page.evaluate('window.settled = true');
  await visible('Settled on Post Fiat.');
  assert.equal(await page.evaluate(`[...${steps}].every(row => row.classList.contains('is-complete'))`), true);
  assert.equal(await page.evaluate('document.querySelector(\'a[href*="explorer.solana.com"]\').href'), 'https://explorer.solana.com/tx/' + signature);
  assert.equal(await page.evaluate('localStorage.getItem("test-signatures")'), '1');
  assert.deepEqual(posts, [{ burn_tx_id: burn }]);
  console.log('Solana withdrawal browser passed: paused, review, one signature, one payout POST, recovery, reconciliation, linked paid receipt, settlement and automatic deposit/withdrawal refresh.');
} finally {
  await browser?.close();
  if (chrome && chrome.exitCode === null && chrome.pid) { const stopped = once(chrome, 'exit'); chrome.kill(); await stopped; }
  gateway?.close(); if (server) await new Promise(resolve => server.close(resolve)); await new Promise(resolve => payout.close(resolve)); chain.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
