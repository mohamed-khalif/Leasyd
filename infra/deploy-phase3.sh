#!/usr/bin/env bash
# Builds the Lambda bundle (shared with compaction), uploads it, and deploys obs-phase3.
# Extra arguments are passed to `cloudformation deploy`.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

infra/build-compaction.sh
# ENGINE=rust ENGINE_BIN=<dir>: the functions run the Rust engine's binaries (<dir>/<binary>, built for
# arm64 from github.com/mohamed-khalif/leasyd-engine, `cargo zigbuild --profile lambda --target
# aarch64-unknown-linux-gnu.2.34 -p leasyd-lambda --bins`); RUST_FUNCTIONS="obs-... obs-..." switches
# only those (see infra/compaction-template.py). Deploying again without ENGINE=rust puts Python back.
TEMPLATE=infra/phase3-index.yaml
if [[ "${ENGINE:-python}" == rust ]]; then
  : "${ENGINE_BIN:?set ENGINE_BIN to the directory holding the engine binaries}"
  for b in compaction-worker compaction-dispatcher recent-indexer day-sealer index-lookup; do
    if [[ -f "$ENGINE_BIN/$b" ]]; then
      rm -rf "build/engine/$b" && mkdir -p "build/engine/$b"
      cp "$ENGINE_BIN/$b" "build/engine/$b/bootstrap" && chmod +x "build/engine/$b/bootstrap"
    fi
  done
  TEMPLATE=infra/phase3-index.rust.yaml
  # shellcheck disable=SC2086
  python3 infra/compaction-template.py infra/phase3-index.yaml "$TEMPLATE" ${RUST_FUNCTIONS:-}
fi
aws cloudformation package \
  --template-file "$TEMPLATE" \
  --s3-bucket "obs-artifacts-${ACCOUNT}-${AWS_DEFAULT_REGION}" --s3-prefix phase3 \
  --output-template-file infra/phase3-index.packaged.yaml
aws cloudformation deploy --stack-name obs-phase3 \
  --template-file infra/phase3-index.packaged.yaml \
  --capabilities CAPABILITY_NAMED_IAM --tags project=obs phase=3 "$@"
