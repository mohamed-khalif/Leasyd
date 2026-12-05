"""Demo CPU profiles for the web app's local preview (services/web/mock/engine_server.py): rows as ingest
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
    return {"profiles": {"resourceProfileRows": out}}
