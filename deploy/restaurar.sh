#!/usr/bin/env bash
# Replaces the published database with a backup: restaurar.sh <file>. Saves the current one first.
source "$(dirname "$0")/comun.sh"
file="${1:?Uso: restaurar.sh <archivo.dump>}"
[[ -f "$file" ]] || { echo "No existe $file" >&2; exit 1; }
compose up -d --wait db
compose exec -T db pg_restore --list < "$file" > /dev/null
read -rp "Se reemplaza TODA la base por $(basename "$file"). Escribe «si» para seguir: " answer
[[ "$answer" == si ]] || exit 1
if [[ "$(sql -Atc "SELECT to_regnamespace('memora') IS NOT NULL")" == t ]]; then
  # A copy of its own, so that it never pushes out the one being restored.
  mkdir -p "$BACKUPS"
  compose exec -T db pg_dump -U memora -d memora -Fc > "$BACKUPS/antes-de-restaurar-$(date -u +%Y%m%dT%H%M%SZ).dump"
fi
compose stop api
# All or nothing: if it fails, the current data stays.
{ echo 'DROP SCHEMA IF EXISTS memora CASCADE;'; compose exec -T db pg_restore -f - < "$file"; } | sql -1
compose up -d --wait api
echo "Base restaurada."
