// "Record a journey" and "Import a Playwright script" in the browser check editor.
// Recording goes through the Leasyd Recorder Chrome extension (extensions/recorder): the page asks it,
// through window messages its bridge script answers, to open the site in an incognito window, and gets
// the recorded events back when the user stops; lib/recorder.ts turns them into steps.
import { useEffect, useRef, useState } from "react";
import { type Converted, fromPlaywright, fromRecording, MAX_STEPS, type RecordedEvent } from "../../lib/recorder";

export const RECORDER_ZIP = "/install/leasyd-recorder.zip";

type Ext = { version: string; incognito: boolean } | null;
type Status =
  | { kind: "idle" } | { kind: "recording"; mode: string } | { kind: "no-incognito" } | { kind: "no-extension" }
  | { kind: "error"; text: string } | { kind: "done"; from: "recording" | "script"; conv: Converted };

const post = (m: Record<string, unknown>) => window.postMessage({ source: "leasyd-app", ...m }, window.location.origin);

type Started = { ok: boolean; reason?: string; mode?: string };

// The extension's bridge, if installed (null until it answers); start() asks it to record; onResult gets the recording.
function useExtension(onResult: (events: RecordedEvent[], reason: string) => void) {
  const [ext, setExt] = useState<Ext>(null);
  const resultRef = useRef(onResult);
  resultRef.current = onResult;
  const waiting = useRef<((r: Started) => void) | null>(null);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== window || e.origin !== window.location.origin || !e.data || e.data.source !== "leasyd-recorder") return;
      if (e.data.type === "ready") setExt({ version: String(e.data.version), incognito: !!e.data.incognito });
      if (e.data.type === "started" && waiting.current) { waiting.current(e.data as Started); waiting.current = null; }
      if (e.data.type === "result") resultRef.current(Array.isArray(e.data.events) ? e.data.events : [], String(e.data.reason || ""));
    };
    window.addEventListener("message", on);
    post({ type: "ping" });
    return () => window.removeEventListener("message", on);
  }, []);
  const start = (url: string, incognito: boolean) => new Promise<Started>((done) => {
    waiting.current = done;
    post({ type: "start", url, incognito });
  });
  return { ext, start };
}

export function RecordBox(p: { startUrl: string; hasSteps: boolean; onSteps: (conv: Converted) => void }) {
  const [url, setUrl] = useState(p.startUrl && p.startUrl !== "https://" ? p.startUrl : "");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [script, setScript] = useState<string | null>(null);
  const { ext, start } = useExtension((events, reason) => {
    const conv = fromRecording(events);
    if (!conv.steps.length) return setStatus({ kind: "error", text: "Nothing was recorded." });
    if (reason === "time-limit") conv.skipped.push("The recording stopped after 10 minutes.");
    p.onSteps(conv);
    setStatus({ kind: "done", from: "recording", conv });
  });

  const confirmReplace = () => !p.hasSteps || window.confirm("Replace this check's steps with the new ones?");
  const record = async (incognito: boolean) => {
    if (!/^https?:\/\/[^/\s]+/i.test(url.trim())) return setStatus({ kind: "error", text: "Enter the address the journey starts at, such as https://shop.example.com." });
    if (!ext) return setStatus({ kind: "no-extension" });
    if (!confirmReplace()) return;
    const r = await start(url.trim(), incognito);
    if (r.ok) setStatus({ kind: "recording", mode: r.mode || "" });
    else if (r.reason === "incognito-not-allowed") setStatus({ kind: "no-incognito" });
    else setStatus({ kind: "error", text: "The recorder couldn't start. Reload this page and try again." });
  };
  const importScript = () => {
    const conv = fromPlaywright(script ?? "");
    if (!conv.steps.length) return setStatus({ kind: "error", text: "No steps found. Paste a script from Playwright's recorder (npx playwright codegen), JavaScript, TypeScript or Python." });
    if (!confirmReplace()) return;
    p.onSteps(conv);
    setScript(null);
    setStatus({ kind: "done", from: "script", conv });
  };

  return (
    <div className="recorder" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12, marginBottom: 12 }}>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>Record your journey</div>
      <div className="faint" style={{ marginBottom: 8 }}>
        Click through your site in an incognito window and Leasyd writes the steps. Select text and click <b>Check text</b> (or right-click
        an element) to add a check. Click <b>Stop</b> in the window's bar when you're done.
      </div>
      <div className="toolbar" style={{ flexWrap: "wrap" }}>
        <input className="input mono grow" placeholder="https://shop.example.com" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Start address" />
        <button type="button" className="btn primary" onClick={() => record(true)} disabled={status.kind === "recording"}>
          {status.kind === "recording" ? "Recording…" : "● Record"}
        </button>
        <button type="button" className="btn" onClick={() => setScript(script === null ? "" : null)}>Import a Playwright script</button>
      </div>

      {script !== null && (
        <div style={{ marginTop: 10 }}>
          <div className="faint" style={{ marginBottom: 6 }}>
            Paste a script from Playwright's recorder (<span className="mono">npx playwright codegen https://your.site</span>), JavaScript, TypeScript or Python.
          </div>
          <textarea className="input mono" rows={8} style={{ width: "100%" }} value={script} onChange={(e) => setScript(e.target.value)}
                    placeholder={"await page.goto('https://shop.example.com/');\nawait page.getByRole('link', { name: 'Log in' }).click();"} aria-label="Playwright script" />
          <div className="toolbar" style={{ marginTop: 6 }}>
            <button type="button" className="btn primary" onClick={importScript}>Import steps</button>
            <button type="button" className="btn" onClick={() => setScript(null)}>Cancel</button>
          </div>
        </div>
      )}

      {status.kind === "recording" && (
        <div className="faint" style={{ marginTop: 8 }} role="status">
          Recording in the {status.mode === "incognito" ? "incognito " : ""}window that just opened. The steps appear here when you click Stop there (or close it).
        </div>
      )}
      {status.kind === "no-extension" && (
        <div style={{ marginTop: 8 }} role="status">
          <b>Install the Leasyd Recorder for Chrome first</b> (once):
          <ol style={{ margin: "6px 0 0 18px" }}>
            <li><a href={RECORDER_ZIP} download>Download the recorder</a> and unzip it.</li>
            <li>Open <span className="mono">chrome://extensions</span>, turn on <b>Developer mode</b> (top right), click <b>Load unpacked</b> and choose the unzipped folder.</li>
            <li>On the Leasyd Recorder's <b>Details</b>, turn on <b>Allow in Incognito</b>.</li>
            <li>Reload this page, then click Record.</li>
          </ol>
        </div>
      )}
      {status.kind === "no-incognito" && (
        <div style={{ marginTop: 8 }} role="status">
          To record in incognito (a clean start, with no saved logins or cookies), open <span className="mono">chrome://extensions</span>, click
          <b> Details</b> on Leasyd Recorder and turn on <b>Allow in Incognito</b>, then click Record again.{" "}
          <button type="button" className="btn small" onClick={() => record(false)}>Record in a normal window instead</button>
        </div>
      )}
      {status.kind === "error" && <div className="form-error" role="alert" style={{ marginTop: 8 }}>{status.text}</div>}
      {status.kind === "done" && (
        <div style={{ marginTop: 8 }} role="status">
          {status.conv.steps.length} step{status.conv.steps.length === 1 ? "" : "s"} {status.from === "recording" ? "recorded" : "imported"} below: check them, then click Test.
          {status.conv.secrets.length > 0 && <div>Fill in the secret{status.conv.secrets.length > 1 ? "s" : ""} {status.conv.secrets.map((s) => `{${s}}`).join(", ")} under Secrets: what you typed in password fields isn't recorded.</div>}
          {status.conv.dropped > 0 && <div className="form-error">A check has at most {MAX_STEPS} steps: the last {status.conv.dropped} weren't kept.</div>}
          {status.conv.skipped.length > 0 && (
            <div className="faint">Not turned into steps: {status.conv.skipped.slice(0, 5).map((s) => <span key={s} className="mono"> {s}</span>)}{status.conv.skipped.length > 5 ? ` and ${status.conv.skipped.length - 5} more` : ""}</div>
          )}
        </div>
      )}
    </div>
  );
}
