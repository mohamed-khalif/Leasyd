#!/usr/bin/env bash
# Builds the compaction Lambda, uploads it, and deploys obs-phase2.
# Extra arguments are passed to `cloudformation deploy`, e.g.
#   infra/deploy-phase2.sh --parameter-overrides ScheduleState=DISABLED
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

infra/build-compaction.sh
# ENGINE=rust ENGINE_BIN=<dir>: the functions run the Rust engine's binaries (<dir>/<binary>, built for
# arm64 from github.com/mohamed-khalif/leasyd-engine, `cargo zigbuild --profile lambda --target
# aarch64-unknown-linux-gnu.2.34 -p leasyd-lambda --bins`); RUST_FUNCTIONS="obs-... obs-..." switches
# only those (see infra/compaction-template.py). Deploying again without ENGINE=rust puts Python back.
TEMPLATE=infra/phase2-compaction.yaml
if [[ "${ENGINE:-python}" == rust ]]; then
  : "${ENGINE_BIN:?set ENGINE_BIN to the directory holding the engine binaries}"
  for b in compaction-worker compaction-dispatcher recent-indexer day-sealer index-lookup; do
    if [[ -f "$ENGINE_BIN/$b" ]]; then
      rm -rf "build/engine/$b" && mkdir -p "build/engine/$b"
      cp "$ENGINE_BIN/$b" "build/engine/$b/bootstrap" && chmod +x "build/engine/$b/bootstrap"
    fi
  done
  TEMPLATE=infra/phase2-compaction.rust.yaml
  # shellcheck disable=SC2086
  python3 infra/compaction-template.py infra/phase2-compaction.yaml "$TEMPLATE" ${RUST_FUNCTIONS:-}
fi
aws cloudformation package \
  --template-file "$TEMPLATE" \
  --s3-bucket "obs-artifacts-${ACCOUNT}-${AWS_DEFAULT_REGION}" --s3-prefix phase2 \
  --output-template-file infra/phase2-compaction.packaged.yaml
# The Glue database "obs": this stack's, except in accounts set up before 29 Sep 2026, where
# obs-phase1 made it (creating it again fails: "Database already exists").
OWN_GLUE="$(aws cloudformation describe-stacks --stack-name obs-phase2 \
  --query "Stacks[0].Outputs[?OutputKey=='GlueDatabaseOwned'].OutputValue" --output text 2>/dev/null || true)"
if [[ "$*" == *CreateGlueDatabase=* ]]; then
  OWN_GLUE=""                                       # given by the caller
elif [[ "$OWN_GLUE" != true && "$OWN_GLUE" != false ]]; then
  if ! aws glue get-database --name obs >/dev/null 2>&1; then
    OWN_GLUE=true                                   # a new account: this stack makes it
  elif out="$(aws cloudformation describe-stack-resource --stack-name obs-phase2 \
                --logical-resource-id GlueDatabase 2>&1)"; then
    OWN_GLUE=true                                   # already this stack's
  elif grep -q "does not exist" <<<"$out"; then
    OWN_GLUE=false                                  # made elsewhere: leave it there
  else
    echo "can't tell who owns the Glue database obs: $out" >&2
    echo "re-run with: $0 --parameter-overrides CreateGlueDatabase=false  (or true if obs-phase2 made it)" >&2
    exit 1
  fi
fi
# One --parameter-overrides list (a second one would replace it): ours and the caller's.
MONITORING_ON="$([[ "${MONITORING:-1}" == 0 ]] && echo false || echo true)"   # Leasyd's own alarms: on unless MONITORING=0
# Every signal, always: an update without it would keep the stack's earlier list (and never compact profiles).
ARGS=() OVERRIDES=(${OWN_GLUE:+"CreateGlueDatabase=$OWN_GLUE"} "Monitoring=$MONITORING_ON" "CompactSignals=logs,traces,metrics,profiles") in_overrides=0
for a in "$@"; do
  if [[ "$a" == --parameter-overrides ]]; then in_overrides=1
  elif (( in_overrides )) && [[ "$a" != --* ]]; then OVERRIDES+=("$a")
  else in_overrides=0; ARGS+=("$a"); fi
done
aws cloudformation deploy --stack-name obs-phase2 \
  --template-file infra/phase2-compaction.packaged.yaml \
  --capabilities CAPABILITY_NAMED_IAM --tags project=obs phase=2 \
  ${OVERRIDES[@]:+--parameter-overrides "${OVERRIDES[@]}"} "${ARGS[@]}"
