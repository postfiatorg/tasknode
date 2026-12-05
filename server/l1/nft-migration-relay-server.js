// A small loopback listener for the NFT migration relay, run as its own service on the relay
// host and mounted under /nft on the same public origin as the L1 relay. It shares the relay's
// bearer credential. Keeping it separate means the wallet relay is not restarted or changed.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createNftMigrationRelay, nftMigrationRelaySettings } from './nft-migration-relay.js';

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

async function readJson(req, maxBytes = 65536) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function createNftMigrationRelayServer(env = process.env, injected = null) {
  const token = String(env.L1_RELAY_TOKEN || '');
  if (token.length < 32) throw Error('NFT migration relay credential unavailable');
  const settings = injected ? null : nftMigrationRelaySettings(env);
  if (!injected && !settings) throw Error('NFT migration relay is not enabled');
  const migration = injected || createNftMigrationRelay(settings);
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = req => {
    const supplied = Buffer.from(String(req.headers.authorization || ''));
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };
  const server = createServer((req, res) => {
    if (!authorized(req)) { json(res, 401, { error: 'relay_auth_required' }); return; }
    if (req.url === '/nft/health' && req.method === 'GET') {
      json(res, 200, { ok: true, issuer: migration.issuerAccount, ...(typeof migration.health === 'function' ? migration.health() : {}) });
      return;
    }
    if (['/nft/migrate', '/nft/status', '/nft/account'].includes(req.url) && req.method === 'POST') {
      void (async () => {
        const body = await readJson(req);
        // /nft/account: does the new owner's account exist (and is it being created)? Asked before any burn.
        const result = req.url === '/nft/migrate' ? migration.start(body)
          : req.url === '/nft/account' ? await migration.account(body)
            : migration.status(body);
        json(res, req.url === '/nft/migrate' ? 202 : 200, { ok: true, ...result });
      })().catch(error => { if (!res.headersSent) json(res, 400, { error: 'relay_nft_request_invalid', reason: String(error?.message || '').slice(0, 80) }); else res.destroy(); });
      return;
    }
    json(res, 404, { error: 'relay_route_not_found' });
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  server.migration = migration;
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.NFT_MIGRATION_RELAY_PORT || 8872);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid NFT migration relay port');
  const server = createNftMigrationRelayServer();
  server.listen(port, '127.0.0.1', () => console.log('NFT migration relay listening on loopback'));
  // A restart never cuts a mint or an account creation in half: stop taking requests, let the
  // task in progress finish, then exit. The unit gives it time (TimeoutStopSec) and signals only
  // this process (KillMode=mixed), so the chain tool it is running is not killed under it.
  let stopping = false;
  const shutdown = signal => {
    if (stopping) return;
    stopping = true;
    console.log(`NFT migration relay stopping on ${signal}: finishing the task in progress`);
    server.close();
    void server.migration.stop().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
