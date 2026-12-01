// The Leasyd AI toggle: Fast (quicker, cheaper model) or Deep (the strongest model). Remembered in
// this browser only (a convenience; the server records each question's choice).
import type { AiMode } from "./api";

const KEY = "leasyd.aiMode";

export function aiMode(): AiMode {
  try { return localStorage.getItem(KEY) === "deep" ? "deep" : "fast"; } catch { return "fast"; }
}

export function setAiMode(m: AiMode) {
  try { localStorage.setItem(KEY, m); } catch { /* private window: the default next time */ }
}
