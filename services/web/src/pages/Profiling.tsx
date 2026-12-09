// Profiling (beta): where each service spends its CPU, from OpenTelemetry's eBPF profiler (the
// collector's --profiling switch), and, on GPU servers running Leasyd's GPU profiler, its GPU time:
// each GPU kernel under the CPU function that launched it, per GPU. Ingest stores one row per stack.
// Tabs: Flame graph (click a frame to zoom in), Top functions, and Compare (this time range against
// the one before it). CPU time / GPU time switches what they show. The SQL and the arithmetic:
// lib/flame.ts.
import { useMemo, useState } from "react";
import { records, sql, type SqlResult } from "../api";
import type { Ctx } from "../App";
import { Card, Tabs } from "../components/Charts";
import { Loads, Panel } from "../components/Panel";
import { RankTable } from "../components/RankTable";
import { buildTree, byDevice, deviceStacksSql, diffFunctions, diffSummary, frameColor, KIND_WORD, layout, nodeAt,
         SERVICES_SQL, demangle, namedOnly, stacksSql, summary, topFunctions, totalSamples, type Kind, type StackRow } from "../lib/flame";
import { fmtDuration, fmtFixed, fmtNum, fmtPercent } from "../lib/format";
import { useLoad } from "../useQuery";
import { useRangeWindow } from "../useNow";

type Tab = "flame" | "top" | "compare";
const TABS: [Tab, string][] = [["flame", "Flame graph"], ["top", "Top functions"], ["compare", "Compare with the period before"]];
const ROW_PX = 18;
type Window = { start: string; end: string };

const toStacks = (r: SqlResult): StackRow[] =>
  records(r).map((x) => ({ frames: ((x.frames as string[]) ?? []).map(demangle), samples: Number(x.samples) || 0, cpu_ns: Number(x.cpu_ns) || 0 }));

/** How much of a stack's measure to show: CPU samples, or GPU time (its samples are nanoseconds). */
const amount = (kind: Kind, v: number) => (kind === "gpu" ? fmtDuration(v / 1e6) : `${fmtNum(v)} samples`);
const deviceName = (d: string) => `GPU ${d}`;

export function Profiling({ ctx, params }: { ctx: Ctx; params: URLSearchParams }) {
  const w = useRangeWindow(ctx);
  const key = ctx.range.key + ctx.tick;
  const [tab, setTab] = useState<Tab>((params.get("tab") as Tab) || "flame");
  const services = useLoad((signal) => sql({ sql: SERVICES_SQL, ...w }, { signal }), "svc" + key);
  const list = useMemo(() => (services.data ? records(services.data).map((r) => ({
    name: String(r.service), cpu: Number(r.samples) > 0, gpu: Number(r.gpu_ns) > 0 })) : []), [services.data]);
  const names = list.map((s) => s.name);
  const [picked, setPicked] = useState<string | null>(params.get("service"));
  const service = picked && (names.includes(picked) || !services.data) ? picked : names[0] ?? null;
  const has = list.find((s) => s.name === service) ?? { cpu: true, gpu: false };
  const [wanted, setWanted] = useState<Kind>(params.get("kind") === "gpu" ? "gpu" : "cpu");
  const kind: Kind = wanted === "gpu" ? (has.gpu ? "gpu" : "cpu") : (has.cpu || !has.gpu ? "cpu" : "gpu");
  const [device, setDevice] = useState<string | null>(params.get("device"));
  const [all, setAll] = useState(params.get("frames") === "all");   // also library code without names

  if (services.data && !names.length) return <Empty />;
  return (
    <div className="infra">
      <Tabs tabs={TABS} active={tab} onPick={setTab} right={
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          {has.cpu && has.gpu && (
            <div className="seg small" role="group" aria-label="Show">
              {(["cpu", "gpu"] as Kind[]).map((k) => (
                <button key={k} type="button" className={kind === k ? "on" : undefined} aria-pressed={kind === k}
                        onClick={() => { setWanted(k); setDevice(null); }}>{KIND_WORD[k]} time</button>
              ))}
            </div>
          )}
          <label className="faint" style={{ display: "inline-flex", gap: 6, alignItems: "center", whiteSpace: "nowrap" }}
                 title="Library code the server has no names for (shown as file+offset). Hidden, its time counts toward the function that called it.">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> unnamed library code
          </label>
          <select className="select" value={service ?? ""} onChange={(e) => { setPicked(e.target.value); setDevice(null); }} aria-label="Service">
            {names.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </span>} />
      {services.error && <div className="form-error" role="alert">{services.error}</div>}
      {service && kind === "gpu" && tab !== "compare" &&
        <Devices w={w} k={key} service={service} device={device} onDevice={setDevice} />}
      {service && tab !== "compare" && <Current ctx={ctx} w={w} k={key} service={service} tab={tab} kind={kind} device={device} all={all} />}
      {service && tab === "compare" && <Compare w={w} k={key} service={service} kind={kind} device={device} all={all} />}
      <p className="faint" style={{ margin: "8px 2px" }}>
        Beta: CPU profiles from OpenTelemetry's eBPF profiler, about 20 samples a second per CPU. Java, Python, Node.js, Ruby, PHP,
        .NET and the kernel show function names; native code without symbols on the host (C, C++, Rust, Go) shows as file+offset for now.
        {has.gpu && " GPU time comes from Leasyd's GPU profiler: how long each GPU kernel ran, under the function that launched it."}
      </p>
    </div>
  );
}

function Empty() {
  return (
    <div className="infra">
      <Panel title="CPU profiling (beta)">
        <div style={{ padding: 16 }}>
          <p>No profiles in this time range yet.</p>
          <p className="muted">Turn profiling on in the collector you already run: on a server, add <code>--profiling</code> to the
            <a href="#/start?source=server"> Get started › Linux server</a> command; in Kubernetes, add <code>--profiling</code> to
            the <a href="#/start?source=kubernetes"> Get started › Kubernetes</a> command. Every process is then profiled, with no code
            change, and shows up here within a couple of minutes: which functions use the CPU, as a flame graph.</p>
        </div>
      </Panel>
    </div>
  );
}

/** GPU time per device: which GPU did the work, and the function behind most of it. Click one to show only it. */
/** Average GPUs busy: "35% of one GPU" below one, else "1.40 GPUs". */
function gpuBusy(gpus: number): string {
  return gpus < 1 ? `${fmtPercent(100 * gpus, gpus < 0.1 ? 1 : 0)} of one GPU` : `${fmtFixed(gpus, 2)} GPUs`;
}

function Devices({ w, k, service, device, onDevice }: { w: Window; k: string; service: string; device: string | null;
                   onDevice: (d: string | null) => void }) {
  const q = useLoad((signal) => sql({ sql: deviceStacksSql(service), ...w, services: [service] }, { signal }), `dev${k}|${service}`);
  const devices = useMemo(() => (q.data ? byDevice(records(q.data).map((x) => ({
    device: x.device == null ? "?" : String(x.device), frames: ((x.frames as string[]) ?? []).map(demangle),
    samples: Number(x.samples) || 0, cpu_ns: Number(x.cpu_ns) || 0 }))) : []), [q.data]);
  const total = devices.reduce((s, d) => s + d.ns, 0) || 1;
  return (
    <Panel title="GPU time by device" flush right={
      <span className="faint">{device != null
        ? <><button className="btn small" onClick={() => onDevice(null)}>All GPUs</button> showing {deviceName(device)} only</>
        : "click a GPU to show only its work"}</span>}>
      <Loads q={q} empty={!devices.length} height={80}>
        {() => <RankTable head={["GPU", "mostly launched from", "kernel", "GPU time", "share"]} numCols={2} maxHeight={240}
                          onRow={(i) => onDevice(devices[i].device === device ? null : devices[i].device)}
                          rows={devices.map((d) => [
                            <b key="d">{deviceName(d.device)}{d.device === device ? " (shown)" : ""}</b>,
                            <span key="l" className="mono">{d.topLauncher ?? "–"}</span>,
                            <span key="k" className="mono">{d.topKernel ?? "–"}</span>,
                            fmtDuration(d.ns / 1e6), fmtPercent((100 * d.ns) / total, 1)])} />}
      </Loads>
    </Panel>
  );
}

function Current({ ctx, w, k, service, tab, kind, device, all }: { ctx: Ctx; w: Window; k: string; service: string; tab: Tab;
                   kind: Kind; device: string | null; all: boolean }) {
  const q = useLoad((signal) => sql({ sql: stacksSql(service, kind, device), ...w, services: [service] }, { signal }),
                    `cur${k}|${service}|${kind}|${device ?? ""}`);
  const raw = useMemo(() => (q.data ? toStacks(q.data) : []), [q.data]);
  const rows = useMemo(() => (all ? raw : namedOnly(raw)), [raw, all]);
  const total = totalSamples(rows), ns = rows.reduce((s, r) => s + r.cpu_ns, 0);
  const minutes = (Date.parse(w.end) - Date.parse(w.start)) / 60_000;
  const kernels = new Set(rows.map((r) => r.frames[r.frames.length - 1])).size;
  return (
    <>
      {kind === "cpu" ? (
        <div className="cards">
          <Card label="CPU time" value={fmtDuration(ns / 1e6)} sub={`over ${fmtDuration(minutes * 60_000)}`} />
          <Card label="Average CPU use" value={minutes > 0 ? `${fmtFixed(ns / 1e9 / (minutes * 60), 2)} cores` : "–"} />
          <Card label="Samples" value={fmtNum(total)} sub={`${fmtNum(rows.length)} distinct stacks`} />
        </div>
      ) : (
        <div className="cards">
          <Card label={device != null ? `GPU time on ${deviceName(device)}` : "GPU time"} value={fmtDuration(ns / 1e6)}
                sub={`kernels running, over ${fmtDuration(minutes * 60_000)}`} />
          <Card label="Average GPU use" value={minutes > 0 ? gpuBusy(ns / 1e9 / (minutes * 60)) : "–"}
                sub="time a kernel was running" />
          <Card label="GPU kernels" value={fmtNum(kernels)} sub={`${fmtNum(rows.length)} distinct launch stacks`} />
        </div>
      )}
      {rows.length > 0 && <p style={{ margin: "8px 2px" }}><b>{summary(rows, kind)}</b></p>}
      <Loads q={q} empty={!rows.length} height={320}>
        {() => tab === "flame"
          ? <Flame key={service + kind + (device ?? "") + String(all) + ctx.tick} rows={rows} kind={kind} />
          : <TopTable rows={rows} kind={kind} />}
      </Loads>
    </>
  );
}

function Flame({ rows, kind }: { rows: StackRow[]; kind: Kind }) {
  const tree = useMemo(() => buildTree(rows), [rows]);
  // GPU kernels are the leaves of GPU stacks: drawn in their own colour.
  const kernels = useMemo(() => new Set(kind === "gpu" ? rows.map((r) => r.frames[r.frames.length - 1]) : []), [rows, kind]);
  const [path, setPath] = useState<string[]>([]);
  const node = nodeAt(tree, path) ?? tree;
  const bars = useMemo(() => layout(node, nodeAt(tree, path) ? path : []), [node, path, tree]);
  const depth = bars.reduce((d, b) => Math.max(d, b.depth), 0);
  const word = KIND_WORD[kind];
  return (
    <Panel title="Flame graph" flush right={
      <span className="faint">{path.length ? <><button className="btn small" onClick={() => setPath([])}>Reset zoom</button>{" "}
        {path.join(" › ")}</> : kind === "gpu"
          ? "widest = most GPU time; purple = the GPU kernel, below it the code that launched it; click to zoom"
          : "widest = most CPU; click a frame to zoom in"}</span>}>
      <div className="flame" style={{ position: "relative", height: (depth + 1) * ROW_PX, minWidth: 320 }} role="img"
           aria-label={`Flame graph of ${amount(kind, tree.total)} of ${word} time`}>
        {bars.map((b) => {
          const pct = (100 * b.total) / (tree.total || 1);
          const kernel = kind === "gpu" && b.self > 0 && kernels.has(b.name);
          return (
            <div key={b.path.join("\u0000") || "all"} className="flame-bar"
                 title={`${b.name}${kernel ? " (GPU kernel)" : ""}\n${fmtPercent(pct, 1)} of the ${word} time (${amount(kind, b.total)}), itself ${fmtPercent((100 * b.self) / (tree.total || 1), 1)}`}
                 onClick={() => setPath(b.path)}
                 style={{ position: "absolute", left: `${b.x * 100}%`, width: `${b.w * 100}%`, top: b.depth * ROW_PX, height: ROW_PX - 1,
                          background: b.depth === 0 ? "var(--surface-3)" : kernel ? "var(--series-9)" : frameColor(b.name), overflow: "hidden",
                          whiteSpace: "nowrap", fontSize: 11, lineHeight: `${ROW_PX - 1}px`, padding: "0 3px", boxSizing: "border-box", cursor: "pointer",
                          color: b.depth === 0 ? "var(--text)" : "var(--on-accent)", borderRight: "1px solid var(--bg)" }}>
              {b.depth === 0 && !path.length ? `all (${amount(kind, tree.total)})` : b.name}
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

function TopTable({ rows, kind }: { rows: StackRow[]; kind: Kind }) {
  const total = totalSamples(rows) || 1;
  const fns = useMemo(() => topFunctions(rows).slice(0, 200), [rows]);
  const gpu = kind === "gpu";
  return (
    <Panel title={gpu ? "Kernels and the functions that launched them" : "Functions that use the CPU"} flush
           right={<span className="faint">{gpu ? "self: the GPU kernel itself · total: it or the kernels it launched"
                                               : "self: running the function itself · total: it or what it calls"}</span>}>
      <RankTable head={gpu ? ["function or kernel", "self", "total", "GPU time"] : ["function", "self", "total"]} numCols={gpu ? 3 : 2}
                 maxHeight={640}
                 rows={fns.map((f) => [<span key="n" className="mono">{f.name}</span>,
                   fmtPercent((100 * f.self) / total, 1), fmtPercent((100 * f.total) / total, 1),
                   ...(gpu ? [fmtDuration(f.total / 1e6)] : [])])} />
    </Panel>
  );
}

function Compare({ w, k, service, kind, device, all }: { w: Window; k: string; service: string; kind: Kind; device: string | null;
                   all: boolean }) {
  const len = Date.parse(w.end) - Date.parse(w.start);
  const before = { start: new Date(Date.parse(w.start) - len).toISOString(), end: w.start };
  const id = `${service}|${kind}|${device ?? ""}`;
  const a = useLoad((signal) => sql({ sql: stacksSql(service, kind, device), ...before, services: [service] }, { signal }), `a${k}|${id}`);
  const b = useLoad((signal) => sql({ sql: stacksSql(service, kind, device), ...w, services: [service] }, { signal }), `b${k}|${id}`);
  const ra = useMemo(() => (a.data ? (all ? toStacks(a.data) : namedOnly(toStacks(a.data))) : []), [a.data, all]);
  const rb = useMemo(() => (b.data ? (all ? toStacks(b.data) : namedOnly(toStacks(b.data))) : []), [b.data, all]);
  const diff = useMemo(() => diffFunctions(ra, rb).slice(0, 100), [ra, rb]);
  const both = { data: a.data && b.data ? {} : null, error: a.error || b.error, loading: a.loading || b.loading };
  const totals = { before: totalSamples(ra), after: totalSamples(rb) };
  const word = KIND_WORD[kind];
  return (
    <Loads q={both} empty={!totals.before && !totals.after} height={320}>
      {() => (
        <>
          <p style={{ margin: "8px 2px" }}>
            <b>{totals.before ? diffSummary(diff, totals, kind) : "No profiles in the period before this one, so there is nothing to compare yet."}</b>
          </p>
          <Panel title={`Change in each function's share of the ${word}`} flush
                 right={<span className="faint">before: the same length of time just before this range</span>}>
            <RankTable head={["function", "before", "now", "change"]} numCols={3} maxHeight={640}
                       rows={diff.map((r) => [<span key="n" className="mono">{r.name}</span>, fmtPercent(r.before * 100, 1),
                         fmtPercent(r.after * 100, 1),
                         <span key="d" style={{ color: r.delta > 0.005 ? "var(--sev-error)" : r.delta < -0.005 ? "var(--ok)" : undefined }}>
                           {r.delta > 0 ? "+" : ""}{fmtPercent(r.delta * 100, 1)}</span>])} />
          </Panel>
        </>
      )}
    </Loads>
  );
}
