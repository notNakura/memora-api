#!/usr/bin/env bash
# Tests publicar.sh and restaurar.sh of the last commit with a throwaway project: its own configuration, backups, port,
# images and copy of the repository. It never takes the ones of the environment, and deletes everything at the end.
# Its two parts, «actualizar» and «restaurar», share nothing and run at the same time.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ $# == 0 ]]; then
  # The real image is built once. What each step publishes is that one with another name, because what changes between
  # them are the migrations.
  export PRUEBA_IMAGE="memora-api-prueba-$$"
  context="$(mktemp -d)"
  clean() {
    rm -rf "$context"
    docker rmi "$PRUEBA_IMAGE" > /dev/null 2>&1 || true
    docker image prune -f --filter label=memora-api="$PRUEBA_IMAGE" > /dev/null || true
  }
  trap clean EXIT
  (umask 022; git -C "$repo" archive HEAD | tar -x -C "$context")
  sed -i "s/memora-api=build/memora-api=$PRUEBA_IMAGE/" "$context/deploy/Dockerfile"
  docker build -q -t "$PRUEBA_IMAGE" -f "$context/deploy/Dockerfile" "$context"
  "$0" actualizar & one=$!
  "$0" restaurar & two=$!
  status=0
  wait "$one" || status=1
  wait "$two" || status=1
  exit "$status"
fi
part="$1"
tmp="$(mktemp -d)"
port=3450
[[ "$part" == actualizar ]] || port=3470
while (exec 3<> "/dev/tcp/127.0.0.1/$port") 2> /dev/null; do port=$((port + 1)); done
export MEMORA_PROJECT="memora-prueba-$$" MEMORA_CONFIG="$tmp/config" MEMORA_BACKUPS="$tmp/copias" MEMORA_PORT="$port"
unset MEMORA_IMAGE
srv="$tmp/srv"
cleanup() {
  MEMORA_IMAGE=none docker compose -p "$MEMORA_PROJECT" -f "$repo/deploy/compose.yml" down -v > /dev/null 2>&1 || true
  docker images "memora-api-$MEMORA_PROJECT" --format '{{.Repository}}:{{.Tag}}' | xargs -r docker rmi > /dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

mkdir -p "$MEMORA_CONFIG" "$MEMORA_BACKUPS"
printf 'POSTGRES_USER=memora\nPOSTGRES_DB=memora\nPOSTGRES_PASSWORD=prueba\n' > "$MEMORA_CONFIG/db.env"
cat > "$MEMORA_CONFIG/api.env" <<'ENV'
DATABASE_URL=postgres://memora:prueba@db:5432/memora
JWT_SECRET=solo-para-probar-solo-para-probar-solo-para-probar
PUBLIC_URL=https://prueba.example
SMTP_HOST=smtp.example.com
SMTP_PORT=465
SMTP_SECURITY=tls
SMTP_USER=prueba
SMTP_PASSWORD=prueba
MAIL_FROM=prueba@example.com
ENV

# The copy of the repository, whose main has what each step publishes.
git clone -q --bare "$repo" "$tmp/origin.git"
git -C "$tmp/origin.git" update-ref refs/heads/main "$(git -C "$repo" rev-parse HEAD)"
git clone -q -b main "$tmp/origin.git" "$srv"
git -C "$srv" config user.name prueba
git -C "$srv" config user.email prueba@example.com
before=5329054be07c # The first published version: its database has no record of migrations.
# The release that joins both: test does not have the merges of main.
git -C "$srv" merge -q -s ours -m prueba "$before"
# Only the waits of the health checks are shorter than in the published one.
sed -i -E 's/ interval: .*/ interval: 1s/; s/start_period: .*/start_period: 0s/; s/retries: .*/retries: 30/' "$srv/deploy/compose.yml"
printf 'FROM %s\nLABEL memora-api=build\n' "$PRUEBA_IMAGE" > "$srv/deploy/Dockerfile"
git -C "$srv" commit -qam esperas && git -C "$srv" push -q origin main
head="$(git -C "$srv" rev-parse HEAD)"
migration() { printf 'BEGIN;\n%s\nCOMMIT;\n' "$2" > "$srv/db/migraciones/$1.sql"; }
push() { git -C "$srv" add -A && git -C "$srv" commit -qm "$1" && git -C "$srv" push -q origin main && git -C "$srv" rev-parse HEAD; }

publish() { "$srv/deploy/publicar.sh" "$@" > "$tmp/salida" 2>&1; }
ask() { docker exec "$MEMORA_PROJECT-db-1" psql -U memora -d memora -Atc "$1"; }
record() { ask 'SELECT name FROM memora.schema_migration ORDER BY name' | xargs; }
tables() { ask "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'prueba_%' ORDER BY 1" | xargs; }
running() { docker inspect -f '{{.Config.Image}}' "$MEMORA_PROJECT-api-1" | cut -d: -f2; }
is() { [[ "$2" == "$3" ]] && echo "✓ $part: $1" || { echo "✗ $part: $1: se esperaba «$2» y hay «$3»" >&2; cat "$tmp/salida" >&2; exit 1; }; }
published() { publish "$2" && is "$1" "${2:0:12}" "$(running)" || is "$1" publicada "no publicada"; }
rejected() { if publish "$2"; then is "$1" rechazada publicada; else is "$1" "$3" "$(running)"; fi; }

all="001-mazos-propios 002-prueba-uno 003-prueba-dos|prueba_dos prueba_uno"

if [[ "$part" == actualizar ]]; then
  published "la primera versión, en una base nueva" "$before"
  ask 'DROP TABLE memora.schema_migration' > /dev/null
  published "de una base sin registro a esta versión" "$head"
  is "  aplica las que hay" 001-mazos-propios "$(record)"
  is "  de verdad" YES "$(ask "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'deck' AND column_name = 'subject_id'")"
  when="$(ask 'SELECT applied_at FROM memora.schema_migration')"
  published "la misma versión otra vez" "$head"
  is "  no repite ninguna" "$when" "$(ask 'SELECT applied_at FROM memora.schema_migration')"

  migration 002-prueba-uno 'CREATE TABLE memora.prueba_uno (id INT);'
  migration 002-prueba-uno.deshacer 'DROP TABLE memora.prueba_uno;'
  migration 003-prueba-dos 'CREATE TABLE memora.prueba_dos (id INT); ALTER TABLE memora.no_existe ADD x INT;'
  rejected "con una migración que falla sigue la anterior" "$(push falla)" "${head:0:12}"
  is "  sin nada de la que iba bien" "001-mazos-propios|" "$(record)|$(tables)"
  migration 003-prueba-dos $'CREATE TABLE memora.prueba_dos (id INT);\nCOMMIT; SELECT 1;'
  rejected "con una que maneja su transacción sigue la anterior" "$(push transaccion)" "${head:0:12}"
  migration 003-prueba-dos "INSERT INTO memora.prueba_uno VALUES (1); SELECT 'sin cerrar;"
  rejected "con unas comillas sin cerrar sigue la anterior" "$(push comillas)" "${head:0:12}"
  is "  sin nada a medias" "001-mazos-propios|" "$(record)|$(tables)"

  migration 003-prueba-dos 'SELECT pg_sleep(3); CREATE TABLE memora.prueba_dos (id INT);'
  new="$(push funciona)"
  setsid "$srv/deploy/publicar.sh" > "$tmp/primera" 2>&1 &
  first=$!
  migrating() { [[ "$(ask "SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND xact_start IS NOT NULL AND backend_type = 'client backend'")" != 0 ]]; }
  until ask "SELECT query FROM pg_stat_activity WHERE pid <> pg_backend_pid()" | grep -q '^SELECT pg_sleep'; do
    kill -0 "$first" 2> /dev/null || { cat "$tmp/primera" >&2; exit 1; }
    sleep 0.2
  done
  rejected "dos a la vez: la segunda no entra" "$new" "${head:0:12}"
  kill -9 -- "-$first"
  wait "$first" 2> /dev/null || true
  is "cortada a mitad sigue la anterior" "${head:0:12}" "$(running)"
  while migrating; do sleep 0.2; done
  [[ "$(record)|$(tables)" == "001-mazos-propios|" ]] || is "  con todas o ninguna" "$all" "$(record)|$(tables)"
  published "y se puede repetir" "$new"
  is "  con todas, sin aplicar el .deshacer" "$all" "$(record)|$(tables)"
else
  published "esta versión en una base nueva" "$head"
  is "  tiene el registro de db/schema.sql y no aplica ninguna" "001-mazos-propios|0" "$(record)|$(grep -c 'Migración' "$tmp/salida" || true)"

  # As the first published version left it.
  docker exec -i "$MEMORA_PROJECT-db-1" psql -q -U memora -d memora -v ON_ERROR_STOP=1 < "$srv/db/migraciones/001-mazos-propios.deshacer.sql"
  ask 'DROP TABLE memora.schema_migration' > /dev/null
  ask "INSERT INTO memora.app_user (email) VALUES ('se.conserva@example.com')" > /dev/null
  migration 002-prueba-uno 'CREATE TABLE memora.prueba_uno (id INT);'
  migration 003-prueba-dos 'CREATE TABLE memora.prueba_dos (id INT);'
  published "varias pendientes a la vez" "$(push nuevas)"
  is "  todas aplicadas" "$all" "$(record)|$(tables)"
  old="$(find "$MEMORA_BACKUPS" -name 'antes-de-publicar-*.dump')"
  ask 'DELETE FROM memora.app_user' > /dev/null
  echo si | "$srv/deploy/restaurar.sh" "$old" > "$tmp/salida" 2>&1 || is "restaurar una copia sin registro" restaurada "no restaurada"
  is "restaurar una copia sin registro aplica las que faltan" "$all" "$(record)|$(tables)"
  is "  con los datos de la copia" se.conserva@example.com "$(ask 'SELECT email FROM memora.app_user')"
  published "volver a una versión anterior" "$head"
  is "  no deshace nada" "$all" "$(record)|$(tables)"
fi
