#!/usr/bin/env python3
"""Small private HTTP API + phone page for the coach store. Standard library only.

Bind to the tailnet address only (COACH_BIND). API calls need `Authorization: Bearer <token>`;
token lives in ~/coach-data/token (created on first run, mode 600).
"""
import json, os, re, secrets, shutil, subprocess, sys, tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
import store, briefing, outfits

BIND = os.environ.get("COACH_BIND", "127.0.0.1")
PORT = int(os.environ.get("COACH_PORT", "8790"))
TOKEN_PATH = os.environ.get("COACH_TOKEN_FILE", os.path.expanduser("~/coach-data/token"))

def load_token():
    os.makedirs(os.path.dirname(TOKEN_PATH), exist_ok=True)
    if not os.path.exists(TOKEN_PATH):
        fd = os.open(TOKEN_PATH, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f: f.write(secrets.token_urlsafe(32))
    return open(TOKEN_PATH).read().strip()
TOKEN = load_token()

CLAUDE = os.environ.get("CLAUDE_BIN") or shutil.which("claude") or os.path.expanduser("~/.local/bin/claude")
PROMPT = """You estimate the nutrition of food an athlete just described. Reply with ONLY a JSON object, no prose:
{"meals":[{"description":"short name incl. portion","kcal":number,"protein_g":number,"carbs_g":number,"fat_g":number,"basis":"estimate","confidence":"low|medium|high"}]}
One entry per distinct food or drink worth tracking (a coffee with a splash of milk can be merged into the meal). Use typical portions when none are given and say so in the description. If the athlete states numbers, use them. basis is "label" only if they say the numbers came from a label. Never refuse; if unsure, give your best estimate with confidence "low".
Athlete's description:
"""

def interpret_food(text):
    """Ask Claude Code (headless, no tools, neutral folder) to estimate; the answer is only ever parsed as data."""
    text = (text or "").strip()
    if not text or len(text) > 1500: raise ValueError("describe the food in 1-1500 characters")
    cmd = [CLAUDE, "-p", PROMPT + text, "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]
    if os.environ.get("COACH_MODEL"): cmd += ["--model", os.environ["COACH_MODEL"]]
    with tempfile.TemporaryDirectory() as cwd:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=120)
    if r.returncode != 0: raise ValueError(f"Claude Code failed: {(r.stderr or r.stdout).strip()[:200]}")
    m = re.search(r"\{.*\}", r.stdout, re.S)
    if not m: raise ValueError("could not read an estimate from the reply")
    meals = json.loads(m.group(0)).get("meals")
    if not isinstance(meals, list) or not 1 <= len(meals) <= 8: raise ValueError("unexpected estimate shape")
    return meals

WORE_PROMPT = """An athlete describes what they wore for a workout and how it felt. Extract it as data. Reply with ONLY this JSON:
{"session": "short name or null", "start": "HH:MM if a time is stated or clearly implied (morning commute ~07:30, evening ~17:00), else null",
 "items": [{"name": "short item name", "slot": "head|neck|base|mid|outer|hands|legs|feet|other", "problem": true if this item or the body part it covers was too cold or too warm, else false}],
 "felt": "too_cold|slightly_cold|just_right|slightly_warm|too_warm or null (overall, judge from their words)",
 "weather": {"temp_f": number or null, "wind_mph": number or null, "rain": true/false/null},
 "notes": "body parts that were cold/hot, sweat, anything useful, max 150 chars"}
If the overall feel is "not stated" and nothing was said about being cold or warm, felt is null (never assume just_right).
Reuse an existing wardrobe name EXACTLY when the athlete means that item (existing, from their gear closet: %s); for anything else use their own short name. Only use weather numbers they state;
'windy' with no number -> wind_mph 15, 'very windy' -> 25, 'calm' -> 2. Do not invent items.
Athlete's description:
"""

def run_claude(prompt, timeout=120):
    cmd = [CLAUDE, "-p", prompt, "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]
    if os.environ.get("COACH_MODEL"): cmd += ["--model", os.environ["COACH_MODEL"]]
    with tempfile.TemporaryDirectory() as cwd:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0: raise ValueError(f"Claude Code failed: {(r.stderr or r.stdout).strip()[:200]}")
    m = re.search(r"\{.*\}", r.stdout, re.S)
    if not m: raise ValueError("could not read the reply")
    return json.loads(m.group(0))
outfits.run_claude = run_claude

def log_wore_text(text, date=None):
    text = (text or "").strip()
    if not text or len(text) > 1500: raise ValueError("describe the outfit in 1-1500 characters")
    names = [w["name"] for w in store.list_wardrobe()]
    p = run_claude(WORE_PROMPT % (json.dumps(names) if names else "none yet") + text)
    items = [i for i in (p.get("items") or []) if isinstance(i, dict) and str(i.get("name", "")).strip()][:15]
    if not items: raise ValueError("no clothing items found in the description")
    felt = p.get("felt") if p.get("felt") in store.FELT else None
    start = p.get("start") if isinstance(p.get("start"), str) and re.fullmatch(r"\d{2}:\d{2}", p["start"]) else None
    wx = p.get("weather") if isinstance(p.get("weather"), dict) else {}
    temp_c = None if not isinstance(wx.get("temp_f"), (int, float)) else (wx["temp_f"] - 32) * 5 / 9
    wind_kph = None if not isinstance(wx.get("wind_mph"), (int, float)) else wx["wind_mph"] * 1.609344
    rain_mm = None if wx.get("rain") is None else (1.0 if wx.get("rain") else 0.0)
    # Wardrobe items come only from the gear closet: names that match are logged, the rest are reported (and kept in the notes).
    existing = {n.lower(): n for n in names}; worn, missing = [], []
    for i in items:
        nm = str(i["name"]).strip()[:60]
        if nm.lower() in existing: worn.append(existing[nm.lower()])
        else: missing.append(nm)
    if not worn: raise ValueError("none of those items are in your gear closet: " + ", ".join(missing) + ". Add them in the gear app, sync, and log again")
    problems = [existing.get(str(i["name"]).strip()[:60].lower()) for i in items if i.get("problem") is True]
    notes = (str(p.get("notes") or "")[:150] or None)
    if missing: notes = ((notes + " | ") if notes else "") + "Not in closet: " + ", ".join(missing)
    row = store.log_outfit(worn, date, (p.get("session") or None) and str(p["session"])[:60], start, felt,
                           notes, "http-text", temp_c, wind_kph, rain_mm, [x for x in problems if x])
    return {"saved": row, "not_in_closet": missing, "problem_items": [x for x in problems if x], "weather_stated": temp_c is not None}

def log_food_text(text, date=None, time=None):
    saved = []
    try:
        for m in interpret_food(text):
            basis = m.get("basis") if m.get("basis") in ("estimate", "label") else "estimate"
            saved.append(store.log_meal(str(m["description"])[:200], date, time, m.get("kcal"), m.get("protein_g"),
                m.get("carbs_g"), m.get("fat_g"), basis, m.get("confidence"), raw=text, source="http-text"))
    except Exception:
        for row in saved: store.delete_entry("meals", row["id"])  # all or nothing
        raise
    return saved

def summary():
    d = store.get_day()
    w = d["weight"][-1]["kg"] if d["weight"] else None
    t = store.weight_trend(28)
    lb = lambda kg: None if kg is None else round(kg / 0.45359237, 1)
    return {"date": d["date"], "weight_today_kg": w, "weight_today_lb": lb(w), "mean_last_7d": t.get("mean_last_7d"),
            "mean_last_7d_lb": lb(t.get("mean_last_7d")),
            "latest_weight_lb": lb(t["latest"]["kg"]) if t.get("latest") else None,
            "latest_weight_date": t["latest"]["date"] if t.get("latest") else None,
            "slope_lb_per_week": None if t.get("slope_kg_per_week") is None else round(t["slope_kg_per_week"] / 0.45359237, 2),
            "slope_kg_per_week": t.get("slope_kg_per_week"), "meal_totals": d["meal_totals"],
            "meals_logged": len(d["meals"]), "targets": d["targets"],
            "meals": [{k: m[k] for k in ("id", "time", "description", "kcal", "protein_g", "basis", "confidence")} for m in d["meals"]],
            "kcal_left": None if not d["targets"] or d["targets"]["kcal"] is None else round(d["targets"]["kcal"] - d["meal_totals"]["kcal"]),
            "protein_left": None if not d["targets"] or d["targets"]["protein_g"] is None else round(d["targets"]["protein_g"] - d["meal_totals"]["protein_g"])}

PAGE = """<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Coach log</title>
<style>body{font:17px system-ui;max-width:28rem;margin:1rem auto;padding:0 1rem}input,button,textarea{font:inherit;width:100%;box-sizing:border-box;margin:.25rem 0;padding:.6rem}
button{background:#2a6;color:#fff;border:0;border-radius:6px}h2{margin:1.2rem 0 .2rem}#s{color:#555}#m{min-height:1.4em}</style>
<h1>Coach log</h1><p id=s>…</p><p id=m></p>
<h2>Weight (kg)</h2><input id=kg type=number step=0.1 inputmode=decimal><button onclick="send('weight',{kg:+kg.value})">Log weight</button>
<h2>What did you eat?</h2><textarea id=et rows=2 placeholder="e.g. two eggs, toast with butter, coffee with milk"></textarea>
<button id=eb onclick="eat()">Estimate &amp; log</button><div id=er></div>
<h2>Meal (manual)</h2><input id=md placeholder="what you ate"><input id=mk type=number inputmode=numeric placeholder="kcal (optional)">
<button onclick="send('meal',{description:md.value,kcal:mk.value?+mk.value:null})">Log meal</button>
<h2>What I wore</h2>
<div id=wl>…</div>
<input id=os placeholder="session (e.g. morning commute)"><input id=ot type=time>
<select id=of><option value="">how did it feel?</option><option value=too_cold>too cold</option><option value=slightly_cold>slightly cold</option>
<option value=just_right>just right</option><option value=slightly_warm>slightly warm</option><option value=too_warm>too warm</option></select>
<input id=on placeholder="notes (optional)"><button onclick="wore()">Save outfit</button><div id=oh></div>
<h2>Wardrobe</h2><div id=wi></div>
<p>Items come from your gear closet. Add or change them in the gear app, then:</p><button onclick="syncGear()">Sync gear closet</button><div id=sg></div>
<h2>Note</h2><textarea id=nt rows=2></textarea><button onclick="send('note',{text:nt.value})">Save note</button>
<script>
let T=localStorage.ct||(localStorage.ct=prompt('Access token'));
async function api(p,b){const r=await fetch('/api/'+p,{method:b?'POST':'GET',headers:{Authorization:'Bearer '+T,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});
 if(r.status==401){localStorage.removeItem('ct');throw 'Bad token - reload'}const j=await r.json();if(!r.ok)throw j.error;return j}
async function load(){try{const j=await api('today');s.textContent=(j.weight_today_kg?'Today: '+j.weight_today_kg+' kg':'No weight today')+(j.mean_last_7d?' · 7d avg '+j.mean_last_7d:'')+' · '+j.meals_logged+' meals'}catch(e){s.textContent=e}}
async function send(p,b){m.textContent='…';try{await api(p,b);m.textContent='Saved';load()}catch(e){m.textContent='Error: '+e}}
async function eat(){if(!et.value.trim())return;eb.disabled=true;er.textContent='Estimating… (up to a minute)';
 try{const j=await api('eat',{text:et.value});et.value='';er.innerHTML='';
  for(const r of j.saved){const d=document.createElement('div');d.textContent=r.description+' · ~'+Math.round(r.kcal)+' kcal, '+Math.round(r.protein_g||0)+' g protein ('+(r.confidence||'?')+' confidence, estimate) ';
   const u=document.createElement('button');u.textContent='Undo';u.style.width='auto';u.onclick=async()=>{await api('undo',{id:r.id});d.remove();load()};d.append(u);er.append(d)}
  load()}catch(e){er.textContent='Error: '+e}eb.disabled=false}
let W=[];
async function loadW(){try{const j=await api('wardrobe');W=j.items;wi.innerHTML='';wl.innerHTML='';
 for(const it of W){const d=document.createElement('div');const r=(it.min_c==null?'':Math.round(it.min_c*9/5+32))+'–'+(it.max_c==null?'':Math.round(it.max_c*9/5+32))+'°F';
  d.textContent=it.name+' ['+it.slot+', '+r+(it.waterproof?', waterproof':'')+(it.windproof?', windproof':'')+'] ';
  wi.append(d);
  const l=document.createElement('label');l.style.display='block';const c=document.createElement('input');c.type='checkbox';c.value=it.name;c.style.width='auto';l.append(c,' '+it.name+' ('+it.slot+')');wl.append(l)}
 if(!W.length){wi.textContent='No items yet.';wl.textContent='Sync your gear closet first.'}
 oh.innerHTML='';for(const o of j.recent_outfits){const d=document.createElement('div');d.textContent=o.date+' '+(o.session||'')+': '+o.items.join(', ')+(o.felt?' - '+o.felt.replace('_',' '):'')+(o.temp_c!=null?' ('+Math.round(o.temp_c*9/5+32)+'°F)':'');oh.append(d)}}catch(e){wi.textContent=e}}
async function syncGear(){sg.textContent='Syncing…';try{const j=await api('gear/sync',{});sg.textContent='Closet items: '+j.closet_items+'. Added: '+(j.added.join(', ')||'none')+'. Switched off: '+(j.switched_off_not_in_closet.join(', ')||'none');loadW()}catch(e){sg.textContent='Error: '+e}}
async function wore(){const items=[...wl.querySelectorAll('input:checked')].map(c=>c.value);m.textContent='…';
 try{await api('outfit',{items,session:os.value||null,start:ot.value||null,felt:of.value,notes:on.value||null});m.textContent='Saved outfit';os.value=on.value='';of.value='';wl.querySelectorAll('input').forEach(c=>c.checked=false);loadW()}catch(e){m.textContent='Error: '+e}}
loadW();
load();
</script>"""

class H(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        self.send_response(code); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store"); self.end_headers(); self.wfile.write(data)
    def _authed(self):
        got = self.headers.get("Authorization", "")
        return secrets.compare_digest(got, f"Bearer {TOKEN}")
    def do_GET(self):
        if self.path == "/": return self._send(200, PAGE, "text/html; charset=utf-8")
        if not self._authed(): return self._send(401, {"error": "unauthorized"})
        u = urlsplit(self.path); q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/outfit/context": return self._send(200, outfits.context(q.get("date")))
            if u.path == "/api/outfit/forecast": return self._send(200, outfits.forecast_at(q.get("date"), q.get("time")))
            if u.path == "/api/outfit/history": return self._send(200, outfits.history(int(q.get("limit", 12))))
            m = re.fullmatch(r"/api/outfit/submission/(\d+)", u.path)
            if m: return self._send(200, store.get_submission(int(m.group(1))))
        except (ValueError, TypeError) as e:
            return self._send(400, {"error": str(e)})
        if self.path == "/api/today": return self._send(200, summary())
        if self.path == "/api/briefing":
            try: return self._send(200, briefing.get())
            except ValueError as e: return self._send(502, {"error": str(e)})
        if self.path == "/api/wardrobe":
            worn = store.times_worn()
            items = [{"id": w["id"], "name": w["name"], "slot": w["slot"], "worn": worn.get(w["name"].lower(), 0)} for w in store.list_wardrobe()]
            return self._send(200, {"items": items, "recent_outfits": store.list_outfits(8),
                                                                 "feel_history": [{"d": r["date"], "s": r["score"]} for r in store.feel_history(30)]})
        self._send(404, {"error": "not found"})
    def do_POST(self):
        if not self._authed(): return self._send(401, {"error": "unauthorized"})
        try:
            n = int(self.headers.get("Content-Length", 0))
            if n > 20000: raise ValueError("body too large")
            b = json.loads(self.rfile.read(n) or b"{}")
            if self.path == "/api/weight": out = store.log_weight(b["kg"], b.get("date"), source="http")
            elif self.path == "/api/meal": out = store.log_meal(b["description"], b.get("date"), b.get("time"), b.get("kcal"),
                    b.get("protein_g"), b.get("carbs_g"), b.get("fat_g"), source="http")
            elif self.path == "/api/eat":
                rows = log_food_text(b["text"], b.get("date"), b.get("time") or (None if b.get("date") else store.dt.datetime.now(store.TZ).strftime("%H:%M")))
                return self._send(200, {"saved": rows, **summary()})
            elif self.path == "/api/forecast":
                return self._send(200, store.push_forecast(b["hours"], b.get("units", "imperial")))
            elif self.path in ("/api/wardrobe", "/api/wardrobe/delete"):
                raise ValueError("wardrobe items come from the gear closet: add or remove them in the gear app, then sync")
            elif self.path == "/api/gear/sync":
                return self._send(200, store.sync_gear_closet())
            elif self.path == "/api/outfit":
                out = store.log_outfit(b["items"], b.get("date"), b.get("session"), b.get("start"), b.get("felt") or None, b.get("notes"), source="http")
            elif self.path == "/api/outfit/body":
                return self._send(202, outfits.submit(b))
            elif self.path == "/api/briefing/refresh":
                return self._send(200, briefing.refresh())
            elif self.path == "/api/wore":
                return self._send(200, log_wore_text(b["text"], b.get("date")))
            elif self.path == "/api/undo":
                out = store.delete_entry("meals", int(b["id"]))
            elif self.path == "/api/note": out = store.add_note(b["text"], b.get("date"), b.get("kind"), source="http")
            else: return self._send(404, {"error": "not found"})
            self._send(200, {"saved": out, **summary()})
        except (KeyError, ValueError, TypeError) as e:
            self._send(400, {"error": f"{type(e).__name__}: {e}"})
    def log_message(self, *a): pass

if __name__ == "__main__":
    print(f"coach http on {BIND}:{PORT}", file=sys.stderr)
    outfits.resume_pending()
    ThreadingHTTPServer((BIND, PORT), H).serve_forever()
