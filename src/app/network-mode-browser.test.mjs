// Run against Vite or a local production build with L1_WEB_ORIGIN.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.L1_WEB_ORIGIN || "http://127.0.0.1:5198";
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const session = { accountId: "demo", hiveHandle: "demo", status: "signed_in" };
  const networkMode = { mode: "legacy", available: true };
  const address = "pf" + "ab".repeat(32);
  const requests = [];
  const operators = ["arbor", "demo", "vale"].map((handle, i) => ({
    accountId: handle, handle, score: 10 - i, rewards: i * 100, isYou: i === 1,
  }));
  let rejectChange = true;
  await page.route("**/runtime-config*", route => route.fulfill({ json: { l1Wallet: { enabled: true } } }));
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/account/network-mode") {
      if (req.method() === "PUT") {
        const payload = req.postDataJSON();
        assert.equal(payload.expectedAccountId, session.accountId);
        if (rejectChange) return route.fulfill({ status: 409, json: { message: "Try again" } });
        networkMode.mode = payload.mode;
      }
      return route.fulfill({ json: networkMode });
    }
    if (path === "/api/tasks/request") {
      const body = req.postDataJSON();
      requests.push(body);
      return route.fulfill({ json: {
        ok: true, networkMode: networkMode.mode, l1Address: address, chainId: "postfiat-testnet-1",
        protocol: "pf.msg.v1", offchainLifecycle: { enabled: true, dualWrite: false, writeSource: "l1_pq_direct_write" },
      } });
    }
    if (path === "/api/events") return route.fulfill({ status: 204 });
    if (path === "/api/directory/leaderboard") return route.fulfill({ json: { document: { operators } } });
    if (path === "/api/app-state") return route.fulfill({ json: { session, networkMode, wallet: {}, tasks: {}, chat: {} } });
    return route.fulfill({ json: {} });
  });
  await page.goto(origin + "/#wallet");
  const tabs = page.getByRole("group", { name: "Account network" });
  const l1 = tabs.getByRole("button", { name: "Post Fiat L1" });
  const legacy = tabs.getByRole("button", { name: "Legacy" });
  const shell = page.locator("main[data-l1]");
  await l1.click();
  await page.getByText("Try again", { exact: true }).waitFor();
  assert.equal(await shell.count(), 0);
  rejectChange = false;
  Object.assign(networkMode, { l1Address: address, l1WalletLinked: true });
  await l1.click();
  await shell.getByText("Create L1 wallet", { exact: true }).waitFor();
  await page.locator(".network-tabs-options[aria-busy=false]").waitFor();
  assert.equal(networkMode.mode, "l1_testnet_1");
  assert.equal(await page.locator(".balance-vault-state").count(), 0);
  const nav = name => page.locator(".nav-list").getByRole("button", { name, exact: true }).click();
  await nav("Leaderboard");
  const search = page.getByRole("searchbox", { name: "Find operator" });
  await search.fill("@demo");
  const rank = page.locator(".directory-rows .directory-rank");
  await rank.first().waitFor();
  assert.deepEqual(await rank.allTextContents(), ["2"]);
  await search.clear();
  await page.getByRole("button", { name: "Rewards", exact: true }).click();
  assert.deepEqual(await rank.allTextContents(), ["3", "2", "1"]);
  await nav("Profile");
  const sections = page.getByRole("navigation", { name: "Profile sections" });
  for (const name of ["Edit profile", "Portraits", "Connections", "Badges", "Overview"]) {
    await sections.getByRole("button", { name }).click();
    assert.equal(await sections.locator("[aria-pressed=true]").textContent(), name);
  }
  await nav("Tasks");
  await page.locator(".tasks-copy-tabs").getByRole("button", { name: /^Open/ }).waitFor();
  await page.getByRole("button", { name: "Request task", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Request task" });
  await dialog.locator("textarea").fill("Synthetic task request for the L1 network test");
  await dialog.getByRole("button", { name: "Request task", exact: true }).click();
  await dialog.getByText("Task request recorded in Task Node.").waitFor();
  assert.deepEqual(requests.map(req => req.phase), ["config", "submit"]);
  assert.equal(requests[1].expectedAccountId, session.accountId);
  assert.equal(requests[1].signedTxBlob, undefined);
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
  await page.evaluate(() => { window.location.hash = "l1-wallet"; });
  await shell.getByText("Create L1 wallet", { exact: true }).waitFor();
  await legacy.click();
  await page.waitForURL(/#\/?wallet$/);
  await page.locator(".balance-vault-state").waitFor();
  await page.locator(".network-tabs-options[aria-busy=false]").waitFor();
  assert.equal(networkMode.mode, "legacy");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/?mobile#chat");
  await legacy.waitFor();
  assert.equal(await legacy.getAttribute("aria-pressed"), "true");
  assert.ok((await l1.boundingBox()).y > 750, "show network controls at the bottom of mobile chat");
  await l1.click();
  await shell.waitFor();
  await page.locator(".network-tabs-options[aria-busy=false]").waitFor();
  assert.equal(await l1.getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.locator(".plus-menu").getByText("Personality", { exact: true }).click();
  await page.getByRole("menuitemradio", { name: /Trading Coach/ }).click();
  await page.locator(".chat-persona-chip").waitFor();
  await legacy.click();
  await page.locator(".network-tabs-options[aria-busy=false]").waitFor();
  assert.equal(networkMode.mode, "legacy");
  networkMode.forcedL1Only = true;
  await page.goto(origin + "/?forced#wallet");
  await shell.getByText("Create L1 wallet", { exact: true }).waitFor();
  assert.equal(await tabs.count(), 0);
  assert.equal(await page.getByRole("button", { name: /Switch to legacy|Legacy wallet/ }).count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.documentElement.dataset.theme = "dark");
  assert.ok(await page.locator(".route-scroll").evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
  console.log("PASS network rollback, L1, legacy, forced L1, profile, tasks, ranks and mobile wallet");
} finally {
  await browser.close();
}
