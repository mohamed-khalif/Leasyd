import { createRoot } from "react-dom/client";
import { App } from "./App";
import { loadConfig } from "./config";
import "./devRequests";
// Fonts, bundled and served from our own origin (the app's Content-Security-Policy allows no font hosts):
// Geist for the interface, Inter as its fallback, JetBrains Mono for telemetry, Geist Mono as its fallback.
import "@fontsource-variable/geist";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/geist-mono";
import "./tokens.css";
import "./styles.css";

try {
  const saved = localStorage.getItem("leasyd.theme");
  if (saved === "light") document.documentElement.dataset.theme = "light";
} catch { /* storage unavailable: dark */ }

loadConfig().then(() => createRoot(document.getElementById("root")!).render(<App />));
