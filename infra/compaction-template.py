#!/usr/bin/env python3
"""phase2-compaction.yaml / phase3-index.yaml with functions on the Rust engine
(github.com/mohamed-khalif/leasyd-engine, docs/INGEST.md steps 2-4): the same names, roles, memory,
timeouts, schedules, events and environment, running that repository's binaries
(build/engine/<binary>/bootstrap) on provided.al2023 instead of services/compaction/.

    python3 infra/compaction-template.py infra/phase2-compaction.yaml OUT.yaml [FUNCTION ...]
    python3 infra/compaction-template.py infra/phase3-index.yaml OUT.yaml [FUNCTION ...]

FUNCTION: which to switch (default: every one in the template), e.g. obs-recent-indexer.
phase3 also takes "obs-index-lookup-rust": the Python lookup stays, and the Rust one is added beside it
under that name, for infra/compare-lookup.py to check both against the same catalog before the switch.

When obs-compaction-worker switches, obs-summaries-backfill is added: the Python worker under another
name, for infra/backfill_summaries.py's one-off job (not in the Rust worker).
deploy-phase2.sh and deploy-phase3.sh use this with ENGINE=rust; deploying without it puts Python back.
"""
import sys

FUNCTIONS = {
    # FunctionName: (handler today, Rust binary)
    "obs-compaction-worker": ("handler.worker", "compaction-worker"),
    "obs-compaction-dispatcher": ("handler.dispatcher", "compaction-dispatcher"),
    "obs-recent-indexer": ("handler.recent_indexer", "recent-indexer"),
    "obs-day-sealer": ("handler.sealer", "day-sealer"),
    "obs-index-lookup": ("lookup.handler", "index-lookup"),
}
PY_CODE = "      Code: ../services/compaction/build\n"


def block(lines, name):
    """(start, end) line indexes of the resource whose FunctionName is name."""
    at = lines.index(f"      FunctionName: {name}\n")
    start = max(i for i in range(at) if lines[i].startswith("  ") and not lines[i].startswith("   ")
                and lines[i].strip().endswith(":"))
    end = next((i for i in range(at + 1, len(lines)) if lines[i].strip() and not lines[i].startswith("   ")),
               len(lines))
    while lines[end - 1].strip() == "":
        end -= 1
    return start, end


def replace_once(lines, start, end, old, new):
    hits = [i for i in range(start, end) if lines[i] == old]
    assert len(hits) == 1, (old, hits)
    lines[hits[0]] = new


def to_rust(lines, start, end, handler, binary):
    for old, new in [("      Runtime: python3.12\n", "      Runtime: provided.al2023\n"),
                     (f"      Handler: {handler}\n", "      Handler: bootstrap\n"),
                     (PY_CODE, f"      Code: ../build/engine/{binary}\n")]:
        replace_once(lines, start, end, old, new)
    at = next(i for i in range(start, end) if lines[i].startswith("      Description: "))
    lines[at] = lines[at].rstrip("\n") + " (Rust)\n"


def copy_as(lines, name, new_name, logical, description=None):
    """A copy of name's resource under another function name, with its own log group."""
    start, end = block(lines, name)
    body = [l.replace(f"FunctionName: {name}\n", f"FunctionName: {new_name}\n") for l in lines[start + 1:end]]
    if description:
        body = [f"      Description: {description}\n" if l.startswith("      Description: ") else l for l in body]
    body = [l for l in body if not l.startswith("    DependsOn: ")]
    body.insert(1, f"    DependsOn: {logical}LogGroup\n")
    return [f"  {logical}LogGroup:\n", "    Type: AWS::Logs::LogGroup\n", "    Properties:\n",
            f"      LogGroupName: /aws/lambda/{new_name}\n", "      RetentionInDays: 14\n", "\n",
            f"  {logical}:\n", *body, "\n"]


def main(src, out, *names):
    with open(src) as f:
        lines = f.read().splitlines(keepends=True)
    present = [f for f in FUNCTIONS if f"      FunctionName: {f}\n" in lines]
    names = list(names) or present
    extra = []
    for name in names:
        if name == "obs-index-lookup-rust":
            extra += copy_as(lines, "obs-index-lookup", name, "RustLookupFunction")
            continue
        assert name in present, f"{name} is not in {src}"
        handler, binary = FUNCTIONS[name]
        if name == "obs-compaction-worker":
            extra += copy_as(lines, name, "obs-summaries-backfill", "BackfillFunction",
                             "The Python worker, for infra/backfill_summaries.py (not in the Rust worker)")
        start, end = block(lines, name)
        to_rust(lines, start, end, handler, binary)
    if "obs-index-lookup-rust" in names:
        # The copy's rows: switch it alone (it is the last resource added).
        at = next(i for i, l in enumerate(extra) if l == "      FunctionName: obs-index-lookup-rust\n")
        s = max(i for i in range(at) if extra[i] == "  RustLookupFunction:\n")
        to_rust(extra, s, len(extra), "lookup.handler", "index-lookup")
    res = lines.index("Resources:\n")
    lines[res + 1:res + 1] = extra
    with open(out, "w") as f:
        f.write("".join(lines))


if __name__ == "__main__":
    main(*sys.argv[1:])
