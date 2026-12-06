#!/usr/bin/env bash
# Builds the API-key authorizer's Lambda bundle (Python 3.12, arm64) into services/ingest/build/
# (the ingest itself is the Rust engine's). `aws cloudformation package` zips and uploads it.
set -euo pipefail
cd "$(dirname "$0")/../services/ingest"
rm -rf build && mkdir build
cp authorizer.py build/   # boto3 only, which the runtime has
echo "built $(du -sh build | cut -f1) in services/ingest/build"
