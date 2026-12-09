// Profiles (the profiles table: one row per stack, frames root first) -> what the Profiling page
// shows: a flame graph's tree, the functions that use the CPU or the GPU, a plain-language summary,
// and how two time ranges differ. Pure functions; the page runs the SQL.
//
// Two kinds: CPU (profile_type 'cpu': value = samples, weight_ns = CPU time) and GPU (Leasyd's GPU
// profiler, profile_type 'gpu_kernel_time': each GPU kernel as the leaf under the CPU stack that
// launched it, value = weight_ns = nanoseconds the kernel ran, and the device in gpu.device). Every
// function below works on StackRow.samples, which for GPU rows is GPU nanoseconds.
import { sqlString } from "./sql";

export type StackRow = { frames: string[]; samples: number; cpu_ns: number };

export type Kind = "cpu" | "gpu";
export const PROFILE_TYPE: Record<Kind, string> = { cpu: "cpu", gpu: "gpu_kernel_time" };
/** What the kind's time is called in sentences ("of the CPU time"). */
export const KIND_WORD: Record<Kind, string> = { cpu: "CPU", gpu: "GPU" };

export type FlameNode = { name: string; total: number; self: number; children: FlameNode[] };

/** Sample counts and CPU time per stack -> one tree (root "all"), children widest first. */
export function buildTree(rows: StackRow[]): FlameNode {
  const root: FlameNode = { name: "all", total: 0, self: 0, children: [] };
  const index = new Map<FlameNode, Map<string, FlameNode>>();
  for (const r of rows) {
    if (!(r.samples > 0)) continue;
    root.total += r.samples;
    let node = root;
    for (const name of r.frames) {
      let kids = index.get(node);
      if (!kids) index.set(node, (kids = new Map()));
      let child = kids.get(name);
      if (!child) {
        child = { name, total: 0, self: 0, children: [] };
        kids.set(name, child);
        node.children.push(child);
      }
      child.total += r.samples;
      node = child;
    }
    node.self += r.samples;
  }
  const sort = (n: FlameNode) => { n.children.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)); n.children.forEach(sort); };
  sort(root);
  return root;
}

/** The node at a path of names below the root (the zoomed-in frame), or null when it no longer exists. */
export function nodeAt(root: FlameNode, path: string[]): FlameNode | null {
  let node: FlameNode | undefined = root;
  for (const name of path) {
    node = node.children.find((c) => c.name === name);
    if (!node) return null;
  }
  return node;
}

export type Bar = { name: string; depth: number; x: number; w: number; total: number; self: number; path: string[] };

/** Bars to draw for a (sub)tree: x and w as fractions of the node's width; bars narrower than minW
 *  (and everything under them) are left out, as are levels below maxDepth. */
export function layout(node: FlameNode, path: string[], minW = 0.002, maxDepth = 128): Bar[] {
  const out: Bar[] = [];
  const total = node.total || 1;
  const walk = (n: FlameNode, depth: number, x: number, p: string[]) => {
    const w = n.total / total;
    if (w < minW || depth > maxDepth) return;
    out.push({ name: n.name, depth, x, w, total: n.total, self: n.self, path: p });
    let cx = x;
    for (const c of n.children) {
      walk(c, depth + 1, cx, [...p, c.name]);
      cx += c.total / total;
    }
  };
  walk(node, 0, 0, path);
  return out;
}

export type FnRow = { name: string; self: number; total: number };

/** Per function: samples where it was running itself (the leaf), and where it was on the stack at all
 *  (counted once per stack, so recursion doesn't count twice). Most self time first. */
export function topFunctions(rows: StackRow[]): FnRow[] {
  const fns = new Map<string, FnRow>();
  const get = (name: string) => { let f = fns.get(name); if (!f) fns.set(name, (f = { name, self: 0, total: 0 })); return f; };
  for (const r of rows) {
    if (!(r.samples > 0) || !r.frames.length) continue;
    get(r.frames[r.frames.length - 1]).self += r.samples;
    for (const name of new Set(r.frames)) get(name).total += r.samples;
  }
  return [...fns.values()].sort((a, b) => b.self - a.self || b.total - a.total || a.name.localeCompare(b.name));
}

export const totalSamples = (rows: StackRow[]) => rows.reduce((s, r) => s + (r.samples > 0 ? r.samples : 0), 0);

/** One or two sentences a person can act on: where most of the CPU (or GPU) time went, and from where
 *  it was called (for the GPU: the function that launched the kernel). */
export function summary(rows: StackRow[], kind: Kind = "cpu"): string {
  const total = totalSamples(rows);
  if (!total) return "";
  const [top] = topFunctions(rows);
  const share = Math.round((100 * top.self) / total);
  const callers = new Map<string, number>();
  for (const r of rows) {
    const n = r.frames.length;
    const by = n >= 2 && r.frames[n - 1] === top.name ? (kind === "gpu" ? launcherOf(r.frames) : r.frames[n - 2]) : null;
    if (by) callers.set(by, (callers.get(by) ?? 0) + r.samples);
  }
  const caller = [...callers.entries()].sort((a, b) => b[1] - a[1])[0];
  const verb = kind === "gpu" ? "launched" : "called";
  const from = caller && caller[1] / top.self >= 0.5 ? `, mostly ${verb} from ${caller[0]}` : "";
  return `${share}% of the ${KIND_WORD[kind]} time went to ${top.name}${from}.`;
}

export type DiffRow = { name: string; before: number; after: number; delta: number };

/** How each function's share of the CPU (its self time, as a fraction of its range's total) changed from
 *  range A to range B. Shares, not counts, so ranges with different traffic compare fairly. Biggest
 *  changes first; functions under minShare in both ranges are left out. */
export function diffFunctions(a: StackRow[], b: StackRow[], minShare = 0.005): DiffRow[] {
  const ta = totalSamples(a), tb = totalSamples(b);
  const sa = new Map(topFunctions(a).map((f) => [f.name, ta ? f.self / ta : 0]));
  const sb = new Map(topFunctions(b).map((f) => [f.name, tb ? f.self / tb : 0]));
  const out: DiffRow[] = [];
  for (const name of new Set([...sa.keys(), ...sb.keys()])) {
    const before = sa.get(name) ?? 0, after = sb.get(name) ?? 0;
    if (before < minShare && after < minShare) continue;
    out.push({ name, before, after, delta: after - before });
  }
  return out.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || x.name.localeCompare(y.name));
}

/** A one-line verdict on a comparison: the function whose share changed most, if it changed noticeably. */
export function diffSummary(rows: DiffRow[], total: { before: number; after: number }, kind: Kind = "cpu"): string {
  if (!total.before || !total.after) return "";
  const k = KIND_WORD[kind];
  const top = [...rows].sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta))[0];
  if (!top || Math.abs(top.delta) < 0.02) return `No function's share of the ${k} changed by more than 2 points.`;
  const pct = (v: number) => Math.round(v * 100), pts = pct(Math.abs(top.delta));
  if (top.delta > 0 && top.before < 0.005) return `New in this range: ${top.name} now takes ${pct(top.after)}% of the ${k} time.`;
  if (top.delta < 0 && top.after < 0.005) return `${top.name} took ${pct(top.before)}% of the ${k} time before and almost none now.`;
  return `${top.name} went from ${pct(top.before)}% to ${pct(top.after)}% of the ${k} time (${top.delta > 0 ? "+" : "−"}${pts} points).`;
}

/** SQL for one service's stacks in a range (the range itself is the query's start and end): CPU, or
 *  GPU time, optionally on one GPU device. */
export function stacksSql(service: string, kind: Kind = "cpu", device: string | null = null, limit = 5000): string {
  const dev = kind === "gpu" && device != null ? ` AND resource_attributes['gpu.device'] = ${sqlString(device)}` : "";
  return `SELECT frames, sum(value) AS samples, sum(weight_ns) AS cpu_ns FROM profiles
WHERE service = ${sqlString(service)} AND profile_type = '${PROFILE_TYPE[kind]}'${dev}
GROUP BY frames ORDER BY samples DESC LIMIT ${limit}`;
}

/** Services with profiles: CPU samples, and GPU time when the GPU profiler runs. */
export const SERVICES_SQL = `SELECT service, sum(value) FILTER (WHERE profile_type = 'cpu') AS samples,
  sum(weight_ns) FILTER (WHERE profile_type = 'gpu_kernel_time') AS gpu_ns
FROM profiles WHERE profile_type IN ('cpu', 'gpu_kernel_time')
GROUP BY service ORDER BY samples DESC NULLS LAST, gpu_ns DESC LIMIT 500`;

/** Per GPU device: its share of the GPU time and the function behind most of it (the kernel's
 *  launcher), from rows that each carry their device. */
export type DeviceRow = { device: string; ns: number; topLauncher: string | null; topKernel: string | null };
export function byDevice(rows: (StackRow & { device: string })[]): DeviceRow[] {
  const out = new Map<string, { ns: number; launch: Map<string, number>; kernel: Map<string, number> }>();
  for (const r of rows) {
    if (!(r.samples > 0) || !r.frames.length) continue;
    let d = out.get(r.device);
    if (!d) out.set(r.device, (d = { ns: 0, launch: new Map(), kernel: new Map() }));
    d.ns += r.samples;
    const kernel = r.frames[r.frames.length - 1], launcher = launcherOf(r.frames);
    d.kernel.set(kernel, (d.kernel.get(kernel) ?? 0) + r.samples);
    if (launcher) d.launch.set(launcher, (d.launch.get(launcher) ?? 0) + r.samples);
  }
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
  return [...out.entries()].map(([device, d]) => ({ device, ns: d.ns, topLauncher: top(d.launch), topKernel: top(d.kernel) }))
    .sort((a, b) => a.device.localeCompare(b.device, undefined, { numeric: true }));
}

/** One service's GPU stacks with their device, for byDevice. */
export function deviceStacksSql(service: string, limit = 5000): string {
  return `SELECT resource_attributes['gpu.device'] AS device, frames, sum(value) AS samples, sum(weight_ns) AS cpu_ns FROM profiles
WHERE service = ${sqlString(service)} AND profile_type = 'gpu_kernel_time'
GROUP BY device, frames ORDER BY samples DESC LIMIT ${limit}`;
}

/** A C++ (Itanium ABI) symbol's readable name, without its argument types, as profilers show it:
 *  "_Z19matmul_tiled_kernelPKfS0_Pfi" -> "matmul_tiled_kernel", "_ZN5torch3fooEv" -> "torch::foo".
 *  CUDA kernels arrive mangled. Anything it can't read comes back unchanged. */
export function demangle(sym: string): string {
  if (!sym.startsWith("_Z")) return sym;
  let i = 2;
  const name = (): string | null => {   // <length><identifier>
    const m = /^\d+/.exec(sym.slice(i));
    if (!m) return null;
    const n = Number(m[0]);
    i += m[0].length;
    if (!n || i + n > sym.length) return null;
    const id = sym.slice(i, i + n);
    i += n;
    return id.startsWith("_GLOBAL__N") ? "(anonymous namespace)" : id;
  };
  const skipRef = () => {   // S_, S0_, T_, T1_ (references), or St, Sa, ... (std abbreviations)
    if (/[0-9A-Z_]/.test(sym[i + 1] ?? "")) { const e = sym.indexOf("_", i + 1); i = e < 0 ? sym.length : e + 1; }
    else i += 2;
  };
  const skipTemplateArgs = () => {   // I ... E, nested; the arguments are left out
    const open: string[] = [];   // what each pending E closes
    do {
      const c = sym[i];
      if (/\d/.test(c)) {
        if (open[open.length - 1] === "V") { while (/[n0-9]/.test(sym[i] ?? "")) i++; continue; }   // a literal's value
        if (name() == null) { i = sym.length; return; }
        continue;
      }
      if (c === "S" || c === "T") { skipRef(); continue; }
      if (c === "L") {   // a literal: L <type> <value> E, or L _Z <name> E
        if (sym.startsWith("_Z", i + 1)) { i += 3; open.push("L"); continue; }
        if (!/[a-z]/.test(sym[i + 1] ?? "")) { i++; open.push("V"); continue; }   // of a named type (an enum): its value follows the type
        i += 2;
        while (/[n0-9]/.test(sym[i] ?? "")) i++;
        if (sym[i] === "E") i++;
        continue;
      }
      if (c === "U" && sym[i + 1] === "l") { i += 2; open.push("U"); continue; }   // a lambda: Ul <params> E [n]_
      if ("FIJNXZ".includes(c)) open.push(c);   // function type, template args, pack, nested name, expression, local name
      else if (c === "E") {
        if (open.pop() === "U") {   // the lambda's number: [n]_
          i++;
          while (/\d/.test(sym[i] ?? "")) i++;
          if (sym[i] === "_") i++;
          continue;
        }
      }
      i++;
    } while (open.length > 0 && i < sym.length);
  };
  if (sym[i] === "L") i++;
  const parts: string[] = [];
  if (sym[i] === "N") {
    i++;
    while (/[rVKRO]/.test(sym[i] ?? "")) i++;
    while (i < sym.length && sym[i] !== "E") {
      if (sym.startsWith("St", i)) { parts.push("std"); i += 2; }
      else if (sym[i] === "S") skipRef();   // a back-reference to a prefix already named
      else if (sym[i] === "I") skipTemplateArgs();
      else if (sym[i] === "C" && /[1-5]/.test(sym[i + 1] ?? "")) { parts.push(parts[parts.length - 1] ?? "?"); i += 2; }
      else if (sym[i] === "D" && /[0-5]/.test(sym[i + 1] ?? "")) { parts.push(`~${parts[parts.length - 1] ?? "?"}`); i += 2; }
      else { const id = name(); if (id == null) return sym; parts.push(id); }
    }
    if (sym[i] !== "E") return sym;
  } else {
    if (sym.startsWith("St", i)) { parts.push("std"); i += 2; }
    const id = name();
    if (id == null) return sym;
    parts.push(id);
  }
  return parts.length ? parts.join("::") : sym;
}

/** A frame without a name: native code the host had no symbols for ("libtorch_cuda.so+0x4a21f0", "0x4a21f0"). */
export const unnamed = (name: string) => /\+0x[0-9a-f]+$/.test(name) || /^0x[0-9a-f]+$/.test(name);

/** The stacks without frames that have no name (library code the host had no symbols for), so a stack
 *  reads as the user's own functions: an unnamed frame's time goes to the nearest named function that
 *  called it. Stacks that had no named frame at all become one "(code without names)" stack; stacks
 *  that become equal are added together. */
export const NO_NAMES = "(code without names)";
export function namedOnly(rows: StackRow[]): StackRow[] {
  const out = new Map<string, StackRow>();
  for (const r of rows) {
    let frames = r.frames.filter((f) => !unnamed(f));
    if (!frames.length) frames = [NO_NAMES];
    const k = frames.join("\u0000");
    const have = out.get(k);
    if (have) { have.samples += r.samples; have.cpu_ns += r.cpu_ns; }
    else out.set(k, { frames, samples: r.samples, cpu_ns: r.cpu_ns });
  }
  return [...out.values()];
}

/** Who launched a GPU kernel (the stack's leaf): the nearest named frame above it, skipping library code
 *  without symbols (PyTorch's C++, the CUDA runtime), so it names the user's function. */
export function launcherOf(frames: string[]): string | null {
  for (let i = frames.length - 2; i >= 0; i--) if (!unnamed(frames[i])) return frames[i];
  return null;
}

/** A stable colour for a frame: by kind (kernel, native without symbols, runtime) and name. */
export function frameColor(name: string): string {
  if (unnamed(name)) return "var(--series-6)";   // native, no symbols
  if (/^(do_syscall|entry_SYSCALL|__x64_sys|__arm64_sys|ksys_|vfs_|tcp_|ip_|sock_|schedule|page_fault|exc_page)/.test(name)) return "var(--series-4)";
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return `var(--series-${(h % 3) + 1})`;
}
