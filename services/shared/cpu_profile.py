"""CPU profiles for the AI SRE and automatic investigations: the SQL that reads one service's stacks
from the profiles table (compaction/compact.py; ingest/profiles.py), and what to tell the model about
them: where the CPU went, the hottest call paths, and how two ranges differ. The web app's Profiling
page does the same in lib/flame.ts. Bundled with the AI SRE (build-ai.sh) and the investigator."""


def _lit(s):
    return "'" + str(s).replace("'", "''") + "'"


def stacks_sql(service, limit=5000):
    return (f"SELECT frames, sum(value) AS samples, sum(weight_ns) AS cpu_ns FROM profiles "
            f"WHERE service = {_lit(service)} AND profile_type = 'cpu' GROUP BY frames ORDER BY samples DESC LIMIT {int(limit)}")


SERVICES_SQL = ("SELECT service, sum(value) AS samples, sum(weight_ns) AS cpu_ns FROM profiles WHERE profile_type = 'cpu' "
                "GROUP BY service ORDER BY samples DESC LIMIT 100")


def rows_of(result):
    """A run_sql result ({columns, rows}) -> [(frames, samples, cpu_ns)]."""
    cols = result.get("columns") or []
    out = []
    for r in result.get("rows") or []:
        d = dict(zip(cols, r))
        frames = d.get("frames") or []
        if isinstance(frames, str):          # a cut or serialized list: not usable as a stack
            continue
        out.append((list(frames), int(d.get("samples") or 0), int(d.get("cpu_ns") or 0)))
    return out


def functions(rows):
    """{function: [self, total]}: running itself (the leaf), or on the stack at all (once per stack)."""
    fns = {}
    for frames, n, _ in rows:
        if n <= 0 or not frames:
            continue
        fns.setdefault(frames[-1], [0, 0])[0] += n
        for f in set(frames):
            fns.setdefault(f, [0, 0])[1] += n
    return fns


def _pct(x, total):
    return round(100.0 * x / total, 1) if total else 0.0


def analyze(rows, top=15, paths=5):
    total = sum(n for _, n, _ in rows if n > 0)
    if not total:
        return {"samples": 0, "note": "No CPU profiles for this service in this range (is the collector's --profiling switch on?)."}
    fns = sorted(functions(rows).items(), key=lambda kv: (-kv[1][0], -kv[1][1], kv[0]))
    name, (self_n, _) = fns[0]
    callers = {}
    for frames, n, _ in rows:
        if len(frames) >= 2 and frames[-1] == name:
            callers[frames[-2]] = callers.get(frames[-2], 0) + n
    caller = max(callers.items(), key=lambda kv: kv[1]) if callers else None
    summary = f"{_pct(self_n, total):g}% of the CPU time went to {name}"
    if caller and caller[1] >= self_n / 2:
        summary += f", mostly called from {caller[0]}"
    hot = sorted(rows, key=lambda r: -r[1])[:paths]
    return {
        "samples": total,
        "cpu_seconds": round(sum(c for _, _, c in rows) / 1e9, 1),
        "summary": summary + ".",
        "top_functions": [{"function": f, "self_pct": _pct(s, total), "total_pct": _pct(t, total)} for f, (s, t) in fns[:top]],
        "hottest_paths": [{"path": " > ".join(frames[-6:]), "pct": _pct(n, total)} for frames, n, _ in hot],
    }


def compare(before, after, top=10, min_share=0.005):
    """How each function's share of the CPU (self time / its range's total) changed from before to after."""
    tb, ta = sum(n for _, n, _ in before if n > 0), sum(n for _, n, _ in after if n > 0)
    if not tb or not ta:
        return {"note": "No profiles in " + ("the earlier range" if not tb else "this range") + ", so there is nothing to compare."}
    fb, fa = functions(before), functions(after)
    changes = []
    for f in set(fb) | set(fa):
        b, a = fb.get(f, [0])[0] / tb, fa.get(f, [0])[0] / ta
        if b >= min_share or a >= min_share:
            changes.append({"function": f, "before_pct": round(100 * b, 1), "after_pct": round(100 * a, 1),
                            "change_pts": round(100 * (a - b), 1)})
    changes.sort(key=lambda c: (-abs(c["change_pts"]), c["function"]))
    big = changes[0] if changes else None          # the biggest change, up or down
    if not big or abs(big["change_pts"]) < 2:
        verdict = "No function's share of the CPU changed by more than 2 points."
    elif big["change_pts"] > 0 and big["before_pct"] < 0.5:
        verdict = f"New: {big['function']} now takes {big['after_pct']:g}% of the CPU time."
    elif big["change_pts"] < 0 and big["after_pct"] < 0.5:
        verdict = f"{big['function']} took {big['before_pct']:g}% of the CPU time before and almost none now."
    else:
        verdict = (f"{big['function']} went from {big['before_pct']:g}% to {big['after_pct']:g}% of the CPU time "
                   f"({'+' if big['change_pts'] > 0 else '-'}{abs(big['change_pts']):g} points).")
    cpu_b, cpu_a = sum(c for _, _, c in before), sum(c for _, _, c in after)
    return {"summary": verdict, "cpu_seconds_before": round(cpu_b / 1e9, 1), "cpu_seconds_after": round(cpu_a / 1e9, 1),
            "changes": changes[:top]}
