// End-to-end test of the Leasyd Recorder: a real Chromium with the extension loaded records a journey
// through a small local shop, the recording becomes Leasyd browser-check steps (services/web/src/lib/recorder.ts),
// and Leasyd's own browser runner (services/synthetics/browser.py) runs those steps against the same shop.
//   node extensions/recorder/test/e2e.mjs            (PYTHON=<a python with playwright> to pick the interpreter)
// Needs Node's playwright (pre-installed here) and, for the last part, Python's playwright of the same version.
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const here = dirname(fileURLToPath(import.meta.url));
const extension = join(here, "..");
const repo = join(here, "..", "..", "..");
const PASSWORD = "hunter2-recorded";

// ------------------------------------------------------------------ the shop (127.0.0.1) and a stand-in Leasyd page (localhost)

const page = (body) => `<!doctype html><html><head><title>Acme</title><meta charset="utf-8"></head><body>${body}</body></html>`;
function shop(req, res) {
  const send = (status, html, headers = {}) => { res.writeHead(status, { "Content-Type": "text/html", ...headers }); res.end(html); };
  const path = req.url.split("?")[0];
  if (path === "/") return send(200, page(`<nav><a href="/">Acme</a> <a href="/login">Log in</a></nav><h1>Welcome to Acme</h1>`));
  if (path === "/login") return send(200, page(`<h1>Log in</h1><form method="post" action="/session">
      <label>Email <input name="email" autocomplete="off"></label>
      <label for="pw-${Math.floor(Math.random() * 1e6)}">Password</label>
      <input type="password" name="password" id="pw-${Math.floor(Math.random() * 1e6)}">
      <select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select>
      <label><input type="checkbox" name="remember"> Remember me</label>
      <button type="submit" class="btn btn-primary">Sign in</button></form>`));
  if (path === "/session" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const f = new URLSearchParams(body);
      if (f.get("password") !== PASSWORD || f.get("email") !== "ana@acme.test") return send(401, page("<h1>Wrong email or password</h1>"));
      send(303, "", { Location: `/account?plan=${f.get("plan")}&remember=${f.get("remember") ? 1 : 0}` });
    });
    return;
  }
  if (path === "/account") {
    const q = new URLSearchParams(req.url.split("?")[1] || "");
    return send(200, page(`<h1>Hello Ana</h1><p>Plan: <b>${q.get("plan")}</b></p><p>Remembered: ${q.get("remember")}</p>
      <button id="btn-8391027" onclick="document.getElementById('o').hidden=false">Show orders</button>
      <ul id="o" hidden><li>Order 8812 - shipped</li></ul>`));
  }
  send(404, page("Not found"));
}

const leasyd = (req, res) => {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(page(`<h1>Leasyd (test)</h1><script>
    window.got = [];
    addEventListener("message", (e) => { if (e.source === window && e.data && e.data.source === "leasyd-recorder") got.push(e.data); });
    window.start = (url, incognito) => postMessage({ source: "leasyd-app", type: "start", url, incognito }, location.origin);
    setTimeout(() => postMessage({ source: "leasyd-app", type: "ping" }, location.origin), 50);
  </script>`));
};

const listen = (handler, host) => new Promise((done) => { const s = createServer(handler).listen(0, host, () => done(s)); });
const shopServer = await listen(shop, "127.0.0.1"), appServer = await listen(leasyd, "127.0.0.1");
const SHOP = `http://127.0.0.1:${shopServer.address().port}`, APP = `http://localhost:${appServer.address().port}`;

// ------------------------------------------------------------------ record

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "leasyd-rec-")), {
  channel: "chromium", headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
let events;
try {
  const app = await ctx.newPage();
  await app.goto(APP);
  await app.waitForFunction(() => got.some((m) => m.type === "ready"), null, { timeout: 15000 });
  const ready = await app.evaluate(() => got.find((m) => m.type === "ready"));
  console.log("extension ready:", JSON.stringify(ready));

  // Incognito is off until the user allows it (chrome://extensions > Details > Allow in Incognito): the app is told so.
  await app.evaluate((u) => start(u, true), SHOP + "/");
  await app.waitForFunction(() => got.some((m) => m.type === "started"));
  const refused = await app.evaluate(() => got.find((m) => m.type === "started"));
  assert.equal(refused.reason, "incognito-not-allowed");
  console.log("incognito, not yet allowed:", JSON.stringify(refused));

  // Recording in a normal window instead (the option the app offers).
  const opened = ctx.waitForEvent("page");
  await app.evaluate((u) => { got.length = 0; start(u, false); }, SHOP + "/");
  const rec = await opened;
  await rec.waitForLoadState();
  await rec.locator("leasyd-recorder").waitFor({ state: "attached", timeout: 10000 });
  console.log("recording window open at", rec.url());

  await rec.getByText("Log in", { exact: true }).click();
  await rec.waitForURL(/\/login/);
  await rec.locator("leasyd-recorder").waitFor({ state: "attached" });
  await rec.getByLabel("Email").click();
  await rec.keyboard.type("ana@acme.test");
  await rec.locator("input[type=password]").click();
  await rec.keyboard.type(PASSWORD);
  await rec.locator("select").focus();          // as a person does: open the list and pick (selectOption is not a user action)
  await rec.keyboard.press("ArrowDown");
  await rec.getByText("Remember me").click();
  await rec.getByRole("button", { name: "Sign in" }).click();
  await rec.waitForURL(/\/account/);
  await rec.locator("leasyd-recorder").waitFor({ state: "attached" });
  await rec.getByRole("button", { name: "Show orders" }).click();
  // "Check text": select the text on the page, then the bar's button.
  await rec.getByText("Order 8812 - shipped").selectText();
  await rec.locator("leasyd-recorder").locator("button.check").click();
  await rec.waitForTimeout(300);
  await rec.locator("leasyd-recorder").locator("button.stop").click();

  await app.waitForFunction(() => got.some((m) => m.type === "result"), null, { timeout: 10000 });
  const result = await app.evaluate(() => got.find((m) => m.type === "result"));
  assert.equal(result.reason, "stopped");
  events = result.events;
  console.log("recorded events:\n" + events.map((e) => "  " + JSON.stringify(e)).join("\n"));
  assert.ok(!JSON.stringify(events).includes(PASSWORD), "the password must never be recorded");
  assert.equal(ctx.pages().filter((p) => p.url().startsWith(SHOP)).length, 0, "the recording window closes when stopped");
} finally {
  await ctx.close();
}

// ------------------------------------------------------------------ to steps (the web app's code)

const { build } = await import(require.resolve("esbuild", { paths: [join(repo, "services/web")] }));
const out = mkdtempSync(join(tmpdir(), "leasyd-rec-js-"));
await build({ entryPoints: [join(repo, "services/web/src/lib/recorder.ts")], bundle: true, format: "esm", platform: "node",
              outfile: join(out, "recorder.mjs"), logLevel: "error" });
const { fromRecording, fromPlaywright } = await import(join(out, "recorder.mjs"));
const conv = fromRecording(events);
console.log("steps:\n" + conv.steps.map((s, i) => `  ${i + 1}. ${s.name}  ${JSON.stringify({ ...s, name: undefined })}`).join("\n"));
assert.deepEqual(conv.secrets, ["password"]);
assert.ok(conv.steps.every((s) => !/pw-\d|btn-\d/.test(s.selector ?? "")), "generated ids are never used");
const stepsFile = join(out, "steps.json");
writeFileSync(stepsFile, JSON.stringify(conv.steps));

// ------------------------------------------------------------------ Leasyd's runner runs them

const python = process.env.PYTHON || "python3";
// Not spawnSync: the shop is served by this process and must keep answering while the runner visits it.
const runSteps = (file) => new Promise((done) => {
  const p = spawn(python, [join(here, "run_steps.py"), file, PASSWORD], { cwd: join(repo, "services/synthetics"), stdio: "inherit" });
  p.on("exit", (code) => done(code));
});
assert.equal(await runSteps(stepsFile), 0, "Leasyd's runner ran the recorded check");

// The same journey as a Playwright script (what `npx playwright codegen` writes), imported.
const script = `import { test, expect } from '@playwright/test';
test('test', async ({ page }) => {
  await page.goto('${SHOP}/');
  await page.getByRole('link', { name: 'Log in' }).click();
  await page.getByLabel('Email').fill('ana@acme.test');
  await page.locator('input[name="password"]').fill('{password}');
  await page.locator('select[name="plan"]').selectOption('pro');
  await page.getByLabel('Remember me').check();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/plan=pro/);
  await page.getByRole('button', { name: 'Show orders' }).click();
  await expect(page.getByText('Order 8812 - shipped')).toBeVisible();
});`;
const imported = fromPlaywright(script);
assert.deepEqual(imported.skipped, []);
console.log("imported Playwright script: " + imported.steps.length + " steps");
const importedFile = join(out, "imported.json");
writeFileSync(importedFile, JSON.stringify(imported.steps));
assert.equal(await runSteps(importedFile), 0, "Leasyd's runner ran the imported script");
shopServer.close(); appServer.close();
console.log("PASS: recorded in Chrome with the extension, and imported from a Playwright script; both run by Leasyd's browser runner");
