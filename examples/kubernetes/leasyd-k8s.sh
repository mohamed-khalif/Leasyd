#!/usr/bin/env bash
# Leasyd for Kubernetes: installs the OpenTelemetry Collector in your cluster so Leasyd shows its
# nodes, workloads, pods, events and logs, its NVIDIA GPUs (usage, health, cost) when it has some,
# and, with eBPF, every app's requests, errors, latency, connections and traces, with no code change.
#
#   LEASYD_API_KEY=obs_... bash leasyd-k8s.sh --cluster prod-eu [--gpu] [--profiling] [--no-logs]
#                                             [--ebpf-traces PERCENT|off] [--no-ebpf]
#   bash leasyd-k8s.sh --uninstall
#
# What it installs, in namespace leasyd (Helm releases, official charts):
#   leasyd-agent    one collector per node (DaemonSet): kubelet stats, pod logs, GPU metrics, and
#                   your apps' OTLP on each node's port 4317 / 4318          (values: agent.yaml)
#   leasyd-cluster  one collector (Deployment): the Kubernetes API's state and events (cluster.yaml)
#   leasyd-dcgm     with --gpu, only if no dcgm-exporter runs yet: NVIDIA's exporter on the GPU
#                   nodes (dcgm-exporter.yaml, fields in dcgm-counters.csv)
#   leasyd-ebpf     unless --no-ebpf: OpenTelemetry eBPF Instrumentation, one per node (ebpf.yaml).
#                   Traces kept: all with an error, all slower than 1 s, and PERCENT % of the rest
#                   (--ebpf-traces, default 10; off: none, metrics only)
#   leasyd-profiler with --profiling: OpenTelemetry's eBPF profiler, one per node (profiler.yaml): CPU
#                   flame graphs of every process (beta). Without it, a profiler from an earlier run is removed.
#   leasyd-gpu-profiler with --profiling --gpu: on the x86_64 GPU nodes, Leasyd's GPU profiler instead
#                   (gpu-profiler.yaml): CPU flame graphs plus each CUDA kernel's GPU time under the code that
#                   launched it, per GPU, for pods that load its library from /opt/leasyd/gpu (see the end).
# The API key goes into the Secret leasyd/leasyd-api-key, never into Helm values.
# Needs kubectl (pointing at the cluster) and helm 3. Safe to re-run (to change the key too).
set -euo pipefail
BASE="${LEASYD_INSTALL_BASE:-https://app.leasyd.com/install/kubernetes}"
ENDPOINT="${LEASYD_ENDPOINT:-https://ingest.leasyd.com}"
NS=leasyd
OTEL_CHART_VERSION="${OTEL_CHART_VERSION:-0.176.0}"
OBI_VERSION="${OBI_VERSION:-v0.14.0}"
# NVIDIA's dcgm-exporter chart, pinned: 4.9.0 removed the kubernetes.* values dcgm-exporter.yaml uses
# (and 4.10.0 moves to a new config format). 4.8.4 runs dcgm-exporter 4.6.1-4.8.4, as setup.sh does.
DCGM_CHART_VERSION="${DCGM_CHART_VERSION:-4.8.4}"
GPU_PROFILER_VERSION="2026.12.09-6"   # the package setup.sh installs on servers; same pin
GPU_PROFILER_SHA256="88dc4ed49f74f5774274bc4a6517d968f7e626fb4b138507aaba33e82bca369f"
CLUSTER="" GPU=false LOGS=true UNINSTALL=false EBPF=true EBPF_TRACES=10 PROFILING=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --cluster) CLUSTER="${2:?--cluster needs a name}"; shift 2 ;;
    --gpu) GPU=true; shift ;;
    --profiling) PROFILING=true; shift ;;
    --no-logs) LOGS=false; shift ;;
    --no-ebpf) EBPF=false; shift ;;
    --ebpf-traces) EBPF_TRACES="${2:?--ebpf-traces needs a percentage or off}"; shift 2 ;;
    --uninstall) UNINSTALL=true; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
done
for tool in kubectl helm; do
  command -v "$tool" >/dev/null || { echo "$tool is needed" >&2; exit 1; }
done

if $UNINSTALL; then
  for r in leasyd-agent leasyd-cluster leasyd-dcgm; do helm uninstall "$r" -n "$NS" 2>/dev/null || true; done
  kubectl delete clusterrolebinding,clusterrole leasyd-ebpf leasyd-profiler leasyd-gpu-profiler --ignore-not-found >/dev/null
  kubectl delete mutatingwebhookconfiguration leasyd-gpu-profiling --ignore-not-found >/dev/null
  kubectl label nodes --all leasyd.com/gpu-profiling- >/dev/null 2>&1 || true
  kubectl delete namespace "$NS" --ignore-not-found
  echo "Leasyd removed from this cluster"
  exit 0
fi
: "${LEASYD_API_KEY:?set LEASYD_API_KEY to an API key that sends data (Leasyd > Settings > API keys)}"
[[ -n "$CLUSTER" ]] || CLUSTER="$(kubectl config current-context | sed 's#.*/##')"
[[ "$CLUSTER" =~ ^[A-Za-z0-9._-]{1,63}$ ]] || { echo "cluster name: letters, digits, . _ - (up to 63)" >&2; exit 2; }
if [[ "$EBPF_TRACES" == off ]]; then SAMPLER=always_off EBPF_TRACES=0
elif [[ "$EBPF_TRACES" =~ ^([0-9]|[1-9][0-9]|100)$ ]]; then SAMPLER=always_on
else echo "--ebpf-traces: a percentage 0-100, or off" >&2; exit 2; fi

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
here="$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)"
fetch() {   # the values files: next to this script when run from a checkout, else from Leasyd
  if [[ -n "$here" && -f "$here/$1" ]]; then cp "$here/$1" "$tmp/$1"; else curl -fsSL "$BASE/$1" -o "$tmp/$1"; fi
}
for f in agent.yaml cluster.yaml dcgm-exporter.yaml dcgm-counters.csv ebpf.yaml profiler.yaml gpu-profiler.yaml gpu-webhook.yaml; do fetch "$f"; done

echo "== namespace $NS and the API key Secret"
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
# The eBPF agent runs privileged: let this namespace (and only it) do that under Pod Security
kubectl label namespace "$NS" pod-security.kubernetes.io/enforce=privileged --overwrite >/dev/null
kubectl -n "$NS" create secret generic leasyd-api-key --from-literal=api-key="$LEASYD_API_KEY" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null

helm repo add open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts >/dev/null 2>&1 || true
helm repo update open-telemetry >/dev/null

if $GPU; then
  # GPU nodes: the ones that offer nvidia.com/gpu (needs NVIDIA's device plugin or GPU Operator)
  gpu_nodes="$(kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.allocatable.nvidia\.com/gpu}{"\n"}{end}' \
               | awk '$2 > 0 {print $1}')"
  if [[ -z "$gpu_nodes" ]]; then
    echo "!! no node offers nvidia.com/gpu yet: install NVIDIA's device plugin or GPU Operator first" >&2
  fi
  for n in $gpu_nodes; do kubectl label node "$n" leasyd.com/gpu=true --overwrite >/dev/null; done
  dcgm_running() {
    [[ -n "$(kubectl get pods -A -l app=nvidia-dcgm-exporter -o name 2>/dev/null)" ||
       -n "$(kubectl get pods -A -l app.kubernetes.io/name=dcgm-exporter -o name 2>/dev/null)" ]]
  }
  if dcgm_running && ! helm status leasyd-dcgm -n "$NS" >/dev/null 2>&1; then
    echo "== dcgm-exporter already runs (GPU Operator?): Leasyd's agent scrapes it"
  else
    echo "== NVIDIA dcgm-exporter on the GPU nodes ($(echo $gpu_nodes | wc -w) found)"
    helm repo add nvidia-dcgm https://nvidia.github.io/dcgm-exporter/helm-charts >/dev/null 2>&1 || true
    helm repo update nvidia-dcgm >/dev/null
    runtime=(); kubectl get runtimeclass nvidia >/dev/null 2>&1 && runtime=(--set runtimeClassName=nvidia)
    helm upgrade --install leasyd-dcgm nvidia-dcgm/dcgm-exporter --version "$DCGM_CHART_VERSION" -n "$NS" -f "$tmp/dcgm-exporter.yaml" \
      --set-file customMetrics="$tmp/dcgm-counters.csv" ${runtime[@]+"${runtime[@]}"} --wait --timeout 5m >/dev/null
  fi
fi

# The whole extraEnvs list: helm --set on one list item would drop the others
cat > "$tmp/env.yaml" <<YAML
extraEnvs:
  - name: LEASYD_API_KEY
    valueFrom: { secretKeyRef: { name: leasyd-api-key, key: api-key } }
  - { name: LEASYD_ENDPOINT, value: "$ENDPOINT" }
  - { name: LEASYD_CLUSTER, value: "$CLUSTER" }
  - { name: LEASYD_EBPF_TRACES_PERCENT, value: "$EBPF_TRACES" }
YAML
common=(-f "$tmp/env.yaml")
echo "== leasyd-agent (one collector per node)"
helm upgrade --install leasyd-agent open-telemetry/opentelemetry-collector --version "$OTEL_CHART_VERSION" -n "$NS" \
  -f "$tmp/agent.yaml" "${common[@]}" --set "presets.logsCollection.enabled=$LOGS" --wait --timeout 5m >/dev/null
echo "== leasyd-cluster (the cluster's state and events)"
helm upgrade --install leasyd-cluster open-telemetry/opentelemetry-collector --version "$OTEL_CHART_VERSION" -n "$NS" \
  -f "$tmp/cluster.yaml" "${common[@]}" --wait --timeout 5m >/dev/null

if $EBPF; then
  echo "== leasyd-ebpf (OpenTelemetry eBPF Instrumentation $OBI_VERSION, one per node)"
  sed -e "s/__OBI_VERSION__/$OBI_VERSION/" -e "s/__CLUSTER__/$CLUSTER/" -e "s/__TRACES_SAMPLER__/$SAMPLER/" \
      -e "s/__CONFIG_HASH__/$(cat "$tmp/ebpf.yaml" | sha256sum | cut -c1-12)-$CLUSTER-$SAMPLER/" "$tmp/ebpf.yaml" > "$tmp/ebpf.out.yaml"
  kubectl apply -f "$tmp/ebpf.out.yaml" >/dev/null
  kubectl -n "$NS" rollout status daemonset/leasyd-ebpf --timeout 5m >/dev/null ||
    echo "!! the eBPF agent didn't start on every node: kubectl -n $NS describe pods -l app.kubernetes.io/name=leasyd-ebpf" >&2
else
  kubectl delete -f "$tmp/ebpf.yaml" --ignore-not-found >/dev/null 2>&1 || true
fi

# The GPU profiling webhook: adds the GPU profiler's library to GPU pods as they're created. Its TLS
# certificate (a CA of its own, 10 years) lives in the Secret leasyd-gpu-webhook-tls and is reused on re-runs.
gpu_webhook_ok=false
gpu_webhook() {
  local d="$tmp/tls"; mkdir -p "$d"
  if kubectl -n "$NS" get secret leasyd-gpu-webhook-tls >/dev/null 2>&1; then
    kubectl -n "$NS" get secret leasyd-gpu-webhook-tls -o jsonpath='{.data.ca\.crt}' | base64 -d > "$d/ca.crt"
  elif command -v openssl >/dev/null; then
    local svc="leasyd-gpu-webhook.$NS.svc"
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=leasyd-gpu-webhook-ca" \
      -keyout "$d/ca.key" -out "$d/ca.crt" 2>/dev/null &&
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$svc" -keyout "$d/tls.key" -out "$d/tls.csr" 2>/dev/null &&
    printf 'subjectAltName=DNS:%s,DNS:leasyd-gpu-webhook.%s\nextendedKeyUsage=serverAuth\n' "$svc" "$NS" > "$d/ext" &&
    openssl x509 -req -in "$d/tls.csr" -CA "$d/ca.crt" -CAkey "$d/ca.key" -CAcreateserial -days 3650 \
      -extfile "$d/ext" -out "$d/tls.crt" 2>/dev/null &&
    kubectl -n "$NS" create secret generic leasyd-gpu-webhook-tls \
      --from-file="$d/tls.crt" --from-file="$d/tls.key" --from-file="$d/ca.crt" >/dev/null || return 0
  else
    echo "!! openssl isn't installed here, so GPU pods won't get profiling automatically: add the lines below to them" >&2
    return 0
  fi
  [[ -s "$d/ca.crt" ]] || return 0
  sed -e "s#__CA_BUNDLE__#$(base64 < "$d/ca.crt" | tr -d '\n')#" -e "s#__BASE__#${BASE%/kubernetes}#" \
      -e "s#__VERSION__#$GPU_PROFILER_VERSION#" -e "s#__SHA256__#$GPU_PROFILER_SHA256#" \
      -e "s/__CONFIG_HASH__/$(sha256sum < "$tmp/gpu-webhook.yaml" | cut -c1-12)-$GPU_PROFILER_VERSION/" \
      "$tmp/gpu-webhook.yaml" > "$tmp/gpu-webhook.out.yaml"
  kubectl apply -f "$tmp/gpu-webhook.out.yaml" >/dev/null
  if kubectl -n "$NS" rollout status deployment/leasyd-gpu-webhook --timeout 3m >/dev/null; then
    gpu_webhook_ok=true
  else
    echo "!! the GPU profiling webhook didn't start: kubectl -n $NS logs -l app.kubernetes.io/name=leasyd-gpu-webhook --all-containers" >&2
  fi
}

# GPU profiling: the x86_64 GPU nodes get the GPU profiler (CPU and GPU), labelled for it; the CPU
# profiler keeps to the other nodes.
gpu_prof_nodes=""
if $PROFILING && $GPU; then
  for n in $gpu_nodes; do
    [[ "$(kubectl get node "$n" -o jsonpath='{.metadata.labels.kubernetes\.io/arch}')" == amd64 ]] && gpu_prof_nodes+="$n "
  done
  [[ -n "$gpu_nodes" && -z "$gpu_prof_nodes" ]] && echo "!! GPU profiling needs x86_64 GPU nodes for now: CPU profiling only" >&2
fi
for n in $(kubectl get nodes -l leasyd.com/gpu-profiling=true -o name); do
  [[ " $gpu_prof_nodes " == *" ${n#node/} "* ]] || kubectl label "$n" leasyd.com/gpu-profiling- >/dev/null
done
for n in $gpu_prof_nodes; do kubectl label node "$n" leasyd.com/gpu-profiling=true --overwrite >/dev/null; done
if [[ -n "$gpu_prof_nodes" ]]; then
  echo "== leasyd-gpu-profiler (Leasyd's GPU profiler on $(echo $gpu_prof_nodes | wc -w) GPU node(s): CPU and GPU)"
  sed -e "s#__CLUSTER__#$CLUSTER#" -e "s#__ENDPOINT__#$ENDPOINT#" -e "s#__BASE__#${BASE%/kubernetes}#" \
      -e "s#__VERSION__#$GPU_PROFILER_VERSION#" -e "s#__SHA256__#$GPU_PROFILER_SHA256#" \
      -e "s/__CONFIG_HASH__/$(sha256sum < "$tmp/gpu-profiler.yaml" | cut -c1-12)-$CLUSTER-$GPU_PROFILER_VERSION/" \
      "$tmp/gpu-profiler.yaml" > "$tmp/gpu-profiler.out.yaml"
  kubectl apply -f "$tmp/gpu-profiler.out.yaml" >/dev/null
  kubectl -n "$NS" rollout status daemonset/leasyd-gpu-profiler --timeout 5m >/dev/null ||
    echo "!! the GPU profiler didn't start on every GPU node: kubectl -n $NS logs -l app.kubernetes.io/name=leasyd-gpu-profiler --all-containers" >&2
  gpu_webhook
else
  kubectl delete mutatingwebhookconfiguration leasyd-gpu-profiling --ignore-not-found >/dev/null
  kubectl -n "$NS" delete deployment/leasyd-gpu-webhook service/leasyd-gpu-webhook secret/leasyd-gpu-webhook-tls --ignore-not-found >/dev/null
  kubectl delete -f "$tmp/gpu-profiler.yaml" --ignore-not-found >/dev/null 2>&1 || true
fi

if $PROFILING; then
  echo "== leasyd-profiler (OpenTelemetry eBPF profiler, one per node: CPU flame graphs)"
  sed -e "s#__CLUSTER__#$CLUSTER#" -e "s#__ENDPOINT__#$ENDPOINT#" \
      -e "s/__CONFIG_HASH__/$(sha256sum < "$tmp/profiler.yaml" | cut -c1-12)-$CLUSTER/" "$tmp/profiler.yaml" > "$tmp/profiler.out.yaml"
  kubectl apply -f "$tmp/profiler.out.yaml" >/dev/null
  kubectl -n "$NS" rollout status daemonset/leasyd-profiler --timeout 5m >/dev/null ||
    echo "!! the profiler didn't start on every node: kubectl -n $NS logs -l app.kubernetes.io/name=leasyd-profiler" >&2
else
  kubectl delete -f "$tmp/profiler.yaml" --ignore-not-found >/dev/null 2>&1 || true
fi

kubectl -n "$NS" get pods -o wide
cat <<EOF

Leasyd now receives cluster "$CLUSTER". Within a minute or two: Leasyd > Kubernetes$($GPU && echo " and GPUs")$($EBPF && echo ",
and every app in the cluster on Leasyd > Service map (eBPF: no code changes)")$($PROFILING && echo ",
and CPU flame graphs of every process on Leasyd > Profiling (beta)")$([[ -n "$gpu_prof_nodes" ]] && echo ",
and GPU time per function for GPU pods that load the GPU profiler's library (Profiling > GPU time)").
Apps in the cluster can send OpenTelemetry to their node's agent:
  OTEL_EXPORTER_OTLP_ENDPOINT=http://\$(NODE_IP):4318   (NODE_IP from the downward API: status.hostIP)
Remove everything: bash leasyd-k8s.sh --uninstall
EOF
if $gpu_webhook_ok; then
  cat <<'EOF'

GPU profiling: new pods that request an NVIDIA GPU get it automatically; restart running ones to profile them.
  Opt a pod out with the label leasyd.com/gpu-profiling: "false" (or in, for one without a GPU request: "true").
EOF
elif [[ -n "$gpu_prof_nodes" ]]; then
  cat <<'EOF'

GPU profiling: add this to a GPU pod (its container spec and the pod's volumes), then restart it:
  env:          [{ name: CUDA_INJECTION64_PATH, value: /opt/leasyd/gpu/libparcagpucupti.so }]
  volumeMounts: [{ name: leasyd-gpu, mountPath: /opt/leasyd/gpu, readOnly: true }]
  volumes:      [{ name: leasyd-gpu, hostPath: { path: /opt/leasyd/gpu, type: Directory } }]
EOF
fi
