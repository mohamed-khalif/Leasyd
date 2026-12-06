#!/usr/bin/env bash
# Alerts (A1): builds the bundle (alerts + the address checks + ingest's OTLP-to-records code, written to the write-ahead log or Firehose) and
# deploys obs-phaseA1. Needs obs-phase0 (its boundary allows the customer email topics), obs-phase4
# and obs-phaseS1. Deploy it before obs-phaseT2, whose /v1/app/alerts and /v1/app/dashboards routes invoke obs-alerts.
# Extra arguments go to `cloudformation deploy`.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
# Links in alerts point at the portal: app.<domain> once obs-dns exists.
DOMAIN="$(aws cloudformation describe-stacks --stack-name obs-dns --query "Stacks[0].Outputs[?OutputKey=='DomainName'].OutputValue" --output text 2>/dev/null || true)"
APP_ARGS=()
[[ -n "$DOMAIN" && "$DOMAIN" != None ]] && APP_ARGS=("AppUrl=https://app.${DOMAIN}")
# Alert emails to the account's own users go by SES from the obs-phaseE1 sender, once it exists.
EMAIL_FROM="$(aws cloudformation describe-stacks --stack-name obs-phaseE1 \
  --query "Stacks[0].Outputs[?OutputKey=='EmailFrom'].OutputValue" --output text 2>/dev/null || true)"
[[ -n "$EMAIL_FROM" && "$EMAIL_FROM" != None ]] && APP_ARGS+=("EmailFrom=${EMAIL_FROM}")
# Automatic investigations (obs-phaseI1), when deployed: firing rules hand over to obs-investigator.
aws cloudformation describe-stacks --stack-name obs-phaseI1 >/dev/null 2>&1 && APP_ARGS+=("InvestigatorFunction=obs-investigator")

# The write-ahead log (obs-wal), once it exists: records go there instead of the tenant's Firehose
# streams. WAL=off keeps Firehose.
WAL_BUCKET="$(aws cloudformation describe-stacks --stack-name obs-wal \
  --query "Stacks[0].Outputs[?OutputKey=='WalBucket'].OutputValue" --output text 2>/dev/null || true)"
[[ "${WAL:-}" == off || "$WAL_BUCKET" == None ]] && WAL_BUCKET=""
APP_ARGS+=("WalBucket=${WAL_BUCKET}")
APP_ARGS+=("Monitoring=$([[ -n "${MONITORING:-}" ]] && echo true || echo false)")   # Leasyd's own alarm: MONITORING=1

rm -rf services/alerts/build && mkdir -p services/alerts/build
pip install -q --target services/alerts/build --only-binary=:all: --implementation cp --python-version 3.12 \
  --platform manylinux2014_aarch64 --platform manylinux_2_28_aarch64 -r services/ingest/requirements.txt
cp services/alerts/alerts.py services/alerts/dashboards.py services/synthetics/safety.py \
  services/ingest/ingest.py services/ingest/cloudwatch.py services/ingest/cloudwatch_logs.py services/ingest/droprules.py services/ingest/rum.py services/ingest/profiles.py services/tenants/emails.py \
  services/alerts/build/
python3 infra/check-bundle.py services/alerts/build
aws cloudformation package \
  --template-file infra/phaseA1-alerts.yaml \
  --s3-bucket "obs-artifacts-${ACCOUNT}-${AWS_DEFAULT_REGION}" --s3-prefix phaseA1 \
  --output-template-file infra/phaseA1-alerts.packaged.yaml
aws cloudformation deploy --stack-name obs-phaseA1 \
  --template-file infra/phaseA1-alerts.packaged.yaml \
  --capabilities CAPABILITY_NAMED_IAM --tags project=obs phase=A1 \
  ${APP_ARGS[@]+--parameter-overrides "${APP_ARGS[@]}"} "$@"
