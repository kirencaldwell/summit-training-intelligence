"""SQLite store for weight, meals, measurements, notes and targets.

Raw text is always kept; structured numbers are optional and flagged as estimated or from a label.
All writes go through the functions here (and the MCP tools that wrap them).
"""
import contextlib, json, os, sqlite3, datetime as dt
from zoneinfo import ZoneInfo

TZ = ZoneInfo(os.environ.get("COACH_TZ", "America/Los_Angeles"))  # the athlete's local day decides 'today'

DB_PATH = os.environ.get("COACH_DB", os.path.expanduser("~/coach-data/coach.db"))

SCHEMA = """
CREATE TABLE IF NOT EXISTS weight(id INTEGER PRIMARY KEY, date TEXT NOT NULL, kg REAL NOT NULL, raw TEXT, source TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS meals(id INTEGER PRIMARY KEY, date TEXT NOT NULL, time TEXT, description TEXT NOT NULL,
  kcal REAL, protein_g REAL, carbs_g REAL, fat_g REAL, basis TEXT DEFAULT 'estimate', confidence TEXT,
  raw TEXT, source TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS measurements(id INTEGER PRIMARY KEY, date TEXT NOT NULL, name TEXT NOT NULL, value REAL NOT NULL,
  unit TEXT, raw TEXT, source TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, date TEXT NOT NULL, kind TEXT, text TEXT NOT NULL, source TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS targets(id INTEGER PRIMARY KEY, start_date TEXT NOT NULL, kcal REAL, protein_g REAL,
  max_loss_kg_per_week REAL, note TEXT, source TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS forecast(hour TEXT PRIMARY KEY, temp_c REAL, wind_kph REAL, precip_mm REAL, precip_prob REAL, updated_at TEXT);
CREATE TABLE IF NOT EXISTS wardrobe(id INTEGER PRIMARY KEY, name TEXT NOT NULL, slot TEXT NOT NULL, min_c REAL, max_c REAL,
  waterproof INTEGER DEFAULT 0, windproof INTEGER DEFAULT 0, notes TEXT, source TEXT, updated_at TEXT,
  gear_id TEXT, active INTEGER DEFAULT 1, in_closet INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS outfits(id INTEGER PRIMARY KEY, date TEXT NOT NULL, session TEXT, start TEXT, items TEXT NOT NULL,
  felt TEXT, notes TEXT, temp_c REAL, wind_kph REAL, rain_mm REAL, source TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at TEXT, action TEXT, tbl TEXT, row_id INTEGER, before TEXT);
CREATE TABLE IF NOT EXISTS outfit_submissions(id INTEGER PRIMARY KEY, created_at TEXT, payload TEXT NOT NULL, status TEXT NOT NULL,
  result TEXT, error TEXT, outfit_id INTEGER, updated_at TEXT);
"""
TABLES = {"weight", "meals", "measurements", "notes", "targets", "wardrobe", "outfits"}
BASIS = {"estimate", "label", "unknown"}

def now(): return dt.datetime.now(TZ).isoformat(timespec="seconds")
def today(): return dt.datetime.now(TZ).date().isoformat()

@contextlib.contextmanager
def conn():
    # sqlite3's own `with` only commits; it never closes, so a long-running server leaked one file per request.
    c = _open()
    try:
        with c: yield c
    finally:
        c.close()

def _open():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    c = sqlite3.connect(DB_PATH)
    c.row_factory = sqlite3.Row
    c.executescript(SCHEMA)
    have = {r["name"] for r in c.execute("PRAGMA table_info(outfits)")}
    for col in ("problem_items", "regions", "lesson", "precip"):
        if col not in have: c.execute(f"ALTER TABLE outfits ADD COLUMN {col} TEXT")
    have = {r["name"] for r in c.execute("PRAGMA table_info(wardrobe)")}
    for col, ddl in (("gear_id", "TEXT"), ("active", "INTEGER DEFAULT 1"), ("in_closet", "INTEGER DEFAULT 1")):
        if col not in have: c.execute(f"ALTER TABLE wardrobe ADD COLUMN {col} {ddl}")
    return c

def _date(d):
    if not d: return today()
    dt.date.fromisoformat(d)  # raises on bad input
    return d

def _num(v, name, lo, hi):
    if v is None: return None
    v = float(v)
    if not (lo <= v <= hi): raise ValueError(f"{name}={v} outside {lo}..{hi}")
    return v

def _insert(table, row):
    row["updated_at"] = now()
    with conn() as c:
        cur = c.execute(f"INSERT INTO {table}({','.join(row)}) VALUES({','.join('?'*len(row))})", list(row.values()))
        return {"id": cur.lastrowid, "table": table, **row}

def log_weight(kg, date=None, raw=None, source="chat"):
    return _insert("weight", dict(date=_date(date), kg=_num(kg, "kg", 25, 400), raw=raw, source=source))

def log_meal(description, date=None, time=None, kcal=None, protein_g=None, carbs_g=None, fat_g=None,
             basis="estimate", confidence=None, raw=None, source="chat"):
    if not description: raise ValueError("description required")
    if basis not in BASIS: raise ValueError(f"basis must be one of {sorted(BASIS)}")
    return _insert("meals", dict(date=_date(date), time=time, description=description,
        kcal=_num(kcal, "kcal", 0, 6000), protein_g=_num(protein_g, "protein_g", 0, 400),
        carbs_g=_num(carbs_g, "carbs_g", 0, 800), fat_g=_num(fat_g, "fat_g", 0, 400),
        basis=basis, confidence=confidence, raw=raw, source=source))

def log_measurement(name, value, unit="cm", date=None, raw=None, source="chat"):
    return _insert("measurements", dict(date=_date(date), name=name.strip().lower(),
        value=_num(value, "value", 0, 1000), unit=unit, raw=raw, source=source))

def add_note(text, date=None, kind=None, source="chat"):
    return _insert("notes", dict(date=_date(date), kind=kind, text=text, source=source))

def set_targets(kcal=None, protein_g=None, max_loss_kg_per_week=None, start_date=None, note=None, source="chat"):
    return _insert("targets", dict(start_date=_date(start_date), kcal=_num(kcal, "kcal", 800, 6000),
        protein_g=_num(protein_g, "protein_g", 0, 400),
        max_loss_kg_per_week=_num(max_loss_kg_per_week, "max_loss_kg_per_week", 0, 1.5), note=note, source=source))

def _rows(c, sql, args=()): return [dict(r) for r in c.execute(sql, args)]

def get_day(date=None):
    d = _date(date)
    with conn() as c:
        meals = _rows(c, "SELECT * FROM meals WHERE date=? ORDER BY id", (d,))
        tot = {k: round(sum(m[k] or 0 for m in meals), 1) for k in ("kcal", "protein_g", "carbs_g", "fat_g")}
        return {"date": d, "weight": _rows(c, "SELECT * FROM weight WHERE date=?", (d,)), "meals": meals,
                "meal_totals": tot, "meals_without_kcal": sum(1 for m in meals if m["kcal"] is None),
                "measurements": _rows(c, "SELECT * FROM measurements WHERE date=?", (d,)),
                "notes": _rows(c, "SELECT * FROM notes WHERE date=?", (d,)), "targets": current_targets(c, d)}

def current_targets(c, d):
    r = c.execute("SELECT * FROM targets WHERE start_date<=? ORDER BY start_date DESC, id DESC LIMIT 1", (d,)).fetchone()
    return dict(r) if r else None

def get_range(start, end, tables=None):
    _date(start); _date(end)
    out = {}
    with conn() as c:
        for t in (tables or ["weight", "meals", "measurements", "notes"]):
            if t not in TABLES: raise ValueError(f"unknown table {t}")
            col = "start_date" if t == "targets" else "date"
            out[t] = _rows(c, f"SELECT * FROM {t} WHERE {col} BETWEEN ? AND ? ORDER BY {col}, id", (start, end))
    return out

def weight_trend(days=28):
    """Daily mean per date; 7-day mean now vs 7 days earlier; slope (kg/week) by least squares over `days`."""
    since = (dt.date.fromisoformat(today()) - dt.timedelta(days=days)).isoformat()
    with conn() as c:
        rows = _rows(c, "SELECT date, AVG(kg) kg FROM weight WHERE date>=? GROUP BY date ORDER BY date", (since,))
    if not rows: return {"days_with_data": 0}
    xs = [(dt.date.fromisoformat(r["date"]) - dt.date.fromisoformat(today())).days for r in rows]
    ys = [r["kg"] for r in rows]
    def mean_between(a, b):
        v = [r["kg"] for r, x in zip(rows, xs) if a <= x <= b]
        return round(sum(v) / len(v), 2) if v else None
    out = {"days_with_data": len(rows), "latest": rows[-1], "mean_last_7d": mean_between(-6, 0),
           "mean_prev_7d": mean_between(-13, -7), "slope_kg_per_week": None}
    n = len(xs)
    if n >= 4 and max(xs) - min(xs) >= 6:
        mx, my = sum(xs) / n, sum(ys) / n
        out["slope_kg_per_week"] = round(7 * sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sum((x - mx) ** 2 for x in xs), 2)
    else:
        out["note"] = "too little data for a slope"
    return out

def update_entry(table, id, fields):
    if table not in TABLES: raise ValueError("unknown table")
    with conn() as c:
        cols = [r["name"] for r in c.execute(f"PRAGMA table_info({table})")]
        bad = [k for k in fields if k not in cols or k in ("id", "updated_at")]
        if bad or not fields: raise ValueError(f"bad fields {bad}")
        before = c.execute(f"SELECT * FROM {table} WHERE id=?", (id,)).fetchone()
        if not before: raise ValueError("no such row")
        c.execute("INSERT INTO audit(at,action,tbl,row_id,before) VALUES(?,?,?,?,?)", (now(), "update", table, id, json.dumps(dict(before))))
        vals = [json.dumps(v) if isinstance(v, list) else v for v in fields.values()]
        c.execute(f"UPDATE {table} SET {','.join(k+'=?' for k in fields)}, updated_at=? WHERE id=?", [*vals, now(), id])
        out = dict(c.execute(f"SELECT * FROM {table} WHERE id=?", (id,)).fetchone())
    return out

def delete_entry(table, id):
    if table not in TABLES: raise ValueError("unknown table")
    with conn() as c:
        before = c.execute(f"SELECT * FROM {table} WHERE id=?", (id,)).fetchone()
        if not before: raise ValueError("no such row")
        c.execute("INSERT INTO audit(at,action,tbl,row_id,before) VALUES(?,?,?,?,?)", (now(), "delete", table, id, json.dumps(dict(before))))
        c.execute(f"DELETE FROM {table} WHERE id=?", (id,))
    out = {"deleted": dict(before)}
    return out

def training_summary(url=None):
    """Read-only training summary from the home service (it holds the Supabase access; the coach never does)."""
    import urllib.request
    url = url or os.environ.get("SUMMIT_SUMMARY_URL", "http://127.0.0.1:8787/summary")
    try:
        with urllib.request.urlopen(url, timeout=30) as r:
            return json.load(r)
    except Exception as e:
        raise ValueError(f"training summary unavailable ({type(e).__name__}: {e}); is the summit-coach service running?")


# ---------------------------------------------------------------- weather and clothing
SLOTS = ["head", "neck", "base", "mid", "outer", "hands", "legs", "feet", "other"]

def add_wardrobe_item(name, slot, min_c=None, max_c=None, waterproof=False, windproof=False, notes=None, source="chat"):
    if slot not in SLOTS: raise ValueError(f"slot must be one of {SLOTS}")
    return _insert("wardrobe", dict(name=name, slot=slot, min_c=_num(min_c, "min_c", -50, 50), max_c=_num(max_c, "max_c", -50, 60),
        waterproof=int(bool(waterproof)), windproof=int(bool(windproof)), notes=notes, source=source))

def list_wardrobe(include_inactive=False):
    """Items the coach may use: in the gear closet and not switched off. include_inactive=True shows everything."""
    where = "" if include_inactive else "WHERE active=1 AND in_closet=1"
    with conn() as c: return _rows(c, f"SELECT * FROM wardrobe {where} ORDER BY slot, min_c, id")

# ---------------------------------------------------------------- gear closet sync
# First guess only: `slot`, `active` and the flags can be corrected afterwards with update_entry (table 'wardrobe').
_SLOT_RULES = [("hands", ("glove", "mitt")), ("feet", ("sock", "gaiter", "boot", "shoe", "crampon")),
               ("neck", ("buff", "neck")), ("head", ("hat", "cap", "beanie", "helmet", "balaclava", "headband")),
               ("legs", ("pants", "bibs", "tights", "shorts", "trousers", "knicker")), ("base", ("shirt", "tee", "jersey", "base layer")),
               ("outer", ("jacket", "hoodie", "poncho", "shell", "parka", "puffy", "down", "ghost whisperer", "vest")),
               ("mid", ("r1", "fleece", "sweater", "midlayer"))]

def guess_slot(text, category=None):
    t = (text or "").lower()
    for slot, keys in _SLOT_RULES:
        if any(k in t for k in keys): return slot
    return "feet" if category == "Footwear" else "other"

def sync_gear_closet():
    """Fetch the gear closet (read-only connector, see gear.py) and mirror it into the wardrobe."""
    import gear
    return sync_gear(gear.fetch_items())

def sync_gear(items):
    """Make the wardrobe mirror the gear closet. items: [{gear_id, name, description}] (see gear.fetch_items).
    Match by gear_id, else by name (links an existing item and keeps its outfit history). New items get a guessed slot.
    Items gone from the closet, and old items that never were in it, are switched off (in_closet=0), never deleted."""
    if not isinstance(items, list): raise ValueError("items must be a list")
    added, linked, renamed, unchanged = [], [], [], 0
    with conn() as c:
        rows = _rows(c, "SELECT * FROM wardrobe")
        by_gid = {r["gear_id"]: r for r in rows if r["gear_id"]}
        by_name = {r["name"].lower(): r for r in rows if not r["gear_id"]}
        seen = set(); renames = []
        counts = {}
        for it in items: counts[str(it["name"]).strip().lower()] = counts.get(str(it["name"]).strip().lower(), 0) + 1
        for it in items:
            gid, name, desc = str(it["gear_id"]), str(it["name"]).strip()[:60], it.get("description")
            if counts[name.lower()] > 1 and desc: name = f"{name} ({desc})"[:60]   # same name twice in the closet: tell them apart
            text = f"{name} {desc or ''}"
            r = by_gid.get(gid) or by_name.pop(name.lower(), None)
            seen.add(gid)
            if r:
                if not r["gear_id"]: linked.append(name)
                else: unchanged += 1
                if r["name"] != name and r["gear_id"] == gid:
                    others = c.execute("SELECT 1 FROM wardrobe WHERE lower(name)=lower(?) AND id!=?", (name, r["id"])).fetchone()
                    if not others: renames.append((r["id"], name)); renamed.append(f"{r['name']} -> {name}")
                c.execute("UPDATE wardrobe SET gear_id=?, in_closet=1, updated_at=? WHERE id=?", (gid, now(), r["id"]))
            else:
                low = text.lower()
                other_people = any(k in low for k in ("toddler", "women", "kid", "child", "crampon"))   # not the athlete's clothing
                c.execute("INSERT INTO wardrobe(name,slot,waterproof,windproof,notes,source,updated_at,gear_id,active,in_closet) VALUES(?,?,?,?,?,?,?,?,?,1)",
                          (name, guess_slot(text, it.get("category")), int(any(k in low for k in ("rain", "poncho", "waterproof"))),
                           int(any(k in low for k in ("wind", "softshell", "shell", "ghost whisperer"))), desc, "gear", now(), gid, 0 if other_people else 1))
                added.append(name)
        gone = []
        for r in rows:
            if r["in_closet"] and (r["gear_id"] and r["gear_id"] not in seen or not r["gear_id"] and r["name"].lower() in by_name):
                gone.append(r["name"]); c.execute("UPDATE wardrobe SET in_closet=0, updated_at=? WHERE id=?", (now(), r["id"]))
    for i, n in renames: rename_wardrobe_item(i, n)
    return {"closet_items": len(items), "added": added, "linked_existing": linked, "renamed": renamed, "unchanged": unchanged,
            "switched_off_not_in_closet": gone}

_F = {"imperial": (lambda t: (t - 32) * 5 / 9, lambda w: w * 1.609344, lambda p: p * 25.4),
      "metric": (lambda t: t, lambda w: w, lambda p: p)}

def push_forecast(hours, units="imperial"):
    """hours: [{datetime (ISO, any tz), temperature, wind_speed, precipitation, precipitation_probability}] in `units`."""
    if units not in _F: raise ValueError("units must be imperial or metric")
    ft, fw, fp = _F[units]
    if not isinstance(hours, list) or not 1 <= len(hours) <= 400: raise ValueError("hours must be a list of 1-400 items")
    n = 0
    with conn() as c:
        for h in hours:
            t = dt.datetime.fromisoformat(str(h["datetime"]).replace("Z", "+00:00"))
            local = t.astimezone(TZ) if t.tzinfo else t
            key = local.strftime("%Y-%m-%dT%H:00")
            c.execute("INSERT OR REPLACE INTO forecast VALUES(?,?,?,?,?,?)", (key,
                _num(ft(float(h["temperature"])), "temp", -60, 60), _num(fw(float(h.get("wind_speed") or 0)), "wind", 0, 250),
                _num(fp(float(h.get("precipitation") or 0)), "precip", 0, 500), _num(h.get("precipitation_probability"), "prob", 0, 100), now()))
            n += 1
        c.execute("DELETE FROM forecast WHERE hour < ?", ((dt.datetime.now(TZ).replace(tzinfo=None) - dt.timedelta(days=2)).strftime("%Y-%m-%dT%H:00"),))
    return {"stored": n}

def get_forecast(date=None, start="00:00", end="23:59"):
    d = _date(date)
    with conn() as c:
        return _rows(c, "SELECT * FROM forecast WHERE hour BETWEEN ? AND ? ORDER BY hour", (f"{d}T{start[:2]}:00", f"{d}T{end[:2]}:59"))

# Kit by comfort temperature (deg C, i.e. how it should feel once warmed up). Edit these rows to change the advice.
BANDS = [  # (min comfort C, label, {slot: generic item})
  (24, "hot",   {"base": "none or light sleeveless", "mid": "short-sleeve jersey/tee", "legs": "shorts", "hands": "none", "head": "cap or sunglasses", "feet": "light socks"}),
  (18, "warm",  {"base": "none", "mid": "short-sleeve jersey/tee", "legs": "shorts", "hands": "none", "head": "cap", "feet": "light socks"}),
  (13, "mild",  {"base": "light short-sleeve base", "mid": "short-sleeve jersey + arm warmers or light vest", "legs": "shorts or knee warmers", "hands": "light gloves optional", "feet": "regular socks"}),
  (8,   "cool", {"base": "long-sleeve base", "mid": "long-sleeve jersey or light jacket", "legs": "tights or knickers", "hands": "light gloves", "head": "ear band or thin cap", "feet": "thicker socks"}),
  (3,   "cold", {"base": "thermal long-sleeve base", "mid": "thermal jersey + wind jacket", "legs": "thermal tights", "hands": "insulated gloves", "head": "thermal cap or ear cover", "neck": "buff", "feet": "wool socks, overshoes if riding"}),
  (-99, "very cold", {"base": "thermal base", "mid": "insulating mid layer", "outer": "winter shell", "legs": "winter tights", "hands": "winter gloves or mitts", "head": "balaclava", "neck": "neck gaiter", "feet": "wool socks + overshoes or winter boots"}),
]
WARMUP = {"easy": 3.0, "moderate": 6.0, "hard": 9.0}   # deg C your own heat adds once warmed up

def feels_like_c(temp_c, wind_kph, speed_kph=0.0):
    v = wind_kph + speed_kph  # apparent wind on you
    if temp_c <= 10 and v > 4.8:
        return 13.12 + 0.6215 * temp_c - 11.37 * v ** 0.16 + 0.3965 * temp_c * v ** 0.16
    return temp_c

def intensity_from(target_tss=None, minutes=None, intensity=None):
    if intensity: 
        if intensity not in WARMUP: raise ValueError("intensity must be easy, moderate or hard")
        return intensity
    if target_tss and minutes:
        i = (target_tss / (minutes / 60) / 100) ** 0.5  # TSS = hours * IF^2 * 100
        return "easy" if i < 0.65 else "moderate" if i < 0.82 else "hard"
    return "moderate"

def clothing_advice(date=None, start="08:00", duration_min=60, sport="cycling", intensity=None, target_tss=None, title=None):
    d = _date(date)
    hh, mm = int(start[:2]), int(start[3:5] or 0)
    first = dt.datetime.fromisoformat(f"{d}T{hh:02d}:00")
    last = first + dt.timedelta(hours=(mm + duration_min) // 60)
    rows = get_forecast(d, f"{hh:02d}:00", f"{min(last.hour, 23):02d}:59") if last.date() == first.date() else get_forecast(d, f"{hh:02d}:00")
    out = {"date": d, "start": start, "duration_min": duration_min, "sport": sport, "session": title}
    if sport in ("zwift", "workout") and not any(w in (title or "").lower() for w in ("commute", "ride", "run", "hike", "ski", "outdoor")):
        return {**out, "outdoor": False, "advice": "Looks indoor: dress for the room, no weather layers needed."}
    if not rows:
        return {**out, "outdoor": True, "error": "no forecast stored for that time; HA pushes it every 30 minutes (check the automation)"}
    temp = sum(r["temp_c"] for r in rows) / len(rows); wind = max(r["wind_kph"] for r in rows)
    rain_mm = sum(r["precip_mm"] or 0 for r in rows); prob = max((r["precip_prob"] or 0) for r in rows)
    speed = 22.0 if sport == "cycling" else 0.0
    inten = intensity_from(target_tss, duration_min, intensity)
    feels = feels_like_c(min(r["temp_c"] for r in rows) * 0.5 + temp * 0.5, wind, speed)
    wet = prob >= 50 or rain_mm >= 0.5
    comfort = feels + WARMUP[inten] - (2 if wet else 0)
    label, kit = next((l, k) for lo, l, k in BANDS if comfort >= lo)
    notes = []
    if wet: notes.append((f"rain likely ({int(prob)}%)" if prob >= 50 else f"rain in the forecast (~{rain_mm:.1f} mm)") + ": waterproof or water-resistant shell, and keep spare dry gloves/socks if the ride is long")
    elif prob >= 30: notes.append(f"{int(prob)}% chance of rain: pack a light shell")
    if inten == "hard" and duration_min >= 30 and comfort < 13: notes.append("hard effort: start slightly cool; you'll warm up within ~10 minutes")
    if sport == "cycling" and temp < 10 and duration_min <= 30: notes.append("short ride: hands, feet and ears feel the cold before the core")
    if temp >= 28: notes.append("hot: bring water, consider sunscreen")
    if sport == "cycling" and wind >= 25: notes.append("windy: a wind-resistant outer layer matters more than extra insulation")
    sim = similar_outfits(temp, wind, wet)
    scores = [FEEL_SCORE[o["felt"]] for o in sim if o["felt"] in FEEL_SCORE]
    lean = None if not scores else round(sum(scores) / len(scores), 1)
    worn = times_worn(); wardrobe = {}
    for w in list_wardrobe(): wardrobe.setdefault(w["slot"], []).append(w["name"] + (f" (worn {worn.get(w['name'].lower(), 0)}x)" if worn.get(w["name"].lower()) else ""))
    return {**out, "outdoor": True, "conditions": {"avg_temp_c": round(temp, 1), "avg_temp_f": round(temp * 9 / 5 + 32), "max_wind_kph": round(wind),
            "max_wind_mph": round(wind / 1.609), "rain_chance_pct": int(prob) if any(r["precip_prob"] is not None for r in rows) else None, "rain_mm": round(rain_mm, 1), "hours_used": [r["hour"] for r in rows]},
            "assumptions": {"intensity": inten, "feels_like_c": round(feels, 1), "comfort_c_after_warmup": round(comfort, 1), "own_speed_kph": speed},
            "band": label, "generic_kit": kit, "notes": notes, "your_wardrobe": wardrobe,
            "closet_gaps": [f"{slot}: {generic}" for slot, generic in kit.items() if slot not in wardrobe and not generic.startswith("none")],
            "similar_past_outfits": [{"date": o["date"], "session": o["session"], "items": o["items"], "felt": o["felt"],
                "problem_items": o["problem_items"], "temp_f": round(o["temp_c"] * 9 / 5 + 32),
                "wind_mph": None if o["wind_kph"] is None else round(o["wind_kph"] / 1.609), "notes": o["notes"], "lesson": o.get("lesson"),
                "distance": o["distance"]} for o in sim],
            "lean_at_similar_conditions": lean,
            "by_region": region_history(temp, wind, wet)}


def _c(f): return None if f is None or f == "" else (float(f) - 32) * 5 / 9

def add_wardrobe_item_f(name, slot, min_f=None, max_f=None, waterproof=False, windproof=False, notes=None, source="http"):
    """Same as add_wardrobe_item, with the comfort range in deg F."""
    lo, hi = _c(min_f), _c(max_f)
    if lo is not None and hi is not None and lo > hi: raise ValueError("min must not be above max")
    return add_wardrobe_item(name, slot, lo, hi, waterproof, windproof, notes, source)

FELT = {"too_cold", "slightly_cold", "just_right", "slightly_warm", "too_warm"}

OK_FELT = {"just_right", "slightly_cold", "slightly_warm"}

# Body regions of the outfit logger (HA add-on): each region holds the items worn there and how that part felt.
REGIONS = ["head", "neck", "torso", "arms", "hands", "legs", "feet"]
REGION_SLOTS = {"head": ["head", "neck"], "neck": ["neck", "head"], "torso": ["base", "mid", "outer"], "arms": ["base", "mid", "outer"],
                "hands": ["hands"], "legs": ["legs"], "feet": ["feet"]}
PRECIP = {"none": 0.0, "drizzle": 0.5, "rain": 3.0, "heavy rain": 8.0, "snow": 2.0}

def clean_regions(regions):
    """{region: {items: [wardrobe names], felt}} -> the same, checked: known regions, closet names (exact), felt in FELT or None."""
    if not isinstance(regions, dict): raise ValueError("regions must be an object")
    names = {w["name"].lower(): w["name"] for w in list_wardrobe()}
    out, unknown = {}, []
    for reg, v in regions.items():
        if reg not in REGIONS: raise ValueError(f"unknown region {reg}; use {REGIONS}")
        if not isinstance(v, dict): continue
        items = []
        for n in (v.get("items") or [])[:8]:
            hit = names.get(str(n).strip().lower())
            if hit: items.append(hit)
            else: unknown.append(str(n)[:60])
        felt = v.get("felt") if v.get("felt") in FELT else None
        if items or felt: out[reg] = {"items": list(dict.fromkeys(items)), "felt": felt}
    if unknown: raise ValueError("not in the gear closet (sync it first): " + ", ".join(unknown))
    if not out: raise ValueError("pick at least one item or feeling")
    return out

def log_outfit(items, date=None, session=None, start=None, felt=None, notes=None, source="chat",
               temp_c=None, wind_kph=None, rain_mm=None, problem_items=None, regions=None, lesson=None, precip=None):
    """Record what was worn. Weather: stated values win, else the stored forecast for that hour.
    regions (optional): {region: {items, felt}} from the body logger; items then defaults to every item in it."""
    if regions is not None:
        regions = clean_regions(regions)
        if not items: items = list(dict.fromkeys(i for r in regions.values() for i in r["items"]))
    if isinstance(items, str): items = [i.strip() for i in items.split(",") if i.strip()]
    if not items or not isinstance(items, list): raise ValueError("items required")
    if felt and felt not in FELT: raise ValueError(f"felt must be one of {sorted(FELT)}")
    if precip is not None and precip not in PRECIP: raise ValueError(f"precip must be one of {list(PRECIP)}")
    d = _date(date); wx = dict(temp_c=None, wind_kph=None, rain_mm=None)
    if start:
        with conn() as c:
            r = c.execute("SELECT * FROM forecast WHERE hour=?", (f"{d}T{start[:2]}:00",)).fetchone()
        if r: wx = dict(temp_c=r["temp_c"], wind_kph=r["wind_kph"], rain_mm=r["precip_mm"])
    if temp_c is not None: wx["temp_c"] = _num(temp_c, "temp_c", -50, 50)
    if wind_kph is not None: wx["wind_kph"] = _num(wind_kph, "wind_kph", 0, 200)
    if rain_mm is not None: wx["rain_mm"] = _num(rain_mm, "rain_mm", 0, 300)
    elif precip is not None: wx["rain_mm"] = PRECIP[precip]
    row = _insert("outfits", dict(date=d, session=session, start=start, items=json.dumps([str(i)[:80] for i in items]), felt=felt,
                                  notes=notes, source=source, problem_items=json.dumps([str(i) for i in (problem_items or [])]),
                                  regions=json.dumps(regions) if regions else None, lesson=(str(lesson)[:300] if lesson else None),
                                  precip=precip, **wx))
    return _parse_outfit(row)

def _parse_outfit(r):
    for k, default in (("items", "[]"), ("problem_items", "[]"), ("regions", "null")):
        if isinstance(r.get(k), str) or r.get(k) is None: r[k] = json.loads(r.get(k) or default)
    return r

def similar_outfits(temp_c, wind_kph=None, rain=None, limit=5, max_distance=3.0):
    """Past outfits (with a feeling) from the most similar conditions, nearest first.
    distance = |dT| / 3 C + |dWind| / 12 kph + 1 if rain differs; a whole outfit is the unit, not single items."""
    with conn() as c:
        rows = _rows(c, "SELECT * FROM outfits WHERE temp_c IS NOT NULL AND felt IS NOT NULL")
    out = []
    for r in rows:
        dist = abs(r["temp_c"] - temp_c) / 3
        if wind_kph is not None and r["wind_kph"] is not None: dist += abs(r["wind_kph"] - wind_kph) / 12
        if rain is not None and r["rain_mm"] is not None: dist += 1 if (r["rain_mm"] >= 0.5) != bool(rain) else 0
        if dist <= max_distance:
            _parse_outfit(r); r["distance"] = round(dist, 2); out.append(r)
    out.sort(key=lambda r: (r["distance"], r["date"]))
    return out[:limit]

def region_history(temp_c, wind_kph=None, rain=None, per_region=3):
    """For each body region, the nearest past outfits that logged that region: what was worn there and how it felt.
    A region is judged with what it was worn under (the whole region's items), so pairings stay together."""
    sim = similar_outfits(temp_c, wind_kph, rain, limit=50)
    with conn() as c:   # outfits logged by region but with no overall feeling still say how each part felt
        extra = _rows(c, "SELECT * FROM outfits WHERE temp_c IS NOT NULL AND felt IS NULL AND regions IS NOT NULL")
    for r in extra:
        dist = abs(r["temp_c"] - temp_c) / 3 + (abs(r["wind_kph"] - wind_kph) / 12 if wind_kph is not None and r["wind_kph"] is not None else 0)
        if dist <= 3.0: _parse_outfit(r); r["distance"] = round(dist, 2); sim.append(r)
    sim.sort(key=lambda r: (r["distance"], r["date"]))
    out = {}
    for reg in REGIONS:
        rows = [o for o in sim if o.get("regions") and reg in o["regions"] and o["regions"][reg].get("felt")][:per_region]
        if rows:
            scores = [FEEL_SCORE[o["regions"][reg]["felt"]] for o in rows]
            out[reg] = {"lean": round(sum(scores) / len(scores), 1),
                        "past": [{"date": o["date"], "session": o["session"], "items": o["regions"][reg]["items"], "felt": o["regions"][reg]["felt"],
                                  "temp_f": round(o["temp_c"] * 9 / 5 + 32), "distance": o["distance"]} for o in rows]}
    return out

def times_worn():
    counts = {}
    with conn() as c:
        for o in c.execute("SELECT items FROM outfits"):
            for n in json.loads(o["items"]): counts[n.lower()] = counts.get(n.lower(), 0) + 1
    return counts

def list_outfits(limit=20):
    with conn() as c:
        rows = _rows(c, "SELECT * FROM outfits ORDER BY date DESC, id DESC LIMIT ?", (int(limit),))
    return [_parse_outfit(r) for r in rows]


def rename_wardrobe_item(id, new_name):
    """Rename an item and the same name in every logged outfit."""
    new_name = str(new_name).strip()[:60]
    if not new_name: raise ValueError("new_name required")
    with conn() as c:
        w = c.execute("SELECT * FROM wardrobe WHERE id=?", (id,)).fetchone()
        if not w: raise ValueError("no such item")
        old = w["name"]
        if c.execute("SELECT 1 FROM wardrobe WHERE lower(name)=lower(?) AND id!=?", (new_name, id)).fetchone():
            raise ValueError(f"another item is already called {new_name}; merge by renaming outfits then deleting one")
        c.execute("INSERT INTO audit(at,action,tbl,row_id,before) VALUES(?,?,?,?,?)", (now(), "rename", "wardrobe", id, json.dumps(dict(w))))
        c.execute("UPDATE wardrobe SET name=?, updated_at=? WHERE id=?", (new_name, now(), id))
        n = 0
        for o in c.execute("SELECT id, items, problem_items FROM outfits").fetchall():
            items = json.loads(o["items"]); probs = json.loads(o["problem_items"] or "[]")
            sub = lambda L: [new_name if x.lower() == old.lower() else x for x in L]
            if sub(items) != items or sub(probs) != probs:
                c.execute("UPDATE outfits SET items=?, problem_items=? WHERE id=?", (json.dumps(sub(items)), json.dumps(sub(probs)), o["id"])); n += 1
    return {"renamed": old, "to": new_name, "outfits_updated": n}


# ---------------------------------------------------------------- outfit submissions (body logger -> Claude -> outfits)
def add_submission(payload):
    with conn() as c:
        cur = c.execute("INSERT INTO outfit_submissions(created_at,payload,status,updated_at) VALUES(?,?,?,?)",
                        (now(), json.dumps(payload), "processing", now()))
        return cur.lastrowid

def finish_submission(id, status, result=None, error=None, outfit_id=None):
    with conn() as c:
        c.execute("UPDATE outfit_submissions SET status=?, result=?, error=?, outfit_id=?, updated_at=? WHERE id=?",
                  (status, json.dumps(result) if result is not None else None, error, outfit_id, now(), id))

def get_submission(id):
    with conn() as c:
        r = c.execute("SELECT * FROM outfit_submissions WHERE id=?", (int(id),)).fetchone()
    if not r: raise ValueError("no such submission")
    r = dict(r)
    r["payload"] = json.loads(r["payload"]); r["result"] = json.loads(r["result"]) if r["result"] else None
    return r

FEEL_SCORE = {"too_cold": -2, "slightly_cold": -1, "just_right": 0, "slightly_warm": 1, "too_warm": 2}

def feel_history(limit=30):
    """The last `limit` outfits that have a feeling, oldest first, with a score (-2 too cold .. +2 too warm)."""
    with conn() as c:
        rows = _rows(c, "SELECT date, session, felt, temp_c FROM outfits WHERE felt IS NOT NULL ORDER BY date DESC, id DESC LIMIT ?", (int(limit),))
    rows.reverse()
    for r in rows: r["score"] = FEEL_SCORE.get(r["felt"])
    return rows
