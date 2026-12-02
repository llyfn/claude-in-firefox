import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { encode, onMessages } from "../../host/src/framing.js";
import { BridgeClient, GROUP_NAME_ENV, LOGO, formatDate, NOT_CONNECTED_MESSAGE, TITLE_TAIL_BYTES, callTool, sessionLabel } from "../../host/src/mcp-server.js";
import { startNativeHost } from "../../host/src/native-host.js";
import { TOOLS } from "../../host/src/tools.js";
import { tempAddress } from "./helpers/address.js";

const ok = (text) => ({ content: [{ type: "text", text }], isError: false });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeBridge(handler) {
  const calls = [];
  return { calls, call: async (tool, args, timeoutMs) => { calls.push({ tool, args, timeoutMs }); return handler(tool, args); } };
}

test("the 14 tools have unique names and object input schemas", () => {
  assert.equal(TOOLS.length, 14);
  assert.equal(new Set(TOOLS.map((t) => t.name)).size, 14);
  for (const tool of TOOLS) assert.equal(tool.inputSchema.type, "object", tool.name);
});

test("unknown tools and missing required arguments never reach Firefox", async () => {
  const bridge = fakeBridge(() => ok("unexpected"));
  await assert.rejects(callTool(bridge, "teleport", {}), /Unknown tool: teleport/);
  await assert.rejects(callTool(bridge, "navigate", { tabId: 1 }), /missing required argument\(s\): url/);
  assert.equal(bridge.calls.length, 0);
});

test("ordinary tools are forwarded with the 30 s timeout", async () => {
  const bridge = fakeBridge(() => ok("done"));
  assert.deepEqual(await callTool(bridge, "tabs_create", {}), ok("done"));
  assert.deepEqual(bridge.calls, [{ tool: "tabs_create", args: {}, timeoutMs: 30_000 }]);
});

test("browser_batch runs actions in order, prefixes text and passes images through", async () => {
  const image = { type: "image", data: "AAAA", mimeType: "image/jpeg" };
  const bridge = fakeBridge((tool) => (tool === "computer" ? { content: [{ type: "text", text: "shot" }, image], isError: false } : ok(`ran ${tool}`)));
  const result = await callTool(bridge, "browser_batch", { actions: [{ name: "navigate", input: { tabId: 1, url: "x" } }, { name: "computer", input: { tabId: 1, action: "screenshot" } }] });
  assert.deepEqual(bridge.calls.map((c) => c.tool), ["navigate", "computer"]);
  assert.deepEqual(result.content, [{ type: "text", text: "[0:navigate] ran navigate" }, { type: "text", text: "[1:computer] shot" }, image]);
  assert.equal(result.isError, undefined);
});

test("browser_batch stops at the first error", async () => {
  const bridge = fakeBridge((tool) => (tool === "find" ? { content: [{ type: "text", text: "boom" }], isError: true } : ok("fine")));
  const result = await callTool(bridge, "browser_batch", {
    actions: [{ name: "find", input: { tabId: 1, query: "q" } }, { name: "tabs_create", input: {} }],
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: "[0:find] boom" }]);
  assert.deepEqual(bridge.calls.map((c) => c.tool), ["find"]);
});

test("browser_batch rejects nesting and bad action lists", async () => {
  const bridge = fakeBridge(() => ok("fine"));
  const nested = await callTool(bridge, "browser_batch", { actions: [{ name: "browser_batch", input: { actions: [] } }] });
  assert.equal(nested.isError, true);
  assert.match(nested.content[0].text, /cannot be nested/);
  await assert.rejects(callTool(bridge, "browser_batch", { actions: [] }), /1-50/);
});

test("file_upload reads files into base64 with names and mime types", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfb-upload-"));
  fs.writeFileSync(path.join(dir, "note.txt"), "hello");
  const bridge = fakeBridge(() => ok("uploaded"));
  await callTool(bridge, "file_upload", { tabId: 1, ref: "ref_1", paths: [path.join(dir, "note.txt")] });
  assert.deepEqual(bridge.calls[0].args, { tabId: 1, ref: "ref_1", files: [{ name: "note.txt", mimeType: "text/plain", base64: Buffer.from("hello").toString("base64") }] });
});

test("file_upload rejects directories and totals over 10 MB", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfb-upload-"));
  const big = path.join(dir, "big.bin");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, 10 * 1024 * 1024 + 1);
  const bridge = fakeBridge(() => ok("uploaded"));
  await assert.rejects(callTool(bridge, "file_upload", { tabId: 1, ref: "ref_1", paths: [dir] }), /is not a regular file/);
  await assert.rejects(callTool(bridge, "file_upload", { tabId: 1, ref: "ref_1", paths: [big] }), /exceeds 10 MB/);
  assert.equal(bridge.calls.length, 0);
});

async function fakeHost(socketPath, onCall, onHello = () => {}) {
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    onMessages(socket, (msg) => {
      received.push(msg);
      const reply = (r) => socket.write(encode(r));
      if (msg.type === "call") onCall(msg, reply);
      if (msg.type === "hello") onHello(msg, reply, socket);
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return { received, close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); }) };
}

test("BridgeClient reports not connected when no host is listening", async () => {
  const client = new BridgeClient({ address: tempAddress(), sessionId: "s" });
  await assert.rejects(client.call("tabs_create", {}, 1000), { message: NOT_CONNECTED_MESSAGE });
  const missing = new BridgeClient({ address: "/tmp/cfb-does-not-exist/bridge.sock", sessionId: "s" });
  await assert.rejects(missing.call("tabs_create", {}, 1000), { message: NOT_CONNECTED_MESSAGE });
});

test("BridgeClient sends hello once and resolves results by id", async (t) => {
  const socketPath = tempAddress();
  const host = await fakeHost(socketPath, (msg, reply) => reply({ type: "result", id: msg.id, content: [{ type: "text", text: `${msg.tool} ok` }], isError: false }));
  const client = new BridgeClient({ address: socketPath, sessionId: "s1" });
  t.after(async () => { client.close(); await host.close(); });
  const [a, b] = await Promise.all([client.call("tabs_create", {}, 1000), client.call("tabs_context", {}, 1000)]);
  assert.equal(a.content[0].text, "tabs_create ok");
  assert.equal(b.content[0].text, "tabs_context ok");
  assert.deepEqual(host.received.filter((m) => m.type === "hello"), [{ type: "hello", sessionId: "s1" }]);
  assert.equal(host.received.filter((m) => m.type === "call").every((m) => m.sessionId === "s1"), true);
});

test("BridgeClient announces its label in hello, read when it connects, and leaves an empty one out", async (t) => {
  const socketPath = tempAddress();
  const host = await fakeHost(socketPath, (msg, reply) => reply({ type: "result", id: msg.id, content: [], isError: false }));
  let label = "First";
  const client = new BridgeClient({ address: socketPath, label: async () => label, sessionId: "s1" });
  const unnamed = new BridgeClient({ address: socketPath, label: () => "", sessionId: "s2" });
  t.after(async () => { client.close(); unnamed.close(); await host.close(); });
  label = "My chat";
  await client.call("tabs_context", {}, 1000);
  await unnamed.call("tabs_context", {}, 1000);
  const hellos = host.received.filter((m) => m.type === "hello");
  assert.deepEqual(hellos.find((m) => m.sessionId === "s1"), { type: "hello", sessionId: "s1", label: "My chat" });
  assert.deepEqual(hellos.find((m) => m.sessionId === "s2"), { type: "hello", sessionId: "s2" });
});

test("sessionLabel gives the newest chat title in the transcript, else the folder name, and null outside Claude Code", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cfb-label-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, ".claude", "projects", "D--work");
  fs.mkdirSync(project, { recursive: true });
  const line = (o) => `${JSON.stringify(o)}\n`;
  fs.writeFileSync(path.join(project, "s1.jsonl"), [
    line({ type: "custom-title", customTitle: "Old" }),
    line({ type: "custom-title", customTitle: "Handoff: \"ping\" 🪪" }),
    line({ type: "user", message: { content: 'say "customTitle":"Fake"' } }),
    line({ type: "assistant" }),
  ].join(""));
  fs.writeFileSync(path.join(project, "s2.jsonl"), line({ type: "custom-title", customTitle: "Too far back" }) + "x".repeat(TITLE_TAIL_BYTES));
  const env = (id) => ({ CLAUDE_CODE_SESSION_ID: id });
  const now = new Date(2026, 11, 2, 7, 5, 9);
  const label = (vars, pattern) => sessionLabel({ env: pattern === undefined ? vars : { ...vars, [GROUP_NAME_ENV]: pattern }, cwd: "/w/repo", homeDir: home, now });
  assert.equal(await label(env("s1")), 'Claude · Handoff: "ping" 🪪');
  assert.equal(await label({ ...env("s1"), CLAUDE_CONFIG_DIR: path.join(home, "nowhere") }), "Claude · repo");
  assert.equal(await label(env("s2")), "Claude · repo");
  assert.equal(await label(env("../s1")), "Claude · repo");
  assert.equal(await label({}), null);
  assert.equal(await label(env("s1"), "{logo} {folder} / {chat}"), `${LOGO} repo / Handoff: "ping" 🪪`);
  assert.equal(await label(env("s2"), "{chat}"), null);
  assert.equal(await label({}, "Mindtec {date} {time} #{n}"), "Mindtec 2026-12-02 07:05 #{n}");
  assert.equal(await label({}, "{date:DD/MM/YY} {time:HH:mm:ss} {date:x} {nope} {folder:x} {constructor}"), "02/12/26 07:05:09 x {nope} {folder:x} {constructor}");
});

test("formatDate fills each token zero-padded and keeps other text", () => {
  assert.equal(formatDate(new Date(2026, 0, 5, 9, 3, 4), "YYYY-MM-DD HH:mm:ss (YY) h"), "2026-01-05 09:03:04 (26) h");
});

test("BridgeClient times out slow calls", async (t) => {
  const socketPath = tempAddress();
  const host = await fakeHost(socketPath, () => {});
  const client = new BridgeClient({ address: socketPath, sessionId: "s" });
  t.after(async () => { client.close(); await host.close(); });
  await assert.rejects(client.call("navigate", {}, 50), /navigate timed out/);
});

test("BridgeClient fails pending calls when the host goes away and reconnects on the next call", async (t) => {
  const socketPath = tempAddress();
  const first = await fakeHost(socketPath, () => {});
  const client = new BridgeClient({ address: socketPath, sessionId: "s" });
  const pending = client.call("navigate", {}, 5000);
  await sleep(50);
  await first.close();
  await assert.rejects(pending, /Connection to Firefox lost/);
  fs.rmSync(socketPath, { force: true });
  const second = await fakeHost(socketPath, (msg, reply) => reply({ type: "result", id: msg.id, content: [], isError: false }));
  t.after(async () => { client.close(); await second.close(); });
  assert.deepEqual(await client.call("tabs_create", {}, 1000), { content: [], isError: false });
  assert.equal(second.received[0].type, "hello");
});

test("stringified coordinates and batch actions are coerced before reaching Firefox", async () => {
  const bridge = fakeBridge(() => ok("done"));
  await callTool(bridge, "computer", { action: "left_click", tabId: "3", coordinate: "[10, 20]" });
  assert.deepEqual(bridge.calls[0].args, { action: "left_click", tabId: 3, coordinate: [10, 20] });
  await callTool(bridge, "browser_batch", { actions: JSON.stringify([{ name: "navigate", input: { tabId: "3", url: "a.test" } }]) });
  assert.deepEqual(bridge.calls[1].args, { tabId: 3, url: "a.test" });
});

test("wait calls get their duration plus 10 s and other calls 30 s", async () => {
  const bridge = fakeBridge(() => ok("done"));
  await callTool(bridge, "computer", { action: "wait", duration: 30, tabId: 1 });
  await callTool(bridge, "computer", { action: "wait", duration: 2, tabId: 1 });
  await callTool(bridge, "computer", { action: "screenshot", tabId: 1 });
  assert.deepEqual(bridge.calls.map((c) => c.timeoutMs), [40_000, 30_000, 30_000]);
});

test("with the Windows transport the client skips directory checks", { skip: process.platform === "win32" && "Unix sockets and file modes" }, async (t) => {
  const dir = fs.mkdtempSync("/tmp/cfb-win-");
  fs.chmodSync(dir, 0o755);
  const address = path.join(dir, "bridge.sock");
  const host = await fakeHost(address, (msg, reply) => reply({ type: "result", id: msg.id, content: [{ type: "text", text: "ok" }], isError: false }));
  const client = new BridgeClient({ address, sessionId: "s", platform: "win32" });
  t.after(async () => { client.close(); await host.close(); });
  assert.deepEqual(await client.call("tabs_create", {}, 1000), { content: [{ type: "text", text: "ok" }], isError: false });
});

test("an address or key that cannot be resolved reads as not connected", async () => {
  const client = new BridgeClient({ address: () => { throw new Error("No valid bridge pipe name in X."); }, sessionId: "s" });
  await assert.rejects(client.call("tabs_create", {}, 1000), { message: `${NOT_CONNECTED_MESSAGE} (No valid bridge pipe name in X.)` });
  const keyless = new BridgeClient({ address: tempAddress(), key: () => { throw new Error("No valid bridge key in Y."); }, sessionId: "s", platform: "win32" });
  await assert.rejects(keyless.call("tabs_create", {}, 1000), { message: `${NOT_CONNECTED_MESSAGE} (No valid bridge key in Y.)` });
});

const KEY = "0f".repeat(32);
const UNVERIFIED = /^The process serving the bridge pipe could not prove that it holds the key in pipe-key, so another program may be using the pipe name\.$/;

test("on Windows the client completes the key handshake with the native host and its calls work", async (t) => {
  const address = tempAddress();
  const input = new PassThrough();
  const output = new PassThrough();
  const host = await startNativeHost({ input, output, address, key: KEY, platform: "win32" });
  onMessages(output, (msg) => {
    if (msg.type === "call") input.write(encode({ type: "result", id: msg.id, content: [{ type: "text", text: `${msg.tool} ok` }], isError: false }));
  });
  const client = new BridgeClient({ address, key: () => KEY, sessionId: "s", platform: "win32" });
  t.after(() => { client.close(); host.close(); });
  assert.deepEqual(await client.call("tabs_create", {}, 1000), { content: [{ type: "text", text: "tabs_create ok" }], isError: false });
  assert.deepEqual(await client.call("tabs_context", {}, 1000), { content: [{ type: "text", text: "tabs_context ok" }], isError: false });
});

test("on Windows a pipe server that cannot prove it holds the key is refused and never sent a call", async (t) => {
  const answers = {
    "a wrong proof": (msg, reply) => reply({ type: "welcome", proof: "0".repeat(64) }),
    "no proof": (msg, reply) => reply({ type: "welcome" }),
    "a closed pipe": (msg, reply, socket) => socket.destroy(),
  };
  for (const [answer, onHello] of Object.entries(answers)) {
    const address = tempAddress();
    const host = await fakeHost(address, () => {}, onHello);
    const client = new BridgeClient({ address, key: KEY, sessionId: "s", platform: "win32" });
    t.after(async () => { client.close(); await host.close(); });
    await assert.rejects(client.call("tabs_create", {}, 1000), { message: UNVERIFIED }, answer);
    assert.deepEqual(host.received.map((m) => m.type), ["hello"], answer);
    assert.match(host.received[0].nonce, /^[0-9a-f]{64}$/, answer);
  }
});

test("on Windows a pipe server that never answers hello is refused once the handshake bound passes", async (t) => {
  const address = tempAddress();
  const host = await fakeHost(address, () => {});
  const client = new BridgeClient({ address, key: KEY, sessionId: "s", platform: "win32", handshakeTimeoutMs: 100 });
  t.after(async () => { client.close(); await host.close(); });
  const started = Date.now();
  await assert.rejects(client.call("tabs_create", {}, 3000), { message: UNVERIFIED });
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(host.received.map((m) => m.type), ["hello"]);
});
