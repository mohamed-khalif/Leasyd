#!/usr/bin/env bash
# Deploys obs-wal (infra/wal.yaml): the write-ahead log bucket, the merger and the test ingest.
# ENGINE_BIN=<dir>: the Rust binaries wal-merger and ingest (built for arm64 from
# github.com/mohamed-khalif/leasyd-engine). Extra arguments go to `cloudformation deploy`.
# Needs: obs-phase0 with the boundary's WriteAheadLog statement (admin), and infra/iam/deployer-wal.json
# attached to obs-deployer.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
: "${ENGINE_BIN:?set ENGINE_BIN to the directory holding wal-merger and ingest}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

for name in wal-merger ingest; do
  rm -rf "build/engine/${name}"
  mkdir -p "build/engine/${name}"
  cp "${ENGINE_BIN}/${name}" "build/engine/${name}/bootstrap"
  chmod +x "build/engine/${name}/bootstrap"
done
aws cloudformation package \
  --template-file infra/wal.yaml \
  --s3-bucket "obs-artifacts-${ACCOUNT}-${AWS_DEFAULT_REGION}" --s3-prefix wal \
  --output-template-file infra/wal.packaged.yaml
aws cloudformation deploy --stack-name obs-wal \
  --template-file infra/wal.packaged.yaml \
  --capabilities CAPABILITY_NAMED_IAM --tags project=obs phase=wal "$@"
