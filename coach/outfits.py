"""Outfit logs from the body-map logger (the "Outfit Log" Home Assistant add-on).

Flow: the add-on posts {date, start, session, regions: {region: {items, felt}}, weather, notes}. Software checks it (items must be
gear-closet names, known regions and feelings) and queues it. Claude Code (headless, no tools) then reads the log and returns only
data: the overall feeling, which items caused discomfort, and a one-line lesson. Software validates that reply and writes the outfit.
If Claude fails, the outfit is still saved with a feeling worked out in software, and the error is reported.
"""
import datetime as dt, json, re, threading
import store

PROMPT = """You process one outfit log from an athlete's body-map logger. Software already checked the items against their gear
closet. Judge it and write the lesson. Reply with ONLY this JSON object:
{"overall_felt": "too_cold|slightly_cold|just_right|slightly_warm|too_warm" or null,
 "problem_items": ["exact item names from the log that caused the discomfort"],
 "lesson": "one sentence, max 200 characters: what to keep or change next time in these conditions, naming items and body parts",
 "summary": "max 160 characters: plain recap of what was worn and how it felt"}
Rules: overall_felt follows the torso most, then the other regions; null only if no region has a feeling. A region that was too cold
or too warm points at the items worn there; items in just-right regions are not problems. If parts disagree (hot torso, cold hands),
say both in the lesson. Use only the facts given (temperatures in deg F, wind in mph). past_at_similar_conditions shows earlier logs:
mention one only if it really helps (e.g. "also too warm on 12/2 at 44F").
LOG:
"""

def _f(c): return None if c is None else round(c * 9 / 5 + 32)
def _mph(k): return None if k is None else round(k / 1.609)

def context(date=None):
    """What the logger needs to draw its form: closet items, regions, today's sessions, the time now."""
    d = store._date(date)
    sessions = []
    try:
        s = store.training_summary()
        sessions = [x["title"] for x in s.get("today", []) if x.get("date") == d]
        sessions += [a["title"] for a in s.get("last_14_days", []) if a.get("date") == d and a["title"] not in sessions]
    except Exception:
        pass
    wardrobe = [{"name": w["name"], "slot": w["slot"], "notes": w["notes"]} for w in store.list_wardrobe()]
    return {"date": d, "now": dt.datetime.now(store.TZ).strftime("%H:%M"), "regions": store.REGIONS, "region_slots": store.REGION_SLOTS,
            "felt": ["too_cold", "slightly_cold", "just_right", "slightly_warm", "too_warm"], "precip": list(store.PRECIP),
            "wardrobe": wardrobe, "sessions": sessions[:8]}

def forecast_at(date, time):
    if not re.fullmatch(r"\d{2}:\d{2}", time or ""): raise ValueError("time must look like 07:30")
    rows = store.get_forecast(store._date(date), time, time)
    if not rows: return {"found": False}
    r = rows[0]
    precip = "none" if not r["precip_mm"] else "drizzle" if r["precip_mm"] < 1 else "rain" if r["precip_mm"] < 5 else "heavy rain"
    return {"found": True, "temp_f": _f(r["temp_c"]), "wind_mph": _mph(r["wind_kph"]), "precip": precip, "hour": r["hour"]}

def _check(p):
    """The submission as it will be processed; raises ValueError for anything malformed."""
    if not isinstance(p, dict): raise ValueError("body must be an object")
    d = store._date(p.get("date"))
    start = p.get("start") or None
    if start and not re.fullmatch(r"\d{2}:\d{2}", start): raise ValueError("start must look like 07:30")
    wx = p.get("weather") or {}
    temp_f = None if wx.get("temp_f") in (None, "") else store._num(wx["temp_f"], "temp_f", -40, 120)
    wind = None if wx.get("wind_mph") in (None, "") else store._num(wx["wind_mph"], "wind_mph", 0, 120)
    precip = wx.get("precip") or None
    if precip and precip not in store.PRECIP: raise ValueError(f"precip must be one of {list(store.PRECIP)}")
    session = str(p.get("session") or "").strip()[:80] or None
    missing = [n for n, v in (("what you were doing (session)", session), ("temperature", temp_f), ("wind", wind), ("precipitation", precip)) if v is None]
    if missing: raise ValueError("fill in " + ", ".join(missing) + " before submitting")
    return {"date": d, "start": start, "session": session,
            "regions": store.clean_regions(p.get("regions")), "weather": {"temp_f": temp_f, "wind_mph": wind, "precip": precip},
            "notes": (str(p.get("notes") or "").strip()[:300] or None)}

def submit(payload):
    p = _check(payload)
    sid = store.add_submission(p)
    threading.Thread(target=process, args=(sid,), daemon=True).start()
    return {"submission_id": sid, "status": "processing"}

def _software_felt(regions):
    if regions.get("torso", {}).get("felt"): return regions["torso"]["felt"]
    scores = [store.FEEL_SCORE[r["felt"]] for r in regions.values() if r.get("felt")]
    if not scores: return None
    m = round(sum(scores) / len(scores))
    return {v: k for k, v in store.FEEL_SCORE.items()}[m]

run_claude = None   # set by http_server (one place builds the headless Claude Code command)

def process(sid):
    try:
        sub = store.get_submission(sid); p = sub["payload"]
        wx = dict(p["weather"])
        if wx["temp_f"] is None and p["start"]:    # unstated weather: the forecast stored for that hour
            f = forecast_at(p["date"], p["start"])
            if f["found"]:
                wx = {"temp_f": f["temp_f"], "wind_mph": wx["wind_mph"] if wx["wind_mph"] is not None else f["wind_mph"],
                      "precip": wx["precip"] or f["precip"], "from_forecast": True}
        temp_c = None if wx["temp_f"] is None else (wx["temp_f"] - 32) * 5 / 9
        wind_kph = None if wx["wind_mph"] is None else wx["wind_mph"] * 1.609344
        past = store.region_history(temp_c, wind_kph, None if not wx.get("precip") else wx["precip"] != "none") if temp_c is not None else {}
        log = {**p, "weather": wx, "past_at_similar_conditions": past}
        items = [i for r in p["regions"].values() for i in r["items"]]
        felt, problems, lesson, summary, err = _software_felt(p["regions"]), [], None, None, None
        try:
            raw = run_claude(PROMPT + json.dumps(log), timeout=180)
            if raw.get("overall_felt") in store.FELT or raw.get("overall_felt") is None:
                felt = raw.get("overall_felt") or felt
            problems = [i for i in (raw.get("problem_items") or []) if i in items]
            lesson = str(raw.get("lesson") or "").strip()[:300] or None
            summary = str(raw.get("summary") or "").strip()[:200] or None
        except Exception as e:
            err = f"Claude could not process it ({type(e).__name__}); saved with the feeling worked out in software"
        notes = p["notes"]
        if wx.get("from_forecast"): notes = ((notes + " | ") if notes else "") + "weather from forecast"
        row = store.log_outfit(None, p["date"], p["session"], p["start"], felt, notes, "body-logger",
                               temp_c, wind_kph, None, problems, p["regions"], lesson, wx.get("precip"))
        result = {"outfit_id": row["id"], "overall_felt": felt, "problem_items": problems, "lesson": lesson, "summary": summary,
                  "weather": wx, "items": row["items"]}
        store.finish_submission(sid, "done" if not err else "saved_without_claude", result, err, row["id"])
    except Exception as e:
        store.finish_submission(sid, "error", None, f"{type(e).__name__}: {e}"[:300])

def resume_pending():
    """Submissions left 'processing' by a restart are processed again."""
    with store.conn() as c:
        ids = [r["id"] for r in c.execute("SELECT id FROM outfit_submissions WHERE status='processing'")]
    for sid in ids: threading.Thread(target=process, args=(sid,), daemon=True).start()

def history(limit=12):
    rows = store.list_outfits(limit)
    return {"outfits": [{"id": o["id"], "date": o["date"], "start": o["start"], "session": o["session"], "felt": o["felt"],
                         "temp_f": _f(o["temp_c"]), "wind_mph": _mph(o["wind_kph"]), "precip": o.get("precip"),
                         "regions": o["regions"], "items": o["items"], "problem_items": o["problem_items"],
                         "lesson": o.get("lesson"), "notes": o["notes"]} for o in rows],
            "feel_history": [{"d": r["date"], "s": r["score"]} for r in store.feel_history(30)]}
