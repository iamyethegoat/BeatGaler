#!/bin/bash
# Una pestaña abierta durante una publicación sigue pidiendo los trozos con hash (/assets) de la versión con la que cargó. Para que no
# reciba 404, la release Web nueva se lleva los /assets propios de las KEEP releases anteriores (enlaces duros: no ocupan espacio de más).
# Uso: carry-web-assets.sh <releases> <carpeta nueva, aún sin activar> <id nuevo> <id anterior | ""> [KEEP=3]
# En <releases>/.assets guarda, por release, qué archivos son suyos (<id>.own) y de qué releases arrastra (<id>.chain): así lo arrastrado
# caduca al cabo de KEEP publicaciones y la carpeta no crece sin fin. Nunca pisa un archivo de la release nueva ni borra nada.
set -euo pipefail
REL="${1:?}"; NEW="${2:?}"; ID="${3:?}"; PREV="${4-}"; KEEP="${5:-3}"
META="$REL/.assets"; mkdir -p "$META" "$NEW/assets"
(cd "$NEW/assets" && find . -type f | sed 's#^\./##' | sort) > "$META/$ID.own"
: > "$META/$ID.chain"
[ -n "$PREV" ] && [ "$PREV" != "$ID" ] && [ "$KEEP" -gt 0 ] || exit 0
{ echo "$PREV"; cat "$META/$PREV.chain" 2>/dev/null || true; } | grep -vx "$ID" | awk 'NF && !seen[$0]++' | head -n "$KEEP" > "$META/$ID.chain"
while read -r old; do
  src="$REL/$old/assets"; [ -d "$src" ] || continue
  # Una release anterior a este mecanismo no tiene lista: todo lo que hay en su carpeta es suyo.
  { cat "$META/$old.own" 2>/dev/null || (cd "$src" && find . -type f | sed 's#^\./##'); } | while read -r file; do
    [ -f "$src/$file" ] && [ ! -e "$NEW/assets/$file" ] || continue
    mkdir -p "$(dirname "$NEW/assets/$file")"
    ln "$src/$file" "$NEW/assets/$file" 2>/dev/null || cp -p "$src/$file" "$NEW/assets/$file"
  done
done < "$META/$ID.chain"
