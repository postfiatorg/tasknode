import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transformWithOxc } from "vite";
import { REACT } from "../wallet/l1/bridge/react-harness.mjs";

const source = await readFile(new URL("./AirdropSpamCard.jsx", import.meta.url), "utf8");
const { code } = await transformWithOxc(source, "AirdropSpamCard.jsx", { jsx: { runtime: "automatic" } });
const moduleUrl = body => "data:text/javascript," + encodeURIComponent(body);
const hooks = moduleUrl(REACT);
const react = await import(hooks);
const imports = { react: hooks, "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"), "./reinstatement.css": moduleUrl("") };

async function card(entry) {
  const modules = { ...imports, "../../api.js": moduleUrl(`export async function requestJson() { return ${JSON.stringify({ ok: true, body: { entry } })}; }`) };
  const { AirdropSpamCard } = await import(moduleUrl(code.replace(/import (?:.*? from )?"([^"]+)"/g, (line, name) => line.replace(name, modules[name]))));
  const before = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    react.render(AirdropSpamCard, {});
    await new Promise(resolve => setImmediate(resolve));
    return renderToStaticMarkup(react.render(AirdropSpamCard, {}));
  } finally {
    react.unmount();
    globalThis.window = before;
  }
}
const at = "2026-12-27T12:00:00Z";
const flagged = { status: "flagged", reason: "Same title 440 times.", created_at: at, appealed_at: null, appeal_verdict: null, can_appeal: true };

test("a flagged member sees the reason and can appeal", async () => {
  const html = await card(flagged);
  for (const part of [/Your daily airdrop is 0 PFT/, /5 new tasks a day/, /Same title 440 times/, /Send appeal/]) assert.match(html, part);
});
test("a waiting appeal can't be sent twice", async () => {
  const html = await card({ ...flagged, appealed_at: at, can_appeal: false });
  assert.match(html, /being reviewed/);
  assert.doesNotMatch(html, /Send appeal/);
});
test("a rejected appeal gives the reason and the next date", async () => {
  const html = await card({ ...flagged, appealed_at: at, appeal_verdict: "rejected", appeal_reason: "Few were used.", can_appeal: false, appeal_again_at: "2027-01-03T12:00:00Z" });
  assert.match(html, /not accepted/);
  assert.match(html, /Few were used/);
  assert.match(html, /You can appeal again on/);
});
test("an accepted appeal says airdrops are back, and others see nothing", async () => {
  assert.match(await card({ ...flagged, status: "clear", cleared_by: "appeal", appeal_verdict: "accepted", appeal_reason: "Merged work." }), /airdrop is back.*Merged work/);
  assert.match(await card({ ...flagged, status: "clear", cleared_by: "reviewer" }), /A reviewer reinstated you/);
  assert.equal(await card(null), "");
});
