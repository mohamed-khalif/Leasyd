"""Packs the Leasyd Recorder for download (Load unpacked) or the Chrome Web Store: python3 pack.py OUT.zip
Everything but test/ and this file, under a leasyd-recorder/ folder, in a fixed order with fixed dates."""
import os
import sys
import zipfile

here = os.path.dirname(os.path.abspath(__file__))
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(here):
        dirs[:] = sorted(d for d in dirs if d not in ("test", "__pycache__"))
        for f in sorted(files):
            if f == "pack.py":
                continue
            path = os.path.join(root, f)
            info = zipfile.ZipInfo(os.path.join("leasyd-recorder", os.path.relpath(path, here)), (2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, open(path, "rb").read())
