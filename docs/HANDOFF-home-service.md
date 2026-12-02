# Handoff: the home service and a personal coach for Summit Training Intelligence

Written for a Claude Code session that will pick this up (most likely the one on the athlete's mini PC). It is a briefing and a plan, not finished design. Check each claim against the code before building on it; where this says "built", confirm in the repo.

## 1. Where things stand

- **Phase 1, the home service: built** by the local session (see `service/`, especially `service/README.md`). It runs the morning check on the mini PC without the app open, asks Claude Code (`claude -p`, on the athlete's subscription, no tools, no other secrets) instead of a model API, saves the day's message to the account (`athlete_state`, key `daily_message:<date>`), notifies the phone through Home Assistant, and the app shows the message at `#/today`. Verify what still needs real-world confirmation: the setup steps in the README, the COROS reply shapes against the real account, and that the Home Assistant automations fire.
- **Phase 2, a personal coach across training, food and clothing: planned, this document's main subject** (sections 4 to 7). Nothing of it is built.
- **The MCP (a read-only connection for other Claude sessions to the training data) was tabled** by the athlete for now; section 5.4 records the design so it is ready.

## 2. The goal

The athlete has a mini PC (always on), Home Assistant on an HA Green, and Tailscale for remote access. They have several tightly coupled needs where today's tools do not talk to each other:

- **Training**: what structured exercise to do (this app).
- **Food and weight loss**: what to eat. Today this is a loose Claude chat that keeps informal track of data.
- **Clothing**: what to wear for the planned session and the weather.

They want one coach that sees all of it and gives joined-up guidance (for example "Tuesday: hard intervals, 3 C and windy, wear these layers, eat this before and after"), **using Claude Code on their subscription rather than the model API**, which is relatively expensive.

## 3. Decisions already reached with the athlete

1. Do **not** repackage the whole app as a Home Assistant add-on. The HA Green is weak and an add-on UI is awkward on a phone. The app on Vercel and its Supabase data stay; a service on the mini PC does the scheduled work (this is Phase 1, done).
2. Moving the whole app and its API onto the mini PC (dropping Vercel and Supabase) is an optional, later step. Only if the hybrid shows it is worth it.
3. **Couple the tools through one shared record, not through each other.** One Claude Code coach session reads the record and advises. Software computes the numbers; Claude writes and explains within them.
4. Food, weight and wardrobe move from the chat's memory into a **formal store on the mini PC** (section 5.1).
5. The read-only MCP for the training data is tabled for now.

## 4. What the app is today (facts to rely on)

- React 19 + TypeScript + Vite + Tailwind 4 + Recharts front end. Vercel serverless functions in `api/`: `coach.ts` (all AI calls; modes such as `morning_adjust`, `session_assessment`, `weekly_plan`, `edit_session`, `structure_workout`, `coros_gym_map`), `coros.ts` (COROS MCP over OAuth), `corosgym.ts` (COROS Training Hub private API for gym workouts), `intervals.ts` (Intervals.icu proxy). The `api/` files are self-contained (no relative imports), which keeps them portable.
- Data lives in **Supabase** (Postgres, auth, row-level security), with a localStorage-only mode in `src/lib/supabase.ts` (`dataService`). The schema is `supabase/schema.sql`, run by hand by the athlete, so every change needs exact SQL for them and a note on what still works until it is run.
- `athlete_state` (key/value JSON per user) is the shared small-state table the app and the home service both use. Coach and COROS settings are shared through `integration_settings`.
- Views have their own addresses (`#/training/log`, `#/today`, and so on).
- **Principle to keep:** software computes facts, gates and validation; the AI only chooses or writes inside validated limits; its output is data, never executed. Examples: `src/lib/morningCheck.ts` (`assessReadiness`, `validateEdit`: can only ease, within limits), `src/lib/corosWorkout.ts` (arguments checked against the tool's schema), `src/lib/corosGym.ts` (names checked against COROS's own list).
- **Unverified against real data**: the COROS reply shapes (`src/lib/readiness.ts` parses heuristically and keeps the raw text), the COROS gym route, and the e-bike detector's thresholds.

## 5. Phase 2: the personal coach

### 5.1 The store on the mini PC

- **SQLite file plus a thin service** (it can be the same service as Phase 1, or a sibling container). One file is easy to back up and query. The alternative, plain CSV and markdown in a git folder, lets Claude edit files directly but gets awkward for trends. Decide with the athlete; SQLite is the recommendation.
- **Claude writes through tools, not free-form edits**: `log_weight`, `log_meal`, `set_targets`, `get_weight_trend`, `get_day_summary`, and so on. Tools keep entries consistent and checked, and they are the only write path.
- **Contents**
  - *Weight log*: date, kg, source. Advice uses the **7-day trend**, computed in software, not the daily reading.
  - *Meal log*: time, description, kcal, protein, carbs, fat. Each entry is marked `estimated` or `from a label`, with a confidence.
  - *Targets*: kcal, protein, maximum rate of loss, with start dates so changes are history.
  - *Day notes*: appetite, sleep, mood in a line.
  - *Body measurements*, optional.
  - *Wardrobe*: each item with the temperature, wind and rain range it suits.
  - *Preferences and constraints*: allergies, foods the athlete will not eat, cooking time, and **any instruction from their doctor or dietitian**.
  - *Decisions log*: advice given and whether it was accepted or rejected (see 5.5).
- **Training stays in Summit/Supabase.** The coach session reads it from there rather than copying it: one source for each kind of data.
- **Migrating from the chat**: ask the existing weight-loss chat to export everything it has tracked as JSON in the agreed layout; an import script validates it; the athlete reviews before it is loaded. Anything the chat only estimated is flagged as an estimate.
- **Making logging easy** (food logging is where such tools usually fail), in order of effort: (1) describe a meal in a Claude Code session, which estimates and logs it; (2) a quick-add form or buttons on a Home Assistant dashboard; (3) a smart scale feeding Home Assistant, which logs weight with no typing.
- **Backups**: the file is on one machine, so schedule a copy elsewhere (the athlete's choice of destination) and say how to restore.

### 5.2 Weather and clothing (the easiest piece, build first)

- Inputs: the planned session (sport, duration, intensity) from Summit, the forecast for the time and place (Home Assistant's weather integration, or a free forecast service such as Open-Meteo; location from HA), and the wardrobe list.
- **A deterministic layer table in software** (temperature, wind chill, rain, intensity, duration, and whether it is a warm-up or a long exposure) picks the layers; the athlete can read and correct the rules. Claude phrases the result and covers the cases the table cannot ("start cold, you warm up in 10 minutes").
- It needs no logging from the athlete, so it shows the idea working before the harder food piece.

### 5.3 Food and weight

- Software computes the day's kcal and protein targets from the training load and the weight target, **inside hard limits** (see 5.5). Claude suggests meals and timing within them and explains why ("big session tomorrow, add carbohydrate tonight").
- A heavy training block and a deficit pull against each other. The coach must surface that as a stated tension, not quietly cut food.
- Not medical advice. The athlete's doctor or dietitian outranks the coach; those instructions live in the constraints.

### 5.4 How Claude Code sessions reach the data

- **Interactive**: a "coach" folder on the mini PC holds the store, a `CLAUDE.md` with the athlete's goals, rules and priority order (5.5), and the connections below. The athlete opens Claude Code there and asks "what should I eat and wear tomorrow?".
- **Training data (the tabled MCP)**: the other sessions need plans, load and goals. Design: a **read-only endpoint** (in the app, or on the mini PC service reachable only over Tailscale) protected by a **personal token** that can be revoked, returning **finished summaries** (CTL/ATL/form and trend, weekly TSS, this week's plan and what is done, goals, recent activities without stream data, readiness history), never keys, tokens or login details. A thin MCP server wraps it. A session in the cloud would instead need a public address and a token. The COROS MCP also gives a session sleep, HRV and recovery directly.
- **Scheduled**: `service/claudeCode.ts` already shows the pattern for headless runs: `claude -p` with no tools, a minimal environment and a subscription token from `claude setup-token`. Extend that for the daily briefing. **Run the actual `claude` command; do not extract the login token into a third-party app** (that is likely against the terms). Calls count against the subscription's usage limits, so check them before adding jobs.
- **Cost split**: keep the in-app interactive features on a cheap model through the API, and move the once-a-day synthesis to the Claude Code job.

### 5.5 Working with several guidance sources

There will be several sources of advice: the Summit training coach, the weight-loss session, Home Assistant and the watch data, Claude sessions running in different places, and the athlete's doctor or dietitian. They will disagree unless there are rules.

1. **One owner per domain, one chief.** Summit owns the training plan; the body store owns food and weight; the clothing rules own clothing. **One "coach" session composes the day** and gives the final answer. Other sessions feed facts and propose; they do not give competing final advice outside their domain.
2. **A written priority order** in `CLAUDE.md`, highest first: medical and safety limits (including the doctor's or dietitian's instructions) > injury or illness > the A-goal > the weight target > convenience. When two sources conflict, the higher one wins.
3. **Conflicts are shown, not silently resolved.** The coach writes a short "tension" item with both sides and a recommendation (for example "a deficit this week and a hard block: eat at maintenance on the two hard days").
4. **The shared record is the truth, not any chat's memory.** Every session reads current state at the start and writes changes back through the tools. A chat that "remembers" something not in the record is treated as unverified.
5. **Every piece of advice names the data and the date it used**, so stale advice is visible.
6. **Hard limits live in software, not in prompts**: a minimum daily intake, a maximum weekly loss, a maximum jump in training load, and that morning easing is only ever easier. Claude cannot override them; when a plan would break one, it flags it.
7. **Single write path.** Tools are the only way to change the store; each row carries `updated_at` and its source, so two sessions cannot silently clobber each other.
8. **A decisions log** (what was advised, accepted or rejected, and why) stops sessions from re-arguing settled questions.
9. **AI output is data.** Anything a model writes is validated before it changes a plan, a target or the store.

## 6. Working across sessions and machines

- **The cloud (browser) session** cannot reach the mini PC: it runs in Anthropic's cloud and is not on the tailnet, and no computer was connected to it. It is good for the web app, shared code, tests with mock services and PRs.
- **A session on the mini PC** is where anything touching the machine or the real accounts happens: running the service, Home Assistant, the COROS and Garmin sign-ins, notifications. To start one: SSH in over Tailscale from any device, install Claude Code there, and start it in the repository (point it at this file). The Claude Code Remote Control route can serve a folder to a cloud session, but it gives only that folder, not the network or Home Assistant, and a session on the machine is simpler.
- **Do not give the cloud session SSH access** to the mini PC (it would need a public route and a stored key).
- **The sync is the Git repository**: changes from either side travel on the same branch. Keep the connections between the two stable: the database tables, the notification message, the endpoint for summaries and the service's settings.
- Updating the service from the repository is described in `service/README.md`.

## 7. Risks and open questions

- Food logging friction is the biggest risk to Phase 2; start with the lowest-effort path and see what the athlete actually keeps up.
- Health and weight-loss advice needs the limits in 5.5 and the doctor or dietitian ahead of the coach.
- Subscription usage limits for headless runs; check before adding jobs.
- COROS OAuth tokens rotate: two refreshers (the app and the service) must not invalidate each other. Phase 1 handles this; do not regress it.
- A job that changes a plan while the athlete is not looking: keep the original, make restoring easy, and notify every time.
- Time zones: the athlete's local day decides "today"; store the zone with the settings.
- Garmin, when added, uses an unofficial library with a persistent login and MFA; treat it as best effort and keep Intervals.icu as the supported route.
- Private data (health, weight, location): keep the store on the athlete's own machine and share only summaries.
- **Open questions for the athlete**: what the weight-loss chat tracks now (weight only, or meals and measurements too) and whether they log food anywhere; which phone app receives Home Assistant notifications; SQLite versus plain files; whether to keep Supabase in the cloud (default yes); the mini PC's operating system and whether Docker is installed (Phase 1 suggests yes).

## 8. Suggested order

1. Confirm Phase 1 works end to end (README steps, real COROS replies, Home Assistant automations).
2. The store, its tools and the migration from the chat.
3. Weather and clothing.
4. The daily briefing: today's session, what to wear, what to eat, with any tensions flagged.
5. Food and weight advice within the software limits.
6. The read-only training-data connection (the tabled MCP), if another session needs it.
7. Later: Garmin, and the optional move of the whole app.

## 9. Working conventions for this repo

- Develop on a feature branch; the athlete merges PRs and deploys through Vercel (production `https://summit-training-intelligence.vercel.app`). Run `git fetch` and look at `origin/main` before pushing so unmerged work from another session is not dropped. Never force-push over work you have not read.
- In the cloud session GitHub is reached only through `gh api` (REST); GraphQL is refused.
- Run `npm run build` before each commit. Test behaviour in a browser (Playwright) with mocked `/api/*` calls, and say plainly what was not tested against real services.
- Give the athlete exact SQL for any schema change and say what still works until it is run.
