// Leasyd Recorder: the link between the Leasyd app (app.leasyd.com) and the extension.
// The app posts {source: "leasyd-app", type: "ping" | "start", url, incognito} to its own window;
// this script answers with {source: "leasyd-recorder", type: "ready" | "started" | "result", ...}.
"use strict";
(() => {
  const origin = location.origin;
  const post = (m) => window.postMessage({ source: "leasyd-recorder", ...m }, origin);
  const ready = () => chrome.runtime.sendMessage({ t: "allowed" }, (r) => {
    if (chrome.runtime.lastError || !r) return;
    post({ type: "ready", version: r.version, incognito: r.incognito });
  });
  window.addEventListener("message", (e) => {
    if (e.source !== window || e.origin !== origin || !e.data || e.data.source !== "leasyd-app") return;
    if (e.data.type === "ping") ready();
    if (e.data.type === "start") {
      chrome.runtime.sendMessage({ t: "start", url: String(e.data.url || ""), incognito: e.data.incognito !== false }, (r) => {
        post({ type: "started", ...(chrome.runtime.lastError || !r ? { ok: false, reason: "extension-error" } : r) });
      });
    }
  });
  chrome.runtime.onMessage.addListener((m) => {
    if (m && m.t === "result") post({ type: "result", events: m.events || [], reason: m.reason || "" });
  });
  ready();
})();
