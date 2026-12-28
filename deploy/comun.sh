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
