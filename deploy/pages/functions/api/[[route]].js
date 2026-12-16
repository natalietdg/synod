// Serves the static snapshot of Synod's /api (built by scripts/snapshot-pages.py).
const IGNORED_PARAMS = new Set(["speed", "fresh"]);
const SSE_GAP_MS = 350; // replay pacing between negotiation events, before the speed divisor

// Must match snapshot_key() in scripts/snapshot-pages.py.
function snapshotKey(url) {
  const kept = [...url.searchParams.entries()]
    .filter(([k]) => !IGNORED_PARAMS.has(k))
    .map(([k, v]) => [k, k === "off" ? v.split(",").map((s) => s.trim()).filter(Boolean).sort().join(",") : v])
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1));
  const query = new URLSearchParams(kept).toString();
  const raw = url.pathname.replace(/^\/+|\/+$/g, "").replaceAll("/", "__") + (query ? "__" + query : "");
  return raw.replace(/[^A-Za-z0-9\-_.]/g, "~");
}

function offline(message, status = 503) {
  return Response.json({ error: "snapshot", message, snapshot: true }, { status });
}

// Replays a recorded event stream with the original pacing so the live view still animates.
function replaySse(text, speed) {
  const events = text.split("\n\n").filter((e) => e.trim());
  const gap = SSE_GAP_MS / speed;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(event + "\n\n"));
        await new Promise((r) => setTimeout(r, gap));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

export async function onRequest({ request, env }) {
  if (request.method !== "GET") return offline("Interactive moves need the local server (npm start); this is a static snapshot.", 405);
  const url = new URL(request.url);
  const key = snapshotKey(url);
  const isStream = url.pathname === "/api/negotiate";
  const asset = await env.ASSETS.fetch(new URL(`/snap/${key}.${isStream ? "sse" : "json"}`, url.origin));
  // Pages serves index.html for missing files, so an HTML answer means "not recorded".
  const missing = !asset.ok || (asset.headers.get("content-type") ?? "").includes("text/html");
  if (missing) return offline("This combination wasn't recorded in the static snapshot. Run it locally with npm start.");
  if (!isStream) return new Response(asset.body, { headers: { "content-type": "application/json" } });
  const speed = Math.max(1, Math.min(4, Number(url.searchParams.get("speed")) || 1));
  return replaySse(await asset.text(), speed);
}
