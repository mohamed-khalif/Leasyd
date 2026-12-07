// Home before any data: the "Get started" checklist ticks its steps and leads to each one.
import "./test/dom";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { GetStarted } from "./pages/Insights";
import { RANGES } from "./time";
import { render } from "./test/dom";

beforeEach(() => localStorage.clear());

const setup = async (hasChecks = false) => {
  const went: string[] = [];
  let toggled = 0;
  const ctx = { range: RANGES[0], tick: 0, now: Date.now(), go: (h: string) => { went.push(h); } };
  const view = await render(<GetStarted ctx={ctx} hasChecks={hasChecks} showGrid={false} onShowGrid={() => { toggled++; }} />);
  return { view, went, toggled: () => toggled };
};

test("lists the four first steps, none done on a new account", async () => {
  const { view } = await setup();
  const steps = [...view.container.querySelectorAll(".onboard-steps li")];
  assert.equal(steps.length, 4);
  assert.match(steps[0].textContent ?? "", /Connect OpenTelemetry/);
  assert.match(steps[3].textContent ?? "", /MCP/);
  assert.equal(view.container.querySelectorAll("li.done").length, 0);
  assert.match(view.container.querySelector(".onboard-progress")?.textContent ?? "", /0\/4/);
  await view.unmount();
});

test("an existing check ticks the uptime step", async () => {
  const { view } = await setup(true);
  const done = [...view.container.querySelectorAll("li.done")].map((l) => l.textContent ?? "");
  assert.equal(done.length, 1);
  assert.match(done[0], /uptime check/);
  await view.unmount();
});

test("opening a step goes to its page and remembers it", async () => {
  const { view, went } = await setup();
  const btn = view.container.querySelectorAll<HTMLButtonElement>(".onboard-steps button")[3];
  await act(async () => { btn.click(); });
  assert.deepEqual(went, ["/settings/ai-tools"]);
  assert.equal(localStorage.getItem("leasyd.onboard.mcp"), "1");
  await view.unmount();
  const again = await setup();
  assert.equal(again.view.container.querySelectorAll("li.done").length, 1);
  await again.view.unmount();
});

test("the empty dashboard is one click away", async () => {
  const { view, toggled } = await setup();
  const link = view.container.querySelector<HTMLButtonElement>(".onboard-foot button")!;
  assert.match(link.textContent ?? "", /Show the empty dashboard/);
  await act(async () => { link.click(); });
  assert.equal(toggled(), 1);
  await view.unmount();
});
