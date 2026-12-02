import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { coerceArgs } from "./coerce.js";
import { bridgeProof, encode, onMessages } from "./framing.js";
import { PACKAGE_VERSION, bridgeAddress, bridgeKey, isMain, verifySocketDir } from "./paths.js";
import { TOOLS, TOOL_BY_NAME } from "./tools.js";

export const CALL_TIMEOUT_MS = 30_000;
export const BATCH_TIMEOUT_MS = 90_000;
export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const TITLE_TAIL_BYTES = 1024 * 1024;
export const GROUP_NAME_ENV = "CLAUDE_IN_FIREFOX_GROUP_NAME";
export const DEFAULT_GROUP_NAME = "Claude · {title}";
export const LOGO = "✻";
const STARTED_AT = new Date();
const CUSTOM_TITLE = /"customTitle":("(?:[^"\\]|\\.)*")/g;
export const NOT_CONNECTED_MESSAGE = "Firefox extension not connected — is Firefox running with the Claude Code Bridge for Firefox add-on installed, and has `npx @llyfn/claude-in-firefox install` been run?";
const UNVERIFIED_HOST_MESSAGE = "The process serving the bridge pipe could not prove that it holds the key in pipe-key, so another program may be using the pipe name.";

const MIME_TYPES = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".pdf": "application/pdf", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".zip": "application/zip",
};

function provesKey(proof, key, nonce) {
  const expected = Buffer.from(bridgeProof(key, nonce));
  const actual = Buffer.from(typeof proof === "string" ? proof : "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export class BridgeClient {
  #address;
  #key;
  #label;
  #platform;
  #handshakeTimeoutMs;
  #socket = null;
  #connecting = null;
  #pending = new Map();
  #nextId = 1;

  constructor({ address, key = null, label = null, sessionId, platform = process.platform, handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS }) {
    this.#address = typeof address === "function" ? address : () => address;
    this.#key = typeof key === "function" ? key : () => key;
    this.#label = typeof label === "function" ? label : () => label;
    this.#platform = platform;
    this.#handshakeTimeoutMs = handshakeTimeoutMs;
    this.sessionId = sessionId;
  }

  async call(tool, args, timeoutMs) {
    const socket = await this.#connect();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${tool} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      socket.write(encode({ type: "call", id, sessionId: this.sessionId, tool, args }));
    });
  }

  close() {
    this.#socket?.destroy();
  }

  #connect() {
    if (this.#socket) return Promise.resolve(this.#socket);
    this.#connecting ??= this.#open().finally(() => { this.#connecting = null; });
    return this.#connecting;
  }

  async #open() {
    let address;
    let key;
    try {
      address = this.#address();
      key = this.#key();
    } catch (err) {
      throw new Error(`${NOT_CONNECTED_MESSAGE} (${err.message})`);
    }
    if (this.#platform !== "win32") {
      try {
        await verifySocketDir(path.dirname(address));
      } catch (err) {
        throw new Error(err.code === "ENOENT" ? NOT_CONNECTED_MESSAGE : err.message);
      }
    }
    const socket = net.connect(address);
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", () => reject(new Error(NOT_CONNECTED_MESSAGE)));
    });
    socket.on("error", () => {});
    let welcome;
    const welcomed = new Promise((resolve) => { welcome = resolve; });
    socket.on("close", () => {
      welcome(null);
      if (this.#socket === socket) this.#socket = null;
      for (const pending of this.#pending.values()) pending.reject(new Error("Connection to Firefox lost"));
      this.#pending.clear();
    });
    onMessages(socket, (msg) => {
      if (msg.type === "welcome") welcome(msg);
      if (msg.type !== "result") return;
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      pending.resolve({ content: msg.content, isError: !!msg.isError });
    });
    const nonce = key ? randomBytes(32).toString("hex") : undefined;
    const label = await Promise.resolve().then(this.#label).catch(() => null);
    socket.write(encode({ type: "hello", sessionId: this.sessionId, label: typeof label === "string" && label ? label : undefined, nonce }));
    if (key) {
      const timer = setTimeout(() => welcome(null), this.#handshakeTimeoutMs);
      const reply = await welcomed;
      clearTimeout(timer);
      if (!provesKey(reply?.proof, key, nonce)) {
        socket.destroy();
        throw new Error(UNVERIFIED_HOST_MESSAGE);
      }
    }
    this.#socket = socket;
    return socket;
  }
}

export const callTimeout = (name, args) => (name === "computer" && args.action === "wait" ? Math.max(CALL_TIMEOUT_MS, Number(args.duration) * 1000 + 10_000 || 0) : CALL_TIMEOUT_MS);

export async function callTool(bridge, name, rawArgs = {}, limitMs = Infinity) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const args = coerceArgs(tool.inputSchema, rawArgs ?? {});
  const missing = (tool.inputSchema.required ?? []).filter((key) => args[key] === undefined);
  if (missing.length) throw new Error(`${name}: missing required argument(s): ${missing.join(", ")}`);
  const timeoutMs = Math.min(callTimeout(name, args), limitMs);
  if (name === "browser_batch") return runBatch(bridge, args.actions);
  if (name === "file_upload") return bridge.call(name, await withFileContents(args), timeoutMs);
  return bridge.call(name, args, timeoutMs);
}

async function runBatch(bridge, actions) {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 50) throw new Error("browser_batch: actions must contain 1-50 {name, input} items");
  const deadline = Date.now() + BATCH_TIMEOUT_MS;
  const content = [];
  for (const [index, action] of actions.entries()) {
    const name = action?.name;
    let result;
    try {
      if (name === "browser_batch") throw new Error("browser_batch cannot be nested");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("browser_batch timed out after 90s");
      result = await callTool(bridge, name, action.input ?? {}, remaining);
    } catch (err) {
      result = { content: [{ type: "text", text: err.message }], isError: true };
    }
    for (const block of result.content) content.push(block.type === "text" ? { ...block, text: `[${index}:${name}] ${block.text}` } : block);
    if (result.isError) return { content, isError: true };
  }
  return { content };
}

async function withFileContents({ paths, ...rest }) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error("file_upload: paths must be a non-empty array");
  const files = [];
  let total = 0;
  for (const p of paths) {
    const resolved = path.resolve(p);
    const stat = await fsp.stat(resolved);
    if (!stat.isFile()) throw new Error(`file_upload: ${resolved} is not a regular file`);
    total += stat.size;
    if (total > MAX_UPLOAD_BYTES) throw new Error("file_upload: total size exceeds 10 MB");
    files.push({
      name: path.basename(resolved),
      mimeType: MIME_TYPES[path.extname(resolved).toLowerCase()] ?? "application/octet-stream",
      base64: (await fsp.readFile(resolved)).toString("base64"),
    });
  }
  return { ...rest, files };
}

export function createMcpServer({ bridge }) {
  const server = new Server({ name: "claude-in-firefox", version: PACKAGE_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      return await callTool(bridge, params.name, params.arguments ?? {});
    } catch (err) {
      return { content: [{ type: "text", text: err.message }], isError: true };
    }
  });
  return server;
}

/**
 * Titles the session for Firefox, which shows the title on the session's window and tab group.
 * The title fills the pattern in GROUP_NAME_ENV, or DEFAULT_GROUP_NAME when it is unset. Placeholders:
 * - `{chat}`: the Claude Code chat's title, empty when unknown. Claude Code passes CLAUDE_CODE_SESSION_ID to its MCP
 *   servers and keeps rewriting the title into `<config dir>/projects/<project>/<session id>.jsonl` as `"customTitle"`
 *   records; the chat's title is the newest one within the last TITLE_TAIL_BYTES of that file.
 * - `{folder}`: the name of the working folder.
 * - `{title}`: `{chat}`, or `{folder}` when the chat has no title.
 * - `{date}`, `{time}`, `{date:<format>}`, `{time:<format>}`: when the session started, in local time. `{date}` is
 *   `YYYY-MM-DD` and `{time}` is `HH:mm`; a format may use YYYY, YY, MM, DD, HH, mm and ss.
 * - `{logo}`: LOGO.
 * Any other text, `{n}` included, stays as written; Firefox numbers `{n}`.
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, homeDir?: string, now?: Date }} [options] now: when the session started.
 * @returns {Promise<string | null>} the filled pattern, or null when it is blank or when neither a pattern nor
 *   CLAUDE_CODE_SESSION_ID is set.
 */
export async function sessionLabel({ env = process.env, cwd = process.cwd(), homeDir = os.homedir(), now = STARTED_AT } = {}) {
  const pattern = env[GROUP_NAME_ENV];
  if (!pattern && !env.CLAUDE_CODE_SESSION_ID) return null;
  const chat = (await chatTitle(env, homeDir)) ?? "";
  const folder = path.basename(cwd);
  const values = { chat, folder, title: chat || folder, logo: LOGO };
  const filled = (pattern || DEFAULT_GROUP_NAME).replace(/\{(\w+)(?::([^}]*))?\}/g, (placeholder, key, format) => {
    if (key === "date") return formatDate(now, format ?? "YYYY-MM-DD");
    if (key === "time") return formatDate(now, format ?? "HH:mm");
    return format === undefined && Object.hasOwn(values, key) ? values[key] : placeholder;
  });
  return filled.trim() || null;
}

/**
 * Writes a date in local time by a format whose tokens YYYY, YY, MM, DD, HH, mm and ss become the zero-padded year,
 * two-digit year, month, day, hour (0-23), minute and second; other text stays as written.
 * @param {Date} date
 * @param {string} format
 * @returns {string}
 */
export function formatDate(date, format) {
  const pad = (value, width = 2) => String(value).padStart(width, "0");
  const parts = { YYYY: pad(date.getFullYear(), 4), YY: pad(date.getFullYear() % 100), MM: pad(date.getMonth() + 1), DD: pad(date.getDate()), HH: pad(date.getHours()), mm: pad(date.getMinutes()), ss: pad(date.getSeconds()) };
  return format.replace(/YYYY|YY|MM|DD|HH|mm|ss/g, (token) => parts[token]);
}

/**
 * Finds the title of the Claude Code chat named by CLAUDE_CODE_SESSION_ID.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} homeDir
 * @returns {Promise<string | null>} the title, or null outside Claude Code, for an unsafe session ID, or without one.
 */
async function chatTitle(env, homeDir) {
  const id = env.CLAUDE_CODE_SESSION_ID;
  if (!id || !/^[\w-]+$/.test(id)) return null;
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude"), "projects");
  for (const dir of await fsp.readdir(projects).catch(() => [])) {
    const title = await lastTitle(path.join(projects, dir, `${id}.jsonl`));
    if (title) return title;
  }
  return null;
}

/**
 * Reads the last `"customTitle"` value in the final TITLE_TAIL_BYTES of a transcript.
 * @param {string} file
 * @returns {Promise<string | null>} the title, or null when the file is missing or holds none there.
 */
async function lastTitle(file) {
  const handle = await fsp.open(file).catch(() => null);
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TITLE_TAIL_BYTES);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    const last = [...buffer.toString("utf8").matchAll(CUSTOM_TITLE)].at(-1);
    return last ? JSON.parse(last[1]).trim() || null : null;
  } finally {
    await handle.close();
  }
}

export async function runMcpServer() {
  const bridge = new BridgeClient({ address: () => bridgeAddress(), key: () => bridgeKey(), label: () => sessionLabel(), sessionId: randomUUID() });
  await createMcpServer({ bridge }).connect(new StdioServerTransport());
  process.stdin.on("end", () => process.exit(0));
}

if (isMain(import.meta.url)) await runMcpServer();
