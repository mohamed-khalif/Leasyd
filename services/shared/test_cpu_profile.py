import cpu_profile as cp

A = [(["main", "handle", "compute"], 60, 3 * 10**9), (["main", "handle", "db.query"], 30, 15 * 10**8), (["main", "gc"], 10, 5 * 10**8)]
B = [(["main", "handle", "compute"], 30, 0), (["main", "handle", "db.query"], 30, 0), (["main", "handle", "json.loads"], 40, 0)]


def test_analyze_says_where_the_cpu_went():
    out = cp.analyze(A)
    assert out["samples"] == 100 and out["cpu_seconds"] == 5.0
    assert out["summary"] == "60% of the CPU time went to compute, mostly called from handle."
    assert out["top_functions"][0] == {"function": "compute", "self_pct": 60.0, "total_pct": 60.0}
    assert {"function": "main", "self_pct": 0.0, "total_pct": 100.0} in out["top_functions"]
    assert out["hottest_paths"][0] == {"path": "main > handle > compute", "pct": 60.0}


def test_analyze_with_nothing():
    assert cp.analyze([])["samples"] == 0 and "--profiling" in cp.analyze([])["note"]


def test_compare_by_share():
    out = cp.compare(A, B)
    assert out["summary"] == "New: json.loads now takes 40% of the CPU time."
    assert out["changes"][0] == {"function": "json.loads", "before_pct": 0.0, "after_pct": 40.0, "change_pts": 40.0}
    up = cp.compare(A, [(["main", "handle", "compute"], 70, 0), (["main", "handle", "db.query"], 20, 0), (["main", "gc"], 10, 0)])
    assert up["summary"] == "compute went from 60% to 70% of the CPU time (+10 points)."
    assert cp.compare(A, A)["summary"].startswith("No function's share")
    assert cp.compare(B, A)["summary"] == "json.loads took 40% of the CPU time before and almost none now."
    assert "earlier range" in cp.compare([], A)["note"]


def test_sql_and_rows():
    assert "service = 'a''b'" in cp.stacks_sql("a'b")
    rows = cp.rows_of({"columns": ["frames", "samples", "cpu_ns"], "rows": [[["a", "b"], 3, 150], ["cut...", 1, 1]]})
    assert rows == [(["a", "b"], 3, 150)]
