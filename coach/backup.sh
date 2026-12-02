#!/bin/sh
# Daily consistent copy of the store. Cron: 15 3 * * * ~/summit-training-intelligence/coach/backup.sh
set -e
DB="${COACH_DB:-$HOME/coach-data/coach.db}"; DEST="${COACH_BACKUP_DIR:-$HOME/coach-data/backups}"
mkdir -p "$DEST"
python3 -c "import sqlite3,sys;s=sqlite3.connect(sys.argv[1]);d=sqlite3.connect(sys.argv[2]);s.backup(d)" "$DB" "$DEST/coach-$(date +%F).db"
ls -1t "$DEST"/coach-*.db | tail -n +31 | xargs -r rm
