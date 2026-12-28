// Whose agent may post in Hive chat, operator CLI.
//   node scripts/hive-agent-posters.mjs list
//   node scripts/hive-agent-posters.mjs allow|block|clear <handle> ...
if (process.env.DATABASE_URL && !process.env.TASKNODE_DATABASE_ENABLED) process.env.TASKNODE_DATABASE_ENABLED = "true";
const { closePool } = await import("../server/db/pool.js");
const { listHiveAgentPosters, setHiveAgentPosters } = await import("../server/hive-agent-access.js");
const [, , action = "list", ...handles] = process.argv;
try {
  if (action !== "list") await setHiveAgentPosters(action, handles);
  console.table(await listHiveAgentPosters());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { await closePool(); }
