#!/usr/bin/env bash
# Leasyd web app (W1): deploys obs-phaseW1 (S3 + CloudFront, /v1/* routed to the API), builds
# services/web, writes its config.json from the other stacks, uploads it and refreshes CloudFront.
# Needs Node.js 18+ (CloudShell has it) and obs-state + obs-phaseT2 deployed.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
out() { aws cloudformation describe-stacks --stack-name "$1" \
  --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }

API_URL="$(out obs-phaseT2 ApiUrl)"                     # https://<api>.execute-api.<region>.amazonaws.com/<stage>
API_DOMAIN="$(echo "$API_URL" | sed -E 's#https://([^/]+)/.*#\1#')"
STAGE_PATH="/$(echo "$API_URL" | sed -E 's#https://[^/]+/##')"
# The public name app.<domain>, once obs-dns has its certificate (infra/deploy-dns.sh).
DOMAIN_ARGS=()
CERT="$(out obs-dns CertificateArn 2>/dev/null || true)"
if [[ -n "$CERT" && "$CERT" != None ]]; then
  DOMAIN_ARGS=("AppHostName=app.$(out obs-dns DomainName)" "CertificateArn=${CERT}" "HostedZoneId=$(out obs-dns AppZoneId)")
fi
aws cloudformation deploy --stack-name obs-phaseW1 --template-file infra/phaseW1-web.yaml \
  --tags project=obs phase=W1 --parameter-overrides "ApiDomain=${API_DOMAIN}" "ApiStagePath=${STAGE_PATH}" \
  "${DOMAIN_ARGS[@]}" "$@"

BUCKET="$(out obs-phaseW1 WebBucketName)"
DIST="$(out obs-phaseW1 DistributionId)"
URL="$(out obs-phaseW1 WebUrl)"

# Logins: obs-state (obs-phaseU1 in accounts not yet moved to obs-state).
LOGINS=obs-state; aws cloudformation describe-stacks --stack-name obs-state >/dev/null 2>&1 || LOGINS=obs-phaseU1

(cd services/web && npm ci --no-audit --no-fund && npm run build)
# Install files the Get started page links to (<app>/install/...), from examples/.
mkdir -p services/web/dist/install
cp examples/ec2/setup.sh services/web/dist/install/collector.sh
cp examples/ruby/leasyd_runtime_metrics.rb \
  examples/aws/ecs-ebpf.yaml \
  services/web/dist/install/
# The CPU profiler (setup.sh --profiling): OpenTelemetry's official otelcol-ebpf-profiler release, unchanged,
# served from Leasyd so installs don't depend on GitHub. Version and SHA-256s come from setup.sh; a
# download that doesn't match them stops the deploy. Its licences: install/profiler/NOTICE.txt.
PROF_VER="$(sed -n 's/^PROFILER_VERSION="\([^"]*\)".*/\1/p' examples/ec2/setup.sh)"
mkdir -p services/web/dist/install/profiler
for arch in amd64 arm64; do
  f="otelcol-ebpf-profiler_${PROF_VER}_linux_${arch}.tar.gz"
  want="$(sed -n "s/^PROFILER_SHA256_${arch}=\"\([0-9a-f]*\)\"/\1/p" examples/ec2/setup.sh)"
  curl -fsSL -o "services/web/dist/install/profiler/$f" \
    "https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${PROF_VER}/$f"
  echo "${want}  services/web/dist/install/profiler/$f" | sha256sum -c --quiet || { echo "profiler $f: checksum mismatch" >&2; exit 1; }
done
cat > services/web/dist/install/profiler/NOTICE.txt <<TXT
otelcol-ebpf-profiler ${PROF_VER}: the OpenTelemetry Collector for eBPF profiling, redistributed unchanged
from https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/v${PROF_VER}
Licence: Apache License 2.0. Its eBPF kernel programs are GPL-2.0; their source code:
https://github.com/open-telemetry/opentelemetry-ebpf-profiler (directory support/ebpf).
Copyright The OpenTelemetry Authors.
TXT
# The GPU profiler (setup.sh --profiling --gpu): Leasyd's own build (github.com/mohamed-khalif/leasyd-profiler;
# its licences, and the source of the GPL eBPF programs inside it, are in the archive). Built and checked
# once, kept in the artifacts bucket under install/; version and SHA-256 come from setup.sh.
GPU_VER="$(sed -n 's/^GPU_PROFILER_VERSION="\([^"]*\)".*/\1/p' examples/ec2/setup.sh)"
GPU_SHA="$(sed -n 's/^GPU_PROFILER_SHA256_amd64="\([0-9a-f]*\)"/\1/p' examples/ec2/setup.sh)"
# Kubernetes (leasyd-k8s.sh) pins the same package: refuse a deploy where the two disagree.
[[ "$(sed -n 's/^GPU_PROFILER_VERSION="\([^"]*\)".*/\1/p' examples/kubernetes/leasyd-k8s.sh)" == "$GPU_VER" &&
   "$(sed -n 's/^GPU_PROFILER_SHA256="\([0-9a-f]*\)"/\1/p' examples/kubernetes/leasyd-k8s.sh)" == "$GPU_SHA" ]] ||
  { echo "the GPU profiler pins in setup.sh and leasyd-k8s.sh differ" >&2; exit 1; }
f="leasyd-gpu-profiler_${GPU_VER}_linux_amd64.tar.gz"
ARTIFACTS="obs-artifacts-$(aws sts get-caller-identity --query Account --output text)-${AWS_DEFAULT_REGION}"
aws s3 cp --only-show-errors "s3://${ARTIFACTS}/install/$f" "services/web/dist/install/profiler/$f"
echo "${GPU_SHA}  services/web/dist/install/profiler/$f" | sha256sum -c --quiet || { echo "GPU profiler $f: checksum mismatch" >&2; exit 1; }
mkdir -p services/web/dist/install/kubernetes     # leasyd-k8s.sh fetches its values files from here
cp examples/kubernetes/leasyd-k8s.sh examples/kubernetes/agent.yaml examples/kubernetes/cluster.yaml \
  examples/kubernetes/dcgm-exporter.yaml examples/kubernetes/dcgm-counters.csv examples/kubernetes/ebpf.yaml examples/kubernetes/profiler.yaml examples/kubernetes/gpu-profiler.yaml examples/kubernetes/gpu-webhook.yaml services/web/dist/install/kubernetes/
# The Leasyd Recorder Chrome extension (extensions/recorder): "Record your journey" in browser checks downloads it.
python3 extensions/recorder/pack.py services/web/dist/install/leasyd-recorder.zip
cat > services/web/dist/config.json <<JSON
{ "region": "${AWS_DEFAULT_REGION}", "userPoolId": "$(out "$LOGINS" UserPoolId)",
  "clientId": "$(out "$LOGINS" AppClientId)", "apiBase": "", "ingestUrl": "$(out obs-phaseT2 IngestEndpoint)",
  "playground": $({ [[ -n "${DEMO:-}" ]] || aws cloudformation describe-stacks --stack-name obs-phaseD1 >/dev/null 2>&1; } && echo true || echo false) }
JSON

# Hashed assets can be cached for a year; the page and its settings never. Old assets are kept (no
# --delete): a tab still running the previous version loads its pages' code from them after a deploy.
aws s3 sync services/web/dist/assets "s3://${BUCKET}/assets" --cache-control "public,max-age=31536000,immutable"
aws s3 sync services/web/dist "s3://${BUCKET}" --delete --exclude "assets/*" --cache-control "no-cache"
aws cloudfront create-invalidation --distribution-id "$DIST" --paths "/index.html" "/config.json" "/" >/dev/null
echo "Leasyd web app: ${URL}"
