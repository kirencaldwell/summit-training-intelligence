#!/usr/bin/env python3
"""Minimal MCP server (stdio, JSON-RPC lines) exposing the coach store as tools. Standard library only."""
import json, sys, traceback
import store

S = lambda **p: {"type": "object", "properties": p}
STR, NUM = {"type": "string"}, {"type": "number"}
DATE = {"type": "string", "description": "YYYY-MM-DD; defaults to today"}
TOOLS = {
  "log_weight": (store.log_weight, "Log a body weight reading (kg).",
      {**S(kg=NUM, date=DATE, raw=STR), "required": ["kg"]}),
  "log_meal": (store.log_meal, "Log a meal. Keep the athlete's wording in description/raw. Numbers optional; set basis to 'label' only if read from a label, else 'estimate'.",
      {**S(description=STR, date=DATE, time=STR, kcal=NUM, protein_g=NUM, carbs_g=NUM, fat_g=NUM,
           basis={"type": "string", "enum": ["estimate", "label", "unknown"]}, confidence=STR, raw=STR), "required": ["description"]}),
  "log_measurement": (store.log_measurement, "Log a body measurement (e.g. waist, in cm).",
      {**S(name=STR, value=NUM, unit=STR, date=DATE, raw=STR), "required": ["name", "value"]}),
  "add_note": (store.add_note, "Save a free-text day note (appetite, sleep, mood, anything not numeric).",
      {**S(text=STR, date=DATE, kind=STR), "required": ["text"]}),
  "set_targets": (store.set_targets, "Set daily kcal/protein targets and max weekly loss, effective from start_date. Earlier targets are kept as history.",
      S(kcal=NUM, protein_g=NUM, max_loss_kg_per_week=NUM, start_date=DATE, note=STR)),
  "get_day": (store.get_day, "Everything logged for a day, with meal totals and current targets.", S(date=DATE)),
  "get_range": (store.get_range, "Entries between two dates. tables: any of weight, meals, measurements, notes, targets.",
      {**S(start=STR, end=STR, tables={"type": "array", "items": STR}), "required": ["start", "end"]}),
  "get_weight_trend": (store.weight_trend, "7-day mean vs previous 7 days, and slope in kg/week. Use this, not single readings.", S(days={"type": "integer"})),
  "get_training_summary": (store.training_summary, "Read-only Summit training data: fitness (CTL/ATL/form), today's and the next 7 days' sessions, this week's plan, last 14 days of activities, active goals. Read it before advising on food or clothing.", S()),
  "sync_gear_closet": (store.sync_gear_closet, "Mirror the athlete's gear closet (Clothing and Footwear) into the coach wardrobe. Wardrobe items come only from the closet: new items get a guessed slot (check it, fix with update_entry on table 'wardrobe'), items gone from the closet are switched off, history is kept. Run it before clothing advice if the closet may have changed.", S()),
  "list_wardrobe": (store.list_wardrobe, "Clothing items usable now (in the gear closet and active), with ids. Set include_inactive=true to see switched-off items too. Edit slot/active with update_entry, table 'wardrobe'; add or remove items in the gear app, then sync_gear_closet.", S(include_inactive={"type": "boolean"})),
  "get_forecast": (store.get_forecast, "Stored hourly forecast for a date (deg C, kph, mm).", S(date=DATE, start=STR, end=STR)),
  "get_clothing_advice": (store.clothing_advice, "What to wear for a session: forecast, a generic layer table, the athlete's wardrobe, and their past whole outfits from the most similar conditions with how each felt (lean: -2 too cold .. +2 too warm). Recommend a specific outfit from your_wardrobe (the gear closet) only; closet_gaps lists layers with nothing suitable in the closet, so say so and suggest adding gear there. Repeat what felt just right, change what was off. by_region gives, per body region (head, neck, torso, arms, hands, legs, feet), the nearest past logs: the items worn there, how that part felt, and a lean; use it to fix the part that was off without changing parts that were fine. Past lessons are one-line notes written when each outfit was logged. Give start as HH:MM (commutes: morning ~07:30, evening ~17:00; ask if unknown).",
      {**S(date=DATE, start=STR, duration_min={"type": "integer"}, sport=STR, intensity=STR, target_tss=NUM, title=STR), "required": ["duration_min"]}),
  "log_outfit": (store.log_outfit, "Record what the athlete wore, how it felt overall (too_cold, slightly_cold, just_right, slightly_warm, too_warm) and notes (e.g. which body part was cold). Use wardrobe names (items come from the gear closet; if something worn is missing, tell the athlete to add it in the gear app, then sync_gear_closet). Pass weather the athlete states (temp_c, wind_kph, rain_mm); otherwise pass start HH:MM and the forecast is used. List the items behind any discomfort (e.g. gloves when hands were cold) in problem_items. When the athlete says how separate body parts felt, pass regions {region: {items: [names], felt}} (regions: head, neck, torso, arms, hands, legs, feet); items then defaults to everything in regions. lesson: one line on what to keep or change next time. precip: none, drizzle, rain, heavy rain or snow.",
      S(items={"type": "array", "items": STR}, date=DATE, session=STR, start=STR, felt=STR, notes=STR, temp_c=NUM, wind_kph=NUM, rain_mm=NUM, problem_items={"type": "array", "items": STR}, regions={"type": "object"}, lesson=STR, precip=STR)),
  "list_outfits": (store.list_outfits, "Recent outfits worn with the weather and how they felt.", S(limit={"type": "integer"})),
  "rename_wardrobe_item": (store.rename_wardrobe_item, "Rename a wardrobe item by id; also renames it in every past outfit.",
      {**S(id={"type": "integer"}, new_name=STR), "required": ["id", "new_name"]}),
  "update_entry": (store.update_entry, "Correct a row by table and id (tables: weight, meals, measurements, notes, targets, wardrobe, outfits; lists such as outfit items may be passed as arrays). Previous value is kept in an audit table.",
      {**S(table=STR, id={"type": "integer"}, fields={"type": "object"}), "required": ["table", "id", "fields"]}),
  "delete_entry": (store.delete_entry, "Delete a row by table and id (audited).",
      {**S(table=STR, id={"type": "integer"}), "required": ["table", "id"]}),
}

def reply(id, result=None, error=None):
    m = {"jsonrpc": "2.0", "id": id}
    m["error" if error else "result"] = error or result
    sys.stdout.write(json.dumps(m) + "\n"); sys.stdout.flush()

def handle(msg):
    method, id = msg.get("method"), msg.get("id")
    if id is None: return  # notification
    if method == "initialize":
        reply(id, {"protocolVersion": msg["params"].get("protocolVersion", "2025-06-18"),
                   "capabilities": {"tools": {}}, "serverInfo": {"name": "coach-store", "version": "0.1"}})
    elif method == "tools/list":
        reply(id, {"tools": [{"name": n, "description": d, "inputSchema": s} for n, (_, d, s) in TOOLS.items()]})
    elif method == "tools/call":
        p = msg["params"]
        try:
            fn = TOOLS[p["name"]][0]
            out = fn(**(p.get("arguments") or {}))
            reply(id, {"content": [{"type": "text", "text": json.dumps(out, indent=1)}]})
        except Exception as e:
            reply(id, {"isError": True, "content": [{"type": "text", "text": f"{type(e).__name__}: {e}"}]})
    elif method == "ping": reply(id, {})
    else: reply(id, error={"code": -32601, "message": "method not found"})

for line in sys.stdin:
    if line.strip():
        try: handle(json.loads(line))
        except Exception: traceback.print_exc(file=sys.stderr)
