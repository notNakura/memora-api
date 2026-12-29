#!/usr/bin/env bash
# Publishes a commit of the API: publicar.sh [commit]   (origin/main by default; an earlier commit goes back to it).
exclusive=1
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
# Before the build, so that a wrong migration is known at once.
echo 'BEGIN;' > "$source/migrations.sql"
migrations "$commit" >> "$source/migrations.sql"
echo 'COMMIT;' >> "$source/migrations.sql"
MEMORA_IMAGE="$IMAGES:${commit:0:12}"
# The label is of this project, so that the cleaning below leaves the builds of the others alone.
sed "s/memora-api=build/memora-api=$IMAGES/" "$DEPLOY/Dockerfile" > "$source/Dockerfile"
docker build -q -t "$MEMORA_IMAGE" "$source"

compose up -d --wait db
if [[ "$(sql -Atc "SELECT to_regnamespace('memora') IS NULL")" == t ]]; then
  # Only the structure: the sample data has accounts and people that do not exist.
  marker='^-- DATOS DE EJEMPLO'
  [[ "$(grep -c "$marker" "$source/db/schema.sql")" == 1 ]] || { echo "No se encontró dónde empiezan los datos de ejemplo." >&2; exit 1; }
  # COMMIT last, so that an interruption leaves no half-made database.
  { echo 'BEGIN;' && sed "/$marker/,\$d" "$source/db/schema.sql" && echo 'COMMIT;'; } | sql
  echo "Base creada, sin datos de ejemplo."
else
  "$DEPLOY/respaldar.sh" antes-de-publicar
fi
# The API in use keeps running meanwhile, and goes on with the migrated database if the new one does not start.
sql < "$source/migrations.sql" || {
  echo "No se publicó: sigue la versión anterior. Las migraciones se guardan todas o ninguna: no hay nada a medias." >&2
  exit 1
}

# /health does not ask the database, so a wrong password in api.env would go unnoticed.
answers() {
  compose up -d --wait api && compose exec -T api node --input-type=module -e "
    import pg from 'pg';
    const client = new pg.Client(process.env.DATABASE_URL);
    client.connect().then(() => client.query('SELECT 1 FROM memora.badge LIMIT 1')).then(() => process.exit(0), (err) => {
      console.error('La API no puede usar la base:', err.code ?? err.name);
      process.exit(1);
    });"
}
if ! answers; then
  compose logs --tail 20 api >&2
  if [[ "$previous" != none ]]; then
    echo "No arrancó: se vuelve a $previous." >&2
    MEMORA_IMAGE="$previous" compose up -d --wait api
  fi
  exit 1
fi
echo "$MEMORA_IMAGE" > "$MEMORA_CONFIG/version"
# Only this version and the previous one are kept, without what the builds leave behind.
docker images "$IMAGES" --format '{{.Repository}}:{{.Tag}}' | grep -vxF -e "$MEMORA_IMAGE" -e "$previous" | xargs -r docker rmi >/dev/null || true
docker image prune -f --filter label=memora-api="$IMAGES" >/dev/null || true
echo "Publicada: $MEMORA_IMAGE"
