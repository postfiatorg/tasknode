# HTTP Security & Rate Limits

[LIVE · Task Node v2](../../superstructure/http-security-and-rate-limits/component.toml)

## Where this lives in the app

The L1 gateway handles `/api/l1/` requests separately. The main listener parses other request targets and applies its startup checks. In `routeApi`, the validator bundle and index viewer handlers run before the shared route policy. Trusted-proxy helpers resolve client IP, protocol and host. [`server/index.js#server`](../../server/index.js) · [`server/request-url.js#parseRequestUrl`](../../server/request-url.js) · [`server/trusted-proxy.js#clientIp`](../../server/trusted-proxy.js) · [`server/trusted-proxy.js#requestOriginFromBoundary`](../../server/trusted-proxy.js) · [`server/index.js#routeApi`](../../server/index.js) · [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js)

## Request outcomes

The shared boundary returns 403 when its origin check rejects a mutation. For a matched policy it checks the method, configured rate limit and authentication. Disallowed methods return 405 with an Allow header. [`server/server-http-boundary.js#crossOriginMutation`](../../server/server-http-boundary.js) · [`server/server-http-boundary.js#enforceRoutePolicy`](../../server/server-http-boundary.js) · [`server/route-auth.js#routeAuthenticationFailure`](../../server/route-auth.js)

Rate refusals return 429, a retry interval and limit headers. The limiter can key a request by authenticated client or the route’s request context. [`server/server-http-boundary.js#enforceRateLimit`](../../server/server-http-boundary.js)

## How it fits together (data layer, APIs & dependencies)

Mutation policies select a body contract by method and path. The boundary reads the payload with the contract’s size and schema limits. Validation errors include the affected field when available. [`server/route-policies.js#routeBodyPolicyForRequest`](../../server/route-policies.js) · [`server/server-http-boundary.js#enforceRoutePolicy`](../../server/server-http-boundary.js) · [`server/request-validation.js#readValidatedJson`](../../server/request-validation.js)

The shared limiter hashes bucket keys and updates PostgreSQL counters. Its readiness parameter defaults to database configuration. A false value raises 503 in production and selects memory otherwise. A query error without an HTTP status reaches the general 500 handler. [`server/rate-limit.js#checkRouteRateLimit`](../../server/rate-limit.js) · [`server/db/migrations/112_api_rate_limit_buckets.sql#api_rate_limit_buckets`](../../server/db/migrations/112_api_rate_limit_buckets.sql) · [`server/db/pool.js#databaseEnabled`](../../server/db/pool.js) · [`server/index.js#sendRequestFailure`](../../server/index.js)

Response helpers set security headers. Session cookies and static responses have separate builders. [`server/server-http-boundary.js#securityHeaders`](../../server/server-http-boundary.js) · [`server/server-http-boundary.js#sessionCookie`](../../server/server-http-boundary.js) · [`server/server-http-boundary.js#serveStatic`](../../server/server-http-boundary.js)

## Migrations & Verification tests

### Migrations

- [`112_api_rate_limit_buckets.sql`](../../server/db/migrations/112_api_rate_limit_buckets.sql)

### Verification tests

- [`scripts/request-url.test.mjs`](../../scripts/request-url.test.mjs)
- [`scripts/route-auth-policy-smoke.mjs`](../../scripts/route-auth-policy-smoke.mjs)
- [`scripts/request-validation-smoke.mjs`](../../scripts/request-validation-smoke.mjs)
- [`scripts/trusted-proxy-rate-limit-smoke.mjs`](../../scripts/trusted-proxy-rate-limit-smoke.mjs)
