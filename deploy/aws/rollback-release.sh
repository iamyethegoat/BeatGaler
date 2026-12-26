#!/bin/bash
# Vuelve a una release anterior que sigue en el servidor, o de ella a la nueva. La manda `bash scripts/aws/server.sh rollback <sha12>` desde el
# PC: la release activa puede ser una que aún no traía este archivo.
# No toca la base: ni restaura ni borra filas de schema_migrations. Un binario no arranca si la base tiene migraciones que no conoce
# (CATALOG_SCHEMA_AHEAD), así que recibe los .sql que le faltan, y solo si cloud-server/migrations/rollback-safe.txt dice que el código
# anterior funciona con ellos puestos. Hasta «cambio» solo se comprueba: si algo no cuadra se sale con STOP y todo sigue como estaba.
set -euo pipefail
CR=${BEATGALER_CLOUD_RELEASES:-/home/ec2-user/BeatGaler-releases}
WR=${BEATGALER_WEB_ROOT:-/var/www/beatgaler-web}
START=${BEATGALER_START_BIN:-/usr/local/bin/beatgaler-start}
stop() { echo "STOP: $1. No se ha cambiado nada" >&2; exit "${2:-3}"; }

ID="${1:-}"
[ -n "$ID" ] || { echo "releases, de más nueva a más vieja (activa: $(basename "$(readlink -f "$CR/current")")):"; ls -1t "$CR"; exit 0; }
[[ "$ID" =~ ^[0-9a-f]{12}$ ]] || stop "se espera <sha12>" 64
NOW=$(readlink -f "$CR/current"); OLD="$CR/$ID"; WOLD="$WR/releases/$ID"
[ -f "$OLD/RELEASE_SHA" ] && [ -f "$OLD/deploy/aws/beatgaler-start.sh" ] || stop "no está la release Cloud $ID"
SHA=$(tr -d '[:space:]' < "$OLD/RELEASE_SHA")
[ "${SHA:0:12}" = "$ID" ] || stop "la release Cloud $ID dice ser $SHA"
[ "$(tr -d '[:space:]' < "$WOLD/.well-known/source-sha.txt" 2>/dev/null)" = "$SHA" ] || stop "no está la release Web $ID"
[ "$NOW" != "$(readlink -f "$OLD")" ] || stop "$ID ya es la release activa"

MISSING=()
for f in "$NOW"/cloud-server/migrations/*.sql; do
  other="$OLD/cloud-server/migrations/$(basename "$f")"
  if [ ! -f "$other" ]; then MISSING+=("$f")
  else cmp -s "$f" "$other" || stop "$(basename "$f") no es igual en las dos releases"; fi
done

# Lo que esta release conoce y la base aún no tiene (una migración que falló a medias del despliegue) no se le da a la otra: fallaría igual.
COPY=()
if [ ${#MISSING[@]} -gt 0 ]; then
  CRED=$(systemctl show -p LoadCredential --value beatgaler-cloud | tr ' ' '\n' | grep -m1 '^catalog-runtime-db.env:' || true)
  STATUS=$(systemd-run --quiet --wait --pipe --collect --uid=ec2-user --gid=ec2-user \
    -p "LoadCredential=${CRED:-catalog-runtime-db.env:/etc/beatgaler/catalog-runtime-db.env}" "$START" native migrations | tr -d '[:space:]') || stop "no se pudo leer la base"
  [[ "$STATUS" == *'"pending":['* ]] || stop "la base no dice qué migraciones tiene"
  for f in "${MISSING[@]}"; do
    name=$(basename "$f")
    [[ "$STATUS" != *"\"$name\""* ]] || continue
    if grep -qxF "$name" "$NOW/cloud-server/migrations/rollback-safe.txt"; then COPY+=("$f")
    else stop "$name no está declarada compatible con el código anterior (rollback-safe.txt): hay que restaurar el respaldo, docs/operations/POSTGRES-RESTORE.md"; fi
  done
fi

echo "[rollback $ID] cambio: desde $(basename "$NOW"), migraciones que recibe: ${#COPY[@]}"
systemctl stop beatgaler-catalog-worker beatgaler-cloud
for f in "${COPY[@]}"; do install -m 0644 -o ec2-user -g ec2-user "$f" "$OLD/cloud-server/migrations/"; done
# El arranque de cada release fija las banderas que su código lee.
install -m 0755 -o root -g root "$OLD/deploy/aws/beatgaler-start.sh" "$START"
ln -sfn "$OLD" "$CR/current.tmp" && mv -T "$CR/current.tmp" "$CR/current"
ln -sfn "$WOLD" "$WR/current.tmp" && mv -T "$WR/current.tmp" "$WR/current"
systemctl reset-failed beatgaler-cloud beatgaler-catalog-worker || true # tras muchas caídas seguidas, systemd se niega a arrancar
systemctl start beatgaler-cloud
for i in $(seq 1 45); do
  R=$(curl -fsS -m 3 http://127.0.0.1:4000/readyz 2>/dev/null || true)
  [[ "$R" == *"\"sourceSha\":\"$SHA\""* && "$R" == *'"status":"ready"'* ]] && break
  [ "$i" != 45 ] || { echo "STOP: los enlaces ya apuntan a $ID, pero su Cloud no responde listo; el worker sigue parado. Mira journalctl -u beatgaler-cloud" >&2; exit 9; }
  sleep 2
done
systemctl start beatgaler-catalog-worker
sleep "${BEATGALER_WORKER_WAIT_S:-5}"; systemctl is-active --quiet beatgaler-catalog-worker || { echo "STOP: Cloud y Web ya son $ID, pero el worker no arrancó" >&2; exit 9; }
WS=$(curl -fsS -m 5 --resolve beatgaler.com:443:127.0.0.1 https://beatgaler.com/.well-known/source-sha.txt | tr -d '[:space:]')
[ "$WS" = "$SHA" ] || { echo "STOP: Cloud y worker ya son $ID, pero la Web sirve $WS" >&2; exit 9; }
echo "[rollback $ID] ACTIVA cloud=$OLD web=$WOLD"
