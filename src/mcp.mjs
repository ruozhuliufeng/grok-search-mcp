// MCP 协议层：工具定义 + JSON-RPC 分发
import { GrokClient } from "./grok.mjs";

export const SERVER_INFO = { name: "grok-search", version: "1.0.0" };
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

export const TOOLS = [
  {
    name: "web_search",
    description:
      "Performs a third-party web search based on the given query and returns the results as a JSON string. " +
      "The `query` should be a clear, self-contained natural-language search query. " +
      "The `platform` should be the platforms to focus on, such as \"Twitter\", \"GitHub\", \"Reddit\", etc. " +
      "The `min_results` and `max_results` control how many results to return.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (max 2000 characters)" },
        platform: { type: "string", description: "Platform hint (e.g. \"twitter\", \"github\", \"reddit\")", default: "" },
        min_results: { type: "integer", description: "Minimum number of results (1-50)", default: 3 },
        max_results: { type: "integer", description: "Maximum number of results (1-100)", default: 10 },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    description:
      "Fetches and extracts the complete content from a specified URL and returns it as a structured Markdown document. " +
      "The `url` should be a valid HTTP/HTTPS web address pointing to the target page.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to fetch (must be http or https)" },
      },
      required: ["url"],
    },
  },
  {
    name: "get_config_info",
    description:
      "Returns the effective Grok configuration for the current request and tests connectivity to the /models endpoint. " +
      "Useful for verifying that the address, key and model are correctly configured.",
    inputSchema: { type: "object", properties: {} },
  },
];

function validateSearch(args) {
  const query = (args.query ?? "").trim();
  if (!query) return "Query cannot be empty";
  if (query.length > 2000) return "Query exceeds 2000 characters";
  const min = args.min_results ?? 3;
  const max = args.max_results ?? 10;
  if (min < 1 || min > 50) return "min_results must be between 1 and 50";
  if (max < 1 || max > 100) return "max_results must be between 1 and 100";
  if (min > max) return "min_results cannot be greater than max_results";
  return null;
}

function validateFetch(args) {
  const url = (args.url ?? "").trim();
  if (!url) return "URL cannot be empty";
  if (url.length > 2048) return "URL exceeds 2048 characters";
  if (!url.startsWith("http://") && !url.startsWith("https://")) return "URL must use http or https scheme";
  return null;
}

/** 执行某个工具，creds 为本次请求解析出的 Grok 凭据 */
async function callTool(name, args, creds) {
  const client = new GrokClient(creds);
  switch (name) {
    case "web_search": {
      const err = validateSearch(args);
      if (err) return { isError: true, text: err };
      const text = await client.search(
        (args.query || "").trim(),
        (args.platform || "").trim(),
        args.min_results ?? 3,
        args.max_results ?? 10,
      );
      return { text };
    }
    case "web_fetch": {
      const err = validateFetch(args);
      if (err) return { isError: true, text: err };
      const text = await client.fetch((args.url || "").trim());
      return { text };
    }
    case "get_config_info": {
      const conn = await client.testConnection();
      const payload = {
        api_url: client.baseUrl,
        api_key: client.maskedKey,
        model: client.model,
        config_status: client.baseUrl && client.apiKey ? "✅ 配置完整" : "❌ 配置缺失",
        connection_test: conn,
      };
      return { text: JSON.stringify(payload, null, 2) };
    }
    default:
      return { unknown: true };
  }
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * 处理单条 JSON-RPC 消息。
 * @returns {object|null} 响应对象；若为通知（无需响应）返回 null
 */
export async function handleMessage(msg, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize": {
        const clientProto = params?.protocolVersion;
        return rpcResult(id, {
          protocolVersion: typeof clientProto === "string" ? clientProto : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: TOOLS });
      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments ?? {};
        if (!ctx.creds) {
          return rpcResult(id, { content: [{ type: "text", text: ctx.credsError || "未配置 Grok 凭据" }], isError: true });
        }
        const out = await callTool(name, args, ctx.creds);
        if (out.unknown) return rpcError(id, -32602, `Unknown tool: ${name}`);
        return rpcResult(id, { content: [{ type: "text", text: out.text }], isError: out.isError === true });
      }
      default:
        if (isNotification) return null;
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    if (isNotification) return null;
    return rpcError(id, -32603, `Internal error: ${e?.message || e}`);
  }
}
