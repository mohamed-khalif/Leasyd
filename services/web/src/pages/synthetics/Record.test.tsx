import "../../test/dom";
import { test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { render } from "../../test/dom";
import type { Converted } from "../../lib/recorder";
import { RecordBox } from "../synthetics/Record";

// Plays the extension's bridge: answers the page's messages the way extensions/recorder/bridge.js does.
function fakeBridge(opts: { installed: boolean; incognito: boolean }) {
  const asked: Record<string, unknown>[] = [];
  const reply = (data: Record<string, unknown>) =>
    window.dispatchEvent(new MessageEvent("message", { data: { source: "leasyd-recorder", ...data }, origin: window.location.origin, source: window as unknown as MessageEventSource }));
  const on = (e: MessageEvent) => {
    if (!opts.installed || !e.data || e.data.source !== "leasyd-app") return;
    asked.push(e.data);
    if (e.data.type === "ping") reply({ type: "ready", version: "1.0.0", incognito: opts.incognito });
    if (e.data.type === "start") {
      if (e.data.incognito && !opts.incognito) reply({ type: "started", ok: false, reason: "incognito-not-allowed" });
      else reply({ type: "started", ok: true, mode: e.data.incognito ? "incognito" : "normal" });
    }
  };
  window.addEventListener("message", on);
  return { asked, reply, stop: () => window.removeEventListener("message", on) };
}

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const click = (root: HTMLElement, text: string) => act(async () => {
  [...root.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes(text))!.click();
});

test("record: opens incognito, and the recording becomes steps with the password as a secret", async () => {
  const bridge = fakeBridge({ installed: true, incognito: true });
  const got: Converted[] = [];
  const view = await render(<RecordBox startUrl="https://shop.example.com/" hasSteps={false} onSteps={(c) => got.push(c)} />);
  await tick();
  await click(view.container, "Record");
  await tick();
  assert.deepEqual(bridge.asked.find((m) => m.type === "start"), { source: "leasyd-app", type: "start", url: "https://shop.example.com/", incognito: true });
  assert.match(view.container.textContent ?? "", /Recording in the incognito window/);
  await act(async () => bridge.reply({ type: "result", reason: "stopped", events: [
    { kind: "navigate", url: "https://shop.example.com/" },
    { kind: "type", selector: "#pw", label: "Password", secret: true },
    { kind: "click", selector: 'role=button[name="Sign in"i]', label: "Sign in" },
  ] }));
  await tick();
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].steps.map((s) => s.action), ["navigate", "type", "click"]);
  assert.deepEqual(got[0].secrets, ["password"]);
  assert.match(view.container.textContent ?? "", /3 steps recorded/);
  assert.match(view.container.textContent ?? "", /Fill in the secret \{password\}/);
  bridge.stop();
  await view.unmount();
});

test("record: incognito not allowed yet says how, and offers a normal window", async () => {
  const bridge = fakeBridge({ installed: true, incognito: false });
  const view = await render(<RecordBox startUrl="https://shop.example.com/" hasSteps={false} onSteps={() => {}} />);
  await tick();
  await click(view.container, "Record");
  await tick();
  assert.match(view.container.textContent ?? "", /Allow in Incognito/);
  await click(view.container, "Record in a normal window instead");
  await tick();
  assert.equal(bridge.asked.filter((m) => m.type === "start").at(-1)?.incognito, false);
  assert.match(view.container.textContent ?? "", /Recording in the window/);
  bridge.stop();
  await view.unmount();
});

test("record: without the extension, how to install it", async () => {
  const view = await render(<RecordBox startUrl="https://shop.example.com/" hasSteps={false} onSteps={() => {}} />);
  await tick();
  await click(view.container, "Record");
  assert.match(view.container.textContent ?? "", /Install the Leasyd Recorder for Chrome first/);
  assert.equal(view.container.querySelector("a[download]")?.getAttribute("href"), "/install/leasyd-recorder.zip");
  await view.unmount();
});

test("import: a Playwright script becomes steps; lines it can't use are listed", async () => {
  const got: Converted[] = [];
  const view = await render(<RecordBox startUrl="" hasSteps={false} onSteps={(c) => got.push(c)} />);
  await click(view.container, "Import a Playwright script");
  const area = view.container.querySelector("textarea")!;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), "value")!.set!;
    set.call(area, "await page.goto('https://a.example/');\nawait page.getByText('Docs').click();\nawait page.mouse.wheel(0, 100);");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(view.container, "Import steps");
  assert.equal(got[0].steps.length, 2);
  assert.match(view.container.textContent ?? "", /2 steps imported/);
  assert.match(view.container.textContent ?? "", /page\.mouse\.wheel/);
  await view.unmount();
});
