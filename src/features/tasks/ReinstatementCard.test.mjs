import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transformWithOxc } from "vite";
import { REACT } from "../wallet/l1/bridge/react-harness.mjs";

const source = await readFile(new URL("./ReinstatementCard.jsx", import.meta.url), "utf8");
const { code } = await transformWithOxc(source, "ReinstatementCard.jsx", { jsx: { runtime: "automatic" } });
const moduleUrl = body => "data:text/javascript," + encodeURIComponent(body);
const hooks = moduleUrl(REACT);
const react = await import(hooks);
const imports = { react: hooks, "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"), "./reinstatement.css": moduleUrl("") };

async function card(entry, view = "tasks") {
  const modules = { ...imports, "../../api.js": moduleUrl(`export async function requestJson() { return ${JSON.stringify({ ok: true, body: { entry } })}; }`) };
  const { ReinstatementCard } = await import(moduleUrl(code.replace(/import (?:.*? from )?"([^"]+)"/g, (line, name) => line.replace(name, modules[name]))));
  const listeners = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    react.render(ReinstatementCard, { view });
    await new Promise(resolve => setImmediate(resolve));
    return renderToStaticMarkup(react.render(ReinstatementCard, { view }));
  } finally {
    react.unmount();
    globalThis.window = listeners;
  }
}

const now = "2026-12-27T12:00:00Z";
const active = { id: "blk", status: "active", stage: "waiting", reason: "Fixture", created_at: now, server_time: now, eligible_at: "2026-12-28T12:00:00Z", revision: 0 };

test("an active blacklist says the account can't receive the daily airdrop", async () => {
  for (const view of ["tasks", "wallet"]) assert.match(await card(active, view), /Not eligible for the daily airdrop\./);
});
test("a restricted wallet says airdrops can't be paid to it", async () => {
  assert.match(await card({ id: null, status: null, wallet_restricted: true }), /Not eligible for the daily airdrop\./);
});
test("a lifted blacklist or a clear account shows no airdrop notice", async () => {
  assert.doesNotMatch(await card({ ...active, status: "lifted", stage: "resolved", resolved_via: "task", lifted_at: now }), /airdrop/);
  assert.equal(await card(null), "");
});
