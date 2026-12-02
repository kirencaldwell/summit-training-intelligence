#!/usr/bin/env python3
"""Small private HTTP API + phone page for the coach store. Standard library only.

Bind to the tailnet address only (COACH_BIND). API calls need `Authorization: Bearer <token>`;
token lives in ~/coach-data/token (created on first run, mode 600).
"""
import json, os, secrets, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import store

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

def summary():
    d = store.get_day()
    w = d["weight"][-1]["kg"] if d["weight"] else None
    t = store.weight_trend(28)
    return {"date": d["date"], "weight_today_kg": w, "mean_last_7d": t.get("mean_last_7d"),
            "slope_kg_per_week": t.get("slope_kg_per_week"), "meal_totals": d["meal_totals"],
            "meals_logged": len(d["meals"]), "targets": d["targets"]}

PAGE = """<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Coach log</title>
<style>body{font:17px system-ui;max-width:28rem;margin:1rem auto;padding:0 1rem}input,button,textarea{font:inherit;width:100%;box-sizing:border-box;margin:.25rem 0;padding:.6rem}
button{background:#2a6;color:#fff;border:0;border-radius:6px}h2{margin:1.2rem 0 .2rem}#s{color:#555}#m{min-height:1.4em}</style>
<h1>Coach log</h1><p id=s>…</p><p id=m></p>
<h2>Weight (kg)</h2><input id=kg type=number step=0.1 inputmode=decimal><button onclick="send('weight',{kg:+kg.value})">Log weight</button>
<h2>Meal</h2><input id=md placeholder="what you ate"><input id=mk type=number inputmode=numeric placeholder="kcal (optional)">
<button onclick="send('meal',{description:md.value,kcal:mk.value?+mk.value:null})">Log meal</button>
<h2>Note</h2><textarea id=nt rows=2></textarea><button onclick="send('note',{text:nt.value})">Save note</button>
<script>
let T=localStorage.ct||(localStorage.ct=prompt('Access token'));
async function api(p,b){const r=await fetch('/api/'+p,{method:b?'POST':'GET',headers:{Authorization:'Bearer '+T,'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined});
 if(r.status==401){localStorage.removeItem('ct');throw 'Bad token - reload'}const j=await r.json();if(!r.ok)throw j.error;return j}
async function load(){try{const j=await api('today');s.textContent=(j.weight_today_kg?'Today: '+j.weight_today_kg+' kg':'No weight today')+(j.mean_last_7d?' · 7d avg '+j.mean_last_7d:'')+' · '+j.meals_logged+' meals'}catch(e){s.textContent=e}}
async function send(p,b){m.textContent='…';try{await api(p,b);m.textContent='Saved';load()}catch(e){m.textContent='Error: '+e}}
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
        if self.path == "/api/today": return self._send(200, summary())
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
            elif self.path == "/api/note": out = store.add_note(b["text"], b.get("date"), b.get("kind"), source="http")
            else: return self._send(404, {"error": "not found"})
            self._send(200, {"saved": out, **summary()})
        except (KeyError, ValueError, TypeError) as e:
            self._send(400, {"error": f"{type(e).__name__}: {e}"})
    def log_message(self, *a): pass

if __name__ == "__main__":
    print(f"coach http on {BIND}:{PORT}", file=sys.stderr)
    ThreadingHTTPServer((BIND, PORT), H).serve_forever()
