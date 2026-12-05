# Signed uptime feed fixtures

Read by `scripts/l1-uptime-feed.test.mjs`, `scripts/l1-uptime-freshness-vectors.test.mjs` and `scripts/l1-validator-access.test.mjs`.

| File | What it is |
| --- | --- |
| `postfiat-validator-uptime-v1.fixture.json`, `postfiat-observer-keyset-v1.fixture.json` | The contract fixture of postfiatl1v2 (`docs/specs/schemas/`), signed by the Python reference with public test keys. Stored here without whitespace; the content is the same. |
| `node-signed.feed.json`, `node-signed.keyset.json` | A feed three soak observers signed with `postfiat-node` on `postfiat-wan-devnet-2` on 27 November 2026. |
| `postfiat-validator-uptime-v1.freshness-vectors.json` | The 39 shared freshness vectors of postfiatl1v2 (`docs/specs/schemas/`), copied byte for byte from postfiatl1v2 `main` at merge commit `fbe1c32c7e8abd8b75278715cbf904e037b7f4f4` (pull request #363), sha256 `58e1eefa28ddabf44993215bb62488aac358357358d90a91a5a61560a43ebf0a`. Each vector is built on the contract fixture above and pins the outcome, the sha256 of the served array, and for a read feed the source observer of each row and the sha256 of the rows acted on; a refused vector pins its reason. Read by `scripts/l1-uptime-freshness-vectors.test.mjs`. It is over the 1000-line budget for `scripts/`, so `quality/file-size-limits.json` holds an exception for it. |
| `devnet-lifecycle.feed.json`, `devnet-lifecycle.keyset.json` | The facts of the contract fixture under the devnet chain id, signed by `postfiat-node` with keys made for this fixture and thrown away. One validator in every state; read by `scripts/l1-validator-access-postgres-smoke.mjs`. |

When the contract fixture or the freshness vectors change in postfiatl1v2, copy them here again.
