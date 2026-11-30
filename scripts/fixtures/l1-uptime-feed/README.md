# Signed uptime feed fixtures

Read by `scripts/l1-uptime-feed.test.mjs`, `scripts/l1-uptime-freshness-vectors.test.mjs` and `scripts/l1-validator-access.test.mjs`.

| File | What it is |
| --- | --- |
| `postfiat-validator-uptime-v1.fixture.json`, `postfiat-observer-keyset-v1.fixture.json` | The contract fixture of postfiatl1v2 (`docs/specs/schemas/`), signed by the Python reference with public test keys. Stored here without whitespace; the content is the same. |
| `node-signed.feed.json`, `node-signed.keyset.json` | A feed three soak observers signed with `postfiat-node` on `postfiat-wan-devnet-2` on 27 November 2026. |
| `postfiat-validator-uptime-v1.freshness-vectors.json` | The 11 shared freshness vectors of postfiatl1v2 (`docs/specs/schemas/`), copied byte for byte from commit `2e9a5fdd3911e10164ced5a066778d3b75d87060` (postfiatl1v2 pull request #363), sha256 `fbe5b9cf5f8825d77c6a45b29f2b310b3e88877344ae4d4d0b242376c6d3210a`. Each vector is built on the contract fixture above. Read by `scripts/l1-uptime-freshness-vectors.test.mjs`. |
| `devnet-lifecycle.feed.json`, `devnet-lifecycle.keyset.json` | The facts of the contract fixture under the devnet chain id, signed by `postfiat-node` with keys made for this fixture and thrown away. One validator in every state; read by `scripts/l1-validator-access-postgres-smoke.mjs`. |

When the contract fixture or the freshness vectors change in postfiatl1v2, copy them here again.
