(() => {
  // Ingest on every record received; storage on what is kept (30 days). Telemetry per million, checks per thousand.
  // Keep in step with the table above and services/web/src/pricing.ts.
  const PRICE = {
    spans: { ingest: 0.05, storage: 0.45 }, logs: { ingest: 0.05, storage: 0.45 }, metrics: { ingest: 0.015, storage: 0.15 },
    http: { ingest: 0, storage: 0.18 }, browser: { ingest: 0, storage: 3.00 },
  };
  const NAMES = { spans: "Spans", logs: "Log records", metrics: "Metric points", http: "HTTP checks", browser: "Browser checks" };
  const PRESETS = {
    small:   { spans: 10,  logs: 20,   metrics: 50,   http: 9,   browser: 0,  drop: 0 },
    growing: { spans: 50,  logs: 100,  metrics: 200,  http: 45,  browser: 3,  drop: 20 },
    busy:    { spans: 600, logs: 1500, metrics: 2000, http: 260, browser: 30, drop: 40 },
  };
  // The sliders: volumes on a log scale from 0.1 to MAX (the far left is 0), the drop rate linear 0-100 %.
  const MAX = { spans: 10000, logs: 20000, metrics: 50000, http: 2000, browser: 300, drop: 100 };
  const LO = Math.log10(0.1), STEPS = 1000;
  const ids = Object.keys(PRICE), all = [...ids, "drop"];
  const el = (k) => document.getElementById("e-" + k);
  const slider = (k) => document.getElementById("r-" + k);
  const num = (k) => Math.max(0, parseFloat(String(el(k).value).replace(/,/g, "")) || 0);
  const money = (v) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const nice = (v) => {   // 2 significant figures above 100, whole numbers above 10, one decimal below
    if (v >= 100) { const p = 10 ** (Math.floor(Math.log10(v)) - 1); return Math.round(v / p) * p; }
    return v >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
  };
  const toPos = (k, v) => {
    if (k === "drop") return Math.round(Math.min(100, v) * STEPS / 100);
    if (v <= 0) return 0;
    const t = (Math.log10(Math.min(v, MAX[k])) - LO) / (Math.log10(MAX[k]) - LO);
    return Math.max(1, Math.round(t * STEPS));
  };
  const fromPos = (k, pos) => {
    if (k === "drop") return Math.round(pos * 100 / STEPS);
    return pos <= 0 ? 0 : nice(10 ** (LO + (pos / STEPS) * (Math.log10(MAX[k]) - LO)));
  };
  const paint = (k) => { const r = slider(k); if (r) r.style.setProperty("--fill", (r.value / STEPS) * 100 + "%"); };
  const syncSlider = (k) => { const r = slider(k); if (r) { r.value = toPos(k, num(k)); paint(k); } };

  function bill(drop) {
    let total = 0, saved = 0; const rows = [];
    for (const k of ids) {
      const n = num(k), kept = k === "spans" || k === "logs" ? n * (1 - drop) : n;
      const cost = n * PRICE[k].ingest + kept * PRICE[k].storage; total += cost;
      saved += (n - kept) * PRICE[k].storage;
      rows.push(`<div><span>${NAMES[k]}</span><span>${money(cost)}</span></div>`);
    }
    return { total, saved, rows };
  }
  function update() {
    const drop = Math.min(100, num("drop")) / 100;
    const { total, saved, rows } = bill(drop), keptAll = bill(0).total;
    if (saved > 0) rows.push(`<div class="saved"><span>Saved by drop rules</span><span>${money(saved)}</span></div>`);
    document.getElementById("e-total").innerHTML = money(total) + " <small>/ month</small>";
    document.getElementById("e-breakdown").innerHTML = rows.join("");
    document.getElementById("e-kept").textContent = money(keptAll);
    document.getElementById("e-dropped").textContent = money(total);
    const pct = keptAll > 0 ? Math.round((1 - total / keptAll) * 100) : 0, badge = document.getElementById("e-badge");
    badge.hidden = pct <= 0;
    badge.textContent = `−${pct}%`;
    document.getElementById("e-compare").classList.toggle("off", pct <= 0);
    document.querySelectorAll("[data-preset]").forEach((b) => {   // a preset button stays pressed while its numbers are in
      const p = PRESETS[b.dataset.preset];
      b.setAttribute("aria-pressed", String(all.every((k) => num(k) === p[k])));
    });
  }
  all.forEach((k) => {
    el(k).addEventListener("input", () => { syncSlider(k); update(); });
    const r = slider(k);
    if (r) r.addEventListener("input", () => { el(k).value = fromPos(k, Number(r.value)); paint(k); update(); });
  });
  document.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
    const p = PRESETS[b.dataset.preset]; all.forEach((k) => { el(k).value = p[k]; syncSlider(k); }); update();
  }));
  all.forEach(syncSlider);
  update();
})();
