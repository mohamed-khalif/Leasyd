"""Runs recorded steps with Leasyd's browser runner (services/synthetics/browser.py) against the local shop.
python run_steps.py STEPS.json PASSWORD   (cwd: services/synthetics). Exit 0 if every step passed."""
import ipaddress
import json
import os
import sys

sys.path.insert(0, os.getcwd())
sys.path.insert(0, os.path.join(os.getcwd(), "..", "ingest"))       # as test_synthetics.py does
sys.path.insert(0, os.path.join(os.getcwd(), "..", "compaction"))
import browser  # noqa: E402
import safety  # noqa: E402
import synthetics  # noqa: E402

real_public = safety.public
safety.public = lambda ip: ip == ipaddress.ip_address("127.0.0.1") or real_public(ip)   # the shop is on 127.0.0.1

steps_in, password = json.load(open(sys.argv[1])), sys.argv[2]
# The settings go through the same validation as a check saved in the app.
check = synthetics.validate({"type": "browser", "name": "Recorded journey", "frequency": 15, "timeout_ms": 30000,
                             "enabled": True, "variables": {}, "device": "desktop", "screenshots": "failure",
                             "verify_tls": True, "steps": steps_in, "secret_names": ["password"]})
r = browser.run_browser(check, {"password": password})
for i, s in enumerate(r["steps"], 1):
    print(f"  runner step {i}: {'ok  ' if s['ok'] else 'FAIL'} {s['name']}" + (f"  ({s['failure']})" if s["failure"] else ""))
print("runner:", "passed" if r["ok"] else f"failed: {r['failure']}")
sys.exit(0 if r["ok"] else 1)
