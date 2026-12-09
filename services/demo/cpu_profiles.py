"""Demo CPU and GPU profiles for the web app's local preview (services/web/mock/engine_server.py): rows as ingest
stores them (ingest/profiles.py: {"resourceProfileRows": [{resource, rows}]}), one minute at a time, for
three of the demo shop's services. During the shop's incidents (demo.incident) fraud-detection spends far
more of its CPU in a regular expression, so the Profiling page's comparison has something to find.
Not deployed; nothing else reads it."""
import random

import demo

PERIOD_NS = 50_000_000      # 20 samples a second

# service -> (language, [(stack root first, weight)])
STACKS = {
    "fraud-detection": ("java", [
        ("java.lang.Thread.run;org.apache.kafka.clients.consumer.KafkaConsumer.poll;"
         "com.shop.fraud.Consumer.handle;com.shop.fraud.Rules.score;com.shop.fraud.Rules.matchCard", 30),
        ("java.lang.Thread.run;org.apache.kafka.clients.consumer.KafkaConsumer.poll;"
         "com.shop.fraud.Consumer.handle;com.shop.fraud.Model.predict;ai.onnxruntime.OrtSession.run", 40),
        ("java.lang.Thread.run;org.apache.kafka.clients.consumer.KafkaConsumer.poll;"
         "com.shop.fraud.Consumer.handle;com.fasterxml.jackson.databind.ObjectMapper.readValue", 15),
        ("java.lang.Thread.run;jdk.internal.misc.Unsafe.park;do_syscall_64;__x64_sys_futex", 5),
        ("GC Thread#0;G1ParEvacuateFollowersClosure::do_void", 10),
    ]),
    "recommendation": ("python", [
        ("<module>;serve;grpc._server._handle_call;recommendation_server.ListRecommendations;"
         "recommendation_server.get_product_list;random.sample", 20),
        ("<module>;serve;grpc._server._handle_call;recommendation_server.ListRecommendations;"
         "recommendation_server.score;numpy.dot", 45),
        ("<module>;serve;grpc._server._handle_call;recommendation_server.ListRecommendations;"
         "json.dumps;json.encoder.JSONEncoder.iterencode", 25),
        ("<module>;serve;grpc._server._handle_call;do_syscall_64;__x64_sys_epoll_wait", 10),
    ]),
    "checkout": ("go", [
        ("runtime.goexit;checkout+0x4a21f0;checkout+0x4b1180;checkout+0x5c0e44", 50),
        ("runtime.goexit;checkout+0x4a21f0;checkout+0x4c9a10", 30),
        ("runtime.goexit;runtime.gcBgMarkWorker;runtime.scanobject", 20),
    ]),
}
# recommendation also scores on two GPUs: CUDA kernels (leaf) and the Python code that launched them,
# as the GPU profiler reports them (profile type gpu_kernel_time, value = kernel nanoseconds, one
# resource per device, tagged gpu.device as ingest stores it).
GPU_SCORE = ("<module>;serve;grpc._server._handle_call;recommendation_server.ListRecommendations;"
             "recommendation_server.score;torch.nn.modules.module.Module._call_impl;model.forward")
GPU_STACKS = {
    "0": [(GPU_SCORE + ";torch.matmul;ampere_sgemm_128x64_tn", 55),
          (GPU_SCORE + ";torch.softmax;softmax_warp_forward", 15),
          (GPU_SCORE[:GPU_SCORE.rindex(";")] + ";recommendation_server.embed;embedding_lookup_kernel", 10)],
    "1": [(GPU_SCORE + ";torch.matmul;ampere_sgemm_128x64_tn", 20),
          (GPU_SCORE + ";torch.topk;radix_topk_kernel", 5)],
}
GPU_UNIT_NS = 250_000_000   # ns of kernel time per weight unit per minute (GPU 0 about 35% busy)

INCIDENT_STACK = ("java.lang.Thread.run;org.apache.kafka.clients.consumer.KafkaConsumer.poll;"
                  "com.shop.fraud.Consumer.handle;com.shop.fraud.Rules.score;com.shop.fraud.Rules.matchCard;"
                  "java.util.regex.Pattern$Loop.match", 160)


def _attrs(d):
    return [{"key": k, "value": {"stringValue": v}} for k, v in d.items()]


def documents(minute):
    """{"profiles": doc} for one minute (minute: minutes since 1970), samples scaled by the shop's load."""
    rng = random.Random(minute)
    out = []
    for svc, (lang, stacks) in STACKS.items():
        pod = demo.PODS[svc][0]
        stacks = stacks + ([INCIDENT_STACK] if svc == "fraud-detection" and demo.incident(minute) else [])
        rows = []
        for frames, weight in stacks:
            n = int(weight * 12 * demo.load(minute) * rng.uniform(0.85, 1.15))
            if n > 0:
                rows.append({"t": str(minute * 60 * 10**9 + rng.randrange(60) * 10**9), "type": "cpu", "value": n,
                             "weight_ns": str(n * PERIOD_NS), "frames": frames.split(";")})
        out.append({"resource": {"attributes": _attrs({
            "service.name": svc, "k8s.pod.name": pod, "k8s.namespace.name": "shop", "k8s.deployment.name": svc,
            "process.executable.name": {"java": "java", "python": "python3.12", "go": "checkout"}[lang],
            "host.name": demo.NODES[0]})}, "rows": rows})
    for device, stacks in GPU_STACKS.items():
        rows = []
        for frames, weight in stacks:
            ns = int(weight * GPU_UNIT_NS * demo.load(minute) * rng.uniform(0.85, 1.15))
            rows.append({"t": str(minute * 60 * 10**9 + rng.randrange(60) * 10**9), "type": "gpu_kernel_time",
                         "value": ns, "weight_ns": str(ns), "frames": frames.split(";")})
        out.append({"resource": {"attributes": _attrs({
            "service.name": "recommendation", "k8s.pod.name": demo.PODS["recommendation"][0],
            "k8s.namespace.name": "shop", "k8s.deployment.name": "recommendation",
            "process.executable.name": "python3.12", "host.name": demo.NODES[0], "gpu.device": device})},
            "rows": rows})
    return {"profiles": {"resourceProfileRows": out}}
