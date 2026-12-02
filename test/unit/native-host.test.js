import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { Decoder, FIREFOX_SPLIT_THRESHOLD, encode } from "../../host/src/framing.js";
import { startNativeHost } from "../../host/src/native-host.js";
import { tempAddress } from "./helpers/address.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function messageQueue(stream) {
  const decoder = new Decoder();
  const queue = [];
  const waiters = [];
  stream.on("data", (chunk) => {
    for (const msg of decoder.push(chunk)) {
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });
  return { next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => waiters.push(resolve))) };
}

async function startHost(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const socketPath = tempAddress("sock");
  const host = await startNativeHost({ input, output, address: socketPath, ...options });
  return { input, socketPath, host, fromHost: messageQueue(output) };
}

const connectError = (address) =>
  new Promise((resolve) => {
    const probe = net.connect(address);
    probe.once("connect", () => { probe.destroy(); resolve(null); });
    probe.once("error", (err) => resolve(err.code));
  });

async function connectClient(socketPath) {
  const socket = net.connect(socketPath);
  await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  return { socket, messages: messageQueue(socket), send: (msg) => socket.write(encode(msg)) };
}

test("calls are forwarded with a client-prefixed id and results are routed back", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  client.send({ type: "hello", sessionId: "s1" });
  client.send({ type: "call", id: 5, sessionId: "s1", tool: "navigate", args: { url: "x" } });
  assert.deepEqual(await h.fromHost.next(), { type: "call", id: "1:5", sessionId: "s1", tool: "navigate", args: { url: "x" } });
  h.input.write(encode({ type: "result", id: "1:5", content: [{ type: "text", text: "ok" }], isError: false }));
  assert.deepEqual(await client.messages.next(), { type: "result", id: 5, content: [{ type: "text", text: "ok" }], isError: false });
  client.socket.destroy();
});

test("calls use the session announced in hello and are ignored before it", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  client.send({ type: "call", id: 1, sessionId: "forged", tool: "t", args: {} });
  client.send({ type: "hello", sessionId: "real" });
  client.send({ type: "call", id: 2, sessionId: "forged", tool: "t", args: {} });
  assert.deepEqual(await h.fromHost.next(), { type: "call", id: "1:2", sessionId: "real", tool: "t", args: {} });
  client.socket.destroy();
});

test("the label announced in hello travels with every call of that client", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  client.send({ type: "hello", sessionId: "s1", label: "My chat" });
  client.send({ type: "call", id: 1, sessionId: "s1", tool: "t", args: {} });
  assert.deepEqual(await h.fromHost.next(), { type: "call", id: "1:1", sessionId: "s1", label: "My chat", tool: "t", args: {} });
  client.socket.destroy();
});

test("with a key the host answers the nonce in hello with an HMAC of it and keeps the session", async (t) => {
  const key = "0f".repeat(32);
  const h = await startHost({ key });
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  client.send({ type: "hello", sessionId: "s1", nonce: "n1" });
  assert.deepEqual(await client.messages.next(), { type: "welcome", proof: createHmac("sha256", Buffer.from(key, "hex")).update("n1").digest("hex") });
  client.send({ type: "call", id: 1, sessionId: "s1", tool: "t", args: {} });
  assert.deepEqual(await h.fromHost.next(), { type: "call", id: "1:1", sessionId: "s1", tool: "t", args: {} });
  client.socket.destroy();
});

test("with a key the host does not answer a hello without a string nonce", async (t) => {
  const h = await startHost({ key: "0f".repeat(32) });
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  client.send({ type: "hello", sessionId: "s1", nonce: 5 });
  client.send({ type: "call", id: 1, sessionId: "s1", tool: "t", args: {} });
  assert.equal((await h.fromHost.next()).id, "1:1");
  h.input.write(encode({ type: "result", id: "1:1", content: [], isError: false }));
  assert.equal((await client.messages.next()).type, "result");
  client.socket.destroy();
});

test("a null frame from a client is ignored and the host keeps serving it", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  client.send(null);
  client.send({ type: "hello", sessionId: "s1" });
  client.send({ type: "call", id: 1, sessionId: "s1", tool: "t", args: {} });
  assert.deepEqual(await h.fromHost.next(), { type: "call", id: "1:1", sessionId: "s1", tool: "t", args: {} });
  h.input.write(encode({ type: "result", id: "1:1", content: [], isError: false }));
  assert.deepEqual(await client.messages.next(), { type: "result", id: 1, content: [], isError: false });
  client.socket.destroy();
});

test("a client whose frame makes the host throw is disconnected and other clients are still served", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const a = await connectClient(h.socketPath);
  const b = await connectClient(h.socketPath);
  a.socket.on("error", () => {});
  b.send({ type: "hello", sessionId: "B" });
  a.send({ type: "hello", sessionId: "A" });
  a.send({ type: "call", id: { toString: 0 }, sessionId: "A", tool: "t", args: {} });
  await once(a.socket, "close");
  assert.deepEqual(await h.fromHost.next(), { type: "session_closed", sessionId: "A" });
  b.send({ type: "call", id: 7, sessionId: "B", tool: "t", args: {} });
  const call = await h.fromHost.next();
  assert.deepEqual([call.type, call.sessionId], ["call", "B"]);
  h.input.write(encode({ type: "result", id: call.id, content: [], isError: false }));
  assert.deepEqual(await b.messages.next(), { type: "result", id: 7, content: [], isError: false });
  b.socket.destroy();
});

test("results go only to the client that made the call", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const a = await connectClient(h.socketPath);
  const b = await connectClient(h.socketPath);
  a.send({ type: "hello", sessionId: "A" });
  b.send({ type: "hello", sessionId: "B" });
  a.send({ type: "call", id: 1, sessionId: "A", tool: "t", args: {} });
  b.send({ type: "call", id: 1, sessionId: "B", tool: "t", args: {} });
  const forwarded = [await h.fromHost.next(), await h.fromHost.next()];
  const forB = forwarded.find((m) => m.sessionId === "B");
  h.input.write(encode({ type: "result", id: forB.id, content: [], isError: false }));
  assert.equal((await b.messages.next()).id, 1);
  let aReceived = false;
  a.messages.next().then(() => { aReceived = true; });
  await sleep(50);
  assert.equal(aReceived, false);
  a.socket.destroy();
  b.socket.destroy();
});

test("a disconnecting client produces session_closed for its session", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  client.send({ type: "hello", sessionId: "s9" });
  await sleep(20);
  client.socket.destroy();
  assert.deepEqual(await h.fromHost.next(), { type: "session_closed", sessionId: "s9" });
});

test("calls larger than the Firefox limit arrive as parts", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  const client = await connectClient(h.socketPath);
  const args = { files: [{ base64: "A".repeat(FIREFOX_SPLIT_THRESHOLD * 2) }] };
  client.send({ type: "hello", sessionId: "s" });
  client.send({ type: "call", id: 1, sessionId: "s", tool: "file_upload", args });
  const first = await h.fromHost.next();
  assert.equal(first.type, "part");
  const parts = [first];
  while (parts.length < first.total) parts.push(await h.fromHost.next());
  assert.deepEqual(JSON.parse(parts.map((p) => p.data).join("")).args, args);
  client.socket.destroy();
});

test("the socket is private and a stale socket file is replaced", { skip: process.platform === "win32" && "Unix sockets and file modes" }, async (t) => {
  const socketPath = tempAddress("sock");
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(socketPath, "");
  const host = await startNativeHost({ input: new PassThrough(), output: new PassThrough(), address: socketPath });
  t.after(() => host.close());
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
});

test("a second host refuses to start while the first is serving", async (t) => {
  const h = await startHost();
  t.after(() => h.host.close());
  await assert.rejects(startNativeHost({ input: new PassThrough(), output: new PassThrough(), address: h.socketPath }), /already serving/);
});

test("Firefox closing stdin stops the host accepting connections and removes the Unix socket file", async () => {
  const h = await startHost();
  assert.equal(await connectError(h.socketPath), null);
  h.input.end();
  const deadline = Date.now() + 2000;
  let code;
  while (!["ENOENT", "ECONNREFUSED"].includes((code = await connectError(h.socketPath))) && Date.now() < deadline) await sleep(10);
  assert.match(String(code), /^(ENOENT|ECONNREFUSED)$/);
  if (process.platform !== "win32") assert.equal(fs.existsSync(h.socketPath), false);
});

test("with the Windows transport the host skips directory checks and reports a busy address", { skip: process.platform === "win32" && "Unix sockets and file modes" }, async (t) => {
  const dir = fs.mkdtempSync("/tmp/cfb-win-");
  fs.chmodSync(dir, 0o755);
  const address = path.join(dir, "bridge.sock");
  const first = await startNativeHost({ input: new PassThrough(), output: new PassThrough(), address, platform: "win32" });
  t.after(() => first.close());
  await assert.rejects(startNativeHost({ input: new PassThrough(), output: new PassThrough(), address, platform: "win32" }), { message: `Another native host is already serving ${address}` });
});
