#!/usr/bin/env node
// grok-search-mcp —— 可部署的远程 MCP 服务（Streamable HTTP transport）
// 客户端（Claude Code / Codex）无需本地安装，只需配置 地址 + 秘钥 + 模型ID 即可使用。
import http from "node:http";
import { randomUUID } from "node:crypto";
import { handleMessage, SERVER_INFO } from "./src/mcp.mjs";

// ---------- 服务配置（部署时通过环境变量设置） ----------
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const MCP_PATH = process.env.MCP_PATH || "/mcp";

// Grok 默认参数（可被客户端请求头覆盖）
const ENV_GROK_API_URL = (process.env.GROK_API_URL || "").replace(/\/+$/, "");
const ENV_GROK_API_KEY = (process.env.GROK_API_KEY || "").trim();
const ENV_GROK_MODEL = process.env.GROK_MODEL || "grok-4-fast";

// 访问鉴权令牌（托管模式下，客户端需用它作为 Bearer）
const MCP_AUTH_TOKEN = (process.env.MCP_AUTH_TOKEN || "").trim();

// 重试参数
const RETRY = {
  retryMaxAttempts: clampInt(process.env.GROK_RETRY_MAX_ATTEMPTS, 3, 1, 10),
  retryMultiplier: clampFloat(process.env.GROK_RETRY_MULTIPLIER, 1.0, 0.1, 10.0),
  retryMaxWait: clampInt(process.env.GROK_RETRY_MAX_WAIT, 10, 1, 300),
};

// 运行模式：
//  - managed   ：服务器持有 GROK_API_KEY，客户端用 MCP_AUTH_TOKEN 鉴权（Grok 密钥不下发）
//  - passthrough：服务器未配置 GROK_API_KEY，客户端 Bearer 即为 Grok API Key（透传）
const MODE = ENV_GROK_API_KEY ? "managed" : "passthrough";

function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, min), max);
}
function clampFloat(v, def, min, max) {
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, min), max);
}

function bearerOf(req) {
  const auth = req.headers["authorization"] || "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

/**
 * 校验访问权限并解析本次请求要使用的 Grok 凭据。
 * @returns {{ok:true, creds:object} | {ok:false, status:number, message:string}}
 */
function resolveRequest(req) {
  const bearer = bearerOf(req);
  const baseUrl = ((req.headers["x-grok-base-url"] || ENV_GROK_API_URL) + "").replace(/\/+$/, "");
  const model = (req.headers["x-grok-model"] || ENV_GROK_MODEL) + "";

  if (MODE === "managed") {
    // 设置了访问令牌则强制校验；未设置则开放（启动时会警告）
    if (MCP_AUTH_TOKEN && bearer !== MCP_AUTH_TOKEN) {
      return { ok: false, status: 401, message: "Unauthorized: invalid bearer token" };
    }
    return { ok: true, creds: { baseUrl, apiKey: ENV_GROK_API_KEY, model, ...RETRY } };
  }

  // passthrough：Bearer 即 Grok API Key
  if (!bearer) {
    return { ok: false, status: 401, message: "Unauthorized: missing Bearer token (Grok API key)" };
  }
  if (!baseUrl) {
    return { ok: false, status: 400, message: "Missing Grok base URL: set GROK_API_URL env or X-Grok-Base-Url header" };
  }
  return { ok: true, creds: { baseUrl, apiKey: bearer, model, ...RETRY } };
}

// ---------- HTTP 工具函数 ----------
function readBody(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

// 以 SSE 形式返回一批 JSON-RPC 响应，然后关闭流
function sendSse(res, messages, extraHeaders = {}) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    ...extraHeaders,
  });
  for (const m of messages) {
    res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`);
  }
  res.end();
}

const sessions = new Set();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  // 健康检查
  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
    return sendJson(res, 200, { status: "ok", server: SERVER_INFO, mode: MODE, path: MCP_PATH });
  }

  if (url.pathname !== MCP_PATH) {
    return sendJson(res, 404, { error: "not found" });
  }

  // 鉴权 + 凭据解析
  const resolved = resolveRequest(req);

  // DELETE：终止会话
  if (req.method === "DELETE") {
    const sid = req.headers["mcp-session-id"];
    if (sid) sessions.delete(sid);
    res.writeHead(200).end();
    return;
  }

  // GET：本服务不主动推送，按规范返回 405
  if (req.method === "GET") {
    res.writeHead(405, { Allow: "POST, DELETE" }).end();
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST, DELETE" }).end();
    return;
  }

  // 鉴权失败：直接拒绝
  if (!resolved.ok) {
    return sendJson(res, resolved.status, { jsonrpc: "2.0", id: null, error: { code: -32001, message: resolved.message } });
  }

  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    return sendJson(res, 413, { error: String(e?.message || e) });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }

  const batch = Array.isArray(parsed) ? parsed : [parsed];
  const ctx = { creds: resolved.creds };

  // 会话管理：initialize 时分配 session id
  let sessionId = req.headers["mcp-session-id"];
  const hasInitialize = batch.some((m) => m?.method === "initialize");
  const sessionHeaders = {};
  if (hasInitialize) {
    sessionId = randomUUID();
    sessions.add(sessionId);
    sessionHeaders["Mcp-Session-Id"] = sessionId;
  } else if (sessionId) {
    sessionHeaders["Mcp-Session-Id"] = sessionId;
  }

  const responses = [];
  for (const msg of batch) {
    const r = await handleMessage(msg, ctx);
    if (r !== null && r !== undefined) responses.push(r);
  }

  // 只有通知、没有需要回应的请求 → 202 Accepted
  if (responses.length === 0) {
    res.writeHead(202, sessionHeaders).end();
    return;
  }

  // 按 Streamable HTTP 规范以 SSE 返回响应（兼容性最好）
  sendSse(res, responses, sessionHeaders);
});

server.listen(PORT, HOST, () => {
  const banner = [
    `grok-search-mcp v${SERVER_INFO.version} 已启动`,
    `  监听地址 : http://${HOST}:${PORT}${MCP_PATH}`,
    `  运行模式 : ${MODE}${MODE === "managed" ? "（服务器持有 Grok 密钥）" : "（客户端 Bearer 即 Grok 密钥）"}`,
    `  默认模型 : ${ENV_GROK_MODEL}`,
    `  Grok 地址: ${ENV_GROK_API_URL || "(由客户端 X-Grok-Base-Url 提供)"}`,
  ];
  if (MODE === "managed" && !MCP_AUTH_TOKEN) {
    banner.push("  ⚠️  警告：未设置 MCP_AUTH_TOKEN，任何知道地址的人都能使用你的 Grok 密钥！");
  }
  console.error(banner.join("\n"));
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
