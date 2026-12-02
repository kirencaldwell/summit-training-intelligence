# Coach store

SQLite store + MCP server for food, weight and measurements. Standard library Python only.

Use: `cd coach && claude` (approve the `coach-store` server once). Data: `~/coach-data/coach.db` (override with `COACH_DB`).
Backup: `backup.sh` (keeps 30 days in `~/coach-data/backups`; add to cron). Restore: stop sessions, copy a backup over `coach.db`.
Edits and deletes are kept in the `audit` table.
