// Leasyd Recorder: background (service worker).
// The Leasyd app asks it (through bridge.js) to record a journey starting at a URL. It opens a new window
// (incognito when the extension is allowed there, for a clean start with no cookies or saved logins),
// injects record.js into that window's pages only, collects what they report, and when the user stops
// (the page's Stop button, the toolbar icon, or closing the window) sends the steps back to the Leasyd tab
// that asked. Nothing is sent anywhere else; password fields' values are never recorded (record.js).
"use strict";

const MAX_MS = 10 * 60 * 1000;        // a recording stops on its own after 10 minutes
const MAX_EVENTS = 200;
const KEY = "session";

const getSession = async () => (await chrome.storage.session.get(KEY))[KEY] || null;
const setSession = (s) => chrome.storage.session.set({ [KEY]: s });
const clearSession = () => chrome.storage.session.remove(KEY);

// Several messages can arrive at once (a click, then the navigation it causes): one at a time.
let queue = Promise.resolve();
const serial = (fn) => (queue = queue.then(fn, fn));

const inRecording = (s, tabId) => !!s && s.tabIds.includes(tabId);

async function inject(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["record.js"], injectImmediately: true });
  } catch (e) {
    // A page the extension may not run on (chrome://, the Web Store) or not committed yet: the
    // navigation listeners try again when it is.
  }
}

async function start(msg, sender) {
  const url = String(msg.url || "");
  if (!/^https?:\/\//i.test(url)) return { ok: false, reason: "bad-url" };
  if (!sender.tab) return { ok: false, reason: "no-tab" };
  const old = await getSession();
  if (old) await finish("replaced");
  const allowed = await chrome.extension.isAllowedIncognitoAccess();
  const incognito = msg.incognito !== false;
  if (incognito && !allowed) return { ok: false, reason: "incognito-not-allowed" };
  const win = await chrome.windows.create({ url, incognito, focused: true, width: 1366, height: 900 });
  const tabId = win.tabs && win.tabs[0] ? win.tabs[0].id : null;
  await setSession({ windowId: win.id, tabIds: tabId ? [tabId] : [], returnTabId: sender.tab.id,
                     returnWindowId: sender.tab.windowId, incognito, startedAt: Date.now(),
                     events: [{ kind: "navigate", url }] });
  if (tabId) await inject(tabId);
  return { ok: true, mode: incognito ? "incognito" : "normal" };
}

async function finish(reason) {
  const s = await getSession();
  if (!s) return;
  await clearSession();
  try {
    await chrome.tabs.sendMessage(s.returnTabId, { t: "result", events: s.events, reason });
  } catch (e) {
    // The Leasyd tab was closed: nothing to hand the recording to.
  }
  if (reason !== "window-closed") {
    try { await chrome.windows.remove(s.windowId); } catch (e) { /* already closed */ }
  }
  try {
    await chrome.windows.update(s.returnWindowId, { focused: true });
    await chrome.tabs.update(s.returnTabId, { active: true });
  } catch (e) { /* gone */ }
}

async function addEvent(e, tabId) {
  const s = await getSession();
  if (!inRecording(s, tabId)) return null;
  if (Date.now() - s.startedAt > MAX_MS) { await finish("time-limit"); return null; }
  if (s.events.length >= MAX_EVENTS) return s.events.length;
  s.events.push(e);
  await setSession(s);
  return s.events.length;
}

// Only well-formed events with short strings are kept.
function clean(e) {
  if (!e || typeof e !== "object") return null;
  const kinds = ["navigate", "click", "type", "select", "press", "assert_text", "assert_element"];
  if (!kinds.includes(e.kind)) return null;
  const out = { kind: e.kind };
  for (const k of ["url", "selector", "label", "value", "key", "text"]) {
    if (typeof e[k] === "string" && e[k].length) out[k] = e[k].slice(0, k === "text" || k === "value" ? 1024 : 512);
  }
  if (e.secret === true) { out.secret = true; delete out.value; }
  return out;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  serial(async () => {
    if (!msg || typeof msg !== "object") return reply({ ok: false });
    if (msg.t === "start") return reply(await start(msg, sender));
    if (msg.t === "allowed") return reply({ incognito: await chrome.extension.isAllowedIncognitoAccess(), version: chrome.runtime.getManifest().version });
    const tabId = sender.tab ? sender.tab.id : null;
    const s = await getSession();
    if (msg.t === "status") return reply({ recording: inRecording(s, tabId), count: s ? s.events.length : 0, incognito: s ? s.incognito : false });
    if (!inRecording(s, tabId)) return reply({ recording: false });
    if (msg.t === "event") { const e = clean(msg.e); return reply({ count: e ? await addEvent(e, tabId) : s.events.length }); }
    if (msg.t === "stop") { await finish("stopped"); return reply({ ok: true }); }
    reply({ ok: false });
  });
  return true;   // replies asynchronously
});

// Pages opened in the recording window: record.js goes into each, as early as possible.
chrome.webNavigation.onCommitted.addListener((d) => serial(async () => {
  if (d.frameId !== 0) return;
  const s = await getSession();
  if (!inRecording(s, d.tabId)) return;
  // An address typed (or a bookmark) is a step of its own; links, forms and redirects follow from the steps.
  const typed = ["typed", "auto_bookmark", "generated", "keyword"].includes(d.transitionType)
    || (d.transitionQualifiers || []).includes("from_address_bar");
  if (typed && /^https?:/i.test(d.url) && s.events.length > 1) await addEvent({ kind: "navigate", url: d.url }, d.tabId);
  await inject(d.tabId);
}));
chrome.webNavigation.onDOMContentLoaded.addListener((d) => serial(async () => {
  if (d.frameId === 0 && inRecording(await getSession(), d.tabId)) await inject(d.tabId);
}));

// A link that opens a new tab: Leasyd's checks run in one tab, so the new tab's page becomes a navigation.
chrome.tabs.onCreated.addListener((tab) => serial(async () => {
  const s = await getSession();
  if (!s || tab.windowId !== s.windowId || s.tabIds.includes(tab.id)) return;
  s.tabIds.push(tab.id);
  await setSession(s);
}));
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => serial(async () => {
  const s = await getSession();
  if (!s || !s.tabIds.includes(d.sourceTabId)) return;
  if (!s.tabIds.includes(d.tabId)) s.tabIds.push(d.tabId);
  if (/^https?:/i.test(d.url)) s.events.push({ kind: "navigate", url: d.url });
  await setSession(s);
}));

chrome.windows.onRemoved.addListener((windowId) => serial(async () => {
  const s = await getSession();
  if (s && s.windowId === windowId) await finish("window-closed");
}));

chrome.action.onClicked.addListener(() => serial(async () => {
  if (await getSession()) await finish("stopped");
}));

// Right-click: add a check for the selected text, or for the element under the pointer.
function menus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "leasyd-text", title: "Leasyd: check this text is shown", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "leasyd-element", title: "Leasyd: check this element is shown", contexts: ["page", "link", "image", "editable"] });
  });
}
chrome.runtime.onInstalled.addListener(menus);
chrome.runtime.onStartup.addListener(menus);
chrome.contextMenus.onClicked.addListener((info, tab) => serial(async () => {
  if (!tab || !inRecording(await getSession(), tab.id)) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { t: info.menuItemId === "leasyd-text" ? "check-text" : "check-element", text: info.selectionText || "" });
  } catch (e) { /* the page has no recorder (yet) */ }
}));
