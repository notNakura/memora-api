# Shared by the scripts of this folder.
set -euo pipefail
umask 077
export MEMORA_CONFIG="${MEMORA_CONFIG:-$HOME/.config/memora}"
export MEMORA_PORT="${MEMORA_PORT:-3190}"
BACKUPS="${MEMORA_BACKUPS:-$HOME/backups/memora}"
PROJECT="${MEMORA_PROJECT:-memora-prod}"
DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The version in use, so every command after publicar.sh works on the same one.
[[ -n "${MEMORA_IMAGE:-}" || ! -f "$MEMORA_CONFIG/version" ]] || MEMORA_IMAGE="$(cat "$MEMORA_CONFIG/version")"
export MEMORA_IMAGE="${MEMORA_IMAGE:-none}"
compose() { docker compose -p "$PROJECT" -f "$DEPLOY/compose.yml" "$@"; }
sql() { compose exec -T db psql -U memora -d memora -v ON_ERROR_STOP=1 -q "$@"; }

# Leaves the path of the new backup in `backup`.
save_backup() {
  mkdir -p "$BACKUPS"
  backup="$BACKUPS/$1-$(date -u +%Y%m%dT%H%M%SZ).dump"
  # Written whole to disk or not kept.
  if ! { compose exec -T db pg_dump -U memora -d memora -Fc > "$backup.part" && sync "$backup.part" && mv "$backup.part" "$backup"; }; then
    rm -f "$backup.part"
    echo "No se pudo guardar la copia." >&2
    return 1
  fi
  find "$BACKUPS" -name "$1-*.dump" | sort -r | tail -n +15 | xargs -r rm --
  echo "Copia: $backup ($(du -h "$backup" | cut -f1))"
}
