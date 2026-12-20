#!/bin/sh
# LunaTV 树莓派 / Debian 原生安装脚本（适用于 tar.gz 安装包）
set -e

if [ "$(id -u)" -ne 0 ]; then
  echo "请使用 root 或 sudo 运行本脚本" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 node，请先安装 Node.js (>= 18.17)，例如: sudo apt install -y nodejs" >&2
  exit 1
fi

if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>18||(a===18&&b>=17)?0:1)'; then
  echo "Node.js 版本过低，需要 >= 18.17，当前版本: $(node -v)" >&2
  exit 1
fi

SRC_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! getent passwd lunatv >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/lunatv --create-home --shell /usr/sbin/nologin lunatv
fi
mkdir -p /var/lib/lunatv
chown lunatv:lunatv /var/lib/lunatv

if command -v systemctl >/dev/null 2>&1; then
  systemctl stop lunatv.service >/dev/null 2>&1 || true
fi

rm -rf /opt/lunatv
mkdir -p /opt/lunatv
cp -a "$SRC_DIR/opt/lunatv/." /opt/lunatv/

mkdir -p /etc/lunatv
if [ ! -f /etc/lunatv/lunatv.env ]; then
  install -m 640 "$SRC_DIR/etc/lunatv/lunatv.env" /etc/lunatv/lunatv.env
  echo "已生成配置文件: /etc/lunatv/lunatv.env"
else
  echo "保留已有配置文件: /etc/lunatv/lunatv.env"
fi

chown -R root:root /opt/lunatv
chown -R lunatv:lunatv /opt/lunatv/public
chown root:lunatv /etc/lunatv
chown root:lunatv /etc/lunatv/lunatv.env
chmod 750 /etc/lunatv
chmod 640 /etc/lunatv/lunatv.env

install -m 644 "$SRC_DIR/etc/systemd/system/lunatv.service" /etc/systemd/system/lunatv.service

systemctl daemon-reload
systemctl enable lunatv.service
systemctl restart lunatv.service

echo "安装完成。请编辑 /etc/lunatv/lunatv.env 配置 KVROCKS_URL、账号密码等，然后执行:"
echo "  sudo systemctl restart lunatv"
echo "查看状态: systemctl status lunatv"
