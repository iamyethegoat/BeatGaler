#!/bin/bash
# Despliegue REPRODUCIBLE de BeatGaler a AWS: Web + Cloud desde el MISMO commit de git (HEAD), sin editar código en el host.
#   bash scripts/aws/deploy.sh            (requiere AWS CLI con sesión válida; ver docs/operations/DEPLOY-AWS.md)
# Pasos: verifica árbol limpio, push y CI verde de ese commit → build Web (mode web, catálogo nativo) con .well-known/source-sha.txt → git archive del
# Cloud → sube ambos a S3 (bucket de deploy) → URLs prefirmadas 1 h → SSM ejecuta deploy/aws/activate-release.sh DE ESE MISMO SHA.
set -euo pipefail
for t in git node npm aws gh; do command -v $t >/dev/null || { echo "STOP: no encuentro $t. Corre esto en Git Bash (no el bash de WSL): & 'C:\\Program Files\\Git\\bin\\bash.exe' scripts/aws/deploy.sh" >&2; exit 5; }; done
REGION=us-east-2; INSTANCE=i-0f42024c9a80e7f65; BUCKET=beatgaler-deploy-307631711572
cd "$(git rev-parse --show-toplevel)"
SHA=$(git rev-parse HEAD); ID=${SHA:0:12}
# Solo cuenta lo versionado: archivos sin seguimiento (notas, capturas) no entran en ningún artefacto.
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "STOP: tracked changes not committed" >&2; exit 2; fi
BR=$(git rev-parse --abbrev-ref HEAD)
[ "$BR" = main ] || { echo "STOP: production deploys only from main (current: $BR)" >&2; exit 3; }
[ "$(git ls-remote origin "refs/heads/$BR" | cut -c1-40)" = "$SHA" ] || { echo "STOP: HEAD $ID is not pushed to origin/$BR" >&2; exit 3; }
bash scripts/aws/ci-verde.sh "$SHA"
OUT="tmp/aws-deploy/$ID"; rm -rf "$OUT"; mkdir -p "$OUT"

echo "== build Web $ID"
npm run -s build:web
# The Publisher exists only in a build that names its Google client: without it "Upload to YouTube" would vanish in silence.
grep -rqE '[0-9a-z-]+.apps.googleusercontent.com' dist/assets || { echo "STOP: the Web build has no Google client (VITE_YOUTUBE_OAUTH_CLIENT_ID)" >&2; exit 4; }
mkdir -p dist/.well-known; echo "$SHA" > dist/.well-known/source-sha.txt
tar -czf "$OUT/web.tgz" -C dist .

echo "== archive Cloud $ID"
git archive --format=tar.gz -o "$OUT/cloud.tgz" "$SHA" cloud-server deploy/aws package.json src/features/library/catalog/catalogFileCipher.ts
git show "$SHA:deploy/aws/activate-release.sh" > "$OUT/activate-release.sh"

CS=$(sha256sum "$OUT/cloud.tgz" | cut -c1-64); WS=$(sha256sum "$OUT/web.tgz" | cut -c1-64)
aws s3 cp --region $REGION --only-show-errors "$OUT/cloud.tgz" "s3://$BUCKET/releases/$SHA/cloud.tgz"
aws s3 cp --region $REGION --only-show-errors "$OUT/web.tgz" "s3://$BUCKET/releases/$SHA/web.tgz"
CU=$(aws s3 presign --region $REGION --expires-in 3600 "s3://$BUCKET/releases/$SHA/cloud.tgz")
WU=$(aws s3 presign --region $REGION --expires-in 3600 "s3://$BUCKET/releases/$SHA/web.tgz")

echo "== activate on $INSTANCE"
node -e '
const fs = require("fs"); const [f, sha, cu, cs, wu, ws, out] = process.argv.slice(1);
const q = (v) => "\x27" + String(v).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
const script = `export SHA=${q(sha)} CLOUD_URL=${q(cu)} CLOUD_SHA256=${q(cs)} WEB_URL=${q(wu)} WEB_SHA256=${q(ws)}\n` + fs.readFileSync(f, "utf8").replace(/\r/g, "");
fs.writeFileSync(out, JSON.stringify({ commands: [script], executionTimeout: ["1800"] }));
' "$OUT/activate-release.sh" "$SHA" "$CU" "$CS" "$WU" "$WS" "$OUT/ssm.json"
CID=$(aws ssm send-command --region $REGION --instance-ids $INSTANCE --document-name AWS-RunShellScript --comment "deploy $ID" --parameters "file://$OUT/ssm.json" --query Command.CommandId --output text)
rm -f "$OUT/ssm.json"
while :; do sleep 5; S=$(aws ssm get-command-invocation --region $REGION --command-id "$CID" --instance-id $INSTANCE --query Status --output text 2>/dev/null || echo Pending); case "$S" in Success|Failed|Cancelled|TimedOut) break;; esac; done
aws ssm get-command-invocation --region $REGION --command-id "$CID" --instance-id $INSTANCE --query "[Status,StandardOutputContent,StandardErrorContent]" --output text | tail -40
[ "$S" = Success ] || { echo "DEPLOY FAILED ($S) — no automatic rollback. If STOP-APPROVAL is above, the services are stopped and the next command is there; if not, production was not changed" >&2; exit 9; }
echo "== public checks"
curl -fsS https://api.beatgaler.com/readyz; echo
[ "$(curl -fsS https://beatgaler.com/.well-known/source-sha.txt | tr -d '[:space:]')" = "$SHA" ] && echo "WEB_SOURCE_SHA_OK $SHA"
# A shared link serves the light page with its own headers, and its script arrives compressed.
SHARE=$(curl -fsS -D - https://beatgaler.com/p/x)
SHARE_JS=$(grep -m1 -oE '/assets/share-[A-Za-z0-9_-]+\.js' <<<"$SHARE" || true)
SHARE_GZ=$([ -n "$SHARE_JS" ] && curl -fsS -H 'Accept-Encoding: gzip' -D - -o /dev/null "https://beatgaler.com$SHARE_JS" || true)
grep -qi '^x-robots-tag: noindex, nofollow' <<<"$SHARE" && grep -qi '^referrer-policy: no-referrer' <<<"$SHARE" \
  && grep -qi '^content-encoding: gzip' <<<"$SHARE_GZ" && echo "WEB_SHARE_OK $SHARE_JS" \
  || { echo "CHECK FAILED: /p/ does not serve share.html with its headers, or its script without gzip" >&2; exit 10; }
