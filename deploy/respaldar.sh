#!/usr/bin/env bash
# Backup of the published database: respaldar.sh [name]   («diaria» by default). Keeps the last 14 of each name, so
# publishing many times does not push out the daily ones.
source "$(dirname "$0")/comun.sh"
save_backup "${1:-diaria}"
