import { closePool } from "../server/db/pool.js";
import { previewDeathmarch } from "../server/deathmarch-worker.js";

try {
  if (process.argv.length !== 3 || process.argv[2] !== "--dry-run") {
    throw new Error("usage");
  }
  await previewDeathmarch();
} catch (error) {
  console.error(error.message === "usage" ? "Usage: node scripts/deathmarch-preview.mjs --dry-run" : "deathmarch_preview_failed");
  process.exitCode = 1;
} finally {
  await closePool();
}
