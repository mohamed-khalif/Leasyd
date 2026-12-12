import "./test/dom";
import { test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { render } from "./test/dom";
import { answer, calls, install } from "./test/fetchStub";
import { SignIn } from "./pages/SignIn";

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

test("sign-up: asks to confirm the email; the link makes the account and then works no more", async () => {
  await install();
  answer((c) => {
    const b = c.body as { verify?: string };
    if (b.verify === "good-token-123456789012345") return { status: 202, body: { status: "confirmed", message: "Email confirmed. We're setting up your account." } };
    if (b.verify) return { status: 400, body: { error: "This confirmation link was already used or isn't valid." } };
    return { status: 202, body: { status: "accepted", message: "Check your inbox: click the link in our email to confirm your address, and we'll create your account." } };
  });

  // Signing up.
  window.location.hash = "#/signup";
  let view = await render(<SignIn onSignedIn={() => {}} />);
  const set = (el: HTMLInputElement, v: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  await act(async () => {
    set(view.container.querySelector("input[autocomplete=organization]")!, "Acme");
    set(view.container.querySelector("input[type=email]")!, "ana@acme.com");
  });
  await act(async () => { view.container.querySelector("form")!.requestSubmit(); });
  await tick();
  assert.match(view.container.textContent ?? "", /click the link in our email to confirm your address/);
  assert.deepEqual(calls[0].body, { email: "ana@acme.com", company: "Acme", website: "" });
  await view.unmount();

  // The link from the email.
  window.location.hash = "#/signup?verify=good-token-123456789012345";
  view = await render(<SignIn onSignedIn={() => {}} />);
  await tick();
  assert.match(view.container.textContent ?? "", /Email confirmed/);
  assert.equal(window.location.hash, "#/signup");            // the token leaves the address bar
  assert.ok([...view.container.querySelectorAll("button")].some((b) => b.textContent === "Sign in"));
  await view.unmount();

  // A used or made-up link.
  window.location.hash = "#/signup?verify=used-token-123456789012345";
  view = await render(<SignIn onSignedIn={() => {}} />);
  await tick();
  assert.match(view.container.textContent ?? "", /That link didn't work/);
  assert.match(view.container.textContent ?? "", /already used/);
  assert.ok([...view.container.querySelectorAll("button")].some((b) => b.textContent === "Sign up again"));
  await view.unmount();
});
