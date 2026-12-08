#!/bin/sh
set -eu

APP_DIR="${APP_DIR:-/root/app}"
PERMISSION_MODE="${OPENCHAMBER_PERMISSION_MODE:-auto}"
MODEL="${OPENCODE_MODEL:-opencode-go/deepseek-v4.1-flash}"
WITH_DOCKER="${OPENCHAMBER_DOCKER:-1}"
WITH_CHROME="${OPENCHAMBER_CHROME:-1}"

# --- Docker interne (DinD) -------------------------------------------------
if [ "$WITH_DOCKER" = "1" ]; then
  start_dockerd() {
    while :; do
      rm -f /var/run/docker.pid /var/run/docker.sock
      dockerd --host=unix:///var/run/docker.sock >>/tmp/dockerd.log 2>&1
      sleep 2
    done
  }
  start_dockerd &

  i=0
  until docker info >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -ge 60 ] && break
    sleep 1
  done
fi

# --- Chrome DevTools MCP ---------------------------------------------------
if [ "$WITH_CHROME" = "1" ]; then
  start_chrome() {
    while :; do
      google-chrome --headless=new --no-sandbox --disable-dev-shm-usage --disable-gpu \
        --no-first-run --no-default-browser-check --ignore-certificate-errors \
        --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
        --user-data-dir=/tmp/chrome-profile about:blank >>/tmp/chrome.log 2>&1
      sleep 1
    done
  }
  start_chrome &

  i=0
  until curl -fsS http://127.0.0.1:9222/json/version >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -ge 30 ] && break
    sleep 1
  done
fi

# --- Configuration OpenCode / OpenChamber ----------------------------------
mkdir -p /home/openchamber/.config/opencode /home/openchamber/.config/openchamber \
  /home/openchamber/.local /home/openchamber/.ssh /home/openchamber/.cache /home/openchamber/.npm
chown openchamber:openchamber /home/openchamber/.config /home/openchamber/.local \
  /home/openchamber/.ssh /home/openchamber/.cache /home/openchamber/.npm 2>/dev/null || true

config=/home/openchamber/.config/opencode/opencode.json
if [ "${OPENCHAMBER_HOST_CONFIG:-0}" = "1" ] && [ -f "$config" ]; then
  echo "[entrypoint] config OpenCode locale montée, non écrasée"
else
  if [ "$WITH_CHROME" = "1" ]; then
    jq -n --arg model "$MODEL" '{
      "$schema": "https://opencode.ai/config.json",
      model: $model,
      permissions: [{action: "*", resource: "*", effect: "allow"}],
      mcp: {"chrome-devtools": {type: "local", command: ["chrome-devtools-mcp", "--browser-url=http://127.0.0.1:9222"]}}
    }' > "$config"
  else
    jq -n --arg model "$MODEL" '{
      "$schema": "https://opencode.ai/config.json",
      model: $model,
      permissions: [{action: "*", resource: "*", effect: "allow"}]
    }' > "$config"
  fi
  chown openchamber:openchamber "$config"
fi

settings=/home/openchamber/.config/openchamber/settings.json
[ -f "$settings" ] || printf '%s\n' "{\"permissionDefaultMode\":\"$PERMISSION_MODE\"}" > "$settings"

project_id="path_$(printf '%s' "$APP_DIR" | base64 -w0 | tr '+/' '-_' | tr -d '=')"
now=$(date +%s000)
tmp=/tmp/openchamber-settings.json
if jq --arg p "$APP_DIR" --arg n "$(basename "$APP_DIR")" \
  --arg id "$project_id" --argjson now "$now" --arg mode "$PERMISSION_MODE" '
    .permissionDefaultMode = $mode
    | .homeDirectory = (.homeDirectory // "/home/openchamber")
    | .projects = ((.projects // []) | map(if .path == $p then . else . end))
    | .projects = (if any(.projects[]?; .path == $p) then .projects
      else .projects + [{id: $id, path: $p, label: $n, color: "#8e4ec6",
        addedAt: $now, lastOpenedAt: $now, labelSource: "auto", sidebarCollapsed: false}] end)
    | .lastDirectory = $p
  ' "$settings" > "$tmp" 2>/dev/null; then
  mv "$tmp" "$settings"
  chown openchamber:openchamber "$settings"
fi

if [ ! -f /home/openchamber/.ssh/id_ed25519 ]; then
  setpriv --reuid=openchamber --regid=openchamber --init-groups \
    ssh-keygen -t ed25519 -N "" -f /home/openchamber/.ssh/id_ed25519 >/dev/null 2>&1 || true
fi

# --- Stack du projet montée (Compose) --------------------------------------
if [ "$WITH_DOCKER" = "1" ] && [ -d "$APP_DIR" ] \
  && { [ -f "$APP_DIR/docker-compose.yml" ] || [ -f "$APP_DIR/compose.yaml" ] || [ -f "$APP_DIR/compose.yml" ]; }; then
  (
    cd "$APP_DIR"
    i=0
    until setpriv --reuid=openchamber --regid=openchamber --init-groups \
      env HOME=/home/openchamber COMPOSE_BAKE=false \
      docker compose up -d --remove-orphans; do
      i=$((i + 1))
      [ "$i" -ge 10 ] && exit 1
      sleep 5
    done
  ) >>/tmp/app-up.log 2>&1 &
fi

# --- OpenChamber -----------------------------------------------------------
if [ -n "${OPENCHAMBER_UI_PASSWORD:-}" ]; then
  exec setpriv --reuid=openchamber --regid=openchamber --init-groups \
    env HOME=/home/openchamber \
      OPENCODE_CONFIG_DIR=/home/openchamber/.config/opencode \
      OPENCHAMBER_HOST=0.0.0.0 \
    openchamber serve --foreground --port 3000 --host 0.0.0.0 \
      --ui-password "$OPENCHAMBER_UI_PASSWORD"
fi

exec setpriv --reuid=openchamber --regid=openchamber --init-groups \
  env HOME=/home/openchamber \
    OPENCODE_CONFIG_DIR=/home/openchamber/.config/opencode \
    OPENCHAMBER_HOST=0.0.0.0 \
    OPENCHAMBER_ALLOW_UNAUTHENTICATED_LAN=true \
  openchamber serve --foreground --port 3000 --host 0.0.0.0
