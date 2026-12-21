# Task Node v2

[Product catalog](product.toml) · [Review priorities](priorities.toml) · [User guide](../docs/wiki/surfaces/user-guide.md)

Start with the surface a member uses. Follow `depends_on` from a component to
the capabilities it needs. Bare IDs refer to this repository. The
`postfiatl1v2:` prefix names an external protocol or service contract.
These edges show prerequisites. Callbacks, shared imports and observations
of another component's output need not create reverse edges.

## How to read a stage

- **LIVE** identifies the application's active path in the source and deployment configuration. It does not certify a running release, a current balance or a successful transaction.
- **HYBRID** identifies mixed storage, transport or chain support. Read the spec to see which side the browser uses and what the backend can verify.
- **CODE** identifies implemented flows whose infrastructure or end-to-end cutover still needs evidence.
- **LEGACY** identifies older paths such as XRPL-style PFTL operations. Nostr remains the current inbox transport. The catalog retains the legacy stage for individual paths even though no component is wholly legacy.

Fly enables L1 alongside legacy services. A network preference selects the
wallet experience. It does not move funds or change the chain recorded on an
existing task. Account data, IPFS blocks and chain receipts require separate
checks. The specs describe the source snapshot and do not claim a live probe.

## Component guide

The 25 components follow the five layers in [product.toml](product.toml).
Each spec starts with its entry points. Source links use `path#symbol`.
Each link or group of links supports the preceding paragraph. SQL table
names and configuration keys serve as symbols outside application code.
The migration and test lists are file indexes.
The [app shell](../src/app/App.jsx), [route helpers](../src/app/app-shell-shared.jsx)
and [built-in extensions](../src/extensions/builtins.jsx) define navigation.
A deep link can open the same view as a button without being the URL the
button writes. Settings and wallet tabs also use local state.

### Core App Surfaces

- [App Shell & Router](../docs/specs/app-shell-and-router.md) · [manifest](app-shell-and-router/component.toml)
- [Extensions Registry](../docs/specs/extensions-registry.md) · [manifest](extensions-registry/component.toml)
- [Appearance](../docs/specs/appearance.md) · [manifest](appearance/component.toml)
- [Chat (Personalities, Modes & Tools)](../docs/specs/assistant-chat.md) · [manifest](assistant-chat/component.toml)
- [Tasks & Rewards](../docs/specs/tasks-and-rewards.md) · [manifest](tasks-and-rewards/component.toml)
- [Context Doc](../docs/specs/context-doc.md) · [manifest](context-doc/component.toml)
- [Docs](../docs/specs/documents-and-prompts.md) · [manifest](documents-and-prompts/component.toml)
- [Hive, Hive Chat & Governance](../docs/specs/hive-and-governance.md) · [manifest](hive-and-governance/component.toml)

### Community, Profile, Messaging & Research

- [Leaderboard & Directory](../docs/specs/leaderboard-and-directory.md) · [manifest](leaderboard-and-directory/component.toml)
- [Profile, Daily Airdrop & Portrait NFTs](../docs/specs/profile-and-nfts.md) · [manifest](profile-and-nfts/component.toml)
- [Finance Hub & Validator Research](../docs/specs/finance-hub-and-research.md) · [manifest](finance-hub-and-research/component.toml)
- [Messages & pf.msg.v1 Protocol](../docs/specs/messages-and-pq-protocol.md) · [manifest](messages-and-pq-protocol/component.toml)
- [Memory, Team & Help](../docs/specs/memory-and-team.md) · [manifest](memory-and-team/component.toml)

### Wallet, FastPay, NAVCoins & Bridges

- [Wallet (L1 FastPay & Legacy)](../docs/specs/l1-wallet-and-fastpay.md) · [manifest](l1-wallet-and-fastpay/component.toml)
- [NAVCoins (Gallery, Market & Cash In)](../docs/specs/navcoin-markets.md) · [manifest](navcoin-markets/component.toml)
- [Deposit & Withdraw (Solana & EVM Bridges)](../docs/specs/solana-and-evm-bridges.md) · [manifest](solana-and-evm-bridges/component.toml)

### Data Layer, Chain Replay & Auth

- [Realtime & App State Cache](../docs/specs/realtime-and-app-state.md) · [manifest](realtime-and-app-state/component.toml)
- [Accounts, Settings & Auth–Wallet Boundary](../docs/specs/accounts-and-auth.md) · [manifest](accounts-and-auth/component.toml)
- [PostgreSQL, Runtime Store & IPFS](../docs/specs/postgres-and-runtime-store.md) · [manifest](postgres-and-runtime-store/component.toml)
- [Chain Gateway, History Port & Replay](../docs/specs/chain-replay-and-indexers.md) · [manifest](chain-replay-and-indexers/component.toml)

### Agents, AI Gateway & Platform Ops

- [Semantic Classifier & Prompt Registry](../docs/specs/semantic-classifier-and-prompt-registry.md) · [manifest](semantic-classifier-and-prompt-registry/component.toml)
- [HTTP Security & Rate Limits](../docs/specs/http-security-and-rate-limits.md) · [manifest](http-security-and-rate-limits/component.toml)
- [Connect an Agent (CLI/MCP) & Telegram](../docs/specs/connector-mcp-and-telegram.md) · [manifest](connector-mcp-and-telegram/component.toml)
- [AI Gateway, Credits & Billing](../docs/specs/ai-inference-and-billing.md) · [manifest](ai-inference-and-billing/component.toml)
- [Fly Deployment & System Status](../docs/specs/deployment-and-status.md) · [manifest](deployment-and-status/component.toml)

## Ownership and assurance

Each tracked file has exactly one owner. Use literal files or directories
under `[code].paths` for implementation, tests, migrations, specs and operating
files. A migration stays together even when multiple features use its tables.
Product-wide shared files are listed individually in `shared_paths`. A manifest
and its audit files belong to their enclosing component automatically.
Documentation and verification references can point across ownership boundaries.

The 16 core components require independent fact checks. Components with
higher financial or cryptographic risk also require code review. The
`proof_not_applicable` rationale explains the limits of the evidence.
The empty marker in each core audit directory preserves its location.
Only independent reviews can supply audit records. Neither a test result
nor a writing score counts as an audit.

The manifests link all 21 surface guides and 53 architecture pages through `[[docs]]`. Help uses a separate public allowlist. A catalog link does not publish an article in Help.

Stage additions first so the checker sees the same index as CI.

```sh
python3 -B scripts/test-check-superstructure.py
python3 -B scripts/test-component-ownership.py
scripts/check-superstructure
node scripts/check-file-size.mjs
git diff --cached --check
gitleaks git "$PWD" --staged --config .gitleaks.toml --redact --no-banner
```

The full-history CI job reports missing assurance without blocking on it.
Structural errors still fail. Review the individual gaps before enabling
strict assurance checks. The checker, KPI module and upstream tests derive
from [postfiatl1v2 at 19d6de1](https://github.com/postfiatorg/postfiatl1v2/tree/19d6de1ee57d0e373f4ec3d6527b7abdc6e96a8b).
The Task Node adaptation checks Git ownership and permits empty audit markers.
See the [license notice](../THIRD_PARTY_NOTICES.md).
