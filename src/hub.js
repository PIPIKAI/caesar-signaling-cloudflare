import { DurableObject } from "cloudflare:workers";

const MAX_MESSAGE_BYTES = 1024 * 1024;
const enc = new TextEncoder();

async function timingSafeEqual(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function issueDynamicTurnCred(secret, peerId, ttlSec = 3600) {
  const user = `${Math.floor(Date.now() / 1000) + ttlSec}:${peerId}`;
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(user));
  const bytes = new Uint8Array(sig);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return { user, pass: btoa(bin) };
}

function parseStunList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeTurnTcp(raw) {
  if (!raw) return "";
  let u = raw.trim();
  if (!u.startsWith("turn:")) u = `turn:${u}`;
  if (!u.includes("?transport=")) u = `${u}?transport=tcp`;
  return u;
}

function sendJson(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

const HOST_DEFAULTS = {
  native_w: 0, native_h: 0, hdr: false, state: "idle",
  stream_w: 0, stream_h: 0, stream_fps: 0, stream_kbps: 0, stream_mode: "eco", encoder: "",
};
const STREAM_FIELDS = ["width", "height", "fps", "kbps"];
const BUILD_METADATA_FIELDS = ["build_version", "build_channel", "build_revision", "build_sdk_revision", "build_id"];

function buildMetadata(source) {
  const result = {};
  for (const key of BUILD_METADATA_FIELDS) {
    const value = source[key];
    if (typeof value === "string" && value.length && value.length <= 128 && !/[^A-Za-z0-9._+\-]/.test(value)) {
      result[key] = value;
    }
  }
  return result;
}

function streamMode(value) {
  if (typeof value !== "string") return undefined;
  const mode = value.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "").toLowerCase();
  return mode === "eco" || mode === "game" ? mode : undefined;
}

function streamConfig(msg) {
  const config = {};
  for (const field of STREAM_FIELDS) {
    const value = msg[field];
    if (!Number.isInteger(value) || value < 0 || value > 0x7fffffff) continue;
    if (field === "fps" && (value < 30 || value > 144)) continue;
    if (field === "kbps" && value === 0) continue;
    config[field] = value;
  }
  const mode = streamMode(msg.mode);
  if (mode) config.mode = mode;
  return config;
}

function sanitizeHostId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9_-]{1,48}$/.test(id) ? id : "default";
}

function hostMetadata(hostId, name = "") {
  return { ...HOST_DEFAULTS, host_id: hostId, name: name.trim().slice(0, 48) || hostId };
}

function updateHostMetadata(info, msg) {
  const aliases = { width: "stream_w", height: "stream_h", fps: "stream_fps", kbps: "stream_kbps" };
  if (msg.type === "host_hello") {
    for (const field of ["native_w", "native_h"]) {
      if (Number.isFinite(msg[field]) && msg[field] >= 0) info[field] = msg[field];
    }
    if (typeof msg.name === "string" && msg.name.trim()) info.name = msg.name.trim().slice(0, 48);
    if (typeof msg.encoder === "string") info.encoder = msg.encoder.slice(0, 64);
    // Display-only; discard stale claims when the same host re-registers.
    for (const key of BUILD_METADATA_FIELDS) delete info[key];
    Object.assign(info, buildMetadata(msg));
  }
  for (const [field, alias] of Object.entries(aliases)) {
    const value = msg[alias] ?? msg[field];
    if (Number.isFinite(value) && value >= 0) info[alias] = value;
  }
  info.stream_mode = streamMode(msg.stream_mode) ?? streamMode(msg.mode) ?? info.stream_mode ?? "eco";
  if (typeof msg.hdr === "boolean") info.hdr = msg.hdr;
  if (msg.state === "idle" || msg.state === "streaming") info.state = msg.state;
}

function attachment(ws) {
  const att = ws.deserializeAttachment();
  // Sockets accepted by the single-host hub can survive a code update.
  if (att?.role === "host" && !att.info) att.info = hostMetadata("default");
  if (att?.role === "viewer" && att.authed && att.attachedHostId === undefined) {
    att.attachedHostId = "default";
  }
  return att;
}

function closeSocket(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {}
}

async function fetchCloudflareTurn(env) {
  const key = encodeURIComponent(env.CF_TURN_TOKEN_ID);
  const response = await fetch(
    "https://rtc.live.cloudflare.com/v1/turn/keys/" + key + "/credentials/generate-ice-servers",
    {
      method: "POST",
      headers: { Authorization: "Bearer " + env.CF_TURN_API_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 3600 }),
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    },
  );
  if (!response.ok) return [];
  const { iceServers } = await response.json();
  if (!Array.isArray(iceServers)) return [];
  return iceServers.flatMap((server) => {
    if (typeof server?.username !== "string" || !server.username ||
        typeof server.credential !== "string" || !server.credential) return [];
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(
      (url) => typeof url === "string" && /^turns?:/.test(url),
    );
    return urls.length ? [{ urls, username: server.username, credential: server.credential }] : [];
  });
}

export class WebPlayHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}')
    );
    this.state = { viewerSeq: 0, hosts: Object.create(null), registry: Object.create(null) };
    this.operations = Promise.resolve();
    this.cfTurn = { servers: [], expiresAt: 0 };
    this.ctx.blockConcurrencyWhile(async () => {
      const saved = await this.ctx.storage.get("fleet_state");
      if (saved) {
        this.state.viewerSeq = Number(saved.viewerSeq) || 0;
        if (saved.hosts && typeof saved.hosts === "object") Object.assign(this.state.hosts, saved.hosts);
        if (saved.registry && typeof saved.registry === "object") Object.assign(this.state.registry, saved.registry);
        return;
      }
      const legacy = await this.ctx.storage.get("hub_state");
      if (legacy) {
        this.state.viewerSeq = Number(legacy.viewerSeq) || 0;
        this.state.hosts.default = {
          controllerId: legacy.controllerId || null,
          queue: Array.isArray(legacy.queue) ? legacy.queue : [],
        };
        await this.#saveState();
      }
    });
  }

  #run(operation) {
    // ICE requests yield. Keep overlapping joins, switches and closes in order.
    const result = this.operations.then(operation);
    this.operations = result.catch(() => {});
    return result;
  }

  #saveState() {
    return this.ctx.storage.put("fleet_state", this.state);
  }

  #active(excludeWs = null) {
    const hosts = new Map();
    const viewers = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      const att = attachment(ws);
      if (att?.role === "host") {
        hosts.set(att.info.host_id, { ws, att });
      } else if (att?.role === "viewer" && att.authed && att.id) {
        viewers.set(att.id, { ws, att });
      }
    }
    return { hosts, viewers };
  }

  get #forceRelay() {
    return this.env.FORCE_RELAY === "1" || this.env.FORCE_RELAY === "true";
  }

  async #cloudflareTurnServers() {
    if (!this.env.CF_TURN_TOKEN_ID || !this.env.CF_TURN_API_TOKEN) return [];
    if (Date.now() < this.cfTurn.expiresAt) return this.cfTurn.servers;
    const servers = await fetchCloudflareTurn(this.env).catch(() => []);
    this.cfTurn = { servers, expiresAt: Date.now() + (servers.length ? 600_000 : 15_000) };
    return servers;
  }

  #buildTurnCreds(peerId) {
    if (this.env.TURN_AUTH_SECRET) return issueDynamicTurnCred(this.env.TURN_AUTH_SECRET, peerId);
    return { user: this.env.TURN_USER || "", pass: this.env.TURN_PASS || "" };
  }

  async #buildBrowserIceServers(viewerId) {
    const stuns = this.env.BROWSER_STUN_URLS || this.env.STUN_URLS || "";
    const servers = parseStunList(stuns).map((s) => ({
      urls: s.startsWith("stun:") ? s : "stun:" + s,
    }));
    const { user, pass } = await this.#buildTurnCreds(viewerId);
    if (this.env.TURN_URL) {
      const url = this.env.TURN_URL;
      servers.push({ urls: url.startsWith("turn:") ? url : "turn:" + url, username: user, credential: pass });
    }
    if (this.env.TURN_TCP_URL) {
      servers.push({ urls: normalizeTurnTcp(this.env.TURN_TCP_URL), username: user, credential: pass });
    }
    servers.push(...await this.#cloudflareTurnServers());
    return servers;
  }

  async #notifyHostViewerJoin(ws, viewer) {
    if (!ws) return;
    const { user, pass } = await this.#buildTurnCreds("host-" + viewer.id);
    const stuns = this.env.HOST_STUN_URLS || this.env.STUN_URLS || "";
    const msg = {
      type: "viewer_join",
      viewer_id: viewer.id,
      force_relay: this.#forceRelay ? "1" : "0",
      stun_urls: parseStunList(stuns).map((s) => s.replace(/^stun:/i, "")).join(","),
      req_mode: "eco",
      ...viewer.streamRequest,
      viewer_password_verified: viewer.passwordVerified === true,
    };
    if (this.env.TURN_URL) msg.turn_url = this.env.TURN_URL;
    if (this.env.TURN_TCP_URL) msg.turn_tcp_url = normalizeTurnTcp(this.env.TURN_TCP_URL);
    if (user) msg.turn_user = user;
    if (pass) msg.turn_pass = pass;
    const cf = (await this.#cloudflareTurnServers())[0];
    if (cf) {
      msg.cf_turn_url = "turn.cloudflare.com:3478";
      msg.cf_turn_tcp_url = "turn:turn.cloudflare.com:3478?transport=tcp";
      msg.cf_turn_user = cf.username;
      msg.cf_turn_pass = cf.credential;
    }
    sendJson(ws, msg);
  }

  #upsertRegistry(info) {
    if (!info || !info.host_id) return;
    this.state.registry[info.host_id] = {
      host_id: info.host_id,
      name: info.name || info.host_id,
      native_w: info.native_w || 0,
      native_h: info.native_h || 0,
      hdr: Boolean(info.hdr),
      stream_w: info.stream_w || 0,
      stream_h: info.stream_h || 0,
      stream_fps: info.stream_fps || 0,
      stream_kbps: info.stream_kbps || 0,
      stream_mode: info.stream_mode || "eco",
      encoder: info.encoder || "",
      ...buildMetadata(info),
      last_seen: Date.now(),
    };
  }

  #broadcastHostsList(onlyWs = null, excludeWs = null) {
    const { hosts, viewers } = this.#active(excludeWs);
    const counts = new Map();
    for (const { att } of viewers.values()) {
      const id = att.attachedHostId;
      if (id) counts.set(id, (counts.get(id) || 0) + 1);
    }
    const list = [];
    const seen = new Set();
    for (const [id, { att }] of hosts.entries()) {
      seen.add(id);
      const reg = this.state.registry[id];
      list.push({
        ...HOST_DEFAULTS,
        ...att.info,
        online: true,
        last_seen: reg?.last_seen || Date.now(),
        viewer_count: counts.get(id) || 0,
      });
    }
    for (const [id, reg] of Object.entries(this.state.registry)) {
      if (seen.has(id) || !reg) continue;
      list.push({
        ...HOST_DEFAULTS,
        ...reg,
        host_id: id,
        online: false,
        state: "offline",
        viewer_count: counts.get(id) || 0,
      });
    }
    list.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (b.last_seen || 0) - (a.last_seen || 0);
    });
    const msg = { type: "hosts_list", hosts: list };
    if (onlyWs) {
      sendJson(onlyWs, msg);
    } else {
      for (const { ws } of viewers.values()) sendJson(ws, msg);
    }
  }

  #control(hostId) {
    return this.state.hosts[hostId] ??= { controllerId: null, queue: [] };
  }

  async #broadcastControlState(hostId, { promote = null, excludeWs = null } = {}) {
    const { hosts, viewers } = this.#active(excludeWs);
    const host = hosts.get(hostId);
    const attached = new Map([...viewers].filter(([, { att }]) => att.attachedHostId === hostId));
    const state = this.#control(hostId);
    if (!attached.has(state.controllerId)) state.controllerId = null;
    state.queue = state.queue.filter((id) => attached.has(id) && id !== state.controllerId);
    state.controllerId ||= state.queue.shift() || (attached.has(promote) ? promote : null);
    if (!attached.size) delete this.state.hosts[hostId];
    await this.#saveState();

    const msg = {
      type: "control_state",
      host_id: hostId,
      host_name: host?.att.info.name || hostId,
      host_online: Boolean(host),
      controller_id: state.controllerId || "",
      controller_name: attached.get(state.controllerId)?.att.name || "",
      queue: state.queue.map((id) => ({ id, name: attached.get(id).att.name })),
      viewer_count: attached.size,
    };
    for (const [id, { ws }] of attached) sendJson(ws, { ...msg, your_id: id });
    if (host) sendJson(host.ws, { type: "set_controller", viewer_id: msg.controller_id });
  }

  async #admitViewer(ws, att) {
    this.state.viewerSeq += 1;
    att.id = "v" + this.state.viewerSeq;
    att.name ||= "玩家#" + this.state.viewerSeq;
    att.authed = true;
    ws.serializeAttachment(att);
    await this.#saveState();
    sendJson(ws, { type: "viewer_ready", viewer_id: att.id, name: att.name });
    this.#broadcastHostsList(ws);
    if (att.targetHostId != null) await this.#attachViewer(ws, att, att.targetHostId, {});
  }

  async #detachViewer(ws, att) {
    const hostId = att.attachedHostId;
    if (!hostId) return;
    const host = this.#active().hosts.get(hostId);
    att.attachedHostId = null;
    delete att.streamRequest;
    ws.serializeAttachment(att);
    if (host) sendJson(host.ws, { type: "viewer_leave", viewer_id: att.id });
    await this.#broadcastControlState(hostId);
  }

  async #welcomeViewer(ws, att, hostId, hostName) {
    sendJson(ws, {
      type: "welcome",
      viewer_id: att.id,
      host_id: hostId,
      host_name: hostName || hostId,
      name: att.name,
      ice_servers: await this.#buildBrowserIceServers(att.id),
      force_relay: this.#forceRelay,
    });
  }

  async #attachViewer(ws, att, hostId, msg) {
    const host = this.#active().hosts.get(hostId);
    if (att.attachedHostId === hostId) {
      // Restart the peer session in place, retaining its controller or queue position.
      if (host) sendJson(host.ws, { type: "viewer_leave", viewer_id: att.id });
    } else {
      await this.#detachViewer(ws, att);
    }
    att.attachedHostId = hostId;
    att.streamRequest = Object.fromEntries(
      Object.entries(streamConfig(msg)).map(([key, value]) => ["req_" + key, value]),
    );
    ws.serializeAttachment(att);

    await this.#welcomeViewer(ws, att, hostId, host?.att.info.name);
    await this.#broadcastControlState(hostId, { promote: att.id });
    await this.#notifyHostViewerJoin(host?.ws, att);
    this.#broadcastHostsList();
  }

  async fetch(request) {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const url = new URL(request.url);
    const role = url.searchParams.get("role") || "viewer";
    if (role === "host" && this.env.HOST_TOKEN) {
      const token = url.searchParams.get("token") || "";
      if (!(await timingSafeEqual(token, this.env.HOST_TOKEN))) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    return this.#run(async () => {
      const [client, server] = Object.values(new WebSocketPair());
      const name = url.searchParams.get("name") || "";
      const target = url.searchParams.get("host_id");
      const hostId = sanitizeHostId(target);
      this.ctx.acceptWebSocket(server);

      if (role === "host") {
        const { hosts, viewers } = this.#active(server);
        const previous = hosts.get(hostId);
        const info = hostMetadata(hostId, name);
        server.serializeAttachment({ role: "host", info });
        this.#upsertRegistry(info);
        await this.#saveState();
        if (previous) {
          previous.ws.serializeAttachment({ role: "host_replaced" });
          closeSocket(previous.ws, 1000, "replaced");
        }
        await this.#broadcastControlState(hostId);
        for (const viewer of viewers.values()) {
          if (viewer.att.attachedHostId !== hostId) continue;
          await this.#welcomeViewer(viewer.ws, viewer.att, hostId, info.name);
          await this.#notifyHostViewerJoin(server, viewer.att);
        }
        this.#broadcastHostsList();
      } else {
        const att = {
          role: "viewer",
          name: name.trim().slice(0, 24),
          authed: false,
          failCount: 0,
          targetHostId: target === null ? null : hostId,
          attachedHostId: null,
        };
        if (this.env.VIEWER_PASSWORD) {
          server.serializeAttachment(att);
          sendJson(server, { type: "auth_required" });
        } else {
          await this.#admitViewer(server, att);
        }
      }
      return new Response(null, { status: 101, webSocket: client });
    });
  }

  webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_MESSAGE_BYTES) return;
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;

    return this.#run(async () => {
      const att = attachment(ws);
      if (msg.type === "ping") {
        sendJson(ws, { type: "pong" });
      } else if (att?.role === "host") {
        if (msg.type === "host_paused") {
          const hostId = att.info.host_id;
          if (this.#active().hosts.get(hostId)?.ws !== ws) return;
          ws.serializeAttachment(null);
          delete this.state.registry[hostId];
          closeSocket(ws, 1000, "host paused");
          await this.#saveState();
          await this.#broadcastControlState(hostId, { excludeWs: ws });
          this.#broadcastHostsList(null, ws);
        } else if (msg.type === "host_hello" || msg.type === "host_status") {
          updateHostMetadata(att.info, msg);
          ws.serializeAttachment(att);
          this.#upsertRegistry(att.info);
          await this.#saveState();
          this.#broadcastHostsList();
        } else if (msg.type === "signal") {
          const target = this.#active().viewers.get(msg.viewer_id);
          if (target?.att.attachedHostId === att.info.host_id) {
            sendJson(target.ws, { type: "signal", payload: msg.payload ?? "" });
          }
        }
      } else if (att?.role === "viewer") {
        await this.#viewerMessage(ws, att, msg);
      }
    });
  }

  async #viewerMessage(ws, att, msg) {
    if (!att.authed) {
      if (msg.type !== "auth" || att.failCount >= 10) return;
      if (typeof msg.password === "string" && this.env.VIEWER_PASSWORD &&
          await timingSafeEqual(msg.password, this.env.VIEWER_PASSWORD)) {
        sendJson(ws, { type: "auth_ok" });
        att.passwordVerified = true;
        await this.#admitViewer(ws, att);
      } else {
        att.failCount += 1;
        ws.serializeAttachment(att);
        sendJson(ws, { type: "auth_error", message: "访问口令错误，请重试" });
        if (att.failCount >= 10) closeSocket(ws, 1008, "too many auth failures");
      }
      return;
    }

    if (msg.type === "attach_host") {
      await this.#attachViewer(ws, att, sanitizeHostId(msg.host_id), msg);
    } else if (msg.type === "detach_host" && att.attachedHostId) {
      await this.#detachViewer(ws, att);
      this.#broadcastHostsList();
    } else if (msg.type === "forget_host" && typeof msg.host_id === "string") {
      const targetId = sanitizeHostId(msg.host_id);
      const { hosts } = this.#active();
      if (!hosts.has(targetId) && this.state.registry[targetId]) {
        delete this.state.registry[targetId];
        await this.#saveState();
        this.#broadcastHostsList();
      }
    } else if (att.attachedHostId) {
      await this.#attachedViewerMessage(ws, att, msg);
    }
  }

  async #attachedViewerMessage(ws, att, msg) {
    const hostId = att.attachedHostId;
    const id = att.id;
    const state = this.#control(hostId);
    if (msg.type === "request_control") {
      if (!state.controllerId) {
        state.controllerId = id;
      } else if (state.controllerId !== id && !state.queue.includes(id)) {
        state.queue.push(id);
      }
      await this.#broadcastControlState(hostId);
    } else if (msg.type === "release_control") {
      if (state.controllerId === id) state.controllerId = null;
      state.queue = state.queue.filter((vid) => vid !== id);
      await this.#broadcastControlState(hostId);
    } else if (msg.type === "signal" || (msg.type === "set_stream_config" && state.controllerId === id)) {
      const host = this.#active().hosts.get(hostId);
      if (!host) return;
      const outgoing = { type: msg.type, viewer_id: id };
      if (msg.type === "signal") {
        outgoing.payload = msg.payload ?? "";
      } else {
        const config = streamConfig(msg);
        if (!Object.keys(config).length) return;
        Object.assign(outgoing, config);
        att.streamRequest ||= {};
        for (const [key, value] of Object.entries(config)) att.streamRequest["req_" + key] = value;
        ws.serializeAttachment(att);
      }
      sendJson(host.ws, outgoing);
    }
  }

  #disconnect(ws, code, reason) {
    return this.#run(async () => {
      const att = attachment(ws);
      if (att?.role === "host" || att?.role === "viewer") ws.serializeAttachment(null);
      closeSocket(ws, code, reason);
      if (att?.role === "host") {
        this.#upsertRegistry(att.info);
        await this.#saveState();
        await this.#broadcastControlState(att.info.host_id, { excludeWs: ws });
        this.#broadcastHostsList(null, ws);
      } else if (att?.role === "viewer" && att.attachedHostId) {
        const hostId = att.attachedHostId;
        const host = this.#active(ws).hosts.get(hostId);
        if (host) sendJson(host.ws, { type: "viewer_leave", viewer_id: att.id });
        await this.#broadcastControlState(hostId, { excludeWs: ws });
        this.#broadcastHostsList(null, ws);
      }
    });
  }

  webSocketClose(ws, code, reason) {
    return this.#disconnect(ws, code || 1000, reason || "");
  }

  webSocketError(ws) {
    return this.#disconnect(ws, 1011, "socket error");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json(
        {
          service: "caesar-webplay",
          status: "ok",
          auth_enabled: Boolean(env.VIEWER_PASSWORD),
          host_token_enabled: Boolean(env.HOST_TOKEN),
          dynamic_turn: Boolean(env.TURN_AUTH_SECRET),
          multi_host: true,
          cf_turn_enabled: Boolean(env.CF_TURN_TOKEN_ID && env.CF_TURN_API_TOKEN),
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (url.pathname === "/ws") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return new Response("Upgrade Required", { status: 426 });
      }
      const room = url.searchParams.get("room") || "default";
      const id = env.WEBPLAY_HUB.idFromName(room);
      const stub = env.WEBPLAY_HUB.get(id);
      return stub.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};
