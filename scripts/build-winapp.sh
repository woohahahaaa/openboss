#!/bin/sh
# build-winapp.sh — 构建 Windows 外壳 OpenBoss.exe（WinForms + WebView2）。
#
# 用法：
#   scripts/build-winapp.sh [输出目录]     # 默认 winapp/dist/
#
# 在 macOS 上交叉编译 net48（.NET Framework 4.8，Win10/11 自带）：
#   - 需要 .NET SDK（dotnet）；没有装到 PATH 时会试 ~/.dotnet/dotnet
#   - 引用程序集由 Microsoft.NETFramework.ReferenceAssemblies 提供
#   - 图标由 python3 + Pillow 从 web/public/icon-512.png 生成 icon.ico
#
# 产物（拷到输出目录）：OpenBoss.exe、Microsoft.Web.WebView2.Core.dll、
# Microsoft.Web.WebView2.WinForms.dll、WebView2Loader.dll
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/winapp/dist}"
PROJ="$ROOT/winapp/OpenBoss.csproj"
ICON_SRC="$ROOT/web/public/icon-512.png"
ICON_OUT="$ROOT/winapp/icon.ico"

DOTNET="$(command -v dotnet || true)"
if [ -z "$DOTNET" ] && [ -x "$HOME/.dotnet/dotnet" ]; then
  DOTNET="$HOME/.dotnet/dotnet"
fi
[ -n "$DOTNET" ] || {
  echo "[winapp] dotnet SDK not found — install .NET SDK (or ~/.dotnet) first" >&2
  exit 1
}

[ -f "$PROJ" ] || { echo "[winapp] missing $PROJ" >&2; exit 1; }

if [ -f "$ICON_SRC" ]; then
  echo "[winapp] generating icon.ico ..."
  python3 - "$ICON_SRC" "$ICON_OUT" <<'PY'
import struct, sys
from PIL import Image

src, dst = sys.argv[1], sys.argv[2]
sizes = [16, 24, 32, 48, 64, 128, 256]
images = []
for s in sizes:
    im = Image.open(src).convert("RGBA").resize((s, s), Image.LANCZOS)
    images.append((s, im))

# ICO 容器 + PNG 负载（Vista 以后支持，Win10/11 直接可读）
entries, blobs, offset = [], [], 6 + 16 * len(images)
for s, im in images:
    import io
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    data = buf.getvalue()
    entries.append(struct.pack("<BBBBHHII", s if s < 256 else 0, s if s < 256 else 0,
                               0, 0, 1, 32, len(data), offset))
    blobs.append(data)
    offset += len(data)

with open(dst, "wb") as f:
    f.write(struct.pack("<HHH", 0, 1, len(images)))
    for e in entries:
        f.write(e)
    for b in blobs:
        f.write(b)
print("[winapp] icon.ico written:", dst)
PY
fi

echo "[winapp] building OpenBoss.exe ..."
"$DOTNET" build "$PROJ" -c Release -v quiet -nologo

BIN="$ROOT/winapp/bin/Release/net48"
rm -rf "$OUT"
mkdir -p "$OUT"

for f in OpenBoss.exe Microsoft.Web.WebView2.Core.dll Microsoft.Web.WebView2.WinForms.dll; do
  cp "$BIN/$f" "$OUT/"
done

LOADER="$ROOT/winapp/bin/Release/net48/runtimes/win-x64/native/WebView2Loader.dll"
[ -f "$LOADER" ] || LOADER="$ROOT/winapp/bin/Release/net48/WebView2Loader.dll"
cp "$LOADER" "$OUT/"

echo "[winapp] built: $OUT"
ls -l "$OUT"
