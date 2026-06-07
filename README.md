# grok-search-mcp

一个**可部署到服务器的远程 MCP 服务**，基于 MCP 的 **Streamable HTTP** 传输，为 Claude Code、Codex 等客户端提供 **Grok 联网搜索 / 网页抓取** 能力。

与 `grok-search-mcp-rust`（本地 stdio 二进制）不同：本项目把服务部署在你自己的服务器上，**客户端无需安装任何东西**，只要在 Claude Code / Codex 里配置 **地址 + 秘钥 + 模型ID** 即可使用。

- 🚀 **零依赖**：仅用 Node.js 内置模块（`http` + 全局 `fetch`），无需 `npm install`、无需编译
- 🌐 **远程 HTTP**：Claude Code 与 Codex 均原生支持 Streamable HTTP + Bearer 鉴权
- 🔐 **两种模式**：服务器托管密钥（推荐）或客户端透传密钥
- 🧰 **3 个工具**：`web_search`、`web_fetch`、`get_config_info`

---

## 一、工作原理

```
┌────────────────┐   HTTP(S) + Bearer    ┌──────────────────────┐   OpenAI 风格    ┌──────────┐
│  Claude Code   │ ───────────────────▶ │  你的服务器           │ ──────────────▶ │ Grok/xAI │
│  Codex         │   POST /mcp (SSE)     │  grok-search-mcp      │  /chat/completions│   API    │
└────────────────┘                       └──────────────────────┘                  └──────────┘
```

客户端只配置 3 样东西：

| 配置项 | 含义 |
|--------|------|
| **地址** | 部署后的服务地址，如 `https://your-server.com/mcp` |
| **秘钥** | `Authorization: Bearer <秘钥>`。托管模式下是访问令牌；透传模式下是你的 Grok API Key |
| **模型ID** | 请求头 `X-Grok-Model`（不填则用服务器默认） |

---

## 二、部署服务（在你的服务器上做一次）

### 环境变量

| 变量 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `PORT` | 否 | `8080` | 监听端口 |
| `HOST` | 否 | `0.0.0.0` | 监听地址 |
| `MCP_PATH` | 否 | `/mcp` | MCP 端点路径 |
| `GROK_API_URL` | 否* | `-` | Grok/xAI 接口地址，如 `https://api.x.ai/v1` |
| `GROK_MODEL` | 否 | `grok-4-fast` | 默认模型 |
| `GROK_API_KEY` | 见模式 | `-` | **设置=托管模式**；不设=透传模式 |
| `MCP_AUTH_TOKEN` | 托管模式强烈建议 | `-` | 客户端访问令牌（Bearer） |
| `GROK_RETRY_MAX_ATTEMPTS` | 否 | `3` | 最大重试次数 (1-10) |

> \* 透传模式下若客户端不传 `X-Grok-Base-Url`，则服务器必须设置 `GROK_API_URL`。

### 两种运行模式

**托管模式（推荐）**：服务器保管 Grok 密钥，客户端用访问令牌鉴权 —— Grok 密钥不会下发到每台客户端。
```bash
GROK_API_URL=https://api.x.ai/v1 \
GROK_API_KEY=xai-你的真实Grok密钥 \
MCP_AUTH_TOKEN=一段足够随机的访问令牌 \
GROK_MODEL=grok-4-fast \
node server.mjs
```

**透传模式**：不设 `GROK_API_KEY`，客户端配置的 Bearer 即各自的 Grok API Key，服务器只转发。适合多人各用自己的密钥。
```bash
GROK_API_URL=https://api.x.ai/v1 node server.mjs
```

### 方式 A：直接运行（需 Node ≥ 18）
```bash
cp .env.example .env   # 按需修改
node server.mjs
```

### 方式 B：Docker / docker-compose
```bash
cp .env.example .env   # 填好 GROK_API_KEY 和 MCP_AUTH_TOKEN
docker compose up -d --build
```

### 方式 C：systemd 常驻
```bash
sudo cp -r . /opt/grok-search-mcp && cd /opt/grok-search-mcp
sudo cp .env.example .env && sudo nano .env
sudo cp deploy/grok-search-mcp.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now grok-search-mcp
```

> 生产环境建议在前面挂 Nginx/Caddy 反代并启用 HTTPS（客户端用 `https://` 地址）。

### 验证部署
```bash
curl https://your-server.com/health
# {"status":"ok","server":{"name":"grok-search","version":"1.0.0"},"mode":"managed","path":"/mcp"}
```

---

## 三、客户端配置

假设服务地址为 `https://your-server.com/mcp`，访问令牌（或 Grok 密钥）为 `YOUR_TOKEN`。

### Claude Code

```bash
claude mcp add --transport http grok-search https://your-server.com/mcp \
  --header "Authorization: Bearer YOUR_TOKEN" \
  --header "X-Grok-Model: grok-4-fast"
```

或写入配置（`~/.claude.json` / 项目 `.mcp.json`）：
```json
{
  "mcpServers": {
    "grok-search": {
      "type": "http",
      "url": "https://your-server.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TOKEN",
        "X-Grok-Model": "grok-4-fast"
      }
    }
  }
}
```
用 `/mcp` 查看连接状态。

### Codex

CLI 添加：
```bash
codex mcp add grok-search --url https://your-server.com/mcp --bearer-token-env-var GROK_TOKEN
# 然后导出令牌：export GROK_TOKEN=YOUR_TOKEN
```

或编辑 `~/.codex/config.toml`：
```toml
[mcp_servers.grok-search]
url = "https://your-server.com/mcp"
bearer_token_env_var = "GROK_TOKEN"

# 指定模型（可选）
[mcp_servers.grok-search.http_headers]
X-Grok-Model = "grok-4-fast"
```
在 TUI 里用 `/mcp` 查看，或 `codex mcp get grok-search --json` 检查。

> **模型ID 怎么配**：通过请求头 `X-Grok-Model` 指定；不传则用服务器的 `GROK_MODEL` 默认值。
> **地址用 https**：建议反代启用 TLS。

---

## 四、提供的工具

| 工具 | 说明 | 主要参数 |
|------|------|---------|
| `web_search` | 用 Grok 联网搜索，返回 JSON 数组（title/url/description） | `query`、`platform`、`min_results`、`max_results` |
| `web_fetch` | 抓取网页并转为结构化 Markdown | `url` |
| `get_config_info` | 返回本次请求生效的配置并测试与 Grok 的连通性 | 无 |

> 相比 Rust 版去掉了 `switch_model` 和 `toggle_builtin_tools`：远程多客户端场景下，模型应按请求头指定，而不是写入服务器全局配置文件。

---

## 五、目录结构

```
grok-search-mcp/
├── server.mjs            # HTTP 服务 + Streamable HTTP 传输 + 鉴权
├── src/
│   ├── mcp.mjs           # MCP 协议（initialize/tools.list/tools.call）+ 工具定义
│   ├── grok.mjs          # Grok API 客户端（SSE 流式解析 + 重试）
│   └── prompts.mjs       # 搜索/抓取系统提示词
├── Dockerfile
├── docker-compose.yml
├── deploy/grok-search-mcp.service
├── .env.example
└── package.json
```

## License

MIT
