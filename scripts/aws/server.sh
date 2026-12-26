#!/bin/bash
# Órdenes al servidor de producción desde el PC (Git Bash), por SSM: nadie tiene que entrar a la instancia.
#   bash scripts/aws/server.sh env                         banderas y avisos de /etc/beatgaler-production.env (sin secretos)
#   bash scripts/aws/server.sh set CLAVE=valor [...]       escribe o cambia esas claves (solo BEATGALER_*; sin secretos)
#   bash scripts/aws/server.sh restart                     reinicia Cloud y worker (leen las banderas al arrancar)
#   bash scripts/aws/server.sh start <orden> [opciones]    beatgaler-start como ec2-user: native readiness …, looks sync …, drawers status …
#   bash scripts/aws/server.sh rollback <sha12>            vuelve Cloud y Web a esa release anterior, sin tocar la base; sin sha12, las lista
#   bash scripts/aws/server.sh backup                      snapshot manual de RDS galer-cloud-prod (antes de cada deploy); espera a que esté lista
# Requiere AWS CLI con sesión válida, como scripts/aws/deploy.sh. Cada orden espera su resultado y lo imprime.
set -euo pipefail
command -v aws >/dev/null || { echo "STOP: no encuentro aws. Ábrelo desde Git Bash (no el bash de WSL): & 'C:\\Program Files\\Git\\bin\\bash.exe' scripts/aws/server.sh env" >&2; exit 5; }
cd "$(git rev-parse --show-toplevel)"
REGION=us-east-2; INSTANCE=i-0f42024c9a80e7f65; FILE=/etc/beatgaler-production.env; DB=galer-cloud-prod
# Lo que `env` enseña: banderas y destinos de avisos, nunca claves ni URLs con credenciales.
SHOWN='^(export )?BEATGALER_([A-Z0-9_]+_ENABLED|MODERATION_ALERT_TO|MAIL_PROVIDER)='
SAFE_VALUE='^[A-Za-z0-9@._+:/,-]{0,200}$'
SAFE_ARG='^[A-Za-z0-9@._+:/=-]{1,200}$'

run() { # $1 = comando bash para la instancia
  # Ruta relativa, como deploy.sh: el aws de Windows no entiende /tmp de Git Bash.
  mkdir -p tmp; local tmp="tmp/aws-server-$$.json"
  # JSON en bash puro (sin node): los comandos no llevan saltos de línea; se escapan \ y ".
  local c=${1//\\/\\\\}; c=${c//\"/\\\"}
  printf '{"commands":["%s"],"executionTimeout":["1800"]}' "$c" > "$tmp"
  local cid; cid=$(aws ssm send-command --region $REGION --instance-ids $INSTANCE --document-name AWS-RunShellScript --comment "server.sh" \
    --parameters "file://$tmp" --query Command.CommandId --output text)
  rm -f "$tmp"
  local s
  while :; do sleep 3; s=$(aws ssm get-command-invocation --region $REGION --command-id "$cid" --instance-id $INSTANCE --query Status --output text 2>/dev/null || echo Pending)
    case "$s" in Success|Failed|Cancelled|TimedOut) break;; esac; done
  aws ssm get-command-invocation --region $REGION --command-id "$cid" --instance-id $INSTANCE --query "[StandardOutputContent,StandardErrorContent]" --output text
  [ "$s" = Success ] || { echo "STOP: $s" >&2; exit 1; }
}

case "${1:-}" in
  env) run "sudo grep -E '$SHOWN' $FILE || echo '(ninguna)'" ;;
  set)
    shift; [ $# -gt 0 ] || { echo "usage: server.sh set CLAVE=valor [...]" >&2; exit 64; }
    cmd="set -e; sudo cp -p $FILE $FILE.bak-\$(date +%Y%m%d%H%M%S)"
    for pair in "$@"; do
      key=${pair%%=*}; value=${pair#*=}
      [[ "$pair" == *=* && "$key" =~ ^BEATGALER_[A-Z0-9_]{1,64}$ ]] || { echo "STOP: $pair (solo BEATGALER_CLAVE=valor)" >&2; exit 64; }
      [[ "$value" =~ $SAFE_VALUE ]] || { echo "STOP: valor no permitido para $key" >&2; exit 64; }
      cmd+="; sudo sed -i -E '/^(export )?$key=/d' $FILE; echo '$key=$value' | sudo tee -a $FILE >/dev/null"
    done
    run "$cmd; sudo grep -E '$SHOWN' $FILE" ;;
  restart) run "sudo systemctl restart beatgaler-cloud beatgaler-catalog-worker; sleep 5; systemctl is-active beatgaler-cloud beatgaler-catalog-worker" ;;
  start)
    shift; [ $# -gt 0 ] || { echo "usage: server.sh start <orden> [opciones]" >&2; exit 64; }
    for a in "$@"; do [[ "$a" =~ $SAFE_ARG ]] || { echo "STOP: argumento no permitido: $a" >&2; exit 64; }; done
    # Igual que el servicio: usuario ec2-user y la credencial del catálogo por LoadCredential (la misma que lee beatgaler-cloud).
    run "set -e; cred=\$(systemctl show -p LoadCredential --value beatgaler-cloud | tr ' ' '\\n' | grep -m1 '^catalog-runtime-db.env:' || true); [ -n \"\$cred\" ] || cred=catalog-runtime-db.env:/etc/beatgaler/catalog-runtime-db.env; sudo systemd-run --quiet --wait --pipe --collect --uid=ec2-user --gid=ec2-user -p \"LoadCredential=\$cred\" /usr/local/bin/beatgaler-start $*" ;;
  rollback)
    [[ "${2:-}" =~ ^([0-9a-f]{12})?$ ]] || { echo "usage: server.sh rollback <sha12>" >&2; exit 64; }
    # Va el de este commit: la release activa puede ser una anterior, que no lo trae.
    script=$(git show HEAD:deploy/aws/rollback-release.sh | base64 | tr -d '\r\n')
    run "set -e; f=\$(mktemp); echo $script | base64 -d > \$f; sudo bash \$f ${2:-}; rm -f \$f" ;;
  backup)
    # Mismo nombre que los despliegues anteriores (galer-cloud-prod-pre-<sha>), más la hora para no chocar.
    snap="$DB-pre-$(git rev-parse --short=12 HEAD)-$(date -u +%Y%m%d%H%M)"
    aws rds create-db-snapshot --region $REGION --db-instance-identifier $DB --db-snapshot-identifier "$snap" --query DBSnapshot.Status --output text
    echo "esperando $snap (unos minutos)…"
    aws rds wait db-snapshot-available --region $REGION --db-snapshot-identifier "$snap"
    aws rds describe-db-snapshots --region $REGION --db-snapshot-identifier "$snap" --query "DBSnapshots[0].[DBSnapshotIdentifier,Status,SnapshotCreateTime]" --output text ;;
  *) sed -n 2,9p "$0"; exit 64 ;;
esac
