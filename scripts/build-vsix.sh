#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
EXT_DIR="$ROOT_DIR/vscode-ext"
OUT_VSIX="$ROOT_DIR/dist/gemini-ide-integration.vsix"

python3 - "$EXT_DIR" "$OUT_VSIX" <<'PY'
import json
import os
import sys
import zipfile
from xml.sax.saxutils import escape

ext_dir, out_vsix = sys.argv[1], sys.argv[2]
pkg = json.load(open(os.path.join(ext_dir, "package.json"), "r", encoding="utf-8"))

name = escape(pkg["name"])
publisher = escape(pkg["publisher"])
version = escape(pkg["version"])
display_name = escape(pkg.get("displayName", pkg["name"]))
description = escape(pkg.get("description", ""))
engine = escape(pkg.get("engines", {}).get("vscode", "^1.85.0"))

content_types = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
"""

manifest = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="{name}" Version="{version}" Publisher="{publisher}" />
    <DisplayName>{display_name}</DisplayName>
    <Description xml:space="preserve">{description}</Description>
    <Categories>Other</Categories>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" Version="{engine}" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
"""

os.makedirs(os.path.dirname(out_vsix), exist_ok=True)
with zipfile.ZipFile(out_vsix, "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", content_types)
    zf.writestr("extension.vsixmanifest", manifest)
    for root, _, files in os.walk(ext_dir):
        for fname in sorted(files):
            full = os.path.join(root, fname)
            rel = os.path.relpath(full, ext_dir).replace(os.sep, "/")
            zf.write(full, f"extension/{rel}")
print(f"Built {out_vsix}")
PY

if [ "${1:-}" = "--install" ]; then
  CODE_BIN=""
  if command -v code >/dev/null 2>&1; then
    CODE_BIN=$(command -v code)
  else
    for cand in "$HOME"/.vscode-server/bin/*/bin/remote-cli/code "$HOME"/.vscode-server/cli/servers/*/server/bin/remote-cli/code; do
      if [ -x "$cand" ]; then
        CODE_BIN="$cand"
      fi
    done
  fi
  if [ -z "$CODE_BIN" ]; then
    echo "VS Code CLI not found; install $OUT_VSIX manually." >&2
    exit 1
  fi
  "$CODE_BIN" --install-extension "$OUT_VSIX" --force
fi
