#!/usr/bin/env bash
# Sends an EC2 server's telemetry to Leasyd: installs the OpenTelemetry Collector (contrib) as a
# service that
#   - collects the server's own metrics (CPU, memory, disk, network, load, processes) every 30 s
#     and its system logs (journald),
#   - receives your applications' traces, metrics and logs on localhost:4317 (gRPC) and :4318 (HTTP),
#   - adds the EC2 details (instance id, type, region, ...) and forwards everything to Leasyd.
# Unless --no-ebpf, also OpenTelemetry eBPF Instrumentation (OBI, a systemd service): every app on
# the server (any language, also in Docker or ECS containers) shows up with its requests, errors,
# latency, connections and traces, with no code change. Traces kept: all with an error, all slower
# than 1 s, and PERCENT % of the rest (--ebpf-traces, default 10; off: metrics only). Needs Linux 5.8+
# with BTF (Amazon Linux 2023, Ubuntu 22.04+). On ECS container instances, give the instance role
# ecs:ListTasks and ecs:DescribeTasks so containers are named after their ECS service.
# Optional --sample-app also installs a small two-service shop (Python, auto-instrumented) with
# steady traffic, so you see traces even before your own app is instrumented.
# Optional --gpu (servers with NVIDIA GPUs, the driver and Docker with NVIDIA's container toolkit):
# runs NVIDIA's dcgm-exporter in Docker and sends each GPU's usage, memory, temperature, power and
# errors (Leasyd > GPUs). Slurm: set DCGM_HPC_JOB_DIR to your job-mapping directory to see jobs.
# Optional --profiling: CPU profiling of every process on the server (OpenTelemetry's eBPF profiler,
# its own collector build, as the systemd service leasyd-profiler): which functions use the CPU, as
# flame graphs (Leasyd > Profiling). About 20 samples a second per CPU; no code change. Names follow
# the process's OTEL_SERVICE_NAME, else its program. Linux 5.10+. Profiles are a beta signal in
# OpenTelemetry, so this is beta in Leasyd too. Re-running without it turns profiling off.
# --profiling with --gpu (x86_64): Leasyd's GPU profiler instead, CPU and GPU in one: also which
# functions keep the GPUs busy (each CUDA kernel's GPU time under the code that launched it, per GPU).
# Your CUDA program must be started with CUDA_INJECTION64_PATH=/opt/leasyd/gpu/libparcagpucupti.so
# (the script prints how); programs started without it are profiled on the CPU only.
#
#   sudo LEASYD_API_KEY=obs_... bash setup.sh [--sample-app] [--gpu] [--profiling] [--ebpf-traces PERCENT|off] [--no-ebpf]
#
# Amazon Linux 2023 or Ubuntu 22.04+/24.04, x86_64 or arm64. Safe to re-run (to change the key too).
set -euo pipefail
: "${LEASYD_API_KEY:?set LEASYD_API_KEY to an API key that sends data (Leasyd > Settings > API keys)}"
LEASYD_ENDPOINT="${LEASYD_ENDPOINT:-https://ingest.leasyd.com}"
HOST_SERVICE="${HOST_SERVICE:-ec2-host}"      # service name for the server's own metrics and logs
OTELCOL_VERSION="${OTELCOL_VERSION:-0.161.0}"
DCGM_IMAGE="${DCGM_IMAGE:-nvcr.io/nvidia/k8s/dcgm-exporter:4.6.1-4.8.4-distroless}"
OBI_VERSION="${OBI_VERSION:-v0.14.0}"
PROFILER_VERSION="0.166.0"     # OpenTelemetry Collector for eBPF profiling (otelcol-ebpf-profiler), pinned:
PROFILER_SHA256_amd64="d0f999c721d8a3bc8a6f20f822c510fca8cfc40231f497dd09d7d65b7c470bd6"
PROFILER_SHA256_arm64="824e0d1c37bde12915a0b4b37666aaae7e7764fc33fef63341fde28097a3a900"
GPU_PROFILER_VERSION="2026.12.09-3"   # Leasyd's GPU profiler (github.com/mohamed-khalif/leasyd-profiler), pinned:
GPU_PROFILER_SHA256_amd64="a55e409ac22547320c63f95dcaea26060453dbcd0208a85d97bb659f3acbfb33"
GPU_LIB=/opt/leasyd/gpu/libparcagpucupti.so
INSTALL_BASE="${LEASYD_INSTALL_BASE:-https://app.leasyd.com/install}"
SAMPLE_APP=false GPU=false EBPF=true EBPF_TRACES=10 PROFILING=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --sample-app) SAMPLE_APP=true ;;
    --gpu) GPU=true ;;
    --profiling) PROFILING=true ;;
    --no-ebpf) EBPF=false ;;
    --ebpf-traces) EBPF_TRACES="${2:?--ebpf-traces needs a percentage or off}"; shift ;;
    *) echo "unknown option $1 (options: --sample-app, --gpu, --profiling, --ebpf-traces PERCENT|off, --no-ebpf)" >&2; exit 2 ;;
  esac
  shift
done
if [[ "$EBPF_TRACES" == off ]]; then SAMPLER=always_off EBPF_TRACES=0
elif [[ "$EBPF_TRACES" =~ ^([0-9]|[1-9][0-9]|100)$ ]]; then SAMPLER=always_on
else echo "--ebpf-traces: a percentage 0-100, or off" >&2; exit 2; fi
[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }

case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;; esac
BASE="https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${OTELCOL_VERSION}"
if command -v dnf >/dev/null; then PKG=rpm; else PKG=deb; fi

if ! command -v otelcol-contrib >/dev/null || [[ "$(otelcol-contrib --version | awk '{print $3}')" != "$OTELCOL_VERSION" ]]; then
  echo "== installing the OpenTelemetry Collector ${OTELCOL_VERSION}"
  f="/tmp/otelcol-contrib.${PKG}"
  curl -fsSL -o "$f" "${BASE}/otelcol-contrib_${OTELCOL_VERSION}_linux_${ARCH}.${PKG}"
  if [[ $PKG == rpm ]]; then rpm -U --replacepkgs "$f"; else dpkg -i "$f"; fi
  rm -f "$f"
fi
# Reading the system journal needs this group.
getent group systemd-journal >/dev/null && usermod -aG systemd-journal otelcol-contrib || true

echo "== writing /etc/otelcol-contrib/config.yaml"
cat > /etc/otelcol-contrib/config.yaml <<'YAML'
receivers:
  otlp:                               # your applications send here
    protocols:
      grpc: { endpoint: localhost:4317 }
      http: { endpoint: localhost:4318 }
  hostmetrics:                        # the server itself
    collection_interval: 30s
    scrapers:
      cpu:
        metrics: { system.cpu.utilization: { enabled: true } }
      memory:
        metrics: { system.memory.utilization: { enabled: true } }
      disk: {}
      filesystem:
        exclude_fs_types: { fs_types: [tmpfs, devtmpfs, overlay, squashfs, autofs, proc, sysfs, cgroup2], match_type: strict }
      network: {}
      load: {}
      paging: {}
      processes: {}
  journald:                           # system logs
    priority: info
#GPU_RECEIVER#
  otlp/ebpf:                          # the eBPF agent (leasyd-ebpf.service) sends here
    protocols:
      http: { endpoint: localhost:14318 }

processors:
  memory_limiter: { check_interval: 1s, limit_percentage: 80, spike_limit_percentage: 25 }
  resource_detection:                 # host.name, cloud.region, host.id (instance id), host.type, ...
    detectors: [env, ec2, system]
    timeout: 5s
    override: false
  resource/host:                      # the server's own data appears under this service
    attributes:
      - { key: service.name, value: "${env:HOST_SERVICE}", action: insert }
  tail_sampling/ebpf:                 # eBPF traces: all with an error, all slower than 1 s, a share of the rest
    decision_wait: 10s
    num_traces: 50000
    policies:
      - { name: errors, type: status_code, status_code: { status_codes: [ERROR] } }
      - { name: slow, type: latency, latency: { threshold_ms: 1000 } }
      - name: sample
        type: probabilistic
        probabilistic:
          sampling_percentage: ${env:LEASYD_EBPF_TRACES_PERCENT}
  batch: { timeout: 5s }

exporters:
  otlphttp/leasyd:                    # Leasyd takes OTLP over HTTP (not gRPC)
    endpoint: ${env:LEASYD_ENDPOINT}
    headers: { x-api-key: "${env:LEASYD_API_KEY}" }
    compression: gzip

service:
  pipelines:
    traces:       { receivers: [otlp],        processors: [memory_limiter, resource_detection, batch],                exporters: [otlphttp/leasyd] }
    metrics:      { receivers: [otlp],        processors: [memory_limiter, resource_detection, batch],                exporters: [otlphttp/leasyd] }
    logs:         { receivers: [otlp],        processors: [memory_limiter, resource_detection, batch],                exporters: [otlphttp/leasyd] }
    metrics/host: { receivers: [hostmetrics], processors: [memory_limiter, resource_detection, resource/host, batch], exporters: [otlphttp/leasyd] }
    logs/host:    { receivers: [journald],    processors: [memory_limiter, resource_detection, resource/host, batch], exporters: [otlphttp/leasyd] }
    traces/ebpf:  { receivers: [otlp/ebpf],   processors: [memory_limiter, tail_sampling/ebpf, resource_detection, batch], exporters: [otlphttp/leasyd] }
    metrics/ebpf: { receivers: [otlp/ebpf],   processors: [memory_limiter, resource_detection, batch],                exporters: [otlphttp/leasyd] }
#GPU_PIPELINE#
YAML
if $GPU; then
  echo "== NVIDIA dcgm-exporter (GPU metrics on localhost:9400)"
  command -v nvidia-smi >/dev/null || { echo "no nvidia-smi: install the NVIDIA driver first" >&2; exit 1; }
  command -v docker >/dev/null || { echo "--gpu needs Docker with NVIDIA's container toolkit" >&2; exit 1; }
  mkdir -p /etc/leasyd
  curl -fsSL "${INSTALL_BASE}/kubernetes/dcgm-counters.csv" -o /etc/leasyd/dcgm-counters.csv
  job=(); [[ -n "${DCGM_HPC_JOB_DIR:-}" ]] && job=(-v "${DCGM_HPC_JOB_DIR}:${DCGM_HPC_JOB_DIR}:ro" -e "DCGM_HPC_JOB_MAPPING_DIR=${DCGM_HPC_JOB_DIR}")
  docker rm -f leasyd-dcgm >/dev/null 2>&1 || true
  docker run -d --name leasyd-dcgm --restart unless-stopped --gpus all --cap-add SYS_ADMIN -p 127.0.0.1:9400:9400 \
    -v /etc/leasyd/dcgm-counters.csv:/etc/dcgm-exporter/default-counters.csv:ro ${job[@]+"${job[@]}"} "$DCGM_IMAGE" >/dev/null
  sed -i 's|^#GPU_RECEIVER#$|  prometheus/dcgm:                    # NVIDIA GPUs, from dcgm-exporter\
    config:\
      scrape_configs:\
        - job_name: dcgm-exporter\
          scrape_interval: 30s\
          static_configs: [{ targets: ["localhost:9400"] }]|' /etc/otelcol-contrib/config.yaml
  sed -i 's|^#GPU_PIPELINE#$|    metrics/gpu:  { receivers: [prometheus/dcgm], processors: [memory_limiter, resource_detection, batch], exporters: [otlphttp/leasyd] }|' /etc/otelcol-contrib/config.yaml
fi
sed -i '/^#GPU_RECEIVER#$/d; /^#GPU_PIPELINE#$/d' /etc/otelcol-contrib/config.yaml
# The key stays out of the config file, in the service's environment file (readable by root only).
cat > /etc/otelcol-contrib/otelcol-contrib.conf <<CONF
OTELCOL_OPTIONS="--config=/etc/otelcol-contrib/config.yaml"
LEASYD_API_KEY=${LEASYD_API_KEY}
LEASYD_ENDPOINT=${LEASYD_ENDPOINT}
HOST_SERVICE=${HOST_SERVICE}
LEASYD_EBPF_TRACES_PERCENT=${EBPF_TRACES}
CONF
chmod 600 /etc/otelcol-contrib/otelcol-contrib.conf
systemctl enable --now otelcol-contrib >/dev/null
systemctl restart otelcol-contrib

if $EBPF; then
  echo "== OpenTelemetry eBPF Instrumentation ${OBI_VERSION} (every app on this server, no code change)"
  [[ -f /sys/kernel/btf/vmlinux ]] || { echo "!! this kernel has no BTF (/sys/kernel/btf/vmlinux): eBPF skipped; use a current Amazon Linux 2023 / Ubuntu 22.04+ kernel" >&2; EBPF=false; }
fi
if $EBPF; then
  mkdir -p /etc/leasyd
  if [[ ! -x /usr/local/bin/obi || "$(cat /etc/leasyd/obi.version 2>/dev/null)" != "$OBI_VERSION" ]]; then   # (obi has no --version)
    d="$(mktemp -d)"
    rel="https://github.com/open-telemetry/opentelemetry-ebpf-instrumentation/releases/download/${OBI_VERSION}"
    curl -fsSL -o "$d/obi.tgz" "${rel}/obi-${OBI_VERSION}-linux-${ARCH}.tar.gz"
    curl -fsSL -o "$d/SHA256SUMS" "${rel}/SHA256SUMS"
    (cd "$d" && grep " obi-${OBI_VERSION}-linux-${ARCH}.tar.gz\$" SHA256SUMS | sed "s| obi-.*| obi.tgz|" | sha256sum -c --quiet) ||
      { echo "!! the eBPF agent download didn't match its checksum" >&2; exit 1; }
    tar -xzf "$d/obi.tgz" -C "$d" && install -m 755 "$d/obi" /usr/local/bin/obi && rm -rf "$d"
    echo "$OBI_VERSION" > /etc/leasyd/obi.version
  fi
  cat > /etc/leasyd/obi.yaml <<'YAML'
# Leasyd's eBPF agent (setup.sh): every app with an open port, named from OTEL_SERVICE_NAME, its ECS
# service or container, or its program; sent to the local collector (otlp/ebpf), which samples traces.
discovery:
  instrument:
    - open_ports: 1-65535
metrics:
  features: [application_red, application_service_graph]
routes:
  unmatched: heuristic
name_resolver:
  sources: [ecs, dns]
otel_metrics_export:
  endpoint: http://localhost:14318
  protocol: http/protobuf
  interval: 60s
otel_traces_export:
  endpoint: http://localhost:14318
  protocol: http/protobuf
YAML
  cat > /etc/systemd/system/leasyd-ebpf.service <<UNIT
[Unit]
Description=Leasyd eBPF agent (OpenTelemetry eBPF Instrumentation)
After=network-online.target otelcol-contrib.service
[Service]
ExecStart=/usr/local/bin/obi --config=/etc/leasyd/obi.yaml
Environment=OTEL_TRACES_SAMPLER=${SAMPLER}
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
  mountpoint -q /sys/kernel/tracing || mount -t tracefs nodev /sys/kernel/tracing 2>/dev/null || true
  systemctl daemon-reload
  systemctl enable --now leasyd-ebpf >/dev/null
  systemctl restart leasyd-ebpf
elif [[ -f /etc/systemd/system/leasyd-ebpf.service ]]; then
  systemctl disable --now leasyd-ebpf >/dev/null 2>&1 || true
fi

if $PROFILING; then
  $GPU && [[ $ARCH == amd64 ]] || echo "== CPU profiling: OpenTelemetry eBPF profiler ${PROFILER_VERSION} (every process on this server, no code change)"
  kmin=5.10; kver="$(uname -r | cut -d- -f1)"
  if [[ "$(printf '%s\n%s\n' "$kmin" "$kver" | sort -V | head -n1)" != "$kmin" ]]; then
    echo "!! Linux ${kver} is older than ${kmin}: profiling skipped" >&2; PROFILING=false
  fi
fi
GPU_PROFILING=false
if $PROFILING && $GPU; then
  if [[ $ARCH == amd64 ]]; then GPU_PROFILING=true
  else echo "!! GPU profiling needs x86_64 for now: CPU profiling only" >&2; fi
fi
if $GPU_PROFILING; then
  echo "== CPU and GPU profiling: Leasyd GPU profiler ${GPU_PROFILER_VERSION}"
  mkdir -p /etc/leasyd /opt/leasyd/gpu
  if [[ ! -x /usr/local/bin/leasyd-gpu-profiler || "$(cat /etc/leasyd/gpu-profiler.version 2>/dev/null)" != "$GPU_PROFILER_VERSION" ]]; then
    d="$(mktemp -d)"
    curl -fsSL -o "$d/p.tgz" "${INSTALL_BASE}/profiler/leasyd-gpu-profiler_${GPU_PROFILER_VERSION}_linux_amd64.tar.gz"
    echo "${GPU_PROFILER_SHA256_amd64}  $d/p.tgz" | sha256sum -c --quiet || { echo "!! the GPU profiler download didn't match its checksum" >&2; exit 1; }
    tar -xzf "$d/p.tgz" -C "$d"
    systemctl stop leasyd-profiler >/dev/null 2>&1 || true
    install -m 755 "$d/leasyd-gpu-profiler/leasyd-gpu-profiler" /usr/local/bin/
    install -m 755 "$d/leasyd-gpu-profiler/libparcagpucupti.so" "$GPU_LIB"
    rm -rf /opt/leasyd/gpu/licenses && cp -r "$d/leasyd-gpu-profiler/licenses" "$d/leasyd-gpu-profiler/README.txt" /opt/leasyd/gpu/
    rm -rf "$d"
    echo "$GPU_PROFILER_VERSION" > /etc/leasyd/gpu-profiler.version
  fi
  # The library needs NVIDIA's CUPTI (12 or 13), which Leasyd can't ship: copy this server's own, from
  # its CUDA toolkit or a pip-installed PyTorch, next to it; the library picks the one the driver suits.
  find_cupti() {   # the newest libcupti.so.<major>* on this server, or nothing
    { ls /usr/local/cuda*/extras/CUPTI/lib64/libcupti.so."$1"* /usr/local/cuda*/lib64/libcupti.so."$1"* \
         /usr/lib/x86_64-linux-gnu/libcupti.so."$1"* 2>/dev/null || true
      find /usr/local/lib /usr/lib /opt /home /root -xdev -type f \( -path "*/nvidia/cuda_cupti/lib/libcupti.so.$1*" \
         -o -path "*/nvidia/cu$1/lib/libcupti.so.$1*" -o -path "*/triton/backends/nvidia/lib/cupti*/libcupti.so.$1*" \) \
         2>/dev/null | grep -v '^/opt/leasyd/' || true
    } | grep -E "/libcupti\.so\.$1(\.[0-9.]*)?$" | awk -F/ '{print $NF"\t"$0}' | sort -V | tail -1 | cut -f2 || true
  }
  rm -f /opt/leasyd/gpu/libcupti.so.*
  CUPTI_FOUND=""
  for m in 12 13; do
    c="$(find_cupti "$m")"
    if [[ -n "$c" ]]; then cp -L "$c" "/opt/leasyd/gpu/libcupti.so.$m"; CUPTI_FOUND="${CUPTI_FOUND} $m ($c)"; fi
  done
  # The key stays in the service's environment file (readable by root only), never on its command line.
  ( umask 077; cat > /etc/leasyd/profiler.env <<CONF
LEASYD_ENDPOINT=${LEASYD_ENDPOINT}
LEASYD_PROFILER_HTTP_HEADERS=x-api-key=${LEASYD_API_KEY}
CONF
  )
  chmod 600 /etc/leasyd/profiler.env
  cat > /etc/systemd/system/leasyd-profiler.service <<'UNIT'
[Unit]
Description=Leasyd CPU and GPU profiler
After=network-online.target
[Service]
EnvironmentFile=/etc/leasyd/profiler.env
ExecStart=/usr/local/bin/leasyd-gpu-profiler --node=%H --remote-store-http-endpoint=${LEASYD_ENDPOINT} --http-address=127.0.0.1:7071
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now leasyd-profiler >/dev/null
  systemctl restart leasyd-profiler
elif $PROFILING; then
  mkdir -p /etc/leasyd
  if [[ ! -x /usr/local/bin/otelcol-ebpf-profiler || "$(cat /etc/leasyd/profiler.version 2>/dev/null)" != "$PROFILER_VERSION" ]]; then
    d="$(mktemp -d)"
    # OpenTelemetry's official release, unchanged, served by Leasyd (install/profiler/NOTICE.txt)
    curl -fsSL -o "$d/p.tgz" "${INSTALL_BASE}/profiler/otelcol-ebpf-profiler_${PROFILER_VERSION}_linux_${ARCH}.tar.gz"
    want="PROFILER_SHA256_${ARCH}"
    echo "${!want}  $d/p.tgz" | sha256sum -c --quiet || { echo "!! the profiler download didn't match its checksum" >&2; exit 1; }
    tar -xzf "$d/p.tgz" -C "$d" otelcol-ebpf-profiler && install -m 755 "$d/otelcol-ebpf-profiler" /usr/local/bin/ && rm -rf "$d"
    echo "$PROFILER_VERSION" > /etc/leasyd/profiler.version
  fi
  cat > /etc/leasyd/profiler.yaml <<'YAML'
# Leasyd's CPU profiler (setup.sh --profiling): OpenTelemetry's eBPF profiler samples every process
# (about 20 times a second per CPU) and sends its profiles to Leasyd's /v1/profiles every 30 s.
receivers:
  profiling:
    reporter_interval: 30s
    include_env_vars: "OTEL_SERVICE_NAME"     # a process's service name, as its traces have it
processors:
  resourcedetection:                          # host.name, host.id, cloud.region, ...
    detectors: [env, ec2, system]
    timeout: 5s
    override: false
exporters:
  otlphttp/leasyd:
    endpoint: ${env:LEASYD_ENDPOINT}
    profiles_endpoint: ${env:LEASYD_ENDPOINT}/v1/profiles
    headers: { x-api-key: "${env:LEASYD_API_KEY}" }
    compression: gzip
service:
  telemetry:
    logs: { level: warn }
  pipelines:
    profiles:
      receivers: [profiling]
      processors: [resourcedetection]
      exporters: [otlphttp/leasyd]
YAML
  # The key stays out of the config file, in the service's environment file (readable by root only).
  cat > /etc/leasyd/profiler.env <<CONF
LEASYD_API_KEY=${LEASYD_API_KEY}
LEASYD_ENDPOINT=${LEASYD_ENDPOINT}
CONF
  chmod 600 /etc/leasyd/profiler.env
  cat > /etc/systemd/system/leasyd-profiler.service <<'UNIT'
[Unit]
Description=Leasyd CPU profiler (OpenTelemetry eBPF profiler)
After=network-online.target
[Service]
EnvironmentFile=/etc/leasyd/profiler.env
ExecStart=/usr/local/bin/otelcol-ebpf-profiler --feature-gates=+service.profilesSupport --config=/etc/leasyd/profiler.yaml
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now leasyd-profiler >/dev/null
  systemctl restart leasyd-profiler
elif [[ -f /etc/systemd/system/leasyd-profiler.service ]]; then
  systemctl disable --now leasyd-profiler >/dev/null 2>&1 || true
fi

if $SAMPLE_APP; then
  echo "== installing the sample shop (services shop-api and inventory) and its traffic"
  APP=/opt/leasyd-sample
  mkdir -p "$APP"
  if [[ $PKG == rpm ]]; then dnf install -y -q python3 python3-pip >/dev/null; else apt-get update -qq && apt-get install -y -qq python3-venv python3-pip >/dev/null; fi
  python3 -m venv "$APP/venv"
  "$APP/venv/bin/pip" install -q flask requests opentelemetry-distro opentelemetry-exporter-otlp-proto-http
  "$APP/venv/bin/opentelemetry-bootstrap" -a install >/dev/null
  cat > "$APP/app.py" <<'PY'
"""A small two-service shop: shop-api (port 8080) calls inventory (port 8081); both use SQLite.
Some requests are slow and about 3% fail, so there is something to find."""
import logging, os, random, sqlite3, time
import requests
from flask import Flask, abort, jsonify

ROLE = os.environ.get("ROLE", "shop-api")
app = Flask(ROLE)
log = logging.getLogger(ROLE)
logging.basicConfig(level=logging.INFO)
DB = f"/opt/leasyd-sample/{ROLE}.db"

def db():
    con = sqlite3.connect(DB)
    con.execute("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT, stock INTEGER)")
    if not con.execute("SELECT count(*) FROM items").fetchone()[0]:
        con.executemany("INSERT INTO items (name, stock) VALUES (?, ?)",
                        [(n, random.randint(0, 50)) for n in ("kettle", "mug", "teapot", "grinder", "scale", "filter")])
        con.commit()
    return con

@app.get("/health")
def health():
    return "ok"

if ROLE == "inventory":
    @app.get("/stock/<int:item>")
    def stock(item):
        time.sleep(random.choice([0.005, 0.01, 0.02, 0.4]) if random.random() < 0.1 else 0.005)
        row = db().execute("SELECT name, stock FROM items WHERE id = ?", (item,)).fetchone()
        if not row:
            abort(404)
        return jsonify(name=row[0], stock=row[1])
else:
    @app.get("/products")
    def products():
        rows = db().execute("SELECT id, name FROM items").fetchall()
        return jsonify([{"id": i, "name": n} for i, n in rows])

    @app.post("/checkout/<int:item>")
    def checkout(item):
        s = requests.get(f"http://localhost:8081/stock/{item}", timeout=5)
        if s.status_code != 200:
            log.warning("checkout of unknown item %s", item)
            abort(404)
        if random.random() < 0.03:
            log.error("payment provider timed out for item %s", item)
            abort(502)
        log.info("order placed for %s", s.json()["name"])
        return jsonify(ok=True)
PY
  cat > "$APP/traffic.sh" <<'SH'
#!/usr/bin/env bash
# Steady traffic: a few requests a second.
while true; do
  curl -s -o /dev/null localhost:8080/products
  curl -s -o /dev/null -X POST "localhost:8080/checkout/$((RANDOM % 7 + 1))"
  sleep 0.$((RANDOM % 9 + 1))
done
SH
  chmod +x "$APP/traffic.sh"
  for svc in shop-api:8080 inventory:8081; do
    name="${svc%%:*}"; port="${svc##*:}"
    cat > "/etc/systemd/system/leasyd-${name}.service" <<UNIT
[Unit]
Description=Leasyd sample app: ${name}
After=network-online.target otelcol-contrib.service
[Service]
WorkingDirectory=${APP}
Environment=ROLE=${name}
Environment=OTEL_SERVICE_NAME=${name}
Environment=OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
Environment=OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
Environment=OTEL_TRACES_EXPORTER=otlp
Environment=OTEL_METRICS_EXPORTER=otlp
Environment=OTEL_LOGS_EXPORTER=otlp
Environment=OTEL_PYTHON_LOGGING_AUTO_INSTRUMENTATION_ENABLED=true
ExecStart=${APP}/venv/bin/opentelemetry-instrument ${APP}/venv/bin/flask --app app run --host 127.0.0.1 --port ${port}
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
  done
  cat > /etc/systemd/system/leasyd-traffic.service <<UNIT
[Unit]
Description=Leasyd sample app: traffic
After=leasyd-shop-api.service leasyd-inventory.service
[Service]
ExecStart=${APP}/traffic.sh
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now leasyd-inventory leasyd-shop-api leasyd-traffic >/dev/null
  systemctl restart leasyd-inventory leasyd-shop-api leasyd-traffic
fi

sleep 5
if systemctl is-active --quiet otelcol-contrib; then
  echo
  echo "Done. The collector is running and sending to ${LEASYD_ENDPOINT}."
  echo "Data shows up in Leasyd within a minute or two: Dashboards > Leasyd - Hosts, Metrics (service ${HOST_SERVICE}), Logs$($SAMPLE_APP && echo ", Traces (shop-api, inventory)")$($GPU && echo ", GPUs")."
  echo "Its own log: sudo journalctl -u otelcol-contrib -f"
  $EBPF && echo "eBPF: every app on this server appears on Leasyd > Service map within a few minutes (log: sudo journalctl -u leasyd-ebpf -f)"
  if $PROFILING; then
    if systemctl is-active --quiet leasyd-profiler; then
      echo "Profiling: flame graphs on Leasyd > Profiling within a couple of minutes (log: sudo journalctl -u leasyd-profiler -f)"
      if $GPU_PROFILING && [[ -z "$CUPTI_FOUND" ]]; then
        echo
        echo "!! GPU profiling is not ready: no NVIDIA CUPTI on this server (it comes with the CUDA toolkit and with" >&2
        echo "   PyTorch). Install one of them, then run this script again; until then only CPU profiles are sent." >&2
      elif $GPU_PROFILING; then
        echo
        echo "GPU profiling (NVIDIA CUPTI${CUPTI_FOUND}):"
        echo "start your CUDA programs with the GPU profiler's library, then pick \"GPU time\" on Leasyd > Profiling:"
        echo "  on this server:   export CUDA_INJECTION64_PATH=${GPU_LIB}    (then start the program)"
        echo "  a systemd unit:   Environment=CUDA_INJECTION64_PATH=${GPU_LIB}"
        echo "  in Docker:        docker run -v /opt/leasyd/gpu:/opt/leasyd/gpu:ro -e CUDA_INJECTION64_PATH=${GPU_LIB} ..."
        echo "  Programs already running keep going unprofiled on the GPU until restarted. After installing a new"
        echo "  CUDA or PyTorch version, run this script again."
      fi
    else
      echo "!! The profiler did not start; see: sudo journalctl -u leasyd-profiler -n 50" >&2
    fi
  fi
else
  echo "The collector did not start; see: sudo journalctl -u otelcol-contrib -n 50" >&2
  exit 1
fi
