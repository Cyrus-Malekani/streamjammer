#!/usr/bin/env bash
# Install or update streamlivejam on Debian/Ubuntu. Safe to rerun.
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

[[ $EUID -eq 0 ]] || die "run with sudo"
cd "$(dirname "$(readlink -f "$0")")/.."
[[ -f config.env ]] || die "run: cp config.example.env config.env, then edit it"

set -a
# shellcheck disable=SC1091
. ./config.env
set +a

: "${DOMAIN:?set DOMAIN in config.env}"
BASE_PATH="${BASE_PATH:-}"
BASE_PATH="${BASE_PATH%/}"
PORT="${PORT:-8787}"
NGINX_SITE="${NGINX_SITE:-1}"
TLS="${TLS:-1}"
MAX_CLIP_SECONDS="${MAX_CLIP_SECONDS:-15}"
MAX_TOTAL_CLIP_MB="${MAX_TOTAL_CLIP_MB:-200}"

[[ $DOMAIN =~ ^[A-Za-z0-9.-]+$ ]] || die "DOMAIN is not a host name"
[[ $BASE_PATH =~ ^(/[A-Za-z0-9_-]+)*$ ]] || die "BASE_PATH must look like /jam"
[[ $PORT =~ ^[0-9]+$ ]] || die "PORT must be a number"
[[ $MAX_CLIP_SECONDS =~ ^[0-9]+$ ]] || die "MAX_CLIP_SECONDS must be a number"
[[ $MAX_TOTAL_CLIP_MB =~ ^[1-9][0-9]+$ ]] && ((MAX_TOTAL_CLIP_MB <= 4096)) ||
  die "MAX_TOTAL_CLIP_MB must be 10-4096"
if [[ $TLS == 1 && $NGINX_SITE == 1 ]]; then
  [[ ${EMAIL:-} == *@* && $EMAIL != you@example.com ]] || die "set EMAIL"
  [[ $DOMAIN != jam.example.com ]] || die "set DOMAIN"
fi

APP_DIR=/opt/streamlivejam
WEB_DIR=/var/www/streamlivejam
ENV_FILE=/etc/streamlivejam.env
SNIPPET=/etc/nginx/snippets/streamlivejam.conf
SITE=/etc/nginx/sites-available/streamlivejam
export PATH="/usr/bin:$PATH"

step "Packages"
apt-get update -qq
apt-get install -y -qq curl ca-certificates nginx >/dev/null
if [[ $TLS == 1 && $NGINX_SITE == 1 ]]; then
  apt-get install -y -qq certbot python3-certbot-nginx >/dev/null
fi

node_ok() {
  [[ -x /usr/bin/node ]] && /usr/bin/node -e \
    'const [a, b] = process.versions.node.split(".").map(Number);
     process.exit(a > 20 || (a === 20 && b >= 12) ? 0 : 1)'
}
if ! node_ok; then
  step "Node 22 (NodeSource)"
  setup=$(mktemp)
  curl -fsSL https://deb.nodesource.com/setup_22.x -o "$setup"
  bash "$setup"
  rm -f "$setup"
  apt-get install -y -qq nodejs >/dev/null
fi
node_ok || die "need /usr/bin/node 20.12 or newer"

step "Build"
as_owner=()
if [[ -n ${SUDO_USER:-} && $SUDO_USER != root ]]; then
  as_owner=(runuser -u "$SUDO_USER" --)
fi
"${as_owner[@]}" npm ci --silent
"${as_owner[@]}" npm run build

step "Copy files"
install -d -m 755 "$APP_DIR/server" "$WEB_DIR" /etc/nginx/snippets
install -m 644 server/*.mjs server/package.json server/package-lock.json \
  "$APP_DIR/server/"
rm -f "$APP_DIR"/server/*.test.mjs
(cd "$APP_DIR/server" && npm ci --omit=dev --silent)
rm -rf "${WEB_DIR:?}"/*
cp -r dist/. "$WEB_DIR/"
chmod -R a+rX "$APP_DIR" "$WEB_DIR"

step "Relay service"
: >"$ENV_FILE"
for key in APP_NAME ROOM_PREFIX PAUSED_MESSAGE BASE_PATH PORT \
  MAX_CLIP_SECONDS MAX_CLIPS MAX_PEERS MAX_ROOMS MAX_TOTAL_CLIP_MB; do
  value="${!key:-}"
  [[ $value != *[\"\\\$\`]* ]] || die "$key has a forbidden character"
  printf '%s="%s"\n' "$key" "$value" >>"$ENV_FILE"
done
echo 'HOST="127.0.0.1"' >>"$ENV_FILE"

# Stored clips plus room for Node itself and uploads in flight.
memory_max_mb=$((MAX_TOTAL_CLIP_MB + 312))
cat >/etc/systemd/system/streamlivejam.service <<UNIT
[Unit]
Description=streamlivejam relay
After=network.target

[Service]
WorkingDirectory=$APP_DIR/server
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/node start.mjs
DynamicUser=yes
Restart=always
MemoryMax=${memory_max_mb}M

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --quiet streamlivejam
systemctl restart streamlivejam

step "nginx"
clip_mb=$((MAX_CLIP_SECONDS * 88200 * 12 / 10 / 1048576 + 3))
{
  if [[ -n $BASE_PATH ]]; then
    echo "location = $BASE_PATH { return 301 $BASE_PATH/; }"
  fi
  cat <<NGINX
location $BASE_PATH/ {
    alias $WEB_DIR/;
    index index.html;
}

location = $BASE_PATH/ws {
    proxy_pass http://127.0.0.1:$PORT;
    proxy_http_version 1.1;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host \$host;
    access_log off;
}

location $BASE_PATH/api/ {
    proxy_pass http://127.0.0.1:$PORT;
    proxy_set_header Host \$host;
    client_max_body_size ${clip_mb}m;
    access_log off; # clip URLs carry per-clip keys
}
NGINX
} >"$SNIPPET"

if [[ $NGINX_SITE == 1 ]]; then
  listen6=
  if [[ -f /proc/net/if_inet6 ]]; then listen6='listen [::]:80;'; fi
  cat >"$SITE" <<NGINX
server {
    listen 80;
    $listen6
    server_name $DOMAIN;
    include $SNIPPET;
}
NGINX
  ln -sf "$SITE" /etc/nginx/sites-enabled/streamlivejam
fi
nginx -t
systemctl enable --quiet nginx
systemctl reload-or-restart nginx

if [[ $TLS == 1 && $NGINX_SITE == 1 ]]; then
  step "Certificate"
  certbot --nginx -d "$DOMAIN" -m "$EMAIL" --agree-tos \
    --non-interactive --redirect --keep-until-expiring
fi

step "Done"
if [[ $NGINX_SITE == 1 ]]; then
  scheme=http
  [[ $TLS == 1 ]] && scheme=https
  echo "Open $scheme://$DOMAIN$BASE_PATH/"
else
  echo "Add this line to your existing server block, then reload nginx:"
  echo "    include $SNIPPET;"
fi
