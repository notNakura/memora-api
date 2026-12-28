#!/usr/bin/env bash
# Replaces the published database with a backup: restaurar.sh <file>. Saves the current one first.
source "$(dirname "$0")/comun.sh"
file="${1:?Uso: restaurar.sh <archivo.dump>}"
[[ -f "$file" ]] || { echo "No existe $file" >&2; exit 1; }
compose up -d --wait db

# The whole file is read before touching anything: psql would commit what it got from a backup cut halfway.
mkdir -p "$BACKUPS"
script="$(mktemp "$BACKUPS/restaurar-XXXXXX.sql")"
trap 'rm -f "$script"' EXIT
echo 'SET client_min_messages = warning; DROP SCHEMA IF EXISTS memora CASCADE;' > "$script"
compose exec -T db pg_restore -f - < "$file" >> "$script" || { echo "La copia está dañada: no se cambió nada." >&2; exit 1; }
grep -q '^CREATE TABLE memora.app_user ' "$script" || { echo "No es una copia de Memora: no se cambió nada." >&2; exit 1; }

read -rp "Se reemplaza TODA la base por $(basename "$file"). Escribe «si» para seguir: " answer
[[ "$answer" == si ]] || exit 1
[[ "$(sql -Atc "SELECT to_regnamespace('memora') IS NULL")" == t ]] || save_backup antes-de-restaurar

# Whatever happens from here on, the API starts again.
trap 'rm -f "$script"; compose up -d --wait api' EXIT
compose stop api
sql -1 < "$script" > /dev/null || { echo "No se pudo restaurar: siguen los datos de antes." >&2; exit 1; }
echo "Base restaurada."
