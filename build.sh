#!/bin/sh
# Packs the add-on into dist/paste-files-as-attachments-<version>.xpi
cd "$(dirname "$0")" || exit 1
python - <<'PY'
import json, os, zipfile
version = json.load(open("manifest.json", encoding="utf-8"))["version"]
os.makedirs("dist", exist_ok=True)
target = f"dist/paste-files-as-attachments-{version}.xpi"
include = ["manifest.json", "background.js", "compose.js", "compose_plaintext.js", "LICENSE", "assets", "api", "_locales"]
with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zf:
    for entry in include:
        if os.path.isdir(entry):
            for root, _, files in os.walk(entry):
                for name in sorted(files):
                    zf.write(os.path.join(root, name), os.path.join(root, name).replace(os.sep, "/"))
        else:
            zf.write(entry)
print(target)
PY
