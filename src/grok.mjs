// Grok API 客户端，移植自 grok-search-mcp-rust/src/grok/client.rs
import { SEARCH_PROMPT, FETCH_PROMPT } from "./prompts.mjs";

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 120_000;
const READ_TIMEOUT_MS = 30_000;
const MAX_CONTENT_BYTES = 10 * 1024 * 1024;

/**
 * 凭据对象 creds: { baseUrl, apiKey, model, retryMaxAttempts, retryMultiplier, retryMaxWait }
 */

function maskKey(key) {
  const k = (key || "").trim();
  if (k.length <= 8) return "********";
  return `${k.slice(0, 4)}********${k.slice(-4)}`;
}

function needsTimeContext(query) {
  const cn = ["今天", "昨天", "明天", "现在", "最新", "最近", "本周", "本月", "今年"];
  if (cn.some((kw) => query.includes(kw))) return true;
  const lower = query.toLowerCase();
  const en = ["today", "yesterday", "tomorrow", "now", "latest", "recent", "current", "this week", "this month", "this year"];
  if (en.some((kw) => lower.includes(kw))) return true;
  for (const word of query.split(/[^0-9]+/)) {
    if (word.length === 4) {
      const year = Number(word);
      if (year >= 2020 && year <= 2099) return true;
    }
  }
  return false;
}

function timeContext() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const hours = Math.floor(Math.abs(offsetMin) / 60);
  const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return `Current time: ${ts} (UTC${sign}${hours})\n`;
}

function classifyStatus(code) {
  if (code === 401 || code === 403) return "AUTH_ERROR";
  if (code === 404) return "NOT_FOUND";
  if (code === 429) return "RATE_LIMIT";
  if (code >= 500 && code <= 599) return "SERVER_ERROR";
  return "HTTP_ERROR";
}

function isRetryableStatus(code) {
  return [429, 500, 502, 503, 504].includes(code);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class GrokClient {
  constructor(creds) {
    this.baseUrl = (creds.baseUrl || "").replace(/\/+$/, "");
    this.apiKey = (creds.apiKey || "").trim();
    this.model = creds.model || "grok-4-fast";
    this.retryMaxAttempts = creds.retryMaxAttempts ?? 3;
    this.retryMultiplier = creds.retryMultiplier ?? 1.0;
    this.retryMaxWait = creds.retryMaxWait ?? 10;
  }

  headers(accept) {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      Accept: accept,
      "User-Agent": "grok-search-mcp/1.0",
    };
  }

  async search(query, platform, minResults, maxResults) {
    let userContent = "";
    if (needsTimeContext(query)) userContent += timeContext();
    userContent += query;

    if (platform && platform.trim()) {
      userContent += `\n\nYou should search the web for the information you need, and focus on these platform: ${platform.trim()}`;
    }
    if (maxResults > 0) {
      userContent += `\n\nYou should return the results in a JSON format, and the results should at least be ${minResults} and at most be ${maxResults} results.`;
    }
    return this.chatStream(userContent, SEARCH_PROMPT);
  }

  async fetch(url) {
    const userContent = `${url.trim()}\n获取该网页内容并返回其结构化Markdown格式`;
    return this.chatStream(userContent, FETCH_PROMPT);
  }

  async testConnection() {
    const url = `${this.baseUrl}/models`;
    const start = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CONNECT_TIMEOUT_MS + READ_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json" },
        signal: ctrl.signal,
      });
      const elapsed = Date.now() - start;
      if (resp.ok) {
        try {
          const v = await resp.json();
          const count = Array.isArray(v?.data) ? v.data.length : undefined;
          return { status: "success", response_time_ms: elapsed, model_count: count, message: `OK (HTTP ${resp.status})` };
        } catch (e) {
          return { status: "error", response_time_ms: elapsed, error_code: "PARSE_ERROR", message: String(e) };
        }
      }
      return { status: "error", response_time_ms: elapsed, error_code: classifyStatus(resp.status), message: `HTTP ${resp.status}` };
    } catch (e) {
      const code = e?.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR";
      return { status: "error", error_code: code, message: String(e?.message || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  backoff(attempt) {
    const base = Math.pow(this.retryMultiplier, attempt);
    const capped = Math.min(base, this.retryMaxWait);
    const jitter = 0.9 + Math.random() * 0.2;
    return Math.max(capped * jitter, 0.1) * 1000;
  }

  async chatStream(userContent, systemPrompt) {
    const url = `${this.baseUrl}/chat/completions`;
    const payload = {
      model: this.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
      stream: true,
    };

    let lastErr = "";
    for (let attempt = 0; attempt <= this.retryMaxAttempts; attempt++) {
      try {
        return await this.tryStreamRequest(url, payload);
      } catch (e) {
        const retryable = e?.retryable === true;
        if (!retryable || attempt >= this.retryMaxAttempts) {
          if (attempt >= this.retryMaxAttempts) {
            throw new Error(`Max retries exceeded (${this.retryMaxAttempts + 1} attempts): ${e?.message || e}`);
          }
          throw e;
        }
        lastErr = e?.message || String(e);
        const delay = this.backoff(attempt);
        await sleep(delay);
      }
    }
    throw new Error(`Max retries exceeded (${this.retryMaxAttempts + 1} attempts): ${lastErr}`);
  }

  async tryStreamRequest(url, payload) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: this.headers("text/event-stream"),
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      const err = new Error(`network error: ${e?.message || e}`);
      err.retryable = true; // 网络/超时错误可重试
      throw err;
    }

    if (!resp.ok) {
      clearTimeout(timer);
      const body = await resp.text().catch(() => "");
      const err = new Error(`API error (${resp.status}): ${body.slice(0, 500)}`);
      err.retryable = isRetryableStatus(resp.status);
      throw err;
    }

    let content = "";
    let buffer = "";
    let done = false;
    const decoder = new TextDecoder();

    try {
      for await (const chunk of resp.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const rawLine = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const line = rawLine.trim();
          if (!line || line.startsWith(":")) continue;
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            done = true;
            break;
          }
          if (!data) continue;
          try {
            const v = JSON.parse(data);
            const choices = v?.choices;
            if (Array.isArray(choices)) {
              for (const choice of choices) {
                const text = choice?.delta?.content;
                if (typeof text === "string") {
                  content += text;
                  if (content.length > MAX_CONTENT_BYTES) {
                    return content.slice(0, MAX_CONTENT_BYTES);
                  }
                }
              }
            }
          } catch {
            // 忽略无法解析的行
          }
        }
        if (done) break;
      }
    } finally {
      clearTimeout(timer);
    }

    return content;
  }

  get maskedKey() {
    return maskKey(this.apiKey);
  }
}

export { maskKey };
