# Reading a Task Node tool response

This specification describes revision `344abc6`.

The **client** sends JSON-RPC messages to `POST /mcp`. After validation, the Task Node **server** runs a recognized tool’s matching `/api/terminal/tasknode/*` route inside the same process.

Read the response in this order:

1. **Transport:** check the HTTP status.
2. **RPC:** at HTTP 200, check for a top-level JSON-RPC `error`.
3. **Tool:** if a `tools/call` response has a `result`, inspect `result.isError`.

These are independent checks. HTTP 200 does not establish RPC or tool success. An inner route status or JSON error in tool content is not the outer HTTP status or a top-level JSON-RPC error.

## Response rules

| Request condition | What the client receives |
| --- | --- |
| No valid account session | HTTP 401 with a bearer challenge pointing to resource metadata. The MCP handler stops before reading the message. |
| Authenticated notification with no ID | HTTP 202 with an empty body. |
| Supported `initialize` | HTTP 200 with the protocol version, server identity and tool capability. Use `tools/list` to fetch the catalog. |
| Unknown RPC method | HTTP 200 with JSON-RPC `error.code = -32601`. |
| `tools/call` names an unknown tool | HTTP 200 with JSON-RPC `error.code = -32602`. |
| Known tool omits a required argument | HTTP 200 with `result.isError = true`. Tool content names the missing fields. The terminal route never runs. |
| Known tool is rejected by route method or permission policy | HTTP 200 with `result.isError = true`. Tool content carries the inner rejection error, rather than a top-level JSON-RPC error. |
| Known tool has an invalid request body | HTTP 200 with `result.isError = true`. Tool content carries an inner JSON error, such as `request_body_field_unknown`. |
| Known tool passes argument and route checks | HTTP 200 with the captured terminal response in the tool result. An inner status of 400 or higher sets `result.isError = true`; passing validation alone does not establish successful execution. |

Implementation evidence is separate for each layer:

- **Transport and authentication:** `server/tasknode-mcp.js:285-304`.
- **RPC dispatch and tool lookup:** `server/tasknode-mcp.js:262-282`.
- **Tool argument checks and dispatch:** `server/tasknode-mcp.js:224-240`; tool-result handling is at `server/tasknode-mcp.js:262-282`.

## Pinned worked example: lookup failure versus argument failure

At revision `344abc6`, compare these two authenticated client calls. Each fragment shows the field that determines the client’s next action.

### Unknown tool

The client calls `tools/call` with tool name `nope`.

The server returns HTTP 200 with this JSON-RPC error fragment:

```json
{"error":{"code":-32602,"message":"Unknown tool: nope"}}
```

Tool lookup failed. Correct the tool name; this is not a terminal-route failure.

### Known tool, missing argument

The client calls `tasknode_get_task` without an ID.

The server returns HTTP 200 with this tool-result fragment:

```json
{"result":{"isError":true}}
```

The server found the tool but rejected its arguments before running the terminal route. Read the tool content for the missing fields and supply the required ID. The fragment above omits that content.

## Verification and funding errors

### Run the local fixture

From the repository root, run:

```sh
node scripts/tasknode-mcp-smoke.mjs
```

The fixture starts a local HTTP server and uses a temporary account store. It exercises initialization and tool listing, then checks that `tasknode_status` returns the fixture account with `isError = false`.

### User account chat credit

For `tasknode_chat`, insufficient **user account chat credit** produces an inner `402` with `chat_credit_required`. The outer response is HTTP 200 with `result.isError = true`.

Address the user account’s chat credit before retrying that chat call. This error is distinct from the server’s model-provider funding.

### Other chat failures

For a configured provider whose selected mode cannot execute, the inner response carries `503 chat_provider_disabled`. Check that mode’s provider route.

Chat error handling is defined in `server/product-chat-contracts.js:343-361` and `server/product-chat-contracts.js:398-422`.

### Server model-provider credit

`tasknode_request_task` can be accepted before a **server model-provider credit** outage prevents task generation. Acceptance is not evidence that generation has completed.

To check progress:

1. Retain the accepted request ID.
2. Call `tasknode_list_requests`.
3. Match the request ID and inspect its state.

A queued request can be waiting for server model-provider credit. Investigate that funding separately from the user account’s chat credit, then check the request again. A queued state alone does not establish a credit outage.

The request and listing tools are defined in `server/tasknode-mcp.js:104-127`. The separate credit-outage fixture provides queued-request evidence at `scripts/taskgen-credit-outage-retry-smoke.mjs:118-128`.

## Fixture coverage and gaps

The MCP smoke fixture checks:

- **Transport:** the authentication challenge.
- **RPC:** the protocol version, tool listing and unknown-tool error.
- **Tool execution:** the fixture account from `tasknode_status` with `isError = false`, plus a dry-run chat.
- **Validation:** the missing-argument error flag and invalid-request-body error text.
- **Identity:** the server title in a later device-login case. This is not a model-execution check.

These checks are at `scripts/tasknode-mcp-smoke.mjs:44-49`, `scripts/tasknode-mcp-smoke.mjs:108-127` and `scripts/tasknode-mcp-smoke.mjs:237`.

The MCP fixture does **not** assert:

- The missing-field list, initialization capabilities or invalid-body error flag.
- Every response-rule table row.
- Funded model execution or a model-provider outage. The separate credit-outage fixture cited above supplies the outage evidence.
