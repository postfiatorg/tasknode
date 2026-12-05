# What an MCP response tells the caller

A Task Node connector can receive HTTP 200 and still have no usable answer. For a tool call, inspect the HTTP status, then the JSON-RPC envelope, then the tool result. The table follows the request in that order at revision `344abc6`. Each test reference is a line in `scripts/tasknode-mcp-smoke.mjs`.

| Rule and input | HTTP | What the client receives | Implementation | Test |
| --- | --- | --- | --- | --- |
| 1. No authenticated account | 401 | A challenge points the client to the MCP resource metadata. Processing stops before the RPC body is read. | `server/tasknode-mcp.js:285-294` | Lines 45–49 |
| 2. Authenticated notification with no ID | 202 | Empty body. The client need not wait for a result. | `server/tasknode-mcp.js:294-298` | Line 111 |
| 3. Supported initialize request | 200 | The requested protocol version, server identity and tool capability. A subsequent tools/list returns the catalog. | `server/tasknode-mcp.js:262-275` | Lines 109–115 |
| 4. Unknown method or unknown tool name | 200 | JSON-RPC error. Unknown method is −32601. Unknown tool is −32602. | `server/tasknode-mcp.js:275-282` and `:300-303` | Lines 126–127 |
| 5. Known tool missing a required argument | 200 | Tool result with `isError: true`. The inner response identifies the missing fields before dispatch. | `server/tasknode-mcp.js:224-227` and `:275-280` | Line 123 |
| 6. Known tool with arguments | 200 on normal RPC dispatch | The handler applies the terminal route's policy and passes permitted calls to its handler. An inner status of 400 or above sets `isError`. On a successful status lookup, the result identifies the session's account. | `server/tasknode-mcp.js:227-240` and `:275-280` | Lines 117–120 and 124–125 |

## Service level

Count the connector as up for a fixture user when it initializes, lists the status tool, and that tool returns the expected fixture account with `isError: false`. The smoke test exercises all three steps with its own session. A 401 stops the request at authentication. After a successful initialize, an unknown tool appears as JSON-RPC error −32602. A missing argument appears in the tool result with `isError: true` before dispatch. A rejected request body also sets `isError: true`, but its content identifies the terminal handler’s validation error. The fixture exercises all three at lines 123–127.
