#!/usr/bin/env bash
# Orbit Finance — Ubuntu/Lightsail installer
# Elevates itself with passwordless sudo; never prompts for an account password.
# Usage: bash install.sh [--force] [--yes] [--ask-password] [--non-interactive]
# Env for --non-interactive: DOMAIN LE_EMAIL ADMIN_EMAIL ADMIN_PASSWORD
set -Eeuo pipefail

APP_NAME="orbit-finance"
APP_SLUG="orbit-finance"
PORT="8091"
START_CMD="/usr/bin/env node --experimental-require-module server/index.js"
APT_PKGS="python3 python3-venv python3-pip nginx certbot python3-certbot-nginx sqlite3 openssl curl git cron logrotate ca-certificates gnupg"

STEP="0"
TOTAL=12
trap 'rc=$?; echo "" >&2; echo "ERROR: installer failed at step ${STEP} (exit ${rc})" >&2' ERR
step() { STEP="$1"; echo ""; echo "=== [${STEP}/${TOTAL}] $2"; }
die() { echo "ERROR: $*" >&2; exit 1; }

usage() {
  cat <<'EOS'
Usage: bash install.sh [options]

  --force            proceed even if the domain is behind the Cloudflare proxy
  --yes, -y          skip the final confirmation
  --ask-password     allow one sudo password prompt (only if NOPASSWD is absent)
  --non-interactive  take all answers from env: DOMAIN LE_EMAIL ADMIN_EMAIL ADMIN_PASSWORD
  --help, -h         this text
EOS
}

FORCE=0; ASSUME_YES=0; ASK_PASSWORD=0; NONINTERACTIVE=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --ask-password) ASK_PASSWORD=1 ;;
    --non-interactive) NONINTERACTIVE=1 ;;
    --help|-h) usage; exit 0 ;;
    *) die "unknown option: $arg (see --help)" ;;
  esac
done

# ---------------------------------------------------------------- elevation
ORIG_USER="$(id -un)"
if [[ "$EUID" -ne 0 ]]; then
  SELF="$(readlink -f "$0")"
  if sudo -n true 2>/dev/null; then
    exec sudo -n env ORBIT_RUN_USER="$ORIG_USER" bash "$SELF" "$@"
  elif [[ "$ASK_PASSWORD" -eq 1 ]]; then
    echo "Passwordless sudo unavailable — authenticating once."
    sudo -v
    exec sudo -n env ORBIT_RUN_USER="$ORIG_USER" bash "$SELF" "$@"
  else
    cat >&2 <<EOS
ERROR: passwordless sudo is not available for '${ORIG_USER}'.

Fix it once (needs sudo), then re-run:
  echo '${ORIG_USER} ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/99-${ORIG_USER}-nopasswd
  sudo chmod 440 /etc/sudoers.d/99-${ORIG_USER}-nopasswd

Or re-run with --ask-password to be prompted a single time.
EOS
    exit 1
  fi
fi

RUN_USER="${ORBIT_RUN_USER:-${SUDO_USER:-ubuntu}}"
id -u "$RUN_USER" >/dev/null 2>&1 || RUN_USER="root"
RUN_GROUP="$(id -gn "$RUN_USER")"

APP_DIR="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
cd "$APP_DIR"

[[ -f package.json && -f server/index.js ]] || die "run install.sh from the application directory."

# ---------------------------------------------------------------- prompts
prompt() { # prompt <label> <default>
  local label="$1" def="${2:-}" ans=""
  if [[ -n "$def" ]]; then
    read -r -p "${label} [${def}]: " ans || ans=""
  else
    read -r -p "${label}: " ans || ans=""
  fi
  printf '%s\n' "${ans:-$def}"
}

step 0 "Preflight: domain"

DOMAIN="${DOMAIN:-}"
if [[ "$NONINTERACTIVE" -eq 1 && -z "$DOMAIN" ]]; then die "DOMAIN is required with --non-interactive."; fi
while :; do
  DOMAIN="$(prompt 'Domain (e.g. app.example.com)' "$DOMAIN")"
  DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%/}"
  [[ "$DOMAIN" =~ ^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$ ]] && break
  echo "Invalid domain." >&2
  [[ "$NONINTERACTIVE" -eq 1 ]] && exit 1
done

LE_EMAIL="${LE_EMAIL:-}"
while :; do
  LE_EMAIL="$(prompt 'SSL / notification email' "$LE_EMAIL")"
  [[ "$LE_EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] && break
  echo "Invalid email." >&2
  [[ "$NONINTERACTIVE" -eq 1 ]] && exit 1
done

EXISTING_ENV=0
OLD_APP_SECRET=""; OLD_SESSION_SECRET=""; OLD_ADMIN_EMAIL=""; OLD_ADMIN_PASSWORD=""
if [[ -f .env ]]; then
  EXISTING_ENV=1
  OLD_APP_SECRET="$(sed -n 's/^APP_SECRET=//p' .env | head -n1)"
  OLD_SESSION_SECRET="$(sed -n 's/^SESSION_SECRET=//p' .env | head -n1)"
  OLD_ADMIN_EMAIL="$(sed -n 's/^ADMIN_EMAIL=//p' .env | head -n1)"
  OLD_ADMIN_PASSWORD="$(sed -n 's/^ADMIN_PASSWORD=//p' .env | head -n1)"
fi

ADMIN_EMAIL="${ADMIN_EMAIL:-$OLD_ADMIN_EMAIL}"
while :; do
  ADMIN_EMAIL="$(prompt 'Admin email' "$ADMIN_EMAIL")"
  [[ "$ADMIN_EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] && break
  echo "Invalid admin email." >&2
  [[ "$NONINTERACTIVE" -eq 1 ]] && exit 1
done

ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
if [[ "$NONINTERACTIVE" -eq 0 ]]; then
  read -r -s -p "Admin password${OLD_ADMIN_PASSWORD:+ [keep existing]}: " ADMIN_PASSWORD || true
  echo
fi
ADMIN_PASSWORD="${ADMIN_PASSWORD:-$OLD_ADMIN_PASSWORD}"
[[ ${#ADMIN_PASSWORD} -ge 8 ]] || die "password must be at least 8 characters."
[[ "$ADMIN_PASSWORD" =~ ^[A-Za-z0-9_.@#!%^\&*+=,:/~?-]+$ ]] || \
  die "use only letters, digits and _ . @ # ! % ^ & * + = , : / ~ ? - in the password."

APP_SECRET="${OLD_APP_SECRET:-$(openssl rand -hex 32)}"
SESSION_SECRET="${OLD_SESSION_SECRET:-$(openssl rand -hex 32)}"

# ---------------------------------------------------------------- network checks
step 1 "Preflight: DNS and port"

ip2int() {
  local a b c d
  IFS=. read -r a b c d <<<"$1" || return 1
  [[ "$a$b$c$d" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$(( (10#$a << 24) | (10#$b << 16) | (10#$c << 8) | 10#$d ))"
}

is_cloudflare() {
  local ip="$1" r base len mask n
  local -a ranges=(
    173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22
    141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20
    197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13
    104.24.0.0/14 172.64.0.0/13 131.0.72.0/22
  )
  n="$(ip2int "$ip")" || return 1
  for r in "${ranges[@]}"; do
    base="${r%/*}"; len="${r#*/}"
    base="$(ip2int "$base")" || continue
    mask=$(( (0xFFFFFFFF << (32 - len)) & 0xFFFFFFFF ))
    (( (n & mask) == (base & mask) )) && return 0
  done
  return 1
}

PUBLIC_IP="$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
[[ -n "$PUBLIC_IP" ]] || PUBLIC_IP="$(curl -4 -fsS --max-time 8 https://ifconfig.me/ip 2>/dev/null || true)"
[[ -n "$PUBLIC_IP" ]] || die "could not determine this box's public IP."

RESOLVED_IPS="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u || true)"
CF=0
for ip in $RESOLVED_IPS; do is_cloudflare "$ip" && { CF=1; break; }; done

if [[ "$CF" -eq 1 && "$FORCE" -eq 0 ]]; then
  echo ""
  echo "RESOLVES TO A CLOUDFLARE EDGE IP — record is proxied."
  echo "Set it to DNS-only (grey cloud), wait for propagation, then re-run."
  echo "Use --force only if issuance should proceed anyway."
  exit 1
elif [[ "$CF" -eq 1 ]]; then
  echo "Cloudflare proxy detected — continuing because --force was passed."
elif [[ -z "$RESOLVED_IPS" ]]; then
  echo "WARNING: $DOMAIN does not resolve yet."
  if [[ "$ASSUME_YES" -eq 0 ]]; then
    read -r -p "Continue anyway? [y/N] " DNS_OK
    [[ "${DNS_OK:-}" =~ ^[Yy]$ ]] || exit 1
  fi
elif [[ "$RESOLVED_IPS" != *"$PUBLIC_IP"* ]]; then
  echo "WARNING: $DOMAIN resolves to:"; echo "$RESOLVED_IPS" | sed 's/^/  /'
  echo "This box's public IP is $PUBLIC_IP. Certbot may fail if they differ."
  if [[ "$ASSUME_YES" -eq 0 ]]; then
    read -r -p "Continue anyway? [y/N] " IP_OK
    [[ "${IP_OK:-}" =~ ^[Yy]$ ]] || exit 1
  fi
fi

systemctl stop "$APP_SLUG" 2>/dev/null || true
if ss -ltn "sport = :${PORT}" 2>/dev/null | grep -q LISTEN; then
  die "port ${PORT} is already in use by another process."
fi

echo ""
echo "  App:        $APP_NAME"
echo "  Domain:     https://$DOMAIN"
echo "  Bind:       127.0.0.1:$PORT"
echo "  Directory:  $APP_DIR"
echo "  Owner:      $RUN_USER:$RUN_GROUP"
echo "  Admin:      $ADMIN_EMAIL (password shown at the end)"
echo "  Database:   data/orbit.db"
if [[ "$ASSUME_YES" -eq 0 ]]; then
  read -r -p "Proceed with installation? [Y/n] " CONFIRM
  [[ "${CONFIRM:-Y}" =~ ^[Yy]?$ ]] || exit 1
fi

# ---------------------------------------------------------------- packages
step 2 "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y $APT_PKGS

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
[[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]] || die "Node.js 22 or newer is required."

# ---------------------------------------------------------------- swap
step 3 "Configuring swap"
SWAP_FILE="/swapfile"
SWAP_SIZE="2G"
CURRENT_SWAP_KB="$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)"
if [[ "${CURRENT_SWAP_KB:-0}" -ge 524288 ]]; then
  echo "Swap already active (${CURRENT_SWAP_KB} KiB) — skipping."
elif [[ -f "$SWAP_FILE" ]]; then
  echo "Swap file already exists — enabling."
  chmod 600 "$SWAP_FILE"
  mkswap "$SWAP_FILE" >/dev/null 2>&1 || true
  swapon "$SWAP_FILE" 2>/dev/null || true
else
  echo "No swap detected — creating ${SWAP_SIZE} swap file."
  if ! fallocate -l "$SWAP_SIZE" "$SWAP_FILE" 2>/dev/null; then
    dd if=/dev/zero of="$SWAP_FILE" bs=1M count=2048 status=none
  fi
  chmod 600 "$SWAP_FILE"
  mkswap "$SWAP_FILE" >/dev/null
  swapon "$SWAP_FILE"
fi
if [[ -f "$SWAP_FILE" ]] && ! grep -qs "^${SWAP_FILE} " /etc/fstab; then
  echo "${SWAP_FILE} none swap sw 0 0" >> /etc/fstab
fi
echo 'vm.swappiness=10' > /etc/sysctl.d/99-orbit-swap.conf
sysctl -p /etc/sysctl.d/99-orbit-swap.conf >/dev/null

# ---------------------------------------------------------------- directories / deps
step 4 "Preparing app, venv and directories"
install -d -o "$RUN_USER" -g "$RUN_GROUP" -m 750 data logs static
chown -R "$RUN_USER":"$RUN_GROUP" "$APP_DIR"
chmod 750 data logs

if [[ ! -d .venv ]]; then python3 -m venv .venv; fi
.venv/bin/pip install --upgrade pip >/dev/null

NODE_OPTIONS=--max-old-space-size=768 npm ci --omit=dev --no-audit --no-fund
chown -R "$RUN_USER":"$RUN_GROUP" node_modules .venv

# ---------------------------------------------------------------- .env
step 5 "Writing environment file"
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
chown "$RUN_USER":"$RUN_GROUP" .env
umask 022

# ---------------------------------------------------------------- nginx bootstrap
step 6 "Bootstrapping nginx (HTTP)"
mkdir -p /var/www/certbot
chown -R www-data:www-data /var/www/certbot

SITE="/etc/nginx/sites-available/${APP_SLUG}"
cat > "$SITE" <<EOF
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
ln -sfn "$SITE" "/etc/nginx/sites-enabled/${APP_SLUG}"
systemctl enable --now nginx
nginx -t
systemctl reload nginx

# ---------------------------------------------------------------- certificate
step 7 "Issuing TLS certificate"
CERT_DIR="/etc/letsencrypt/live/${DOMAIN}"
if [[ -f "${CERT_DIR}/fullchain.pem" ]]; then
  echo "Existing certificate found — skipping issuance."
else
  if ! certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$LE_EMAIL" --redirect --keep-until-expiring; then
    echo "ERROR: certbot failed. Log: /var/log/letsencrypt/letsencrypt.log" >&2
    exit 1
  fi
  [[ -f "${CERT_DIR}/fullchain.pem" ]] || die "certificate was not created. Log: /var/log/letsencrypt/letsencrypt.log"
fi

# ---------------------------------------------------------------- final nginx
step 8 "Writing final HTTPS site"
cat > "$SITE" <<EOF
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

    client_max_body_size 25m;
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
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }
}
EOF
nginx -t
systemctl reload nginx

# ---------------------------------------------------------------- systemd
step 9 "Installing systemd service"
UNIT="/etc/systemd/system/${APP_SLUG}.service"
touch logs/app.log logs/error.log
chown -R "$RUN_USER":"$RUN_GROUP" logs
cat > "$UNIT" <<EOF
[Unit]
Description=${APP_NAME}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_GROUP}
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
ReadWritePaths=${APP_DIR}/data ${APP_DIR}/logs ${APP_DIR}/static
StandardOutput=append:${APP_DIR}/logs/app.log
StandardError=append:${APP_DIR}/logs/error.log

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$APP_SLUG" >/dev/null
systemctl restart "$APP_SLUG"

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
step 10 "Installing renewal cron and log rotation"
printf 'SHELL=/bin/bash\n' > "/etc/cron.d/${APP_SLUG}-certbot"
printf '17 3 * * * root certbot renew --quiet --deploy-hook "systemctl reload nginx"\n' >> "/etc/cron.d/${APP_SLUG}-certbot"
chmod 644 "/etc/cron.d/${APP_SLUG}-certbot"

cat > "/etc/logrotate.d/${APP_SLUG}" <<EOF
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
step 11 "Writing helper scripts"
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
sudo -n systemctl restart orbit-finance
sudo -n systemctl status --no-pager --lines=10 orbit-finance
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
sudo -n systemctl restart orbit-finance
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
sudo -n systemctl stop orbit-finance
rm -f data/orbit.db
rm -rf data/orbit.db.lock
sudo -n systemctl start orbit-finance
sleep 3
curl -fsS "http://127.0.0.1:8091/api/health" && echo
echo "Database reset. Admin credentials come from .env."
EOF

chmod +x status.sh restart.sh logs.sh update.sh reset.sh
chown "$RUN_USER":"$RUN_GROUP" status.sh restart.sh logs.sh update.sh reset.sh

# ---------------------------------------------------------------- banner
step 12 "Done"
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
