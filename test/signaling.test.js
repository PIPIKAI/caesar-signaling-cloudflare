import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../node_modules/wrangler/wrangler-dist/cli.js", import.meta.url));
const hostToken = "isolated-test-host-token";
const viewerPassword = "isolated-test-viewer-password";

async function worker(t, bindings = {}) {
  // Run the actual config in isolation: no production routes, local secrets, or state.
  const dir = await mkdtemp(join(tmpdir(), "caesar-signal-test-"));
  await cp(new URL("../src", import.meta.url), join(dir, "src"), { recursive: true });
  await cp(new URL("../wrangler.toml", import.meta.url), join(dir, "wrangler.toml"));
  const args = Object.entries(bindings).flatMap(([key, value]) => ["--var", key + ":" + value]);
  const proc = spawn(process.execPath, [cli, "dev", "--local", "--ip", "127.0.0.1", "--port", "0", ...args],
    { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(proc, "exit");
  t.after(async () => {
    proc.kill();
    await exit;
    await rm(dir, { recursive: true, force: true });
  });
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Worker did not start: " + output)), 15000);
    exit.then(([status]) => { clearTimeout(timer); reject(new Error("Worker exited: " + status + "\n" + output)); });
    proc.stderr.on("data", data => { output += data; });
    proc.stdout.on("data", data => {
      output += data;
      const ready = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
      if (ready) { clearTimeout(timer); resolve(ready[1]); }
    });
  });
}

function rejectedUpgrade(base, path) {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { headers: {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    }}, response => { response.resume(); resolve(response.statusCode); });
    req.on("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("Unexpected WebSocket upgrade"));
    });
    req.on("error", reject);
    req.end();
  });
}

function connect(base, path) {
  return new WebSocket(base.replace(/^http/, "ws") + path);
}

function nextMessage(ws, matches) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", listener);
      reject(new Error("Expected signaling message was not received"));
    }, 2500);
    function listener(event) {
      const msg = JSON.parse(event.data);
      if (!matches(msg)) return;
      clearTimeout(timer);
      ws.removeEventListener("message", listener);
      resolve(msg);
    }
    ws.addEventListener("message", listener);
  });
}

test("a fresh Worker fails closed with missing or incomplete secrets", async t => {
  for (const bindings of [{}, { HOST_TOKEN: hostToken, VIEWER_PASSWORD: " " }]) {
    const base = await worker(t, bindings);
    const health = await fetch(base + "/health");
    assert.equal(health.status, 503);
    assert.equal((await health.json()).status, "setup_required");
    for (const role of ["host", "viewer"]) {
      assert.equal(await rejectedUpgrade(base, "/ws?role=" + role), 503);
    }
  }
});

test("a configured Worker exposes its address and authenticates viewers and hosts", async t => {
  const base = await worker(t, { HOST_TOKEN: hostToken, VIEWER_PASSWORD: viewerPassword });
  const root = await fetch(base + "/");
  assert.equal(root.status, 200);
  assert.equal((await root.json()).signaling_url, "wss://" + new URL(base).host + "/ws");
  const health = await fetch(base + "/health");
  assert.equal(health.status, 200);
  const info = await health.json();
  assert.equal(info.host_token_enabled, true);
  assert.equal(info.auth_enabled, true);
  assert.equal(info.cf_turn_enabled, false);
  assert.equal(await rejectedUpgrade(base, "/ws?role=host&host_id=testhost"), 401);
  const hostWs = connect(base, "/ws?role=host&host_id=testhost&token=" + hostToken);
  t.after(() => hostWs.close());
  await once(hostWs, "open", { signal: AbortSignal.timeout(3500) });
  const viewerWs = connect(base, "/ws?role=viewer");
  t.after(() => viewerWs.close());
  await nextMessage(viewerWs, msg => msg.type === "auth_required");
  const denied = nextMessage(viewerWs, msg => msg.type === "auth_error");
  viewerWs.send(JSON.stringify({ type: "auth", password: "invalid-test-value" }));
  await denied;
  const auth = nextMessage(viewerWs, msg => msg.type === "auth_ok");
  const devices = nextMessage(viewerWs, msg => msg.type === "hosts_list");
  viewerWs.send(JSON.stringify({ type: "auth", password: viewerPassword }));
  const [, list] = await Promise.all([auth, devices]);
  assert.ok(list.hosts.some(host => host.host_id === "testhost"));
  const welcome = nextMessage(viewerWs, msg => msg.type === "welcome");
  const join = nextMessage(hostWs, msg => msg.type === "viewer_join");
  viewerWs.send(JSON.stringify({ type: "attach_host", host_id: "testhost" }));
  const [viewConfig, hostConfig] = await Promise.all([welcome, join]);
  const compatible = ["stun.chat.bilibili.com:3478", "stun.miwifi.com:3478"];
  // Existing Windows builds ignore stun:*.cloudflare.com.
  const nativeStun = viewConfig.ice_servers.map(server => server.urls)
    .filter(url => typeof url === "string" && url.startsWith("stun:") && !url.includes("cloudflare.com"));
  for (const endpoint of compatible) {
    assert.ok(nativeStun.includes("stun:" + endpoint), "Windows viewer must receive compatible STUN");
    assert.ok(hostConfig.stun_urls.split(",").includes(endpoint), "Windows host must receive compatible STUN");
  }
  assert.equal(viewConfig.force_relay, false);
  viewerWs.close();
  hostWs.close();
});
