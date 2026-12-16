"""Build a static Cloudflare Pages snapshot of the Synod site.

Crawls every GET the page makes against a running local server (npm start) and writes
dist/ = public/ + snap/<key>.json|.sse + functions/api/[[route]].js that serves them.
Usage: python3 scripts/snapshot-pages.py [base_url]
"""
import json
import shutil
import sys
import urllib.parse
import urllib.request
from pathlib import Path

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:4173"
ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
SNAP = DIST / "snap"
IGNORED_PARAMS = {"speed", "fresh"}  # pacing / cache-busting only; same payload


def snapshot_key(path: str, params: dict) -> str:
    """Same key the Pages Function computes: path + sorted params, ignored ones dropped."""
    kept = sorted((k, v) for k, v in params.items() if k not in IGNORED_PARAMS)
    query = urllib.parse.urlencode(kept)
    raw = path.strip("/").replace("/", "__") + ("__" + query if query else "")
    return "".join(c if c.isalnum() or c in "-_." else "~" for c in raw)


def fetch(path: str, params: dict, timeout: int = 300) -> bytes:
    url = BASE + path + ("?" + urllib.parse.urlencode(params) if params else "")
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.read()


def save(path: str, params: dict, ext: str = "json") -> None:
    body = fetch(path, {**params, "speed": "4"} if ext == "sse" else params)
    if ext == "json":
        json.loads(body)  # refuse to publish a non-JSON error page
    (SNAP / f"{snapshot_key(path, params)}.{ext}").write_bytes(body)
    print(f"  {len(body):>8} B  {path} {params}")


def main() -> None:
    if DIST.exists():
        shutil.rmtree(DIST)
    shutil.copytree(ROOT / "public", DIST)
    SNAP.mkdir()

    meta = json.loads(fetch("/api/meta", {}))
    suite_ids = [s["id"] for s in meta["suite"]]
    lenses = list(meta["lenses"].keys())

    plain = ["/api/meta", "/api/ab", "/api/canonical", "/api/warroom", "/api/fit", "/api/ablation",
             "/api/general-bench", "/api/mcp/catalog", "/api/capability", "/api/switch-matrix",
             "/api/anac-bench", "/api/adaptive-bench", "/api/reproduce", "/api/holdout",
             "/api/calibration", "/api/receipts"]
    for path in plain:
        save(path, {})
    save("/api/holdout", {"lenses": "1"})

    catalog = json.loads(fetch("/api/mcp/catalog", {}))
    for tool in (t["name"] for t in catalog["tools"] if t["live"]):
        save("/api/mcp/invoke", {"tool": tool})

    # /api/warroom-live is skipped: it calls Qwen live and needs DASHSCOPE_API_KEY.

    # Negotiation replays (server-sent events): deterministic GM, with and without the probe.
    for scenario in suite_ids:
        save("/api/negotiate", {"scenario": scenario, "gm": "deterministic"}, "sse")
        save("/api/negotiate", {"scenario": scenario, "gm": "deterministic", "ablate": "probe"}, "sse")

    print(f"dist ready: {sum(1 for _ in SNAP.iterdir())} snapshots")


if __name__ == "__main__":
    main()
