#!/usr/bin/env bash
# Builds and uploads the shared Lambda bundle and deploys obs-phase4 (query engine).
# Extra arguments go to `cloudformation deploy`. When obs-phaseH1 (the hot store) exists, obs-query
# joins its VPC and gets its URL; which accounts use it is HotAccounts (docs/hot-store.md).
# ENGINE=rust ENGINE_BIN=<dir>: obs-query, obs-query-worker and obs-query-api run the Rust engine's
# binaries from <dir> (query-coordinator, query-worker, query-api, built for arm64 from
# github.com/mohamed-khalif/leasyd-engine) instead of query.py (infra/engine-template.py). Deploying
# again without ENGINE=rust puts the Python engine back.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

infra/build-compaction.sh
infra/data-bucket-rules.sh      # incl. the 1-day expiry of long queries' answers (_results/)
TEMPLATE=infra/phase4-query.yaml
if [[ "${ENGINE:-python}" == rust ]]; then
  : "${ENGINE_BIN:?set ENGINE_BIN to the directory holding query-coordinator, query-worker and query-api}"
  rm -rf build/engine
  for pair in coordinator:query-coordinator worker:query-worker api:query-api; do
    mkdir -p "build/engine/${pair%%:*}"
    cp "${ENGINE_BIN}/${pair##*:}" "build/engine/${pair%%:*}/bootstrap"
    chmod +x "build/engine/${pair%%:*}/bootstrap"
  done
  python3 infra/engine-template.py infra/phase4-query.yaml infra/phase4-query.engine.yaml
  TEMPLATE=infra/phase4-query.engine.yaml
fi
aws cloudformation package \
  --template-file "$TEMPLATE" \
  --s3-bucket "obs-artifacts-${ACCOUNT}-${AWS_DEFAULT_REGION}" --s3-prefix phase4 \
  --output-template-file infra/phase4-query.packaged.yaml
ARGS=("$@")
# NO_HOT=1: leave the hot store out (obs-query leaves its VPC), e.g. before deleting obs-phaseH1.
if [[ -z "${NO_HOT:-}" ]] && HOT_URL="$(aws cloudformation describe-stacks --stack-name obs-phaseH1 \
    --query "Stacks[0].Outputs[?OutputKey=='HotUrl'].OutputValue" --output text 2>/dev/null)"; then
  h1() { aws cloudformation describe-stacks --stack-name obs-phaseH1 --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
  HOT=("HotUrl=${HOT_URL}" "HotSubnets=$(h1 QuerySubnets)" "HotSecurityGroup=$(h1 QuerySecurityGroup)")
  ARGS=()
  for a in "$@"; do ARGS+=("$a"); [[ "$a" == --parameter-overrides ]] && ARGS+=("${HOT[@]}"); done
  [[ " $* " == *" --parameter-overrides "* ]] || ARGS+=(--parameter-overrides "${HOT[@]}")
fi
aws cloudformation deploy --stack-name obs-phase4 \
  --template-file infra/phase4-query.packaged.yaml \
  --capabilities CAPABILITY_NAMED_IAM --tags project=obs phase=4 "${ARGS[@]}"
