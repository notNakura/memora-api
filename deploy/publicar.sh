#!/usr/bin/env bash
# Publishes a commit of the API: publicar.sh [commit]   (origin/main by default; an earlier commit goes back to it).
source "$(dirname "$0")/comun.sh"
for file in api.env db.env; do
  [[ -f "$MEMORA_CONFIG/$file" ]] || { echo "Falta $MEMORA_CONFIG/$file (README, «Publicar»)." >&2; exit 1; }
done
git -C "$DEPLOY" fetch -q origin main
commit="$(git -C "$DEPLOY" rev-parse --verify "${1:-origin/main}^{commit}")"
git -C "$DEPLOY" merge-base --is-ancestor "$commit" origin/main || { echo "Solo se publica lo que está en main." >&2; exit 1; }

source="$(mktemp -d)"
trap 'rm -rf "$source"' EXIT
# Readable by the user of the container.
(umask 022; git -C "$DEPLOY/.." archive "$commit" | tar -x -C "$source")
previous="$MEMORA_IMAGE"
MEMORA_IMAGE="memora-api:${commit:0:12}"
docker build -q -t "$MEMORA_IMAGE" -f "$DEPLOY/Dockerfile" "$source"

compose up -d --wait db
if [[ "$(sql -Atc "SELECT to_regnamespace('memora') IS NULL")" == t ]]; then
  # Only the structure: the sample data has accounts and people that do not exist.
  marker='^-- DATOS DE EJEMPLO'
  [[ "$(grep -c "$marker" "$source/db/schema.sql")" == 1 ]] || { echo "No se encontró dónde empiezan los datos de ejemplo." >&2; exit 1; }
  sed "/$marker/,\$d" "$source/db/schema.sql" | sql -1
  echo "Base creada, sin datos de ejemplo."
else
  "$DEPLOY/respaldar.sh"
fi

if ! compose up -d --wait api; then
  compose logs --tail 20 api >&2
  if [[ "$previous" != none ]]; then
    echo "No arrancó: se vuelve a $previous." >&2
    MEMORA_IMAGE="$previous" compose up -d --wait api
  fi
  exit 1
fi
echo "$MEMORA_IMAGE" > "$MEMORA_CONFIG/version"
# Only this version and the previous one are kept.
docker images memora-api --format '{{.Repository}}:{{.Tag}}' | grep -vxF -e "$MEMORA_IMAGE" -e "$previous" | xargs -r docker rmi >/dev/null || true
echo "Publicada: $MEMORA_IMAGE"
