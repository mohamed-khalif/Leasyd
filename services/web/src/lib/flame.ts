// CPU profiles (the profiles table: one row per stack, frames root first) -> what the Profiling page
// shows: a flame graph's tree, the functions that use the CPU, a plain-language summary, and how two
// time ranges differ. Pure functions; the page runs the SQL.
import { sqlString } from "./sql";

export type StackRow = { frames: string[]; samples: number; cpu_ns: number };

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

/** One or two sentences a person can act on: where most of the CPU went, and from where it was called. */
export function summary(rows: StackRow[]): string {
  const total = totalSamples(rows);
  if (!total) return "";
  const [top] = topFunctions(rows);
  const share = Math.round((100 * top.self) / total);
  const callers = new Map<string, number>();
  for (const r of rows) {
    const n = r.frames.length;
    if (n >= 2 && r.frames[n - 1] === top.name) callers.set(r.frames[n - 2], (callers.get(r.frames[n - 2]) ?? 0) + r.samples);
  }
  const caller = [...callers.entries()].sort((a, b) => b[1] - a[1])[0];
  const from = caller && caller[1] / top.self >= 0.5 ? `, mostly called from ${caller[0]}` : "";
  return `${share}% of the CPU time went to ${top.name}${from}.`;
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
export function diffSummary(rows: DiffRow[], total: { before: number; after: number }): string {
  if (!total.before || !total.after) return "";
  const top = [...rows].sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta))[0];
  if (!top || Math.abs(top.delta) < 0.02) return "No function's share of the CPU changed by more than 2 points.";
  const pct = (v: number) => Math.round(v * 100), pts = pct(Math.abs(top.delta));
  if (top.delta > 0 && top.before < 0.005) return `New in this range: ${top.name} now takes ${pct(top.after)}% of the CPU time.`;
  if (top.delta < 0 && top.after < 0.005) return `${top.name} took ${pct(top.before)}% of the CPU time before and almost none now.`;
  return `${top.name} went from ${pct(top.before)}% to ${pct(top.after)}% of the CPU time (${top.delta > 0 ? "+" : "−"}${pts} points).`;
}

/** SQL for one service's CPU stacks in a range (the range itself is the query's start and end). */
export function stacksSql(service: string, limit = 5000): string {
  return `SELECT frames, sum(value) AS samples, sum(weight_ns) AS cpu_ns FROM profiles
WHERE service = ${sqlString(service)} AND profile_type = 'cpu'
GROUP BY frames ORDER BY samples DESC LIMIT ${limit}`;
}

export const SERVICES_SQL = `SELECT service, sum(value) AS samples FROM profiles WHERE profile_type = 'cpu'
GROUP BY service ORDER BY samples DESC LIMIT 500`;

/** A stable colour for a frame: by kind (kernel, native without symbols, runtime) and name. */
export function frameColor(name: string): string {
  if (/\+0x[0-9a-f]+$/.test(name) || /^0x[0-9a-f]+$/.test(name)) return "var(--series-6)";   // native, no symbols
  if (/^(do_syscall|entry_SYSCALL|__x64_sys|__arm64_sys|ksys_|vfs_|tcp_|ip_|sock_|schedule|page_fault|exc_page)/.test(name)) return "var(--series-4)";
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return `var(--series-${(h % 3) + 1})`;
}
