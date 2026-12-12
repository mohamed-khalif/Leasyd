// Leasyd Recorder: runs only in the pages of the recording window (background.js injects it there).
// It reports what the user does as Leasyd browser-check events: clicks, text typed into fields
// (a password field's value is never read: it becomes a secret the user fills in Leasyd), options
// chosen, Enter / Escape, and checks added with the bar's "Check text" button or the right-click menu.
// Elements are named the way Leasyd's runner (Playwright) finds them, preferring what survives
// redesigns: a test id, a stable id, the element's role and visible name, a field's name or label,
// its text; a CSS path only as the last resort. Each pick is checked to match exactly one element.
"use strict";
(() => {
  if (window.__leasydRecorder) return;
  window.__leasydRecorder = true;

  const send = (msg) => new Promise((done) => {
    try { chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; done(r); }); } catch (e) { done(null); }
  });

  // ------------------------------------------------------------------ naming elements

  const TEST_ATTRS = ["data-testid", "data-test-id", "data-test", "data-cy", "data-qa"];
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const quote = (s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const count = (css) => { try { return document.querySelectorAll(css).length; } catch (e) { return 0; } };
  const looksGenerated = (v) => /\d{4,}|[0-9a-f]{8,}|^[:_\d]|__|^(?:ember|react|mui|radix|headlessui|rc)[-_:]/i.test(v) || v.length > 40;
  const textInput = (el) => el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement &&
    !["checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"].includes(el.type)) || el.isContentEditable;

  function roleOf(el) {
    const r = el.getAttribute("role");
    if (r) return r.split(" ")[0];
    const tag = el.tagName.toLowerCase();
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "select") return el.multiple || el.size > 1 ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img" && el.getAttribute("alt")) return "img";
    if (tag === "input") {
      const t = el.type;
      if (["submit", "button", "reset", "image"].includes(t)) return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      if (["text", "email", "tel", "url", "password", ""].includes(t)) return t === "password" ? null : "textbox";
    }
    return null;
  }

  function labelText(el) {
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = norm(by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" "));
      if (t) return t;
    }
    const aria = norm(el.getAttribute("aria-label"));
    if (aria) return aria;
    if (el.labels && el.labels.length) {
      const t = norm(el.labels[0].innerText);
      if (t) return t;
    }
    return "";
  }

  // The accessible name, roughly as browsers compute it, for buttons, links and fields.
  function nameOf(el) {
    const l = labelText(el);
    if (l) return l;
    if (el instanceof HTMLInputElement && ["submit", "button", "reset"].includes(el.type)) return norm(el.value || (el.type === "submit" ? "Submit" : ""));
    if (el instanceof HTMLImageElement) return norm(el.alt);
    if (textInput(el) || el instanceof HTMLSelectElement) return norm(el.getAttribute("placeholder") || el.getAttribute("title"));
    const t = norm(el.innerText || el.textContent);
    if (t) return t;
    const img = el.querySelector("img[alt]");
    return img ? norm(img.alt) : norm(el.getAttribute("title"));
  }

  // How many elements Playwright's role=<role>[name="<name>"i] would match (case-insensitive substring).
  function roleCount(role, name) {
    const want = name.toLowerCase();
    let n = 0;
    for (const el of document.querySelectorAll("*")) {
      if (roleOf(el) !== role || !visible(el)) continue;
      if (nameOf(el).toLowerCase().includes(want)) n++;
      if (n > 1) break;
    }
    return n;
  }

  // How many elements text="<text>" would match (whole, normalized text; the innermost elements).
  function textCount(text) {
    let n = 0;
    for (const el of document.querySelectorAll("body *")) {
      if (!visible(el) || norm(el.innerText) !== text) continue;
      if ([...el.children].some((c) => norm(c.innerText) === text)) continue;
      n++;
      if (n > 1) break;
    }
    return n;
  }

  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };

  function cssPath(el) {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && e !== document.documentElement; e = e.parentElement) {
      if (e.id && !looksGenerated(e.id) && count(`#${CSS.escape(e.id)}`) === 1) { parts.unshift(`#${CSS.escape(e.id)}`); break; }
      const test = TEST_ATTRS.find((a) => e.getAttribute(a));
      if (test && count(`[${test}=${quote(e.getAttribute(test))}]`) === 1) { parts.unshift(`[${test}=${quote(e.getAttribute(test))}]`); break; }
      const tag = e.tagName.toLowerCase();
      const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName) : [];
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(e) + 1})` : tag);
      if (count(parts.join(" > ")) === 1) break;
    }
    return parts.join(" > ");
  }

  function selectorFor(el) {
    for (const a of TEST_ATTRS) {
      const v = el.getAttribute(a);
      if (v && count(`[${a}=${quote(v)}]`) === 1) return `[${a}=${quote(v)}]`;
    }
    if (el.id && !looksGenerated(el.id) && count(`#${CSS.escape(el.id)}`) === 1) return `#${CSS.escape(el.id)}`;
    const tag = el.tagName.toLowerCase();
    const fieldName = el.getAttribute("name");
    if (fieldName && /^(input|select|textarea|button)$/.test(tag) && !looksGenerated(fieldName)) {
      const css = `${tag}[name=${quote(fieldName)}]`;
      if (count(css) === 1) return css;
    }
    const role = roleOf(el), name = nameOf(el);
    if (role && name && name.length <= 60 && roleCount(role, name) === 1) return `role=${role}[name=${quote(name)}i]`;
    for (const a of ["placeholder", "aria-label", "title", "alt"]) {
      const v = el.getAttribute(a);
      if (v && count(`${tag}[${a}=${quote(v)}]`) === 1) return `${tag}[${a}=${quote(v)}]`;
    }
    const text = norm(el.innerText);
    if (text && text.length <= 60 && !textInput(el) && textCount(text) === 1) return `text=${quote(text)}`;
    return cssPath(el);
  }

  const labelFor = (el) => {
    const n = nameOf(el);
    return n.length <= 40 ? n : n.slice(0, 39) + "…";
  };

  // ------------------------------------------------------------------ the bar (Stop, Check text)

  let bar = null, countEl = null, note = null;
  const ours = (e) => bar && e.composedPath().includes(bar);
  function showBar() {
    if (bar || !document.documentElement) return;
    bar = document.createElement("leasyd-recorder");
    const root = bar.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host { all: initial; position: fixed; z-index: 2147483647; top: 12px; right: 12px; font: 13px/1.3 system-ui, sans-serif; }
      .b { display: flex; gap: 8px; align-items: center; background: #0b0c10; color: #f1f5f9; padding: 8px 10px; border-radius: 10px;
           box-shadow: 0 6px 24px rgba(0,0,0,.35); border: 1px solid rgba(255,255,255,.1); }
      .dot { width: 9px; height: 9px; border-radius: 50%; background: #ef4444; animation: p 1.2s infinite; }
      @keyframes p { 50% { opacity: .35 } }
      button { all: unset; cursor: pointer; padding: 4px 9px; border-radius: 6px; background: #1f2937; color: #f1f5f9; }
      button:hover { background: #374151; }
      button.stop { background: #5c67f2; } button.stop:hover { background: #4f58e0; }
      .n { color: #94a3b8; } .note { position: absolute; top: 44px; right: 0; background: #0b0c10; color: #e2e8f0; padding: 6px 9px;
           border-radius: 8px; max-width: 280px; display: none; } </style>
      <div class="b"><span class="dot"></span><b>Recording</b><span class="n">0 steps</span>
        <button class="check" title="Select some text on the page first">Check text</button><button class="stop">Stop</button></div>
      <div class="note"></div>`;
    countEl = root.querySelector(".n");
    note = root.querySelector(".note");
    root.querySelector(".stop").addEventListener("click", () => { flushAll(); send({ t: "stop" }); });
    root.querySelector(".check").addEventListener("mousedown", (e) => e.preventDefault());   // keep the page's selection
    root.querySelector(".check").addEventListener("click", () => checkSelection());
    document.documentElement.appendChild(bar);
  }
  const say = (text) => {
    if (!note) return;
    note.textContent = text; note.style.display = "block";
    clearTimeout(say.t); say.t = setTimeout(() => { note.style.display = "none"; }, 3500);
  };
  const setCount = (n) => { if (countEl && typeof n === "number") countEl.textContent = `${n} step${n === 1 ? "" : "s"}`; };

  async function report(e) {
    const r = await send({ t: "event", e });
    if (r) setCount(r.count);
  }

  function checkSelection(text) {
    const t = norm(text || String(getSelection() || ""));
    if (!t) return say("Select some text on the page, then click Check text (or right-click it).");
    report({ kind: "assert_text", text: t.slice(0, 200) });
    say(`Added: check "${t.length > 40 ? t.slice(0, 39) + "…" : t}" is shown`);
  }

  // ------------------------------------------------------------------ what the user does

  const pending = new Map();   // field -> its value not yet reported (reported on change, Enter, or leaving)
  const reported = new WeakMap();   // field -> the value last reported, so change after Enter adds nothing
  function flush(el) {
    if (!pending.has(el)) return;
    pending.delete(el);
    const secret = el instanceof HTMLInputElement && el.type === "password";
    const value = el.isContentEditable ? el.innerText : el.value;
    if (reported.get(el) === value) return;
    reported.set(el, value);
    report({ kind: "type", selector: selectorFor(el), label: labelFor(el) || el.getAttribute("name") || "",
             ...(secret ? { secret: true } : { value }) });
  }
  const flushAll = () => { for (const el of [...pending.keys()]) flush(el); };

  const CLICKABLE = "button, a[href], summary, label, select, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], " +
    "[role=tab], [role=menuitem], [role=option], [role=treeitem], input[type=checkbox], input[type=radio], input[type=submit], " +
    "input[type=button], input[type=reset], input[type=image], [onclick], [tabindex]:not([tabindex='-1'])";

  let lastRight = null;
  document.addEventListener("contextmenu", (e) => { if (!ours(e)) lastRight = e.target; }, true);

  document.addEventListener("click", (e) => {
    if (!e.isTrusted || ours(e) || e.button !== 0) return;
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    if (textInput(t) || t instanceof HTMLSelectElement || t instanceof HTMLOptionElement) return;   // focusing a field: its typing is the step
    const el = t.closest(CLICKABLE) || t;
    if (el instanceof HTMLLabelElement && el.control) return;   // the label's field gets its own click next
    flushAll();
    report({ kind: "click", selector: selectorFor(el), label: labelFor(el) });
  }, true);

  document.addEventListener("input", (e) => {
    const t = e.target;
    if (e.isTrusted && t instanceof Element && textInput(t)) pending.set(t, true);
  }, true);
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (!e.isTrusted || !(t instanceof Element)) return;
    if (textInput(t)) { pending.set(t, true); flush(t); }
    else if (t instanceof HTMLSelectElement) {
      report({ kind: "select", selector: selectorFor(t), label: labelFor(t) || t.getAttribute("name") || "", value: t.value });
    }
  }, true);
  document.addEventListener("focusout", (e) => { if (e.target instanceof Element) flush(e.target); }, true);
  document.addEventListener("keydown", (e) => {
    if (!e.isTrusted || ours(e)) return;
    const t = e.target instanceof Element ? e.target : null;
    if (e.key === "Enter" && t && textInput(t) && !(t instanceof HTMLTextAreaElement)) {
      pending.set(t, true); flush(t);
      report({ kind: "press", key: "Enter", selector: selectorFor(t), label: labelFor(t) });
    } else if (e.key === "Escape") {
      flushAll();
      report({ kind: "press", key: "Escape" });
    }
  }, true);
  window.addEventListener("pagehide", flushAll, true);

  chrome.runtime.onMessage.addListener((m) => {
    if (m && m.t === "check-text") checkSelection(m.text);
    if (m && m.t === "check-element" && lastRight) {
      const el = lastRight.closest(CLICKABLE) || lastRight;
      report({ kind: "assert_element", selector: selectorFor(el), label: labelFor(el) });
      say(`Added: check ${labelFor(el) || "the element"} is shown`);
    }
  });

  const begin = async () => {
    const s = await send({ t: "status" });
    if (!s || !s.recording) return;
    showBar();
    setCount(s.count);
  };
  if (document.documentElement) begin();
  else document.addEventListener("DOMContentLoaded", begin, { once: true });
})();
