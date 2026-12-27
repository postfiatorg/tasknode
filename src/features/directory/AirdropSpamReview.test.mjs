import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transformWithOxc } from "vite";
import { REACT } from "../wallet/l1/bridge/react-harness.mjs";

const source = await readFile(new URL("./AirdropSpamReview.jsx", import.meta.url), "utf8");
const { code } = await transformWithOxc(source, "AirdropSpamReview.jsx", { jsx: { runtime: "automatic" } });
const moduleUrl = body => "data:text/javascript," + encodeURIComponent(body);
const hooks = moduleUrl(REACT);
const react = await import(hooks);
const imports = { react: hooks, "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"), "../tasks/reinstatement.css": moduleUrl("") };

async function card(body) {
  const modules = { ...imports, "../../api": moduleUrl(`export async function requestJson() { return ${JSON.stringify({ ok: true, body })}; }`) };
  const { AirdropSpamReview } = await import(moduleUrl(code.replace(/import (?:.*? from )?"([^"]+)"/g, (line, name) => line.replace(name, modules[name]))));
  const before = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    react.render(AirdropSpamReview, {});
    await new Promise(resolve => setImmediate(resolve));
    return renderToStaticMarkup(react.render(AirdropSpamReview, {}));
  } finally {
    react.unmount();
    globalThis.window = before;
  }
}
test("a reviewer sees the reason, the appeal and a reinstate button", async () => {
  const html = await card({ entries: [{ id: "1", handle: "sample", reason: "Same title 440 times.", created_at: "2026-12-27T12:00:00Z", appeal: "Others used it.", appeal_verdict: "rejected", appeal_reason: "Few did." }] });
  for (const part of [/@sample/, /Same title 440 times/, /Others used it/, /Few did/, /Reinstate/]) assert.match(html, part);
});
test("nothing shows when nobody is flagged", async () => assert.equal(await card({ entries: [] }), ""));
