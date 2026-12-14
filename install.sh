#!/usr/bin/env bash
# Orbit Finance — Ubuntu/Lightsail installer
# Run as the "ubuntu" user with sudo. Usage: bash install.sh [--force]
set -euo pipefail

APP_NAME="orbit-finance"
APP_SLUG="orbit-finance"
PORT="8091"
START_CMD="/usr/bin/env node --experimental-require-module server/index.js"
APT_PKGS="python3 python3-venv python3-pip nginx certbot python3-certbot-nginx sqlite3 openssl curl git cron logrotate ca-certificates gnupg"
PIP_PKGS=""

STEP="0"
trap 'echo "" >&2; echo "ERROR: installer failed at step ${STEP}" >&2' ERR

step() { STEP="$1"; echo ""; echo "=== [${STEP}/11] $2"; }

FORCE=0
for arg in "$@"; do
  [[ "$arg" == "--force" ]] && FORCE=1
done

if [[ "$(id -un)" != "ubuntu" ]]; then
  echo "WARNING: expected to run as the 'ubuntu' user (currently '$(id -un)')."
  read -r -p "Continue anyway? [y/N] " ROOT_OK
  [[ "${ROOT_OK:-}" =~ ^[Yy]$ ]] || exit 1
fi

if [[ "$EUID" -eq 0 ]]; then
  SUDO=""
else
  sudo -v
  SUDO="sudo"
fi

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

[[ -f package.json && -f server/index.js ]] || {
  echo "ERROR: run install.sh from the application directory." >&2
  exit 1
}

# ---------------------------------------------------------------- prompts
step 0 "Preflight: domain"

DOMAIN=""
while [[ -z "$DOMAIN" ]]; do
  read -r -p "Domain (e.g. app.example.com): " DOMAIN
  DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%/}"
  if ! [[ "$DOMAIN" =~ ^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$ ]]; then
    echo "Invalid domain. Try again."; DOMAIN=""
  fi
done

read -r -p "SSL / notification email: " EMAIL
[[ "$EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || { echo "Invalid email." >&2; exit 1; }

EXISTING_ENV=0
OLD_APP_SECRET=""; OLD_SESSION_SECRET=""; OLD_ADMIN_EMAIL=""; OLD_ADMIN_PASSWORD=""
if [[ -f .env ]]; then
  EXISTING_ENV=1
  OLD_APP_SECRET="$(sed -n 's/^APP_SECRET=//p' .env | head -n1)"
  OLD_SESSION_SECRET="$(sed -n 's/^SESSION_SECRET=//p' .env | head -n1)"
  OLD_ADMIN_EMAIL="$(sed -n 's/^ADMIN_EMAIL=//p' .env | head -n1)"
  OLD_ADMIN_PASSWORD="$(sed -n 's/^ADMIN_PASSWORD=//p' .env | head -n1)"
fi

read -r -p "Admin email${OLD_ADMIN_EMAIL:+ [$OLD_ADMIN_EMAIL]}: " ADMIN_EMAIL
ADMIN_EMAIL="${ADMIN_EMAIL:-$OLD_ADMIN_EMAIL}"
[[ "$ADMIN_EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || { echo "Invalid admin email." >&2; exit 1; }

read -r -s -p "Admin password${OLD_ADMIN_PASSWORD:+ [keep existing]}: " ADMIN_PASSWORD; echo
ADMIN_PASSWORD="${ADMIN_PASSWORD:-$OLD_ADMIN_PASSWORD}"
[[ ${#ADMIN_PASSWORD} -ge 8 ]] || { echo "Password must be at least 8 characters." >&2; exit 1; }
[[ "$ADMIN_PASSWORD" =~ ^[A-Za-z0-9_.@#!%^\&*+=,-]+$ ]] || {
  echo "Use only letters, digits and _ . @ # ! % ^ & * + = , - in the password." >&2; exit 1;
}

PUBLIC_IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
[[ -n "$PUBLIC_IP" ]] || PUBLIC_IP="$(curl -4 -fsS --max-time 8 https://ifconfig.me/ip 2>/dev/null || true)"
[[ -n "$PUBLIC_IP" ]] || { echo "Could not determine this box's public IP." >&2; exit 1; }

RESOLVED_IPS="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u || true)"
CF=0
if [[ -n "$RESOLVED_IPS" ]]; then
  if python3 - "$RESOLVED_IPS" <<'PY'
import ipaddress, sys
CF = [
 "173.245.48.0/20","103.21.244.0/22","103.22.200.0/22","103.31.4.0/22",
 "141.101.64.0/18","108.162.192.0/18","190.93.240.0/20","188.114.96.0/20",
 "197.234.240.0/22","198.41.128.0/17","162.158.0.0/15","104.16.0.0/13",
 "104.24.0.0/14","172.64.0.0/13","131.0.72.0/22","2400:cb00::/32",
 "2606:4700::/32","2803:f800::/32","2405:b500::/32","2405:8100::/32",
 "2a06:98c0::/29","2c0f:f248::/32",
]
nets = [ipaddress.ip_network(c) for c in CF]
for raw in sys.argv[1].split():
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        continue
    if any(ip in n for n in nets if n.version == ip.version):
        sys.exit(0)
sys.exit(1)
PY
  then CF=1; fi
fi

if [[ "$CF" -eq 1 && "$FORCE" -eq 0 ]]; then
  echo ""
  echo "RESOLVES TO A CLOUDFLARE EDGE IP — record is proxied."
  echo "Set it to DNS-only (grey cloud), wait for propagation, then re-run."
  echo "Use --force only if issuance should proceed anyway."
  exit 1
elif [[ "$CF" -eq 1 && "$FORCE" -eq 1 ]]; then
  echo "Cloudflare proxy detected — continuing because --force was passed."
elif [[ -z "$RESOLVED_IPS" ]]; then
  echo "WARNING: $DOMAIN does not resolve yet."
  read -r -p "Continue anyway? [y/N] " DNS_OK
  [[ "${DNS_OK:-}" =~ ^[Yy]$ ]] || exit 1
elif [[ "$RESOLVED_IPS" != *"$PUBLIC_IP"* ]]; then
  echo "WARNING: $DOMAIN resolves to:"; echo "$RESOLVED_IPS" | sed 's/^/  /'
  echo "This box's public IP is $PUBLIC_IP. Certbot may fail if they differ."
  read -r -p "Continue anyway? [y/N] " IP_OK
  [[ "${IP_OK:-}" =~ ^[Yy]$ ]] || exit 1
fi

if ss -ltn "sport = :${PORT}" 2>/dev/null | grep -q LISTEN; then
  echo "ERROR: port ${PORT} is already in use." >&2; exit 1
fi

APP_SECRET="${OLD_APP_SECRET:-$(openssl rand -hex 32)}"
SESSION_SECRET="${OLD_SESSION_SECRET:-$(openssl rand -hex 32)}"

echo ""
echo "  App:        $APP_NAME"
echo "  Domain:     https://$DOMAIN"
echo "  Bind:       127.0.0.1:$PORT"
echo "  Directory:  $APP_DIR"
echo "  Admin:      $ADMIN_EMAIL (password shown at the end)"
echo "  Database:   data/orbit.db"
read -r -p "Proceed with installation? [Y/n] " CONFIRM
[[ "${CONFIRM:-Y}" =~ ^[Yy]?$ ]] || exit 1

# ---------------------------------------------------------------- packages
step 1 "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
$SUDO apt-get update -y
$SUDO apt-get install -y $APT_PKGS

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]]; then
  if [[ -n "$SUDO" ]]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash -
  else
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  fi
  $SUDO apt-get install -y nodejs
fi
[[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]] || {
  echo "ERROR: Node.js 22 or newer is required." >&2; exit 1;
}

# ---------------------------------------------------------------- swap
step 2 "Configuring swap"
SWAP_FILE="/swapfile"
SWAP_SIZE="2G"
CURRENT_SWAP_KB="$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)"
if [[ "${CURRENT_SWAP_KB:-0}" -ge 524288 ]]; then
  echo "Swap already active (${CURRENT_SWAP_KB} KiB) — skipping."
elif [[ -f "$SWAP_FILE" ]]; then
  echo "Swap file already exists — enabling."
  $SUDO chmod 600 "$SWAP_FILE"
  $SUDO mkswap "$SWAP_FILE" >/dev/null 2>&1 || true
  $SUDO swapon "$SWAP_FILE" 2>/dev/null || true
else
  echo "No swap detected — creating ${SWAP_SIZE} swap file."
  if ! $SUDO fallocate -l "$SWAP_SIZE" "$SWAP_FILE" 2>/dev/null; then
    $SUDO dd if=/dev/zero of="$SWAP_FILE" bs=1M count=2048 status=none
  fi
  $SUDO chmod 600 "$SWAP_FILE"
  $SUDO mkswap "$SWAP_FILE" >/dev/null
  $SUDO swapon "$SWAP_FILE"
fi
if [[ -f "$SWAP_FILE" ]] && ! grep -qs "^${SWAP_FILE} " /etc/fstab; then
  echo "${SWAP_FILE} none swap sw 0 0" | $SUDO tee -a /etc/fstab >/dev/null
fi
# Prefer RAM; spill to swap only under pressure.
echo 'vm.swappiness=10' | $SUDO tee /etc/sysctl.d/99-orbit-swap.conf >/dev/null
$SUDO sysctl -p /etc/sysctl.d/99-orbit-swap.conf >/dev/null

# ---------------------------------------------------------------- directories / deps
step 3 "Preparing app, venv and directories"
mkdir -p data logs static data/uploads/kyc
$SUDO chown -R ubuntu:ubuntu data logs static "$APP_DIR/package.json" "$APP_DIR/package-lock.json" 2>/dev/null || true
chmod 750 data logs
chmod 750 data/uploads data/uploads/kyc

$SUDO chown -R ubuntu:ubuntu node_modules .venv 2>/dev/null || true
if [[ ! -d .venv ]]; then python3 -m venv .venv; fi
.venv/bin/pip install --upgrade pip >/dev/null
if [[ -n "$PIP_PKGS" ]]; then .venv/bin/pip install $PIP_PKGS; fi

NODE_OPTIONS=--max-old-space-size=768 npm ci --omit=dev --no-audit --no-fund
$SUDO chown -R ubuntu:ubuntu node_modules .venv

# ---------------------------------------------------------------- .env
step 4 "Writing environment file"
umask 077
cat > .env <<EOF
APP_ORIGIN=https://${DOMAIN}
PORT=${PORT}
HOST=127.0.0.1
APP_SECRET=${APP_SECRET}
SESSION_SECRET=${SESSION_SECRET}
DB_PATH=./data/orbit.db
ADMIN_EMAIL=${ADMIN_EMAIL}
ADMIN_PASSWORD=${ADMIN_PASSWORD}
ADMIN_NAME=Administrator
NODE_ENV=production
TRUST_PROXY=1
EOF
chmod 600 .env
$SUDO chown ubuntu:ubuntu .env
umask 022

# ---------------------------------------------------------------- nginx bootstrap
step 5 "Bootstrapping nginx (HTTP)"
$SUDO mkdir -p /var/www/certbot
$SUDO chown -R www-data:www-data /var/www/certbot

SITE="/etc/nginx/sites-available/${APP_SLUG}"
$SUDO tee "$SITE" >/dev/null <<EOF
server {
    listen 80;
    server_name ${DOMAIN};

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
$SUDO ln -sfn "$SITE" "/etc/nginx/sites-enabled/${APP_SLUG}"
$SUDO systemctl enable --now nginx
$SUDO nginx -t
$SUDO systemctl reload nginx

# ---------------------------------------------------------------- certificate
step 6 "Issuing TLS certificate"
CERT_DIR="/etc/letsencrypt/live/${DOMAIN}"
if [[ -f "${CERT_DIR}/fullchain.pem" ]]; then
  echo "Existing certificate found — skipping issuance."
else
  if ! $SUDO certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect --keep-until-expiring; then
    echo "" >&2
    echo "ERROR: certbot failed. Log: /var/log/letsencrypt/letsencrypt.log" >&2
    exit 1
  fi
  [[ -f "${CERT_DIR}/fullchain.pem" ]] || {
    echo "ERROR: certificate was not created. Log: /var/log/letsencrypt/letsencrypt.log" >&2
    exit 1
  }
fi

# ---------------------------------------------------------------- final nginx
step 7 "Writing final HTTPS site"
$SUDO tee "$SITE" >/dev/null <<EOF
server {
    listen 80;
    server_name ${DOMAIN};

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server {
    listen 443 ssl http2;
    server_name ${DOMAIN};

    ssl_certificate     ${CERT_DIR}/fullchain.pem;
    ssl_certificate_key ${CERT_DIR}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;

    client_max_body_size 40m;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options nosniff always;

    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
EOF
$SUDO nginx -t
$SUDO systemctl reload nginx

# ---------------------------------------------------------------- systemd
step 8 "Installing systemd service"
UNIT="/etc/systemd/system/${APP_SLUG}.service"
touch logs/app.log logs/error.log
$SUDO chown -R ubuntu:ubuntu logs
$SUDO tee "$UNIT" >/dev/null <<EOF
[Unit]
Description=${APP_NAME}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
Group=ubuntu
WorkingDirectory=${APP_DIR}
EnvironmentFile=${APP_DIR}/.env
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=640
ExecStart=${START_CMD}
Restart=always
RestartSec=3
TimeoutStopSec=30
KillSignal=SIGTERM
UMask=0027
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=full
ProtectHome=false
ReadWritePaths=${APP_DIR}/data ${APP_DIR}/logs ${APP_DIR}/static ${APP_DIR}/data/uploads
StandardOutput=append:${APP_DIR}/logs/app.log
StandardError=append:${APP_DIR}/logs/error.log

[Install]
WantedBy=multi-user.target
EOF

$SUDO systemctl daemon-reload
$SUDO systemctl enable "$APP_SLUG" >/dev/null
$SUDO systemctl restart "$APP_SLUG"

HEALTHY=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then HEALTHY=1; break; fi
  sleep 1
done
if [[ "$HEALTHY" -ne 1 ]] || ! systemctl is-active --quiet "$APP_SLUG"; then
  echo "ERROR: service did not become healthy. Last log lines:" >&2
  tail -n 25 logs/error.log logs/app.log >&2 || true
  exit 1
fi

# ---------------------------------------------------------------- renewal + rotation
step 9 "Installing renewal cron and log rotation"
echo 'SHELL=/bin/bash' | $SUDO tee "/etc/cron.d/${APP_SLUG}-certbot" >/dev/null
echo '17 3 * * * root certbot renew --quiet --deploy-hook "systemctl reload nginx"' | $SUDO tee -a "/etc/cron.d/${APP_SLUG}-certbot" >/dev/null
$SUDO chmod 644 "/etc/cron.d/${APP_SLUG}-certbot"

$SUDO tee "/etc/logrotate.d/${APP_SLUG}" >/dev/null <<EOF
${APP_DIR}/logs/*.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
EOF

# ---------------------------------------------------------------- helpers
step 10 "Writing helper scripts"
cat > status.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
systemctl is-active --quiet orbit-finance && echo "service: active" || echo "service: inactive"
curl -fsS --max-time 3 "http://127.0.0.1:8091/api/health" && echo || echo "health: unreachable"
systemctl status --no-pager orbit-finance || true
EOF

cat > restart.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
sudo systemctl restart orbit-finance
sudo systemctl status --no-pager --lines=10 orbit-finance
EOF

cat > logs.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
touch logs/app.log logs/error.log
tail -n 100 -f logs/app.log logs/error.log
EOF

cat > update.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ -d .git ]]; then git pull --ff-only; fi
NODE_OPTIONS=--max-old-space-size=768 npm ci --omit=dev --no-audit --no-fund
sudo systemctl restart orbit-finance
sleep 2
curl -fsS "http://127.0.0.1:8091/api/health" && echo
EOF

cat > reset.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
STAMP="$(date +%Y%m%d-%H%M%S)"
if [[ -f data/orbit.db ]]; then
  cp -p data/orbit.db "data/orbit.db.bak-${STAMP}"
  echo "Backup: data/orbit.db.bak-${STAMP}"
fi
sudo systemctl stop orbit-finance
rm -f data/orbit.db
rm -rf data/orbit.db.lock
sudo systemctl start orbit-finance
sleep 3
curl -fsS "http://127.0.0.1:8091/api/health" && echo
echo "Database reset. Admin credentials come from .env."
EOF

chmod +x status.sh restart.sh logs.sh update.sh reset.sh
$SUDO chown ubuntu:ubuntu status.sh restart.sh logs.sh update.sh reset.sh

# ---------------------------------------------------------------- banner
step 11 "Done"
cat <<EOF

============================================================
 ${APP_NAME} is installed.
 URL:    https://${DOMAIN}
 Admin:  ${ADMIN_EMAIL}
 Pass:   ${ADMIN_PASSWORD}
 Bind:   127.0.0.1:${PORT} (nginx terminates TLS)
 DB:     ${APP_DIR}/data/orbit.db
 Logs:   ${APP_DIR}/logs/
============================================================

 NEXT — only after the certificate is issued:
   1. In Cloudflare, set the DNS record to PROXIED (orange cloud).
   2. SSL/TLS mode: Full (strict).
   3. Enable "Always Use HTTPS".
   4. Allow ports 80 and 443 in the Lightsail networking tab.

 Health:  ./status.sh
 Restart: ./restart.sh
 Logs:    ./logs.sh
 Update:  ./update.sh
 Reset:   ./reset.sh

 NOTE: re-running this installer keeps existing secrets. On an
 existing database the admin password in .env does not overwrite
 the stored hash; use reset.sh for a clean admin.

EOF
