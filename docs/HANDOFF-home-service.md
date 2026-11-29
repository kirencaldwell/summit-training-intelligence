# Handoff: a home service for Summit Training Intelligence

Written for a local Claude Code session that will pick this up. It is a plan and a briefing, not finished design. Check each claim against the code before building on it.

## 1. Goal

The athlete has a mini PC (always on) and Home Assistant on an HA Green, reached remotely over Tailscale. They want the parts of this app that need to run **without the browser open** to run on the mini PC, with push notifications through Home Assistant:

- a scheduled **morning check** that looks at COROS sleep/recovery and eases today's session if recovery is poor (today it only runs when the app is opened before 14:00)
- **COROS** and later **Garmin** data pulled on a schedule, with the logins and tokens kept server-side
- the **Claude** key (Sonnet/Opus) kept on the mini PC
- a **daily notification** (today's session, any change made, a short coach note) to the phone via HA

## 2. Decision already reached (with the athlete)

Do **not** repackage the whole app as an HA add-on. Do this instead:

1. **Phase 1:** a small always-on service (a Docker container on the mini PC, not on the HA Green) that does the scheduled work and calls an HA webhook for notifications. The existing web app on Vercel and its Supabase data stay as they are; the service reads and writes the same data.
2. **Phase 2 (optional, later):** move the whole app and its API onto the mini PC and drop Vercel and Supabase. Only if Phase 1 shows it is worth it.

Reasons: the HA Green is weak, an add-on UI is awkward on a phone, an add-on is only a container anyway, and a hybrid breaks nothing while it is tried.

Still to ask the athlete: the mini PC's operating system and whether Docker is installed; whether Supabase should stay in the cloud (default yes for Phase 1).

## 3. What the app is today (facts to rely on)

- React 19 + TypeScript + Vite + Tailwind 4 + Recharts front end. Vercel serverless functions in `api/`: `coach.ts` (all AI calls, modes such as `morning_adjust`, `session_assessment`, `weekly_plan`, `edit_session`, `structure_workout`), `coros.ts` (COROS MCP over OAuth), `corosgym.ts` (COROS Training Hub private API for gym workouts), `intervals.ts` (Intervals.icu proxy). The `api/` files are self-contained (no relative imports), which keeps them portable.
- Data lives in **Supabase** (Postgres + auth + RLS), with a localStorage-only mode in `src/lib/supabase.ts` (`dataService`). Schema is `supabase/schema.sql`, run by hand by the athlete.
- **Principle to keep:** software computes facts, gates and validation; the AI only chooses or writes inside validated limits, and its output is data, never executed. Examples: `src/lib/morningCheck.ts` (`assessReadiness`, `validateEdit`: can only ease, within limits), `corosWorkout.ts` (arguments checked against the tool schema), `corosGym.ts` (names checked against COROS's list).
- Unverified so far: nothing has been confirmed against the athlete's real COROS account for the replies' shape (`src/lib/readiness.ts` parses COROS tool replies heuristically and keeps the raw text), the COROS gym route, or the e-bike detector's thresholds.

## 4. The catch: a lot of state is per-device

A headless job cannot see a browser's localStorage. These must move to shared storage (Supabase tables or columns) before the service can use or write them:

| Thing | Where it is now |
|---|---|
| Daily readiness snapshots (45 days) | localStorage `summit_readiness` |
| Morning records (what was eased, original kept for undo), the once-a-day marker, the auto-apply setting | localStorage (`src/lib/morningCheck.ts`) |
| E-bike judgements | localStorage `summit_ebike_checks` |
| Structured workout steps | localStorage `summit_workout_structures` |
| COROS gym token | localStorage `summit_coros_gym_auth` |
| Session notes when Supabase column is missing | localStorage fallback |

Already shared via `integration_settings` (account-synced): the coach/Claude settings and the COROS MCP connection (`coros_connection`, `coros_connection_at`). Check the current columns in `supabase/schema.sql`.

The morning logic is also tied to the browser: `coachEngine.proposeMorningEdit` builds its context through `gatherAthleteContext`, which uses `dataService` and localStorage. The pure parts (`morningCheck.ts`, `readiness.ts` extraction, `validateEdit`) can be shared; the context gathering and the `fetch('/api/coach')` call need a server-side equivalent.

## 5. Phase 1 plan

1. **Pick the shape.** A Node + TypeScript container, one process with a scheduler (node-cron or similar), a small HTTP port for health and manual triggers. Reuse code from `src/lib` and `api/` by importing it, or by extracting shared pure code into a package, rather than copying. Decide this first; the `api/` files are deliberately import-free, so the shared code may need a small `shared/` folder with a build step.
2. **Move the per-device state that the job needs** (section 4) into Supabase, with the app reading and writing it there (keep the localStorage fallback working). Add the SQL to `supabase/schema.sql` and give the athlete the exact statements to run.
3. **Server-side COROS.** Run the OAuth refresh with the stored refresh token (see `api/coros.ts`: PKCE public client `04e4fbc1-6034-404f-bcc2-6384d9a9279f`, redirect registered for the Vercel address; a new address needs a new dynamic client registration). Write the refreshed tokens back so the app and the service share one connection. Take care that two writers do not clobber each other (the newest copy wins today).
4. **Server-side morning check.** Port the flow: read readiness, judge it in software (`assessReadiness`), only if low or poor ask Claude for an easier version of today's accepted sessions (`morning_adjust` prompt in `api/coach.ts`), validate with `validateEdit`, then apply or propose according to the athlete's setting, keeping the original for undo. Keep today's rules: runs once a day, only for ACCEPTED sessions dated today, never makes anything harder.
5. **Notifications.** POST to a Home Assistant webhook (or the REST `notify` service) with today's session, any change and a one-line reason. Authenticate with an HA long-lived token or a webhook id kept in the service's environment.
6. **Secrets.** The Supabase service key, the Claude key and the HA token live in the container's environment on the mini PC only; the Supabase service key must never reach the browser or Vercel. Use Tailscale for any inbound access, no public ports.
7. **App changes.** Show in the app what the service did (the morning card already exists), and keep the in-app check working as a fallback (the once-a-day marker must be shared so the two do not both act).
8. **Operations.** Docker compose file, restart policy, logs, a health endpoint that HA can watch, and a note on backups (Supabase stays in the cloud for Phase 1).

## 6. Later, in the same direction

- **Garmin:** use an unofficial library (for example python-garminconnect) with a persistent session and MFA handling. Like the COROS gym route this is undocumented and can break; treat it as best effort and keep Intervals.icu as the supported route.
- **More scheduled jobs:** weekly plan draft ready on Sunday evening, Intervals sync, e-bike re-checks.
- **Phase 2 (full move):** wrap the `api/` handlers in a small server, replace Supabase auth and storage (a third mode in `dataService`, for example SQLite or Postgres), serve the built app, and expose it over Tailscale (`tailscale serve`) with HTTPS. Expect the work to be auth, multi-device sync and backups. Re-register the COROS redirect address.

## 7. Risks and open questions

- Per-device state migration is the biggest piece of Phase 1; get it right before the job writes anything.
- COROS OAuth tokens rotate; two refreshers must not invalidate each other.
- The morning job changes a plan without the athlete looking. Keep the original, keep it easy to restore, and send a notification every time it acts.
- Time zones: the athlete's local day decides "today". Store the zone with the settings.
- Reliability of a home machine (power, internet): the in-app fallback covers a missed morning.
- Open questions for the athlete: mini PC operating system and Docker; which phone app receives HA notifications; how early the morning job should run; whether to keep Supabase in the cloud.

## 8. Working conventions for this repo

- Develop on branch `claude/cool-gates-m0p7we`; the athlete merges PRs and deploys through Vercel (production `https://summit-training-intelligence.vercel.app`). Check `git log origin/main` before pushing so unmerged work is not dropped.
- Run `npm run build` before each commit; test behaviour in a browser (Playwright is installed) with mocked `/api/*` calls; say plainly what was not tested against real services.
- Give the athlete exact SQL for any schema change and say what still works until it is run.
