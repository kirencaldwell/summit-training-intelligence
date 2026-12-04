# Outfit Log (Home Assistant add-on)

A sidebar panel (admins only) with a body map: tap a region, pick the gear-closet items worn there, say how that part
felt, add the weather (or fill it from the forecast) and submit. The add-on forwards the log to the coach API on the
mini PC, where Claude Code processes it and the store saves it (see `coach/outfits.py`).

Deploy (local app on the HA Green):
1. Copy `coach_outfit/` to `/local_apps/coach_outfit` on the Green (SSH add-on).
2. `ha store reload`, then `ha apps install local_coach_outfit` (first time) or `ha apps rebuild local_coach_outfit` after changes
   (bump `version` in config.yaml so the Supervisor notices).
3. Set the options `coach_url` and `coach_token` (the token in `~/coach-data/token` on the mini PC; it stays in the add-on's
   options and never reaches the browser), turn on "Show in sidebar", start it.

The add-on only answers the Supervisor's ingress proxy and only forwards `/api/outfit/*`.
