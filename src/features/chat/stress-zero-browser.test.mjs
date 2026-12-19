// Run with Playwright against a local Task Node preview. No live accounts or provider calls.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_WEB_ORIGIN || "http://127.0.0.1:5219";
assert.ok(["localhost", "127.0.0.1"].includes(new URL(origin).hostname));
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const key = "tasknode.chat.persona.demo";
const chat = {
  defaultMode: "Instant",
  modes: ["Instant", "Thinking"].map(label => ({ label, enabled: true })),
  seedMessages: [], deepResearchAvailable: true, deepResearchProvider: "goodalexander", deepResearchAtCost: true,
};
const state = {
  session: { accountId: "demo", hiveHandle: "demo", status: "signed_in" },
  networkMode: { mode: "l1_testnet_1", available: true, l1WalletLinked: true, l1Address: "pf" + "ab".repeat(32) },
  wallet: {}, tasks: {}, usage: { availableCreditUsd: 10 }, chat,
};
try {
  for (const width of [1280, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 820 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/runtime-config*", route => route.fulfill({ json: { l1Wallet: { enabled: true } } }));
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/app-state" ? state : {} });
    });
    await page.addInitScript(storageKey => {
      if (localStorage.getItem(storageKey) === null) localStorage.setItem(storageKey, "stress-zero");
      localStorage.setItem("tasknode.chat.mode.demo", "Thinking");
    }, key);
    const add = page.getByRole("button", { name: "Add", exact: true });
    const menu = page.locator(".plus-menu");
    const input = page.locator(".composer-shell textarea");
    const back = page.locator(".sz-controls .sz-back-chat");
    const model = page.getByRole("button", { name: "Choose model, current model: Thinking" });
    const openPractice = async () => {
      await add.click();
      await menu.getByText("More", { exact: true }).click();
      await menu.getByText("Stress Zero", { exact: true }).click();
      await back.waitFor();
      const bounds = await back.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
    };
    const selectResearch = async () => {
      await add.click();
      await menu.getByText("Deep Research", { exact: true }).click();
      await page.getByLabel("Research maximum cost (USD)").waitFor();
      assert.equal(await page.locator(".sz-host, .sz-return").count(), 0);
      assert.equal(await input.getAttribute("aria-label"), "What should I research deeply?");
    };
    await page.goto(origin + "/#chat");
    await model.waitFor();
    await selectResearch();
    await page.evaluate(storageKey => localStorage.setItem(storageKey, "trading-coach"), key);
    await page.reload();
    await page.getByText("Trading Coach", { exact: true }).first().waitFor();
    await input.fill("Preserve my draft");
    await openPractice();
    assert.equal(await page.evaluate(storageKey => localStorage.getItem(storageKey), key), "trading-coach");
    await back.click();
    await add.waitFor();
    assert.equal(await input.inputValue(), "Preserve my draft");
    assert.ok(await model.isVisible());
    assert.ok(await page.getByText("Trading Coach", { exact: true }).first().isVisible());
    await openPractice();
    await page.getByText("Open full chat", { exact: true }).click();
    await selectResearch();
    await openPractice();
    if (await page.locator(".mobile-brand-button").isVisible()) {
      await page.locator(".mobile-brand-button").click();
    }
    await page.locator(".nav-list").getByText("New chat", { exact: true }).click();
    await add.waitFor();
    assert.equal(await page.locator(".sz-host").count(), 0);
    await openPractice();
    await page.reload();
    await add.waitFor();
    assert.ok(await model.isVisible());
    assert.deepEqual(errors, []);
    console.log("Stress Zero browser checks passed", width);
    await page.close();
  }
} finally {
  await browser.close();
}
