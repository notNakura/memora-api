#!/usr/bin/env bash
# Replaces the published database with a backup: restaurar.sh <file>. Saves the current one first.
exclusive=1
source "$(dirname "$0")/comun.sh"
file="${1:?Uso: restaurar.sh <archivo.dump>}"
[[ -f "$file" ]] || { echo "No existe $file" >&2; exit 1; }
compose up -d --wait db

# The whole file is read before touching anything, and its COMMIT is the last line: a backup cut halfway or a Ctrl-C
# never leaves part of it saved (psql -1 would commit whatever it had received when its input ends).
mkdir -p "$BACKUPS"
script="$(mktemp "$BACKUPS/restaurar-XXXXXX.sql")"
trap 'rm -f "$script"' EXIT
echo 'BEGIN; SET client_min_messages = warning; DROP SCHEMA IF EXISTS memora CASCADE;' > "$script"
compose exec -T db pg_restore -f - < "$file" >> "$script" || { echo "La copia está dañada: no se cambió nada." >&2; exit 1; }
grep -q '^CREATE TABLE memora.app_user ' "$script" || { echo "No es una copia de Memora: no se cambió nada." >&2; exit 1; }
# The backup may be older than the version in use: the migrations it lacks go in the same transaction. If nothing has been
# published yet, publicar.sh will apply them.
[[ "$MEMORA_IMAGE" == none ]] || migrations "${MEMORA_IMAGE##*:}" >> "$script"
echo 'COMMIT;' >> "$script"

read -rp "Se reemplaza TODA la base por $(basename "$file"). Escribe «si» para seguir: " answer
[[ "$answer" == si ]] || exit 1
[[ "$(sql -Atc "SELECT to_regnamespace('memora') IS NULL")" == t ]] || save_backup antes-de-restaurar

# Whatever happens from here on, the API starts again.
trap 'rm -f "$script"; compose up -d --wait api' EXIT
compose stop api
sql < "$script" > /dev/null || {
  # If it was cut right at the end, PostgreSQL may have got the COMMIT already.
  echo "No terminó. No hay nada a medias: está todo lo de antes o todo lo de la copia. Revísalo antes de seguir." >&2
  exit 1
}
echo "Base restaurada."
