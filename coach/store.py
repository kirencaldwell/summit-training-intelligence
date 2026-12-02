"""SQLite store for weight, meals, measurements, notes and targets.

Raw text is always kept; structured numbers are optional and flagged as estimated or from a label.
All writes go through the functions here (and the MCP tools that wrap them).
"""
import json, os, sqlite3, datetime as dt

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
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at TEXT, action TEXT, tbl TEXT, row_id INTEGER, before TEXT);
"""
TABLES = {"weight", "meals", "measurements", "notes", "targets"}
BASIS = {"estimate", "label", "unknown"}

def now(): return dt.datetime.now().isoformat(timespec="seconds")
def today(): return dt.date.today().isoformat()

def conn():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    c = sqlite3.connect(DB_PATH)
    c.row_factory = sqlite3.Row
    c.executescript(SCHEMA)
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
        meals = _rows(c, "SELECT * FROM meals WHERE date=? ORDER BY time, id", (d,))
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
    since = (dt.date.today() - dt.timedelta(days=days)).isoformat()
    with conn() as c:
        rows = _rows(c, "SELECT date, AVG(kg) kg FROM weight WHERE date>=? GROUP BY date ORDER BY date", (since,))
    if not rows: return {"days_with_data": 0}
    xs = [(dt.date.fromisoformat(r["date"]) - dt.date.today()).days for r in rows]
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
        c.execute(f"UPDATE {table} SET {','.join(k+'=?' for k in fields)}, updated_at=? WHERE id=?", [*fields.values(), now(), id])
        return dict(c.execute(f"SELECT * FROM {table} WHERE id=?", (id,)).fetchone())

def delete_entry(table, id):
    if table not in TABLES: raise ValueError("unknown table")
    with conn() as c:
        before = c.execute(f"SELECT * FROM {table} WHERE id=?", (id,)).fetchone()
        if not before: raise ValueError("no such row")
        c.execute("INSERT INTO audit(at,action,tbl,row_id,before) VALUES(?,?,?,?,?)", (now(), "delete", table, id, json.dumps(dict(before))))
        c.execute(f"DELETE FROM {table} WHERE id=?", (id,))
        return {"deleted": dict(before)}

def training_summary(url=None):
    """Read-only training summary from the home service (it holds the Supabase access; the coach never does)."""
    import urllib.request
    url = url or os.environ.get("SUMMIT_SUMMARY_URL", "http://127.0.0.1:8787/summary")
    try:
        with urllib.request.urlopen(url, timeout=30) as r:
            return json.load(r)
    except Exception as e:
        raise ValueError(f"training summary unavailable ({type(e).__name__}: {e}); is the summit-coach service running?")
