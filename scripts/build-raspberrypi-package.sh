#!/usr/bin/env bash
# 将已构建的 Next.js standalone 产物打包为树莓派 / Debian 可用的安装包：
#   - lunatv_<version>_all.deb    （推荐，sudo apt install ./lunatv_xxx.deb）
#   - lunatv_<version>_pi.tar.gz  （备选，tar 解压后运行 install.sh）
#
# 用法: bash scripts/build-raspberrypi-package.sh [version]
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG_SRC="$ROOT_DIR/packaging/raspberrypi"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist}"

if [ "${1:-}" != "" ]; then
  VERSION="$1"
else
  VERSION="$(tr -d '\r\n' < "$ROOT_DIR/VERSION.txt" 2>/dev/null || true)"
fi
VERSION="${VERSION#v}"

if [ -z "$VERSION" ]; then
  echo "无法确定版本号，请传入版本号参数" >&2
  exit 1
fi

if ! printf '%s' "$VERSION" | grep -Eq '^[0-9][A-Za-z0-9.+~:-]*$'; then
  echo "无效的 Debian 版本号: $VERSION" >&2
  exit 1
fi

if [ ! -f "$ROOT_DIR/.next/standalone/server.js" ]; then
  echo "未找到 .next/standalone/server.js，请先执行: NEXT_PUBLIC_STORAGE_TYPE=sqlite pnpm run build" >&2
  exit 1
fi

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "未找到 dpkg-deb，请安装 dpkg-dev 或在 Debian/Ubuntu 环境中运行" >&2
  exit 1
fi

BUILD_ROOT="$OUT_DIR/.build"
rm -rf "$BUILD_ROOT"
mkdir -p "$BUILD_ROOT" "$OUT_DIR"

# 1. 组装 standalone 运行目录（对应安装后的 /opt/lunatv）
APP_DIR="$BUILD_ROOT/app"
mkdir -p "$APP_DIR/.next"
cp -a "$ROOT_DIR/.next/standalone/." "$APP_DIR/"
cp -a "$ROOT_DIR/.next/static" "$APP_DIR/.next/static"
cp -a "$ROOT_DIR/public" "$APP_DIR/public"
cp -a "$ROOT_DIR/scripts" "$APP_DIR/scripts"
install -m 755 "$ROOT_DIR/start.js" "$APP_DIR/start.js"

# 确保 sql.js（SQLite WASM 实现）运行所需文件完整，且不携带包内多余内容
SQLJS_SRC="$ROOT_DIR/node_modules/sql.js"
SQLJS_DEST="$APP_DIR/node_modules/sql.js"
if [ -f "$SQLJS_SRC/dist/sql-wasm.wasm" ]; then
  rm -rf "$SQLJS_DEST"
  mkdir -p "$SQLJS_DEST/dist"
  cp -L "$SQLJS_SRC/package.json" "$SQLJS_DEST/package.json"
  cp -L "$SQLJS_SRC/dist/sql-wasm.js" "$SQLJS_DEST/dist/sql-wasm.js"
  cp -L "$SQLJS_SRC/dist/sql-wasm.wasm" "$SQLJS_DEST/dist/sql-wasm.wasm"
fi
if [ ! -f "$SQLJS_DEST/dist/sql-wasm.wasm" ]; then
  echo "未找到 sql.js 运行文件，请先执行 pnpm install（node_modules/sql.js）" >&2
  exit 1
fi

# 架构无关包不允许包含平台相关的原生二进制
NATIVE_FILES="$(find "$APP_DIR" -type f \( -name '*.node' -o -name '*.so' -o -name '*.exe' \) -print)"
if [ -n "$NATIVE_FILES" ]; then
  echo "检测到平台相关二进制文件，无法构建架构无关（Architecture: all）安装包：" >&2
  printf '%s\n' "$NATIVE_FILES" >&2
  exit 1
fi

# 2. 构建 .deb
DEB_ROOT="$BUILD_ROOT/deb"
mkdir -p \
  "$DEB_ROOT/DEBIAN" \
  "$DEB_ROOT/opt/lunatv" \
  "$DEB_ROOT/etc/lunatv" \
  "$DEB_ROOT/lib/systemd/system"

cp -a "$APP_DIR/." "$DEB_ROOT/opt/lunatv/"
install -m 640 "$PKG_SRC/lunatv.env" "$DEB_ROOT/etc/lunatv/lunatv.env"
install -m 644 "$PKG_SRC/lunatv.service" "$DEB_ROOT/lib/systemd/system/lunatv.service"
install -m 755 "$PKG_SRC/postinst" "$DEB_ROOT/DEBIAN/postinst"
install -m 755 "$PKG_SRC/prerm" "$DEB_ROOT/DEBIAN/prerm"
install -m 755 "$PKG_SRC/postrm" "$DEB_ROOT/DEBIAN/postrm"
printf '/etc/lunatv/lunatv.env\n' > "$DEB_ROOT/DEBIAN/conffiles"
chmod 644 "$DEB_ROOT/DEBIAN/conffiles"

INSTALLED_SIZE="$(du -sk \
  "$DEB_ROOT/opt/lunatv" \
  "$DEB_ROOT/etc/lunatv" \
  "$DEB_ROOT/lib/systemd/system" | awk '{sum += $1} END {print sum}')"

cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: lunatv
Version: $VERSION
Section: video
Priority: optional
Architecture: all
Depends: nodejs (>= 18.17)
Recommends: ca-certificates
Installed-Size: $INSTALLED_SIZE
Maintainer: aa65535 <aa65535@users.noreply.github.com>
Homepage: https://github.com/aa65535/LunaTV
Description: LunaTV video aggregation player
 Next.js based video aggregation and playback web application.
 Packaged for Raspberry Pi OS / Debian (armhf and arm64 compatible),
 using SQLite (sql.js WASM) as the default storage backend.
EOF

DEB_FILE="$OUT_DIR/lunatv_${VERSION}_all.deb"
dpkg-deb --root-owner-group --build "$DEB_ROOT" "$DEB_FILE" >/dev/null

# 3. 构建 tar.gz（备选安装方式）
TAR_STAGE="$BUILD_ROOT/tar-stage"
TAR_DIR="$TAR_STAGE/lunatv-${VERSION}"
mkdir -p \
  "$TAR_DIR/opt" \
  "$TAR_DIR/etc/lunatv" \
  "$TAR_DIR/etc/systemd/system"
cp -a "$APP_DIR" "$TAR_DIR/opt/lunatv"
install -m 640 "$PKG_SRC/lunatv.env" "$TAR_DIR/etc/lunatv/lunatv.env"
install -m 644 "$PKG_SRC/lunatv.service" "$TAR_DIR/etc/systemd/system/lunatv.service"
install -m 755 "$PKG_SRC/install.sh" "$TAR_DIR/install.sh"
chown -R 0:0 "$TAR_DIR" 2>/dev/null || true

TAR_FILE="$OUT_DIR/lunatv_${VERSION}_pi.tar.gz"
tar -C "$TAR_STAGE" -czf "$TAR_FILE" "lunatv-${VERSION}"

rm -rf "$BUILD_ROOT"

echo "打包完成:"
echo "  $DEB_FILE"
echo "  $TAR_FILE"
