"""Read the athlete's gear closet (Adventure Planner MCP, read-only) so the coach wardrobe is built from it.

The connector URL contains an API key, so it is never in the repo: set GEAR_MCP_URL, or put the URL in
~/coach-data/gear_mcp_url (mode 600) on the machine that runs the coach.
"""
import json, os, urllib.request

URL_FILE = os.environ.get("GEAR_MCP_URL_FILE", os.path.expanduser("~/coach-data/gear_mcp_url"))
CATEGORIES = ("Clothing", "Footwear")   # the closet categories that can be worn on a session

def _url():
    u = os.environ.get("GEAR_MCP_URL")
    if not u and os.path.exists(URL_FILE): u = open(URL_FILE).read().strip()
    if not u: raise ValueError(f"gear closet is not configured: set GEAR_MCP_URL or put the connector URL in {URL_FILE}")
    return u

def _call(tool, args, timeout=30):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}}).encode()
    req = urllib.request.Request(_url(), body, {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r: raw = r.read().decode()
    except Exception as e:
        # never echo the URL: it carries the key
        raise ValueError(f"gear closet unreachable ({type(e).__name__})")
    if raw.lstrip().startswith("event:") or "\ndata:" in raw:   # SSE framing
        raw = next((l[5:].strip() for l in raw.splitlines() if l.startswith("data:")), "{}")
    msg = json.loads(raw)
    if "error" in msg: raise ValueError(f"gear closet error: {msg['error'].get('message', 'unknown')}")
    res = msg.get("result", {})
    if res.get("isError"): raise ValueError("gear closet error: " + " ".join(c.get("text", "") for c in res.get("content", []))[:200])
    return res.get("structuredContent") or json.loads(res["content"][0]["text"])

def fetch_items():
    """Wearable items from the closet: [{gear_id, name, category, description}]."""
    out = []
    for cat in CATEGORIES:
        for it in _call("search_gear", {"category": cat, "include_notes": True, "limit": 500}).get("items", []):
            out.append({"gear_id": str(it["id"]), "name": str(it["name"]).strip(), "category": it.get("category") or cat,
                        "description": (it.get("description") or "").strip() or None})
    return out
