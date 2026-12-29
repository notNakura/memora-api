# Shared by the scripts of this folder.
set -euo pipefail
umask 077
export MEMORA_CONFIG="${MEMORA_CONFIG:-$HOME/.config/memora}"
export MEMORA_PORT="${MEMORA_PORT:-3190}"
BACKUPS="${MEMORA_BACKUPS:-$HOME/backups/memora}"
PROJECT="${MEMORA_PROJECT:-memora-prod}"
DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Every project has its own images: publicar.sh deletes the old ones, and a test must not delete the published ones.
IMAGES=memora-api
[[ "$PROJECT" == memora-prod ]] || IMAGES="memora-api-$PROJECT"
# publicar.sh and restaurar.sh set `exclusive`: only one at a time, from before reading the version until they end.
if [[ -n "${exclusive:-}" ]]; then
  exec 9< "$MEMORA_CONFIG"
  flock -n 9 || { echo "Ya hay otra publicación o restauración en marcha." >&2; exit 1; }
fi
# The version in use, so every command after publicar.sh works on the same one.
[[ -n "${MEMORA_IMAGE:-}" || ! -f "$MEMORA_CONFIG/version" ]] || MEMORA_IMAGE="$(cat "$MEMORA_CONFIG/version")"
export MEMORA_IMAGE="${MEMORA_IMAGE:-none}"
compose() { docker compose -p "$PROJECT" -f "$DEPLOY/compose.yml" "$@"; }
sql() { compose exec -T db psql -U memora -d memora -v ON_ERROR_STOP=1 -q "$@"; }

# Prints the SQL that applies, in order, the migrations of a commit that the database does not have: migrations <commit>.
# It goes inside the caller's transaction, so all of them are saved or none. Each one is looked up in the record there and
# not before, because a backup brings its own record, or none if it is older than it.
migrations() {
  local paths path name body
  paths="$(git -C "$DEPLOY/.." ls-tree --name-only "$1" db/migraciones/)" || return 1
  cat <<'SQL'
SET LOCAL client_min_messages = warning;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('memora.schema_migration')); END $$;
CREATE TABLE IF NOT EXISTS memora.schema_migration (
    name        VARCHAR(80)  PRIMARY KEY,
    applied_at  TIMESTAMP    NOT NULL DEFAULT LOCALTIMESTAMP
);
SQL
  for path in $paths; do
    name="$(basename "$path" .sql)"
    [[ "$name" != *.deshacer ]] || continue
    [[ "$path" == *.sql && "$name" =~ ^[0-9]{3}-[a-z0-9-]+$ ]] || { echo "Nombre de migración no válido: $path" >&2; return 1; }
    # Its own BEGIN and COMMIT are only for running it by hand.
    body="$(git -C "$DEPLOY/.." show "$1:$path" | sed -E '/^(BEGIN|COMMIT);$/d')" || return 1
    if grep -qiE '^[[:space:]]*(begin|commit|rollback|abort|start[[:space:]]+transaction)\b[^$]*;' <<< "$body"; then
      echo "$path maneja su propia transacción: solo puede llevar «BEGIN;» y «COMMIT;», cada uno solo en su línea." >&2
      return 1
    fi
    cat <<SQL
SELECT NOT EXISTS (SELECT 1 FROM memora.schema_migration WHERE name = '$name') AS migration_missing \gset
\if :migration_missing
\warn Migración $name
SET LOCAL search_path TO DEFAULT;
SET LOCAL lock_timeout = '5s';
$body
;
INSERT INTO memora.schema_migration (name) VALUES ('$name');
\endif
SQL
  done
}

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
