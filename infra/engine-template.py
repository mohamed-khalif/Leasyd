#!/usr/bin/env python3
"""phase4-query.yaml with the query functions on the Rust engine (github.com/mohamed-khalif/leasyd-engine):
obs-query, obs-query-worker and obs-query-api keep their names, roles, limits and event formats, and run
that repository's binaries (build/engine/<role>/bootstrap) on provided.al2023 instead of query.py.
deploy-phase4.sh uses it when ENGINE=rust; deploying without ENGINE=rust puts the Python engine back.

    python3 infra/engine-template.py infra/phase4-query.yaml OUT.yaml
"""
import sys

BUCKET = '!Sub "obs-data-${AWS::AccountId}-${AWS::Region}"'
FUNCTIONS = {
    # FunctionName: (handler today, code dir, environment the Rust binary reads)
    "obs-query": ("query.handler", "coordinator", {
        "WORKER_FUNCTION": "obs-query-worker", "LOOKUP_FUNCTION": "obs-index-lookup",
        "MAX_WORKERS": "!Ref MaxWorkers", "BYTES_PER_WORKER": "!Ref BytesPerWorker",
        "RESULTS_BUCKET": BUCKET, "TENANTS_TABLE": "obs-tenants", "INDEX_PREFIX": "_engine/index"}),
    "obs-query-worker": ("query.worker", "worker", {
        "RESULTS_BUCKET": BUCKET, "CACHE_PREFIX": "_engine/cache"}),
    "obs-query-api": ("query.api", "api", {
        "RESULTS_BUCKET": BUCKET, "TENANTS_TABLE": "obs-tenants"}),   # COORDINATOR_FUNCTION: set already
}


def block(lines, name):
    """(start, end) line indexes of the resource whose FunctionName is name."""
    at = lines.index(f"      FunctionName: {name}\n")
    start = max(i for i in range(at) if lines[i].startswith("  ") and not lines[i].startswith("   ") and lines[i].strip().endswith(":"))
    end = next((i for i in range(at, len(lines)) if lines[i].startswith("  ") and not lines[i].startswith("   ")
                and lines[i].strip()), len(lines))
    return start, end


def replace_once(lines, start, end, old, new):
    hits = [i for i in range(start, end) if lines[i] == old]
    assert len(hits) == 1, (old, hits)
    lines[hits[0]] = new


def main(src, out):
    lines = open(src).read().splitlines(keepends=True)
    for name, (handler, role, env) in FUNCTIONS.items():
        start, end = block(lines, name)
        replace_once(lines, start, end, "      Runtime: python3.12\n", "      Runtime: provided.al2023\n")
        replace_once(lines, start, end, f"      Handler: {handler}\n", "      Handler: bootstrap\n")
        replace_once(lines, start, end, "      Code: ../services/compaction/build\n", f"      Code: ../build/engine/{role}\n")
        at = next(i for i in range(start, end) if lines[i] == "        Variables:\n")
        have = {lines[i].split(":")[0].strip() for i in range(at + 1, end)}
        assert not have & set(env), (name, have & set(env))   # the Rust settings are new names
        lines[at + 1:at + 1] = [f"          {k}: {v}\n" for k, v in env.items()]
    text = "".join(lines).replace("runs the query in DuckDB", "runs the query in DataFusion")
    with open(out, "w") as f:
        f.write(text)


if __name__ == "__main__":
    main(*sys.argv[1:3])
