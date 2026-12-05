# Reading a Task Node tool response

A connector sends JSON-RPC messages to `POST /mcp`. A recognized tool runs the matching `/api/terminal/tasknode/*` route inside the same process. Read the HTTP status first. At HTTP 200, look for a JSON-RPC `error`. If the envelope has a `result` instead, inspect `result.isError` on tool calls. These rules describe revision `344abc6`.

| Request | Response |
| --- | --- |
| No valid account session | HTTP 401 with a bearer challenge pointing to resource metadata. The MCP handler stops before reading the message. |
| Authenticated notification with no ID | HTTP 202 with an empty body. |
| Supported `initialize` | HTTP 200 with the protocol version, server identity and tool capability. Use `tools/list` to fetch the catalog. |
| Unknown RPC method | HTTP 200 with JSON-RPC `error.code = -32601`. |
| `tools/call` names an unknown tool | HTTP 200 with JSON-RPC `error.code = -32602`. |
| Known tool omits a required argument | HTTP 200 with `result.isError = true`. The content names the missing fields. The terminal route never runs. |
| Known tool supplies required arguments | The connector checks the route's method, permissions and request-body rules, then captures the terminal response. An inner status of 400 or higher sets `result.isError = true`. |

For a misspelled tool name the response contains `{"error":{"code":-32602,"message":"Unknown tool: nope"}}`. For `tasknode_get_task` without an ID, it contains `{"result":{"isError":true}}` (other fields omitted). The first call failed at lookup. The second found the tool and failed its argument check.

Authentication and HTTP responses are in `server/tasknode-mcp.js:285-304`. RPC lookup and tool results are at `server/tasknode-mcp.js:262-282`. Argument checks and dispatch are at `server/tasknode-mcp.js:224-240`. The fixture checks the challenge, protocol version, tool listing and both error forms at `scripts/tasknode-mcp-smoke.mjs:44-49`, `:108-115` and `:123-127`. It checks the flag for a missing argument and the error text for an invalid request body. No test in those cases asserts the missing-field list, capabilities or the invalid-body flag. A later device-login case checks the server title at `scripts/tasknode-mcp-smoke.mjs:237`.

## Service level check for a connector client

Run `node scripts/tasknode-mcp-smoke.mjs` to start its local HTTP server and temporary account store. A working connector initializes, lists tools and returns the fixture account from `tasknode_status` with `isError = false` (`scripts/tasknode-mcp-smoke.mjs:117-120`).

For `tasknode_chat`, insufficient account credit gives an inner 402 with `chat_credit_required` (`server/product-chat-contracts.js:398-411`). An inner 503 means service unavailable. Both set the tool error flag. For `tasknode_request_task`, acceptance can precede a provider credit outage. Match the request ID in `tasknode_list_requests`: a queued request can be waiting for model credit. See `server/tasknode-mcp.js:104-125` and `scripts/taskgen-credit-outage-retry-smoke.mjs:118-128`. The smoke exercises a dry-run chat at `scripts/tasknode-mcp-smoke.mjs:121-122`. It does not exercise a funded model or an outage.
