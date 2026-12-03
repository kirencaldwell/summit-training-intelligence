# Home service

Runs the morning check on an always-on machine, without the app open, and sends the day's session to a phone through
Home Assistant. It shares the app's code (`src/lib`, `api/`) and the app's Supabase data.

## What it does each morning

From `MORNING_TIME` (06:30), every 15 minutes until it succeeds:

1. Reads sleep and recovery from COROS, using the connection made in the app (and saves refreshed tokens back).
2. Waits if COROS has nothing dated today. At `MORNING_DEADLINE` (10:00) it says so on the phone, and keeps trying.
3. If recovery is low or poor, asks the coach for an easier version of today's accepted sessions. Software limits it:
   only easier, original kept, restorable in the app. Applied or only suggested, as set in the app.
4. Sends one notification: today's sessions and what they involve, any change and why, the recovery figures, and up to
   three things to consider written by the coach (one more model call a day; sent without them if that fails).
   `curl -X POST localhost:8787/preview` sends today's as it would read now, changing nothing.

Nothing is changed after 14:00. The app still runs the check itself if the service has not; a shared marker means only
one of them does. `DRY_RUN=1` reads, judges and notifies but changes no session (COROS tokens and readings are still
saved, and the coach is still asked, which costs the same).

Tapping the notification opens `#/today` in the app, which shows the same message in full (the service saves it as
`daily_message:<date>` in `athlete_state`), with the last two weeks to page through.

## The coach's model

The service asks Claude Code (`claude -p`), on the athlete's Claude subscription, and never a model API. Claude Code gets
no tools and none of the service's other secrets. Calls count against the subscription's usage limits. The app on
Vercel still uses the API.

## The Summit MCP

`POST /mcp` on the same port is an MCP server (streamable HTTP, one JSON reply per POST) that lets a Claude Code session read and
write the athlete's account: goals, planned sessions, activities, profile, plus software-computed zones, the weekly load budget,
readiness, goal conflicts and commute stats. The app shows whatever it writes. It is off unless `MCP_TOKEN` is set in `.env`
and needs `Authorization: Bearer <MCP_TOKEN>`. The port is still published to the mini PC only.

Register it where Claude Code runs: `claude mcp add --transport http --scope local summit http://127.0.0.1:8787/mcp --header "Authorization: Bearer $(cat ~/coach-data/summit_mcp_token)"`.

## Setup

Do these in order. The app changes must be live before the service runs: an older app does not know that another
device refreshes the COROS connection, and can disconnect it.

1. Run `supabase/schema.sql` (or just its `athlete_state` parts) in the Supabase SQL editor.
2. Merge and deploy the app.
3. On the mini PC, run `claude setup-token` and fill in `/opt/stacks/summit-coach/.env` (see `.env.example`). The token
   lasts a year; when it stops working the notification says Claude Code failed.
4. `cd /opt/stacks/summit-coach && docker compose -f service/docker-compose.yml up -d --build`
5. Check: `curl -X POST localhost:8787/test-notify`, then `curl -X POST localhost:8787/run` and `curl localhost:8787/health`.
6. After a good dry run, set `DRY_RUN=0` and repeat step 4.
7. In Home Assistant, turn on the "Training: morning check missing" automation.

## Updating

From the repository on the Mac (`.env` on the mini PC is left alone):

```sh
rsync -a --delete --exclude node_modules --exclude '.env*' --include '/api/***' --include '/src/***' \
  --include '/service/***' --include /package.json --include /package-lock.json --include /.dockerignore \
  --exclude '*' ./ minipc:/opt/stacks/summit-coach/
ssh minipc 'cd /opt/stacks/summit-coach && docker compose -f service/docker-compose.yml up -d --build'
```

## Home Assistant

Two automations (Settings > Automations): `Training: notify phone` (a local-only webhook the service calls) and
`Training: morning check missing` (11:00, alerts if nothing arrived today, which covers the mini PC being off).

## Operations

- Logs: `docker logs summit-coach`. Health: `curl localhost:8787/health` on the mini PC.
- The port is published to the mini PC only and has no sign-in.
- Backups: all data stays in Supabase; the machine holds only `.env`.
