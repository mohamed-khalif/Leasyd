import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTree, byDevice, demangle, launcherOf, namedOnly, NO_NAMES, deviceStacksSql, diffFunctions, diffSummary, layout, nodeAt, SERVICES_SQL, stacksSql, summary, topFunctions,
  type StackRow } from "./flame";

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

// GPU: "samples" holds kernel nanoseconds; the leaf frame is the CUDA kernel, the one above it launched it.
const G = [
  { device: "0", ...row("main train forward matmul gemm_kernel", 90) },
  { device: "0", ...row("main train backward relu_backward_kernel", 10) },
  { device: "1", ...row("main train forward matmul gemm_kernel", 15) },
  { device: "1", ...row("main train backward relu_backward_kernel", 5) },
];

test("GPU time per device names the top launcher and kernel", () => {
  assert.deepEqual(byDevice([...G].reverse()), [
    { device: "0", ns: 100, topLauncher: "matmul", topKernel: "gemm_kernel" },
    { device: "1", ns: 20, topLauncher: "matmul", topKernel: "gemm_kernel" },
  ]);
  assert.deepEqual(byDevice([{ device: "10", ...row("k", 1) }, { device: "2", ...row("k", 1) }]).map((d) => d.device), ["2", "10"]);
});

test("the GPU summary says which kernel and who launched it", () => {
  assert.equal(summary(G, "gpu"), "88% of the GPU time went to gemm_kernel, mostly launched from matmul.");
  assert.equal(summary(A), "60% of the CPU time went to compute, mostly called from handle.");
});

test("GPU queries read gpu_kernel_time, one device when asked", () => {
  const all = stacksSql("trainer", "gpu");
  assert.match(all, /profile_type = 'gpu_kernel_time'/);
  assert.doesNotMatch(all, /gpu\.device/);
  assert.match(stacksSql("trainer", "gpu", "1"), /resource_attributes\['gpu\.device'\] = '1'/);
  assert.match(stacksSql("trainer", "gpu", "x' OR 1=1 --"), /= 'x'' OR 1=1 --'/);
  assert.doesNotMatch(stacksSql("trainer", "cpu", "1"), /gpu\.device/);
  assert.match(deviceStacksSql("trainer"), /^SELECT resource_attributes\['gpu\.device'\] AS device, frames/);
  assert.match(SERVICES_SQL, /FILTER \(WHERE profile_type = 'gpu_kernel_time'\) AS gpu_ns/);
});

test("the launcher is the nearest named function, past library code without symbols", () => {
  const f = "main train_step forward libtorch_cuda.so+0x4a21f0 libcudart.so+0x1f00 0x7f00 ampere_sgemm".split(" ");
  assert.equal(launcherOf(f), "forward");
  assert.equal(launcherOf(["libcudart.so+0x1f00", "k"]), null);
  const rows = [{ device: "0", ...row(f.join(" "), 10) }];
  assert.equal(byDevice(rows)[0].topLauncher, "forward");
  assert.equal(summary(rows, "gpu"), "100% of the GPU time went to ampere_sgemm, mostly launched from forward.");
});

test("C++ and CUDA kernel names read as their plain names", () => {
  assert.equal(demangle("_Z19matmul_tiled_kernelPKfS0_Pfi"), "matmul_tiled_kernel");
  assert.equal(demangle("_Z19vector_scale_kernelPffi"), "vector_scale_kernel");
  // PyTorch's kernels are templates: the arguments are left out.
  assert.equal(demangle("_ZN2at6native29vectorized_elementwise_kernelILi4ENS0_11FillFunctorIfEESt5arrayIPcLm1EEEEviT0_T1_"),
    "at::native::vectorized_elementwise_kernel");
  assert.equal(demangle("_ZN2at6native18elementwise_kernelILi128ELi2EZNS0_22gpu_kernel_impl_nocastIZZZNS0_23direct_copy_kernel_cudaERNS_18TensorIteratorBaseEENKUlvE1_clEvENKUlvE5_clEvEUlfE_EEvS4_RKT_EUliE_EEviT1_"),
    "at::native::elementwise_kernel");
  assert.equal(demangle("_ZN5torch8autograd6engine4callEv"), "torch::autograd::engine::call");
  assert.equal(demangle("_ZNSt6vectorIiSaIiEE9push_backEOi"), "std::vector::push_back");
  assert.equal(demangle("_ZN7cutlass6KernelINS_4gemm6kernel4GemmEEEvNT_6ParamsE"), "cutlass::Kernel");
  assert.equal(demangle("_ZN12_GLOBAL__N_13runEv"), "(anonymous namespace)::run");
  assert.equal(demangle("_ZN3FooC2Ev"), "Foo::Foo");
  assert.equal(demangle("_ZN3FooD1Ev"), "Foo::~Foo");
  assert.equal(demangle("_ZL6helperv"), "helper");
  for (const keep of ["main", "torch.matmul", "libcuda.so+0x4a21", "_Z", "_Zfoo", "_Z99x"]) assert.equal(demangle(keep), keep);
});

test("named code only: unnamed library frames go, their time stays with the function that called them", () => {
  const rows = [
    row("python3.11+0x1094 libpython3.11.so.1.0+0x2a7a8c main synchronize libcuda.so.595+0x416710", 30),
    row("python3.11+0x1094 libpython3.11.so.1.0+0x2b8075 main synchronize libcuda.so.595+0x21ea7e", 20),
    row("libc.so.6+0x110b3f libgomp.so.1+0x1b497", 5),
    row("main train_step libtorch_cuda.so+0x3ec6dd2 volta_sgemm_128x128_tn", 10),
  ];
  const out = namedOnly(rows);
  assert.deepEqual(out.map((r) => [r.frames.join(" "), r.samples]), [
    ["main synchronize", 50], [NO_NAMES, 5], ["main train_step volta_sgemm_128x128_tn", 10]]);
  assert.equal(summary(out), "77% of the CPU time went to synchronize, mostly called from main.");
  assert.equal(rows[0].frames.length, 5, "the input is left as it was");
});
