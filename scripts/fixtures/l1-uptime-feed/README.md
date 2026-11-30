# Signed uptime feed fixtures

Read by `scripts/l1-uptime-feed.test.mjs`, `scripts/l1-uptime-freshness-vectors.test.mjs` and `scripts/l1-validator-access.test.mjs`.

| File | What it is |
| --- | --- |
| `postfiat-validator-uptime-v1.fixture.json`, `postfiat-observer-keyset-v1.fixture.json` | The contract fixture of postfiatl1v2 (`docs/specs/schemas/`), signed by the Python reference with public test keys. Stored here without whitespace; the content is the same. |
| `node-signed.feed.json`, `node-signed.keyset.json` | A feed three soak observers signed with `postfiat-node` on `postfiat-wan-devnet-2` on 27 November 2026. |
| `postfiat-validator-uptime-v1.freshness-vectors.json` | The 20 shared freshness vectors of postfiatl1v2 (`docs/specs/schemas/`), copied byte for byte from commit `37958f01d843feaec2e77e42ac62b02def70467c` (postfiatl1v2 pull request #363, branch `scale/uptime-two-fresh-observers`), sha256 `6868f7e1f9d629def008f61b3e3eb22fea474c69bc064f133ded3ce9338776fc`. Each vector is built on the contract fixture above and pins the outcome, the sha256 of the served array, and for a read feed the source observer of each row and the sha256 of the rows acted on; a refused vector pins its reason. Read by `scripts/l1-uptime-freshness-vectors.test.mjs`. |
| `devnet-lifecycle.feed.json`, `devnet-lifecycle.keyset.json` | The facts of the contract fixture under the devnet chain id, signed by `postfiat-node` with keys made for this fixture and thrown away. One validator in every state; read by `scripts/l1-validator-access-postgres-smoke.mjs`. |

When the contract fixture or the freshness vectors change in postfiatl1v2, copy them here again.
