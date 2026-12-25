#!/bin/bash
# ¿Está verde el CI de un commit? Lo pregunta deploy.sh antes de publicar; también sirve suelto (solo lee GitHub):
#   bash scripts/aws/ci-verde.sh [commit]
# Mira `CI completo` (.github/workflows/ci.yml), que resume todos los trabajos. Sale con 0 solo si terminó bien.
set -euo pipefail
SHA=$(git rev-parse --verify "${1:-HEAD}^{commit}"); ID=${SHA:0:12}
command -v gh >/dev/null || { echo "STOP: no encuentro gh (GitHub CLI) y sin él no sé si el CI de $ID está verde" >&2; exit 5; }
LAST=$(gh api "repos/{owner}/{repo}/commits/$SHA/check-runs?check_name=CI%20completo&per_page=100" \
  --jq '.check_runs | sort_by(.started_at) | last | if . then "\(.conclusion // .status) \(.html_url)" else "sin-resultado" end') \
  || { echo "STOP: GitHub no contesta; no se publica sin saber si el CI de $ID está verde" >&2; exit 6; }
case "$LAST" in
  "success "*) echo "CI verde en $ID" ;;
  sin-resultado) echo "STOP: el CI de $ID no ha terminado o no ha corrido. Míralo con: gh run list --commit $SHA" >&2; exit 6 ;;
  "queued "*|"in_progress "*|"waiting "*|"pending "*) echo "STOP: el CI de $ID todavía está corriendo: ${LAST#* }" >&2; exit 6 ;;
  *) echo "STOP: el CI de $ID no está verde (${LAST%% *}): ${LAST#* }" >&2; exit 6 ;;
esac
