"""Daily briefing: today's training, what to wear, and fueling, joined up.

Software assembles every fact (sessions from Summit, forecast, clothing engine, food totals and targets, weight trend).
Claude Code (headless, no tools) only writes short tips inside those facts; its reply is parsed as data and checked.
"""
import datetime as dt, json, os, re, shutil, subprocess, tempfile
import store

CLAUDE = os.environ.get("CLAUDE_BIN") or shutil.which("claude") or os.path.expanduser("~/.local/bin/claude")

store_schema = """CREATE TABLE IF NOT EXISTS briefings(date TEXT PRIMARY KEY, created_at TEXT, facts TEXT, tips TEXT, error TEXT);"""

def _f(c): return None if c is None else round(c * 9 / 5 + 32)
def _mph(k): return None if k is None else round(k / 1.609)
def _lb(kg): return None if kg is None else round(kg / 0.45359237, 1)

def start_for(title):
    """Sessions carry no clock time; guess from the title and say it is a guess."""
    t = (title or "").lower()
    if "morning" in t: return "07:30"
    if "evening" in t or "after work" in t: return "17:00"
    if "lunch" in t: return "12:00"
    return "12:00"

def facts(date=None):
    d = store._date(date)
    summary = store.training_summary()
    day = store.get_day(d)
    trend = store.weight_trend(28)
    sessions = [s for s in summary["today"] + summary["next_7_days"] if s["date"] == d]
    tomorrow = (dt.date.fromisoformat(d) + dt.timedelta(days=1)).isoformat()
    out_sessions = []
    for s in sessions:
        start = start_for(s["title"])
        wear = store.clothing_advice(date=d, start=start, duration_min=s["minutes"], sport=s["sport"],
                                     target_tss=s.get("target_tss"), title=s["title"])
        c = wear.get("conditions") or {}
        out_sessions.append({
            "title": s["title"], "sport": s["sport"], "minutes": s["minutes"], "focus": s["focus"],
            "details": (s.get("details") or "")[:400], "target_tss": s.get("target_tss"), "status": s["status"],
            "start_assumed": start,
            "wear": {"outdoor": wear.get("outdoor"), "band": wear.get("band"), "temp_f": c.get("avg_temp_f"),
                     "wind_mph": c.get("max_wind_mph"), "rain_mm": c.get("rain_mm"), "kit": wear.get("generic_kit"),
                     "notes": wear.get("notes"), "error": wear.get("error"),
                     "advice": wear.get("advice"), "your_wardrobe": wear.get("your_wardrobe"),
                     "similar_past_outfits": wear.get("similar_past_outfits"), "lean_at_similar_conditions": wear.get("lean_at_similar_conditions"),
                     "by_region": wear.get("by_region")},
        })
    hours = [h for h in store.get_forecast(d, "06:00", "21:59")]
    weather = None
    if hours:
        weather = {"min_f": _f(min(h["temp_c"] for h in hours)), "max_f": _f(max(h["temp_c"] for h in hours)),
                   "wind_max_mph": _mph(max(h["wind_kph"] for h in hours)), "rain_mm": round(sum(h["precip_mm"] or 0 for h in hours), 1)}
    t = day["targets"] or {}
    tot = day["meal_totals"]
    with store.conn() as c:
        constraints = [r["text"] for r in c.execute("SELECT text FROM notes WHERE kind IN ('constraint','goal') ORDER BY id DESC LIMIT 8")]
    fit = summary.get("fitness") or {}
    return {
        "date": d, "now_local": dt.datetime.now(store.TZ).strftime("%H:%M"), "sessions": out_sessions,
        "tomorrow": [{"title": s["title"], "minutes": s["minutes"], "target_tss": s.get("target_tss")}
                     for s in summary["next_7_days"] if s["date"] == tomorrow],
        "weather": weather,
        "food": {"target_kcal": t.get("kcal"), "target_protein_g": t.get("protein_g"), "max_loss_kg_per_week": t.get("max_loss_kg_per_week"),
                 "so_far_kcal": tot["kcal"], "so_far_protein_g": tot["protein_g"], "meals_logged": len(day["meals"]),
                 "meals_eaten": [{"time": m["time"], "what": (m["description"] or "")[:90],
                                  "kcal": m["kcal"], "protein_g": m["protein_g"]} for m in day["meals"]]},
        "weight": {"mean_7d_lb": _lb(trend.get("mean_last_7d")), "slope_lb_per_week": None if trend.get("slope_kg_per_week") is None
                   else round(trend["slope_kg_per_week"] / 0.45359237, 2), "days_with_data": trend.get("days_with_data")},
        "fitness": {"ctl": fit.get("ctl"), "atl": fit.get("atl"), "form_tsb": fit.get("form_tsb")},
        "constraints": constraints,
    }

PROMPT = """You are the athlete's coach writing a short daily briefing for a phone dashboard. Use ONLY the facts in the JSON below;
do not invent sessions, weather, or numbers. Temperatures are deg F, wind mph. Session start times are guesses (start_assumed).
Rules: food advice must stay within the targets (never suggest eating below target_kcal on training days; never suggest losing faster than
max_loss_kg_per_week). Not medical advice; constraints in the facts outrank you. If training load and the calorie target pull against
each other, say so in "tensions" with a recommendation. Clothing: recommend a specific outfit for each outdoor session from your_wardrobe. Anchor on similar_past_outfits (nearest first; whole
outfits with how they felt): repeat one that felt just right; if similar outfits were too warm (lean > 0), drop or swap the layer named in
problem_items/notes; if too cold, add or swap warmer. by_region shows, per body part, what was worn there in similar weather and how that part felt:
fix only the parts that were off (e.g. warmer gloves if hands were cold, keep the torso if it was just right). Name the past outfit you based it on in a few words. Use the generic kit only when there
is no history. Indoor sessions need no clothing advice.
Be concrete and brief: each string at most 200 characters.
Reply with ONLY this JSON object:
{"headline": "one sentence for the day",
 "training": ["up to 3 short notes about executing today's sessions"],
 "wear": [{"session": "exact session title", "advice": "what to wear"}],
 "fueling": ["up to 4 short tips: before/after sessions, protein spread, what's left today, tonight for tomorrow"],
 "tensions": ["0-2 items, only if there is a real conflict"]}
FACTS:
"""

def _clean_list(v, n):
    if not isinstance(v, list): return []
    return [str(x).strip()[:260] for x in v if isinstance(x, str) and x.strip()][:n]

def write_tips(f):
    cmd = [CLAUDE, "-p", PROMPT + json.dumps(f), "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]
    if os.environ.get("COACH_MODEL"): cmd += ["--model", os.environ["COACH_MODEL"]]
    with tempfile.TemporaryDirectory() as cwd:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=240)
    if r.returncode != 0: raise ValueError(f"Claude Code failed: {(r.stderr or r.stdout).strip()[:200]}")
    m = re.search(r"\{.*\}", r.stdout, re.S)
    if not m: raise ValueError("no JSON in the reply")
    raw = json.loads(m.group(0))
    titles = {s["title"] for s in f["sessions"]}
    wear = [{"session": w["session"], "advice": str(w.get("advice", "")).strip()[:300]}
            for w in (raw.get("wear") or []) if isinstance(w, dict) and w.get("session") in titles and w.get("advice")]
    return {"headline": str(raw.get("headline", "")).strip()[:220], "training": _clean_list(raw.get("training"), 3),
            "wear": wear, "fueling": _clean_list(raw.get("fueling"), 4), "tensions": _clean_list(raw.get("tensions"), 2)}

def refresh(date=None):
    f = facts(date)
    tips, err = None, None
    try: tips = write_tips(f)
    except Exception as e: err = f"{type(e).__name__}: {e}"[:300]
    with store.conn() as c:
        c.executescript(store_schema)
        c.execute("INSERT OR REPLACE INTO briefings VALUES(?,?,?,?,?)", (f["date"], store.now(), json.dumps(f), json.dumps(tips), err))
    return get(f["date"])

def get(date=None):
    d = store._date(date)
    with store.conn() as c:
        c.executescript(store_schema)
        r = c.execute("SELECT * FROM briefings WHERE date=?", (d,)).fetchone()
    if not r:
        return {"date": d, "created_at": None, "facts": facts(d), "tips": None, "error": "not written yet today"}
    return {"date": d, "created_at": r["created_at"], "facts": json.loads(r["facts"]), "tips": json.loads(r["tips"]) if r["tips"] else None, "error": r["error"]}
