# dsh-memory Server（通用 MCP + 云端辅助节点）

无需安装额外 npm 依赖（基于 Node.js 24 内置 `node:sqlite`）。一套代码同时提供：
- **本机 Stdio MCP**：给 Claude Code / Cursor / Codex / OpenCode 等本机 Agent 直连本地 `mem.db`；
- **云端 Streamable HTTP MCP + 薄 REST API**：部署到服务器，给远端 Agent 和 **Gemini Web 任务模式（`curl`）** 调用。

---

## 一、本机其他 Agent 直连（Stdio MCP）

在 Claude Code / Cursor / Codex 的 MCP 配置中加入：

```json
{
  "mcpServers": {
    "dsh-memory": {
      "command": "node",
      "args": ["/path/to/dsh-memory-plugin/packages/memory-server/bin/stdio.mjs"],
      "env": {
        "DSH_MEMORY_ROOT": "/path/to/.dsh/memory",
        "MEMTOPIC_DB": "/path/to/.dsh/memory/.memtopic/mem.db"
      }
    }
  }
}
```

---

## 二、云端一键部署（推荐：Docker Compose）

```bash
cd packages/memory-server/deploy
cp .env.example .env
cp tokens.example.json tokens.json
# 编辑 tokens.json 填入强随机 Token（推荐用 sha256:<hex> 存哈希）
# 编辑 .env 填入你的域名（如 mem.yourdomain.com）

# 方式 A：已有 Nginx/Caddy 反代，只启 memory-server（默认监听 127.0.0.1:3847）
docker compose up -d --build

# 方式 B：一键自带 Caddy 自动申请 HTTPS 证书（开放 80/443）
docker compose --profile https up -d --build
```

验证健康状态：
```bash
curl -sS http://127.0.0.1:3847/api/health
```

---

## 三、备选：裸机 Node 24 + systemd

```bash
export HOST=127.0.0.1
export PORT=3847
export MEMORY_DATA_DIR=/var/lib/dsh-memory
export MEMORY_TOKENS_FILE=/etc/dsh-memory/tokens.json
node packages/memory-server/bin/http.mjs
```

---

## 四、Gemini Web 任务模式 `curl` 调用示例

```bash
# 1) 拉取全局稳定记忆
curl -sS -H "Authorization: Bearer $MEM_TOKEN" \
  "https://mem.yourdomain.com/api/bootstrap?format=text"

# 2) 检索记忆（自动合并 mirror.db + 云端待同步收件箱）
curl -sS -H "Authorization: Bearer $MEM_TOKEN" \
  "https://mem.yourdomain.com/api/search?q=关键词&brief=1&format=text"

# 3) 写入云端笔记（服务端根据 Token 自动打标 origin=cloud, client=gemini-web）
curl -sS -X POST -H "Authorization: Bearer $MEM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"调研结论...","topic_hint":"项目名"}' \
  "https://mem.yourdomain.com/api/note"
```

---

## 五、Gemini Web / 通用 MCP 客户端 OAuth 2.1 直连

`/mcp` 端点内置兼容 **MCP Authorization (OAuth 2.1)** 规范，支持：
- **RFC 9728 受保护资源元数据**：`GET /.well-known/oauth-protected-resource/mcp`（未鉴权请求 `/mcp` 返回 `401` + `WWW-Authenticate` 指引）
- **RFC 8414 授权服务器元数据**：`GET /.well-known/oauth-authorization-server`（含 `/.well-known/openid-configuration` 兼容路径）
- **RFC 7591 动态客户端注册 (DCR)**：`POST /oauth/register`
- **Client ID Metadata Document (CIMD)**：支持以 `https://...` URL 作为 `client_id`
- **PKCE (`S256`) + Resource Indicators (`RFC 8707`) + Refresh Token 轮换**

### 接入步骤（Gemini Web `gemini.google.com`）

1. 确保服务已通过 HTTPS 暴露公网域名（例如 `https://mem.yourdomain.com/mcp`）。
2. 在 Gemini Web（**Customization -> Connected Services -> + Custom**）或兼容 OAuth 的 MCP 客户端中填入服务器地址：
   ```text
   https://mem.yourdomain.com/mcp
   ```
3. 如果平台要求填写手动 `client_id` / `client_secret`（未使用自动 DCR / CIMD）：
   - 打开你的控制台 `https://mem.yourdomain.com/`，使用 `cloud_agent` 令牌登录；
   - 进入「接入典范与连通性自检」Tab，点击 **创建 Gemini 专用客户端**（已预设 `https://vertexaisearch.cloud.google.com/oauth-redirect` 与 `https://oauth-redirect.googleusercontent.com/r/*` 回调白名单），将生成的 `client_id` 与 `client_secret` 填入 Gemini Web。
4. 发起连接后浏览器会跳转到 `https://mem.yourdomain.com/oauth/authorize`，在页面中输入 `tokens.json` 中配置的 `gemini-web`（或 `remote-mcp` / `viewer`）Bearer Token 点击确认授权即可完成 OAuth 绑定。
