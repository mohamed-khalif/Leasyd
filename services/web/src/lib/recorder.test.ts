import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPlaywright, fromRecording, MAX_STEPS } from "./recorder";

test("recording: a login, the password as a secret, the last value typed into a field kept", () => {
  const r = fromRecording([
    { kind: "navigate", url: "https://shop.example.com/" },
    { kind: "click", selector: 'role=link[name="Log in"i]', label: "Log in" },
    { kind: "navigate", url: "https://shop.example.com/login" },
    { kind: "type", selector: "#email", label: "Email", value: "an" },
    { kind: "type", selector: "#email", label: "Email", value: "ana@example.com" },
    { kind: "type", selector: "#password", label: "Password", secret: true },
    { kind: "select", selector: "#plan", label: "Plan", value: "pro" },
    { kind: "press", key: "Enter", selector: "#password", label: "Password" },
    { kind: "assert_text", text: "Hello Ana" },
  ]);
  assert.deepEqual(r.steps.map((s) => [s.action, s.selector ?? s.url ?? s.text ?? s.key]), [
    ["navigate", "https://shop.example.com/"],
    ["click", 'role=link[name="Log in"i]'],
    ["navigate", "https://shop.example.com/login"],
    ["type", "#email"],
    ["type", "#password"],
    ["select", "#plan"],
    ["press", "#password"],
    ["assert_text", "Hello Ana"],
  ]);
  assert.equal(r.steps[3].text, "ana@example.com");
  assert.equal(r.steps[4].text, "{password}");
  assert.deepEqual(r.secrets, ["password"]);
  assert.equal(r.steps[0].name, "Open shop.example.com");
  assert.equal(r.steps[1].name, "Click Log in");
  assert.equal(r.dropped, 0);
});

test("recording: back-to-back navigations keep the last; two password fields get two secrets; over 10 steps is cut", () => {
  const r = fromRecording([
    { kind: "navigate", url: "https://a.example/" },
    { kind: "navigate", url: "https://a.example/home" },
    { kind: "type", selector: "#pw", label: "New password", secret: true },
    { kind: "type", selector: "#pw2", label: "Confirm password", secret: true },
    ...Array.from({ length: 12 }, (_, i) => ({ kind: "click" as const, selector: `#b${i}` })),
  ]);
  assert.equal(r.steps[0].url, "https://a.example/home");
  assert.deepEqual(r.secrets, ["new_password", "confirm_password"]);
  assert.equal(r.steps.length, MAX_STEPS);
  assert.equal(r.dropped, 3 + 12 - MAX_STEPS);
});

test("recording: one that doesn't start by opening a page gives no steps", () => {
  assert.equal(fromRecording([{ kind: "click", selector: "#x" }]).steps.length, 0);
});

test("Playwright (TypeScript, codegen's output)", () => {
  const r = fromPlaywright(`import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('https://shop.example.com/');
  await page.getByRole('link', { name: 'Log in' }).click();
  await page.getByLabel('Email').fill('ana@example.com');
  await page.getByPlaceholder('Password').fill('hunter2');
  await page.getByPlaceholder('Password').press('Enter');
  await page.locator('#plan').selectOption('pro');
  await page.getByTestId('basket').first().click();
  await page.getByRole('button', { name: 'Pay now', exact: true }).click();
  await expect(page.getByText('Order placed')).toBeVisible();
  await expect(page.locator('h1')).toContainText("Thanks, Ana");
  await expect(page).toHaveURL(/\\/orders/);
  await page.mouse.wheel(0, 300);
});
`);
  assert.deepEqual(r.steps.map((s) => [s.action, s.selector, s.text ?? s.value ?? s.url ?? s.key]), [
    ["navigate", undefined, "https://shop.example.com/"],
    ["click", 'role=link[name="Log in"i]', undefined],
    ["type", 'internal:label="Email"i', "ana@example.com"],
    ["type", '[placeholder="Password"]', "hunter2"],
    ["press", '[placeholder="Password"]', "Enter"],
    ["select", "#plan", "pro"],
    ["click", '[data-testid="basket"] >> nth=0', undefined],
    ["click", 'role=button[name="Pay now"s]', undefined],
    ["assert_text", undefined, "Order placed"],
    ["assert_text", "h1", "Thanks, Ana"],
  ]);
  assert.equal(r.dropped, 1);   // the 11th (toHaveURL) is past the limit
  assert.deepEqual(r.steps.slice(1, 8).map((s) => s.name), ["Click Log in", "Type into Email", "Type into Password", "Press Enter",
                                                             "Choose pro in #plan", "Click basket", "Click Pay now"]);
  assert.deepEqual(r.skipped, ["await page.mouse.wheel(0, 300);"]);
});

test("Playwright (Python, codegen's output)", () => {
  const r = fromPlaywright(`import re
from playwright.sync_api import Playwright, sync_playwright, expect


def run(playwright: Playwright) -> None:
    browser = playwright.chromium.launch(headless=False)
    context = browser.new_context()
    page = context.new_page()
    page.goto("https://shop.example.com/")
    page.get_by_role("link", name="Log in").click()
    page.get_by_label("Email").fill("ana@example.com")
    page.keyboard.press("Tab")
    page.get_by_text("Remember me", exact=True).check()
    expect(page.get_by_role("heading")).to_have_text("Welcome")
    expect(page).to_have_url(re.compile(r"/account"))

    # ---------------------
    context.close()
    browser.close()


with sync_playwright() as playwright:
    run(playwright)
`);
  assert.deepEqual(r.steps.map((s) => [s.action, s.selector, s.text ?? s.value ?? s.url ?? s.key]), [
    ["navigate", undefined, "https://shop.example.com/"],
    ["click", 'role=link[name="Log in"i]', undefined],
    ["type", 'internal:label="Email"i', "ana@example.com"],
    ["press", undefined, "Tab"],
    ["click", 'text="Remember me"', undefined],
    ["assert_text", "role=heading", "Welcome"],
    ["assert_url", undefined, "/account"],
  ]);
  assert.deepEqual(r.skipped, []);
});

test("Playwright: a script that opens no page first says so; text with quotes stays exact", () => {
  const r = fromPlaywright(`await page.getByRole('button', { name: 'Say "hi"' }).click();`);
  assert.equal(r.steps[0].selector, 'role=button[name="Say \\"hi\\""i]');
  assert.match(r.skipped[0], /doesn't start with page.goto/);
});
