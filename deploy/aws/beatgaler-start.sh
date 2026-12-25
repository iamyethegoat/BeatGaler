#!/bin/bash
# BeatGaler Cloud / catalog worker — arranque de PRODUCCIÓN versionado (instalado en /usr/local/bin/beatgaler-start).
# Uso (systemd ExecStart): beatgaler-start cloud | beatgaler-start worker
# Operador, con el Cloud parado (si no, se niega) y el usuario del servicio (docs/operations/DEPLOY-AWS.md):
#   sudo -u ec2-user /usr/local/bin/beatgaler-start close-sessions [--execute]
# Sin --execute solo cuenta. Usa el mismo entorno que el Cloud y no muestra ningún valor.
#   sudo -u ec2-user /usr/local/bin/beatgaler-start drawers <comando> [opciones] [--apply --confirm <destino>]
# CLI de cajones y bots (cloud-server/operator/drawers-cli.js) con el pool, MANAGER y MASTER del Cloud; la URL de PostgreSQL le llega
# por nombre de variable (nunca en la línea de órdenes). Simulación sin --apply. Con el Cloud en marcha: el cerrojo MASTER los turna.
#   sudo -u ec2-user /usr/local/bin/beatgaler-start native <comando> [opciones]   (CLI nativa, p. ej. allow-bots; igual de explícita)
#   sudo -u ec2-user /usr/local/bin/beatgaler-start move [--user <id>] [--apply --confirm <destino>]
# T1 exige que tanto Cloud como el worker estén parados.
# NO contiene secretos: los lee de archivos del host (root/ec2-user, 0600/0640) y de AWS Secrets Manager.
#   /etc/beatgaler-direct.env       Telegram API (app de producción) + token MANAGER + flags Direct legacy
#   /etc/beatgaler-production.env   entorno de producción (rutas runtime, billing, alertas, SES, registro)
#   /etc/beatgaler-oauth.env        X_CLIENT_ID / X_CLIENT_SECRET / BEATGALER_MASTER_SESSION_FILE
#   $CREDENTIALS_DIRECTORY/catalog-runtime-db.env   credencial del rol SQL del catálogo (systemd LoadCredential)
# El código se ejecuta SIEMPRE desde la release activa (symlink) y el estado vive en BEATGALER_STATE_DIR.
ROLE="${1:-cloud}"
# El cierre de sesiones exige el Cloud parado: su memoria y su archivo de estado desharían el cierre. Solo sigue con
# el servicio inactivo o fallido; cualquier otro estado (activo, arrancando, recargando, desconocido) lo detiene.
require_stopped() {
  local service="$1" state
  command -v systemctl >/dev/null 2>&1 || { echo "STOP: systemctl not found; cannot check that $service is stopped" >&2; exit 2; }
  state="$(systemctl is-active "$service" 2>/dev/null || true)"
  case "$state" in
    inactive|failed) ;;
    *) echo "STOP: $service is not stopped (state: ${state:-unknown}); run 'systemctl stop $service' first" >&2; exit 2 ;;
  esac
}
if [ "$ROLE" = close-sessions ] || [ "$ROLE" = move ]; then
  require_stopped beatgaler-cloud
fi
if [ "$ROLE" = move ]; then
  require_stopped beatgaler-catalog-worker
fi
RELEASES=/home/ec2-user/BeatGaler-releases
RELEASE="$(readlink -f "$RELEASES/current")"
[ -d "$RELEASE/cloud-server" ] || { echo "STOP: no active release at $RELEASES/current" >&2; exit 2; }

# Los archivos de entorno se cargan antes de `set -u` (pueden referenciar variables opcionales).
set -a
source /etc/beatgaler-direct.env
source /etc/beatgaler-production.env
source /etc/beatgaler-oauth.env
set +a
set -euo pipefail

# A1: la API llega a través de nginx, un salto; así cada cliente tiene su propia IP en los límites. Un valor explícito
# de los archivos de entorno se respeta. El valor por defecto del código sigue siendo 0.
export BEATGALER_TRUST_PROXY_HOPS="${BEATGALER_TRUST_PROXY_HOPS:-1}"

[ -n "${BEATGALER_MASTER_SESSION_FILE:-}" ] && [ -s "$BEATGALER_MASTER_SESSION_FILE" ] || { echo "Missing persistent BeatGaler MASTER session" >&2; exit 1; }
export BEATGALER_MASTER_SESSION="$(<"$BEATGALER_MASTER_SESSION_FILE")"

# Trazabilidad: el SHA lo fija la release (archivo generado por el despliegue), nunca un valor manual en /etc.
export BEATGALER_SOURCE_SHA="$(cat "$RELEASE/RELEASE_SHA")"
export BEATGALER_STATE_DIR=/var/lib/beatgaler/state
export DIRECT_DIAGNOSTICS_DIR=/var/lib/beatgaler/state/diagnostics
export BEATGALER_OAUTH_PUBLIC_BASE=https://api.beatgaler.com
export BEATGALER_ALLOWED_ORIGINS=https://beatgaler.com

SECRET_JSON="$(aws secretsmanager get-secret-value --secret-id 'beatgaler/prod/postgres' --region us-east-2 --query SecretString --output text)"
export SECRET_JSON
export DATABASE_URL="$(node -e '
const s = JSON.parse(process.env.SECRET_JSON);
const u = new URL(`postgresql://${s.username}@${s.host}:${s.port}/postgres`);
u.password = s.password;
process.stdout.write(u.href);
')"
unset SECRET_JSON

# Correo transaccional: Resend es el proveedor principal; la API Key vive solo en Secrets Manager (texto plano, sin JSON).
# Falla cerrado: sin la clave el Cloud no arranca. SES queda como alternativa con BEATGALER_MAIL_PROVIDER=ses en production.env.
if [ "${BEATGALER_MAIL_PROVIDER:-resend}" = resend ]; then
  RESEND_API_KEY="$(aws secretsmanager get-secret-value --secret-id 'beatgaler/prod/resend' --region us-east-2 --query SecretString --output text)"
  [ -n "$RESEND_API_KEY" ] && [ "$RESEND_API_KEY" != None ] || { echo "STOP: beatgaler/prod/resend is empty" >&2; exit 2; }
  export RESEND_API_KEY BEATGALER_MAIL_PROVIDER=resend
fi

# Ola 7 · tienda de beats: solo con BEATGALER_STORE_ENABLED=true (production.env) y solo el Cloud. Las claves de cobro viven en
# Secrets Manager (JSON {"STRIPE_SECRET_KEY","STRIPE_CONNECT_WEBHOOK_SECRET"} y, si hay países de PayPal, {"PAYPAL_CLIENT_ID",
# "PAYPAL_CLIENT_SECRET"}), nunca en un archivo. Sin las dos de un proveedor, el Cloud arranca igual con ese proveedor cerrado y lo avisa:
# un secreto mal puesto no tumba el resto de la aplicación. Con la tienda apagada no se consulta.
# store_keys SECRETO QUÉ_QUEDA_CERRADO CLAVE CLAVE: exporta las dos o ninguna.
store_keys() {
  local secret="$1" off="$2" name value ok=true
  shift 2
  STORE_JSON="$(aws secretsmanager get-secret-value --secret-id "$secret" --region us-east-2 --query SecretString --output text)" \
    || { echo "WARNING: the store is on but the secret $secret cannot be read: starting with $off off" >&2; STORE_JSON=""; }
  export STORE_JSON
  for name in "$@"; do
    value="$(STORE_FIELD="$name" node -e '
let v; try { v = JSON.parse(process.env.STORE_JSON)[process.env.STORE_FIELD]; } catch { v = ""; }
process.stdout.write(typeof v === "string" ? v.trim() : "");
')" || value=""
    if [ -z "$value" ]; then
      [ -z "$STORE_JSON" ] || echo "WARNING: the store is on but $secret has no $name (expected JSON with $1 and $2): starting with $off off" >&2
      ok=false
    fi
    export "$name=$value"
  done
  [ "$ok" = true ] || unset "$@"
  unset STORE_JSON
}
if [ "$ROLE" = cloud ] && [ "${BEATGALER_STORE_ENABLED:-}" = true ]; then
  store_keys beatgaler/prod/stripe payments STRIPE_SECRET_KEY STRIPE_CONNECT_WEBHOOK_SECRET
  [ -z "${BEATGALER_STORE_PAYPAL_COUNTRIES:-}" ] || store_keys beatgaler/prod/paypal PayPal PAYPAL_CLIENT_ID PAYPAL_CLIENT_SECRET
fi

export AWS_REGION="us-east-2"
export BEATGALER_AWS_SECRET_ENVELOPE_ID="beatgaler/prod/control-plane-envelope"
export BEATGALER_SECRET_ENVELOPE_PROVIDER="aws-secrets-manager"
export BEATGALER_POSTGRES_ENABLED="true"
export BEATGALER_CONTROL_PLANE_AUTHORITY="postgres"
# BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256 viene de /etc/beatgaler-production.env (depende de la base de cada cuenta AWS).
export BEATGALER_POSTGRES_SSL_MODE="require"
export NODE_EXTRA_CA_CERTS="/home/ec2-user/rds-global-bundle.pem"

# El cierre de sesiones y las CLI de cajones no necesitan la credencial del catálogo. native, looks, trash y moderation leen las tablas que el Cloud crea con
# su rol (beatgaler_catalog_rt): usan esa credencial cuando llega (scripts/aws/server.sh start las lanza con el mismo LoadCredential que
# el servicio); sin ella siguen con la URL de Secrets Manager, como antes.
case "$ROLE" in
  close-sessions|drawers|move) ;;
  native|looks|trash|moderation)
    if [ -f "${CREDENTIALS_DIRECTORY:-}/catalog-runtime-db.env" ]; then set -a; source "$CREDENTIALS_DIRECTORY/catalog-runtime-db.env"; set +a; fi ;;
  *)
    [ -f "${CREDENTIALS_DIRECTORY:-}/catalog-runtime-db.env" ] || { echo "STOP: catalog runtime credential absent" >&2; exit 2; }
    set -a; source "$CREDENTIALS_DIRECTORY/catalog-runtime-db.env"; set +a ;;
esac

# Catálogo nativo PostgreSQL (mismos flags funcionales que LOCAL; ver docs/operations/DEPLOY-AWS.md).
export BEATGALER_CATALOG_NATIVE_ENABLED=true
export BEATGALER_CATALOG_GATEWAY_ENABLED=true
export BEATGALER_CATALOG_DIRECT_ENABLED=true
export BEATGALER_CATALOG_PREFIX_PACKS_ENABLED=true
# Bots reutilizados sin rotar: excepción aceptada por el propietario (NO es G2 PASS); el arranque la verifica contra SQL.
export BEATGALER_CATALOG_OWNER_G2_RISK_ACCEPTED=true
# Un login permanente de bot al arrancar evita el primer Direct frío (~4-5 s); acotado a 1 para no insistir contra Telegram.
export BEATGALER_CATALOG_DIRECT_PREWARM_BOTS=1
# Eliminación física: SIN journal configurado ningún delete puede ejecutarse (C9). No se habilita aquí.

cd "$RELEASE"
case "$ROLE" in
  cloud)  exec node cloud-server/server.js ;;
  worker)
    export BEATGALER_CATALOG_WORKER_ENABLED=true
    export BEATGALER_CATALOG_WORKER_POLL_MS=1000
    exec node cloud-server/catalog-worker.js ;;
  close-sessions) exec node cloud-server/scripts/close-all-sessions.cjs "${@:2}" ;;
  drawers) OPERATOR=cloud-server/operator/drawers-cli.js ;;
  native) OPERATOR=cloud-server/scripts/catalog-native.cjs ;;
  move) OPERATOR=cloud-server/operator/move-to-drawers.js ;;
  # Ola 8: la foto de perfil (sync del catálogo de piezas, launch, regalos y códigos); ver docs/operations/looks-launch.md.
  looks) OPERATOR=cloud-server/operator/looks-cli.js ;;
  # Vaciar la papelera de una biblioteca con la purga de la app (p. ej. antes de repetir move); ver cloud-server/operator/trash-cli.js.
  trash) OPERATOR=cloud-server/operator/trash-cli.js ;;
  # Denuncias, tienda y lo atascado (stuck, retry); ver cloud-server/operator/moderation-cli.js.
  moderation) OPERATOR=cloud-server/operator/moderation-cli.js ;;
  *) echo "usage: beatgaler-start cloud|worker|close-sessions [--execute]|drawers <comando>|native <comando>|move [opciones]|looks <comando>|trash list|purge <userId>|moderation <comando>" >&2; exit 64 ;;
esac
exec node "$OPERATOR" --database-url-env DATABASE_URL "${@:2}"
