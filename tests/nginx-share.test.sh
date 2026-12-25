#!/usr/bin/env bash
# Ola 3 · O1: what nginx does with a shared link, measured on a real nginx running the Web configurations (deploy/web) on
# loopback ports. Only the machine-bound values change (ports, certificate, document root, log file, Cloud upstream).
# CI requires nginx; on a machine without it the test says so and skips.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if ! command -v nginx >/dev/null 2>&1; then
  [ -n "${CI:-}" ] && { echo 'FAIL nginx-share: nginx is not installed' >&2; exit 1; }
  echo 'SKIP nginx-share: nginx is not installed'; exit 0
fi

scratch="$(mktemp -d /tmp/beatgaler-nginx-share.XXXXXXXX)"
chmod 755 "$scratch"  # Started as root, nginx serves files as an unprivileged worker.
stop_nginx() { [ -f "$scratch/nginx.pid" ] && nginx -p "$scratch" -c "$scratch/nginx.conf" -s stop 2>/dev/null || true; sleep 0.3; }
cleanup() {
  stop_nginx
  case "$(realpath -m -- "$scratch")" in
    /tmp/beatgaler-nginx-share.*) rm -rf -- "$scratch" ;;
    *) echo 'Refusing unexpected test cleanup path.' >&2; exit 1 ;;
  esac
}
trap cleanup EXIT

port=$((20000 + RANDOM % 20000)); https_port=$port; http_port=$((port + 1)); api_port=$((port + 2))
token='AbCdEfGhIjKlMnOpQrStUv'
pad="$(head -c 3000 /dev/zero | tr '\0' 'a')"
fail() { echo "FAIL nginx-share: $*" >&2; tail -n 5 "$scratch/logs/error.log" >&2 2>/dev/null || true; exit 1; }

mkdir -p "$scratch/root/assets" "$scratch/logs" "$scratch/tmp"
echo '<!doctype html><title>share page</title>' > "$scratch/root/share.html"
echo '<!doctype html><title>app page</title>' > "$scratch/root/index.html"
for file in app.js app.css data.json mod.wasm; do printf '%s' "$pad" > "$scratch/root/assets/$file"; done
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=beatgaler.com -days 1 \
  -keyout "$scratch/key.pem" -out "$scratch/cert.pem" >/dev/null 2>&1

start_nginx() {
  sed -e "s#listen 443 ssl http2;#listen 127.0.0.1:$https_port ssl http2;#" -e "s#listen 80;#listen 127.0.0.1:$http_port;#" -e '/listen \[::\]/d' \
      -e "s#/etc/letsencrypt/live/beatgaler.com/fullchain.pem#$scratch/cert.pem#" -e "s#/etc/letsencrypt/live/beatgaler.com/privkey.pem#$scratch/key.pem#" \
      -e "s#/var/www/beatgaler-web/current#$scratch/root#" -e "s#/var/log/nginx/access.log#$scratch/logs/access.log#" \
      -e "s#127.0.0.1:4000#127.0.0.1:$api_port#g" "$1" > "$scratch/site.conf"
  cat > "$scratch/nginx.conf" <<EOF
pid $scratch/nginx.pid;
error_log $scratch/logs/error.log;
events {}
http {
  include /etc/nginx/mime.types;
  access_log $scratch/logs/default.log;
  client_body_temp_path $scratch/tmp/body; proxy_temp_path $scratch/tmp/proxy; fastcgi_temp_path $scratch/tmp/fastcgi;
  uwsgi_temp_path $scratch/tmp/uwsgi; scgi_temp_path $scratch/tmp/scgi;
  # Stand-in for the Cloud: a JSON answer big enough to be compressed if the API location allowed it.
  server { listen 127.0.0.1:$api_port; default_type application/json; location / { return 200 '{"pad":"$pad"}'; } }
  include $scratch/site.conf;
}
EOF
  nginx -t -q -p "$scratch" -c "$scratch/nginx.conf" || fail "$1 does not load"
  : > "$scratch/logs/access.log"
  nginx -p "$scratch" -c "$scratch/nginx.conf"
  sleep 0.3
}
# Headers (lowercase) and body of one request.
get() { curl -sk --resolve "beatgaler.com:$https_port:127.0.0.1" --resolve "beatgaler.com:$http_port:127.0.0.1" -D - "$@"; }
has() { grep -qi "^$2" <<<"$1" || fail "$3 lacks «$2»"; }

check_share_page() {
  local scheme="$1" port="$2" path response
  for path in "/p/$token" "/l/$token" "/o/$token"; do
    response="$(get -H "Referer: https://beatgaler.com/l/$token" "$scheme://beatgaler.com:$port$path?utm=1")"
    has "$response" 'HTTP/[0-9.]* 200' "$path"
    grep -q 'share page' <<<"$response" || fail "$path does not serve share.html"
    has "$response" 'x-robots-tag: noindex, nofollow' "$path"
    has "$response" 'referrer-policy: no-referrer' "$path"
    has "$response" 'cache-control: no-cache' "$path"
    has "$response" 'x-content-type-options: nosniff' "$path"
  done
}
check_log_masked() {
  grep -q '"GET /p/- ' "$scratch/logs/access.log" || fail "$1: the access log has no masked /p/ line"
  ! grep -q "$token" "$scratch/logs/access.log" || fail "$1: the token reached the access log"
}

# Production: HTTPS server of beatgaler.com.
start_nginx "$repo_root/deploy/web/beatgaler.com.conf"
check_share_page https "$https_port"
# A location with its own add_header inherits none from the server: the server's frame guard must be repeated.
has "$(get "https://beatgaler.com:$https_port/p/$token")" 'x-frame-options: SAMEORIGIN' '/p/'
# The app pages end in location = /index.html and the static files in /assets/: both have their own add_header, so they repeat
# the server's security headers (nginx does not merge them).
for path in /gallery /index.html /assets/app.js /share.html; do
  response="$(get "https://beatgaler.com:$https_port$path")"
  has "$response" 'x-content-type-options: nosniff' "$path"
  has "$response" 'x-frame-options: SAMEORIGIN' "$path"
  has "$response" 'referrer-policy: ' "$path"
done
grep -q 'app page' <<<"$(get "https://beatgaler.com:$https_port/gallery")" || fail '/gallery does not serve the app'
# Ola 8: an invite link opens the app with the app page's headers, also for a @ with a dot.
for path in /i/goat_host /i/goat.beats; do
  response="$(get "https://beatgaler.com:$https_port$path")"
  has "$response" 'HTTP/[0-9.]* 200' "$path"
  grep -q 'app page' <<<"$response" || fail "$path does not serve the app"
  has "$response" 'x-frame-options: SAMEORIGIN' "$path"
  has "$response" 'cache-control: no-cache' "$path"
done
has "$(get "https://beatgaler.com:$https_port/gallery")" 'referrer-policy: strict-origin-when-cross-origin' '/gallery'
for file in app.js app.css data.json mod.wasm; do
  has "$(get -o /dev/null -H 'Accept-Encoding: gzip' "https://beatgaler.com:$https_port/assets/$file")" 'content-encoding: gzip' "/assets/$file"
done
has "$(get -o /dev/null "https://beatgaler.com:$https_port/assets/mod.wasm")" 'content-type: application/wasm' '/assets/mod.wasm'
api="$(get -o /dev/null -H 'Accept-Encoding: gzip' "https://beatgaler.com:$https_port/beatgaler-api/x")"
has "$api" 'HTTP/[0-9.]* 200' '/beatgaler-api/'
! grep -qi '^content-encoding' <<<"$api" || fail 'the API answer is compressed (BREACH)'
has "$(get -o /dev/null "http://beatgaler.com:$http_port/p/$token")" 'HTTP/[0-9.]* 301' 'HTTP /p/'
check_log_masked beatgaler.com.conf
stop_nginx

# Bootstrap (plain HTTP while the certificate is issued): the same page and the same masked log.
start_nginx "$repo_root/deploy/web/beatgaler.com.bootstrap.conf"
check_share_page http "$http_port"
check_log_masked beatgaler.com.bootstrap.conf

echo 'PASS nginx-share: /p/, /l/ and /o/ serve share.html with noindex and no-referrer, gzip for static text only, token masked in the log'
