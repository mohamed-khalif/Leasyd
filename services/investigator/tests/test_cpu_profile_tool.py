from datetime import datetime, timezone

from tools.telemetry import ToolRunner

START, END = datetime(2026, 10, 30, 1, 0, tzinfo=timezone.utc), datetime(2026, 10, 30, 2, 0, tzinfo=timezone.utc)


class Telemetry:
    def __init__(self):
        self.calls = []

    def run(self, name, args):
        self.calls.append((name, args))
        return {"service": args["service"], "samples": 100, "summary": "60% of the CPU time went to regex.",
                "top_functions": [{"function": "regex", "self_pct": 60.0, "total_pct": 60.0}],
                "comparison": {"summary": "New: regex now takes 60% of the CPU time."}}


def test_cpu_profile_compares_the_window_with_the_hour_before():
    tel = Telemetry()
    tools = ToolRunner(tel, START, END, "https://app.leasyd.com")
    text, ev = tools.run("get_cpu_profile", {"service": "fraud-detection"})
    [(name, args)] = tel.calls
    assert name == "cpu_profile"
    assert args == {"service": "fraud-detection", "compare_start": "2026-10-30T00:00:00Z", "compare_end": "2026-10-30T01:00:00Z",
                    "start": "2026-10-30T01:00:00Z", "end": "2026-10-30T02:00:00Z"}
    assert ev.kind == "profile" and ev.title == "CPU profile of fraud-detection"
    assert ev.summary == "60% of the CPU time went to regex. New: regex now takes 60% of the CPU time."
    assert ev.link.startswith("https://app.leasyd.com/#/profiling?service=fraud-detection&tab=compare&range=c")
    assert "regex" in text


def test_cpu_profile_needs_a_service():
    text, ev = ToolRunner(Telemetry(), START, END, "https://app").run("get_cpu_profile", {"service": " "})
    assert ev is None and "service is required" in text
