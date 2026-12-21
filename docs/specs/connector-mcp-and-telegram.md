# Connect an Agent (CLI/MCP) & Telegram

[LIVE · Task Node v2](../../superstructure/connector-mcp-and-telegram/component.toml)

## Where this lives in the app

Settings → General offers Guide and Create token under Connect an agent. Create token opens `/connect`. The signed-in profile menu has a Telegram row. Linking depends on provider availability. [`src/features/settings/AppDialogs.jsx#GeneralSettings`](../../src/features/settings/AppDialogs.jsx) · [`src/app/App.jsx#App`](../../src/app/App.jsx) · [`src/features/settings/account-link-rows.jsx#TelegramProfileMenuRow`](../../src/features/settings/account-link-rows.jsx) · [`src/app/App.jsx#startTelegramLinkFromProfileMenu`](../../src/app/App.jsx)

## What users can do

The CLI package requires Node 22 or later. Its local prompts MCP uses device pairing and local prompt decryption. [`packages/tasknode-cli/package.json#engines`](../../packages/tasknode-cli/package.json) · [`packages/tasknode-cli/lib/prompt-mcp.mjs#servePromptMcp`](../../packages/tasknode-cli/lib/prompt-mcp.mjs) · [`packages/tasknode-cli/lib/prompt-device.mjs#pairPromptDevice`](../../packages/tasknode-cli/lib/prompt-device.mjs) · [`packages/tasknode-cli/lib/prompt-crypto.mjs#decryptPrompt`](../../packages/tasknode-cli/lib/prompt-crypto.mjs)

Terminal clients can request work, inspect tasks and submit evidence. Authorization requests and sessions are separate. Token lookup checks revocation and expiry, including idle expiry. [`server/tasknode-terminal-routes.js#handleTaskNodeTerminalRoute`](../../server/tasknode-terminal-routes.js) · [`server/db/migrations/118_terminal_auth.sql#terminal_sessions`](../../server/db/migrations/118_terminal_auth.sql) · [`server/repositories/terminal-auth.js#getTerminalSessionByToken`](../../server/repositories/terminal-auth.js)

A bearer token identifies a terminal session. It does not give the client the browser vault’s signing key. The research gateway authenticates `/api/research/v1/` with a separately issued Research API key. [`server/repositories/terminal-auth.js#getTerminalSessionByToken`](../../server/repositories/terminal-auth.js) · [`src/wallet-core.js#unlockEncryptedMnemonicVault`](../../src/wallet-core.js) · [`server/validator-research-routes.js#handleValidatorResearchRoute`](../../server/validator-research-routes.js) · [`server/repositories/research-gateway.js#authenticateResearchKey`](../../server/repositories/research-gateway.js)

## How it fits together (data layer, APIs & dependencies)

Remote MCP at `/mcp` dispatches tools through terminal handlers. An HTTP error from the handler sets `isError` in the tool result. [`server/tasknode-mcp.js#handleTaskNodeMcpRoute`](../../server/tasknode-mcp.js) · [`server/tasknode-mcp.js#callTool`](../../server/tasknode-mcp.js) · [`server/tasknode-mcp.js#handleMcp`](../../server/tasknode-mcp.js)

The Telegram webhook checks authorization. The bot filters duplicate update IDs in process and restricts linked account conversations to private chats. Migration 047 stores bot events. [`server/telegram-bot.js#handleTelegramBotRoute`](../../server/telegram-bot.js) · [`server/telegram-bot.js#markTelegramUpdate`](../../server/telegram-bot.js) · [`server/telegram-bot.js#processTelegramBotUpdate`](../../server/telegram-bot.js) · [`server/db/migrations/047_telegram_bot_events.sql#telegram_bot_events`](../../server/db/migrations/047_telegram_bot_events.sql)

## Terminal wallet access

`/api/terminal/tasknode/network-mode` reads and updates account preference. Task writes check wallet capabilities. L1 balance reads combine consensus PFT and owned FastPay objects. [`server/l1/terminal-l1-parity.js#handleTerminalNetworkModeRoute`](../../server/l1/terminal-l1-parity.js) · [`server/l1/terminal-l1-parity.js#guardTerminalTaskWrite`](../../server/l1/terminal-l1-parity.js) · [`server/l1/terminal-balance.js#fetchOptionDL1UnifiedBalance`](../../server/l1/terminal-balance.js)

## Migrations & Verification tests

### Migrations

- [`047_telegram_bot_events.sql`](../../server/db/migrations/047_telegram_bot_events.sql)
- [`070_agent_rate_limit_buckets.sql`](../../server/db/migrations/070_agent_rate_limit_buckets.sql)
- [`118_terminal_auth.sql`](../../server/db/migrations/118_terminal_auth.sql)
- [`124_terminal_sessions_persistent_until_revoked.sql`](../../server/db/migrations/124_terminal_sessions_persistent_until_revoked.sql)
- [`151_agent_device_sessions.sql`](../../server/db/migrations/151_agent_device_sessions.sql)

### Verification tests

- [`scripts/tasknode-cli-smoke.mjs`](../../scripts/tasknode-cli-smoke.mjs)
- [`scripts/tasknode-mcp-smoke.mjs`](../../scripts/tasknode-mcp-smoke.mjs)
- [`scripts/terminal-auth-repository-smoke.mjs`](../../scripts/terminal-auth-repository-smoke.mjs)
- [`server/l1/cli-mcp-l1-parity.test.mjs`](../../server/l1/cli-mcp-l1-parity.test.mjs)
- [`scripts/telegram-bot-webhook-smoke.mjs`](../../scripts/telegram-bot-webhook-smoke.mjs)
- [`reference_clients/python/tests/test_agent_client.py`](../../reference_clients/python/tests/test_agent_client.py)
