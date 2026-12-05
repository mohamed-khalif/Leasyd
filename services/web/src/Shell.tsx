import { ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { fmtDay } from "./lib/format";
import { IconClock, IconDash, IconLogo, IconLogs, IconMetrics, IconMoon, IconOut, IconPulse, IconRefresh, IconSun, IconTarget, IconTraces, IconBell, IconFlask, IconDb, IconGear, IconSpark, IconMap, IconLambda, IconGlobe, IconStart, IconFilter, IconK8s, IconFlame, IconGpu, IconAgent, IconServer } from "./icons";
import { customRange, keptFrom, MAX_CUSTOM_DAYS, RANGES, Range, rangeWindow, RETENTION_DAYS } from "./time";
import { busyCount, onBusy } from "./limiter";
import { useAccount } from "./useAccount";
import { isDemo, signOut } from "./auth";

export const CONTACT_EMAIL = "support@leasyd.com";
export const BOOKING_URL = "https://calendly.com/mkhalif-leasyd/30min";   // a 30-minute demo call

/** The Playground (a read-only account with a sample business's live data): what it is and the way to a trial. */
function DemoBanner() {
  const trial = () => { signOut(); location.hash = "/signup"; location.reload(); };
  return (
    <div className="trial-banner demo-banner" role="status">
      <span>You're in the <b>Playground</b>: a sample business's live data, read-only. Open a conversation that failed,
      or ask Leasyd AI what's broken right now (5 questions).</span>
      <a className="btn small" href={BOOKING_URL} target="_blank" rel="noreferrer">Book a call</a>
      <button type="button" className="btn primary small" onClick={trial}>Start free</button>
    </div>
  );
}

/** A free trial's days left, or that it (or the subscription) ended: shown above every page. Once
 * billing is set up the way out is adding payment details in Settings; before that, an email. */
function TrialBanner() {
  const { account: acc } = useAccount();   // once per page load; a failure shows no banner
  if (!acc) return null;
  const pay = acc.billing?.enabled;
  const fix = pay ? <><a href="#/settings/billing">add payment details in Settings</a></> : <>email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a></>;
  const status = acc.billing?.status;
  if (status === "canceled" || status === "unpaid") {
    return (
      <div className="trial-banner ended" role="alert">
        Your subscription has {status === "canceled" ? "ended" : "an unpaid invoice"}: new data is no longer accepted and checks have stopped.
        To continue, {pay ? <a href="#/settings/billing">go to Billing in Settings</a> : fix}.
      </div>
    );
  }
  const ends = acc.trial_ends_at;
  if (!ends) return null;
  const left = Date.parse(ends) - Date.now();
  const days = Math.ceil(left / 86_400_000);
  return left > 0 ? (
    <div className="trial-banner" role="status">
      Free trial: <b>{days} day{days === 1 ? "" : "s"} left</b> (ends {new Date(ends).toLocaleDateString(undefined, { day: "numeric", month: "short" })}).
      To keep your data flowing after that, {fix}.
    </div>
  ) : (
    <div className="trial-banner ended" role="alert">
      Your free trial has ended: new data is no longer accepted and checks have stopped. Your data stays searchable
      until it ages out. To continue, {fix}.
    </div>
  );
}

type Props = {
  path: string; crumb: [string, string]; user: { tenant: string; email: string }; range: Range;
  onRange: (r: Range) => void; onRefresh: () => void; onSignOut: () => void; children: ReactNode;
};

export function Shell(p: Props) {
  const busy = useSyncExternalStore(onBusy, busyCount) > 0;   // any question running or waiting
  const [light, setLight] = useState(document.documentElement.dataset.theme === "light");
  const toggleTheme = () => {
    const next = !light;
    setLight(next);
    if (next) document.documentElement.dataset.theme = "light"; else delete document.documentElement.dataset.theme;
    try { localStorage.setItem("leasyd.theme", next ? "light" : "dark"); } catch { /* ignore */ }
  };
  const link = (href: string, label: string, icon: ReactNode, active: boolean) => (
    <a href={`#${href}`} className={active ? "active" : undefined}>{icon}{label}</a>
  );
  return (
    <div className="shell">
      <nav className="nav" aria-label="Main">
        <div className="brand"><IconLogo />Leasyd</div>
        <a href="#/ai" className={`ask-ai${p.path.startsWith("/ai") ? " active" : ""}`}><IconSpark />Ask Leasyd AI</a>
        {link("/start", "Get started", <IconStart />, p.path.startsWith("/start"))}
        {link("/", "Home", <IconDash />, p.path === "/" || p.path === "")}
        <div className="nav-section">Telemetry</div>
        {link("/logs", "Logs", <IconLogs />, p.path.startsWith("/logs"))}
        {link("/traces", "Traces", <IconTraces />, p.path.startsWith("/traces"))}
        {link("/metrics", "Metrics", <IconMetrics />, p.path.startsWith("/metrics"))}
        <div className="nav-section">Applications</div>
        {link("/apm", "APM", <IconServer />, p.path.startsWith("/apm"))}
        {link("/services", "Service Map", <IconMap />, p.path.startsWith("/services"))}
        {link("/web", "Web (real users)", <IconGlobe />, p.path.startsWith("/web"))}
        {link("/agents", "AI agents", <IconAgent />, p.path.startsWith("/agents"))}
        {link("/lambda", "AWS Lambda", <IconLambda />, p.path.startsWith("/lambda"))}
        {link("/profiling", "Profiling (beta)", <IconFlame />, p.path.startsWith("/profiling"))}
        <div className="nav-section">Infrastructure</div>
        {link("/kubernetes", "Kubernetes", <IconK8s />, p.path.startsWith("/kubernetes"))}
        {link("/gpus", "GPUs", <IconGpu />, p.path.startsWith("/gpus"))}
        <div className="nav-section">Analyze</div>
        {link("/dashboards", "Dashboards", <IconDash />, p.path.startsWith("/dashboards"))}
        {link("/report", "Report", <IconDash />, p.path.startsWith("/report"))}
        {link("/query", "Query Builder", <IconFlask />, p.path.startsWith("/query"))}
        {link("/sql", "SQL", <IconDb />, p.path.startsWith("/sql"))}
        <div className="nav-section">Alerting & uptime</div>
        {link("/alerts", "Alerts", <IconBell />, p.path.startsWith("/alerts"))}
        {link("/investigations", "Investigations", <IconSpark />, p.path.startsWith("/investigations"))}
        {link("/synthetics", "Synthetic checks", <IconPulse />, p.path.startsWith("/synthetics"))}
        {link("/slos", "SLOs", <IconTarget />, p.path.startsWith("/slos"))}
        <div className="nav-section">Account</div>
        {link("/drop-rules", "Drop rules", <IconFilter />, p.path.startsWith("/drop-rules"))}
        {link("/settings", "Settings", <IconGear />, p.path.startsWith("/settings") || p.path.startsWith("/usage"))}
        <div className="nav-foot">
          <div className="whoami" title={p.user.email}>{p.user.email}<div className="faint mono">{p.user.tenant}</div></div>
          <button className="btn ghost" onClick={p.onSignOut}><IconOut />Sign out</button>
        </div>
      </nav>
      <div className="main">
        <header className="topbar">
          <div className="crumb"><span className="muted">{p.crumb[0]}: </span><b>{p.crumb[1]}</b></div>
          <span className="spacer" />
          <button className="btn" onClick={toggleTheme} title={light ? "Dark theme" : "Light theme"} aria-label="Toggle theme">
            {light ? <IconMoon /> : <IconSun />}
          </button>
          <RangePicker range={p.range} onRange={p.onRange} />
          <button className={busy ? "btn busy" : "btn"} onClick={p.onRefresh} title={busy ? "Loading…" : "Refresh"}
                  aria-label={busy ? "Loading, refresh" : "Refresh"} aria-busy={busy}><IconRefresh /></button>
        </header>
        {isDemo() ? <DemoBanner /> : <TrialBanner />}
        <div className="content">{p.children}</div>
      </div>
    </div>
  );
}

function RangePicker(p: { range: Range; onRange: (r: Range) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    addEventListener("mousedown", close);
    return () => removeEventListener("mousedown", close);
  }, []);
  return (
    <div className="menu" ref={ref}>
      <button className="btn" onClick={() => setOpen(!open)} aria-haspopup="listbox" aria-expanded={open}>
        <IconClock />{p.range.label}<span className="faint">▾</span>
      </button>
      {open && (
        <div className="menu-list range-menu">
          <div role="listbox" aria-label="Quick ranges">
            {RANGES.map((r) => (
              <button key={r.key} role="option" aria-selected={r.key === p.range.key} className={r.key === p.range.key ? "on" : undefined}
                      onClick={() => { p.onRange(r); setOpen(false); }}>{r.label}</button>
            ))}
          </div>
          <CustomRange range={p.range} onRange={(r) => { p.onRange(r); setOpen(false); }} />
        </div>
      )}
    </div>
  );
}

/** "YYYY-MM-DDTHH:mm" in local time, as <input type="datetime-local"> wants it. */
const toInput = (ms: number) => {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** A fixed from/to, with calendar pickers and quick days. */
function CustomRange(p: { range: Range; onRange: (r: Range) => void }) {
  const w = rangeWindow(p.range);
  const [from, setFrom] = useState(toInput(Date.parse(w.start)));
  const [to, setTo] = useState(toInput(Date.parse(w.end)));
  const [error, setError] = useState<string | null>(null);
  const apply = (f: number, t: number) => {
    if (!(f < t)) return setError("“From” must be before “To”.");
    if (t - f > MAX_CUSTOM_DAYS * 86_400_000) return setError(`Choose at most ${MAX_CUSTOM_DAYS} days.`);
    if (f < keptFrom()) return setError(`Data is kept for ${RETENTION_DAYS} days: choose ${fmtDay(keptFrom())} or later.`);
    p.onRange(customRange(f, Math.min(t, Date.now())));
  };
  const day = (offset: number) => {          // a whole local day: 0 = today (until now), -1 = yesterday
    const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() + offset);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    apply(start.getTime(), Math.min(end.getTime(), Date.now()));
  };
  return (
    <form className="range-custom" onSubmit={(e) => { e.preventDefault(); setError(null); apply(new Date(from).getTime(), new Date(to).getTime()); }}>
      <div className="faint">Custom range</div>
      <label>From<input className="input" type="datetime-local" value={from} min={toInput(keptFrom())} max={toInput(Date.now())} required
                        onChange={(e) => setFrom(e.target.value)} /></label>
      <label>To<input className="input" type="datetime-local" value={to} min={toInput(keptFrom())} max={toInput(Date.now())} required
                      onChange={(e) => setTo(e.target.value)} /></label>
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="faint">Data is kept for {RETENTION_DAYS} days.</div>
      <div className="range-custom-row">
        <button type="button" className="btn" onClick={() => day(0)}>Today</button>
        <button type="button" className="btn" onClick={() => day(-1)}>Yesterday</button>
        <span className="spacer" />
        <button className="btn primary">Apply</button>
      </div>
    </form>
  );
}
