#!/usr/bin/env bash
set -euo pipefail

# Flowers 一键发布与防静默失败校验脚本
# 用法：
#   bash scripts/deploy.sh          # 仅同步并重启 flowers 服务
#   bash scripts/deploy.sh --nginx  # 同步 flowers 并热更新 edge-nginx（强校验 worker 换新与零 emerg）

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REMOTE_HOST="${FLOWERS_REMOTE_HOST:-dogyun}"
REMOTE_DIR="${FLOWERS_REMOTE_DIR:-/opt/flowers}"
REMOTE_NGINX_CONF="/opt/edge/conf.d/80-flower.conf"
SYNC_NGINX=0

for arg in "$@"; do
  case "$arg" in
    --nginx) SYNC_NGINX=1 ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: bash scripts/deploy.sh [--nginx]" >&2
      exit 2
      ;;
  esac
done

cd "$ROOT_DIR"

echo "==> [1/5] 本地发布门禁与定向单测"
npx vitest run --config /dev/null tests/proxy.test.ts tests/live-status.test.ts
npm run typecheck
npm run design:check
npm run tokens:check
npm run mcp:build

echo "==> [2/5] rsync 增量同步到 ${REMOTE_HOST}:${REMOTE_DIR}"
rsync -az \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude '.next' \
  --exclude 'dist' \
  --exclude 'data' \
  --exclude '.env*' \
  --exclude '.tmpwork' \
  --exclude '.superpowers' \
  --exclude 'tsconfig.tsbuildinfo' \
  "$ROOT_DIR/" "${REMOTE_HOST}:${REMOTE_DIR}/"

echo "==> [3/5] 远端构建并重启 flowers.service"
ssh "$REMOTE_HOST" "cd '${REMOTE_DIR}' && set -a && source .env.production && set +a && npm run build && npm run mcp:build && systemctl restart flowers && sleep 2 && systemctl is-active flowers"

if [[ "$SYNC_NGINX" -eq 1 ]]; then
  echo "==> [4/5] 同步并安全热重载 edge-nginx（强校验 worker 换新与零 emerg）"
  OLD_PIDS="$(ssh "$REMOTE_HOST" "docker exec edge-nginx ps -ef | awk '/nginx: worker process/{print \$1}' | sort | tr '\n' ','")"
  scp "$ROOT_DIR/deploy/nginx-flower.conf" "${REMOTE_HOST}:${REMOTE_NGINX_CONF}"
  ssh "$REMOTE_HOST" "docker exec edge-nginx nginx -t && docker exec edge-nginx nginx -s reload && sleep 1"
  NEW_PIDS="$(ssh "$REMOTE_HOST" "docker exec edge-nginx ps -ef | awk '/nginx: worker process/{print \$1}' | sort | tr '\n' ','")"
  EMERG_LOGS="$(ssh "$REMOTE_HOST" "docker logs --since 10s edge-nginx 2>&1 | grep -E '\[emerg\]|\[alert\]' || true")"

  if [[ -n "$EMERG_LOGS" ]]; then
    echo "ERROR: edge-nginx reload 出现 [emerg]/[alert] 错误：" >&2
    echo "$EMERG_LOGS" >&2
    exit 1
  fi
  if [[ "$OLD_PIDS" == "$NEW_PIDS" || -z "$NEW_PIDS" ]]; then
    echo "ERROR: edge-nginx worker PID 未换新（old=${OLD_PIDS}, new=${NEW_PIDS}），reload 可能静默失败！" >&2
    exit 1
  fi
  echo "edge-nginx reload OK: worker PIDs ${OLD_PIDS} -> ${NEW_PIDS}"
else
  echo "==> [4/5] 跳过 Nginx 同步（如需更新请传 --nginx）"
fi

echo "==> [5/5] 线上活体冒烟校验"
ssh "$REMOTE_HOST" '
set -e
for i in 1 2 3 4 5 6 7 8; do
  code=$(curl -s -o /dev/null -w "%{http_code}" https://flower.dirctable.com/login)
  if [ "$code" != "200" ]; then
    echo "FAIL: GET /login #$i returned $code" >&2
    exit 1
  fi
done
echo "PASS: GET https://flower.dirctable.com/login x8 -> 200"

sa_headers=$(curl -s -i -X POST -H "next-action: deploy-probe" http://127.0.0.1:3010/?scope=all)
echo "$sa_headers" | head -n 1 | grep -q "401" || { echo "FAIL: unauth next-action not 401" >&2; echo "$sa_headers" >&2; exit 1; }
echo "$sa_headers" | grep -iq "^location:" && { echo "FAIL: unauth next-action returned Location redirect" >&2; exit 1; }
echo "PASS: unauth POST next-action -> 401 (no redirect)"

live_code=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:3010/api/live/status?only=jobs")
[ "$live_code" = "401" ] || { echo "FAIL: unauth GET /api/live/status returned $live_code" >&2; exit 1; }
echo "PASS: unauth GET /api/live/status -> 401"
'

echo "==> Flowers 发布与冒烟验证全部通过！"
