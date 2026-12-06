#!/usr/bin/env python3
"""phaseT2-ingest.yaml with obs-ingest on the Rust engine (github.com/mohamed-khalif/leasyd-engine,
docs/INGEST.md): the same function name, routes, limits and answers, running that repository's
`ingest` binary (build/engine/ingest/bootstrap) on provided.al2023, which writes each request to the
write-ahead log (obs-wal, infra/wal.yaml) instead of the tenant's Firehose stream.
deploy-phaseT2.sh uses it when ENGINE=rust; deploying without ENGINE=rust puts the Python ingest back.

    python3 infra/ingest-template.py infra/phaseT2-ingest.yaml OUT.yaml
"""
import sys


def block(lines, name):
    """(start, end) line indexes of the resource whose FunctionName is name."""
    at = lines.index(f"      FunctionName: {name}\n")
    start = max(i for i in range(at) if lines[i].startswith("  ") and not lines[i].startswith("   ")
                and lines[i].strip().endswith(":"))
    end = next((i for i in range(at, len(lines)) if lines[i].startswith("  ") and not lines[i].startswith("   ")
                and lines[i].strip()), len(lines))
    return start, end


def replace_once(lines, start, end, old, new):
    hits = [i for i in range(start, end) if lines[i] == old]
    assert len(hits) == 1, (old, hits)
    lines[hits[0]] = new


def main(src, out):
    lines = open(src).read().splitlines(keepends=True)
    start, end = block(lines, "obs-ingest")
    for old, new in [("      Runtime: python3.12\n", "      Runtime: provided.al2023\n"),
                     ("      Handler: ingest.handler\n", "      Handler: bootstrap\n"),
                     ("      Code: ../services/ingest/build\n", "      Code: ../build/engine/ingest\n"),
                     ("      Description: OTLP/HTTP -> the tenant's Firehose stream\n",
                      "      Description: OTLP/HTTP -> the write-ahead log (Rust)\n")]:
        replace_once(lines, start, end, old, new)
    at = next(i for i in range(start, end) if lines[i] == "        Variables:\n")
    lines[at + 1:at + 1] = ["          WAL_BUCKET: !Ref WalBucket\n"]
    # The role: sessions on the WAL bucket.
    role_start = next(i for i, l in enumerate(lines) if l == "      RoleName: obs-ingest\n")
    put = next(i for i in range(role_start, len(lines)) if lines[i] == "        - PolicyName: put-tenant-streams\n")
    stmt = next(i for i in range(put, len(lines)) if lines[i] == "            Statement:\n")
    lines[stmt + 1:stmt + 1] = [
        "              - Effect: Allow   # the write-ahead log (Rust ingest)\n",
        "                Action: s3express:CreateSession\n",
        '                Resource: !Sub "arn:aws:s3express:${AWS::Region}:${AWS::AccountId}:bucket/${WalBucket}"\n',
    ]
    params = lines.index("Parameters:\n")
    lines[params + 1:params + 1] = [
        "  WalBucket:\n",
        "    Type: String\n",
        "    Description: The write-ahead log bucket (obs-wal's WalBucket output).\n",
    ]
    with open(out, "w") as f:
        f.write("".join(lines))


if __name__ == "__main__":
    main(*sys.argv[1:3])
