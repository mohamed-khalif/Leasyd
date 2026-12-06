#!/usr/bin/env bash
# Builds and uploads the ingest + authorizer code and deploys obs-phaseT2.
# Extra arguments go to `cloudformation deploy`.
# ENGINE=rust ENGINE_BIN=<dir>: obs-ingest runs the Rust ingest (<dir>/ingest, built for arm64 from
# github.com/mohamed-khalif/leasyd-engine), writing to the write-ahead log of obs-wal
# (infra/deploy-wal.sh) instead of the tenant Firehose streams (infra/ingest-template.py).
# Deploying again without ENGINE=rust puts the Python ingest back.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

infra/build-ingest.sh
TEMPLATE=infra/phaseT2-ingest.yaml
ENGINE_ARGS=()
if [[ "${ENGINE:-python}" == rust ]]; then
  : "${ENGINE_BIN:?set ENGINE_BIN to the directory holding the ingest binary}"
  rm -rf build/engine/ingest && mkdir -p build/engine/ingest
  cp "${ENGINE_BIN}/ingest" build/engine/ingest/bootstrap && chmod +x build/engine/ingest/bootstrap
  python3 infra/ingest-template.py infra/phaseT2-ingest.yaml infra/phaseT2-ingest.engine.yaml
  TEMPLATE=infra/phaseT2-ingest.engine.yaml
  WAL="$(aws cloudformation describe-stacks --stack-name obs-wal \
    --query "Stacks[0].Outputs[?OutputKey=='WalBucket'].OutputValue" --output text)"
  ENGINE_ARGS=("WalBucket=${WAL}")
fi
aws cloudformation package \
  --template-file "$TEMPLATE" \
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
  --parameter-overrides "UserPoolArn=${POOL_ARN}" "${DOMAIN_ARGS[@]}" "${ENGINE_ARGS[@]}" "$@"
