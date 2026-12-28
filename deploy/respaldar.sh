#!/usr/bin/env bash
# Backup of the published database. Keeps the last 14.
source "$(dirname "$0")/comun.sh"
mkdir -p "$BACKUPS"
file="$BACKUPS/memora-$(date -u +%Y%m%dT%H%M%SZ).dump"
trap 'rm -f "$file.part"' EXIT
compose exec -T db pg_dump -U memora -d memora -Fc > "$file.part"
# A copy cut halfway cannot be listed.
compose exec -T db pg_restore --list < "$file.part" > /dev/null
mv "$file.part" "$file"
ls -1t "$BACKUPS"/memora-*.dump | tail -n +15 | xargs -r rm --
echo "Copia: $file ($(du -h "$file" | cut -f1))"
