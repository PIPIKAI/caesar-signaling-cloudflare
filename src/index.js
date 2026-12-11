import signaling from "./hub.js";

export { WebPlayHub } from "./hub.js";

const noStore = { "Cache-Control": "no-store" };

function configured(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const ready = configured(env.HOST_TOKEN) && configured(env.VIEWER_PASSWORD);
    if (url.pathname === "/health" && request.method === "GET") {
      const status = await signaling.fetch(request, env);
      const info = await status.json();
      return Response.json({ ...info, status: ready ? "ok" : "setup_required" },
        { status: ready ? 200 : 503, headers: noStore });
    }
    if (url.pathname === "/" && request.method === "GET") {
      return Response.json({
        service: "caesar-webplay",
        status: ready ? "ok" : "setup_required",
        signaling_url: "wss://" + url.host + "/ws",
      }, { status: ready ? 200 : 503, headers: noStore });
    }
    if (url.pathname === "/ws" && !ready) {
      return new Response("Configure HOST_TOKEN and VIEWER_PASSWORD in Cloudflare first.",
        { status: 503, headers: noStore });
    }
    return signaling.fetch(request, env);
  },
};
