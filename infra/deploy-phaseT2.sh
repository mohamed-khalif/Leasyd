#!/usr/bin/env bash
# Builds and uploads the authorizer code, takes the Rust engine's ingest binary, and deploys obs-phaseT2.
# Extra arguments go to `cloudformation deploy`.
#   ENGINE_BIN=<dir> infra/deploy-phaseT2.sh
# ENGINE_BIN: the directory holding `ingest`, built for arm64 from github.com/mohamed-khalif/leasyd-engine
# (`cargo zigbuild --profile lambda --target aarch64-unknown-linux-gnu.2.34 -p leasyd-lambda --bins`).
# obs-ingest writes to the write-ahead log of obs-wal (infra/deploy-wal.sh), which must exist.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
: "${ENGINE_BIN:?set ENGINE_BIN to the directory holding the ingest binary}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

infra/build-ingest.sh   # the authorizer (Python), which shares services/ingest/
rm -rf build/engine/ingest && mkdir -p build/engine/ingest
cp "${ENGINE_BIN}/ingest" build/engine/ingest/bootstrap && chmod +x build/engine/ingest/bootstrap
WAL="$(aws cloudformation describe-stacks --stack-name obs-wal \
  --query "Stacks[0].Outputs[?OutputKey=='WalBucket'].OutputValue" --output text 2>/dev/null || true)"
[[ -n "$WAL" && "$WAL" != None ]] || { echo "deploy obs-wal first (infra/deploy-wal.sh)" >&2; exit 1; }
aws cloudformation package \
  --template-file infra/phaseT2-ingest.yaml \
  --s3-bucket "obs-artifacts-${ACCOUNT}-${AWS_DEFAULT_REGION}" --s3-prefix phaseT2 \
  --output-template-file infra/phaseT2-ingest.packaged.yaml
# Customer logins (/v1/app/*): the user pool in obs-state.
# (obs-phaseU1 in accounts not yet moved to obs-state)
LOGINS=obs-state; aws cloudformation describe-stacks --stack-name obs-state >/dev/null 2>&1 || LOGINS=obs-phaseU1
POOL_ARN="$(aws cloudformation describe-stacks --stack-name "$LOGINS" \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolArn'].OutputValue" --output text 2>/dev/null || true)"
# The public name ingest.<domain>, once obs-dns has its certificate (infra/deploy-dns.sh).
dns() { aws cloudformation describe-stacks --stack-name obs-dns \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text 2>/dev/null || true; }
DOMAIN_ARGS=()
CERT="$(dns CertificateArn)"
if [[ -n "$CERT" && "$CERT" != None ]]; then
  DOMAIN_ARGS=("ApiHostName=ingest.$(dns DomainName)" "CertificateArn=${CERT}" "HostedZoneId=$(dns IngestZoneId)")
fi
# The template is over CloudFormation's 51,200-byte limit for a local file: it goes through S3.
aws cloudformation deploy --stack-name obs-phaseT2 \
  --template-file infra/phaseT2-ingest.packaged.yaml \
  --s3-bucket "obs-artifacts-${ACCOUNT}-${AWS_DEFAULT_REGION}" --s3-prefix phaseT2 \
  --capabilities CAPABILITY_NAMED_IAM --tags project=obs phase=T2 \
  --parameter-overrides "UserPoolArn=${POOL_ARN}" "${DOMAIN_ARGS[@]}" "WalBucket=${WAL}" "$@"
