#!/usr/bin/env bash
# Adds a location for synthetic checks: infra/deploy-synthetics-location.sh eu-west-2 [--http-only]
# (--http-only: no browser function there; browser checks stay in the home region. Keep
# synthetics.BROWSER_LOCATIONS in step with where the browser is deployed.)
# (AWS_DEFAULT_REGION = the home region, where obs-phaseS1 runs; deploy that first with
# infra/deploy-phaseS1.sh, which also builds services/synthetics/build.)
#  1. The browser image: ECR replication from the home registry to REGION for obs-synthetics-browser
#     (merged into any existing replication rules), then the image obs-phaseS1 runs is tagged again
#     so it is copied: London runs exactly the image already running at home.
#  2. REGION's artifacts bucket (for the runner's code), then the stack obs-synthetics-REGION.
set -euo pipefail
cd "$(dirname "$0")/.."
REGION="${1:?usage: infra/deploy-synthetics-location.sh REGION [--http-only] (e.g. eu-west-2)}"
HTTP_ONLY="${2:-}"
[[ -z "$HTTP_ONLY" || "$HTTP_ONLY" == --http-only ]] || { echo "unknown option $HTTP_ONLY" >&2; exit 2; }
: "${AWS_DEFAULT_REGION:?set AWS_DEFAULT_REGION to the home region}"
HOME_REGION="$AWS_DEFAULT_REGION"
[[ "$REGION" != "$HOME_REGION" ]] || { echo "REGION is the home region: nothing to add" >&2; exit 2; }
grep -q "\"$REGION\"" services/synthetics/synthetics.py || { echo "$REGION is not in synthetics.LOCATIONS" >&2; exit 2; }
[[ -d services/synthetics/build ]] || { echo "run infra/deploy-phaseS1.sh first (it builds services/synthetics/build)" >&2; exit 1; }
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
param() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Parameters[?ParameterKey=='$2'].ParameterValue" --output text; }
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }

RUN_ROLE="$(out obs-phaseS1 RunRoleArn)"
WAL_BUCKET="$(out obs-wal WalBucket)"
HOME_IMAGE="$(param obs-phaseS1 BrowserImageUri)"          # <account>.dkr.ecr.<home>.amazonaws.com/obs-synthetics-browser@sha256:...
DIGEST="${HOME_IMAGE##*@}"
[[ "$RUN_ROLE" == arn:* && -n "$WAL_BUCKET" ]] || { echo "obs-phaseS1 or obs-wal is missing an output" >&2; exit 1; }
IMAGE=""
if [[ -z "$HTTP_ONLY" ]]; then
[[ "$DIGEST" == sha256:* ]] || { echo "obs-phaseS1 has no BrowserImageUri digest" >&2; exit 1; }

# 1. The image, replicated (ECR replication is registry-wide: keep the rules already there).
CURRENT="$(aws ecr describe-registry --query 'replicationConfiguration' --output json 2>/dev/null || echo '{}')"
NEW="$(python3 - "$CURRENT" "$REGION" "$ACCOUNT" <<'PY'
import json, sys
cfg, region, account = json.loads(sys.argv[1] or "{}") or {}, sys.argv[2], sys.argv[3]
rules = cfg.get("rules", [])
dest = {"region": region, "registryId": account}
want = {"destinations": [dest], "repositoryFilters": [{"filter": "obs-synthetics-browser", "filterType": "PREFIX_MATCH"}]}
if not any(dest in r.get("destinations", []) and want["repositoryFilters"][0] in r.get("repositoryFilters", []) for r in rules):
    rules.append(want)
print(json.dumps({"rules": rules}))
PY
)"
aws ecr put-replication-configuration --replication-configuration "$NEW" >/dev/null
TAG="loc-${DIGEST:7:16}"
if ! aws ecr describe-images --region "$REGION" --repository-name obs-synthetics-browser --image-ids imageDigest="$DIGEST" >/dev/null 2>&1; then
  MANIFEST="$(aws ecr batch-get-image --repository-name obs-synthetics-browser --image-ids imageDigest="$DIGEST" \
    --accepted-media-types application/vnd.docker.distribution.manifest.v2+json application/vnd.oci.image.manifest.v1+json \
    --query 'images[0].imageManifest' --output text)"
  aws ecr put-image --repository-name obs-synthetics-browser --image-tag "$TAG" --image-manifest "$MANIFEST" >/dev/null 2>&1 || true
  echo "Copying the browser image to $REGION..."
  for _ in $(seq 60); do
    aws ecr describe-images --region "$REGION" --repository-name obs-synthetics-browser --image-ids imageDigest="$DIGEST" >/dev/null 2>&1 && break
    sleep 10
  done
fi
aws ecr describe-images --region "$REGION" --repository-name obs-synthetics-browser --image-ids imageDigest="$DIGEST" >/dev/null \
  || { echo "the image didn't reach $REGION in 10 minutes" >&2; exit 1; }
IMAGE="${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/obs-synthetics-browser@${DIGEST}"
fi

# 2. The runner's code, packaged in REGION, and the stack.
ARTIFACTS="obs-artifacts-${ACCOUNT}-${REGION}"
if ! aws s3api head-bucket --bucket "$ARTIFACTS" --region "$REGION" 2>/dev/null; then
  aws s3api create-bucket --bucket "$ARTIFACTS" --region "$REGION" --create-bucket-configuration LocationConstraint="$REGION" >/dev/null
  aws s3api put-public-access-block --bucket "$ARTIFACTS" --region "$REGION" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-tagging --bucket "$ARTIFACTS" --region "$REGION" --tagging 'TagSet=[{Key=project,Value=obs}]'
fi
aws cloudformation package --region "$REGION" --template-file infra/synthetics-location.yaml \
  --s3-bucket "$ARTIFACTS" --s3-prefix synthetics --output-template-file infra/synthetics-location.packaged.yaml >/dev/null
aws cloudformation deploy --region "$REGION" --stack-name "obs-synthetics-${REGION}" \
  --template-file infra/synthetics-location.packaged.yaml --capabilities CAPABILITY_NAMED_IAM \
  --tags project=obs phase=S1 --no-fail-on-empty-changeset \
  --parameter-overrides "HomeRegion=${HOME_REGION}" "WalBucket=${WAL_BUCKET}" "BrowserImageUri=${IMAGE}" "RunRoleArn=${RUN_ROLE}"
echo "Synthetic checks can now run from ${REGION} (obs-synthetics-${REGION})."
