#!/usr/bin/env python3
"""Outfit Log add-on: serves the body-map page through Home Assistant ingress and forwards a few calls to the coach API.

The coach token stays in this add-on's options (never sent to the browser). Only requests from the Supervisor's ingress
proxy are answered, and only the outfit endpoints are forwarded.
"""
import json, re, sys, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

OPTIONS = "/data/options.json"
INGRESS_PEER = "172.30.32.2"   # the Supervisor's ingress proxy
PAGE = open("/app/index.html", "rb").read()
GET_OK = re.compile(r"^/api/outfit/(context|forecast|history|submission/\d+)$")
POST_OK = {"/api/outfit/body"}

def options():
    with open(OPTIONS) as f: o = json.load(f)
    return o["coach_url"].rstrip("/"), o["coach_token"]

class H(BaseHTTPRequestHandler):
    def _send(self, code, data, ctype="application/json"):
        if not isinstance(data, bytes): data = json.dumps(data).encode()
        self.send_response(code); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store"); self.end_headers(); self.wfile.write(data)

    def _allowed(self):
        if self.client_address[0] != INGRESS_PEER:
            self._send(403, {"error": "open this from the Home Assistant sidebar"}); return False
        return True

    def _forward(self, method, body=None):
        url, token = options()
        if not token: return self._send(500, {"error": "set coach_token in the add-on's configuration"})
        req = urllib.request.Request(url + self.path, data=body, method=method,
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r: return self._send(r.status, r.read())
        except urllib.error.HTTPError as e:
            return self._send(e.code, e.read() or json.dumps({"error": f"coach answered {e.code}"}).encode())
        except Exception as e:
            return self._send(502, {"error": f"the coach on the mini PC is unreachable ({type(e).__name__})"})

    def do_GET(self):
        if not self._allowed(): return
        path = self.path.split("?", 1)[0]
        if path in ("/", "/index.html"): return self._send(200, PAGE, "text/html; charset=utf-8")
        if GET_OK.match(path): return self._forward("GET")
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._allowed(): return
        if self.path not in POST_OK: return self._send(404, {"error": "not found"})
        n = int(self.headers.get("Content-Length", 0))
        if n > 20000: return self._send(413, {"error": "too large"})
        self._forward("POST", self.rfile.read(n))

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.command, self.path.split("?", 1)[0]))

if __name__ == "__main__":
    print("Outfit Log on :8099", file=sys.stderr)
    ThreadingHTTPServer(("0.0.0.0", 8099), H).serve_forever()
