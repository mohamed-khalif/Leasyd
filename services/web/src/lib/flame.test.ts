import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTree, diffFunctions, diffSummary, layout, nodeAt, stacksSql, summary, topFunctions, type StackRow } from "./flame";

const row = (frames: string, samples: number): StackRow => ({ frames: frames.split(" "), samples, cpu_ns: samples * 50e6 });
const A: StackRow[] = [row("main handle compute", 60), row("main handle db.query", 30), row("main gc", 10)];
const B: StackRow[] = [row("main handle compute", 30), row("main handle db.query", 30), row("main handle json.loads", 40)];
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("stacks add up into one tree, widest first", () => {
  const t = buildTree(A);
  assert.equal(t.total, 100);
  const main = t.children[0];
  assert.equal(main.name, "main");
  assert.deepEqual(main.children.map((c) => [c.name, c.total]), [["handle", 90], ["gc", 10]]);
  assert.equal(nodeAt(t, ["main", "handle", "compute"])?.self, 60);
  assert.equal(nodeAt(t, ["main", "nope"]), null);
});

test("bars are fractions of the zoomed node, slivers left out", () => {
  const t = buildTree([...A, row("main tiny", 0.1)]);
  const bars = layout(t, [], 0.01);
  const compute = bars.find((b) => b.name === "compute")!;
  assert.equal(compute.depth, 3);
  close(compute.w, 0.6, 1e-3);                     // of 100.1 samples
  close(bars.find((b) => b.name === "db.query")!.x, 0.6, 1e-3);
  assert.equal(bars.some((b) => b.name === "tiny"), false);
  const zoom = layout(nodeAt(t, ["main", "handle"])!, ["main", "handle"]);
  assert.deepEqual([zoom[0].name, zoom[0].depth, zoom[0].x, zoom[0].w], ["handle", 0, 0, 1]);
  assert.deepEqual(zoom.find((b) => b.name === "compute")!.path, ["main", "handle", "compute"]);
});

test("functions ranked by self time; recursion counted once", () => {
  const fns = topFunctions([...A, row("main walk walk walk", 5)]);
  assert.deepEqual(fns[0], { name: "compute", self: 60, total: 60 });
  assert.deepEqual(fns.find((f) => f.name === "walk"), { name: "walk", self: 5, total: 5 });
  assert.equal(fns.find((f) => f.name === "main")!.total, 105);
});

test("the summary says where the CPU went and from where", () => {
  assert.equal(summary(A), "60% of the CPU time went to compute, mostly called from handle.");
  assert.equal(summary([]), "");
});

test("comparison by share, biggest change first", () => {
  const d = diffFunctions(A, B);
  assert.equal(d[0].name, "json.loads");
  assert.deepEqual([d[0].before, d[0].after], [0, 0.4]);
  const c = d.find((r) => r.name === "compute")!;
  assert.deepEqual([c.before, c.after], [0.6, 0.3]);
  close(d.find((r) => r.name === "db.query")!.delta, 0);
});

test("the comparison names the function that grew", () => {
  const t = { before: 100, after: 100 };
  assert.equal(diffSummary(diffFunctions(A, B), t), "New in this range: json.loads now takes 40% of the CPU time.");
  const C: StackRow[] = [row("main handle compute", 70), row("main handle db.query", 20), row("main gc", 10)];
  assert.equal(diffSummary(diffFunctions(A, C), t), "compute went from 60% to 70% of the CPU time (+10 points).");
  assert.match(diffSummary(diffFunctions(A, A), t), /No function's share/);
  assert.equal(diffSummary(diffFunctions(B, A), t), "json.loads took 40% of the CPU time before and almost none now.");
  assert.equal(diffSummary(diffFunctions(C, A), t), "compute went from 70% to 60% of the CPU time (−10 points).");
  assert.equal(diffSummary([], { before: 0, after: 100 }), "");
});

test("the service name is one SQL string", () => {
  assert.match(stacksSql("a'b"), /service = 'a''b'/);
});
